import { DatabaseSync } from 'node:sqlite';

export function sqliteOpen(file: string, readOnly: boolean, timeoutMs: number): DatabaseSync {
  if (!file) throw new Error('no database file set');
  return new DatabaseSync(file, { readOnly, timeout: Math.min(timeoutMs, 10_000) });
}
