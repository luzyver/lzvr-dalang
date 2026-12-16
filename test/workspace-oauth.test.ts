import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { AUTH } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

const origin = 'https://dalang.example.com';
const resource = origin + '/mcp/workspace';
const redirect_uri = 'https://workspace.val.id/oauth/callback';
const root = '/oauth/workspace';
const settings = '/api/settings/valid-workspace/inbound';
const metadata = '/.well-known/oauth-protected-resource/mcp/workspace';
const apps: ReturnType<typeof setupApp>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const t of apps.splice(0)) await t.app.close();
});

async function boot(method = 'none') {
  const t = setupApp({}, { cfg: { origin } });
  apps.push(t);
  const a = t.store.createProject('Notariat', t.root);
  const b = t.store.createProject('Koperasi', t.root);
  const privateProject = t.store.createProject('My private project', t.root, 'read-only', 'owner');
  const sari = await mkUser(t, 'sari');
  const headers = bearer(sari.token);
  const register = (redirect = redirect_uri) => t.app.inject({ method: 'POST', url: root + '/register',
    payload: { client_name: 'Valid Workspace', redirect_uris: [redirect], token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } });
  const registered = await register();
  expect(registered.statusCode).toBe(201);
  const { client_id, client_secret } = registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const start = (changes = {}) => t.app.inject({ url: root + '/authorize', query: { response_type: 'code', client_id, redirect_uri,
    code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'my-state', ...changes } });
  const consent = async (account = headers) => {
    const r = await start();
    expect(r.statusCode).toBe(302);
    const url = new URL(r.headers.location!);
    expect(url.origin).toBe(origin);
    expect(url.hash).toMatch(/^#workspace-connect=/);
    const path = settings + '/oauth/' + url.hash.split('=')[1];
    const view = await t.app.inject({ url: path, headers: account });
    expect(view.statusCode).toBe(200);
    expect(view.body).not.toContain(privateProject.name);
    expect(view.json().projects.map((p: { id: string }) => p.id).sort()).toEqual([a.id, b.id].sort());
    const decide = (ids: string[], auth = account, approve = true) => t.app.inject({ method: 'POST', url: path, headers: auth,
      payload: { approve, project_ids: ids } });
    return { path, decide };
  };
  const authorize = async (account = headers) => {
    const { decide } = await consent(account);
    const r = await decide([a.id, b.id]);
    expect(r.statusCode).toBe(200);
    const url = new URL(r.json().redirect);
    expect(url.origin + url.pathname).toBe(redirect_uri);
    expect(url.searchParams.get('state')).toBe('my-state');
    expect(url.searchParams.get('iss')).toBe(origin);
    expect(url.searchParams.has('access_token')).toBe(false);
    return url.searchParams.get('code')!;
  };
  const form = (route: string, args: Record<string, string>) => t.app.inject({ method: 'POST', url: root + route,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({client_id, ...(client_secret && {client_secret}), ...args}).toString() });
  const exchange = (code: string, changes = {}) => form('/token', { grant_type: 'authorization_code', resource, redirect_uri,
    code_verifier: verifier, code, ...changes });
  const refresh = (refresh_token: string) => form('/token', { grant_type: 'refresh_token', resource, refresh_token });
  const rpc = (token?: string, name?: string, args = {}) => t.app.inject({ method: 'POST', url: '/mcp/workspace',
    headers: { ...(token && bearer(token)), accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', ...(name && { params: { name, arguments: args } }) } });
  return { ...t, a, b, privateProject, headers, register, start, consent, authorize, exchange, refresh, rpc, form, client_id };
}

it('discovers the configured issuer, registers Workspace and authorizes multiple projects with PKCE', async () => {
  const t = await boot();
  const missing = await t.rpc();
  expect(missing.statusCode).toBe(401);
  expect(missing.headers['www-authenticate']).toContain('resource_metadata="' + origin + metadata + '"');
  for (const url of [metadata, '/.well-known/oauth-protected-resource']) {
    expect((await t.app.inject({url, headers:{host: 'untrusted.example'}})).json()).toMatchObject({resource, authorization_servers:[origin]});
  }
  expect((await t.app.inject({ url: '/.well-known/oauth-authorization-server' })).json()).toMatchObject({
    issuer: origin, registration_endpoint: origin + root + '/register', authorization_endpoint: origin + root + '/authorize',
    token_endpoint: origin + root + '/token', code_challenge_methods_supported: ['S256'],
  });
  const code = await t.authorize();
  const res = await t.exchange(code);
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  const { access_token, refresh_token } = res.json();
  expect((await t.exchange(code)).statusCode).toBe(400);
  expect((await t.rpc(access_token)).statusCode).toBe(200);
  expect((await t.rpc(refresh_token)).statusCode).toBe(401);
  expect((await t.app.inject({ url: '/api/me', headers: bearer(access_token) })).statusCode).toBe(401);
  const info = await t.app.inject({url: settings, headers: t.headers});
  expect(info.json()).toMatchObject({kind: 'oauth', project_ids:[t.a.id,t.b.id]});
  expect(info.body).not.toContain(access_token);
  vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('done');
  const query = (await t.rpc(access_token, 'query', {project:'Notariat', question:'latency'})).json().result.structuredContent;
  expect(query.status).toBe('done');
  const next = (await t.refresh(refresh_token)).json();
  expect(next.access_token).not.toBe(access_token);
  expect((await t.rpc(access_token)).statusCode).toBe(401);
  expect((await t.rpc(next.access_token, 'get_job', {job_id:query.job_id})).json().result.structuredContent).toEqual(query);
  expect((await t.refresh(refresh_token)).statusCode).toBe(400);
  expect((await t.rpc(next.access_token)).statusCode).toBe(401);
});

it('refuses foreign callbacks, duplicate parameters, plain PKCE, wrong audience, verifier or client', async () => {
  const t = await boot();
  for (const url of ['http://workspace.val.id/cb','https://workspace.val.id.evil.example/cb', redirect_uri + '#frag', 'https://a@workspace.val.id/cb']) {
    expect((await t.register(url)).statusCode).toBe(400);
  }
  for (const args of [{redirect_uri:redirect_uri+'2'}, {code_challenge_method:'plain'}, {resource:origin+'/mcp'}, {client_id:'missing'}]) {
    const r = await t.start(args);
    expect(r.statusCode).toBe(400);
    expect(r.headers.location).toBeUndefined();
  }
  const second = (await t.register()).json();
  for (const args of [{code_verifier:'x'.repeat(43)}, {redirect_uri:redirect_uri+'2'}, {resource:origin+'/mcp'}, {client_id:second.client_id}]) {
    const code = await t.authorize();
    const r = await t.exchange(code,args);
    expect(r.statusCode).toBe(400);
    expect(r.body).not.toContain(code);
  }
  const duplicate = await t.app.inject({ method:'POST',url:root+'/token',headers:{'content-type':'application/x-www-form-urlencoded'},
    payload:'client_id=a&client_id=b' });
  expect(duplicate.statusCode).toBe(400);
});

it('binds consent to the logged-in user, handles denial, and verifies project access again before exchange', async () => {
  const t = await boot();
  const {path, decide} = await t.consent();
  expect((await t.app.inject({url:path})).statusCode).toBe(401);
  expect((await decide([t.a.id],AUTH)).statusCode).toBe(403);
  expect((await decide([t.privateProject.id])).statusCode).toBe(404);
  const denied = await decide([], t.headers, false);
  expect(new URL(denied.json().redirect).searchParams.get('error')).toBe('access_denied');
  expect((await decide([t.a.id])).statusCode).toBe(400);
  const code = await t.authorize();
  t.store.setProjectAccess(t.a.id,'owner',[]);
  expect((await t.exchange(code)).statusCode).toBe(400);
});

it('expires credentials, checks confidential clients and revokes access and refresh together', async () => {
  const t = await boot('client_secret_post');
  const code = await t.authorize();
  expect((await t.exchange(code,{client_secret:'wrong'})).statusCode).toBe(401);
  const token = (await t.exchange(code)).json();
  const now = Date.now();
  vi.spyOn(Date,'now').mockReturnValue(now+3601_000);
  expect((await t.rpc(token.access_token)).statusCode).toBe(401);
  const renewed = (await t.refresh(token.refresh_token)).json();
  expect((await t.rpc(renewed.access_token)).statusCode).toBe(200);
  expect((await t.form('/revoke',{token:renewed.access_token})).statusCode).toBe(200);
  expect((await t.rpc(renewed.access_token)).statusCode).toBe(401);
  expect((await t.refresh(renewed.refresh_token)).statusCode).toBe(400);
});

it('only accepts form token requests and rejects expired codes and outdated consent', async () => {
  const t = await boot();
  const stale = await t.consent();
  const code = await t.authorize();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
  expect((await t.exchange(code)).statusCode).toBe(400);
  clock.mockRestore();
  const first = (await t.exchange(await t.authorize())).json();
  expect((await stale.decide([t.a.id])).statusCode).toBe(409);
  const untyped = await t.app.inject({ method: 'POST', url: root + '/token', headers: { 'content-type': 'text/plain' },
    payload: new URLSearchParams({ client_id: t.client_id, grant_type: 'refresh_token', refresh_token: first.refresh_token, resource }).toString() });
  expect(untyped.statusCode).toBe(400);
  expect((await t.refresh(first.refresh_token)).statusCode).toBe(200);
});

it('supports MCP SDK discovery, confidential registration, refresh after restart and persistent revocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-sdk-oauth-'));
  const open = () => setupApp({}, { cfg: { origin } }, new Store(join(dir, 'test.db')));
  let t = open();
  const close = async () => { await t.app.close(); t.store.db.close(); };
  const restart = async () => { await close(); t = open(); };
  try {
    const project = t.store.createProject('AHU Koperasi', dir);
    let client: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let authorizationUrl = '';
    let verifier = '';
    const provider: OAuthClientProvider = {
      redirectUrl: redirect_uri,
      clientMetadata: { redirect_uris: [redirect_uri], token_endpoint_auth_method: 'client_secret_basic',
        response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'] },
      clientInformation: () => client,
      saveClientInformation: info => { client = info; },
      tokens: () => tokens,
      saveTokens: value => { tokens = value; },
      redirectToAuthorization: url => { authorizationUrl = url.href; },
      saveCodeVerifier: value => { verifier = value; },
      codeVerifier: () => verifier,
    };
    // Route SDK discovery and token exchange into this same isolated Fastify instance.
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe(origin);
      const response = await t.app.inject({ method: request.method === 'GET' ? 'GET' : 'POST',
        url: url.pathname + url.search, headers: Object.fromEntries(request.headers),
        ...(request.body && { payload: await request.text() }) });
      return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
    };
    const options = { serverUrl: resource, fetchFn };
    expect(await auth(provider, options)).toBe('REDIRECT');
    const login = await t.app.inject({ url: authorizationUrl });
    expect(login.statusCode).toBe(302);
    const path = settings + '/oauth/' + new URL(login.headers.location!).hash.split('=')[1];
    expect((await t.app.inject({ url: path, headers: AUTH })).statusCode).toBe(200);
    const decision = await t.app.inject({ method: 'POST', url: path, headers: AUTH, payload: { approve: true, project_ids: [project.id] } });
    const authorizationCode = new URL(decision.json().redirect).searchParams.get('code')!;
    expect(await auth(provider, { ...options, authorizationCode })).toBe('AUTHORIZED');
    const list = () => t.app.inject({ method: 'POST', url: '/mcp/workspace',
      headers: { ...bearer(tokens!.access_token), accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', method: 'tools/list', id: 1 } });
    await restart();
    expect((await list()).statusCode).toBe(200);
    const first = tokens!.access_token;
    expect(await auth(provider, options)).toBe('AUTHORIZED');
    expect(tokens!.access_token === first).toBe(false);
    expect((await list()).statusCode).toBe(200);
    expect((await t.app.inject({ url: settings, method: 'DELETE', headers: AUTH })).statusCode).toBe(204);
    await restart();
    expect((await list()).statusCode).toBe(401);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not let a stale settings tab replace or revoke a new OAuth grant', async () => {
  const t = await boot();
  const old = await t.app.inject({ method: 'POST', url: settings, headers: t.headers, payload: { project_ids: [t.a.id] } });
  const revision = old.json().revision;
  const { access_token } = (await t.exchange(await t.authorize())).json();
  const create = await t.app.inject({ method: 'POST', url: settings, headers: t.headers, payload: { project_ids: [t.b.id] } });
  expect(create.statusCode).toBe(409);
  const revoke = await t.app.inject({ method: 'DELETE', url: settings, headers: t.headers, payload: { revision } });
  expect(revoke.statusCode).toBe(409);
  expect((await t.rpc(access_token)).statusCode).toBe(200);
});

it('keeps OAuth disabled without a trusted origin or with anonymous panel access', async () => {
  for (const cfg of [{ origin: '' }, { origin: 'http://dalang.example.com' }, { origin: origin + ':9876' }, { origin, authBypass: true }]) {
    const t = setupApp({}, { cfg });
    apps.push(t);
    const status = await t.app.inject({ url: settings, headers: AUTH });
    expect(status.json().oauth_url).toBeNull();
    const challenge = await t.app.inject({ method: 'POST', url: '/mcp/workspace', payload: {} });
    expect(challenge.headers['www-authenticate']).toBe('Bearer');
    expect((await t.app.inject({ url: metadata })).statusCode).not.toBe(200);
  }
});

it('keeps refresh and other accounts available on a shared IP when access tokens expire', async () => {
  const t = await boot();
  // Fastify inject uses the same loopback address for every account.
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const first = (await t.exchange(await t.authorize())).json();
  const second = (await t.exchange(await t.authorize(bearer((await mkUser(t, 'budi')).token)))).json();
  clock.mockReturnValue(now + 1800_000);
  const active = (await t.exchange(await t.authorize(bearer((await mkUser(t, 'putri')).token)))).json();
  clock.mockReturnValue(now + 3601_000);
  for (let i = 0; i < 10; i++) {
    const expired = await t.rpc((i % 2 ? first : second).access_token);
    expect(expired.statusCode).toBe(401);
    expect(expired.headers['www-authenticate']).toContain('resource_metadata=');
  }
  expect((await t.rpc(active.access_token)).statusCode).toBe(200);
  for (const account of [first, second]) {
    const refreshed = await t.refresh(account.refresh_token);
    expect(refreshed.statusCode).toBe(200);
    expect((await t.rpc(refreshed.json().access_token)).statusCode).toBe(200);
  }
  for (let i = 0; i < 10; i++) expect((await t.rpc('dwa_' + 'x'.repeat(43))).statusCode).toBe(401);
  expect((await t.rpc(active.access_token)).statusCode).toBe(429);
});

it('includes paths and IDs of accessible projects with identical names in the consent screen', async () => {
  const t = await boot();
  const duplicate = t.store.createProject(t.a.name, join(t.root, 'staging'));
  const privateProject = t.store.createProject(t.a.name, join(t.root, 'private'), 'read-only', 'owner');
  const login = await t.start();
  const path = settings + '/oauth/' + new URL(login.headers.location!).hash.split('=')[1];
  const view = await t.app.inject({ url: path, headers: t.headers });
  expect(view.json().projects).toEqual(expect.arrayContaining([t.a, duplicate].map(({ id, name, path }) => ({ id, name, path }))));
  expect(view.body).not.toContain(privateProject.id);
  expect(view.body).not.toContain(privateProject.path);
});

it('rejects late access tokens after refresh without blocking other users during the transition', async () => {
  const t = await boot();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const first = (await t.exchange(await t.authorize())).json();
  clock.mockReturnValue(now + 3601_000);
  const other = (await t.exchange(await t.authorize(bearer((await mkUser(t, 'budi')).token)))).json();
  const next = await t.refresh(first.refresh_token);
  expect(next.statusCode).toBe(200);
  const latest = await t.refresh(next.json().refresh_token);
  expect(latest.statusCode).toBe(200);
  clock.mockReturnValue(now + 3601_000 + 59_999);
  for (const old of [first, next.json()]) {
    const late = await Promise.all(Array.from({ length: 12 }, () => t.rpc(old.access_token)));
    expect(late.map(r => r.statusCode)).toEqual(Array(12).fill(401));
    expect((await t.rpc(other.access_token)).statusCode).toBe(200);
    expect((await t.rpc(latest.json().access_token)).statusCode).toBe(200);
  }
  expect((await t.refresh(other.refresh_token)).statusCode).toBe(200);
  // Expired transition records no longer exempt bad credentials, even before cleanup runs.
  clock.mockReturnValue(now + 3601_000 + 60_000);
  for (let i = 0; i < 10; i++) expect((await t.rpc(first.access_token)).statusCode).toBe(401);
  expect((await t.rpc(latest.json().access_token)).statusCode).toBe(429);
});

it.each(['settings', 'oauth', 'replay'] as const)('cannot restore a revoked connection with a concurrent code after %s revocation', async via => {
  const t = await boot();
  const first = await t.authorize();
  const staleCode = await t.authorize();
  const stalePage = await t.consent();
  const otherCode = await t.authorize(bearer((await mkUser(t, 'budi')).token));
  const active = await t.exchange(first);
  expect(active.statusCode).toBe(200);
  const { refresh_token } = active.json();
  if (via === 'settings') {
    expect((await t.app.inject({ method: 'DELETE', url: settings, headers: t.headers })).statusCode).toBe(204);
  } else if (via === 'oauth') {
    expect((await t.form('/revoke', { token: refresh_token })).statusCode).toBe(200);
  } else {
    expect((await t.refresh(refresh_token)).statusCode).toBe(200);
    expect((await t.refresh(refresh_token)).statusCode).toBe(400);
  }
  const stale = await t.exchange(staleCode);
  expect(stale.statusCode).toBe(400);
  expect(stale.json().error).toBe('invalid_grant');
  expect((await t.app.inject({ url: stalePage.path, headers: t.headers })).statusCode).toBe(409);
  expect((await stalePage.decide([t.a.id])).statusCode).toBe(409);
  expect((await t.app.inject({ url: settings, headers: t.headers })).json().kind).toBeNull();
  expect((await t.exchange(otherCode)).statusCode).toBe(200);
  const fresh = await t.consent();
  expect((await t.app.inject({ url: fresh.path, headers: t.headers })).json().replacing).toBe(false);
  const decision = await fresh.decide([t.a.id]);
  const freshCode = new URL(decision.json().redirect).searchParams.get('code')!;
  expect((await t.exchange(freshCode)).statusCode).toBe(200);
});

it('changes the disconnected revision on each revocation, including manual connections', async () => {
  const t = await boot();
  const status = async () => (await t.app.inject({ url: settings, headers: t.headers })).json();
  const connect = (revision: string | null) => t.app.inject({ method: 'POST', url: settings, headers: t.headers,
    payload: { project_ids: [t.a.id], revision } });
  let before = await status();
  for (let i = 0; i < 2; i++) {
    const stale = await t.authorize();
    expect((await connect(before.revision)).statusCode).toBe(201);
    expect((await t.app.inject({ method: 'DELETE', url: settings, headers: t.headers })).statusCode).toBe(204);
    const after = await status();
    expect(after.kind).toBeNull();
    expect(after.revision).not.toBe(before.revision);
    expect((await connect(before.revision)).statusCode).toBe(409);
    expect((await t.exchange(stale)).statusCode).toBe(400);
    before = after;
  }
});

it.each([false, true])('binds database read consent (%s) to the authorization code across refresh', async enabled => {
  const t = await boot();
  t.store.setKv('db_connections', JSON.stringify([{ id: 'test', driver: 'sqlite', access: 'all', agent: 'read-only' }]));
  const { path } = await t.consent();
  const approval = await t.app.inject({ method: 'POST', url: path, headers: t.headers,
    payload: { approve: true, project_ids: [t.a.id], ...(enabled && { database_read: true }) } });
  const code = new URL(approval.json().redirect).searchParams.get('code')!;
  const tokens = (await t.exchange(code)).json();
  const refreshed = (await t.refresh(tokens.refresh_token)).json();
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('ready');
  await t.rpc(refreshed.access_token, 'query', { question: 'List SQL connections' });
  expect(ask).toHaveBeenCalledOnce();
  expect(!!ask.mock.calls[0]![2].queryMcp).toBe(enabled);
  expect((await t.app.inject({ url: settings, headers: t.headers })).json().database_read).toBe(enabled);
});

it.each(['revoke', 'refresh replay'])('stops the SQL worker on OAuth %s but not on normal rotation', async via => {
  const t = await boot();
  t.store.setKv('db_connections', JSON.stringify([{ id: 'test', driver: 'sqlite', access: 'all', agent: 'read-only' }]));
  const { path } = await t.consent();
  const approval = await t.app.inject({ method: 'POST', url: path, headers: t.headers,
    payload: { approve: true, project_ids: [t.a.id], database_read: true } });
  const { access_token, refresh_token } = (await t.exchange(new URL(approval.json().redirect).searchParams.get('code')!)).json();
  const states: [number, boolean][] = [];
  vi.spyOn(t.dispatcher, 'ask').mockImplementation(async (_, __, { signal }) => {
    const rotated = await t.refresh(refresh_token);
    states.push([rotated.statusCode, signal!.aborted]);
    const removed = via === 'revoke' ? await t.form('/revoke', { token: rotated.json().refresh_token }) : await t.refresh(refresh_token);
    states.push([removed.statusCode, signal!.aborted]);
    return 'private answer';
  });
  const reply = await t.rpc(access_token, 'query', { question: 'List SQL connections' });
  expect(states).toEqual([[200, false], [via === 'revoke' ? 200 : 400, true]]);
  expect(reply.body).not.toContain('private answer');
  expect(t.store.workspaceAccessListeners.size).toBe(0);
});
