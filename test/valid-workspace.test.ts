import { afterEach, expect, it, vi } from 'vitest';
import { AUTH, turnsDone, until } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

const path = '/api/settings/valid-workspace';
const apps: ReturnType<typeof setupApp>[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const t of apps.splice(0)) await t.app.close();
});

function boot(scope = 'read') {
  const t = setupApp();
  apps.push(t);
  const grants: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === 'https://workspace.val.id/oauth/register') return Response.json({ client_id: 'client' });
    if (url !== 'https://workspace.val.id/oauth/token') throw Error('unexpected address');
    grants.push(new URLSearchParams(String(options.body)));
    return Response.json({ scope, access_token: 'secret-' + grants.length, expires_in: grants.length === 1 ? 10 : 3600, refresh_token: 'renew' });
  });
  const post = (route: string, payload?: object) => t.app.inject({ method: 'POST', url: path + route, headers: AUTH, payload });
  const start = async () => {
    const r = await post('/oauth/start');
    expect(r.statusCode).toBe(200);
    return new URL(r.json().url).searchParams;
  };
  return { t, post, start, grants, launch: (author = 'owner') => t.dispatcher.mcpServersFor!(t.store.userKeyOf(author)) };
}

it('connects the owner with read access, refreshes once across turns and disconnects', async () => {
  const { t, start, post, grants, launch } = boot();
  const headers = { authorization: 'Bearer ' + (await mkUser(t, 'budi')).token };
  expect((await t.app.inject({ method: 'PUT', url: path, headers, payload: { send: true } })).statusCode).toBe(403);
  const q = await start();
  expect(q.get('state')).toMatch(/^vw_/);
  expect(q.get('scope')).toBe('read');
  expect(q.get('resource')).toBe('https://workspace.val.id/mcp');
  expect(q.get('code_challenge_method')).toBe('S256');
  const body = { state: q.get('state'), code: 'code', iss: 'https://workspace.val.id' };
  expect((await post('/oauth/finish', body)).json()).toEqual({ connected: true, send: false, write: false });
  expect((await post('/oauth/finish', body)).statusCode).toBe(400);
  expect((await launch('budi')).env).toEqual({});
  const [a, b] = await Promise.all([launch(), launch()]);
  expect(a.env.LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN).toBe('secret-2');
  expect(b.env).toEqual(a.env);
  expect(grants.map(g => g.get('grant_type'))).toEqual(['authorization_code', 'refresh_token']);
  expect(grants[1]!.get('refresh_token')).toBe('renew');
  expect(JSON.stringify(a.codexArgs)).not.toContain('secret-');
  expect(a.claudeServers.dalang_validworkspace).toMatchObject({ url: 'https://workspace.val.id/mcp' });
  expect((await t.app.inject({ method: 'DELETE', url: path, headers: AUTH })).json()).toEqual({ connected: false, send: false, write: false });
  expect((await launch()).env).toEqual({});
});

it('rejects a foreign issuer and refuses a grant with write access', async () => {
  const { start, post, launch, grants } = boot('read write');
  const state = (await start()).get('state');
  expect((await post('/oauth/finish', { state, code: 'x', iss: 'https://other.example' })).statusCode).toBe(400);
  expect(grants).toHaveLength(0);
  expect((await post('/oauth/finish', { state: (await start()).get('state'), code: 'x', iss: 'https://workspace.val.id' })).statusCode).toBe(502);
  expect((await launch()).env).toEqual({});
});

it('drops revoked refresh credentials instead of retrying on every chat', async () => {
  const { t, start, post, launch } = boot();
  const state = (await start()).get('state');
  await post('/oauth/finish', { state, code: 'ok', iss: 'https://workspace.val.id' });
  t.store.setKv('mcp_servers', JSON.stringify([{ name: 'validworkspace', enabled: true, allUsers: true,
    url: 'https://shared.example/mcp', token: 'shared', command: '', args: [], env: {} }]));
  const provider = globalThis.fetch;
  const revoked = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
  vi.stubGlobal('fetch', revoked);
  expect((await launch()).env).toEqual({});
  expect((await launch()).env).toEqual({});
  expect(revoked).toHaveBeenCalledOnce();
  expect(t.store.getKv('valid_workspace')).not.toContain('secret-1');
  expect((await t.app.inject({ url: path, headers: AUTH })).json()).toEqual({ connected: false, send: false, write: false, reauthorize: true });
  vi.stubGlobal('fetch', provider);
  const retry = (await start()).get('state');
  await post('/oauth/finish', { state: retry, code: 'reauthorized', iss: 'https://workspace.val.id' });
  expect((await launch()).env).toEqual({ LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN: 'secret-2' });
});

it('binds parallel logins, turns, disconnect and user deletion to the right account', async () => {
  const { t, start, post, launch } = boot();
  const user = await mkUser(t, 'budi');
  const headers = bearer(user.token);
  const ownerState = (await start()).get('state');
  const response = await t.app.inject({ method: 'POST', url: path + '/oauth/start', headers });
  expect(response.statusCode).toBe(200);
  const payload = { state: new URL(response.json().url).searchParams.get('state'), code: 'budi', iss: 'https://workspace.val.id' };
  expect((await post('/oauth/finish', payload)).statusCode).toBe(400);
  expect((await t.app.inject({ method: 'POST', url: path + '/oauth/finish', headers, payload })).statusCode).toBe(200);
  expect((await launch()).env).toEqual({});
  expect((await post('/oauth/finish', { ...payload, state: ownerState, code: 'owner' })).statusCode).toBe(200);
  expect((await launch('budi')).env.LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN).toBe('secret-3');
  expect((await launch()).env.LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN).toBe('secret-2');
  expect((await launch('')).env).toEqual({});
  await t.app.inject({ method: 'DELETE', url: path, headers: AUTH });
  expect((await launch()).env).toEqual({});
  expect((await launch('budi')).env.LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN).toBe('secret-3');
  await t.app.inject({ method: 'DELETE', url: '/api/users/' + user.id, headers: AUTH });
  expect(t.store.getKv('valid_workspace')).not.toContain('secret-3');
  await mkUser(t, 'budi');
  expect((await launch('budi')).env).toEqual({});
});

it('requires owner permission and personal consent for writes and invalidates pending writes on disable', async () => {
  const { t, launch } = boot('read write');
  const headers = bearer((await mkUser(t, 'budi')).token);
  const set = (send: boolean) => t.app.inject({ method: 'PUT', url: path, headers: AUTH, payload: { send } });
  const begin = () => t.app.inject({ method: 'POST', url: path + '/oauth/start', headers, payload: { write: true } });
  expect((await begin()).statusCode).toBe(403);
  expect((await set(true)).statusCode).toBe(200);
  const q = new URL((await begin()).json().url).searchParams;
  expect(q.get('scope')).toBe('read write');
  const finish = (state: string | null) => t.app.inject({ method: 'POST', url: path + '/oauth/finish', headers,
    payload: { state, code: 'x', iss: 'https://workspace.val.id' } });
  expect((await finish(q.get('state'))).json()).toEqual({ connected: true, send: true, write: true });
  expect((await launch('budi')).env.LZVR_MCPS_DALANG_VALIDWORKSPACE_TOKEN).toBe('secret-2');
  const pending = new URL((await begin()).json().url).searchParams;
  await set(false);
  expect((await launch('budi')).env).toEqual({});
  await set(true);
  expect((await finish(pending.get('state'))).statusCode).toBe(400);
  expect((await launch('budi')).env).toEqual({});
});

it('keeps a read connection when writes are switched on and off, and cannot restore it after disconnect during refresh', async () => {
  const { t, start, post, launch } = boot();
  const state = (await start()).get('state');
  await post('/oauth/finish', { state, code: 'owner', iss: 'https://workspace.val.id' });
  for (const send of [true, false]) {
    const r = await t.app.inject({ method: 'PUT', url: path, headers: AUTH, payload: { send } });
    expect(r.json()).toEqual({ connected: true, send, write: false });
  }
  let release!: (value: Response) => void;
  const refreshing = new Promise<Response>(resolve => { release = resolve; });
  const fetchToken = vi.fn(() => refreshing);
  vi.stubGlobal('fetch', fetchToken);
  const turn = launch();
  expect(fetchToken).toHaveBeenCalledOnce();
  await t.app.inject({ method: 'DELETE', url: path, headers: AUTH });
  release(Response.json({ access_token: 'late-token', expires_in: 3600, scope: 'read' }));
  expect((await turn).env).toEqual({});
  expect(t.store.getKv('valid_workspace')).not.toContain('late-token');
});

async function connectUser(t: ReturnType<typeof setupApp>, token: string) {
  const headers = bearer(token);
  const r = await t.app.inject({ method: 'POST', url: path + '/oauth/start', headers });
  const state = new URL(r.json().url).searchParams.get('state');
  const finish = await t.app.inject({ method: 'POST', url: path + '/oauth/finish', headers,
    payload: { state, code: 'personal', iss: 'https://workspace.val.id' } });
  expect(finish.statusCode).toBe(200);
}

it.each(['queued', 'shutdown', 'crash'])('never lends a replacement account to a %s prompt', async mode => {
  const { t } = boot();
  const original = await mkUser(t, 'budi');
  const project = t.store.createProject('shared', t.root);
  const conv = t.store.createConversation(project.id);
  t.store.enqueue(conv.id, 'old', [], 'budi');
  if (mode === 'shutdown') t.store.requeueResume(t.store.popQueue(conv.id)!);
  if (mode === 'crash') {
    t.store.popQueue(conv.id);
    t.store.resetRunning();
  }
  await t.app.inject({ method: 'DELETE', url: '/api/users/' + original.id, headers: AUTH });
  const replacement = await mkUser(t, 'budi');
  await connectUser(t, replacement.token);
  t.store.enqueue(conv.id, 'new', [], 'budi');
  t.dispatcher.kick(conv.id);
  await until(() => turnsDone(t.store, conv.id, 2));
  const environments = t.store.eventsAfter(conv.id, 0).filter(e => e.type === 'item.completed')
    .map(e => JSON.parse(e.payload).item.mcpsEnv);
  expect(environments[0]).toEqual({});
  expect(Object.values(environments[1])).toEqual(['secret-2']);
});

it('keeps existing custom servers available and allocates independent personal and custom token variables', async () => {
  const { t, launch } = boot();
  const user = await mkUser(t, 'budi');
  const names = ['validworkspace', 'dalang_validworkspace', 'dalang-validworkspace', 'dalang-validworkspace-2'];
  const servers = names.map(name => ({ name, enabled: true, allUsers: true, url: 'https://shared.example/' + name,
    token: 'shared-' + name, command: '', args: [], env: {} }));
  t.store.setKv('mcp_servers', JSON.stringify(servers));
  const check = (config: Awaited<ReturnType<typeof launch>>, name: string, token: string) => {
    const prefix = 'mcp_servers.' + name + '.bearer_token_env_var=';
    const arg = config.codexArgs.find(a => a.startsWith(prefix));
    expect(arg).toBeDefined();
    const variable = JSON.parse(arg!.slice(prefix.length));
    expect(config.env[variable]).toBe(token);
    expect(config.claudeServers[name]).toMatchObject({ headers: { Authorization: 'Bearer ${' + variable + '}' } });
  };
  const before = await launch('budi');
  for (const s of servers) check(before, s.name, s.token);
  await connectUser(t, user.token);
  const config = await launch('budi');
  expect(config.claudeServers.validworkspace).toBeUndefined();
  for (const s of servers.slice(1)) check(config, s.name, s.token);
  const personal = Object.keys(config.claudeServers).find(n => !names.includes(n));
  expect(personal).toBeDefined();
  check(config, personal!, 'secret-2');
  expect(config.claudeServers[personal!]).toMatchObject({ url: 'https://workspace.val.id/mcp' });
  expect(JSON.parse(t.store.getKv('mcp_servers')!)).toEqual(servers);
});

it('does not substitute a shared credential when personal token refresh is unavailable', async () => {
  const { t, launch } = boot();
  const user = await mkUser(t, 'budi');
  await connectUser(t, user.token);
  const saved = JSON.parse(t.store.getKv('valid_workspace')!);
  saved.users[user.id].grant.expires = Date.now() - 1000;
  t.store.setKv('valid_workspace', JSON.stringify(saved));
  t.store.setKv('mcp_servers', JSON.stringify([{ name: 'validworkspace', enabled: true, allUsers: true,
    url: 'https://shared.example/mcp', token: 'shared', command: '', args: [], env: {} }]));
  vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
  expect((await launch('budi')).env).toEqual({});
});
