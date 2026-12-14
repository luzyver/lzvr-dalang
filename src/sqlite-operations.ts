import type { DatabaseSync } from 'node:sqlite';
import type { SchemaInfo } from './databases.js';

type EditStatement = { sql: string; params: (string | null)[]; one: boolean };
export type SqliteOperation = { file: string; timeoutMs: number } & (
  | { mode: 'edit'; statements: EditStatement[] }
  | { mode: 'schema'; only?: string; maxTables: number; inlineColumns: number }
  | { mode: 'ddl'; name: string }
);

export function checkEditCount(one: boolean, index: number, count: number): void {
  if (one && count !== 1) throw new Error(`change ${index + 1} matched ${count} rows instead of 1, so nothing was saved (was the row changed or deleted meanwhile?)`);
}

function editRows(db: DatabaseSync, statements: EditStatement[]): number {
  db.exec('BEGIN');
  try {
    let total = 0;
    for (const [i, s] of statements.entries()) {
      const count = Number(db.prepare(s.sql).run(...s.params).changes);
      checkEditCount(s.one, i, count);
      total += count;
    }
    db.exec('COMMIT');
    return total;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
    throw e;
  }
}

export function executeOperation(db: DatabaseSync, job: SqliteOperation): number | string | SchemaInfo {
  if (job.mode === 'edit') return editRows(db, job.statements);
  if (job.mode === 'ddl') {
    const rows = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type = 'table' DESC, type = 'view' DESC, name").all(job.name) as { sql: string }[];
    if (!rows.length) throw new Error(`no such table: ${job.name}`);
    return `${rows.map((r) => r.sql.trim()).join(';\n\n')};\n`;
  }
  if (job.only && job.only !== 'main') return { schemas: [] };
  const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ?").all(job.maxTables) as { name: string; type: string }[];
  const loaded = !!job.only || tables.length <= job.inlineColumns;
  return { schemas: [{ name: 'main', loaded, tables: tables.map((t) => ({
    name: t.name, kind: t.type === 'view' ? 'view' : 'table',
    columns: loaded ? (db.prepare(`PRAGMA table_info(${JSON.stringify(t.name)})`).all() as { name: string; type: string; notnull: number; pk: number }[])
      .map((col) => ({ name: col.name, type: col.type || '', nullable: !col.notnull, pk: col.pk > 0 })) : [],
  })) }] };
}
