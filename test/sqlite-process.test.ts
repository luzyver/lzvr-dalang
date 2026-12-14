import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { runScript, type DbConnection } from '../src/databases.js';
import type { SqliteReply } from '../src/sqlite-worker.js';
import { runSqlite } from '../src/sqlite-process.js';

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), fork }));

class Child extends EventEmitter {
  pid = 1;
  send = vi.fn();
  disconnect = vi.fn();
  kill = vi.fn(() => { queueMicrotask(() => this.exit()); return true; });
  exit() { this.emit('exit', 0, null); this.emit('close', 0, null); }
}
const conn = { driver: 'sqlite', file: 'fixture.db' } as DbConnection;
const opts = { readOnly: false, limit: 10, timeoutMs: 1000 };
afterEach(() => { fork.mockReset(); vi.useRealTimers(); });

it('marks an interrupted dispatched write unknown while preserving confirmed SQLite errors', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const child = new Child();
  fork.mockReturnValueOnce(child);
  const write = runScript(conn, 'COMMIT', opts);
  await Promise.resolve();
  expect(child.send).toHaveBeenCalled();
  // The worker may have committed before its result crossed IPC.
  vi.advanceTimersByTime(1001);
  child.emit('message', { kind: 'result', result: { sql: 'COMMIT' } });
  await expect(write).rejects.toMatchObject({ outcomeUnknown: true });

  const second = new Child();
  fork.mockReturnValueOnce(second);
  const refused = runScript(conn, 'COMMIT', opts);
  await Promise.resolve();
  second.emit('message', { kind: 'error', message: 'cannot commit - no transaction is active' });
  await expect(refused).rejects.toMatchObject({ outcomeUnknown: false, message: 'cannot commit - no transaction is active' });
});

it('bounds workers and the FIFO queue, and reuses a slot only after the child exits', async () => {
  const children: Child[] = [];
  fork.mockImplementation(() => { const child = new Child(); children.push(child); return child; });
  const calls = Array.from({ length: 21 }, (_, i) =>
    runSqlite({ mode: 'ddl', file: 'fixture.db', timeoutMs: 30000, name: String(i) })
      .catch((e: Error) => e.message));
  await Promise.resolve();
  const count = children.length;
  // A successful reply can arrive before the OS process has exited.
  children[0]!.emit('message', { kind: 'done', value: 'ok' });
  await Promise.resolve();
  const beforeExit = children.length;
  for (let i = 0; i < children.length; i++) {
    if (i) children[i]!.emit('message', { kind: 'done', value: 'ok' });
    children[i]!.exit();
    await Promise.resolve();
  }
  const results = await Promise.all(calls);
  expect(count).toBe(4);
  expect(beforeExit).toBe(4);
  expect(results.slice(0, 20)).toEqual(Array(20).fill('ok'));
  expect(results[20]).toMatch(/queue.*full/i);
  expect(children.map(c => c.send.mock.calls[0]?.[0].name)).toEqual(Array.from({ length: 20 }, (_, i) => String(i)));
});

it('keeps a real commit uncertain when the gateway deadline fires before it receives the receipt', async () => {
  const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'dalang-late-commit-'));
  const file = join(dir, 'test.db');
  const db = new DatabaseSync(file);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    db.exec('CREATE TABLE changes (n INTEGER)');
    fork.mockImplementationOnce((...args: Parameters<typeof native.fork>) => {
      const child = native.fork(...args);
      child.on('message', (event: SqliteReply) => {
        if (event.kind === 'result' && event.result.sql === 'COMMIT') vi.advanceTimersByTime(opts.timeoutMs);
      });
      return child;
    });
    const write = runScript({ ...conn, file }, 'BEGIN; INSERT INTO changes VALUES(1); COMMIT', opts);
    await expect(write).rejects.toMatchObject({ outcomeUnknown: true, results: [{ sql: 'BEGIN' }, { affected: 1 }] });
    expect(db.prepare('SELECT n FROM changes').all()).toEqual([{ n: 1 }]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('drops cancelled and expired waiters before dispatch and frees slots after interrupted workers exit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const children: Child[] = [];
  fork.mockImplementation(() => { const child = new Child(); children.push(child); return child; });
  const controller = new AbortController();
  const run = (signal?: AbortSignal, timeoutMs = 10000) =>
    runScript(conn, 'COMMIT', { ...opts, signal, timeoutMs }).catch(e => e);
  const active = [run(controller.signal), run(undefined, 300), run(), run()];
  const queued = new AbortController();
  const cancelled = run(queued.signal);
  const expired = run(undefined, 100);
  await Promise.resolve();
  queued.abort();
  vi.advanceTimersByTime(100);
  expect(await cancelled).toMatchObject({ message: 'cancelled', outcomeUnknown: false });
  expect(await expired).toMatchObject({ message: expect.stringMatching(/timed out/), outcomeUnknown: false });
  expect(children).toHaveLength(4);
  controller.abort();
  vi.advanceTimersByTime(200);
  children[2]!.emit('disconnect');
  children[3]!.emit('message', { kind: 'error', message: 'SQL failed' });
  const failures = await Promise.all(active);
  expect(failures.map(e => e.outcomeUnknown)).toEqual([true, true, true, false]);
  const next = [run(), run(), run(), run()];
  await Promise.resolve();
  expect(children).toHaveLength(8);
  for (const child of children.slice(4)) child.emit('message', { kind: 'error', message: 'SQL failed' });
  await Promise.all(next);
});
