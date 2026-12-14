// A disposable gateway using the real query subprocess with a writer blocked at COMMIT.
import { runSqlite } from '../../src/sqlite-process.ts';

process.once('message', (message) => { if (message === 'shutdown') process.exit(0); });
await runSqlite({
  mode: 'edit', file: process.argv[2], timeoutMs: 60_000,
  statements: [
    { sql: 'PRAGMA busy_timeout = 10000', params: [], one: false },
    { sql: 'INSERT INTO entries VALUES (1)', params: [], one: false },
  ],
});
