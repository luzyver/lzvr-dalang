import { randomBytes } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import Fastify from 'fastify';
import { z } from 'zod';
import { dbTarget, logDbQuery } from './database-routes.js';
import { agentRefusal, agentSchema, type Driver, isNoSql, loadConnections, multiDatabase, onDatabase, runScript } from './databases.js';
import type { Store, WorkspaceDbSource } from './store.js';
import { canAccess } from './util.js';

export function cleanAnswer(answer: string) {
  return answer
    .replace(/\b(?:Bearer\s+|dw[marsq]_|vwb_|vw_turn_|gh[pousr]_|github_pat_|glpat-|pk_|sk-|eyJ[\w-]+\.)[\w.+/=-]+/gi, '[redacted]')
    .replace(/(\b(?:authorization|(?:access_|refresh_)?token|api[_-]?key|password|secret)\b["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]');
}

function connections(store: Store, user: string) {
  const viewer = user === 'owner' ? { id: null, name: 'owner' } : store.getUser(user);
  if (!viewer) return [];
  return loadConnections(store).filter(c => !isNoSql(c.driver) && c.agent !== 'off' && canAccess(viewer, c.access));
}

export function canReadSources(store: Store, user: string, sources: WorkspaceDbSource[]) {
  if (!sources.length) return true;
  const dbs = connections(store, user);
  try {
    return sources.every(s => dbs.some(c => c.id === s.id && dbTarget(c, s.database) === s.target));
  } catch {
    // A PostgreSQL connection may no longer allow the selected database.
    return false;
  }
}

// A conservative SELECT subset in addition to the driver's read-only transaction.
// Unrecognized tokens, executable comments, escapes, nested writes and arbitrary function calls fail closed.
const functions = new Set('count sum avg min max round abs coalesce nullif lower upper length trim date year month day now'.split(' '));
const groups = new Set('in and or not where on having select exists from as'.split(' '));
const forbidden = /^(?:into|outfile|dumpfile|for|lock|with|insert|update|delete|replace|merge|create|drop|alter|truncate|call|execute|set|next|nextval|procedure|attach|detach|pragma|collate)$/i;
const credential = /password|passwd|secret|token|api_?key|authorization|credential/i;

export function workspaceSelect(sql: string, driver: Driver) {
  const statement = sql.trim().replace(/;$/, '');
  if (isNoSql(driver) || !/^select\b/i.test(statement) || /--|\/\*|\*\/|\\/.test(statement)) return false;
  const lexer = /\s+|'(?:[^'\\]|'')*'|"[a-z_]\w*"|`[a-z_]\w*`|[a-z_]\w*|\d+|[(),.*=<>!+%/-]/iy;
  const tokens: string[] = [];
  while (lexer.lastIndex < statement.length) {
    const raw = lexer.exec(statement)?.[0];
    if (!raw) return false;
    if (!raw.trim()) continue;
    const word = raw.toLowerCase();
    const prev = tokens.at(-1);
    if (!word.startsWith("'") && (forbidden.test(word) || credential.test(word))) return false;
    if (word === '(' && prev && /^[a-z_"`]/.test(prev) &&
        (tokens.at(-2) === '.' || (!functions.has(prev) && !groups.has(prev)))) return false;
    if (word === '*' && !(prev === '(' && tokens.at(-2) === 'count')) return false;
    tokens.push(word);
  }
  return tokens.length > 1 && !agentRefusal(statement, driver, true);
}

const name = z.string().min(1).max(128).regex(/^[\w.-]+$/);
const target = { connection: name, database: name.optional() };
const list = z.strictObject({});
const schema = z.strictObject({ ...target, schema: name.optional(), table: name.optional() });
const query = z.strictObject({ ...target, sql: z.string().min(1).max(4096), limit: z.int().min(1).max(100).optional() });
function tool(name: string, description: string, input: z.ZodType): Tool {
  return { name, description, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.toJSONSchema(input, { target: 'draft-7' }) as Tool['inputSchema'] };
}
const tools = [
  tool('db_list_connections', 'SQL connections available for reading.', list),
  tool('db_schema', 'Tables, views and columns, optionally filtered by schema and table name.', schema),
  tool('db_query', 'One read-only SELECT with named columns or aggregates, including COUNT(*). Up to 100 rows.', query),
];
const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
function result(data: unknown) {
  const text = JSON.stringify(data, (_, value) => typeof value === 'string' ? cleanAnswer(value) : value);
  if (Buffer.byteLength(text) > 64 * 1024) return fail('Result too large. Narrow the schema, columns or row limit.');
  return { content: [{ type: 'text' as const, text }] };
}

/** One loopback listener per isolated worker. Its bearer has no authority on the panel or the chat MCP. */
export async function openQueryDatabase(store: Store, user: string, authorized: () => boolean, lifetime: AbortSignal, signal = lifetime) {
  const current = () => !signal.aborted && authorized();
  if (!current() || !connections(store, user).length) return;
  const app = Fastify({ bodyLimit: 32 * 1024, forceCloseConnections: true });
  const token = 'dwq_' + randomBytes(32).toString('base64url');
  const sources: WorkspaceDbSource[] = [];
  function remember(source: WorkspaceDbSource) {
    if (!sources.some(s => s.id === source.id && s.database === source.database && s.target === source.target)) sources.push(source);
  }
  const timeoutMs = 10_000;
  let remaining = 20;
  async function call(name: string, args: unknown) {
    if (!current()) return fail('Access expired.');
    const dbs = connections(store, user);
    if (name === 'db_list_connections' && list.safeParse(args).success) {
      // The model can answer from the directory alone, without a schema lookup or SELECT.
      for (const c of dbs) remember({ id: c.id, target: dbTarget(c) });
      return result(dbs.map(c => ({ id: c.id, label: c.label, engine: c.driver, access: 'read-only',
        database: c.driver === 'sqlite' ? undefined : c.database, allDatabases: multiDatabase(c) })));
    }
    const input = name === 'db_schema' ? schema.safeParse(args) : name === 'db_query' ? query.safeParse(args) : null;
    if (!input?.success) return fail('Unknown tool or invalid arguments.');
    const a = input.data;
    const c = dbs.find(db => db.id === a.connection);
    if (!c) return fail('Connection unavailable.');
    const db = onDatabase(c, a.database);
    const source = { id: c.id, database: a.database, target: dbTarget(db) };
    const send = (data: unknown) => {
      if (!current() || !canReadSources(store, user, [source])) return fail('Access expired.');
      return result(data);
    };
    if ('sql' in a && !workspaceSelect(a.sql, db.driver)) return fail('Only a single simple SELECT with named columns or aggregates is allowed.');
    if (--remaining < 0) return fail('Read limit reached.');
    // Register before dispatch so a connection change can cancel even the first read.
    remember(source);
    const at = Date.now();
    const who = user === 'owner' ? 'owner' : store.getUser(user)!.name;
    let rows = 0, ok = false;
    try {
      if (!('sql' in a)) {
        const info = await agentSchema(db, timeoutMs, a.schema, a.table, signal);
        signal.throwIfAborted();
        ok = true;
        return send(info);
      }
      const [r] = await runScript(db, a.sql, { readOnly: true, timeoutMs, maxCell: 1000, limit: a.limit ?? 50, signal });
      signal.throwIfAborted();
      if (!r || r.columns.some(col => credential.test(col.name))) return fail('Columns unavailable.');
      rows = r.rows.length;
      ok = true;
      return send({ results: [{ columns: r.columns.map(col => col.name), rows: r.rows, truncated: r.truncated }] });
    } finally {
      // Keep timings and attribution without retaining prompts, SQL literals or database errors.
      const error = !signal.aborted ? 'failed' : signal.reason?.name === 'TimeoutError' ? 'timed out' : 'cancelled';
      logDbQuery(store, c.id, { at, who: cleanAnswer(who), conv: null, sql: 'sql' in a ? 'SELECT (Workspace)' : 'Schema (Workspace)',
        ok, rows, ms: Date.now() - at, ...(!ok && { error }) });
    }
  }
  app.post('/', async (req, reply) => {
    if (req.headers.authorization !== 'Bearer ' + token || lifetime.aborted || !authorized()) return reply.code(401).send();
    const server = new Server({ name: 'dalang-query', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try { return await call(params.name, params.arguments ?? {}); }
      catch { return fail('Database read failed. Check the connection, schema and column names.'); }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const close = () => { void app.close(); };
  if (lifetime.aborted) close();
  else lifetime.addEventListener('abort', close, { once: true });
  return { access: { url, token }, sources };
}
