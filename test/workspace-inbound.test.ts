import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionHash } from '../src/auth.js';
import { SEALED_KEYS, Sealer } from '../src/secrets.js';
import { Store } from '../src/store.js';
import { AUTH, turnsDone, until } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

const settings = '/api/settings/valid-workspace/inbound';
const approvals = '/api/valid-workspace/approvals';
const endpoint = '/mcp/workspace';
const target = { stream_id: '01a27769-5cf3-7d10-ad6f-1326dce95000', thread_root_id: '01a27769-5cf3-7d10-ad6f-1326dce95001' };
const missing = '01a27769-5cf3-7d10-ad6f-1326dce95999';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

async function listen(env = {}, store = new Store(), budget = 8000) {
  const t = setupApp(env, { cfg: { authBypass: true, workspaceQueryBudgetMs: budget } }, store);
  cleanup.push(() => t.app.close());
  const base = await t.app.listen({ host: '127.0.0.1', port: 0 });
  const resume = async (token: string, jobId = missing) => {
    const client = new Client({ name: 'workspace-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + endpoint), { requestInit: { headers: bearer(token) } }));
    cleanup.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) return { error: true };
      return result.structuredContent as Record<string, unknown>;
    };
    const run = async (prompt = 'hello') => {
      const r = await call('start_job', { prompt, ...target });
      if ('job_id' in r) jobId = String(r.job_id);
      return r;
    };
    return { client, token, call, run, result: () => call('get_job', { job_id: jobId }) };
  };
  return { ...t, resume };
}

async function boot(env = {}, store = new Store(), budget = 8000) {
  const t = await listen(env, store, budget);
  const user = await mkUser(t, 'sari');
  const headers = bearer(user.token);
  const project = t.store.createProject('Shared', t.root, 'read-only');
  const issue = (project_id = project.id) => t.app.inject({ method: 'POST', url: settings, headers, payload: { project_id } });
  const get = (url: string, auth = headers) => t.app.inject({ url, headers: auth });
  const rpc = (auth: Record<string, string> = {}) => t.app.inject({ method: 'POST', url: endpoint,
    headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  const connect = async () => {
    const response = await issue();
    expect(response.statusCode).toBe(201);
    const token = response.json().token;
    expect(token).toMatch(/^dwm_/);
    return t.resume(token);
  };
  const decide = (id: string, action = 'approve', auth = headers) => t.app.inject({ method: 'POST',
    url: approvals + '/inbound/' + id + '/' + action, headers: auth, payload: { prompt: 'tampered' } });
  return { ...t, headers, user, project, issue, get, rpc, connect, decide };
}

it('uses dedicated project credentials even with bypass enabled, and isolates them from the panel', async () => {
  const { get, rpc, issue, store, root, connect, project, headers } = await boot();
  for (const auth of [{}, AUTH, headers, bearer('vwb_fixture')]) expect((await rpc(auth)).statusCode).toBe(401);
  expect((await issue(store.createProject('Private', root, 'read-only', 'owner').id)).statusCode).toBe(404);
  const { token, client, call } = await connect();
  expect((await get(settings)).json()).toMatchObject({ project_id: project.id });
  expect((await get(settings, AUTH)).json()).toMatchObject({ project_id: null });
  expect((await get('/api/me', bearer(token))).statusCode).toBe(401);
  expect((await get('/mcp', bearer(token))).statusCode).toBe(401);
  expect(store.getKv('workspace_inbound')).toBeNull();
  const tools = (await client.listTools()).tools;
  expect(tools.map(t => t.name).sort()).toEqual(['get_job', 'query', 'start_job']);
  for (const tool of tools) {
    expect(tool.annotations?.readOnlyHint).toBe(tool.name !== 'start_job');
    expect(tool.outputSchema?.properties).toHaveProperty('job_id');
    expect(tool.annotations?.destructiveHint).toBe(tool.name === 'start_job');
    expect(tool.inputSchema.properties).not.toHaveProperty('request_id');
    expect(Buffer.byteLength(JSON.stringify(tool.inputSchema))).toBeLessThan(16384);
  }
  expect(await call('send_prompt', { prompt: 'hi' })).toEqual({ error: true });
  expect(await call('start_job', { ...target, prompt: '   ' })).toEqual({ error: true });
});

it.each(['shutdown', 'crash'])('follows only the approved execution across a %s and restart', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-inbound-'));
  const file = join(dir, 'state.db');
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const t = await boot({ FAKE_MODE: 'slow' }, new Store(file));
  const { run, token } = await t.connect();
  const submitted = await run();
  const [a] = (await t.get(approvals)).json();
  if (mode === 'crash') vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const conv = (await t.decide(a.id)).json().conversation_id;
  if (mode === 'shutdown') {
    await until(() => t.store.eventsAfter(conv, 0).some(e => e.type === 'turn.started'));
    await t.dispatcher.shutdown();
  } else {
    // The process died after popping the item and starting its turn, before any cleanup.
    const item = t.store.popQueue(conv)!;
    t.store.startTurn(conv, item.prompt, null, item.execution_id);
  }
  await t.app.close();
  t.store.db.close();
  const reopened = new Store(file);
  cleanup.push(async () => reopened.db.close());
  const after = await listen({ FAKE_ANSWER: 'resumed answer' }, reopened);
  expect(after.store.resetRunning()).toContain(conv);
  const client = await after.resume(token, String(submitted.job_id));
  expect(await client.result()).toMatchObject({ status: 'queued' });
  after.dispatcher.kick(conv);
  await until(() => turnsDone(after.store, conv, 2));
  const answer = { job_id: submitted.job_id, status: 'done', progress: 'completed', result: 'resumed answer' };
  expect(await client.result()).toEqual(answer);
  const next = after.store.startTurn(conv, 'hello');
  after.store.addEvent(next, 'item.completed', JSON.stringify({ item: { type: 'agent_message', text: 'private follow-up' } }));
  after.store.endTurn(next, 'completed', null);
  expect(await client.result()).toEqual(answer);
  expect(await client.run()).toEqual(answer);
});

it('looks up one encrypted request per poll and keeps identical IDs separate across accounts', async () => {
  const t = await boot();
  const one = await t.connect();
  const owner = await t.app.inject({ method: 'POST', url: settings, headers: AUTH, payload: { project_id: t.project.id } });
  const two = await t.resume(owner.json().token);
  await one.run('only my request');
  await one.call('start_job', { ...target, prompt: 'other request' });
  await two.run('owner request');
  const [a] = (await t.get(approvals, AUTH)).json();
  await t.decide(a.id, 'reject', AUTH);
  expect(await two.result()).toMatchObject({ status: 'failed', progress: 'rejected' });
  const opened = vi.spyOn(Sealer.prototype, 'open');
  expect(await one.result()).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  expect(opened).toHaveBeenCalledTimes(1);
  expect(Sealer.isSealed(opened.mock.calls[0]![0])).toBe(true);
  expect(opened.mock.results[0]!.value).toContain('only my request');
  expect(opened.mock.results[0]!.value).not.toContain('other request');
  expect(opened.mock.results[0]!.value).not.toContain('owner request');
  opened.mockClear();
  expect(await one.call('get_job', { job_id: missing })).toEqual({ error: true });
  expect(opened).not.toHaveBeenCalled();
});

it('rechecks a token revoked between authentication and tool dispatch before opening a job', async () => {
  const t = await boot();
  const client = await t.connect();
  await client.run();
  const lookup = t.store.workspaceGrantByHash.bind(t.store);
  vi.spyOn(t.store, 'workspaceGrantByHash').mockImplementationOnce(hash => {
    const grant = lookup(hash);
    t.store.revokeWorkspaceGrant(t.user.id);
    return grant;
  });
  const jobs = vi.spyOn(t.store, 'workspaceJobById');
  expect(await client.result()).toEqual({ error: true });
  expect(jobs).not.toHaveBeenCalled();
  expect((await t.rpc(bearer(client.token))).statusCode).toBe(401);
});

it.each(['original', 'second resume', 'private follow-up'] as const)(
  'upgrades a legacy shutdown with a new queue ID for the %s', async mode => {
    const dir = mkdtempSync(join(tmpdir(), 'dalang-upgrade-'));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'state.db');
    const old = new Store(file);
    old.sealKv(new Sealer('test-secret-key'), SEALED_KEYS);
    const project = old.createProject('demo', dir, 'read-only');
    const conv = old.createConversation(project.id).id;
    const token = 'dwm_' + 'x'.repeat(43);
    const queue = old.enqueue(conv, 'hello', [], 'owner');
    old.setKv('workspace_inbound', JSON.stringify({ owner: { project: project.id, hash: sessionHash(token), jobs: [
      { id: missing, request: 'task-1', digest: sessionHash('hello'), conv, queue },
    ] } }));
    const interrupt = () => {
      const item = old.popQueue(conv)!;
      const turn = old.startTurn(conv, item.prompt);
      old.addEvent(turn, 'user.prompt', JSON.stringify({ queue_id: item.id, resumed: item.resume }));
      old.requeueResume(item);
      old.endTurn(turn, 'interrupted', null);
    };
    interrupt();
    if (mode === 'private follow-up') {
      old.deleteQueueItem(old.listQueue(conv)[0]!.id);
      old.enqueue(conv, 'hello', [], 'owner');
    }
    if (mode !== 'original') interrupt();
    expect(old.listQueue(conv)[0]!.id).not.toBe(queue);
    old.db.close();

    const store = new Store(file);
    cleanup.push(async () => store.db.close());
    const t = await listen({ FAKE_ANSWER: 'after upgrade' }, store);
    expect(store.resetRunning()).toContain(conv);
    const client = await t.resume(token, missing);
    const privateRun = mode === 'private follow-up';
    expect(await client.result()).toMatchObject({ job_id: missing, status: privateRun ? 'failed' : 'queued' });
    t.dispatcher.kick(conv);
    await until(() => turnsDone(store, conv, mode === 'original' ? 2 : 3));
    expect(store.listTurns(conv).at(-1)?.status).toBe('completed');
    const expected = privateRun ? { job_id: missing, status: 'failed', progress: 'interrupted' }
      : { job_id: missing, status: 'done', progress: 'completed', result: 'after upgrade' };
    expect(await client.result()).toEqual(expected);
    const later = store.startTurn(conv, 'hello');
    store.addEvent(later, 'item.completed', JSON.stringify({ item: { type: 'agent_message', text: 'private answer' } }));
    store.endTurn(later, 'completed', null);
    expect(await client.result()).toEqual(expected);
    // A new request cannot attach a target to a previously approved legacy job.
    expect(await client.run()).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
    expect(await client.call('get_job', { job_id: missing })).toEqual(expected);
  });

it('migrates old grants, pending requests and verified answers once without reviving revoked tokens', async () => {
  const store = new Store();
  const project = store.createProject('demo', '/workspace');
  const conv = store.createConversation(project.id).id;
  const turn = store.startTurn(conv, 'hello');
  store.addEvent(turn, 'user.prompt', JSON.stringify({ queue_id: 22 }));
  store.addEvent(turn, 'item.completed', JSON.stringify({ item: { type: 'agent_message', text: 'old answer' } }));
  store.endTurn(turn, 'completed', null);
  const token = 'dwm_' + 'x'.repeat(43);
  store.setKv('workspace_inbound', JSON.stringify({ owner: { project: project.id, hash: sessionHash(token), jobs: [
    { id: missing, request: 'task-1', digest: sessionHash('hello'), conv, queue: 22 },
    { id: target.stream_id, request: 'task-2', digest: sessionHash('waiting'), prompt: 'waiting' },
  ] } }));
  const t = await listen({}, store);
  const client = await t.resume(token);
  expect(await client.result()).toMatchObject({ status: 'done', result: 'old answer' });
  expect(await client.call('get_job', { job_id: target.stream_id })).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  expect(store.getKv('workspace_inbound')).toBeNull();
  await t.app.inject({ method: 'DELETE', url: settings, headers: AUTH });
  await t.app.close();
  const restarted = await listen({}, store);
  expect((await restarted.app.inject({ url: settings, headers: AUTH })).json()).toMatchObject({ project_id: null });
});

it('waits for the issuer, runs the exact prompt once and returns only its first answer', async () => {
  const { project, store, connect, get, decide } = await boot();
  const { run, result, token } = await connect();
  expect(await result()).toEqual({ error: true });
  expect(await run()).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  expect(await run()).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  expect(await run('hello ')).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  const extra = (await get(approvals)).json().find((a: { prompt: string }) => a.prompt === 'hello ');
  await decide(extra.id, 'reject');
  await run();
  expect(store.listConversations(project.id)).toEqual([]);
  expect((await get(approvals, AUTH)).json()).toEqual([]);
  const requests = (await get(approvals)).json();
  expect(requests).toMatchObject([{ inbound: true, project: 'Shared', prompt: 'hello' }]);
  expect(JSON.stringify(requests)).not.toContain(token);
  const id = requests[0].id;
  expect((await decide(id, 'approve', AUTH)).statusCode).toBe(404);
  const response = await decide(id);
  expect(response.statusCode).toBe(200);
  const conv = response.json().conversation_id;
  expect((await decide(id)).statusCode).toBe(409);
  await until(() => turnsDone(store, conv, 1));
  expect(store.promptOrigins(conv).values().next().value?.author).toBe('sari');
  expect(store.listTurns(conv)[0]!.prompt).toBe('hello');
  const next = store.startTurn(conv, 'private follow-up');
  store.addEvent(next, 'item.completed', JSON.stringify({ item: { type: 'agent_message', text: 'private answer' } }));
  store.endTurn(next, 'completed', null);
  expect(await result()).toEqual({ job_id: id, status: 'done', progress: 'completed', result: 'hello' });
  expect(await run()).toMatchObject({ status: 'done' });
  expect(store.listConversations(project.id)).toHaveLength(1);
  store.deleteConversation(conv);
  expect(await result()).toMatchObject({ status: 'failed', progress: 'unavailable' });
});

it('keeps rejection final and invalidates old requests and tokens on rotation and revocation', async () => {
  const { get, connect, decide, rpc, headers, app, project, store } = await boot();
  const first = await connect();
  await first.run();
  const [a] = (await get(approvals)).json();
  expect((await decide(a.id, 'reject')).statusCode).toBe(200);
  expect(await first.run()).toMatchObject({ status: 'failed', progress: 'rejected' });
  await first.call('start_job', { ...target, prompt: 'later' });
  const [b] = (await get(approvals)).json();
  const second = await connect();
  expect((await rpc(bearer(first.token))).statusCode).toBe(401);
  expect((await decide(b.id)).statusCode).toBe(404);
  expect(await second.result()).toEqual({ error: true });
  expect((await app.inject({ method: 'DELETE', url: settings, headers })).statusCode).toBe(204);
  expect((await rpc(bearer(second.token))).statusCode).toBe(401);
  expect(store.listConversations(project.id)).toEqual([]);
});

it('preserves whitespace and never shares the answer to a replacement prompt with identical text', async () => {
  const { connect, dispatcher, store, get, decide } = await boot();
  const { run, result } = await connect();
  const prompt = '  quoted text\n';
  await run(prompt);
  const [a] = (await get(approvals)).json();
  expect(a.prompt).toBe(prompt);
  const paused = vi.spyOn(dispatcher, 'kick').mockImplementation(() => {});
  const conv = (await decide(a.id)).json().conversation_id;
  paused.mockRestore();
  expect(await result()).toMatchObject({ status: 'queued' });
  store.deleteQueueItem(store.listQueue(conv)[0]!.id);
  store.enqueue(conv, prompt, [], 'owner');
  dispatcher.kick(conv);
  await until(() => turnsDone(store, conv, 1));
  expect(await result()).toEqual({ job_id: a.id, status: 'failed', progress: 'unavailable' });
});

it.each(['access', 'user'])('withdraws token and pending work permanently after loss of %s', async mode => {
  const { get, connect, decide, rpc, project, store, user } = await boot();
  const { token, run } = await connect();
  await run();
  const [a] = (await get(approvals)).json();
  if (mode === 'access') {
    store.setProjectAccess(project.id, 'owner', []);
    store.setProjectAccess(project.id, 'all', []);
    expect((await get(approvals)).json()).toEqual([]);
    expect((await decide(a.id)).statusCode).toBe(404);
  } else store.deleteUser(user.id);
  expect((await rpc(bearer(token))).statusCode).toBe(401);
  expect(store.listConversations(project.id)).toEqual([]);
});

it('returns a fast read without creating a chat, exposing tokens or logging input', async () => {
  const t = await boot();
  const { call, token } = await t.connect();
  const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('check latency ' + token + ' vwb_test_secret dwa_fixture dwr_fixture dws_fixture');
  const args = { question: 'private latency question' };
  const answer = await call('query', args);
  expect(answer).toMatchObject({ status: 'done', job_id: expect.any(String), result: expect.stringContaining('check latency') });
  expect(await call('get_job', { job_id: answer.job_id })).toEqual(answer);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(await call('query', { ...args, request_id: 'invented' })).toEqual({ error: true });
  expect(t.store.listConversations(t.project.id)).toHaveLength(0);
  expect((await t.get(approvals)).json()).toEqual([]);
  const log = JSON.stringify(logs.mock.calls);
  expect(log).toContain('elapsed_ms');
  expect(log).toContain('query');
  expect(log + JSON.stringify(answer)).not.toMatch(/private latency|dw[mars]_|vwb_|read-1/);
});

it('returns pending at the fast deadline and completes without another Assistant call', async () => {
  const t = await boot({}, new Store(), 15);
  const { call } = await t.connect();
  let finish!: (answer: string) => void;
  const ask = vi.spyOn(t.dispatcher, 'ask').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const args = { question: 'latency' };
  const pending = await call('query', args);
  expect(pending).toMatchObject({ status: 'pending', job_id: expect.any(String) });
  expect(await call('query', args)).toEqual(pending);
  const id = { job_id: pending.job_id };
  expect(await call('get_job', id)).toMatchObject({ status: 'running' });
  finish('diagnosis');
  expect(await call('get_job', id)).toMatchObject({ status: 'done', result: 'diagnosis' });
  expect(ask).toHaveBeenCalledTimes(1);
});

it('requires an immutable thread target and expires the job without accepting a second fix', async () => {
  const t = await boot();
  const { call } = await t.connect();
  const args = { prompt: 'apply patch' };
  expect(await call('start_job', args)).toEqual({ error: true });
  const started = await call('start_job', { ...args, ...target });
  expect(started).toMatchObject({ status: 'queued', progress: 'awaiting_approval' });
  expect(await call('start_job', { ...args, ...target })).toEqual(started);
  const another = await call('start_job', { ...args, ...target, thread_root_id: missing });
  expect(another.job_id).not.toBe(started.job_id);
  expect(another.progress).toBe('awaiting_approval');
  await t.decide(String(another.job_id), 'reject');
  expect((await t.get(approvals)).json()).toMatchObject([{ ...target, prompt: args.prompt }]);
  const id = { job_id: started.job_id };
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 8 * 86400000);
  expect(await call('get_job', id)).toEqual({ error: true });
  expect((await t.get(approvals)).json()).toEqual([]);
  expect(await call('start_job', { ...args, ...target })).toEqual({ error: true });
  expect(t.store.listConversations(t.project.id)).toHaveLength(0);
});

it('does not return a late answer after revocation or include backend errors in tool results', async () => {
  const t = await boot();
  const { call, token } = await t.connect();
  const ask = vi.spyOn(t.dispatcher, 'ask').mockRejectedValueOnce(new Error('Bearer ' + token));
  const failed = await call('query', { question: 'q' });
  expect(failed).toMatchObject({ status: 'failed' });
  expect(JSON.stringify(failed)).not.toContain(token);
  ask.mockImplementationOnce(async () => {
    t.store.revokeWorkspaceGrant(t.user.id);
    return 'private';
  });
  expect(await call('query', { question: 'q' })).toEqual({ error: true });
});

it('keeps credentials and SDK validation details out of tool errors', async () => {
  const t = await boot();
  const { client, token } = await t.connect();
  for (const [name, args] of [
    [token, {}],
    ['query', { question: 'Bearer ' + token }],
    ['get_job', { job_id: token }],
    ['start_job', { ...target, prompt: 'fix', user: 'owner' }],
  ] as const) {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).not.toMatch(/dwm_|validation error|Invalid arguments for tool/);
  }
  expect((await t.get(approvals)).json()).toEqual([]);
});

it('persists finished reads and never repeats a read interrupted by restart', async () => {
  const t = await boot();
  const { call, token } = await t.connect();
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('answer');
  const args = { question: 'q' };
  const done = await call('query', args);
  expect(done).toMatchObject({ status: 'done', result: 'answer' });
  expect(ask.mock.calls[0]?.[2]).toMatchObject({ isolated: true });
  const running = { project: t.project.id, id: missing, request: 'running', digest: sessionHash('q'),
    query: { status: 'running' as const } };
  t.store.saveWorkspaceJob(sessionHash(token), running);
  await t.app.close();
  const after = await listen({}, t.store);
  const restarted = await after.resume(token);
  const again = vi.spyOn(after.dispatcher, 'ask');
  expect(await restarted.call('get_job', { job_id: done.job_id })).toEqual(done);
  expect(await restarted.call('get_job', { job_id: missing })).toMatchObject({ status: 'failed', progress: 'interrupted' });
  expect(again).not.toHaveBeenCalled();
});

it('drops an approved task if the account is replaced before the worker starts', async () => {
  const t = await boot();
  const { run } = await t.connect();
  const job = await run();
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const conv = (await t.decide(String(job.job_id))).json().conversation_id;
  t.store.deleteUser(t.user.id);
  await mkUser(t, 'sari');
  expect(t.store.popQueue(conv)).toBeNull();
});

it('respects the Assistant byte limits for read inputs and JSON results', async () => {
  const t = await boot();
  const { call, client } = await t.connect();
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('🚀"\n'.repeat(10000));
  expect(await call('query', { question: '🚀'.repeat(125) })).toEqual({ error: true });
  expect(await call('query', { question: 'q', project: 'Shared' + ' '.repeat(500) })).toEqual({ error: true });
  expect(ask).not.toHaveBeenCalled();
  const response = await client.callTool({ name: 'query', arguments: { question: '🚀'.repeat(124) } });
  expect(response.structuredContent).toMatchObject({ status: 'done', result: expect.stringContaining('truncated') });
  const text = (response.content as { text: string }[])[0]!.text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32768);
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(256 * 1024);
  expect(JSON.parse(text)).toEqual(response.structuredContent);
  expect(text).not.toContain('�');
});

it('routes by authorized project name and keeps duplicate jobs, approvals and revocation project-specific', async () => {
  const t = await boot();
  const a = t.store.createProject('AHU Koperasi', t.root, 'read-only');
  const b = t.store.createProject('AHU Notariat', t.root, 'read-only');
  const privateProject = t.store.createProject('Private', t.root, 'read-only', 'owner');
  const issue = (project_ids: string[]) => t.app.inject({ method: 'POST', url: settings, headers: t.headers, payload: { project_ids } });
  expect((await issue([a.id, privateProject.id])).statusCode).toBe(404);
  expect((await issue([])).statusCode).toBe(400);
  const grant = await issue([a.id, b.id]);
  expect(grant.statusCode).toBe(201);
  const { call, token } = await t.resume(grant.json().token);
  const args = { ...target, prompt: 'review' };
  for (const project of [undefined, 'AHU', 'Private']) {
    expect(await call('start_job', { ...args, project })).toEqual({ error: true });
    expect(await call('query', { question: 'latency', project })).toEqual({ error: true });
  }
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('ok');
  const backend = vi.spyOn(t.dispatcher, 'chatBackend');
  const read = await call('query', { question: 'latency', project: 'koperasi' });
  expect(read.status).toBe('done');
  expect(ask).toHaveBeenCalledOnce();
  expect(backend).toHaveBeenCalledWith(a.id);
  const first = await call('start_job', { ...args, project: 'koperasi' });
  expect(await call('start_job', { ...args, project: 'AHU Koperasi' })).toEqual(first);
  const other = await call('start_job', { ...args, project: 'Notariat' });
  expect(other.job_id).not.toBe(first.job_id);
  expect((await t.get(approvals)).json()).toMatchObject([{project: a.name}, {project: b.name}]);
  t.store.setProjectAccess(a.id, 'owner', []);
  t.store.setProjectAccess(a.id, 'all', []);
  expect((await t.decide(String(first.job_id))).statusCode).toBe(404);
  expect(await call('get_job', { job_id: read.job_id })).toEqual({ error: true });
  expect(await call('query', { question: 'q', project: 'koperasi' })).toEqual({ error: true });
  expect((await t.get(settings)).json().project_ids).toEqual([b.id]);
  const conv = (await t.decide(String(other.job_id))).json().conversation_id;
  expect(t.store.getConversation(conv)?.project_id).toBe(b.id);
  await until(() => turnsDone(t.store, conv, 1));
  expect(await call('get_job', { job_id: other.job_id })).toMatchObject({ status: 'done' });
  t.store.deleteProject(b.id);
  expect((await t.rpc(bearer(token))).statusCode).toBe(401);
});

it('can edit a connection without rotating it or restoring removed project jobs', async () => {
  const t = await boot();
  const second = t.store.createProject('Second', t.root);
  const { run, result, call } = await t.connect();
  const original = await run();
  const save = (project_ids: string[], revision: string) => t.app.inject({method: 'PUT', url: settings, headers: t.headers, payload: { project_ids, revision }});
  const current = (await t.get(settings)).json();
  const updated = await save([second.id], current.revision);
  expect(updated.statusCode).toBe(200);
  expect((await save([t.project.id], current.revision)).statusCode).toBe(409);
  expect((await save([second.id, t.project.id], updated.json().revision)).statusCode).toBe(200);
  expect(await result()).toEqual({error: true});
  expect((await t.decide(String(original.job_id))).statusCode).toBe(404);
  expect(await call('start_job', { ...target, prompt: 'hello', project: second.name })).toMatchObject({progress: 'awaiting_approval'});
});

it('preserves an encrypted pending change and its fingerprint across the single-project schema upgrade', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-project-upgrade-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.db');
  const old = new Store(file);
  const project = old.createProject('AHU Koperasi', dir);
  const token = 'dwm_' + 'z'.repeat(43);
  const hash = sessionHash(token);
  const digest = sessionHash(JSON.stringify(['start_job', 'hello', target.stream_id, target.thread_root_id]));
  const job = { id: missing, request: 'change:' + digest, digest, target, prompt: 'hello' };
  const expires = Date.now() + 60_000;
  const payload = new Sealer('test-secret-key').seal(JSON.stringify(job));
  old.db.exec(`DROP TABLE workspace_jobs; DROP TABLE workspace_projects; DROP TABLE workspace_oauth_used;
    DROP TABLE workspace_oauth_retired; DROP TABLE workspace_revocations;
    DROP TABLE workspace_oauth_sessions; DROP TABLE workspace_grants;
    CREATE TABLE workspace_grants (user_key TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE);
    CREATE TABLE workspace_jobs (id TEXT PRIMARY KEY, grant_hash TEXT NOT NULL REFERENCES workspace_grants(hash) ON DELETE CASCADE,
      request_hash TEXT NOT NULL, pending INTEGER NOT NULL, payload TEXT NOT NULL, expires_at INTEGER, UNIQUE(grant_hash,request_hash));
    CREATE INDEX workspace_pending ON workspace_jobs(grant_hash,pending);
    CREATE INDEX workspace_expiry ON workspace_jobs(expires_at) WHERE payload<>'';`);
  old.db.prepare('INSERT INTO workspace_grants VALUES (?,?,?)').run('owner', hash, project.id);
  old.db.prepare('INSERT INTO workspace_jobs VALUES (?,?,?,?,?,?)').run(missing, hash, sessionHash(job.request), 1, payload, expires);
  old.db.close();
  const store = new Store(file);
  cleanup.push(async () => store.db.close());
  const t = await listen({}, store);
  expect(store.workspaceProjects(hash)).toEqual([project.id]);
  expect(store.db.prepare('SELECT payload,expires_at FROM workspace_jobs WHERE id=?').get(missing)).toEqual({ payload, expires_at: expires });
  const client = await t.resume(token, missing);
  const pending = await client.result();
  expect(pending).toMatchObject({ job_id: missing, status: 'queued', progress: 'awaiting_approval' });
  expect(await client.run()).toEqual(pending);
  expect(store.pendingWorkspaceJobs(hash)).toHaveLength(1);
});

it('routes identical project names by authorized UUID and identifies the exact project in approvals', async () => {
  const t = await boot();
  const a = t.project;
  const b = t.store.createProject(a.name, t.root, 'read-only');
  const unlinked = t.store.createProject(a.name, t.root);
  // A project name must never capture an ID that is outside the grant.
  const misleading = t.store.createProject(unlinked.id, t.root);
  const grant = await t.app.inject({ method: 'POST', url: settings, headers: t.headers,
    payload: { project_ids: [a.id, b.id, misleading.id] } });
  const { call } = await t.resume(grant.json().token);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('ok');
  const backend = vi.spyOn(t.dispatcher, 'chatBackend');
  const start = (project: string) => call('start_job', { project, prompt: 'review', ...target });
  const read = (project: string) => call('query', { project, question: 'latency' });
  for (const project of [a.name, unlinked.id]) {
    expect(await read(project)).toEqual({ error: true });
    expect(await start(project)).toEqual({ error: true });
  }
  expect(ask).not.toHaveBeenCalled();
  expect(await read(b.id)).toMatchObject({ status: 'done' });
  expect(backend).toHaveBeenCalledWith(b.id);
  const first = await start(a.id);
  const second = await start(b.id);
  expect(first.status).toBe('queued');
  expect(second.status).toBe('queued');
  expect(first.job_id).not.toBe(second.job_id);
  expect(await start(a.id)).toEqual(first);
  expect((await t.get(approvals)).json()).toMatchObject([a, b].map(p => ({
    project: p.name, project_id: p.id, project_path: p.path,
  })));
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const conv = (await t.decide(String(second.job_id))).json().conversation_id;
  expect(t.store.getConversation(conv)?.project_id).toBe(b.id);
  t.store.setProjectAccess(b.id, 'owner', []);
  expect(await read(b.id)).toEqual({ error: true });
  expect(await start(b.id)).toEqual({ error: true });
});
