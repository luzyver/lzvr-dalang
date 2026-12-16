import type { FastifyInstance } from 'fastify';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { sessionHash } from './auth.js';
import { z } from 'zod';
import type { Store, WorkspaceJob } from './store.js';
import { withWorkspaceClient } from './workspace-client.js';

type Target = NonNullable<WorkspaceJob['target']>;

export function botFor(store: Store, hash: string, project: string, target: Target, query = false) {
  const rule = store.workspaceBotRule(hash, project, target.stream_id);
  if (!rule || (query && !rule.query_consent)) return;
  const generation = store.workspaceBotGeneration();
  const token = store.getKv('workspace_bot');
  if (!token) return;
  return { token, ...rule, current: () => {
    const latest = store.workspaceBotRule(hash, project, target.stream_id);
    return store.workspaceBotGeneration() === generation && latest?.id === rule.id &&
      (!query || latest.query_consent === rule.query_consent);
  } };
}

export async function verifyAutomationAuthor(client: Client, stream: string) {
  const identity = await client.callTool({ name: 'whoami', arguments: {} });
  if (identity.isError) throw Error('Identity unavailable');
  const principal = z.object({ kind: z.literal('oauth'), principal_id: z.uuid() }).parse(identity.structuredContent);
  // For all streams the bot verifies the concrete thread and staff author on every request.
  if (stream === '*') return principal.principal_id;
  const access = await client.callTool({ name: 'read_messages', arguments: { stream_id: stream, limit: 1 } });
  if (access.isError) throw Error('Stream unavailable');
  return principal.principal_id;
}

async function verifyBot(client: Client) {
  const identity = await client.callTool({ name: 'whoami', arguments: {} });
  const principal = z.object({ kind: z.literal('bot'), scopes: z.array(z.string()) }).parse(identity.structuredContent);
  if (identity.isError || !principal.scopes.includes('read') || !principal.scopes.includes('write')) {
    throw Error('Bot requires read and write access');
  }
}

export function workspaceBotSettings(app: FastifyInstance, store: Store) {
  const path = '/api/settings/valid-workspace/bot';
  let revision = 0;
  const status = () => ({
    connected: !!store.getKv('workspace_bot'),
  });
  app.get(path, (req, reply) => {
    if (req.user!.id !== null) return reply.code(403).send({ error: 'Owner only' });
    return status();
  });
  app.put(path, { bodyLimit: 4096 }, async (req, reply) => {
    if (req.user!.id !== null) return reply.code(403).send({ error: 'Owner only' });
    const parsed = z.strictObject({ token: z.string().trim().regex(/^vwb_[\w-]+$/) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Enter a Workspace bot token starting with vwb_.' });
    const attempt = ++revision;
    const generation = store.workspaceBotGeneration();
    const current = () => revision === attempt && store.workspaceBotGeneration() === generation;
    const conflict = () => reply.code(409).send({ error: 'Bot settings changed. Reload settings.' });
    try {
      await withWorkspaceClient(parsed.data.token, current, verifyBot);
    } catch {
      if (!current()) return conflict();
      return reply.code(400).send({ error: 'Could not verify a Workspace bot with read and write access.' });
    }
    if (!current()) return conflict();
    store.setWorkspaceBotToken(parsed.data.token);
    return status();
  });
  app.delete(path, (req, reply) => {
    if (req.user!.id !== null) return reply.code(403).send({ error: 'Owner only' });
    revision++;
    store.setWorkspaceBotToken(null);
    return status();
  });
}

// The inbound client supplies both IDs, but reply_in_thread addresses a message by ID alone.
export async function matchesThread(client: Client, target: Target, author: string, sourceHash: string, fresh = false) {
  await verifyBot(client);
  const isRoot = target.source_message_id === target.thread_root_id;
  const result = await client.callTool({ name: 'read_thread', arguments: {
    message_id: target.thread_root_id, limit: isRoot || target.source_seq ? 1 : 50,
    ...(!isRoot && target.source_seq && { after_seq: target.source_seq - 1 }),
  } });
  if (result.isError) throw Error('Thread unavailable');
  const text = Array.isArray(result.content) && result.content.find(part => part.type === 'text');
  const data = result.structuredContent ?? JSON.parse(text?.text ?? '{}');
  const root = data.root;
  if (root?.id !== target.thread_root_id || root.stream_id !== target.stream_id || root.deleted_at) return false;
  const source = isRoot ? root : data.replies?.items?.find((item: { id: string }) => item.id === target.source_message_id);
  if (!source || source.deleted_at || source.stream_id !== target.stream_id ||
      (!isRoot && source.thread_root_id !== root.id) || source.author?.kind !== 'staff' ||
      source.author.id !== author || source.author.is_active === false || typeof source.body_md !== 'string' ||
      sessionHash(source.body_md.trim()) !== sourceHash) return false;
  const age = Date.now() - Date.parse(source.created_at);
  return !fresh || (age >= -60_000 && age <= 15 * 60_000);
}

export function startReplies(store: Store, signal: AbortSignal,
  allowed: (user: string, hash: string, job: WorkspaceJob) => boolean, sanitize: (text: string) => string) {
  let busy = false;
  async function deliver(id: string, hash: string, attempts: number) {
    const job = store.workspaceJobById(hash, id);
    const user = store.workspaceGrantByHash(hash)?.user_key;
    if (!job?.target || !job.conv || (!job.execution && !job.query) || !user) return store.scheduleWorkspaceReply(id, null);
    const target = job.target;
    const bot = botFor(store, hash, job.project, target, !!job.query);
    const active = () => !signal.aborted && !!bot && bot.current() && !!store.workspaceJobById(hash, id) && allowed(user, hash, job);
    const sourceHash = job.sourceHash;
    if (!bot || bot.id !== job.botRule || (job.query && job.queryConsent !== bot.query_consent) || !sourceHash || !target.source_message_id || !active()) return store.scheduleWorkspaceReply(id, null);
    if (job.replyBody === undefined) {
      const outcome = job.query
        ? { status: job.query.status === 'done' ? 'completed' : 'failed', answer: job.query.answer }
        : store.workspaceExecution(job.conv, job.execution!);
      if (outcome.status === 'queued' || outcome.status === 'running') {
        return store.scheduleWorkspaceReply(id, Date.now() + 1000);
      }
      // Freeze the exact payload in encrypted storage before a possibly ambiguous network result.
      job.replyBody = outcome.status === 'completed' ? sanitize(outcome.answer || 'Pekerjaan selesai.').replaceAll('<@', '<\u200b@')
        : 'Pekerjaan gagal atau dihentikan. Periksa status di Dalang.';
      store.saveWorkspaceJob(hash, job);
    }
    const body = job.replyBody;
    if (store.workspaceSendLimited(target.thread_root_id, Date.now())) {
      return store.scheduleWorkspaceReply(id, Date.now() + 60_000);
    }
    if (!store.beginWorkspaceAttempt(id, attempts)) return;
    const sent = await withWorkspaceClient(bot.token, active, async client => {
      if (!await matchesThread(client, target, bot.author, sourceHash) || !active()) return false;
      // Rate-limit the actual send, after the potentially slow Workspace lookups.
      if (!store.reserveWorkspaceSend(target.thread_root_id, Date.now())) {
        store.deferWorkspaceAttempt(id, attempts);
        return;
      }
      const reply = await client.callTool({ name: 'reply_in_thread', arguments: {
        message_id: target.thread_root_id, body_md: body, idempotency_key: id,
      } });
      if (reply.isError) throw Error('Delivery failed');
      return true;
    });
    if (sent === undefined || !active()) return;
    store.scheduleWorkspaceReply(id, null);
    if (!sent) console.warn('Workspace reply blocked', id);
  }
  async function tick() {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const generation = store.workspaceBotGeneration();
      for (const row of store.dueWorkspaceReplies()) {
        if (signal.aborted || store.workspaceBotGeneration() !== generation) break;
        try {
          await deliver(row.id, row.grant_hash, row.reply_attempts);
        } catch {
          if (signal.aborted || store.workspaceBotGeneration() !== generation) break;
          // A failure before the network reservation (e.g. corrupt ciphertext) also has a finite budget.
          try { store.beginWorkspaceAttempt(row.id, row.reply_attempts); }
          catch { console.warn('Workspace reply reschedule failed', row.id); }
          console.warn('Workspace reply attempt failed', row.id);
        }
      }
    } catch { console.warn('Workspace reply queue unavailable'); }
    finally { busy = false; }
  }
  const timer = setInterval(tick, 1000).unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}
