import { readDbLog } from '../src/database-routes.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import * as databases from '../src/databases.js';
import { Store } from '../src/store.js';
import { canReadSources, openQueryDatabase, workspaceSelect } from '../src/workspace-query.js';

afterEach(() => { vi.restoreAllMocks(); });

it.each(['mysql', 'mariadb', 'postgres', 'sqlite'] as const)('allows filtered counts but refuses side effects on %s', driver => {
  expect(workspaceSelect("SELECT COUNT(DISTINCT n.id) AS n FROM AHU_NOTARIAT.ahu_notaris n WHERE n.status IN ('active','new');", driver)).toBe(true);
  expect(workspaceSelect("SELECT status, COUNT(*) AS total FROM users GROUP BY status ORDER BY total DESC LIMIT 10", driver)).toBe(true);
  for (const sql of ["SELECT pg_advisory_lock(1)", "SELECT GET_LOCK('a',1)", 'SELECT NEXT VALUE FOR seq', 'SELECT 1 UNION SELECT sleep(5)',
    'SELECT 1 INTO DUMPFILE x', 'SELECT * FROM users', 'SELECT refresh_token AS a FROM users', 'SELECT 1; DROP TABLE users',
    "SELECT id FROM users WHERE name = 'x' OR evil()", 'SELECT 1 /*M!100000 INTO OUTFILE x */']) {
    expect(workspaceSelect(sql, driver), sql).toBe(false);
  }
});

it('rechecks the selected PostgreSQL database while running and before reusing a result', async () => {
  const store = new Store();
  const set = (allDatabases: boolean) => store.setKv('db_connections', JSON.stringify([
    { driver: 'postgres', id: 'staging', database: 'main', agent: 'read-only', access: 'all', allDatabases },
  ]));
  set(true);
  const stop = new AbortController();
  const client = new Client({ name: 'test', version: '1' });
  try {
    const worker = (await openQueryDatabase(store, 'owner', () => true, stop.signal))!;
    const { url, token } = worker.access;
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
    const args = { connection: 'staging', database: 'notariat', sql: 'SELECT COUNT(*) FROM notaris' };
    const call = () => client.callTool({ name: 'db_query', arguments: args });
    const rows = [{ columns: [{ name: 'count', type: 'number' }], rows: [[42]], truncated: false, sql: args.sql, ms: 5, affected: null }];
    const run = vi.spyOn(databases, 'runScript').mockResolvedValue(rows);
    expect((await call()).isError).toBeFalsy();
    expect(run.mock.calls[0]![0].database).toBe('notariat');
    expect(worker.sources).toHaveLength(1);
    expect(canReadSources(store, 'owner', worker.sources)).toBe(true);
    run.mockImplementationOnce(async () => { set(false); return rows; });
    const late = await call();
    expect(late.isError).toBe(true);
    expect(JSON.stringify(late)).not.toContain('42');
    expect(canReadSources(store, 'owner', worker.sources)).toBe(false);
    expect((await call()).isError).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    set(true);
    run.mockResolvedValueOnce([{ ...rows[0]!, rows: [['vwb_demo', 'dwq_fixture', 'dwa_example']] }]);
    const redacted = await call();
    expect(redacted.isError).toBeFalsy();
    expect(JSON.stringify(redacted)).not.toMatch(/vwb_demo|dwq_fixture|dwa_example/);
    run.mockRejectedValueOnce(new Error('sensitive driver details'));
    const failed = await call();
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain('sensitive');
  } finally {
    await client.close();
    stop.abort();
    store.db.close();
  }
});

it.each(['failed', 'timed out'])('audits a %s SQL call even if the worker has stopped, without driver details', async outcome => {
  const store = new Store();
  store.setKv('db_connections', JSON.stringify([{ driver: 'postgres', id: 'staging', agent: 'read-only', access: 'all' }]));
  const stop = new AbortController();
  const client = new Client({ name: 'test', version: '1' });
  try {
    const worker = (await openQueryDatabase(store, 'owner', () => true, stop.signal))!;
    const { url, token } = worker.access;
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
    const run = vi.spyOn(databases, 'runScript').mockImplementationOnce(async () => {
      if (outcome === 'timed out') stop.abort(new DOMException('private timeout details', 'TimeoutError'));
      throw new Error('private driver details');
    });
    await client.callTool({ name: 'db_query', arguments: { connection: 'staging', sql: "SELECT 'private value'" } }).catch(() => {});
    expect(run).toHaveBeenCalledOnce();
    const audit = readDbLog(store, 'staging');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ who: 'owner', ok: false, error: outcome, rows: 0 });
    expect(JSON.stringify(audit)).not.toContain('private');
  } finally {
    await client.close();
    stop.abort();
    store.db.close();
  }
});
