import { fork } from 'node:child_process';
import type { SqliteData, SqliteJob, SqliteQuery, SqliteReply, SqliteValue } from './sqlite-worker.js';
import type { SchemaInfo } from './databases.js';

// Shared across all external SQLite connections in this gateway.
const maxWorkers = 4;
const maxWaiting = 16;
let workers = 0;
const waiting = new Set<() => void>();
const cancelled = () => new Error('cancelled');
const timedOut = () => new Error('SQLite query timed out');

function reserve(deadline: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(cancelled());
  if (workers < maxWorkers) {
    workers++;
    return Promise.resolve();
  }
  if (waiting.size >= maxWaiting) return Promise.reject(new Error('SQLite query queue is full. Try again later.'));
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      waiting.delete(grant);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const grant = () => { cleanup(); resolve(); };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const abort = () => fail(cancelled());
    const timer = setTimeout(() => fail(timedOut()), deadline - performance.now());
    signal?.addEventListener('abort', abort, { once: true });
    waiting.add(grant);
  });
}

function release(): void {
  const next = waiting.values().next().value;
  if (next) next(); // Hand the existing slot to the oldest waiter.
  else workers--;
}

export class SqliteWriteUnconfirmed extends Error {}

type Accept = (data: SqliteData, active: () => boolean) => boolean | Promise<boolean>;
export function runSqlite(job: Extract<SqliteJob, { mode: 'schema' }>, signal?: AbortSignal): Promise<SchemaInfo>;
export function runSqlite(job: Extract<SqliteJob, { mode: 'ddl' }>): Promise<string>;
export function runSqlite(job: Extract<SqliteJob, { mode: 'edit' }>): Promise<number>;
export function runSqlite(job: SqliteQuery, signal: AbortSignal | undefined, accept: Accept): Promise<void>;
export async function runSqlite(job: SqliteJob, signal?: AbortSignal, accept?: Accept): Promise<SqliteValue | void> {
  let deadline = performance.now() + job.timeoutMs;
  await reserve(deadline, signal);
  let child: ReturnType<typeof fork>;
  try {
    if (signal?.aborted) throw cancelled();
    if (performance.now() >= deadline) throw timedOut();
    const source = import.meta.url.endsWith('.ts');
    child = fork(new URL(source ? './sqlite-worker.ts' : './sqlite-worker.js', import.meta.url), [], {
      execArgv: source ? ['--import', import.meta.resolve('tsx')] : [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced', // Preserve Infinity (uncapped exports and backups) and numeric cells.
    });
  } catch (e) { release(); throw e; }

  return new Promise((resolve, reject) => {
    let dispatched = false;
    const writable = job.mode === 'edit' || (job.mode === 'script' && !job.readOnly);
    const transportFailure = (e: Error) => dispatched && writable ? new SqliteWriteUnconfirmed(e.message, { cause: e }) : e;
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    let failure: { error: unknown } | undefined;
    const fail = (error: unknown) => {
      if (stopped) return;
      stop();
      failure = { error };
      child.kill('SIGKILL');
    };
    const abort = () => fail(transportFailure(cancelled()));
    const timeout = () => fail(transportFailure(timedOut()));
    let timer = setTimeout(timeout, deadline - performance.now());
    const active = () => {
      if (!stopped && performance.now() >= deadline) timeout();
      return !stopped;
    };
    signal?.addEventListener('abort', abort, { once: true });

    const send = (message: SqliteJob | 'next' | 'stop') => {
      try { child.send(message, (error) => { if (error) fail(transportFailure(error)); }); }
      catch (e) { fail(transportFailure(e as Error)); }
    };
    child.on('error', e => fail(transportFailure(e)));
    child.once('disconnect', () => fail(transportFailure(new Error('SQLite query process disconnected'))));
    let released = false;
    const terminated = (code: number | null, sig: NodeJS.Signals | null) => {
      if (released) return;
      released = true;
      release();
      if (failure) return reject(failure.error);
      if (stopped) return;
      stop();
      reject(transportFailure(new Error(`SQLite query process exited unexpectedly (${sig ?? code})`)));
    };
    child.once('exit', terminated);
    child.once('close', terminated); // Spawn failures may emit close without exit.
    child.on('message', async (event: SqliteReply) => {
      if (stopped) return;
      try {
        if (event.kind === 'error') return fail(Object.assign(new Error(event.message), { code: event.code, errcode: event.errcode, errstr: event.errstr }));
        if (event.kind === 'done') {
          // A terminal worker receipt confirms the SQL outcome. Exports also need to finish the sink in time.
          if (job.mode === 'stream') {
            if (!active()) return;
            if (event.last) await accept!(event.last, active);
            if (!active()) return;
          }
          stop();
          resolve(event.value);
          if (child.connected) child.disconnect();
          return;
        }
        if (!active()) return;
        const more = await accept!(event, active);
        if (!active()) return;
        // The child waits for this acknowledgement before it starts the next statement.
        if (job.mode === 'script' && event.kind === 'result') {
          clearTimeout(timer);
          deadline = performance.now() + job.timeoutMs;
          timer = setTimeout(timeout, job.timeoutMs);
        }
        send(more ? 'next' : 'stop');
      } catch (e) { fail(e); }
    });
    send(job);
    dispatched = Boolean(child.pid);
  });
}
