import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { editRows, QueryError, readDdl, readSchema, runScript, streamStatement, type DbConnection } from '../src/databases.js';

const settings = { readOnly: true, limit: 10, timeoutMs: 5000 };
const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-isolation-'));
  dirs.push(dir);
  const file = join(dir, 'test.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE entries (n INTEGER)');
  db.close();
  return { driver: 'sqlite', file } as DbConnection;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const slow = 'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<80000000) SELECT sum(n) FROM seq';

it('interrupts a running script at its wall-clock deadline with completed results', async () => {
  const conn = fixture();
  const pulse = vi.fn();
  const timer = setInterval(pulse, 100);
  try {
    const run = runScript(conn, 'SELECT 42; BEGIN; INSERT INTO entries VALUES(1); ' + slow,
      { ...settings, readOnly: false, timeoutMs: 5000 });
    await expect(run).rejects.toMatchObject({
      message: expect.stringMatching(/timed out|timeout/i), index: 3, readOnlyRefusal: false,
      results: [{ rows: [[42]] }, { sql: 'BEGIN' }, { affected: 1 }],
    });
    expect(pulse).toHaveBeenCalled();
    const db = new DatabaseSync(conn.file);
    try {
      db.exec('INSERT INTO entries VALUES(2)');
      expect(db.prepare('SELECT n FROM entries').all()).toEqual([{ n: 2 }]);
    } finally { db.close(); }
  } finally { clearInterval(timer); }
});

it('cancels an export during SQLite execution before the first columns', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  const sink = { columns: vi.fn(), rows: vi.fn() };
  try {
    await expect(streamStatement(fixture(), slow, { ...settings, signal: controller.signal }, sink)).rejects.toThrow('cancelled');
    expect(sink.columns).not.toHaveBeenCalled();
  } finally { clearTimeout(timer); }
});

it.each(['columns', 'rows'] as const)('enforces the export deadline while %s is pending', async (stage) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stall = () => {
    queueMicrotask(() => vi.advanceTimersByTime(1800));
    return gate;
  };
  const sink = {
    columns: vi.fn(async () => { if (stage === 'columns') await stall(); }),
    rows: vi.fn(async () => { if (stage === 'rows') await stall(); return true; }),
  };
  try {
    await expect(streamStatement(fixture(), 'SELECT 1', { timeoutMs: 1800 }, sink)).rejects.toThrow(/timed out|timeout/i);
    expect(sink[stage]).toHaveBeenCalledOnce();
  } finally { release(); vi.useRealTimers(); }
  await new Promise((resolve) => setImmediate(resolve));
  expect(sink.rows).toHaveBeenCalledTimes(stage === 'columns' ? 0 : 1);
});

it('preserves read-only refusal and distinguishes ordinary SQL failures', async () => {
  const conn = fixture();
  for (const [sql, refusal] of [['INSERT INTO entries VALUES(1)', true], ['SELECT missing', false]] as const) {
    const run = runScript(conn, 'SELECT 1; ' + sql, settings);
    await expect(run).rejects.toBeInstanceOf(QueryError);
    await expect(run).rejects.toMatchObject({ results: [{ rows: [[1]] }], index: 1, readOnlyRefusal: refusal });
  }
});

it('cancels while the sink is waiting and ignores its eventual rejection', async () => {
  const controller = new AbortController();
  let release!: (e: Error) => void;
  const gate = new Promise<void>((_, reject) => { release = reject; });
  const sink = { columns: async () => { controller.abort(); await gate; }, rows: vi.fn() };
  try {
    await expect(streamStatement(fixture(), 'SELECT 1', { ...settings, signal: controller.signal }, sink)).rejects.toThrow('cancelled');
  } finally { release(new Error('sink closed')); }
  await new Promise((resolve) => setImmediate(resolve));
  expect(sink.rows).not.toHaveBeenCalled();
});

it('honors sink backpressure and stops before reading a failing next batch', async () => {
  const sql = `WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2001)
    SELECT CASE WHEN n=2001 THEN abs(-9223372036854775808) ELSE n END AS n FROM seq`;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const sink = {
    columns: vi.fn(async () => {}),
    rows: vi.fn(async (_rows: unknown[][]) => { entered(); await gate; return false; }),
  };
  const stream = streamStatement(fixture(), sql, settings, sink);
  try {
    await Promise.race([waiting, stream]);
    expect(sink.columns).toHaveBeenCalledWith([{ name: 'n', type: '' }]);
    expect(sink.rows.mock.calls[0]![0]).toHaveLength(2000);
  } finally { release(); }
  await stream;
  expect(sink.rows).toHaveBeenCalledOnce();
});

it('reports sink failures directly and first-batch SQL errors before sending columns', async () => {
  const error = new Error('download closed');
  const conn = fixture();
  const sink = { columns: vi.fn(async () => {}), rows: async () => { throw error; } };
  await expect(streamStatement(conn, 'SELECT abs(-9223372036854775808)', settings, sink)).rejects.toThrow(/overflow/);
  expect(sink.columns).not.toHaveBeenCalled();
  await expect(streamStatement(conn, 'SELECT 1', settings, sink)).rejects.toBe(error);
});

it('checks pre-aborted requests before opening the database', async () => {
  const conn = { ...fixture(), file: '' };
  const opts = { ...settings, signal: AbortSignal.abort() };
  await expect(runScript(conn, 'SELECT 1', opts)).rejects.toMatchObject({
    message: 'cancelled', index: 0, results: [], readOnlyRefusal: false,
  });
  const sink = { columns: vi.fn(), rows: vi.fn() };
  await expect(streamStatement(conn, 'SELECT 1', opts, sink)).rejects.toThrow('cancelled');
  expect(sink.columns).not.toHaveBeenCalled();
});

it('aborts a script holding a write lock and keeps prior statement results', async () => {
  const conn = fixture();
  const observer = new DatabaseSync(conn.file);
  const controller = new AbortController();
  try {
    const read = observer.prepare('SELECT n FROM entries');
    const run = runScript(conn, 'SELECT 17; BEGIN EXCLUSIVE; ' + slow, {
      ...settings, readOnly: false, timeoutMs: 10_000, signal: controller.signal,
    });
    // The exclusive lock proves the child has started and the gateway accepted SELECT 17.
    await Promise.all([
      expect(run).rejects.toMatchObject({
        message: 'cancelled', readOnlyRefusal: false, results: expect.arrayContaining([expect.objectContaining({ rows: [[17]] })]),
      }),
      vi.waitFor(() => expect(() => read.get()).toThrow(/locked/), { timeout: 5000 }).then(() => controller.abort()),
    ]);
    expect(read.get()).toBeUndefined();
  } finally { controller.abort(); observer.close(); }
});

it.each(['edits', 'schema', 'ddl'] as const)('allows the gateway to release a lock while %s is waiting', async (operation) => {
  const conn = fixture();
  const lock = new DatabaseSync(conn.file);
  lock.exec('BEGIN EXCLUSIVE');
  const release = setTimeout(() => lock.exec('COMMIT'), 100);
  try {
    if (operation === 'edits') {
      expect(await editRows(conn, 'main', 'entries', [{ kind: 'insert', values: { n: '14' } }])).toBe(1);
    } else if (operation === 'schema') {
      const catalog = await readSchema(conn);
      expect(catalog.schemas[0]?.tables[0]).toMatchObject({ name: 'entries', columns: [{ name: 'n', type: 'INTEGER' }] });
    } else {
      expect(await readDdl(conn, 'main', 'entries')).toBe('CREATE TABLE entries (n INTEGER);\n');
    }
  } finally { clearTimeout(release); lock.close(); }
});

it.each([0, 2])('rolls back all grid edits when an update matches %i rows', async (matches) => {
  const conn = fixture();
  const db = new DatabaseSync(conn.file);
  try {
    db.exec('INSERT INTO entries VALUES(1),(1)');
    await expect(editRows(conn, 'main', 'entries', [
      { kind: 'insert', values: { n: '7' } },
      { kind: 'update', key: { n: matches ? '1' : '99' }, set: { n: '8' } },
    ])).rejects.toThrow(`change 2 matched ${matches} rows instead of 1, so nothing was saved (was the row changed or deleted meanwhile?)`);
    expect(db.prepare('SELECT n FROM entries').all()).toEqual([{ n: 1 }, { n: 1 }]);
  } finally { db.close(); }
});

it('preserves DDL lookup errors and native catalog/open errors', async () => {
  const conn = fixture();
  await expect(readDdl(conn, 'main', 'absent')).rejects.toThrow('no such table: absent');
  await expect(readSchema({ ...conn, file: join(conn.file, 'missing') }, 5000, 'other'))
    .rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 14, errstr: 'unable to open database file' });
});

it('gives each script statement its own deadline across successive lock waits', async () => {
  const conn = fixture();
  const attached = fixture();
  const locks = [conn, attached].map(({ file }) => new DatabaseSync(file));
  for (const lock of locks) lock.exec('BEGIN EXCLUSIVE');
  const timers = locks.map((lock, i) => setTimeout(() => lock.exec('COMMIT'), i === 0 ? 3000 : 5900));
  try {
    const sql = `SELECT n FROM entries; ATTACH DATABASE '${attached.file.replaceAll("'", "''")}' AS other; SELECT n FROM other.entries`;
    const results = await runScript(conn, sql, { ...settings, timeoutMs: 4500 });
    expect(results.map((r) => r.rows)).toEqual([[], [], []]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    for (const lock of locks) lock.close();
  }
});

it('uses one export deadline across successive sink batches', async () => {
  const sql = 'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<6000) SELECT n FROM seq';
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const rows = vi.fn(async () => { vi.advanceTimersByTime(900); return true; });
    await expect(streamStatement(fixture(), sql, { timeoutMs: 2400 }, { columns: async () => {}, rows }))
      .rejects.toThrow(/timed out/);
    expect(rows).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('returns the native constraint error and rolls back preceding edits', async () => {
  const conn = fixture();
  const db = new DatabaseSync(conn.file);
  try {
    db.exec('CREATE UNIQUE INDEX unique_n ON entries(n)');
    await expect(editRows(conn, 'main', 'entries', [
      { kind: 'insert', values: { n: '1' } }, { kind: 'insert', values: { n: '1' } },
    ])).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 2067, message: 'UNIQUE constraint failed: entries.n' });
    expect(db.prepare('SELECT n FROM entries').all()).toEqual([]);
  } finally { db.close(); }
});
