import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sessionHash } from './auth.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { canOpen } from './util.js';

export const INBOUND_PATH = '/mcp/workspace';
export const inboundSettings = '/api/settings/valid-workspace/inbound';
export const projectIds = z.array(z.string().uuid()).min(1).max(200).refine(ids => new Set(ids).size === ids.length);
const base = '/oauth/workspace';
const resourceMetadata = '/.well-known/oauth-protected-resource';
const serverMetadata = '/.well-known/oauth-authorization-server';
const consent = inboundSettings + '/oauth/:id';
export const publicOAuthPaths = new Set([resourceMetadata, resourceMetadata + INBOUND_PATH, serverMetadata,
  ...['/register', '/authorize', '/token', '/revoke'].map(s => base + s)]);
const secret = () => randomBytes(32).toString('base64url');
const accessSeconds = 3600;
const retiredAccessMs = 60_000;
const refreshMs = 30 * 86400_000;
const methods = ['none', 'client_secret_basic', 'client_secret_post'] as const;
const scope = 'workspace';
const registration = z.object({
  redirect_uris: z.array(z.string().max(2048)).min(1).max(8),
  token_endpoint_auth_method: z.enum(methods).default('none'),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
  scope: z.literal(scope).optional(),
});
const authorize = z.object({
  response_type: z.literal('code'), client_id: z.string().uuid(), redirect_uri: z.string().max(2048),
  code_challenge_method: z.literal('S256'), code_challenge: z.string().regex(/^[\w-]{43}$/),
  resource: z.string(), scope: z.literal(scope).optional(), state: z.string().max(2048).optional(),
});
type Authorization = z.infer<typeof authorize>;
interface Binding { user: string; revision: string | null }
interface Pending { auth: Authorization; expires: number; binding?: Binding }
interface Code extends Binding { auth: Authorization; expires: number; projects: string[]; databaseRead: boolean }
interface Client { id: string; redirects: string; method: typeof methods[number]; secret_hash: string | null }
interface Session { grant_hash: string; access_hash: string; refresh_until: number }

function issuerFor(cfg: Config) {
  if (cfg.authBypass || !cfg.origin) return;
  const url = URL.parse(cfg.origin);
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  if (url.protocol === 'https:' && !url.port) return url.origin;
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
}

// Only the Workspace service may register callbacks. Never fetch client metadata or derive an issuer from Host.
function validRedirect(value: string) {
  const url = URL.parse(value);
  return !!url && url.origin === 'https://workspace.val.id' && !url.username && !url.password && !value.includes('#')
    && !/[\s\\]/.test(value) && !['state', 'code', 'error', 'iss'].some(k => url.searchParams.has(k));
}
function redirect(auth: Authorization, issuer: string, code?: string) {
  const url = new URL(auth.redirect_uri);
  if (auth.state !== undefined) url.searchParams.set('state', auth.state);
  url.searchParams.set('iss', issuer);
  if (code) url.searchParams.set('code', code);
  else url.searchParams.set('error', 'access_denied');
  return { redirect: url.href };
}

function formFields(body: unknown) {
  if (typeof body !== 'string') return;
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of new URLSearchParams(body)) {
    if (Object.hasOwn(values, key)) return;
    values[key] = value;
  }
  return values;
}

export function workspaceOAuthRoutes(app: FastifyInstance, store: Store, cfg: Config) {
  const issuer = issuerFor(cfg);
  const resource = issuer && issuer + INBOUND_PATH;
  const { db } = store;

  // The stable grant, not the rotating access token, owns all project memberships and jobs.
  function resolve(token: string) {
    if (/^dwm_[\w-]{43}$/.test(token)) {
      const grant = store.workspaceGrantByHash(sessionHash(token));
      return grant?.kind === 'token' ? { grant, expired: false } : null;
    }
    if (!resource || !/^dwa_[\w-]{43}$/.test(token)) return null;
    const hash = sessionHash(token);
    const row = db.prepare('SELECT grant_hash,access_until FROM workspace_oauth_sessions WHERE access_hash=? AND resource=?')
      .get(hash, resource);
    if (!row) {
      // Delayed requests may carry a rotated token. It can only be rejected, never used to load a grant.
      const retired = db.prepare(`SELECT 1 FROM workspace_oauth_retired r
        JOIN workspace_oauth_sessions s ON s.grant_hash=r.grant_hash
        WHERE r.access_hash=? AND s.resource=? AND r.expires_at>?`).get(hash, resource, Date.now());
      return retired ? { grant: null, expired: true } : null;
    }
    // Only an exact match for this resource is a known credential awaiting refresh.
    if (Number(row.access_until) <= Date.now()) return { grant: null, expired: true };
    return { grant: store.workspaceGrantByHash(String(row.grant_hash)), expired: false };
  }
  const api = { resolve, resource, challenge: issuer ? `Bearer resource_metadata="${issuer + resourceMetadata + INBOUND_PATH}", scope="${scope}"` : 'Bearer' };
  if (!issuer || !resource) return api;

  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
  const limits = new Map<string, { count: number; until: number }>();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, item] of pending) if (item.expires <= now) pending.delete(key);
    for (const [key, item] of codes) if (item.expires <= now) codes.delete(key);
    for (const [key, item] of limits) if (item.until <= now) limits.delete(key);
    db.prepare('DELETE FROM workspace_oauth_retired WHERE expires_at<=?').run(now);
    if (db.prepare('DELETE FROM workspace_grants WHERE hash IN (SELECT grant_hash FROM workspace_oauth_sessions WHERE refresh_until<=?)').run(now).changes) {
      store.workspaceAccessChanged();
    }
    db.prepare('DELETE FROM workspace_oauth_clients WHERE created_at<? AND id NOT IN (SELECT client_id FROM workspace_oauth_sessions)').run(now - 90 * 86400_000);
  }, 60_000).unref();
  app.addHook('onClose', async () => { clearInterval(cleanup); pending.clear(); codes.clear(); });

  const clientById = (id: string) => db.prepare('SELECT * FROM workspace_oauth_clients WHERE id=?').get(id) as unknown as Client | undefined;
  const userProjects = (user: string) => {
    const caller = user === 'owner' ? { id: null } : store.getUser(user);
    return caller ? store.listProjects().filter(p => canOpen(caller, p)).map(({ id, name, path }) => ({ id, name, path })) : [];
  };
  const eligible = (user: string, ids: string[]) => {
    const allowed = new Set(userProjects(user).map(p => p.id));
    return ids.every(id => allowed.has(id));
  };
  const invalid = (reply: FastifyReply, error = 'invalid_request', status = 400) => reply.code(status).send({ error });
  const issue = (grant: string, client: Client, until: number) => {
    const access_token = 'dwa_' + secret();
    const refresh_token = 'dwr_' + secret();
    const expires_in = Math.min(accessSeconds, Math.floor((until - Date.now()) / 1000));
    db.prepare(`INSERT INTO workspace_oauth_sessions(grant_hash,client_id,resource,access_hash,access_until,refresh_hash,refresh_until)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(grant_hash) DO UPDATE SET access_hash=excluded.access_hash,
      access_until=excluded.access_until,refresh_hash=excluded.refresh_hash`)
      .run(grant, client.id, resource, sessionHash(access_token), Date.now() + expires_in * 1000, sessionHash(refresh_token), until);
    return { token_type: 'Bearer', access_token, refresh_token, expires_in, scope };
  };
  function authenticate(req: FastifyRequest, fields: Record<string,string>) {
    let id = fields.client_id;
    let password = fields.client_secret;
    const header = req.headers.authorization;
    if (header) {
      if (id || password || !header.startsWith('Basic ')) return;
      const pair = Buffer.from(header.slice(6), 'base64').toString().split(':');
      if (pair.length !== 2) return;
      [id, password] = pair;
    }
    if (!id) return;
    const client = clientById(id);
    if (!client) return;
    if (client.method === 'none') return !header && !password ? client : undefined;
    if ((client.method === 'client_secret_basic') !== !!header || !password || !client.secret_hash) return;
    return timingSafeEqual(Buffer.from(sessionHash(password)), Buffer.from(client.secret_hash)) ? client : undefined;
  }

  // Consent requires a panel credential. Bind the review to the account that opened it and a single grant revision.
  app.get<{Params:{id:string}}>(consent, (req, reply) => {
    reply.header('cache-control', 'no-store');
    const item = pending.get(req.params.id);
    if (!item || item.expires <= Date.now()) return invalid(reply, 'Sign-in expired. Reconnect from Workspace.');
    const user = req.user!.id ?? 'owner';
    if (item.binding && item.binding.user !== user) return invalid(reply, 'Account changed.', 403);
    const { grant, revision } = store.workspaceConnection(user);
    if (item.binding && item.binding.revision !== revision) return invalid(reply, 'Connection changed. Reconnect from Workspace.', 409);
    item.binding ??= { user, revision };
    return { projects: userProjects(user), account: req.user!.name, replacing: !!grant,
      callback: new URL(item.auth.redirect_uri).origin };
  });
  app.post<{Params:{id:string}}>(consent, (req, reply) => {
    reply.header('cache-control', 'no-store');
    const item = pending.get(req.params.id);
    if (!item?.binding || item.expires <= Date.now()) return invalid(reply, 'Sign-in expired. Reconnect from Workspace.');
    const { user } = item.binding;
    if ((req.user!.id ?? 'owner') !== user || (req.headers.origin && req.headers.origin !== issuer)) return invalid(reply, 'Account or origin changed.', 403);
    const parsed = z.discriminatedUnion('approve', [
      z.object({ approve: z.literal(true), project_ids: projectIds, database_read: z.boolean().default(false) }), z.object({ approve: z.literal(false) }),
    ]).safeParse(req.body);
    if (!parsed.success) return invalid(reply, 'Select at least one project.');
    if (!parsed.data.approve) {
      pending.delete(req.params.id);
      return redirect(item.auth, issuer);
    }
    if (store.workspaceConnection(user).revision !== item.binding.revision) return invalid(reply, 'Connection changed. Reconnect from Workspace.', 409);
    if (!eligible(user, parsed.data.project_ids)) return invalid(reply, 'Project unavailable.', 404);
    pending.delete(req.params.id);
    const code = secret();
    codes.set(sessionHash(code), { ...item.binding, auth: item.auth, projects: parsed.data.project_ids,
      databaseRead: parsed.data.database_read, expires: Date.now() + 60_000 });
    return redirect(item.auth, issuer, code);
  });

  app.register(async oauth => {
    oauth.addContentTypeParser('application/x-www-form-urlencoded', {parseAs: 'string'}, (_req, body, done) => done(null, body));
    oauth.addHook('onRequest', async (req, reply) => {
      reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').header('x-content-type-options','nosniff');
      if (req.routeOptions.url?.startsWith('/.well-known/')) return;
      let window = limits.get(req.ip);
      if (!window || window.until <= Date.now()) {
        if (limits.size >= 10000 && !window) return invalid(reply, 'temporarily_unavailable', 429);
        window = { count: 0, until: Date.now() + 60_000 };
        limits.set(req.ip, window);
      }
      if (++window.count > 120) return invalid(reply, 'temporarily_unavailable', 429);
    });
    for (const url of [resourceMetadata, resourceMetadata + INBOUND_PATH]) {
      oauth.get(url, () => ({resource, authorization_servers:[issuer], scopes_supported:[scope], bearer_methods_supported:['header']}));
    }
    oauth.get(serverMetadata, () => ({
      issuer, authorization_endpoint: issuer + base + '/authorize', token_endpoint: issuer + base + '/token',
      registration_endpoint: issuer + base + '/register', revocation_endpoint: issuer + base + '/revoke',
      response_types_supported:['code'], grant_types_supported:['authorization_code','refresh_token'],
      code_challenge_methods_supported:['S256'], token_endpoint_auth_methods_supported: methods,
      scopes_supported:[scope], authorization_response_iss_parameter_supported:true,
    }));
    oauth.post(base + '/register', { bodyLimit: 16384 }, (req, reply) => {
      const parsed = registration.safeParse(req.body);
      if (!parsed.success) return invalid(reply, 'invalid_client_metadata');
      const { redirect_uris, token_endpoint_auth_method: method, grant_types, response_types } = parsed.data;
      if (!redirect_uris.every(validRedirect)) return invalid(reply, 'invalid_redirect_uri');
      if ((grant_types && !grant_types.includes('authorization_code')) || (response_types && !response_types.length)) return invalid(reply, 'invalid_client_metadata');
      if (Number(db.prepare('SELECT count(*) AS n FROM workspace_oauth_clients').get()?.n) >= 10000) return invalid(reply, 'temporarily_unavailable', 503);
      const client_id = randomUUID();
      const client_secret = method === 'none' ? undefined : 'dws_' + secret();
      db.prepare('INSERT INTO workspace_oauth_clients(id,redirects,method,secret_hash,created_at) VALUES(?,?,?,?,?)')
        .run(client_id, JSON.stringify(redirect_uris), method, client_secret ? sessionHash(client_secret) : null, Date.now());
      return reply.code(201).send({ client_id, client_id_issued_at:Math.floor(Date.now()/1000), redirect_uris,
        ...(client_secret && { client_secret, client_secret_expires_at:0 }), token_endpoint_auth_method:method,
        grant_types:['authorization_code','refresh_token'], response_types:['code'], scope });
    });
    oauth.get(base + '/authorize', (req, reply) => {
      const parsed = authorize.safeParse(req.query);
      if (!parsed.success || parsed.data.resource !== resource) return invalid(reply);
      const auth = parsed.data;
      const client = clientById(auth.client_id);
      if (!client || !validRedirect(auth.redirect_uri) || !JSON.parse(client.redirects).includes(auth.redirect_uri)) return invalid(reply);
      if (pending.size + codes.size >= 2000) return invalid(reply, 'temporarily_unavailable', 503);
      const nonce = secret();
      pending.set(nonce, { auth, expires: Date.now() + 600_000 });
      return reply.redirect(issuer + '/#workspace-connect=' + nonce);
    });
    for (const route of ['/token', '/revoke']) oauth.post(base + route, { bodyLimit:16384 }, (req, reply) => {
      if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') return invalid(reply);
      const fields = formFields(req.body);
      if (!fields) return invalid(reply);
      const client = authenticate(req, fields);
      if (!client) return invalid(reply, 'invalid_client', 401);
      if (route === '/revoke') {
        if (!fields.token) return invalid(reply);
        const hash = sessionHash(fields.token);
        if (db.prepare(`DELETE FROM workspace_grants WHERE hash IN (SELECT grant_hash FROM workspace_oauth_sessions
          WHERE client_id=? AND resource=? AND (access_hash=? OR refresh_hash=?))`).run(client.id, resource, hash, hash).changes) store.workspaceAccessChanged();
        return reply.code(200).send({});
      }
      if (fields.resource !== resource) return invalid(reply, 'invalid_target');
      if (fields.scope !== undefined && fields.scope !== scope) return invalid(reply, 'invalid_scope');
      let tokens: ReturnType<typeof issue> | undefined;
      if (fields.grant_type === 'authorization_code') {
        const key = sessionHash(fields.code ?? '');
        const code = codes.get(key);
        if (!code || code.expires <= Date.now() || code.auth.client_id !== client.id || code.auth.redirect_uri !== fields.redirect_uri
          || !fields.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(fields.code_verifier)
          || createHash('sha256').update(fields.code_verifier).digest('base64url') !== code.auth.code_challenge
          || !eligible(code.user, code.projects) || code.revision !== store.workspaceConnection(code.user).revision) return invalid(reply, 'invalid_grant');
        codes.delete(key);
        const grant = sessionHash(secret());
        store.atomically(() => {
          store.setWorkspaceGrant(code.user, grant, code.projects, 'oauth', code.databaseRead);
          tokens = issue(grant, client, Date.now() + refreshMs);
        });
      } else if (fields.grant_type === 'refresh_token') {
        const hash = sessionHash(fields.refresh_token ?? '');
        store.atomically(() => {
          const row = db.prepare('SELECT grant_hash,access_hash,refresh_until FROM workspace_oauth_sessions WHERE refresh_hash=? AND client_id=? AND resource=?')
            .get(hash, client.id, resource) as unknown as Session | undefined;
          if (!row) {
            // A consumed refresh token for this client invalidates only its own token family.
            if (db.prepare(`DELETE FROM workspace_grants WHERE hash IN (SELECT s.grant_hash FROM workspace_oauth_used u
              JOIN workspace_oauth_sessions s ON s.grant_hash=u.grant_hash WHERE u.hash=? AND s.client_id=? AND s.resource=?)`)
              .run(hash, client.id, resource).changes) store.workspaceAccessChanged();
            return;
          }
          if (row.refresh_until <= Date.now() + 1000) return;
          db.prepare('INSERT INTO workspace_oauth_used(hash,grant_hash) VALUES (?,?)').run(hash, row.grant_hash);
          db.prepare('INSERT INTO workspace_oauth_retired(access_hash,grant_hash,expires_at) VALUES (?,?,?)')
            .run(row.access_hash, row.grant_hash, Date.now() + retiredAccessMs);
          tokens = issue(row.grant_hash, client, row.refresh_until);
        });
      } else return invalid(reply, 'unsupported_grant_type');
      return tokens ?? invalid(reply, 'invalid_grant');
    });
  });
  return api;
}
