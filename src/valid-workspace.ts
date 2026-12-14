import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pkce } from './clickup-mcp.js';
import { VALID_WORKSPACE_SERVER, type McpServerConf } from './mcp-servers.js';
import type { Store } from './store.js';

const issuer = 'https://workspace.val.id';
const resource = issuer + '/mcp';
/** Match the provider after the same host, default-port and dot-segment normalization used by HTTP clients. */
export function isWorkspaceEndpoint(raw: string): boolean {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.port || url.hostname.replace(/\.$/, '') !== 'workspace.val.id') return false;
  try {
    const pathname = decodeURIComponent(url.pathname).replace(/\/+/g, '/').replace(/\/$/, '');
    return pathname === '/mcp';
  } catch { return false; }
}
const path = '/api/settings/valid-workspace';
const key = 'valid_workspace';
interface Grant { access: string; refresh: string; expires: number }
interface Account { session?: string; clientId: string; write: boolean; grant: Grant }
// null keeps the personal selection without credentials until the user signs in again.
interface Saved { send: boolean; clients: Record<string, string>; users: Record<string, Account | null> }
const userKey = (req: FastifyRequest) => req.user!.id ?? 'owner';
const scope = (write: boolean) => write ? 'read write' : 'read';

class RevokedGrant extends Error {}

async function request(endpoint: string, body: URLSearchParams | object) {
  const form = body instanceof URLSearchParams;
  const res = await fetch(issuer + '/oauth/' + endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? body : JSON.stringify(body),
  });
  const data = await res.json() as Record<string, unknown>;
  if (!res.ok && data.error === 'invalid_grant') throw new RevokedGrant();
  if (!res.ok) throw new Error('OAuth request failed');
  return data;
}

async function exchange(clientId: string, write: boolean, params: Record<string, string>): Promise<Grant> {
  const data = await request('token', new URLSearchParams({ client_id: clientId, resource, ...params }));
  if ((data.scope !== undefined && data.scope !== scope(write) && !(write && data.scope === 'write read')) || typeof data.access_token !== 'string' || !data.access_token ||
      typeof data.expires_in !== 'number' || data.expires_in <= 0) throw new Error('Invalid grant');
  return {
    access: data.access_token, expires: Date.now() + data.expires_in * 1000,
    refresh: typeof data.refresh_token === 'string' ? data.refresh_token : params.refresh_token ?? '',
  };
}

export function validWorkspaceRoutes(app: FastifyInstance, store: Store, origin?: string) {
  const load = (): Saved => {
    const saved = JSON.parse(store.getKv(key) ?? '{}');
    if (saved.users) return saved;
    // A connection saved before personal sign-ins belongs only to the owner.
    const users: Record<string, Account | null> = {};
    if (saved.grant) users.owner = { clientId: saved.clientId, grant: saved.grant, write: false };
    return { send: false, clients: {}, users };
  };
  const save = (value: Saved) => store.setKv(key, JSON.stringify(value));
  // Connections created before approval support have no stable session ID yet.
  const initial = load();
  let changed = false;
  for (const account of Object.values(initial.users)) if (account?.write && !account.session) {
    account.session = randomUUID();
    changed = true;
  }
  if (changed) save(initial);
  const pending = new Map<string, {
    state: string; verifier: string; expires: number; clientId: string; redirect: string; write: boolean;
  }>();
  const status = (id: string) => {
    const { users, send } = load();
    const account = users[id];
    const g = account?.grant;
    const connected = Boolean(g && (g.refresh || g.expires > Date.now()) && (!account?.write || send));
    return { connected, send, write: connected && account?.write === true, ...(account === null && { reauthorize: true }) };
  };
  function forget(id: string) {
    pending.delete(id);
    const saved = load();
    if (Object.hasOwn(saved.users, id)) {
      delete saved.users[id];
      save(saved);
    }
  }
  app.get(path, req => status(userKey(req)));
  app.delete(path, req => {
    const id = userKey(req);
    forget(id);
    return status(id);
  });
  app.put<{ Body: { send: boolean } }>(path, {
    schema: { body: { type: 'object', required: ['send'], additionalProperties: false, properties: { send: { type: 'boolean' } } } },
  }, (req, reply) => {
    if (req.user!.id !== null) return reply.code(403).send({ error: 'owner only' });
    const saved = load();
    saved.send = req.body.send;
    if (!saved.send) {
      // Removing a write grant also invalidates outstanding tickets and approval requests.
      for (const [id, a] of Object.entries(saved.users)) if (a?.write) saved.users[id] = null;
      for (const [id, p] of pending) if (p.write) pending.delete(id);
    }
    save(saved);
    return status('owner');
  });
  app.post<{ Body: { write?: boolean } }>(path + '/oauth/start', async (req, reply) => {
    const id = userKey(req);
    const write = req.body?.write === true;
    const saved = load();
    if (write && !saved.send) return reply.code(403).send({ error: 'The owner has disabled write access.' });
    const url = URL.parse(origin ?? req.headers.origin ?? '');
    if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
      return reply.code(400).send({ error: 'Open Dalang over HTTPS or localhost.' });
    }
    const redirect = url.origin + '/';
    const clientKey = redirect + ' ' + scope(write);
    const { state, verifier, challenge } = pkce('vw_');
    const now = Date.now();
    for (const [user, p] of pending) if (p.expires <= now) pending.delete(user);
    const attempt = { state, verifier, clientId: '', redirect, write, expires: now + 600_000 };
    pending.set(id, attempt);
    try {
      const clientId = saved.clients[clientKey] ?? (await request('register', {
        client_name: 'Dalang', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: scope(write),
      })).client_id;
      if (typeof clientId !== 'string' || !clientId || pending.get(id) !== attempt) throw new Error();
      if (!saved.clients[clientKey]) {
        const latest = load();
        latest.clients[clientKey] = clientId;
        save(latest);
      }
      attempt.clientId = clientId;
      const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', state, resource, scope: scope(write) });
      return { url: issuer + '/oauth/authorize?' + query };
    } catch { return reply.code(502).send({ error: 'Could not register Dalang with Valid Workspace.' }); }
  });
  app.post<{ Body: { state?: string; code?: string; iss?: string } }>(path + '/oauth/finish', async (req, reply) => {
    const id = userKey(req);
    const p = pending.get(id);
    const { state, code, iss } = req.body ?? {};
    if (!p || !p.clientId || !state || state !== p.state || iss !== issuer || typeof code !== 'string' || !code || p.expires <= Date.now()) {
      return reply.code(400).send({ error: 'Invalid or expired sign-in. Please reconnect.' });
    }
    p.state = ''; // Consume once, but keep the attempt cancellable while exchanging the code.
    try {
      const grant = await exchange(p.clientId, p.write, { grant_type: 'authorization_code', code, code_verifier: p.verifier, redirect_uri: p.redirect });
      const saved = load();
      if (pending.get(id) !== p || (p.write && !saved.send)) throw new Error();
      saved.users[id] = { session: randomUUID(), clientId: p.clientId, write: p.write, grant };
      save(saved);
      return status(id);
    } catch { return reply.code(502).send({ error: 'Could not obtain access to Valid Workspace.' }); }
    finally { if (pending.get(id) === p) pending.delete(id); }
  });

  // A refresh token may rotate. Share one request only among turns by the same user.
  const refreshing = new Map<string, Promise<void>>();
  async function refresh(id: string, account: Account) {
    const { grant, clientId, write } = account;
    let next: Grant | undefined;
    try {
      next = await exchange(clientId, write, { grant_type: 'refresh_token', refresh_token: grant.refresh, scope: scope(write) });
    } catch (error) {
      if (!(error instanceof RevokedGrant)) return;
    }
    const latest = load();
    if (latest.users[id]?.grant.refresh !== grant.refresh || latest.users[id]?.grant.access !== grant.access) return;
    if (next && (!write || latest.send)) latest.users[id] = { ...account, grant: next };
    else latest.users[id] = null;
    save(latest);
  }
  // An unavailable personal connection still takes precedence over a shared server for this turn.
  async function connection(id: string): Promise<{ server?: McpServerConf; session?: string } | undefined> {
    if (!id) return;
    const saved = load();
    const account = saved.users[id];
    if (account === undefined) return;
    if (account === null || (account.write && !saved.send)) return {};
    if (account.grant.refresh && account.grant.expires <= Date.now() + 60_000) {
      if (!refreshing.has(id)) refreshing.set(id, refresh(id, account).finally(() => refreshing.delete(id)));
      await refreshing.get(id);
    }
    const { users, send } = load();
    const current = users[id];
    if (!current || current.grant.expires <= Date.now() || (current.write && !send)) return {};
    if (current.write && !current.session) return {};
    return { session: current.write ? current.session : undefined, server: { name: VALID_WORKSPACE_SERVER, enabled: true, allUsers: false, url: resource, token: current.grant.access, command: '', args: [], env: {} } };
  }
  function active(id: string, session: string) {
    const saved = load();
    const account = saved.users[id];
    return Boolean(session && saved.send && account?.write && account.session === session);
  }
  return { connection, active, forget };
}
