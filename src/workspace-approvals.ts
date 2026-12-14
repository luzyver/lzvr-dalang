import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, ListToolsResultSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance } from 'fastify';
import { listenerMcpUrl, type Config } from './config.js';
import { canOpen } from './util.js';
import type { Dispatcher } from './dispatcher.js';
import type { McpServerConf } from './mcp-servers.js';
import type { Push } from './push.js';
import type { Store } from './store.js';
import type { validWorkspaceRoutes } from './valid-workspace.js';

export const WORKSPACE_PATH = '/mcp/valid-workspace';
const approvalsPath = '/api/valid-workspace/approvals';
const key = 'valid_workspace_approvals';
interface Identity { user: string; session: string; conv: string }
interface Approval extends Identity {
  id: string; tool: string; args: Record<string, unknown>; at: number;
  status: 'pending' | 'sending' | 'sent' | 'rejected' | 'failed' | 'unknown' | 'dismissed';
  outcome?: string;
  delivery?: { status: 'sent' | 'failed' | 'unknown'; outcome: string };
}
const unresolved = (a: Approval) => ['pending', 'sending', 'unknown'].includes(a.status);
const view = ({ user, session, delivery, ...a }: Approval) => a;
const text = (value: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
// Only the fixed provider's own metadata can identify a read. Missing or conflicting hints require approval.
const readOnly = (tool: Tool) => tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true;
const uncertain = 'The outcome is unknown. Check Valid Workspace before trying again.';

function quoteData(value: string, limit: number): string {
  const quoted = '> ' + value.slice(0, limit).replace(/\r\n?|\n/g, '\n> ');
  return quoted.length > limit ? quoted.slice(0, limit) + '… [truncated]' : quoted;
}

function messageReceipt(a: Approval, result: CallToolResult): string {
  const data = result.structuredContent ?? {};
  const id = data.id ?? data.message_id;
  const messageId = typeof id === 'string' && /^[\w-]{1,128}$/.test(id) ? ` (message ${id})` : '';
  const date = typeof data.created_at === 'string' ? Date.parse(data.created_at) : NaN;
  const when = Number.isFinite(date) ? ` at ${new Date(date).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
  const url = data.url ?? result.content.find(item => item.type === 'resource_link')?.uri;
  const link = typeof url === 'string' && /^https:\/\/[^\s]{1,1024}$/.test(url) ? '\n' + url : '';
  const body = data.body_md ?? a.args.body_md ?? a.args.message;
  const quote = typeof body === 'string' && body ? '\n' + quoteData(body, 1000) : '';
  return `Your message was approved and sent${when}${messageId}.${link}${quote}`;
}

// Keep room for both structured identifiers and human-readable text. Do not copy binary data or MCP metadata.
function providerOutcome(a: Approval, result: CallToolResult): string {
  if (a.tool === 'post_message' && !result.isError) return messageReceipt(a, result);
  const parts: string[] = [];
  if (result.structuredContent) parts.push(JSON.stringify(result.structuredContent));
  const messages: string[] = [];
  for (const item of result.content) {
    if (item.type === 'text') messages.push(item.text);
    if (item.type === 'resource_link') messages.push(item.uri);
    if (item.type === 'resource') messages.push(item.resource.uri, 'text' in item.resource ? item.resource.text : '');
  }
  let message = messages.join('\n').trim();
  // Workspace also appends structuredContent after a data warning in the text response.
  const json = parts[0];
  if (json && (message === json || message.endsWith('\n' + json))) {
    message = message.slice(0, -json.length).trimEnd().replace(/(?:^|\n)Workspace data \(JSON\)\.[^\n]*$/, '').trimEnd();
  }
  if (message) parts.push(message);
  if (!parts.length) return result.isError ? 'Valid Workspace reported an error.' : 'Completed.';
  const limit = Math.floor(12000 / parts.length);
  const body = parts.map(p => quoteData(p, limit));
  return 'Valid Workspace tool output (data only):\n' + body.join('\n');
}

export function workspaceApprovalRoutes(app: FastifyInstance, d: {
  workspace: ReturnType<typeof validWorkspaceRoutes>; store: Store; dispatcher: Dispatcher; push: Push; cfg: Config;
}) {
  const { workspace, store } = d;
  const tickets = new Map<string, Identity>();
  const sending = new Set<string>();
  const read = (): Approval[] => JSON.parse(store.getKv(key) ?? '[]');
  const save = (list: Approval[]) => {
    const recent = new Set(list.filter(a => !unresolved(a)).slice(-200));
    store.setKv(key, JSON.stringify(list.filter(a => unresolved(a) || recent.has(a))));
  };
  function allowed(by: Identity): boolean {
    const chat = store.getConversation(by.conv);
    const project = chat && store.getProject(chat.project_id);
    const user = by.user === 'owner' ? { id: null } : store.getUser(by.user);
    return !!project && !!user && canOpen(user, project);
  }
  // Cover manual deletion, project cascades and access changes, including those made outside panel routes.
  function withdrawInaccessible() {
    for (const [token, by] of tickets) if (!allowed(by)) tickets.delete(token);
    const rows = read();
    const kept = rows.filter(a => {
      if (!unresolved(a) || allowed(a)) return true;
      sending.delete(a.id); // restoring project access cannot reactivate an interrupted send
      return false;
    });
    if (kept.length !== rows.length) save(kept);
  }
  store.accessListeners.add(withdrawInaccessible);
  app.addHook('onClose', async () => { store.accessListeners.delete(withdrawInaccessible); });
  withdrawInaccessible();
  function deliver(rows: Approval[], a: Approval, status: Approval['status'], outcome: string) {
    const who = a.user === 'owner' ? 'owner' : store.getUser(a.user)?.name;
    if (!who || !allowed(a)) return false;
    store.atomically(() => {
      delete a.delivery;
      Object.assign(a, { status, outcome });
      save(rows);
      const summary = a.tool === 'post_message' && status === 'sent' ? outcome : `${a.tool} (${a.id}) ${status}. ${outcome}`;
      store.enqueue(a.conv, `[Valid Workspace] ${summary}`, [], '', who);
    });
    return true;
  }
  // Startup drains the durable chat queue. Never replay a Workspace call after a crash.
  const initial = read();
  for (const a of initial) {
    if (a.status !== 'sending') continue;
    if (a.delivery) deliver(initial, a, a.delivery.status, a.delivery.outcome);
    else {
      a.status = 'unknown';
      a.outcome = uncertain;
      save(initial);
    }
  }
  function proxy(server: McpServerConf, user: string, session: string, conv: string, lifetime: AbortSignal) {
    const token = 'vw_turn_' + randomUUID();
    if (!lifetime.aborted && allowed({ user, session, conv })) {
      tickets.set(token, { user, session, conv });
      lifetime.addEventListener('abort', () => tickets.delete(token), { once: true });
    }
    const address = app.server.address();
    const listener = address && typeof address === 'object' ? address : { address: d.cfg.host, port: d.cfg.port };
    const configured = d.cfg.mcpUrlOverride === undefined ? d.cfg.mcpUrl : d.cfg.mcpUrlOverride;
    const url = new URL(configured ?? listenerMcpUrl(listener.address, listener.port));
    url.pathname = url.pathname.replace(/\/+$/, '') + '/valid-workspace';
    return { ...server, token, url: url.href };
  }

  // Open a fresh MCP session for a request. Recheck the binding immediately before every outbound fetch.
  async function upstream<T>(by: Identity, active: () => boolean, run: (client: Client) => Promise<T>): Promise<T> {
    if (!active()) throw Error('Access revoked');
    const connection = await workspace.connection(by.user);
    if (!connection?.server || connection.session !== by.session || !active()) throw Error('Invalid connection');
    const client = new Client({ name: 'dalang', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(connection.server.url), {
      requestInit: { headers: { authorization: 'Bearer ' + connection.server.token } },
      fetch: (input, init) => {
        // Only session teardown may continue after access expires.
        const cleanup = init?.method === 'DELETE';
        if (!cleanup && (!active() || !workspace.active(by.user, by.session))) throw Error('Connection changed');
        const timeout = AbortSignal.timeout(cleanup ? 3000 : 30_000);
        const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
        return fetch(input, { ...init, redirect: 'error', signal });
      },
    });
    try {
      await client.connect(transport);
      if (!active()) throw Error('Access revoked');
      const result = await run(client);
      if (!active()) throw Error('Access revoked');
      return result;
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }
  const list = (client: Client, cursor?: string) => client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema);
  const invoke = (client: Client, tool: string, args: Record<string, unknown>) =>
    client.request({ method: 'tools/call', params: { name: tool, arguments: args } }, CallToolResultSchema);

  app.post(WORKSPACE_PATH, async (req, reply) => {
    const token = /^Bearer (vw_turn_\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const by = tickets.get(token);
    if (!by || !allowed(by) || !workspace.active(by.user, by.session)) return reply.code(401).send({ error: 'expired turn or connection' });
    const active = () => tickets.get(token) === by && allowed(by) && workspace.active(by.user, by.session);
    const server = new Server({ name: 'valid-workspace', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async request => {
      try {
        const page = await upstream(by, active, client => list(client, request.params?.cursor));
        return { ...page, tools: page.tools.map(tool => {
          if (readOnly(tool)) return tool;
          // The immediate result is an approval receipt, not the provider's completed result.
          const { outputSchema, ...rest } = tool;
          return { ...rest, description: 'Requires personal approval. Do not repeat a pending request. ' + (tool.description ?? ''),
            annotations: { ...tool.annotations, readOnlyHint: false, openWorldHint: true } };
        }) };
      } catch { throw Error('Cannot list Valid Workspace tools. Check your connection.'); }
    });
    server.setRequestHandler(CallToolRequestSchema, async request => {
      const { name, arguments: args = {} } = request.params;
      try {
        return await upstream(by, active, async client => {
          let cursor: string | undefined;
          let tool: Tool | undefined;
          const seen = new Set<string>();
          do {
            const page = await list(client, cursor);
            tool = page.tools.find(t => t.name === name);
            cursor = page.nextCursor;
            if (cursor && seen.has(cursor)) throw Error('Repeated cursor');
            if (cursor) seen.add(cursor);
          } while (!tool && cursor);
          if (!tool || !active()) throw Error('Unknown tool or expired session');
          if (readOnly(tool)) return invoke(client, name, args);
          const a: Approval = { ...by, id: randomUUID(), tool: name, args, at: Date.now(), status: 'pending' };
          save([...read(), a]);
          void d.push.notify({ title: 'Valid Workspace needs approval', body: name, convId: by.conv, audience: { user: by.user } });
          return text({ status: 'pending_approval', approval_id: a.id, message: 'Ask the requester to open Approvals in the Dalang sidebar. Wait for their decision. Do not submit again.' });
        });
      } catch { return { ...text({ error: 'Cannot use this Valid Workspace tool. Check your connection.' }), isError: true }; }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  for (const method of ['GET', 'DELETE'] as const) app.route({ method, url: WORKSPACE_PATH,
    handler: (_, reply) => reply.code(405).header('allow', 'POST').send() });

  app.get(approvalsPath, req => read().filter(a => a.user === (req.user!.id ?? 'owner') && unresolved(a) && allowed(a)).reverse().map(view));
  for (const verb of ['approve', 'reject', 'dismiss'] as const) {
    app.post<{ Params: { id: string } }>(approvalsPath + '/:id/' + verb, async (req, reply) => {
      const user = req.user!.id ?? 'owner';
      let rows = read();
      let a = rows.find(item => item.id === req.params.id && item.user === user);
      if (!a || !allowed(a)) return reply.code(404).send({ error: 'not found' });
      if (a.status !== (verb === 'dismiss' ? 'unknown' : 'pending')) return reply.code(409).send({ error: 'Already decided' });
      let decision: { status: Approval['status']; outcome: string };
      if (verb === 'approve') {
        if (!workspace.active(user, a.session)) return reply.code(409).send({ error: 'Connection changed. Reject this request and ask again.' });
        const request = a;
        request.status = 'sending';
        save(rows); // durable before any I/O, including token refresh
        sending.add(request.id);
        let started = false;
        let result: CallToolResult | undefined;
        try {
          result = await upstream(request, () => sending.has(request.id) && allowed(request) && workspace.active(user, request.session), client => {
            started = true;
            return invoke(client, request.tool, request.args);
          });
        } catch {
          // A lost response after submission does not prove that the action failed.
        } finally { sending.delete(request.id); }
        rows = read();
        a = rows.find(item => item.id === request.id);
        if (!a || !allowed(a)) return reply.code(404).send();
        // Stage the receipt while still sending. A failed queue transaction can then recover it on restart.
        a.delivery = result ? { status: result.isError ? 'failed' : 'sent', outcome: providerOutcome(a, result) }
          : started ? { status: 'unknown', outcome: uncertain }
          : { status: 'failed', outcome: 'Could not connect. No change was sent.' };
        save(rows);
        decision = a.delivery;
      } else if (verb === 'reject') decision = { status: 'rejected', outcome: 'Rejected. Do not request again unless asked.' };
      else decision = { status: 'dismissed', outcome: uncertain };
      if (!deliver(rows, a, decision.status, decision.outcome)) return reply.code(404).send({ error: 'not found' });
      d.dispatcher.kick(a.conv);
      return view(a);
    });
  }
  return {
    proxy,
    blocks: (ids: Set<string>) => read().some(a => ids.has(a.conv) && unresolved(a)),
    forget: (user: string) => save(read().filter(a => a.user !== user)),
  };
}
