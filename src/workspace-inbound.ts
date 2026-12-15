import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sessionHash } from './auth.js';
import type { Dispatcher } from './dispatcher.js';
import type { Push } from './push.js';
import type { Project, Store, WorkspaceJob } from './store.js';
import { canOpen } from './util.js';

export const INBOUND_PATH = '/mcp/workspace';
const settings = '/api/settings/valid-workspace/inbound';
interface LegacyGrant { hash: string; project: string; jobs: (WorkspaceJob & { queue?: number })[] }
const error = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });
const result = (data: Record<string, unknown>) => ({
  structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }],
});

const inputText = z.string().min(1).max(16000).regex(/\S/, 'Empty request.');
const jobId = z.string().uuid();
const output = {
  job_id: jobId, status: z.enum(['queued', 'running', 'done', 'failed']), progress: z.string(), result: z.string().optional(),
};
const inputs = {
  query: z.strictObject({ question: inputText.max(497) }),
  start_job: z.strictObject({ prompt: inputText, stream_id: z.string().uuid(), thread_root_id: z.string().uuid() }),
  get_job: z.strictObject({ job_id: jobId }),
};
type ToolName = keyof typeof inputs;
const jobOutput = z.strictObject(output);
const queryOutput = jobOutput.extend({ status: z.enum(['done', 'pending', 'failed']) });
function describeTool(name: ToolName, description: string): Tool {
  const change = name === 'start_job';
  return {
    name, description,
    annotations: { readOnlyHint: !change, destructiveHint: change, openWorldHint: change, idempotentHint: true },
    inputSchema: z.toJSONSchema(inputs[name], { target: 'draft-7' }) as Tool['inputSchema'],
    outputSchema: z.toJSONSchema(name === 'query' ? queryOutput : jobOutput, { target: 'draft-7' }) as Tool['outputSchema'],
  };
}
const tools = [
  describeTool('query', 'Read-only analysis of supplied evidence. Slow queries return a pending job.'),
  describeTool('start_job', 'Project task with a fixed Workspace thread and personal approval in Dalang.'),
  describeTool('get_job', 'Status, progress and available result of a job on this connection.'),
];
type Response = ReturnType<typeof error | typeof result>;

function cleanAnswer(answer: string) {
  return answer
    .replace(/\b(?:Bearer\s+|dwm_|vwb_|vw_turn_|gh[pousr]_|github_pat_|glpat-|pk_|sk-|eyJ[\w-]+\.)[\w.+/=-]+/gi, '[redacted]')
    .replace(/(\b(?:authorization|(?:access_|refresh_)?token|api[_-]?key)\b["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]');
}

// Workspace clips text at 32 KiB. Leave room for the envelope, even with JSON escaping.
function boundedAnswer(text: string) {
  const clean = cleanAnswer(text);
  let bytes = 0;
  let end = 0;
  for (const point of clean) {
    bytes += Buffer.byteLength(JSON.stringify(point)) - 2;
    if (bytes > 31 * 1024) return clean.slice(0, end) + '… [truncated]';
    end += point.length;
  }
  return clean;
}

async function timed(tool: ToolName, run: () => Response | Promise<Response>) {
  const started = performance.now();
  let status = 'error';
  try {
    const response = await run();
    if ('structuredContent' in response) {
      const schema = tool === 'query' ? queryOutput : jobOutput;
      status = schema.parse(response.structuredContent).status;
    }
    return response;
  } catch {
    return error('Dalang could not process this request.');
  } finally {
    console.info(JSON.stringify({ event: 'workspace_call', tool, status, elapsed_ms: Math.round(performance.now() - started) }));
  }
}

/** A Workspace client can request a fresh chat. It never receives a panel token or access to existing chats. */
export function workspaceInboundRoutes(app: FastifyInstance, deps: {
  store: Store; dispatcher: Dispatcher; push: Push; noteFailure: (ip: string) => void; budgetMs?: number;
}) {
  const { store, dispatcher, push } = deps;
  function projectFor(user: string, projectId: string) {
    const caller = user === 'owner' ? { id: null } : store.getUser(user);
    const project = store.getProject(projectId);
    return caller && project && canOpen(caller, project) ? project : null;
  }
  // Move the old encrypted collection once, before crash recovery requeues any running prompts.
  const legacy = store.getKv('workspace_inbound');
  if (legacy) store.atomically(() => {
    const grants: Record<string, LegacyGrant> = JSON.parse(legacy);
    for (const [user, grant] of Object.entries(grants)) {
      if (!projectFor(user, grant.project) || store.workspaceGrant(user)) continue;
      store.setWorkspaceGrant(user, grant.hash, grant.project);
      for (const { queue, ...job } of grant.jobs) {
        if (job.conv && queue) store.bindWorkspaceExecution(job.conv, queue);
        store.saveWorkspaceJob(grant.hash, { ...job, execution: queue });
      }
    }
    store.deleteKv('workspace_inbound');
  });
  function withdraw() {
    for (const grant of store.workspaceGrants()) {
      if (!projectFor(grant.user_key, grant.project)) store.revokeWorkspaceGrant(grant.user_key);
    }
  }
  withdraw();
  store.accessListeners.add(withdraw);
  store.expireWorkspaceJobs();
  const expiry = setInterval(() => store.expireWorkspaceJobs(), 60_000).unref();
  app.addHook('onClose', async () => { clearInterval(expiry); store.accessListeners.delete(withdraw); });

  app.get(settings, req => ({ project_id: store.workspaceGrant(req.user!.id ?? 'owner')?.project ?? null }));
  app.post<{ Body: { project_id: string } }>(settings, {
    schema: { body: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string', maxLength: 36 } } } },
  }, (req, reply) => {
    const user = req.user!.id ?? 'owner';
    const project = projectFor(user, req.body.project_id);
    if (!project) return reply.code(404).send({ error: 'Project not found.' });
    const token = 'dwm_' + randomBytes(32).toString('base64url');
    store.setWorkspaceGrant(user, sessionHash(token), project.id);
    return reply.header('cache-control', 'no-store').code(201).send({ token, project_id: project.id });
  });
  app.delete(settings, (req, reply) => {
    store.revokeWorkspaceGrant(req.user!.id ?? 'owner');
    return reply.code(204).send();
  });

  function pending(user: string) {
    const grant = store.workspaceGrant(user);
    const project = grant && projectFor(user, grant.project);
    if (!grant || !project) return [];
    return store.pendingWorkspaceJobs(grant.hash).map(j => ({
      id: j.id, ...j.target, inbound: true, project: project.name, prompt: j.prompt, status: 'pending',
    }));
  }
  for (const verb of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>('/api/valid-workspace/approvals/inbound/:id/' + verb, (req, reply) => {
      const user = req.user!.id ?? 'owner';
      const grant = store.workspaceGrant(user);
      const job = grant && store.workspaceJobById(grant.hash, req.params.id);
      if (!grant || !job || !projectFor(user, grant.project)) return reply.code(404).send({ error: 'Request not found.' });
      const prompt = job.prompt;
      if (!prompt) return reply.code(409).send({ error: 'Already decided.' });
      store.atomically(() => {
        if (verb === 'approve') {
          job.conv = store.createConversation(grant.project, dispatcher.chatBackend(grant.project)).id;
          job.execution = store.enqueueWorkspace(job.conv, prompt, req.user!.name);
        }
        delete job.prompt;
        store.saveWorkspaceJob(grant.hash, job);
      });
      if (!job.conv) return { status: 'rejected' };
      dispatcher.kick(job.conv);
      return { status: 'queued', conversation_id: job.conv };
    });
  }

  const active = new Map<string, { hash: string; digest: string }>();
  function report(job: WorkspaceJob, fast = false) {
    const reply = (status: string, progress = status, answer?: string) => result({
      job_id: job.id, status, progress, ...(answer !== undefined && { result: boundedAnswer(answer) }),
    });
    if (job.query) {
      if (job.query.status === 'done') return reply('done', 'completed', job.query.answer);
      if (job.query.status === 'failed') return reply('failed');
      if (!active.has(job.id)) return reply('failed', 'interrupted');
      return reply(fast ? 'pending' : 'running', 'running');
    }
    if (job.prompt) return reply('queued', 'awaiting_approval');
    if (!job.conv) return reply('failed', 'rejected');
    const outcome = job.execution ? store.workspaceExecution(job.conv, job.execution) : { status: 'unavailable' };
    if (outcome.status === 'completed') return reply('done', 'completed', outcome.answer);
    if (outcome.status === 'queued' || outcome.status === 'running') return reply(outcome.status);
    return reply('failed', outcome.status);
  }

  // The worker outlives the HTTP request. It has no chat, project files, connectors or reply destination.
  async function runQuery(job: WorkspaceJob, question: string, project: Project, hash: string) {
    const started = performance.now();
    active.set(job.id, { hash, digest: job.digest });
    let status = 'failed';
    try {
      const cwd = await mkdtemp(join(tmpdir(), 'dalang-query-'));
      try {
        const answer = await dispatcher.ask(dispatcher.chatBackend(project.id),
          'Analyze only the evidence supplied in this question. You have no live telemetry or tools.\n' + question,
          { cwd, isolated: true, timeoutMs: 120_000 });
        job.query = { status: 'done', answer: boundedAnswer(answer) };
      } finally {
        // Temp-file cleanup must not delay a completed result.
        void rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      job.query = { status: 'failed' };
    }
    try {
      const grant = store.workspaceGrantByHash(hash);
      if (grant && grant.project === project.id && projectFor(grant.user_key, project.id)) {
        store.saveWorkspaceJob(hash, job);
        status = job.query.status;
      }
    } catch {
      job.query = { status: 'failed' };
    } finally {
      active.delete(job.id);
      console.info(JSON.stringify({ event: 'workspace_worker', tool: 'query', status, elapsed_ms: Math.round(performance.now() - started) }));
    }
  }

  app.post(INBOUND_PATH, async (req, reply) => {
    const token = /^Bearer (dwm_[\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    const hash = token && sessionHash(token);
    const user = hash && store.workspaceGrantByHash(hash)?.user_key;
    if (!user || !hash) {
      deps.noteFailure(req.ip);
      return reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'Invalid Workspace MCP token.' });
    }
    // Recheck after transport parsing and again after waiting for a fast answer.
    const currentProject = () => {
      const grant = store.workspaceGrant(user);
      return grant?.hash === hash ? projectFor(user, grant.project) : null;
    };
    const revoked = () => error('Workspace connection revoked.');
    const submit = async (text: string, target?: WorkspaceJob['target']) => {
      const project = currentProject();
      if (!project) return revoked();
      if (cleanAnswer(text) !== text) return error('Credentials are not allowed in requests.');
      // Workspace rejects invented IDs. Bind changes to the exact prompt and original thread on this grant.
      const digest = sessionHash(JSON.stringify([target ? 'start_job' : 'query', text, target?.stream_id, target?.thread_root_id]));
      const request = target ? 'change:' + digest : randomUUID();
      if (target) {
        const previous = store.workspaceJob(hash, request);
        if (previous === 'expired') return error('Request expired.');
        if (previous) return report(previous);
      } else {
        // Share an in-flight read. Later mentions may need fresh evidence.
        let running = 0;
        for (const [id, query] of active) {
          if (query.hash !== hash) continue;
          if (query.digest === digest) {
            const previous = store.workspaceJobById(hash, id);
            if (previous) return report(previous, true);
          }
          running++;
        }
        if (running >= 2) return error('Two queries are already running.');
      }
      const counts = store.workspaceJobCounts(hash);
      if (counts.total >= 1000) return error('Request limit reached. Rotate the connection token.');
      const job: WorkspaceJob = { id: randomUUID(), request, digest };
      if (target) {
        if (counts.pending >= 10) return error('Too many requests awaiting approval.');
        job.prompt = text;
        job.target = target;
        store.saveWorkspaceJob(hash, job);
        void push.notify({ title: 'Workspace task needs approval', body: project.name, convId: '', audience: { user, project: project.id } });
        return report(job);
      }
      job.query = { status: 'running' };
      store.saveWorkspaceJob(hash, job);
      const worker = runQuery(job, text, project, hash);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([worker, new Promise<void>(resolve => { timer = setTimeout(resolve, deps.budgetMs ?? 8000); })]);
      } finally {
        clearTimeout(timer);
      }
      if (!currentProject()) return revoked();
      const saved = store.workspaceJobById(hash, job.id);
      return saved ? report(saved, true) : error('Job unavailable.');
    };
    const server = new Server({ name: 'dalang-workspace', version: '2' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    // Avoid echoing unknown tool names, invalid arguments or raw SDK errors to the caller.
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const { name, arguments: args } = params;
      if (name === 'query') return timed(name, () => {
        const parsed = inputs.query.safeParse(args);
        if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 512) return error('Expected a question within the 512-byte read limit.');
        return submit(parsed.data.question);
      });
      if (name === 'start_job') return timed(name, () => {
        const parsed = inputs.start_job.safeParse(args);
        if (!parsed.success) return error('Expected a prompt, stream_id and thread_root_id.');
        const { prompt, ...target } = parsed.data;
        return submit(prompt, target);
      });
      if (name === 'get_job') return timed(name, () => {
        const parsed = inputs.get_job.safeParse(args);
        if (!parsed.success) return error('Expected a job_id UUID.');
        if (!currentProject()) return revoked();
        const job = store.workspaceJobById(hash, parsed.data.job_id);
        return job ? report(job) : error('Job unavailable.');
      });
      return error('Unknown tool.');
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  for (const method of ['GET', 'DELETE'] as const) app.route({ method, url: INBOUND_PATH,
    handler: (_, reply) => reply.code(405).header('allow', 'POST').send() });
  return { pending };
}
