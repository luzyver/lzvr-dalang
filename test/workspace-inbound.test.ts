import * as workspaceClient from '../src/workspace-client.js';
import { DatabaseSync } from 'node:sqlite';
import { Dispatcher } from '../src/dispatcher.js';
import * as databases from '../src/databases.js';
import { readDbApprovals, readDbLog } from '../src/database-routes.js';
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
  const query = tools.find(t => t.name === 'query')!;
  expect(query.inputSchema.required).toEqual(['question']);
  expect(query.inputSchema.properties?.project).toMatchObject({ description: expect.stringMatching(/optional/i) });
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
  expect(await call('start_job', args)).toEqual({ error: true });
  for (const project of ['AHU', 'Private']) {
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

it('answers without picking a project on a multi-project connection and keeps explicit reads separate', async () => {
  const t = await boot({}, new Store(), 50);
  const other = t.store.createProject('Koperasi', t.root);
  const grant = await t.app.inject({ method: 'POST', url: settings, headers: t.headers,
    payload: { project_ids: [t.project.id, other.id] } });
  const { call } = await t.resume(grant.json().token);
  const backend = vi.spyOn(t.dispatcher, 'chatBackend');
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('project result');
  let finish!: (answer: string) => void;
  ask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const args = { question: 'cek jumlah notaris di staging' };
  const pending = await call('query', args);
  expect(pending.status).toBe('pending');
  await until(() => !!finish);
  expect(backend).not.toHaveBeenCalled();
  expect(ask.mock.calls[0]![1]).not.toMatch(/Shared|Koperasi/);
  expect(ask.mock.calls[0]![2].queryMcp).toBeUndefined();
  expect(await call('query', args)).toEqual(pending);
  const scoped = await call('query', { ...args, project: t.project.name });
  expect(scoped.job_id).toEqual(expect.any(String));
  expect(scoped.job_id).not.toBe(pending.job_id);
  await until(() => ask.mock.calls.length === 2);
  finish('unscoped result');
  const poll = () => call('get_job', { job_id: pending.job_id });
  t.store.setProjectAccess(t.project.id, 'owner', []);
  expect(await poll()).toMatchObject({ status: 'done', result: 'unscoped result' });
  expect(await call('get_job', { job_id: scoped.job_id })).toEqual({ error: true });
  t.store.setProjectAccess(other.id, 'owner', []);
  await expect(poll()).rejects.toThrow('Workspace authorization required.');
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
  old.db.exec(`DROP TABLE workspace_bot_rules; DROP TABLE workspace_jobs; DROP TABLE workspace_projects; DROP TABLE workspace_oauth_used;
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

async function withDatabases(enable = true, budget = 8000) {
  const t = await boot({}, new Store(), budget);
  const file = join(t.base, 'sample.db');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE notaris(id INTEGER, status TEXT); INSERT INTO notaris VALUES (1,'active'), (1,'active'), (2,'active'), (3,'inactive')");
  db.close();
  const shared = { id: 'staging', label: 'Staging', driver: 'sqlite', file, access: 'all', agent: 'approve', readOnly: false, password: 'hidden-password' };
  const set = (agent: string) => t.store.setKv('db_connections', JSON.stringify([
    { ...shared, id: 'private', access: 'owner' }, { ...shared, id: 'disabled', agent: 'off' },
    { ...shared, id: 'cache', driver: 'redis' }, { ...shared, agent },
  ]));
  set('approve');
  const setRead = async (database_read: boolean) => {
    const { revision } = (await t.get(settings)).json();
    const reply = await t.app.inject({ method: 'PUT', url: settings, headers: t.headers,
      payload: { project_ids: [t.project.id], revision, database_read } });
    expect(reply.statusCode).toBe(200);
    expect(reply.json().database_read).toBe(database_read);
  };
  const client = await t.connect();
  if (enable) await setRead(true);
  return { ...t, ...client, set, file, setRead };
}

it.each(['codex', 'claude'] as const)('uses isolated %s to count staging rows and rechecks access on get_job', async backend => {
  // Exercise the pending path even on a fast machine.
  const t = await withDatabases(true, backend === 'claude' ? 15 : 8000);
  const other = t.store.createProject('Notariat', t.root);
  t.store.updateWorkspaceProjects(sessionHash(t.token), [t.project.id, other.id]);
  const command = [process.execPath, join(import.meta.dirname, 'fake-query.mjs')];
  const runner = new Dispatcher(t.store, { homes: [t.base], claudeHomes: [t.base], command, claudeCommand: command });
  vi.spyOn(t.dispatcher, 'ask').mockImplementation((_, prompt, options) => runner.ask(backend, prompt, options));
  const answer = await t.call('query', { question: 'Count active notaries in staging' });
  const poll = () => t.call('get_job', { job_id: answer.job_id });
  expect(answer.job_id).toEqual(expect.any(String));
  const expected = { status: 'done', result: 'staging 2', job_id: answer.job_id };
  if (answer.status === 'pending') {
    await expect.poll(poll, { interval: 250, timeout: 15_000 }).toMatchObject(expected);
  } else {
    expect(answer).toMatchObject(expected);
    expect(await poll()).toEqual(answer);
  }
  expect(t.store.listConversations(t.project.id)).toHaveLength(0);
  const [log] = readDbLog(t.store, 'staging');
  expect(log).toMatchObject({ who: 'sari', ok: true, rows: 1 });
  expect(JSON.stringify(log)).not.toContain('active');
  t.set('off');
  expect(await poll()).toEqual({ error: true });
});

it('restricts the worker to SQL reads even with write access and invalidates its credentials on revocation', async () => {
  const t = await withDatabases();
  t.set('read-write');
  const run = vi.spyOn(databases, 'runScript');
  const ask = vi.spyOn(t.dispatcher, 'ask').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let finish!: (text: string) => void;
  const pending = t.call('query', { question: 'Count notaries' });
  await until(() => ask.mock.calls.length === 1);
  try {
    const access = ask.mock.calls[0]![2].queryMcp;
    expect(access).toBeDefined();
    const { url, token } = access!;
    expect((await fetch(url, { method: 'POST', headers: bearer(t.token) })).status).toBe(401);
    const client = new Client({ name: 'test', version: '1' });
    cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: bearer(token) } }));
    const tools = (await client.listTools()).tools;
    expect(tools.map(x => x.name).sort()).toEqual(['db_list_connections', 'db_query', 'db_schema']);
    expect(tools.every(x => x.annotations?.readOnlyHint)).toBe(true);
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
    const list = JSON.stringify(await call('db_list_connections'));
    expect(list).toContain('staging');
    for (const value of ['private', 'disabled', 'cache', 'hidden-password', t.file, token]) expect(list.includes(value)).toBe(false);
    for (const connection of ['private', 'disabled', 'cache']) {
      expect((await call('db_schema', { connection })).isError).toBe(true);
      expect((await call('db_query', { connection, sql: 'SELECT 1' })).isError).toBe(true);
    }
    const query = (sql: string) => call('db_query', { connection: 'staging', sql });
    for (const sql of ['DELETE FROM notaris', 'WITH c AS (DELETE FROM notaris) SELECT * FROM c', 'SELECT 1; SELECT 2',
      'SELECT 1 INTO OUTFILE x', 'SELECT 1 /*! INTO OUTFILE x */', 'SELECT id FROM notaris FOR UPDATE',
      'SELECT load_extension(1)', 'SELECT pg_notify(1, 2)', 'SELECT "pg_notify"(1,2)', 'SELECT x.count(1)', 'SELECT 1 /* ok */']) {
      expect((await query(sql)).isError, sql).toBe(true);
    }
    expect(run).not.toHaveBeenCalled();
    expect((await query('SELECT count(*) FROM notaris')).isError).toBeFalsy();
    expect(run.mock.calls[0]![2].readOnly).toBe(true);
    expect(readDbApprovals(t.store)).toEqual([]);
    t.set('off');
    expect((await query('SELECT 1')).isError).toBe(true);
    t.set('approve');
    t.store.revokeWorkspaceGrant(t.user.id);
    expect((await fetch(url, { method: 'POST', headers: bearer(token) })).status).toBe(401);
  } finally {
    finish('late answer');
    await pending;
  }
});

it('keeps manual grants evidence-only until the account explicitly enables database reads', async () => {
  const t = await withDatabases(false);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('answer');
  const read = async () => {
    expect(await t.call('query', { question: 'Available connections?' })).toMatchObject({ status: 'done' });
    return !!ask.mock.calls.at(-1)![2].queryMcp;
  };
  expect(await read()).toBe(false);
  expect((await t.get(settings)).json().database_read).toBe(false);
  await t.setRead(true);
  expect(await read()).toBe(true);
  await t.setRead(false);
  expect(await read()).toBe(false);
});

it('upgrades pre-consent OAuth and manual grants without database privileges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-grant-upgrade-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.db');
  const old = new Store(file);
  const project = old.createProject('Shared', dir);
  old.setWorkspaceGrant('owner', 'first', [project.id], 'oauth');
  old.setWorkspaceGrant('second-user', 'second', [project.id]);
  if (old.db.prepare("SELECT 1 FROM pragma_table_info('workspace_grants') WHERE name='db_consent'").get()) {
    old.db.exec('ALTER TABLE workspace_grants DROP COLUMN db_consent');
  }
  old.db.close();
  const store = new Store(file);
  cleanup.push(async () => store.db.close());
  for (const hash of ['first', 'second']) {
    expect(store.workspaceGrantByHash(hash)?.db_consent).toBeNull();
    expect(store.workspaceProjects(hash)).toEqual([project.id]);
  }
});

it.each(['before completion', 'after completion', 'consent revoked and restored'])(
  'withholds connection-list-only answers when access changes %s', async mode => {
    const t = await withDatabases();
    vi.spyOn(t.dispatcher, 'ask').mockImplementation(async (_, __, { queryMcp }) => {
      const client = new Client({ name: 'fixture', version: '1' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(queryMcp!.url), { requestInit: { headers: bearer(queryMcp!.token) } }));
        const list = await client.callTool({ name: 'db_list_connections', arguments: {} });
        if (!JSON.stringify(list).includes('staging')) return 'No metadata';
        if (mode === 'before completion') t.set('off');
        return 'Found staging';
      } finally { await client.close(); }
    });
    const answer = await t.call('query', { question: 'List database connections' });
    const poll = () => t.call('get_job', { job_id: answer.job_id });
    if (mode === 'before completion') {
      expect(answer).toMatchObject({ status: 'failed' });
      expect(await poll()).not.toHaveProperty('result');
      return;
    }
    expect(answer).toMatchObject({ status: 'done', result: 'Found staging' });
    expect(await poll()).toEqual(answer);
    if (mode === 'after completion') t.set('off');
    else {
      await t.setRead(false);
      expect(await poll()).toEqual({ error: true });
      await t.setRead(true);
    }
    expect(await poll()).toEqual({ error: true });
  });

it('binds an explicit manual opt-in to that token and stops an in-flight worker on withdrawal', async () => {
  const t = await boot();
  t.store.setKv('db_connections', JSON.stringify([{ id: 'staging', driver: 'sqlite', file: 'unused', access: 'all', agent: 'read-only' }]));
  const create = await t.app.inject({ method: 'POST', url: settings, headers: t.headers,
    payload: { project_ids: [t.project.id], database_read: true } });
  expect(create.json().database_read).toBe(true);
  const client = await t.resume(create.json().token);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let finish!: (value: string) => void;
  const pending = client.call('query', { question: 'Available connections?' });
  await until(() => ask.mock.calls.length > 0);
  try {
    const { url, token } = ask.mock.calls[0]![2].queryMcp!;
    const change = (revision: string, database_read: boolean) => t.app.inject({ method: 'PUT', url: settings, headers: t.headers,
      payload: { revision, project_ids: [t.project.id], database_read } });
    const removed = await change(create.json().revision, false);
    expect(removed.statusCode).toBe(200);
    expect((await change(removed.json().revision, true)).statusCode).toBe(200);
    expect((await fetch(url, { method: 'POST', headers: bearer(token) })).status).toBe(401);
  } finally { finish('private'); }
  expect(await pending).toMatchObject({ status: 'failed' });
  const replaced = await t.issue();
  expect(replaced.json().database_read).toBe(false);
});

it.each(['consent', 'connection', 'grant', 'schema'])('cancels a live read on %s withdrawal and retains its audit entry', async mode => {
  const t = await withDatabases();
  // Synthetic wire server: hold the first SELECT so revocation occurs inside the driver.
  const mysql = (await import('mysql2')).default as any;
  const seen: string[] = [];
  const conns: any[] = [];
  let release: (() => void) | undefined;
  const server = mysql.createServer((conn: any) => {
    conns.push(conn);
    conn.serverHandshake({ protocolVersion: 10, serverVersion: '8.0.0-fake', connectionId: conns.length,
      statusFlags: 2, characterSet: 8, capabilityFlags: 0xffffff,
      authCallback: (_: unknown, done: () => void) => { done(); conn._resetSequenceId(); } });
    const reply = () => { conn.writeOk(); conn._resetSequenceId(); };
    conn.on('stmt_prepare', reply); // mysql2 routes SET SESSION here.
    conn.on('error', () => {});
    conn.on('query', (sql: string) => {
      seen.push(sql);
      if (/^SELECT/i.test(sql) && !release) release = reply;
      else reply();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    for (const conn of conns) conn.stream.destroy();
    await new Promise<void>(resolve => server.close(resolve));
  });
  const config = { id: 'staging', driver: 'mariadb', host: '127.0.0.1', port: server._server.address().port,
    ssl: 'disable', database: 'app', access: 'all', agent: 'read-only' };
  t.store.setKv('db_connections', JSON.stringify([config]));
  const tool = mode === 'schema' ? 'db_schema' : 'db_query';
  vi.spyOn(t.dispatcher, 'ask').mockImplementation(async (_, __, { queryMcp }) => {
    const client = new Client({ name: 'fixture', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(queryMcp!.url), { requestInit: { headers: bearer(queryMcp!.token) } }));
      await client.callTool({ name: tool, arguments: { connection: 'staging', ...(mode !== 'schema' && { sql: "SELECT 'private-literal'" }) } });
      return 'private answer';
    } finally { await client.close(); }
  });
  const pending = t.call('query', { question: 'Check staging' });
  try {
    await until(() => !!release);
    if (mode === 'connection') t.store.setKv('db_connections', JSON.stringify([{ ...config, agent: 'off' }]));
    else if (mode === 'grant') t.store.revokeWorkspaceGrant(t.user.id);
    else await t.setRead(false);
    await until(() => seen.includes('KILL QUERY 1'), 2000);
  } finally {
    // Simulate a reply racing cancellation. A schema read must not start the next catalog query.
    release?.();
    await pending;
  }
  expect(seen.filter(sql => /^SELECT/i.test(sql))).toHaveLength(1);
  expect(await pending).not.toHaveProperty('result');
  await until(() => readDbLog(t.store, 'staging').length > 0);
  const audit = readDbLog(t.store, 'staging');
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ who: 'sari', ok: false, error: 'cancelled', rows: 0 });
  expect(JSON.stringify(audit)).not.toMatch(/private-literal|information_schema|private answer/);
});


async function botFixture(store = new Store()) {
  const t = await boot({}, store);
  const identity = { kind: 'bot', scopes: ['read', 'write'] };
  const calls: unknown[] = [];
  const root = { id: target.thread_root_id, stream_id: target.stream_id, author: { kind: 'staff', id: missing },
    created_at: new Date().toISOString(), body_md: 'hello', seq: 1 };
  const replies: (typeof root & { thread_root_id: string })[] = [];
  const send = vi.fn(async () => ({ content: [] }));
  const lookup = vi.fn(async () => ({ structuredContent: identity }));
  const readThread = vi.fn(async () => ({ structuredContent: { root, replies: { items: replies } } }));
  const clientSpy = vi.spyOn(workspaceClient, 'withWorkspaceClient').mockImplementation(async (token, active, run) => {
    expect(['vwb_fixture', 'vwb_replacement']).toContain(token);
    expect(active()).toBe(true);
    const result = await run({ callTool: async (call: { name: string }) => {
      if (!active()) throw Error('Connection changed');
      if (call.name === 'whoami') return lookup();
      if (call.name === 'read_thread') return readThread();
      calls.push(call);
      return send();
    } } as unknown as Client);
    if (!active()) throw Error('Access revoked');
    return result;
  });
  t.store.setWorkspaceBotToken('vwb_fixture');
  const client = await t.connect();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  const enable = () => t.store.addWorkspaceBotRule(hash, t.project.id, target.stream_id, missing);
  const disable = () => t.store.removeWorkspaceBotRule(hash, t.store.workspaceBotRules(hash)[0]!.id);
  enable();
  const run = (prompt = 'hello', id = root.id) => client.call('start_job', { ...target, prompt, source_message_id: id });
  const share = (enabled: boolean, headers = t.headers) => t.app.inject({ method: 'PUT', headers,
    url: settings + '/rules/' + t.store.workspaceBotRules(hash)[0]!.id, payload: { enabled } });
  return { ...t, ...client, share, enable, disable, run, calls, rootMessage: root, replies, send, identity, lookup, readThread, clientSpy };
}

it('runs a trusted job once as the requester and replies as the bot', async () => {
  const t = await botFixture();
  const job = await t.run();
  expect(job.progress).not.toBe('awaiting_approval');
  expect((await t.run()).job_id).toBe(job.job_id);
  await until(() => t.calls.length > 0);
  expect(t.calls).toEqual([{ name: 'reply_in_thread', arguments: {
    message_id: target.thread_root_id, body_md: 'hello', idempotency_key: job.job_id,
  } }]);
  const chats = t.store.listConversations(t.project.id);
  expect(chats).toHaveLength(1);
  expect(t.store.promptOrigins(chats[0]!.id).values().next().value?.author).toBe('sari');
});

it('refuses a mismatched stream and keeps unrelated streams on manual approval', async () => {
  const t = await botFixture();
  t.rootMessage.stream_id = missing;
  expect(await t.run()).toEqual({ error: true });
  expect(await t.call('start_job', { ...target, stream_id: missing, prompt: 'hello' })).toMatchObject({ progress: 'awaiting_approval' });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
  expect(t.calls).toEqual([]);
});

it('retries a bot timeout with the same key and removes a successful delivery', async () => {
  const t = await botFixture();
  t.send.mockRejectedValueOnce(Error('timeout'));
  const job = await t.run();
  await until(() => t.calls.length === 1);
  t.store.deleteConversation(t.store.listConversations(t.project.id)[0]!.id);
  t.store.scheduleWorkspaceReply(String(job.job_id), Date.now());
  await until(() => t.calls.length === 2);
  expect(t.calls[1]).toEqual(t.calls[0]);
  expect(t.store.dueWorkspaceReplies()).toEqual([]);
});

it('does not post after the requester revokes the grant', async () => {
  const t = await botFixture();
  const job = await t.run();
  expect(job.progress).not.toBe('awaiting_approval');
  t.store.revokeWorkspaceGrant(t.user.id);
  expect(t.store.dueWorkspaceReplies()).toEqual([]);
  expect(t.calls).toEqual([]);
});

it('refuses personal credentials or a read-only bot before starting', async () => {
  const t = await botFixture();
  t.identity.kind = 'oauth';
  expect(await t.run()).toEqual({ error: true });
  t.identity.kind = 'bot';
  t.identity.scopes = ['read'];
  expect(await t.run()).toEqual({ error: true });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
});

it('delivers the original execution after restarting with an unsent reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-bot-'));
  const file = join(dir, 'state.db');
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const t = await botFixture(new Store(file));
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const job = await t.run();
  const conv = t.store.listConversations(t.project.id)[0]!.id;
  await t.app.close();
  t.store.db.close();
  const reopened = new Store(file);
  cleanup.push(async () => reopened.db.close());
  const after = await listen({ FAKE_ANSWER: 'resumed vwb_private' }, reopened);
  after.dispatcher.kick(conv);
  await until(() => t.calls.length > 0);
  expect(t.calls).toMatchObject([{ arguments: { body_md: 'resumed [redacted]', idempotency_key: job.job_id } }]);
});

it('limits automated work across users and projects until the active execution ends', async () => {
  const t = await botFixture();
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const other = t.store.createProject('Other', t.root, 'read-only');
  const grant = t.store.workspaceGrant(t.user.id)!;
  t.store.updateWorkspaceProjects(grant.hash, [t.project.id, other.id]);
  t.store.addWorkspaceBotRule(grant.hash, other.id, target.stream_id, missing);
  const issued = await t.app.inject({ method: 'POST', url: settings, headers: AUTH, payload: { project_id: t.project.id } });
  const owner = await t.resume(issued.json().token);
  t.store.addWorkspaceBotRule(t.store.workspaceGrant('owner')!.hash, t.project.id, target.stream_id, missing);
  const run = (prompt: string) => {
    const id = crypto.randomUUID();
    t.replies.push({ ...t.rootMessage, thread_root_id: target.thread_root_id, id, body_md: prompt, seq: 2 + t.replies.length });
    return t.call('start_job', { ...target, project: t.project.id, prompt, source_message_id: id });
  };
  const results = await Promise.all([run('first'), run('second')]);
  expect(results.filter(r => r.job_id)).toHaveLength(1);
  expect(await t.call('start_job', { ...target, project: other.id, prompt: 'third' })).toEqual({ error: true });
  const conv = t.store.listConversations(t.project.id)[0]!.id;
  t.store.popQueue(conv);
  expect(await owner.call('start_job', { ...target, prompt: 'hello', source_message_id: target.thread_root_id })).toEqual({ error: true });
  t.store.endRunning(conv);
  expect(await owner.call('start_job', { ...target, prompt: 'hello', source_message_id: target.thread_root_id })).toHaveProperty('job_id');
});

it('defers a corrupt job without blocking a later reply', async () => {
  const t = await botFixture();
  t.rootMessage.body_md = 'corrupt';
  const bad = await t.run('corrupt');
  const conv = t.store.listConversations(t.project.id)[0]!.id;
  await until(() => turnsDone(t.store, conv, 1));
  t.store.db.prepare("UPDATE workspace_jobs SET payload='broken',reply_at=1 WHERE id=?").run(String(bad.job_id));
  t.replies.push({ ...t.rootMessage, id: missing, body_md: 'good', thread_root_id: target.thread_root_id, seq: 2 });
  const good = await t.run('good', missing);
  await until(() => t.calls.some(c => JSON.stringify(c).includes(String(good.job_id))), 4500);
  expect(t.store.dueWorkspaceReplies()).toEqual([]);
});

it('blocks bot loops, missing sources, stale messages, forged prompts and other authors', async () => {
  const t = await botFixture();
  expect(await t.call('start_job', { ...target, prompt: 'hello' })).toEqual({ error: true });
  expect(await t.run('different')).toEqual({ error: true });
  t.rootMessage.author.kind = 'bot';
  expect(await t.run()).toEqual({ error: true });
  t.rootMessage.author = { kind: 'staff', id: crypto.randomUUID() };
  expect(await t.run()).toEqual({ error: true });
  t.rootMessage.author.id = missing;
  t.rootMessage.created_at = new Date(Date.now() - 3600000).toISOString();
  expect(await t.run()).toEqual({ error: true });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
});

it('blocks delivery after the source message changes', async () => {
  const t = await botFixture();
  expect(await t.run()).toHaveProperty('job_id');
  t.rootMessage.body_md = 'changed';
  await until(() => t.store.db.prepare('SELECT reply_at FROM workspace_jobs').get()?.reply_at === null);
  expect(t.calls).toEqual([]);
});

it('stops retrying after three failed attempts', async () => {
  const t = await botFixture();
  t.send.mockRejectedValue(Error('timeout'));
  const job = await t.run();
  for (let n = 1; n <= 3; n++) {
    await until(() => t.calls.length === n);
    if (n < 3) t.store.scheduleWorkspaceReply(String(job.job_id), Date.now());
  }
  expect(t.store.db.prepare('SELECT reply_at FROM workspace_jobs').get()?.reply_at).toBeNull();
});

it('limits each thread separately across restarts and prevents source reuse', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-bot-limit-'));
  const file = join(dir, 'state.db');
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  let store = new Store(file);
  const now = Date.now();
  expect(store.reserveWorkspaceMessage('thread', 'one', now)).toBe(true);
  expect(store.reserveWorkspaceMessage('thread', 'one', now)).toBe(false);
  for (let i = 0; i < 3; i++) expect(store.reserveWorkspaceSend('thread', now)).toBe(true);
  store.db.close();
  store = new Store(file);
  expect(store.reserveWorkspaceMessage('thread', 'one', now)).toBe(false);
  expect(store.reserveWorkspaceMessage('thread', 'two', now)).toBe(true);
  expect(store.reserveWorkspaceMessage('thread', 'three', now)).toBe(true);
  expect(store.reserveWorkspaceMessage('thread', 'four', now)).toBe(false);
  expect(store.reserveWorkspaceSend('thread', now)).toBe(false);
  expect(store.reserveWorkspaceSend('another', now)).toBe(true);
  expect(store.reserveWorkspaceSend('thread', now + 60001)).toBe(true);
  store.db.close();
});

it('keeps unmatched requests on manual approval without changing retry identity', async () => {
  const t = await botFixture();
  t.disable();
  const manual = await t.call('start_job', { ...target, prompt: 'hello' });
  expect(manual.progress).toBe('awaiting_approval');
  expect(await t.run()).toEqual(manual);
  expect(t.calls).toEqual([]);
});

it('preserves a manual rejection after enabling automation', async () => {
  const t = await botFixture();
  t.disable();
  const manual = await t.run();
  expect((await t.decide(String(manual.job_id), 'reject')).statusCode).toBe(200);
  t.enable();
  expect(await t.run()).toMatchObject({ job_id: manual.job_id, progress: 'rejected' });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
  expect(t.lookup).not.toHaveBeenCalled();
});

it('preserves a completed job after disabling automation', async () => {
  const t = await botFixture();
  const job = await t.run();
  await until(() => t.calls.length === 1);
  t.disable();
  expect(await t.run()).toMatchObject({ job_id: job.job_id, status: 'done' });
  expect((await t.get(approvals)).json()).toEqual([]);
});

it('persists the attempt and deadline across restart during a Workspace lookup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-lookup-'));
  const file = join(dir, 'state.db');
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const t = await botFixture(new Store(file));
  let interrupt!: () => void;
  const gate = new Promise<void>(resolve => { interrupt = resolve; });
  t.lookup.mockImplementationOnce(async () => ({ structuredContent: t.identity }))
    .mockImplementationOnce(async () => { await gate; throw Error('interrupted'); });
  const job = await t.run();
  await until(() => t.lookup.mock.calls.length === 2);
  await t.app.close();
  t.store.db.close();
  interrupt();
  const reopened = new Store(file);
  cleanup.push(async () => reopened.db.close());
  const after = await listen({}, reopened);
  const row = reopened.db.prepare('SELECT reply_attempts, reply_at FROM workspace_jobs WHERE id=?').get(String(job.job_id));
  expect(row?.reply_attempts).toBe(1);
  expect(Number(row?.reply_at)).toBeGreaterThan(Date.now());
  expect(reopened.dueWorkspaceReplies()).toEqual([]);
  reopened.scheduleWorkspaceReply(String(job.job_id), Date.now());
  await until(() => t.calls.length === 1);
  expect(reopened.db.prepare('SELECT reply_attempts FROM workspace_jobs').get()?.reply_attempts).toBe(2);
});

it('defers a rate-limited delivery without using its last attempt', async () => {
  const t = await botFixture();
  t.lookup.mockImplementationOnce(async () => ({ structuredContent: t.identity }))
    .mockImplementationOnce(async () => {
      for (let i = 0; i < 3; i++) t.store.reserveWorkspaceSend(target.thread_root_id, Date.now());
      return { structuredContent: t.identity };
    });
  await t.run();
  t.store.db.prepare('UPDATE workspace_jobs SET reply_attempts=2').run();
  await until(() => t.lookup.mock.calls.length === 2 && !t.store.dueWorkspaceReplies().length);
  const row = t.store.db.prepare('SELECT reply_attempts, reply_at FROM workspace_jobs').get();
  expect(row?.reply_attempts).toBe(2);
  expect(Number(row?.reply_at)).toBeGreaterThan(Date.now());
  expect(t.calls).toEqual([]);
});

it('keeps a source rejection across whitespace-only changes and automation activation', async () => {
  const t = await botFixture();
  t.disable();
  const manual = await t.run(' \thello\n');
  expect(await t.run('hello')).toEqual(manual);
  expect((await t.decide(String(manual.job_id), 'reject')).statusCode).toBe(200);
  t.enable();
  expect(await t.run('\nhello  ')).toMatchObject({ job_id: manual.job_id, progress: 'rejected' });
  expect(t.lookup).not.toHaveBeenCalled();
  expect(t.store.listConversations(t.project.id)).toEqual([]);
});

it('recognizes a pre-normalization rejection even when its original prompt is gone', async () => {
  const t = await botFixture();
  const digest = sessionHash(JSON.stringify(['start_job', '  hello\n', target.stream_id, target.thread_root_id]));
  const request = 'change:' + sessionHash(digest + target.thread_root_id);
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  t.store.saveWorkspaceJob(hash, { id: missing, project: t.project.id, digest, request,
    target: { ...target, source_message_id: target.thread_root_id } });
  t.store.db.prepare('UPDATE workspace_jobs SET source_key=NULL WHERE id=?').run(missing);
  expect(await t.run('hello ')).toMatchObject({ job_id: missing, progress: 'rejected' });
  expect(t.lookup).not.toHaveBeenCalled();
  expect(t.store.listConversations(t.project.id)).toEqual([]);
});

it('returns the same automatic job for a padded retry without rechecking the source', async () => {
  const t = await botFixture();
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  const job = await t.run('hello');
  expect(job).toHaveProperty('job_id');
  expect(await t.run('\t hello\r\n')).toEqual(job);
  expect(t.lookup).toHaveBeenCalledTimes(1);
});

it('restricts bot settings to the owner and stores only verified bot tokens encrypted', async () => {
  const t = await botFixture();
  t.store.setWorkspaceBotToken(null);
  const url = '/api/settings/valid-workspace/bot';
  const put = (token: string) => t.app.inject({ method: 'PUT', url, headers: AUTH, payload: { token } });
  for (const method of ['GET', 'PUT', 'DELETE'] as const) {
    const res = await t.app.inject({ method, url, headers: t.headers, ...(method === 'PUT' && { payload: { token: 'vwb_fixture' } }) });
    expect(res.statusCode).toBe(403);
  }
  expect(t.lookup).not.toHaveBeenCalled();
  expect((await put('wrong')).statusCode).toBe(400);
  t.identity.kind = 'oauth';
  expect((await put('vwb_fixture')).statusCode).toBe(400);
  t.identity.kind = 'bot';
  t.identity.scopes = ['read', 'write'];
  const saved = await put('vwb_fixture');
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toEqual({ connected: true });
  expect((await t.get(url, AUTH)).json()).toEqual(saved.json());
  const row = t.store.db.prepare("SELECT value FROM kv WHERE key='workspace_bot'").get();
  expect(Sealer.isSealed(String(row?.value))).toBe(true);
  expect(row?.value).not.toContain('vwb_fixture');
  t.identity.scopes = ['read'];
  expect((await put('vwb_fixture')).statusCode).toBe(400);
  expect((await t.get(url, AUTH)).json().connected).toBe(true);
  const removed = await t.app.inject({ method: 'DELETE', url, headers: AUTH });
  expect(removed.json()).toEqual({ connected: false });
  expect(t.store.getKv('workspace_bot')).toBeNull();
  expect(await t.run()).toMatchObject({ progress: 'awaiting_approval' });
});

it('removing the bot invalidates a pending token check and cancels outstanding replies', async () => {
  const t = await botFixture();
  vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
  expect(await t.run()).toHaveProperty('job_id');
  const url = '/api/settings/valid-workspace/bot';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.lookup.mockImplementationOnce(async () => { await gate; return { structuredContent: t.identity }; });
  const pending = t.app.inject({ method: 'PUT', url, headers: AUTH, payload: { token: 'vwb_fixture' } }).then(r => r.statusCode);
  await until(() => t.lookup.mock.calls.length === 2);
  await t.app.inject({ method: 'DELETE', url, headers: AUTH });
  release();
  expect(await pending).toBe(409);
  expect(t.store.getKv('workspace_bot')).toBeNull();
  expect(t.store.db.prepare('SELECT reply_at FROM workspace_jobs').get()?.reply_at).toBeNull();
});

it.each(['start', 'reply'] as const)('invalidates a pending %s lookup when the same bot token is removed and saved again', async phase => {
  const t = await botFixture();
  const url = '/api/settings/valid-workspace/bot';
  if (phase === 'reply') expect(await t.run()).toHaveProperty('job_id');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.readThread.mockImplementationOnce(async () => {
    await gate;
    return { structuredContent: { root: t.rootMessage, replies: { items: [] } } };
  });
  const pending = phase === 'start' ? t.run() : undefined;
  const index = phase === 'start' ? 0 : 1;
  await until(() => t.readThread.mock.calls.length > index);
  const lookup = t.clientSpy.mock.results[index]!.value;
  try {
    expect((await t.app.inject({ method: 'DELETE', url, headers: AUTH })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PUT', url, headers: AUTH, payload: { token: 'vwb_fixture' } })).statusCode).toBe(200);
  } finally { release(); }
  if (pending) expect(await pending).toEqual({ error: true });
  await expect(lookup).rejects.toThrow('Access revoked');
  expect(t.store.listConversations(t.project.id)).toHaveLength(index);
  expect(t.calls).toEqual([]);
  expect(t.store.db.prepare('SELECT id FROM workspace_jobs WHERE reply_at IS NOT NULL').all()).toEqual([]);
});

it('scopes automation rules to the caller, verified personal identity and linked projects', async () => {
  const t = await boot();
  await t.connect();
  const url = settings + '/rules';
  const data = { project: t.project.id, stream: target.stream_id, revision: t.store.workspaceGrant(t.user.id)!.revision };
  const add = (payload = data) => t.app.inject({ method: 'POST', url, headers: t.headers, payload });
  expect((await add()).statusCode).toBe(400);
  t.store.setKv('valid_workspace', JSON.stringify({ clients: {}, send: false, users: {
    [t.user.id]: { session: 'personal', write: false, clientId: 'client',
      grant: { access: 'personal', refresh: '', expires: Date.now() + 3600000 } },
  } }));
  let kind = 'bot', denied = true;
  vi.spyOn(workspaceClient, 'withWorkspaceClient').mockImplementation(async (token, active, run) => {
    expect(token).toBe('personal');
    expect(active()).toBe(true);
    return run({ callTool: async ({ name }: { name: string }) => name === 'whoami'
      ? { structuredContent: { kind, principal_id: missing } } : { isError: denied } } as unknown as Client);
  });
  expect((await add({ ...data, ...{ user: 'owner' } })).statusCode).toBe(400);
  expect((await add({ ...data, project: missing })).statusCode).toBe(404);
  expect((await add({ ...data, revision: 'old' })).statusCode).toBe(409);
  expect((await add()).statusCode).toBe(400);
  const all = { ...data, project: '*', stream: '*' };
  expect((await add(all)).statusCode).toBe(400);
  kind = 'oauth';
  expect((await add()).statusCode).toBe(400);
  const broad = await add(all);
  expect(broad.statusCode).toBe(201);
  expect(broad.json()[0]).toMatchObject({ project: '*', stream: '*', author: missing, share_queries: 0 });
  expect((await add(all)).statusCode).toBe(409);
  await t.app.inject({ method: 'DELETE', url: url + '/' + broad.json()[0].id, headers: t.headers });
  denied = false;
  expect((await add()).statusCode).toBe(201);
  expect((await add()).statusCode).toBe(409);
  const [rule] = (await t.get(url)).json();
  expect(rule).toMatchObject({ project: data.project, stream: data.stream, author: missing });
  await t.app.inject({ method: 'POST', url: settings, headers: AUTH, payload: { project_id: data.project } });
  expect((await t.get(url, AUTH)).json()).toEqual([]);
  const remove = (headers = t.headers) => t.app.inject({ method: 'DELETE', url: url + '/' + rule.id, headers });
  expect((await remove(AUTH)).statusCode).toBe(404);
  expect((await remove()).statusCode).toBe(204);
  expect((await add()).statusCode).toBe(201);
  await t.issue();
  expect((await t.get(url)).json()).toEqual([]);
  data.revision = t.store.workspaceGrant(t.user.id)!.revision;
  expect((await add()).statusCode).toBe(201);
  await t.app.inject({ method: 'DELETE', url: '/api/settings/valid-workspace', headers: t.headers });
  expect((await t.get(url)).json()).toEqual([]);
});

it('invalidates a lookup when a rule is removed and recreated', async () => {
  const t = await botFixture();
  const initial = t.store.workspaceBotRules(t.store.workspaceGrant(t.user.id)!.hash)[0]!;
  t.lookup.mockImplementationOnce(async () => {
    t.disable();
    t.enable();
    return { structuredContent: t.identity };
  });
  expect(await t.run()).toEqual({ error: true });
  expect(t.store.workspaceBotRules(t.store.workspaceGrant(t.user.id)!.hash)[0]!.id).not.toBe(initial.id);
  expect(t.store.listConversations(t.project.id)).toEqual([]);
});

it('does not deliver a pending answer under a recreated rule', async () => {
  const t = await botFixture();
  expect(await t.run()).toHaveProperty('job_id');
  t.disable();
  t.enable();
  await until(() => !t.store.db.prepare('SELECT id FROM workspace_jobs WHERE reply_at IS NOT NULL').get());
  expect(t.lookup).toHaveBeenCalledTimes(1);
  expect(t.calls).toEqual([]);
});

it('records a verified thread query once and replies after the isolated worker finishes', async () => {
  const t = await botFixture();
  await t.share(true);
  const tool = (await t.client.listTools()).tools.find(item => item.name === 'query')!;
  expect(tool.annotations?.readOnlyHint).toBe(false);
  let finish!: (value: string) => void;
  const ask = vi.spyOn(t.dispatcher, 'ask').mockImplementation(() => new Promise<string>(resolve => { finish = resolve; }));
  const args = { question: 'hello', ...target, source_message_id: target.thread_root_id };
  const pending = await t.call('query', args);
  expect(pending).toMatchObject({ status: 'pending', progress: 'bot_reply_pending' });
  await until(() => ask.mock.calls.length === 1);
  expect(ask.mock.calls[0]![2].isolated).toBe(true);
  expect(await t.call('query', args)).toEqual(pending);
  const chats = t.store.listConversations(t.project.id);
  expect(chats).toHaveLength(1);
  expect(t.calls).toEqual([]);
  finish('42');
  await until(() => t.calls.length === 1);
  expect(t.calls[0]).toMatchObject({ name: 'reply_in_thread', arguments: { message_id: target.thread_root_id, body_md: '42', idempotency_key: pending.job_id } });
  expect(t.store.priorTurns(chats[0]!.id, 1e9)).toMatchObject([{ prompt: 'hello', answer: '42' }]);
  expect(await t.call('get_job', { job_id: pending.job_id })).toMatchObject({ status: 'done', result: '42' });
  expect(ask).toHaveBeenCalledTimes(1);
});

it('rejects forged query sources and leaves unconfigured streams on ordinary reads', async () => {
  const t = await botFixture();
  await t.share(true);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('ordinary');
  const args = { question: 'different', ...target, source_message_id: target.thread_root_id };
  expect(await t.call('query', args)).toEqual({ error: true });
  expect(ask).not.toHaveBeenCalled();
  expect(await t.call('query', { ...args, stream_id: missing })).toMatchObject({ status: 'done', result: 'ordinary' });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
  expect(t.calls).toEqual([]);
});

it('blocks query delivery if SQL read consent changes during thread verification', async () => {
  const t = await botFixture();
  await t.share(true);
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  t.store.updateWorkspaceProjects(hash, [t.project.id], true);
  t.store.setKv('db_connections', JSON.stringify([{ id: 'staging', driver: 'sqlite', file: 'unused', access: 'all', agent: 'read-only' }]));
  vi.spyOn(t.dispatcher, 'ask').mockImplementation(async (_, __, { queryMcp }) => {
    const client = new Client({ name: 'fixture', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(queryMcp!.url), { requestInit: { headers: bearer(queryMcp!.token) } }));
      await client.callTool({ name: 'db_list_connections', arguments: {} });
      return 'Found staging';
    } finally { await client.close(); }
  });
  const job = await t.call('query', { ...target, question: 'hello', source_message_id: target.thread_root_id });
  t.readThread.mockImplementationOnce(async () => {
    t.store.updateWorkspaceProjects(hash, [t.project.id], false);
    return { structuredContent: { root: t.rootMessage, replies: { items: [] } } };
  });
  await until(() => t.readThread.mock.calls.length === 2);
  expect(await t.call('get_job', { job_id: job.job_id })).toEqual({ error: true });
  expect(t.calls).toEqual([]);
});

const threadQuestion = { question: 'hello', ...target, source_message_id: target.thread_root_id };

it('keeps task-only rules private until the caller explicitly enables query sharing', async () => {
  const t = await botFixture();
  const readOnly = async () => (await t.client.listTools()).tools.find(tool => tool.name === 'query')!.annotations?.readOnlyHint;
  expect(await readOnly()).toBe(true);
  vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('private answer');
  expect(await t.call('query', threadQuestion)).toMatchObject({ status: 'done' });
  expect(t.store.listConversations(t.project.id)).toEqual([]);
  expect(t.lookup).not.toHaveBeenCalled();
  expect((await t.share(true, AUTH)).statusCode).toBe(404);
  expect((await t.share(true)).statusCode).toBe(200);
  expect(await readOnly()).toBe(false);
  expect((await t.share(false)).statusCode).toBe(200);
  expect(await readOnly()).toBe(true);
});

it('recovers an unscoped query across linked projects after removing its rule', async () => {
  const t = await botFixture();
  const other = t.store.createProject('Other', t.root, 'read-only');
  t.store.updateWorkspaceProjects(t.store.workspaceGrant(t.user.id)!.hash, [other.id, t.project.id]);
  await t.share(true);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('42');
  const job = await t.call('query', threadQuestion);
  await until(() => t.calls.length === 1);
  t.disable();
  expect(await t.call('query', threadQuestion)).toMatchObject({ job_id: job.job_id, result: '42' });
  expect(ask).toHaveBeenCalledTimes(1);
});

it.each(['replace', 'remove', 'withdraw sharing'])('handles %s during an automated read', async action => {
  const t = await botFixture();
  await t.share(true);
  let finish!: (s: string) => void;
  vi.spyOn(t.dispatcher, 'ask').mockImplementation(() => new Promise<string>(resolve => { finish = resolve; }));
  await t.call('query', threadQuestion);
  await until(() => !!finish);
  if (action === 'withdraw sharing') {
    await t.share(false);
    await t.share(true);
  } else {
    if (action === 'remove') t.store.setWorkspaceBotToken(null);
    t.store.setWorkspaceBotToken('vwb_replacement');
  }
  finish('42');
  await until(() => !t.dispatcher.isRunning(t.store.listConversations(t.project.id)[0]!.id));
  if (action === 'replace') {
    await until(() => t.calls.length === 1);
    expect(t.clientSpy.mock.calls.at(-1)![0]).toBe('vwb_replacement');
  } else {
    expect(t.store.dueWorkspaceReplies()).toEqual([]);
    expect(t.calls).toEqual([]);
  }
});

it('applies one wildcard rule to linked projects and verifies the actual author, stream and thread', async () => {
  const t = await botFixture();
  t.disable();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  expect(t.store.addWorkspaceBotRule(hash, '*', '*', missing)).toBe(true);
  const other = t.store.createProject('Other', t.root, 'read-only');
  const stream = crypto.randomUUID();
  const run = (project?: string) => t.call('start_job', { ...target, stream_id: stream,
    prompt: 'hello', project, source_message_id: target.thread_root_id });
  expect(await run(other.id)).toEqual({ error: true });
  t.store.updateWorkspaceProjects(hash, [t.project.id, other.id]);
  expect(await run()).toEqual({ error: true });
  expect(await run(other.id)).toEqual({ error: true });
  t.rootMessage.stream_id = stream;
  t.rootMessage.author.id = crypto.randomUUID();
  expect(await run(other.id)).toEqual({ error: true });
  t.rootMessage.author.id = missing;
  const job = await run(other.id);
  expect(job).toHaveProperty('job_id');
  expect(await run(other.id)).toEqual(expect.objectContaining({ job_id: job.job_id }));
  await until(() => t.calls.length === 1);
  expect(t.calls[0]).toMatchObject({ arguments: { message_id: target.thread_root_id } });
  expect(t.store.listConversations(other.id)).toHaveLength(1);
  expect(t.store.listConversations(t.project.id)).toHaveLength(0);
  t.store.updateWorkspaceProjects(hash, [t.project.id]);
  expect(t.store.workspaceBotRule(hash, other.id, stream)).toBeNull();
  expect(t.store.workspaceBotRules(hash)).toHaveLength(1);
  t.store.revokeWorkspaceGrant(t.user.id);
  expect(t.store.workspaceBotRules(hash)).toEqual([]);
});

it('prefers a specific stream and project over broader query sharing permissions', async () => {
  const t = await botFixture();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  const id = t.project.id;
  const stream = target.stream_id;
  t.store.addWorkspaceBotRule(hash, '*', '*', missing);
  t.store.addWorkspaceBotRule(hash, id, '*', missing);
  t.store.addWorkspaceBotRule(hash, '*', stream, missing);
  const [exact, all, byProject, byStream] = t.store.workspaceBotRules(hash);
  t.store.setWorkspaceQuerySharing(hash, all!.id, true);
  expect(t.store.workspaceBotRule(hash, id, stream)?.id).toBe(exact!.id);
  expect(t.store.workspaceBotRule(hash, id, stream)?.query_consent).toBeNull();
  t.store.removeWorkspaceBotRule(hash, exact!.id);
  expect(t.store.workspaceBotRule(hash, id, stream)?.id).toBe(byStream!.id);
  expect(t.store.workspaceBotRule(hash, id, missing)?.id).toBe(byProject!.id);
  t.store.removeWorkspaceBotRule(hash, byStream!.id);
  t.store.removeWorkspaceBotRule(hash, byProject!.id);
  vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('42');
  expect(await t.call('query', threadQuestion)).toMatchObject({ progress: 'bot_reply_pending' });
  await until(() => t.calls.length === 1);
  expect(t.calls[0]).toMatchObject({ arguments: { body_md: '42' } });
});

it('upgrades existing scoped rules without widening their access or granting query consent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalang-scoped-rules-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.db');
  const old = new Store(file);
  const project = old.createProject('Shared', dir);
  old.setWorkspaceGrant('owner', 'hash', [project.id]);
  old.db.exec(`DROP TABLE workspace_bot_rules;
    CREATE TABLE workspace_bot_rules (
      id TEXT PRIMARY KEY, grant_hash TEXT NOT NULL, project TEXT NOT NULL, stream TEXT NOT NULL, author TEXT NOT NULL,
      UNIQUE(grant_hash,project,stream),
      FOREIGN KEY(grant_hash,project) REFERENCES workspace_projects(grant_hash,project) ON DELETE CASCADE);`);
  old.db.prepare('INSERT INTO workspace_bot_rules VALUES (?,?,?,?,?)').run('existing', 'hash', project.id, target.stream_id, missing);
  old.db.close();
  const migrated = new Store(file);
  cleanup.push(async () => migrated.db.close());
  expect(migrated.workspaceBotRule('hash', project.id, target.stream_id)).toEqual({ id: 'existing', author: missing, query_consent: null });
  expect(migrated.workspaceBotRule('hash', project.id, missing)).toBeNull();
  expect(migrated.addWorkspaceBotRule('hash', '*', '*', missing)).toBe(true);
  const other = migrated.createProject('Other', dir);
  migrated.updateWorkspaceProjects('hash', [other.id]);
  expect(migrated.workspaceBotRules('hash')).toMatchObject([{ project: '*', stream: '*' }]);
});

it('keeps unscoped questions on ordinary reads after removing the bot with several matching projects', async () => {
  const t = await botFixture();
  t.disable();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  const other = t.store.createProject('Other', t.root, 'read-only');
  t.store.updateWorkspaceProjects(hash, [t.project.id, other.id]);
  t.store.addWorkspaceBotRule(hash, '*', '*', missing);
  await t.share(true);
  const ask = vi.spyOn(t.dispatcher, 'ask').mockResolvedValue('ordinary');
  expect(await t.call('query', threadQuestion)).toEqual({ error: true });
  expect(ask).not.toHaveBeenCalled();
  t.store.setWorkspaceBotToken(null);
  expect((await t.client.listTools()).tools.find(tool => tool.name === 'query')!.annotations?.readOnlyHint).toBe(true);
  expect(await t.call('query', threadQuestion)).toMatchObject({ status: 'done', result: 'ordinary' });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(t.lookup).not.toHaveBeenCalled();
  expect(t.store.listConversations(t.project.id)).toEqual([]);
  expect(t.store.listConversations(other.id)).toEqual([]);
});

it('requires current confirmation before deleting a rule that prevents wider query sharing', async () => {
  const t = await botFixture();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  t.store.addWorkspaceBotRule(hash, t.project.id, '*', missing);
  const [specific, broader] = t.store.workspaceBotRules(hash);
  t.store.setWorkspaceQuerySharing(hash, broader!.id, true);
  const remove = (confirmation?: string) => t.app.inject({ method: 'DELETE', headers: t.headers,
    url: settings + '/rules/' + specific!.id, ...(confirmation && { payload: { confirmation } }) });
  const first = await remove();
  expect(first.statusCode).toBe(409);
  expect(first.json().confirmation).toEqual(expect.any(String));
  expect(t.store.workspaceBotRule(hash, t.project.id, target.stream_id)?.query_consent).toBeNull();
  t.store.addWorkspaceBotRule(hash, '*', target.stream_id, missing);
  const next = t.store.workspaceBotRules(hash).at(-1)!;
  t.store.setWorkspaceQuerySharing(hash, next.id, true);
  const stale = await remove(first.json().confirmation);
  expect(stale.statusCode).toBe(409);
  expect((await remove(stale.json().confirmation)).statusCode).toBe(204);
  expect(t.store.workspaceBotRule(hash, t.project.id, target.stream_id)?.id).toBe(next.id);
});

it('checks actual fallback precedence for stream-wide exclusions', async () => {
  const t = await botFixture();
  const hash = t.store.workspaceGrant(t.user.id)!.hash;
  t.store.addWorkspaceBotRule(hash, t.project.id, '*', missing);
  t.store.addWorkspaceBotRule(hash, '*', target.stream_id, missing);
  const [exact, project, stream] = t.store.workspaceBotRules(hash);
  t.store.setWorkspaceQuerySharing(hash, project!.id, true);
  const remove = (id: string) => t.app.inject({ method: 'DELETE', headers: t.headers, url: settings + '/rules/' + id });
  expect((await remove(exact!.id)).statusCode).toBe(204);
  expect((await remove(stream!.id)).statusCode).toBe(409);
});
