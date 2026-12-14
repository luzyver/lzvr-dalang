import { parentPort } from 'node:worker_threads';
import type { Done, SqliteData, SqliteJob, SqliteReply } from './sqlite-worker.js';

// With native type stripping, Node resolves source modules by their .ts extension.
// The compiled worker loads the .js siblings emitted by tsc.
const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
const { cells }: typeof import('./database-cells.js') = await import(`./database-cells.${ext}`);
const { sqliteOpen }: typeof import('./sqlite-open.js') = await import(`./sqlite-open.${ext}`);
const { executeOperation }: typeof import('./sqlite-operations.js') = await import(`./sqlite-operations.${ext}`);

const port = parentPort;
if (!port) throw new Error('SQLite execution requires a worker thread');

function* execute(job: SqliteJob): Generator<SqliteData, Done> {
  const db = sqliteOpen(job.file, job.mode === 'script' ? job.readOnly : job.mode !== 'edit', job.timeoutMs);
  try {
    if (job.mode !== 'script' && job.mode !== 'stream') return { kind: 'done', value: executeOperation(db, job) };
    for (const sql of job.mode === 'script' ? job.statements : [job.sql]) {
      const start = Date.now();
      const stmt = db.prepare(sql);
      const columns = stmt.columns().map((c) => ({ name: c.name, type: c.type ?? '' }));
      if (!columns.length) {
        if (job.mode === 'stream') throw new Error('this statement returns no rows to download');
        const affected = Number(stmt.run().changes);
        yield { kind: 'result', result: { sql, columns, rows: [], affected, truncated: false, ms: Date.now() - start } };
        continue;
      }
      stmt.setReturnArrays?.(true);
      let rows: unknown[][] = [];
      let truncated = false;
      let first = true;
      for (const row of stmt.iterate()) {
        if (job.mode === 'script' && rows.length >= job.limit) { truncated = true; break; }
        rows.push(cells(Array.isArray(row) ? row : Object.values(row), job.maxCell));
        if (job.mode === 'stream' && rows.length === job.batchSize) {
          yield { kind: 'batch', columns: first ? columns : undefined, rows };
          first = false;
          rows = [];
        }
      }
      if (job.mode === 'script') {
        yield { kind: 'result', result: { sql, columns, rows, affected: null, truncated, ms: Date.now() - start } };
      } else if (first || rows.length) {
        return { kind: 'done', last: { kind: 'batch', columns: first ? columns : undefined, rows } };
      }
    }
    return { kind: 'done' };
  } finally { db.close(); }
}

// Advance only when the gateway has accepted the previous statement result or export batch.
let iterator: ReturnType<typeof execute>;
port.on('message', (request: SqliteJob | 'next' | 'stop') => {
  let reply: SqliteReply;
  try {
    if (typeof request !== 'string') iterator = execute(request);
    const step = request === 'stop' ? iterator.return({ kind: 'done' }) : iterator.next();
    reply = step.value;
  } catch (e) {
    const err = e as Error & { code?: string; errcode?: number; errstr?: string };
    reply = { kind: 'error', message: err.message, code: err.code, errcode: err.errcode, errstr: err.errstr };
  }
  port.postMessage(reply);
  if (reply.kind === 'done' || reply.kind === 'error') port.close();
});
