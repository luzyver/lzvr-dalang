import { Worker } from 'node:worker_threads';
import type { SqliteOperation } from './sqlite-operations.js';
import type { Column, QueryResult, SchemaInfo } from './databases.js';

export type SqliteQuery = { file: string; timeoutMs: number; maxCell: number } & (
  | { mode: 'script'; readOnly: boolean; statements: string[]; limit: number }
  | { mode: 'stream'; sql: string; batchSize: number }
);
export type SqliteJob = SqliteQuery | SqliteOperation;
export type SqliteValue = number | string | SchemaInfo;
export type SqliteData =
  | { kind: 'result'; result: QueryResult }
  | { kind: 'batch'; columns?: Column[]; rows: unknown[][] };
export type Done = { kind: 'done'; last?: SqliteData; value?: SqliteValue };
export type SqliteReply = SqliteData | Done | { kind: 'error'; message: string; errcode?: number; errstr?: string; code?: string };

// The IPC event loop must stay responsive even while SQLite is blocked in native code.
if (!process.connected) process.exit(0);
const source = import.meta.url.endsWith('.ts');
const executor = new Worker(new URL(source ? './sqlite-executor.ts' : './sqlite-executor.js', import.meta.url), {
  execArgv: source ? ['--experimental-strip-types'] : [],
});
let finished = false;
const killJob = () => process.kill(process.pid, 'SIGKILL');
process.once('disconnect', () => {
  // A blocked native thread can delay process.exit() and worker.terminate().
  if (!finished) killJob();
});
process.on('message', (request: SqliteJob | 'next' | 'stop') => executor.postMessage(request));

executor.on('message', (reply: SqliteReply) => {
  finished = reply.kind === 'done' || reply.kind === 'error';
  if (process.connected) process.send!(reply, (error: Error | null) => { if (error) killJob(); });
});
executor.on('messageerror', killJob);
executor.on('error', () => process.exit(1));
executor.on('exit', (code) => {
  // After the terminal reply the gateway may still be awaiting a sink. Let it close IPC.
  if (code !== 0 || !finished) process.exit(1);
});
