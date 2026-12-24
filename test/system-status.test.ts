import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Terminals } from '../src/terminals.js';
import { readBuild, readMachine } from '../src/system-status.js';
import { TOKEN } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const folder = (repository = 'git+https://github.com/o/r.git') => {
  const dir = mkdtempSync(join(tmpdir(), 'lzvr-build-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.2.3', repository: { url: repository } }));
  return dir;
};

describe('GET /health', () => {
  it('answers without a sign-in and says nothing else', async () => {
    const { app } = setupApp();
    const r = await app.inject({ url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: 'ok' });
  });

  it('fails when the database cannot be read', async () => {
    const { app, store } = setupApp();
    vi.spyOn(store, 'ping').mockImplementation(() => { throw new Error('disk I/O error at /secret'); });
    const r = await app.inject({ url: '/health' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: 'error' });
  });
});

describe('GET /api/system', () => {
  it('needs a sign-in', async () => {
    const { app } = setupApp();
    expect((await app.inject({ url: '/api/system' })).statusCode).toBe(401);
  });

  it('reports the build, the machine and an idle dispatcher', async () => {
    const { app } = setupApp();
    const s = (await app.inject({ url: '/api/system', headers: bearer(TOKEN) })).json();
    expect(s.build.version).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
    expect(s.startedAt).toBeLessThanOrEqual(Date.now());
    expect(s.machine.cores).toBeGreaterThan(0);
    expect(s.machine.memory.total).toBeGreaterThan(s.machine.memory.free);
    expect(s.machine.disks.flatMap((d: any) => d.holds).sort()).toEqual(['Dalang data', 'Projects']);
    expect(s.turns).toEqual({ running: 0, queued: 0, chats: [], stopping: false, drainMs: 0 });
    expect(s.terminals).toBe(0);
  });

  it('counts chats in projects the caller cannot open without naming them', async () => {
    const t = setupApp();
    const user = await mkUser(t, 'rani');
    const open = t.store.createProject('Open', join(t.root, 'proj'));
    mkdirSync(join(t.root, 'other'));
    const closed = t.store.createProject('Closed', join(t.root, 'other'));
    t.store.setProjectAccess(closed.id, 'owner', []);
    const chats = [open, closed].map((p) => t.store.createConversation(p.id).id);
    chats.forEach((id) => t.store.startTurn(id, `work in ${id}`));
    t.store.enqueue(chats[1]!, 'next', []);
    vi.spyOn(t.dispatcher, 'runningIds').mockReturnValue(chats);

    const get = async (token: string) => (await t.app.inject({ url: '/api/system', headers: bearer(token) })).json().turns;
    const mine = await get(user.token);
    expect(mine).toMatchObject({ running: 2, queued: 1 });
    expect(mine.chats).toEqual([{ id: chats[0], title: `work in ${chats[0]}`, project: 'Open', startedAt: expect.any(String) }]);
    expect(JSON.stringify(mine)).not.toContain(chats[1]);
    expect((await get(TOKEN)).chats.map((c: any) => c.id)).toEqual(chats);
  });

  it('counts live terminals for everyone, without what they are, and not the ended ones', async () => {
    const exits: ((e: { exitCode: number }) => void)[] = [];
    const pty = { onData() {}, onExit: (f: any) => { exits.push(f); }, kill() {}, write() {}, resize() {}, pause() {}, resume() {} };
    const terminals = new Terminals({ load: async () => ({ spawn: () => pty }) as any });
    const t = setupApp({}, { terminals });
    const user = await mkUser(t, 'rani');
    const conv = t.store.createConversation(t.store.createProject('P', join(t.root, 'proj')).id).id;
    await terminals.create(conv, { cwd: t.root, env: {}, cols: 80, rows: 24, asServer: true });
    await terminals.create(conv, { cwd: t.root, env: {}, cols: 80, rows: 24, asServer: true });
    const count = async () => (await t.app.inject({ url: '/api/system', headers: bearer(user.token) })).json().terminals;
    expect(await count()).toBe(2);
    exits[0]!({ exitCode: 0 });
    expect(await count()).toBe(1);
  });

  it('says when a restart is under way', async () => {
    const { app, dispatcher } = setupApp();
    await dispatcher.shutdown();
    expect((await app.inject({ url: '/api/system', headers: bearer(TOKEN) })).json().turns.stopping).toBe(true);
  });
});

describe('readBuild', () => {
  it('takes the commit the image was built from', () => {
    const dir = folder();
    writeFileSync(join(dir, 'build-commit'), `${SHA}\n`);
    expect(readBuild(dir)).toEqual({ version: '1.2.3', commit: SHA, commitUrl: `https://github.com/o/r/commit/${SHA}` });
  });

  it('has no commit for an empty file or a folder that is no checkout, and no link without an https repository', () => {
    const dir = folder('git@github.com:o/r.git');
    expect(readBuild(dir).commit).toBeNull();
    writeFileSync(join(dir, 'build-commit'), '\n');
    expect(readBuild(dir)).toMatchObject({ commit: null, commitUrl: null });
    writeFileSync(join(dir, 'build-commit'), SHA);
    expect(readBuild(dir)).toMatchObject({ commit: SHA, commitUrl: null });
  });

  it('reads HEAD of a checkout, but not of a repository around the folder', () => {
    const dir = folder();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    expect(readBuild(dir).commit).toBe(git('rev-parse', 'HEAD').trim());
    const inner = join(dir, 'inner');
    mkdirSync(inner);
    writeFileSync(join(inner, 'package.json'), '{}');
    expect(readBuild(inner)).toEqual({ version: '', commit: null, commitUrl: null });
  });
});

it('leaves out a folder that is not there', async () => {
  const m = await readMachine({ a: tmpdir(), b: join(tmpdir(), 'lzvr-no-such-folder') }, 20);
  expect(m.disks).toHaveLength(1);
  expect(m.disks[0]!.holds).toEqual(['a']);
});

describe('the page', () => {
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
  vi.stubGlobal('location', { pathname: '/', search: '' });
  vi.stubGlobal('history', { replaceState() {} });
  // @ts-expect-error The panel modules are plain JavaScript.
  const load = () => import('../public/js/system-status.js');

  it('says what a restart would interrupt', async () => {
    const { restartAdvice } = await load();
    const at = { running: 0, queued: 0, stopping: false, drainMs: 300_000 };
    expect(restartAdvice(at, 0)).toMatchObject({ tone: 'ok', title: 'No chats or terminals are running' });
    const idle = restartAdvice(at, 1);
    expect(idle).toMatchObject({ tone: 'warn', title: '1 terminal open' });
    expect(idle.text).toContain('1 open terminal will be closed, and what runs there is not resumed.');
    expect(idle.text).not.toContain('interrupts nothing');
    expect(restartAdvice({ ...at, running: 1 }, 2).text).toContain('2 open terminals will be closed');
    expect(restartAdvice({ ...at, stopping: true }, 2).text).toContain('2 open terminals will be closed');
    expect(restartAdvice({ ...at, running: 2, queued: 1 })).toMatchObject({ tone: 'warn', title: '2 chats running',
      text: 'A restart or deploy gives running chats up to 5 minutes to finish, then resumes the rest afterwards. 1 prompt waiting in the queue.' });
    expect(restartAdvice({ ...at, running: 1, drainMs: 0 }).text).toContain('cuts running chats off');
    expect(restartAdvice({ ...at, running: 1, stopping: true }).title).toBe('Dalang is restarting');
  });

  it('caps the bars and leaves out what the machine does not report', async () => {
    const { machineRows } = await load();
    const rows = machineRows({ cores: 4, load: [30, 20, 10], cpuPercent: null, memory: { total: 100, free: 25 }, own: { cores: 1, memory: null }, disks: [] });
    expect(rows.map((r: any) => [r.label, r.percent])).toEqual([['CPU', null], ['Load', 750], ['Memory', 75], ['Dalang CPU', 25]]);
    expect(machineRows({ cores: 4, load: null, cpuPercent: 5, memory: { total: 1, free: 1 }, own: null, disks: [] })).toHaveLength(2);
  });
});
