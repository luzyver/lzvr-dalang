import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { crc32, inflateRawSync } from 'node:zlib';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as databases from '../src/databases.js';
import { agentRefusal, type DbConnection, findUnsafe, loadConnections, onDatabase, planBackup, previewEdits, QueryError, readBackup, statementsOf } from '../src/databases.js';
import { createDbApproval, dbTarget, readDbApprovals, recoverDbApprovals } from '../src/database-routes.js';
import { Store } from '../src/store.js';
import { AUTH, until } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

const opened: { close: () => Promise<unknown> }[] = [];
afterEach(async () => { for (const o of opened.splice(0)) await o.close().catch(() => {}); });

/** A SQLite file with a table of two rows. */
function sampleDb(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'lzvr-db-')), 'app.db');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT); INSERT INTO users (name, note) VALUES ('ann', NULL), ('bob', 'x');");
  db.close();
  return file;
}

async function boot(store?: Store) {
  const t = setupApp({}, {}, store);
  opened.push({ close: () => t.app.close() });
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (t.app.server.address() as { port: number }).port;
  const file = sampleDb();
  const put = (id: string, body: object, headers: Record<string, string> = AUTH) =>
    t.app.inject({ method: 'PUT', url: `/api/db/connections/${id}`, headers, payload: { label: id, driver: 'sqlite', file, access: 'all', readOnly: false, agent: 'off', ...body } });
  const query = (id: string, sql: string, headers: Record<string, string> = AUTH) =>
    t.app.inject({ method: 'POST', url: `/api/db/connections/${id}/query`, headers, payload: { sql } });
  const mcp = async (token: string) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: bearer(token) } }));
    opened.push(client);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: Boolean(r.isError), text: r.content[0]!.text };
    };
    return { tools: async () => (await client.listTools()).tools.map((x) => x.name), call };
  };
  /** An agent's MCP connection, in a chat whose turn `author` sent. */
  const agent = (author = 'owner', convId?: string) => {
    const id = convId ?? t.store.createConversation(t.store.createProject('proj', t.root).id).id;
    return mcp(t.dispatcher.issueMcpToken(id, author));
  };
  return { ...t, file, port, put, query, agent };
}

describe('backup reads', () => {
  const reads = (sql: string, driver: DbConnection['driver'] = 'postgres') => planBackup(sql, driver).reads.map((r) => r.read);
  it('reads what UPDATE, DELETE, TRUNCATE and DROP TABLE are about to change', () => {
    expect(reads("UPDATE users SET note = 'a; WHERE' WHERE id IN (SELECT id FROM x WHERE y) RETURNING *")).toEqual(['SELECT users.* FROM users WHERE id IN (SELECT id FROM x WHERE y)']);
    expect(reads('UPDATE ONLY public.users AS u SET n = o.n FROM other o WHERE o.id = u.id')).toEqual(['SELECT u.* FROM ONLY public.users AS u, other o WHERE o.id = u.id']);
    expect(reads('WITH old AS (SELECT id FROM t) DELETE FROM users u USING old WHERE u.id = old.id')).toEqual(['WITH old AS (SELECT id FROM t) SELECT u.* FROM users u, old WHERE u.id = old.id']);
    expect(reads('UPDATE LOW_PRIORITY a JOIN b ON a.id = b.id SET a.x = 1 WHERE b.y = 2', 'mysql')).toEqual(['SELECT * FROM a JOIN b ON a.id = b.id WHERE b.y = 2']);
    expect(reads('DELETE a FROM a JOIN b ON a.id = b.id WHERE b.y = 2', 'mysql')).toEqual(['SELECT a.* FROM a JOIN b ON a.id = b.id WHERE b.y = 2']);
    expect(reads('DELETE FROM `t` WHERE x = 1 ORDER BY id LIMIT 5', 'mysql')).toEqual(['SELECT `t`.* FROM `t` WHERE x = 1 ORDER BY id LIMIT 5']);
    expect(reads('UPDATE t SET x = 1')).toEqual(['SELECT t.* FROM t']);
    expect(reads('TRUNCATE TABLE a, ONLY b RESTART IDENTITY')).toEqual(['SELECT * FROM a', 'SELECT * FROM b']);
    expect(planBackup('DROP TABLE IF EXISTS a, b CASCADE', 'postgres').reads).toMatchObject([{ read: 'SELECT * FROM a', optional: true }, { read: 'SELECT * FROM b' }]);
    expect(planBackup("INSERT INTO t VALUES (1); SELECT 1", 'postgres')).toEqual({ reads: [], skipped: [] });
    expect(planBackup('INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET x = 2', 'postgres').skipped).toHaveLength(1);
  });

  it('takes the verb of the statement itself, and lists upserts and CTEs that write as not backed up', () => {
    // The DO UPDATE of an upsert after a WITH is not an UPDATE (its read would be broken, and the write refused).
    const upsert = 'WITH s AS (SELECT 1 AS id) INSERT INTO t (id) SELECT id FROM s ON CONFLICT (id) DO UPDATE SET x = 1';
    expect(planBackup(upsert, 'postgres')).toMatchObject({ reads: [], skipped: [expect.stringMatching(/an upsert/)] });
    expect(findUnsafe(upsert, 'postgres')).toEqual([]);
    expect(planBackup('INSERT OR REPLACE INTO t (id, x) VALUES (1, 2)', 'sqlite').skipped).toEqual([expect.stringMatching(/an upsert/)]);
    expect(planBackup('REPLACE INTO t (id) VALUES (1)', 'mysql').skipped).toHaveLength(1);
    expect(planBackup('WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d', 'postgres'))
      .toMatchObject({ reads: [], skipped: [expect.stringMatching(/a WITH whose queries write/)] });
    // Words in strings and a SELECT's replace() are not writes.
    expect(planBackup("WITH x AS (SELECT '(delete' AS a) SELECT replace(a, 'x', 'y') FROM x", 'postgres')).toEqual({ reads: [], skipped: [] });
  });

  it('passes over only a missing table for DROP TABLE IF EXISTS, and fails on any other error', async () => {
    const c = { id: 'app', driver: 'sqlite', file: sampleDb() } as DbConnection;
    const tables = await readBackup(c, planBackup('DROP TABLE IF EXISTS nope, users', 'sqlite'), 100, 5000);
    expect(tables).toMatchObject([{ table: 'nope', error: expect.stringMatching(/no such table/) }, { table: 'users', rows: [[1, 'ann', null], [2, 'bob', 'x']] }]);
    const broken = { reads: [{ index: 0, statement: '', table: 'users', read: 'SELECT * FROM users WHERE', optional: true }], skipped: [] };
    await expect(readBackup(c, broken, 100, 5000)).rejects.toThrow(/reading users failed/);
  });

  it('reads what MongoDB updates, deletes and drops are about to change, and lists Redis writes as not backed up', () => {
    expect(planBackup('db.users.updateMany({ age: { $gt: 3 } }, { $set: { a: 1 } }); db.users.insertOne({ a: 1 }); db.logs.drop()', 'mongodb').reads)
      .toMatchObject([{ table: 'users', filter: { age: { $gt: 3 } } }, { table: 'logs', filter: {} }]);
    // A write of one document reads the one it picks, not every match of its filter.
    const [one, sorted, many] = planBackup('db.users.updateOne({}, { $set: { a: 1 } }); db.users.findOneAndDelete({ a: 1 }, { sort: { at: -1 } }); db.users.update({}, { $set: { a: 1 } }, { multi: true })', 'mongodb').reads;
    expect(one).toMatchObject({ limit: 1, read: 'db.getCollection("users").find({}).limit(1)' });
    expect(sorted).toMatchObject({ limit: 1, sort: { at: -1 } });
    expect(many!.limit).toBeUndefined();
    expect(planBackup('GET a\nSET a 1', 'redis')).toMatchObject({ reads: [], skipped: [expect.stringMatching(/Redis commands are not backed up\): SET a 1/)] });
  });
});

describe('statements', () => {
  it('splits on ; outside strings, comments and dollar quotes', () => {
    expect(statementsOf("SELECT 'a;b'; -- x;\nSELECT 2 /* ; */;\n\n")).toEqual(["SELECT 'a;b'", '-- x;\nSELECT 2 /* ; */']);
    expect(statementsOf('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql; SELECT 1', 'postgres')).toHaveLength(2);
    expect(statementsOf("SELECT 'it\\'s; fine' # ;\n; SELECT `a;b`", 'mysql')).toEqual(["SELECT 'it\\'s; fine' # ;", 'SELECT `a;b`']);
    expect(statementsOf('-- only a comment;')).toEqual([]);
  });
});

describe('values', () => {
  it('shows bytes that hold text as text, and other bytes as hex', async () => {
    const c = { id: 'app', driver: 'sqlite', file: sampleDb() } as DbConnection;
    const [r] = await databases.runScript(c, `SELECT CAST('60' AS BLOB), CAST('{"a": "é"}' AS BLOB), x'00ff10', x''`, { readOnly: true, limit: 10, timeoutMs: 5000 });
    expect((r as { rows: unknown[][] }).rows).toEqual([['60', '{"a": "é"}', '\\x00ff10', '']]);
  });

  it('keeps a leading BOM of such text, in a result and in a backup', async () => {
    const c = { id: 'app', driver: 'sqlite', file: sampleDb() } as DbConnection;
    const [r] = await databases.runScript(c, "SELECT x'efbbbf3630'", { readOnly: true, limit: 10, timeoutMs: 5000 });
    expect((r as { rows: unknown[][] }).rows).toEqual([['﻿60']]);
    const plan = { reads: [{ index: 0, statement: '', table: 'users', read: "SELECT x'efbbbf3630' AS v" }], skipped: [] };
    expect(await readBackup(c, plan, 100, 5000)).toMatchObject([{ rows: [['﻿60']] }]);
  });
});

describe('other databases', () => {
  const pg: DbConnection = {
    id: 'pg', label: 'PG', driver: 'postgres', host: 'h', port: 5432, user: 'u', password: '', database: 'app', ssl: 'disable',
    file: '', access: 'all', readOnly: false, agent: 'off',
  };
  it('opens only its own database unless it opens every one', () => {
    expect(onDatabase(pg)).toBe(pg);
    expect(onDatabase(pg, 'app')).toBe(pg);
    expect(() => onDatabase(pg, 'other')).toThrow(/only its own/);
    const all = { ...pg, allDatabases: true };
    expect(onDatabase(all, 'other').database).toBe('other');
    // No database set: it starts in `postgres`.
    expect(onDatabase({ ...all, database: '' }, 'postgres').database).toBe('');
  });
});

describe('statements that change every row', () => {
  const kinds = (sql: string, driver: DbConnection['driver'] = 'postgres') => findUnsafe(sql, driver).map((u) => `${u.kind} ${u.table}`);
  it('finds UPDATE and DELETE without a WHERE of their own, and TRUNCATE', () => {
    expect(kinds('DELETE FROM mail_logs')).toEqual(['delete mail_logs']);
    expect(kinds("UPDATE users SET note = 'where'")).toEqual(['update users']);
    expect(kinds('UPDATE users SET n = (SELECT 1 FROM x WHERE y)')).toEqual(['update users']);
    expect(kinds('-- where\nDELETE FROM "public"."t"')).toEqual(['delete "public"."t"']);
    expect(kinds('WITH d AS (SELECT 1) DELETE FROM t USING d')).toEqual(['delete t']);
    expect(kinds('TRUNCATE TABLE ONLY public.t')).toEqual(['truncate public.t']);
    expect(kinds('DELETE LOW_PRIORITY FROM `app`.`t` LIMIT 10', 'mysql')).toEqual(['delete `app`.`t`']);
    expect(kinds('SELECT 1; delete from t2')).toEqual(['delete t2']);
  });
  it('lets a WHERE at the top level through', () => {
    expect(kinds('DELETE FROM t WHERE id = 1')).toEqual([]);
    expect(kinds('UPDATE t SET a = 1 WHERE true')).toEqual([]);
    expect(kinds('WITH d AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT 1)')).toEqual([]);
    expect(kinds('SELECT * FROM t; INSERT INTO t VALUES (1)')).toEqual([]);
  });
});

describe('agent refusals', () => {
  it('refuses what reaches past the tables, in every mode, and DO blocks while read-only', () => {
    for (const sql of ["COPY users TO PROGRAM 'id'", "SELECT pg_read_file('/etc/passwd')", 'SELECT * FROM t INTO OUTFILE \'/tmp/x\'',
      "ATTACH DATABASE '/tmp/x.db' AS x", "VACUUM INTO '/tmp/x.db'", 'SET GLOBAL max_connections = 1', 'SELECT 1; KILL 42',
      "SELECT query_to_xml('select 1', true, true, '')", 'CREATE EXTENSION dblink']) {
      expect(agentRefusal(sql, 'postgres', false), sql).toMatch(/refused for agents/);
    }
    expect(agentRefusal('DO $$ BEGIN END $$', 'postgres', true)).toMatch(/DO blocks/);
    expect(agentRefusal('DO $$ BEGIN END $$', 'postgres', false)).toBeNull();
    expect(agentRefusal("SELECT * FROM users WHERE note = 'copy'; VACUUM", 'postgres', true)).toBeNull();
  });

  it('sees through comments, quoted names and parentheses', () => {
    const pg = ["/**/COPY (SELECT 1) TO PROGRAM 'id'", "-- hi\nCOPY users TO '/tmp/x'", "SELECT \"pg_read_file\"('/etc/passwd')",
      "SELECT pg_catalog.\"pg_read_file\" /* x */ ('/etc/passwd')", "SELECT \"dblink_exec\"('x', 'y')", "SELECT U&\"\\0070g_read_file\"('/etc/passwd')",
      "SELECT U&\"!0070g_ls_dir\" UESCAPE '!' ('/')", '/* x */ DO $$ BEGIN END $$', '(DO $$ BEGIN END $$)'];
    for (const sql of pg) expect(agentRefusal(sql, 'postgres', true), sql).toMatch(/refused for agents/);
    const my = ["SELECT 1 INTO/**/OUTFILE '/tmp/x'", 'SET/**/GLOBAL max_connections = 1', 'SET @@persist.max_connections = 1',
      "SELECT `load_file`('/etc/passwd')", "SELECT 1--1 INTO OUTFILE '/tmp/x'", "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */",
      "SELECT \"a\\\"\", 1 INTO OUTFILE '/tmp/x' FROM t WHERE \"\" = \"\""];
    for (const sql of my) expect(agentRefusal(sql, 'mysql', true), sql).toMatch(/refused for agents/);
    for (const sql of ["SELECT [load_extension]('x')", "/**/ATTACH DATABASE '/tmp/x.db' AS x"]) expect(agentRefusal(sql, 'sqlite', true), sql).toMatch(/refused for agents/);
  });

  it('reads PostgreSQL as PostgreSQL does: nested comments, \\r, $ in names, any dollar tag, backslashes in plain strings', () => {
    const pg = ["/* outer /* inner */ ' */ SELECT pg_read_file('/etc/passwd') -- '",
      "/* /* */ ' */ SELECT 1; COPY users TO PROGRAM 'id' -- '",
      "SELECT 1 -- x\r, pg_read_file('/etc/passwd')",
      "SELECT 1 AS x$$$, pg_read_file('/etc/passwd') -- $$",
      "SELECT 1$$ ' $$, pg_read_file('/etc/passwd') -- '",
      "SELECT $é$ ' $é$, pg_read_file('/etc/passwd') -- '",
      // standard_conforming_strings off (a server's setting, or SET earlier in the session): '\'' does not end there.
      "SELECT '\\', ' , pg_read_file('/etc/passwd') -- '"];
    for (const sql of pg) for (const ro of [true, false]) expect(agentRefusal(sql, 'postgres', ro), sql).toMatch(/refused for agents/);
    expect(statementsOf("/* /* */ ' */ SELECT 1; COPY users TO PROGRAM 'id' -- '", 'postgres')).toHaveLength(2);
    expect(statementsOf('/* a /* b */ c */ SELECT 1; SELECT 2\r--;\nSELECT 3', 'postgres')).toEqual(['/* a /* b */ c */ SELECT 1', 'SELECT 2\r--;\nSELECT 3']);
    expect(agentRefusal("SELECT 1 /* a /* b */ pg_read_file('/x') */", 'postgres', true)).toBeNull();
    expect(agentRefusal("SELECT 1 AS x$y, $tag$ pg_read_file('/x') $tag$, $1", 'postgres', true)).toBeNull();
  });

  it('reads a UESCAPE clause past the comments around it, for agents', () => {
    const pg = ["SELECT U&\"!0070g_read_file\" /*c*/ UESCAPE '!'('/etc/passwd')",
      "SELECT U&\"!0070g_read_file\" UESCAPE /*c*/ '!'('/etc/passwd')",
      "SELECT U&\"!0070g_read_file\" -- c\n UESCAPE /* a /* b */ */ -- d\r '!' ('/etc/passwd')"];
    for (const sql of pg) {
      for (const ro of [true, false]) expect(agentRefusal(sql, 'postgres', ro), sql).toMatch(/refused for agents/);
    }
    expect(agentRefusal("SELECT U&\"!0061\" /*c*/ UESCAPE /*d*/ '!' FROM t", 'postgres', true)).toBeNull();
  });

  it('keeps comments flat for MySQL and SQLite, as they do', () => {
    expect(statementsOf('/* a /* b */ SELECT 1', 'sqlite')).toEqual(['/* a /* b */ SELECT 1']);
    expect(statementsOf('/* a /* b */ SELECT 1', 'mysql')).toHaveLength(1);
    expect(statementsOf('/* a /* b */ SELECT 1', 'postgres')).toEqual([]);
    expect(agentRefusal("SELECT 1 /* a /* b */, load_file('/etc/passwd')", 'mysql', true)).toMatch(/refused for agents/);
    expect(agentRefusal("SELECT 1 /* a /* b */, load_extension('/tmp/x')", 'sqlite', true)).toMatch(/refused for agents/);
  });

  it('lets reads that only mention those words pass', () => {
    const pg = ["SELECT 'COPY users TO PROGRAM ''id''' AS s", "SELECT * FROM t WHERE note = 'pg_read_file(x)'", 'SELECT copy, "load" FROM t',
      'SELECT "pg_read_file" FROM t', "SELECT 1 AS \"pg_read_file(\"", "SELECT $$ COPY x TO PROGRAM 'id' $$", "SELECT E'\\' COPY'",
      '-- COPY users TO PROGRAM\nSELECT 1', "SELECT * FROM t /* pg_read_file('/x') */", 'SELECT "do", "copy" FROM t'];
    for (const sql of pg) expect(agentRefusal(sql, 'postgres', true), sql).toBeNull();
    const my = ["SELECT 'INTO OUTFILE' FROM t", 'SELECT `load_file` FROM t', "SELECT \"set global x\" FROM t", '# SET GLOBAL x\nSELECT 1'];
    for (const sql of my) expect(agentRefusal(sql, 'mysql', true), sql).toBeNull();
    expect(agentRefusal('SELECT [copy] FROM t', 'sqlite', true)).toBeNull();
  });
});

describe('SQL editor connections', () => {
  it('saves a connection and never sends its password back', async () => {
    const t = await boot();
    const r = await t.app.inject({ method: 'PUT', url: '/api/db/connections/pg', headers: AUTH, payload: {
      label: 'PG', driver: 'postgres', host: 'db.local', user: 'app', password: 's3cret-pass', access: 'all', readOnly: false, agent: 'off' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: 'pg', port: 5432, hasPassword: true });
    const list = await t.app.inject({ url: '/api/db/connections', headers: AUTH });
    expect(list.body).not.toContain('s3cret-pass');
    // An edit without a password keeps the saved one.
    await t.app.inject({ method: 'PUT', url: '/api/db/connections/pg', headers: AUTH, payload: { label: 'PG', driver: 'postgres', host: 'db.local', user: 'app', access: 'all', readOnly: false, agent: 'off' } });
    expect(t.store.getKv('db_connections')).toContain('s3cret-pass');
  });

  it('keeps saved passwords only for the server they were saved for', async () => {
    const t = await boot();
    const pg = { label: 'PG', driver: 'postgres', host: 'db.local', user: 'app', access: 'all', readOnly: false, agent: 'off' };
    const tunnel = { enabled: true, host: 'bastion.local', port: 22, user: 'ops', auth: 'password' };
    const save = (body: object) => t.app.inject({ method: 'PUT', url: '/api/db/connections/pg', headers: AUTH, payload: { ...pg, ...body } });
    const saved = () => loadConnections(t.store).find((c) => c.id === 'pg')!;
    await save({ password: 'db-pass', ssh: { ...tunnel, password: 'ssh-pass' } });
    await save({ ssh: tunnel });
    expect(saved()).toMatchObject({ password: 'db-pass', ssh: { password: 'ssh-pass' } });
    // Another database server, port or user: its password must be given again.
    for (const other of [{ host: 'evil.local' }, { port: 5433 }, { user: 'root' }]) {
      await save({ password: 'db-pass', ssh: tunnel });
      await save({ ...other, ssh: tunnel });
      expect(saved().password, JSON.stringify(other)).toBe('');
    }
    // Another SSH server: neither its password nor the database's (127.0.0.1 there is another machine) is kept.
    for (const other of [{ host: 'evil.local' }, { port: 2222 }, { user: 'root' }]) {
      await save({ password: 'db-pass', ssh: { ...tunnel, password: 'ssh-pass' } });
      await save({ ssh: { ...tunnel, ...other } });
      expect(saved().ssh!.password, JSON.stringify(other)).toBe('');
      if (!('user' in other)) expect(saved().password, JSON.stringify(other)).toBe('');
    }
  });

  it('allows Dalang\'s own state files only for owner-only connections', async () => {
    const t = await boot();
    expect((await t.put('x', { file: 'app.db' })).statusCode).toBe(400);
    expect((await t.put('Bad Name', {})).statusCode).toBe(400);
    const own = join(t.cfg.stateDir, 'own.db');
    new DatabaseSync(own).close();
    expect((await t.put('x', { file: own })).json().error).toMatch(/state folder/);
    expect((await t.put('x', { file: own, access: 'all' })).json().error).toMatch(/state folder/);
    expect((await t.put('x', { file: own, access: 'owner' })).statusCode).toBe(200);
  });

  it('runs queries, keeps read-only connections read-only, and reports where a script failed', async () => {
    const t = await boot();
    await t.put('app', {});
    const r = (await t.query('app', 'SELECT id, name, note FROM users ORDER BY id; UPDATE users SET note = \'y\' WHERE id = 1')).json();
    expect(r.results[0].columns.map((c: { name: string }) => c.name)).toEqual(['id', 'name', 'note']);
    expect(r.results[0].rows).toEqual([[1, 'ann', null], [2, 'bob', 'x']]);
    expect(r.results[1].affected).toBe(1);

    await t.put('app', { readOnly: true });
    const ro = await t.query('app', 'SELECT 1; DELETE FROM users');
    expect(ro.statusCode).toBe(400);
    expect(ro.json()).toMatchObject({ index: 1, results: [{ rows: [[1]] }] });
    expect(ro.json().error).toMatch(/readonly/i);
  });

  it('screens nothing in the panel on a read-only connection, for a user as for the owner: the database holds it to reads', async () => {
    const t = await boot();
    await t.put('app', { readOnly: true });
    const user = await mkUser(t, 'dana');
    const bad = "SELECT [load_extension]('/tmp/x')";
    for (const headers of [bearer(user.token), AUTH]) {
      const ro = await t.query('app', bad, headers);
      expect(ro.statusCode).toBe(400); // SQLite's own refusal, not a screen before it
      expect(ro.json().error).not.toMatch(/read-only connection/);
      const ex = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/export', headers, payload: { sql: bad, format: 'csv' } });
      expect(ex.body).not.toMatch(/read-only connection/);
      expect((await t.query('app', 'SELECT name FROM users', headers)).statusCode).toBe(200);
      const write = await t.query('app', 'DELETE FROM users', headers);
      expect(write.statusCode).toBe(400);
      expect(write.json().error).toMatch(/readonly/i);
    }
  });

  it('reads up to 100 000 rows of a statement (the row limit All)', async () => {
    const t = await boot();
    await t.put('app', {});
    const run = (payload: object) => t.app.inject({ method: 'POST', url: '/api/db/connections/app/query', headers: AUTH, payload });
    expect((await run({ sql: 'SELECT id FROM users ORDER BY id', limit: 1 })).json().results[0]).toMatchObject({ rows: [[1]], truncated: true });
    expect((await run({ sql: 'SELECT id FROM users', limit: 100_000 })).json().results[0]).toMatchObject({ truncated: false });
    expect((await run({ sql: 'SELECT 1', limit: 100_001 })).statusCode).toBe(400);
  });

  describe('downloads of every row', () => {
    /** The file a download writes: a ticket from /export, then the file through it (as the browser fetches it). */
    const download = async (t: Awaited<ReturnType<typeof boot>>, body: object) => {
      const r = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/export', headers: AUTH, payload: body });
      if (r.statusCode !== 200) return { status: r.statusCode, error: r.json().error as string };
      const res = await fetch(`http://127.0.0.1:${t.port}/api/db/export?ticket=${r.json().ticket}&name=${encodeURIComponent('ünïcode file')}`);
      return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), body: Buffer.from(await res.arrayBuffer()) };
    };
    const many = (file: string, n: number) => {
      const db = new DatabaseSync(file);
      db.exec(`WITH RECURSIVE s(i) AS (SELECT 3 UNION ALL SELECT i + 1 FROM s WHERE i < ${n}) INSERT INTO users (id, name, note) SELECT i, 'u' || i, CASE WHEN i % 2 THEN 'a,"b"' END FROM s`);
      db.close();
    };

    it('writes all rows past any row limit, as CSV, JSON and SQL', async () => {
      const t = await boot();
      await t.put('app', {});
      many(t.file, 5000);
      const csv = await download(t, { sql: 'SELECT id, name, note FROM users ORDER BY id', format: 'csv' });
      expect(csv).toMatchObject({ status: 200, type: 'text/csv; charset=utf-8' });
      expect(csv.disposition).toContain("filename*=UTF-8''%C3%BCn%C3%AFcode%20file.csv");
      const lines = csv.body!.toString('utf8').split('\r\n');
      expect(lines[0]).toBe('﻿id,name,note');
      expect(lines).toHaveLength(5001);
      expect(lines.slice(1, 4)).toEqual(['1,ann,', '2,bob,x', '3,u3,"a,""b"""']);
      const json = await download(t, { sql: 'SELECT id, name FROM users WHERE id < 3 ORDER BY id', format: 'json' });
      expect(json.body!.toString()).toBe(JSON.stringify([{ id: 1, name: 'ann' }, { id: 2, name: 'bob' }], null, 2));
      expect((await download(t, { sql: 'SELECT id FROM users WHERE id > 99999', format: 'json' })).body!.toString()).toBe('[]');
      const sql = await download(t, { sql: 'SELECT id, note FROM users WHERE id IN (1, 2)', format: 'sql', table: { schema: 'main', table: 'users' } });
      expect(sql.body!.toString()).toBe('INSERT INTO "users" ("id", "note") VALUES (1, NULL);\nINSERT INTO "users" ("id", "note") VALUES (2, \'x\');');
    });

    it('preserves repeated column names in JSON and JSONL', async () => {
      const t = await boot();
      await t.put('app', {});
      for (const format of ['json', 'jsonl']) {
        const file = await download(t, { format, sql: 'SELECT 17 AS id, 23 AS id, 42 AS id_2' });
        const row = { id: 17, id_3: 23, id_2: 42 };
        expect(JSON.parse(file.body!.toString())).toEqual(format === 'json' ? [row] : row);
      }
    });

    it('writes a real .xlsx as it reads', async () => {
      const t = await boot();
      await t.put('app', {});
      many(t.file, 3000);
      const x = await download(t, { sql: 'SELECT id, name FROM users ORDER BY id', format: 'xlsx', sheet: 'users' });
      expect(x.status).toBe(200);
      // The central directory names every part; each part's data matches its CRC.
      const buf = x.body!;
      const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const count = buf.readUInt16LE(end + 10);
      let at = buf.readUInt32LE(end + 16);
      const parts: Record<string, string> = {};
      for (let i = 0; i < count; i++) {
        const method = buf.readUInt16LE(at + 10);
        const crc = buf.readUInt32LE(at + 16);
        const csize = buf.readUInt32LE(at + 20);
        const nameLen = buf.readUInt16LE(at + 28);
        const offset = buf.readUInt32LE(at + 42);
        const name = buf.subarray(at + 46, at + 46 + nameLen).toString();
        const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
        const raw = buf.subarray(start, start + csize);
        const data = method === 8 ? inflateRawSync(raw) : raw;
        expect(crc32(data) >>> 0).toBe(crc);
        parts[name] = data.toString();
        at += 46 + nameLen;
      }
      expect(Object.keys(parts)).toContain('xl/worksheets/sheet1.xml');
      const sheet = parts['xl/worksheets/sheet1.xml']!;
      expect(sheet.match(/<row /g)).toHaveLength(3001);
      expect(sheet).toContain('<row r="3001"><c r="A3001"><v>3000</v></c>');
      expect(parts['xl/workbook.xml']).toContain('name="users"');
    });

    it('expires an issued ticket when the export times out before the file is fetched', async () => {
      const t = await boot();
      await t.put('app', {});
      let expire!: (error: Error) => void;
      const timeout = new Promise<never>((_, reject) => { expire = reject; });
      const stream = vi.spyOn(databases, 'streamStatement').mockImplementationOnce(async (_c, _sql, _o, sink) => {
        await Promise.race([sink.columns([{ name: 'n', type: 'integer' }]), timeout]);
      });
      try {
        const res = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/export', headers: AUTH,
          payload: { sql: 'SELECT 1', format: 'csv' } });
        expect(res.statusCode).toBe(200);
        expire(new Error('SQLite query timed out'));
        await new Promise(resolve => setImmediate(resolve));
        const download = await fetch(`http://127.0.0.1:${t.port}/api/db/export?ticket=${res.json().ticket}`,
          { signal: AbortSignal.timeout(2000) });
        expect(download.status).toBe(401);
      } finally { stream.mockRestore(); }
    });

    it('interrupts a claimed download if the query fails after sending the header', async () => {
      const t = await boot();
      await t.put('app', {});
      let expire!: (error: Error) => void;
      const timeout = new Promise<never>((_, reject) => { expire = reject; });
      const stream = vi.spyOn(databases, 'streamStatement').mockImplementationOnce(async (_c, _sql, _o, sink) => {
        await sink.columns([{ name: 'n', type: 'integer' }]);
        await timeout;
      });
      try {
        const res = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/export', headers: AUTH,
          payload: { sql: 'SELECT 1', format: 'csv' } });
        const download = await fetch(`http://127.0.0.1:${t.port}/api/db/export?ticket=${res.json().ticket}`);
        expect(download.status).toBe(200);
        const reader = download.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        expire(new Error('SQLite query timed out'));
        await expect(reader.read()).rejects.toThrow();
      } finally { stream.mockRestore(); }
    });

    it('runs read-only, answers its errors, and lets a ticket be used once', async () => {
      const t = await boot();
      await t.put('app', {});
      const del = await download(t, { sql: 'DELETE FROM users RETURNING id', format: 'csv' });
      expect(del.status).toBe(400);
      expect((await t.query('app', 'SELECT count(*) FROM users')).json().results[0].rows).toEqual([[2]]);
      expect(await download(t, { sql: 'SELECT nope FROM users', format: 'csv' })).toMatchObject({ status: 400, error: expect.stringMatching(/nope/) });
      expect(await download(t, { sql: 'SELECT 1; SELECT 2', format: 'csv' })).toMatchObject({ status: 400, error: expect.stringMatching(/one statement/) });
      const r = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/export', headers: AUTH, payload: { sql: 'SELECT 1', format: 'tsv' } });
      const url = `http://127.0.0.1:${t.port}/api/db/export?ticket=${r.json().ticket}`;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url)).status).toBe(401);
    });
  });

  it('shows a connection only to whom its access allows, and lets every user add one', async () => {
    const t = await boot();
    await t.put('own', { access: 'owner' });
    const user = await mkUser(t, 'dana');
    expect((await t.app.inject({ url: '/api/db/connections', headers: bearer(user.token) })).json()).toEqual([]);
    expect((await t.query('own', 'SELECT 1', bearer(user.token))).statusCode).toBe(404);
    expect((await t.put('mine', {}, bearer(user.token))).statusCode).toBe(200);
    expect((await t.app.inject({ url: '/api/db/connections', headers: bearer(user.token) })).json().map((c: { id: string }) => c.id)).toEqual(['mine']);
    expect((await t.query('mine', 'SELECT 1', bearer(user.token))).statusCode).toBe(200);
  });

  it('reads a connection saved for "Owner and admins" as open to everyone', async () => {
    const t = await boot();
    await t.put('old', {});
    const saved = JSON.parse(t.store.getKv('db_connections')!);
    t.store.setKv('db_connections', JSON.stringify(saved.map((c: object) => ({ ...c, access: 'admin' }))));
    expect(loadConnections(t.store)[0]!.access).toBe('all');
    const user = await mkUser(t, 'dana');
    expect((await t.query('old', 'SELECT 1', bearer(user.token))).statusCode).toBe(200);
  });

  it('keeps "every database" to PostgreSQL and refuses another database elsewhere', async () => {
    const t = await boot();
    const r = await t.put('app', { allDatabases: true });
    expect(r.json().allDatabases).toBeUndefined();
    expect((await t.app.inject({ url: '/api/db/connections/app/databases', headers: AUTH })).json()).toEqual({ databases: [''] });
    const q = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/query', headers: AUTH, payload: { sql: 'SELECT 1', database: 'other' } });
    expect(q.statusCode).toBe(400);
    expect(q.json().error).toMatch(/only its own database/);
    const pg = await t.app.inject({ method: 'PUT', url: '/api/db/connections/pg', headers: AUTH, payload: {
      label: 'PG', driver: 'postgres', host: 'db.local', access: 'all', readOnly: false, agent: 'off', allDatabases: true } });
    expect(pg.json()).toMatchObject({ allDatabases: true });
  });

  it('edits rows through their primary key, all or nothing, and never on a read-only connection', async () => {
    const t = await boot();
    await t.put('app', {});
    const edit = (edits: object[]) => t.app.inject({ method: 'POST', url: '/api/db/connections/app/edit', headers: AUTH,
      payload: { schema: 'main', table: 'users', edits } });
    const ok = await edit([
      { kind: 'update', key: { id: '1' }, set: { name: "an'n", note: null } },
      { kind: 'insert', values: { name: 'cy' } },
      { kind: 'delete', key: { id: '2' } },
    ]);
    expect(ok.json()).toEqual({ changed: 3 });
    const rows = () => t.query('app', 'SELECT id, name, note FROM users ORDER BY id').then((r) => r.json().results[0].rows);
    expect(await rows()).toEqual([[1, "an'n", null], [3, 'cy', null]]);
    // A key that matches no row undoes the whole batch.
    const bad = await edit([{ kind: 'update', key: { id: '1' }, set: { name: 'x' } }, { kind: 'delete', key: { id: '99' } }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/matched 0 rows/);
    expect((await rows())[0][1]).toBe("an'n");
    await t.put('app', { readOnly: true });
    expect((await edit([{ kind: 'delete', key: { id: '1' } }])).statusCode).toBe(403);
  });

  it('holds a script that changes every row until it is confirmed, with the rows it would touch', async () => {
    const t = await boot();
    await t.put('app', {});
    const ask = (confirmed?: boolean) => t.app.inject({ method: 'POST', url: '/api/db/connections/app/query', headers: AUTH,
      payload: { sql: "SELECT 1; UPDATE users SET note = 'x'", ...(confirmed && { confirmed }) } });
    const held = await ask();
    expect(held.statusCode).toBe(409);
    expect(held.json().unsafe).toMatchObject([{ index: 1, kind: 'update', table: 'users', rows: 2 }]);
    const notes = () => t.query('app', 'SELECT note FROM users ORDER BY id').then((r) => r.json().results[0].rows);
    expect(await notes()).toEqual([[null], ['x']]);
    expect((await ask(true)).statusCode).toBe(200);
    expect(await notes()).toEqual([['x'], ['x']]);
    // A read-only connection refuses it anyway: nothing to confirm.
    await t.put('app', { readOnly: true });
    expect((await ask()).statusCode).toBe(400);
  });

  it('previews the statements of grid edits without running them', async () => {
    const t = await boot();
    await t.put('app', {});
    const r = await t.app.inject({ method: 'POST', url: '/api/db/connections/app/edit', headers: AUTH, payload: {
      schema: 'main', table: 'users', preview: true, edits: [
        { kind: 'update', key: { id: '1' }, set: { name: "o'neil", note: null } },
        { kind: 'insert', values: {} },
        { kind: 'delete', key: { id: '2' } },
      ] } });
    expect(r.json().statements).toEqual([
      'UPDATE "main"."users" SET "name" = \'o\'\'neil\', "note" = NULL WHERE "id" = \'1\';',
      'INSERT INTO "main"."users" DEFAULT VALUES;',
      'DELETE FROM "main"."users" WHERE "id" = \'2\';',
    ]);
    const rows = (await t.query('app', 'SELECT name FROM users ORDER BY id')).json().results[0].rows;
    expect(rows).toEqual([['ann'], ['bob']]);
  });

  it('gives up on a MySQL grid edit the server never answers', async () => {
    // A MySQL server (mysql2's own) that answers START TRANSACTION and ROLLBACK, and never the UPDATE.
    const mysql = (await import('mysql2')).default as any;
    const seen: string[] = [];
    const conns: any[] = [];
    const server = mysql.createServer((conn: any) => {
      conns.push(conn);
      conn.serverHandshake({ protocolVersion: 10, serverVersion: '8.0.0-fake', connectionId: 1, statusFlags: 2, characterSet: 8, capabilityFlags: 0xffffff });
      conn.on('query', (sql: string) => { seen.push(sql); if (!/^UPDATE/i.test(sql)) conn.writeOk(); });
      conn.on('error', () => {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    opened.push({ close: () => { for (const x of conns) x.stream.destroy(); return new Promise<void>((r) => server.close(() => r())); } });
    const c = { id: 'my', label: 'my', driver: 'mysql', host: '127.0.0.1', port: server._server.address().port, user: 'u', password: '', database: 'app',
      ssl: 'disable', file: '', access: 'all', readOnly: false, agent: 'off' } as DbConnection;
    const t0 = Date.now();
    await expect(databases.editRows(c, 'app', 'users', [{ kind: 'update', key: { id: '1' }, set: { name: 'x' } }], 300)).rejects.toThrow(/timeout|timed out/i);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(seen[0]).toMatch(/START TRANSACTION/);
  });

  it('writes MySQL literals with backslashes escaped', () => {
    const my = { id: 'my', driver: 'mysql' } as DbConnection;
    expect(previewEdits(my, 'app', 'users', [{ kind: 'insert', values: { path: 'C:\\x', note: "it's" } }]))
      .toEqual(["INSERT INTO `app`.`users` (`path`, `note`) VALUES ('C:\\\\x', 'it''s');"]);
  });

  it('shows a table\'s DDL', async () => {
    const t = await boot();
    await t.put('app', {});
    const r = await t.app.inject({ url: '/api/db/connections/app/ddl?schema=main&table=users', headers: AUTH });
    expect(r.json().ddl).toMatch(/^CREATE TABLE users \(id INTEGER PRIMARY KEY/);
  });

  it('lists every table of a big database without columns, and gives a schema\'s columns when asked', async () => {
    const t = await boot();
    const db = new DatabaseSync(t.file);
    // one transaction: 450 separate ones each wait for the disk, which took a Windows CI runner over 15 s
    db.exec(`BEGIN; ${Array.from({ length: 450 }, (_, i) => `CREATE TABLE t${i} (id INTEGER PRIMARY KEY, v TEXT);`).join(' ')} COMMIT;`);
    db.close();
    await t.put('app', {});
    const all = (await t.app.inject({ url: '/api/db/connections/app/schema', headers: AUTH })).json();
    expect(all.schemas[0]).toMatchObject({ name: 'main', loaded: false });
    expect(all.schemas[0].tables).toHaveLength(451);
    expect(all.schemas[0].tables[0].columns).toEqual([]);
    const one = (await t.app.inject({ url: '/api/db/connections/app/schema?schema=main', headers: AUTH })).json();
    expect(one.schemas[0].loaded).toBe(true);
    expect(one.schemas[0].tables.find((x: { name: string }) => x.name === 't7').columns[0]).toMatchObject({ name: 'id', pk: true });
  });

  it('reads tables and columns', async () => {
    const t = await boot();
    await t.put('app', {});
    const s = (await t.app.inject({ url: '/api/db/connections/app/schema', headers: AUTH })).json();
    expect(s.schemas[0].tables[0]).toMatchObject({ name: 'users', kind: 'table' });
    expect(s.schemas[0].tables[0].columns[0]).toMatchObject({ name: 'id', pk: true });
  });
});

describe('SQL editor workspaces', () => {
  it('starts with a Default workspace holding every connection, and puts new ones in the first', async () => {
    const t = await boot();
    await t.put('app', {});
    const ws = () => t.app.inject({ url: '/api/db/workspaces', headers: AUTH }).then((r) => r.json());
    expect(await ws()).toEqual([{ id: 'default', name: 'Default', conns: ['app'] }]);
    await t.put('app2', {});
    expect((await ws())[0].conns).toEqual(['app', 'app2']);
  });

  it('adds, renames and removes workspaces, and keeps a connection in several', async () => {
    const t = await boot();
    await t.put('app', {});
    const add = await t.app.inject({ method: 'POST', url: '/api/db/workspaces', headers: AUTH, payload: { name: 'Main Production' } });
    expect(add.json()).toEqual({ id: 'main-production', name: 'Main Production', conns: [] });
    const again = await t.app.inject({ method: 'POST', url: '/api/db/workspaces', headers: AUTH, payload: { name: 'Main production!' } });
    expect(again.json().id).toBe('main-production-2');
    // A connection goes into a second workspace through its own form, and the workspace's list can be set directly.
    await t.put('app', { workspaces: ['default', 'main-production'] });
    let list = (await t.app.inject({ url: '/api/db/workspaces', headers: AUTH })).json();
    expect(list.map((w: { conns: string[] }) => w.conns)).toEqual([['app'], ['app'], []]);
    await t.app.inject({ method: 'PATCH', url: '/api/db/workspaces/main-production-2', headers: AUTH, payload: { name: 'Reports', conns: ['app', 'nope'] } });
    list = (await t.app.inject({ url: '/api/db/workspaces', headers: AUTH })).json();
    expect(list[2]).toEqual({ id: 'main-production-2', name: 'Reports', conns: ['app'] });
    // Removing the connection takes it out of every workspace.
    await t.app.inject({ method: 'DELETE', url: '/api/db/connections/app', headers: AUTH });
    list = (await t.app.inject({ url: '/api/db/workspaces', headers: AUTH })).json();
    expect(list.every((w: { conns: string[] }) => !w.conns.length)).toBe(true);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/db/workspaces/default', headers: AUTH })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/db/workspaces/main-production', headers: AUTH })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/db/workspaces/main-production-2', headers: AUTH })).statusCode).toBe(409);
  });

  it('lets every user change workspaces', async () => {
    const t = await boot();
    const user = await mkUser(t, 'dana');
    expect((await t.app.inject({ url: '/api/db/workspaces', headers: bearer(user.token) })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'POST', url: '/api/db/workspaces', headers: bearer(user.token), payload: { name: 'x' } })).statusCode).toBe(201);
  });
});

describe('SQL editor connections for agents', () => {
  it('gives agents no database tools while every connection is off', async () => {
    const t = await boot();
    await t.put('app', {});
    expect(await (await t.agent()).tools()).not.toContain('db_query');
  });

  it('lets an agent read a read-only connection, refuses its writes and logs both', async () => {
    const t = await boot();
    await t.put('app', { agent: 'read-only' });
    const a = await t.agent();
    expect((await a.call('db_list_connections')).text).toContain('"access": "read-only"');
    const read = await a.call('db_query', { connection: 'app', sql: 'SELECT name FROM users ORDER BY id' });
    expect(JSON.parse(read.text).results[0].rows).toEqual([['ann'], ['bob']]);
    const write = await a.call('db_query', { connection: 'app', sql: 'DROP TABLE users' });
    expect(write.isError).toBe(true);
    const log = (await t.app.inject({ url: '/api/db/connections/app/log', headers: AUTH })).json();
    expect(log.map((e: { ok: boolean }) => e.ok)).toEqual([false, true]);
    expect(log[0]).toMatchObject({ who: 'owner', sql: 'DROP TABLE users' });
  });

  it('holds an agent\'s write for a person on an approval connection, then runs it and tells the chat', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const p = t.store.createProject('proj', t.root);
    const conv = t.store.createConversation(p.id);
    const a = await t.agent('owner', conv.id);
    expect(await a.tools()).toContain('db_approval');
    expect(JSON.parse((await a.call('db_query', { connection: 'app', sql: 'SELECT count(*) FROM users' })).text).results[0].rows).toEqual([[2]]);
    const held = JSON.parse((await a.call('db_query', { connection: 'app', sql: "UPDATE users SET note = 'z'" })).text);
    expect(held).toMatchObject({ status: 'pending_approval', approval_id: 1 });
    const count = () => t.query('app', "SELECT count(*) FROM users WHERE note = 'z'").then((r) => r.json().results[0].rows[0][0]);
    expect(await count()).toBe(0);
    const pending = (await t.app.inject({ url: '/api/db/approvals', headers: AUTH })).json();
    expect(pending).toMatchObject([{ id: 1, conn: 'app', sql: "UPDATE users SET note = 'z'", who: 'owner', conv: conv.id }]);
    const ok = await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH });
    expect(ok.json()).toMatchObject({ status: 'approved', decidedBy: 'owner' });
    expect(ok.json().outcome).toMatch(/^2 row\(s\) affected\nBacked up 2 row\(s\)/);
    const backup = JSON.parse(readFileSync(join(t.cfg.stateDir, 'db-backups', 'app', ok.json().backup), 'utf8'));
    expect(backup).toMatchObject({ connection: 'app', approval: 1, rows: 2, tables: [{ table: 'users', columns: ['id', 'name', 'note'], rows: [[1, 'ann', null], [2, 'bob', 'x']] }] });
    expect(await count()).toBe(2);
    expect(JSON.parse((await a.call('db_approval', { approval_id: 1 })).text)).toMatchObject({ status: 'approved' });
    await until(() => [...t.store.listQueue(conv.id), ...t.store.listTurns(conv.id)].some((x) => x.prompt.includes('approved your write')));
    expect((await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/reject', headers: AUTH })).statusCode).toBe(409);
  });

  it.each(['edit', 'recreate'])('refuses an approval after a connection target changes via %s', async (change) => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: "UPDATE users SET note='wrong target'", who: 'owner', conv: null });
    if (change === 'recreate') await t.app.inject({ method: 'DELETE', url: '/api/db/connections/app', headers: AUTH });
    const other = sampleDb();
    await t.put('app', { agent: 'approve', file: other });
    const r = await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/target/);
    for (const file of [t.file, other]) {
      const db = new DatabaseSync(file, { readOnly: true });
      expect(db.prepare("SELECT count(*) AS n FROM users WHERE note='wrong target'").get()!.n).toBe(0);
      db.close();
    }
  });

  it('keeps the requested target when the connection changes while the read-only probe runs', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const target = dbTarget(loadConnections(t.store)[0]!);
    const other = sampleDb();
    const a = await t.agent();
    const probe = vi.spyOn(databases, 'runScript').mockImplementationOnce(async () => {
      await t.put('app', { agent: 'approve', file: other });
      throw new QueryError('attempt to write a readonly database', [], 0, true);
    });
    try {
      expect(JSON.parse((await a.call('db_query', { connection: 'app', sql: 'DELETE FROM users' })).text))
        .toMatchObject({ status: 'pending_approval' });
      expect(readDbApprovals(t.store)[0]!.target).toBe(target);
      expect((await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH })).statusCode).toBe(409);
      for (const file of [t.file, other]) {
        const db = new DatabaseSync(file, { readOnly: true });
        expect(db.prepare('SELECT count(*) AS n FROM users').get()!.n).toBe(2);
        db.close();
      }
    } finally { probe.mockRestore(); }
  });

  it('keeps an approved SQLite write unknown when its acknowledgement is lost after commit', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const conv = t.store.createConversation(t.store.createProject('proj', t.root).id);
    const agent = await t.agent('owner', conv.id);
    const sql = "UPDATE users SET note = coalesce(note, '') || 'x' WHERE id = 1";
    expect(JSON.parse((await agent.call('db_query', { connection: 'app', sql })).text)).toMatchObject({ status: 'pending_approval', approval_id: 1 });
    vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
    const decide = (verb: string) => t.app.inject({ method: 'POST', url: '/api/db/approvals/1/' + verb, headers: AUTH });
    const run = databases.runScript;
    let committed = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(databases, 'runScript').mockImplementationOnce(async (...args) => {
      await run(...args);
      committed = true;
      await gate;
      throw new QueryError('worker disconnected', [], 0, false, true);
    });
    const decision = decide('approve').then(response => response.json());
    try {
      await until(() => committed);
      expect(readDbApprovals(t.store)[0]?.status).toBe('executing');
      expect((await decide('approve')).statusCode).toBe(409);
      release();
      const result = await decision;
      expect(result).toMatchObject({ status: 'unknown', backup: expect.any(String), outcome: expect.stringMatching(/unknown/i) });
      expect(readDbApprovals(t.store)[0]).toMatchObject(result);
      const [notice] = t.store.listQueue(conv.id);
      for (const message of [result.outcome, notice?.prompt]) {
        expect(message).toMatch(/(?:verify|check) the database/i);
        expect(message).toMatch(/do not (?:rerun|replay|retry|run).*write/i);
        expect(message).not.toMatch(/failed|committed|and it ran/i);
      }
      const log = (await t.app.inject({ url: '/api/db/connections/app/log', headers: AUTH })).json();
      expect(log).toMatchObject([{ ok: null, approvalStatus: 'unknown', backup: result.backup }, { ok: null, approvalStatus: 'pending' }]);
      recoverDbApprovals(t.store);
      expect(JSON.parse((await agent.call('db_approval', { approval_id: 1 })).text)).toMatchObject({ status: 'unknown', outcome: result.outcome });
      for (const verb of ['approve', 'reject']) expect((await decide(verb)).statusCode).toBe(409);
      expect((await decide('dismiss')).json()).toMatchObject({ status: 'dismissed', outcome: result.outcome });
      expect((await decide('approve')).statusCode).toBe(409);
      expect(spy).toHaveBeenCalledTimes(1);
      const db = new DatabaseSync(t.file, { readOnly: true });
      try { expect(db.prepare('SELECT note FROM users WHERE id=1').get()?.note).toBe('x'); } finally { db.close(); }
    } finally { release(); await decision; spy.mockRestore(); }
  });

  it.each(['log', 'enqueue', 'kick', 'failed SQL'] as const)('recovers the database approval result after a fault in %s without replay', async (fault) => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const conv = t.store.createConversation(t.store.createProject('proj', t.root).id);
    const insert = "INSERT INTO users (name) VALUES ('cy')";
    const sql = fault === 'failed SQL' ? insert + '; INSERT INTO missing_table VALUES (1)' : insert;
    createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql, who: 'owner', conv: conv.id });
    const kick = vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {
      if (fault === 'kick') throw Error('kick unavailable');
    });
    if (fault === 'enqueue' || fault === 'failed SQL') {
      const enqueue = t.store.enqueue.bind(t.store);
      vi.spyOn(t.store, 'enqueue').mockImplementation((...args) => {
        enqueue(...args);
        throw Error('enqueue interrupted');
      });
    }
    if (fault === 'log') {
      const set = t.store.setKv.bind(t.store);
      vi.spyOn(t.store, 'setKv').mockImplementation((key, value) => {
        if (key === 'db_log:app') throw Error('log unavailable');
        set(key, value);
      });
    }
    const approve = () => t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH });
    const expected = fault === 'failed SQL'
      ? { status: 'failed', outcome: expect.stringContaining('missing_table') }
      : { status: 'approved', outcome: '1 row(s) affected' };
    const response = await approve();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(expected);
    if (fault === 'failed SQL') {
      const [entry] = (await t.app.inject({ url: '/api/db/connections/app/log', headers: AUTH })).json();
      expect(entry).toMatchObject({ ok: false, error: expect.stringContaining('missing_table') });
    }
    expect((await approve()).statusCode).toBe(409);
    expect(t.store.listQueue(conv.id)).toHaveLength(['log', 'kick'].includes(fault) ? 1 : 0);
    if (fault === 'log') expect(kick).toHaveBeenCalledWith(conv.id);

    const snapshot = join(t.base, 'restart.db');
    t.store.db.prepare('VACUUM INTO ?').run(snapshot);
    const restarted = new Store(snapshot);
    try {
      recoverDbApprovals(restarted);
      recoverDbApprovals(restarted);
      expect(readDbApprovals(restarted)[0]).toMatchObject(expected);
      expect(restarted.listQueue(conv.id)).toMatchObject([{ prompt: expect.stringContaining(
        fault === 'failed SQL' ? 'missing_table' : '1 row(s) affected'), on_behalf: 'owner' }]);
      expect(restarted.resetRunning()).toContain(conv.id);
    } finally { restarted.db.close(); }
    expect((await t.query('app', "SELECT count(*) FROM users WHERE name='cy'")).json().results[0].rows).toEqual([[1]]);
  });

  it('retries an interrupted notification while the server is running', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const conv = t.store.createConversation(t.store.createProject('proj', t.root).id);
    createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: "INSERT INTO users (name) VALUES ('cy')", who: 'owner', conv: conv.id });
    vi.spyOn(t.store, 'enqueue').mockImplementationOnce(() => { throw Error('temporary queue failure'); });
    const kick = vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {})
      .mockImplementationOnce(() => { throw Error('temporary dispatcher failure'); });
    expect((await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH })).json().status).toBe('approved');
    await until(() => kick.mock.calls.filter(([id]) => id === conv.id).length === 2);
    expect(t.store.listQueue(conv.id)).toMatchObject([{ prompt: expect.stringContaining('1 row(s) affected') }]);
    expect((await t.query('app', "SELECT count(*) FROM users WHERE name='cy'")).json().results[0].rows).toEqual([[1]]);
  });

  it('starts with corrupt approval storage, preserves it across HTTP and MCP requests, and resumes after repair', async () => {
    const store = new Store();
    const original = '  ["private-sql-fixture", BROKEN';
    store.setKv('db_approvals', original);
    const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const t = await boot(store);
      expect(diagnostic.mock.calls.flat().join(' ')).toMatch(/db_approvals/);
      expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private-sql-fixture');
      expect(store.getKv('db_approvals')).toBe(original);
      await t.put('app', { agent: 'approve' });
      const agent = await t.agent();
      const list = () => t.app.inject({ url: '/api/db/approvals', headers: AUTH });
      const decide = (verb: string) => t.app.inject({ method: 'POST', url: '/api/db/approvals/7/' + verb, headers: AUTH });
      const insert = () => agent.call('db_query', { connection: 'app', sql: "INSERT INTO users (name) VALUES ('cy')" });
      for (const raw of [original, '{"private-sql-fixture":[]}', '[{"status":"pending","id":7}]']) {
        store.setKv('db_approvals', raw);
        for (const res of [await list(), await decide('approve'), await decide('reject'), await decide('dismiss')]) {
          expect(res.statusCode).toBe(503);
          expect(res.body).toMatch(/approval.*unavailable/i);
          expect(res.body).not.toContain('private-sql-fixture');
        }
        for (const result of [await insert(), await agent.call('db_approval', { approval_id: 7 })]) {
          expect(result.isError).toBe(true);
          expect(result.text).toMatch(/approval.*unavailable/i);
          expect(result.text).not.toContain('private-sql-fixture');
        }
        expect(store.getKv('db_approvals')).toBe(raw);
      }
      expect(JSON.parse((await agent.call('db_query', { connection: 'app', sql: 'SELECT count(*) FROM users' })).text).results[0].rows).toEqual([[2]]);

      const interrupted = { id: 7, conn: 'app', sql: 'DELETE FROM users', status: 'executing', conv: null, who: 'owner', at: 1 };
      store.setKv('db_approvals', JSON.stringify([interrupted]));
      expect(JSON.parse((await agent.call('db_approval', { approval_id: 7 })).text)).toMatchObject({ status: 'unknown' });
      expect((await decide('approve')).statusCode).toBe(409);
      expect(JSON.parse((await insert()).text)).toMatchObject({ status: 'pending_approval', approval_id: 8 });
      expect((await list()).json().map((a: { id: number }) => a.id)).toEqual([8, 7]);
      expect((await t.query('app', 'SELECT count(*) FROM users')).json().results[0].rows).toEqual([[2]]);
    } finally { diagnostic.mockRestore(); }
  });

  it('delivers a terminal notification after startup storage is repaired without an approval request', async () => {
    const store = new Store();
    store.setKv('db_approvals', '{');
    const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const t = await boot(store);
      const conv = store.createConversation(store.createProject('proj', t.root).id);
      const kick = vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
      const receipt = '1 row(s) affected';
      const approval = { id: 1, conn: 'app', sql: 'DELETE FROM users', status: 'approved', at: 1, who: 'owner', conv: conv.id, outcome: receipt };
      store.setKv('db_approvals', JSON.stringify([{ ...approval, pendingNotification: receipt }]));
      await until(() => kick.mock.calls.some(([id]) => id === conv.id), 12_000);
      expect(readDbApprovals(store)).toEqual([approval]);
      expect(store.listQueue(conv.id)).toMatchObject([{ prompt: receipt }]);
    } finally { diagnostic.mockRestore(); }
  });

  it('persists executing before writes, recovers an interrupted approval and refuses its replay', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const a = createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: "UPDATE users SET note='done'", who: 'owner', conv: null });
    const set = t.store.setKv.bind(t.store);
    let durableBeforeWrite = false;
    const spy = vi.spyOn(t.store, 'setKv').mockImplementation((key, value) => {
      set(key, value);
      if (key === 'db_approvals' && readDbApprovals(t.store)[0]?.status === 'executing') {
        const db = new DatabaseSync(t.file, { readOnly: true });
        durableBeforeWrite = db.prepare("SELECT count(*) AS n FROM users WHERE note='done'").get()!.n === 0;
        db.close();
      }
    });
    expect((await t.app.inject({ method: 'POST', url: `/api/db/approvals/${a.id}/approve`, headers: AUTH })).json().status).toBe('approved');
    expect(durableBeforeWrite).toBe(true);
    spy.mockRestore();
    const interrupted = readDbApprovals(t.store);
    interrupted[0]!.status = 'executing';
    t.store.setKv('db_approvals', JSON.stringify(interrupted));
    recoverDbApprovals(t.store);
    expect((await t.app.inject({ url: '/api/db/approvals', headers: AUTH })).json()[0]).toMatchObject({ status: 'unknown', outcome: expect.stringContaining('Check the database') });
    for (const verb of ['approve', 'reject']) expect((await t.app.inject({ method: 'POST', url: `/api/db/approvals/${a.id}/${verb}`, headers: AUTH })).statusCode).toBe(409);
  });

  it('dismisses an unknown database approval without replaying it or losing its outcome', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const a = createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: 'DELETE FROM users', who: 'owner', conv: null, backup: 'interrupted.json' });
    t.store.setKv('db_approvals', JSON.stringify([{ ...a, status: 'executing' }]));
    recoverDbApprovals(t.store);
    const unknown = readDbApprovals(t.store)[0]!;
    // Closing an uncertain request must still work when agent execution has since been disabled.
    await t.put('app', { agent: 'off' });
    const r = await t.app.inject({ method: 'POST', url: `/api/db/approvals/${a.id}/dismiss`, headers: AUTH });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ...unknown, status: 'dismissed', decidedBy: 'owner', decidedAt: expect.any(Number) });
    recoverDbApprovals(t.store);
    expect((await t.app.inject({ url: '/api/db/approvals', headers: AUTH })).json()).toEqual([]);
    expect((await t.app.inject({ url: '/api/db/approvals?status=dismissed', headers: AUTH })).json()).toEqual([r.json()]);
    for (const verb of ['approve', 'reject', 'dismiss']) {
      expect((await t.app.inject({ method: 'POST', url: `/api/db/approvals/${a.id}/${verb}`, headers: AUTH })).statusCode).toBe(409);
    }
    const db = new DatabaseSync(t.file, { readOnly: true });
    try { expect(db.prepare('SELECT count(*) AS n FROM users').get()!.n).toBe(2); } finally { db.close(); }
  });

  it('preserves an undelivered unknown outcome when the approval is dismissed', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const conv = t.store.createConversation(t.store.createProject('proj', t.root).id);
    const a = createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: 'DELETE FROM users', who: 'owner', conv: conv.id });
    const receipt = 'The write outcome is unknown. Verify the database. Do not replay this write.';
    t.store.setKv('db_approvals', JSON.stringify([{ ...a, status: 'unknown', outcome: receipt, pendingNotification: receipt }]));
    vi.spyOn(t.dispatcher, 'kick').mockImplementation(() => {});
    expect((await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/dismiss', headers: AUTH })).json()).toMatchObject({ status: 'dismissed', outcome: receipt });
    recoverDbApprovals(t.store);
    const messages = t.store.listQueue(conv.id).map(item => item.prompt).join('\n');
    expect(messages.split(receipt)).toHaveLength(2);
    expect(messages).toContain('dismissed');
  });

  it('allows only someone who may open the connection to dismiss an unknown database approval', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve', access: 'owner' });
    const a = createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: 'DELETE FROM users', who: 'owner', conv: null });
    const dismiss = (headers = AUTH) => t.app.inject({ method: 'POST', url: `/api/db/approvals/${a.id}/dismiss`, headers });
    for (const status of ['pending', 'executing', 'approved', 'rejected', 'failed']) {
      t.store.setKv('db_approvals', JSON.stringify([{ ...a, status }]));
      expect((await dismiss()).statusCode).toBe(409);
      expect(readDbApprovals(t.store)[0]!.status).toBe(status);
    }
    t.store.setKv('db_approvals', JSON.stringify([{ ...a, status: 'unknown' }]));
    const user = await mkUser(t, 'devi');
    expect((await dismiss(bearer(user.token))).statusCode).toBe(404);
    expect(readDbApprovals(t.store)[0]!.status).toBe('unknown');
    expect((await dismiss()).statusCode).toBe(200);
  });

  it('requires a new approval for legacy requests without a recorded target', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const a = createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!), sql: 'DELETE FROM users', who: 'owner', conv: null });
    delete a.target;
    t.store.setKv('db_approvals', JSON.stringify([a]));
    expect((await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH })).statusCode).toBe(409);
  });

  it('refuses a database override whose connection no longer allows it', async () => {
    const t = await boot();
    const connection = { driver: 'postgres', host: 'db.invalid', port: 5432, database: 'main', agent: 'approve', allDatabases: true };
    expect((await t.put('app', connection)).statusCode).toBe(200);
    createDbApproval(t.store, { conn: 'app', target: dbTarget(loadConnections(t.store)[0]!, 'other'), database: 'other', sql: 'DELETE FROM users', who: 'owner', conv: null });
    expect((await t.put('app', { ...connection, allDatabases: false })).statusCode).toBe(200);
    const result = await t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH });
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toMatch(/target/);
  });

  it('runs an approved write once when approved twice at the same time, and keeps the approvals that wait', async () => {
    const t = await boot();
    await t.put('app', { agent: 'approve' });
    const a = await t.agent();
    await a.call('db_query', { connection: 'app', sql: "INSERT INTO users (name) VALUES ('cy')" });
    await a.call('db_query', { connection: 'app', sql: "INSERT INTO users (name) VALUES ('dee')" });
    const approve = () => t.app.inject({ method: 'POST', url: '/api/db/approvals/1/approve', headers: AUTH });
    const codes = (await Promise.all([approve(), approve()])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    expect((await t.query('app', "SELECT count(*) FROM users WHERE name = 'cy'")).json().results[0].rows).toEqual([[1]]);
    const pending = (await t.app.inject({ url: '/api/db/approvals', headers: AUTH })).json();
    expect(pending.map((x: { id: number }) => x.id)).toEqual([2]);
  });

  it('refuses an agent\'s write without WHERE on a read-write connection, and flags it on an approval card', async () => {
    const t = await boot();
    await t.put('app', { agent: 'read-write' });
    const r = await (await t.agent()).call('db_query', { connection: 'app', sql: 'DELETE FROM users' });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/DELETE on users without WHERE/);
    expect((await (await t.agent()).call('db_query', { connection: 'app', sql: 'DELETE FROM users WHERE true' })).isError).toBe(false);
    await t.put('app', { agent: 'approve' });
    await (await t.agent()).call('db_query', { connection: 'app', sql: "UPDATE users SET note = 'z'" });
    const [a] = (await t.app.inject({ url: '/api/db/approvals', headers: AUTH })).json();
    expect(a.unsafe).toEqual(['UPDATE on users without WHERE']);
  });

  it('refuses statements that reach past the tables even on a read-write connection', async () => {
    const t = await boot();
    await t.put('app', { agent: 'read-write' });
    const r = await (await t.agent()).call('db_query', { connection: 'app', sql: "ATTACH DATABASE '/tmp/other.db' AS o" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/refused for agents/);
  });

  it('backs up what an agent\'s write changes before it runs, and runs nothing when the backup fails', async () => {
    const t = await boot();
    await t.put('app', { agent: 'read-write' });
    const a = await t.agent();
    const r = JSON.parse((await a.call('db_query', { connection: 'app', sql: "UPDATE users SET note = 'y' WHERE name = 'bob'; DELETE FROM users WHERE id = 1" })).text);
    expect(r.backup).toMatch(/^Backed up 2 row\(s\)/);
    const [entry] = (await t.app.inject({ url: '/api/db/connections/app/log', headers: AUTH })).json();
    expect(entry).toMatchObject({ ok: true, backupRows: 2 });
    const file = await t.app.inject({ url: `/api/db/connections/app/backups/${entry.backup}`, headers: AUTH });
    expect(file.json().tables).toMatchObject([{ table: 'users', rows: [[2, 'bob', 'x']] }, { table: 'users', rows: [[1, 'ann', null]] }]);
    expect((await t.app.inject({ url: '/api/db/connections/app/backups/..%2F..%2Flzvr.db', headers: AUTH })).statusCode).toBe(404);
    const listed = (await t.app.inject({ url: '/api/db/connections/app/backups', headers: AUTH })).json();
    expect(listed).toMatchObject([{ file: entry.backup, who: 'owner', rows: 2, tables: ['users'] }]);
    // An insert changes nothing that was there: no backup.
    expect(JSON.parse((await a.call('db_query', { connection: 'app', sql: "INSERT INTO users (name) VALUES ('cy')" })).text).backup).toBeUndefined();
    expect(readdirSync(join(t.cfg.stateDir, 'db-backups', 'app')).filter((f) => f !== 'index.json')).toHaveLength(1);
    // The backup's read fails (no such column), so the write does not run.
    const bad = await a.call('db_query', { connection: 'app', sql: "UPDATE users SET note = 'q' WHERE nope = 1" });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.text).toMatch(/backup of what this changes failed, so nothing ran/);
  });

  it('lets an agent write on a read-write connection', async () => {
    const t = await boot();
    await t.put('app', { agent: 'read-write' });
    const r = await (await t.agent()).call('db_query', { connection: 'app', sql: "INSERT INTO users (name) VALUES ('cy')" });
    expect(JSON.parse(r.text).results[0].affected).toBe(1);
  });

  it('hides a connection from an agent working for someone who may not open it', async () => {
    const t = await boot();
    await t.put('own', { agent: 'read-only', access: 'owner' });
    await mkUser(t, 'dana');
    expect(await (await t.agent('dana')).tools()).not.toContain('db_query');
    expect(await (await t.agent('owner')).tools()).toContain('db_query');
  });
});
