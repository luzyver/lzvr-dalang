import { afterEach, expect, it, vi } from 'vitest';
import { NOSQL_STREAM_MAX, streamStatement, type DbConnection } from '../src/databases.js';
import * as drivers from '../src/nosql.js';

afterEach(() => vi.restoreAllMocks());

it.each(['mongodb', 'redis'] as const)('exports a complete %s result and refuses a capped result before offering a file', async driver => {
  const query = driver === 'mongodb' ? 'db.users.find({})' : 'LRANGE list 0 -1';
  const run = vi.spyOn(drivers, driver === 'mongodb' ? 'mongoScript' : 'redisScript');
  const result = { sql: query, columns: [{ name: 'value', type: 'number' }], affected: null, ms: 1,
    truncated: false, rows: new Array<unknown[]>(NOSQL_STREAM_MAX) };
  const columns = vi.fn();
  let written = 0;
  const sink = { columns, rows: async (rows: unknown[][]) => { written += rows.length; return true; } };
  const download = () => streamStatement({ driver } as DbConnection, query, { timeoutMs: 1000 }, sink);
  run.mockResolvedValueOnce([result]);
  await download();
  expect(written).toBe(NOSQL_STREAM_MAX);
  expect(run.mock.calls[0]?.[2].limit).toBe(NOSQL_STREAM_MAX);
  columns.mockClear();
  run.mockResolvedValueOnce([{ ...result, truncated: true }]);
  await expect(download()).rejects.toThrow(/1000000/);
  run.mockResolvedValueOnce([{ ...result, rows: new Array<unknown[]>(NOSQL_STREAM_MAX + 1) }]);
  await expect(download()).rejects.toThrow(/1000000/);
  expect(columns).not.toHaveBeenCalled();
  expect(written).toBe(NOSQL_STREAM_MAX);
});
