import { fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';

it.each(['kill', 'shutdown'] as const)('releases a blocked SQLite writer on gateway %s', async (action) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-orphan-'));
  const file = join(dir, 'test.db');
  const reader = new DatabaseSync(file);
  const probe = new DatabaseSync(file);
  // The writer can acquire a reservation, but cannot commit while this reader holds its transaction.
  reader.exec('CREATE TABLE entries (n INTEGER); BEGIN; SELECT * FROM entries');
  const gateway = fork(new URL('./fixtures/sqlite-gateway.mjs', import.meta.url), [file], {
    execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(gateway, 'exit');
  const tryWrite = () => probe.exec('BEGIN IMMEDIATE; ROLLBACK');
  try {
    await vi.waitFor(() => expect(tryWrite).toThrow(/locked/), { timeout: 10000, interval: 25 });
    if (action === 'kill') expect(gateway.kill('SIGKILL')).toBe(true);
    else gateway.send('shutdown');
    expect(await exited).toEqual(action === 'kill' ? [null, 'SIGKILL'] : [0, null]);
    await vi.waitFor(tryWrite, { timeout: 1500, interval: 25 });
    reader.exec('ROLLBACK');
    expect(probe.prepare('SELECT n FROM entries').all()).toEqual([]);
  } finally {
    if (gateway.exitCode === null && gateway.signalCode === null) gateway.kill('SIGKILL');
    await exited;
    reader.close();
    probe.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it.each([
  ['uncaught exception', "throw new Error('fixture failure')"],
  ['exit before a terminal reply', 'process.exit(0)'],
] as const)('exits unsuccessfully on an executor %s', async (_label, source) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-thread-exit-'));
  // Use the real supervisor with a disposable thread entry that fails during startup.
  const entry = join(dir, 'sqlite-worker.ts');
  copyFileSync(new URL('../src/sqlite-worker.ts', import.meta.url), entry);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'sqlite-executor.ts'), source);
  const child = fork(entry, [], { execArgv: ['--experimental-strip-types'], timeout: 10000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    expect(await exited).toEqual([1, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps IPC open after the last reply and exits cleanly on gateway disconnect', async () => {
  const child = fork(new URL('../src/sqlite-worker.ts', import.meta.url), [], {
    execArgv: ['--import', import.meta.resolve('tsx')], timeout: 10000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const reply = once(child, 'message');
    child.send({ mode: 'edit', file: ':memory:', timeoutMs: 5000, statements: [] });
    const [result] = await Promise.race([reply, exited]);
    expect(result).toEqual({ kind: 'done', value: 0 });
    child.disconnect();
    expect(await exited).toEqual([0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});
