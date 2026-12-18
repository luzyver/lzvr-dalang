import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.js';

function fresh() {
  const store = new Store();
  const project = store.createProject('p', '/w/p');
  const conv = store.createConversation(project.id);
  return { store, project, conv };
}

describe('Store', () => {
  it('keeps existing projects on initials and persists a chosen icon across restarts', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-project-')), 'state.db');
    const old = new Store(file);
    const project = old.createProject('Client', '/workspace/client', 'read-only', 'owner', ['member']);
    old.db.exec('ALTER TABLE projects DROP COLUMN icon');
    old.db.close();
    const upgraded = new Store(file);
    try {
      expect(upgraded.getProject(project.id)).toEqual({ ...project, icon: '' });
      upgraded.updateProjectSettings(project, new Uint8Array([1, 2, 3]));
    } finally { upgraded.db.close(); }
    const reopened = new Store(file);
    try {
      expect(reopened.getProject(project.id)).toEqual({ ...project, icon: expect.stringMatching(/^ico-/) });
      expect(reopened.projectIcon(project.id)).toEqual(new Uint8Array([1, 2, 3]));
      reopened.deleteProject(project.id);
      expect(reopened.projectIcon(project.id)).toBeNull();
    }
    finally { reopened.db.close(); }
  });

  it('never promotes a schedule match from an earlier upgrade into a personal sender ID', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-staged-')), 'state.db');
    const old = new Store(file);
    const conv = old.createConversation(old.createProject('shared', '/workspace').id);
    const original = old.createUser('reader', 'first');
    old.enqueue(conv.id, 'same text', [], original.name);
    old.popQueue(conv.id);
    old.enqueue(conv.id, 'same text', [], original.name);
    old.deleteUser(original.id);
    const other = old.createUser('reader', 'second');
    old.createSchedule(conv.id, { createdBy: other.name, enabled: true, nextRunAt: 42, cron: '@hourly', prompt: 'same text' });
    old.db.exec('ALTER TABLE queue DROP COLUMN schedule_creator; ALTER TABLE running_items DROP COLUMN schedule_creator');
    old.db.close();

    // Run the previous schedule migration, then simulate upgrading from that version.
    const interim = new Store(file);
    expect(interim.listQueue(conv.id)[0]?.schedule_creator).toBe(other.id);
    interim.db.exec('ALTER TABLE queue DROP COLUMN author_key; ALTER TABLE running_items DROP COLUMN author_key');
    interim.db.close();
    const upgraded = new Store(file);
    try {
      upgraded.resetRunning();
      expect(upgraded.popQueue(conv.id)).toMatchObject({ resume: true, author_key: '' });
      expect(upgraded.popQueue(conv.id)).toMatchObject({ author_key: '' });
    } finally { upgraded.db.close(); }
  });

  it('does not infer personal credentials from names in legacy queued and interrupted prompts', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-queue-')), 'state.db');
    const old = new Store(file);
    const conv = old.createConversation(old.createProject('shared', '/workspace').id);
    old.createUser('reader', 'token');
    old.enqueue(conv.id, 'running', [], 'reader');
    old.popQueue(conv.id);
    old.enqueue(conv.id, 'waiting', [], 'reader');
    old.db.exec('ALTER TABLE queue DROP COLUMN author_key; ALTER TABLE running_items DROP COLUMN author_key');
    old.db.close();
    const upgraded = new Store(file);
    try {
      upgraded.resetRunning();
      expect(upgraded.popQueue(conv.id)).toMatchObject({ prompt: 'running', resume: true, author_key: '' });
      expect(upgraded.popQueue(conv.id)).toMatchObject({ prompt: 'waiting', author_key: '' });
    } finally { upgraded.db.close(); }
  });

  it('binds old schedules and their waiting prompts when opening an existing store', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-schedules-')), 'state.db');
    const old = new Store(file);
    const project = old.createProject('shared', '/workspace');
    const conv = old.createConversation(project.id);
    const user = old.createUser('reader', 'token');
    old.db.prepare("UPDATE users SET created_at='2020-01-01' WHERE id=?").run(user.id);
    const schedule = old.createSchedule(conv.id, { createdBy: user.name, enabled: true, nextRunAt: 42, cron: '@hourly', prompt: 'read' });
    old.enqueue(conv.id, 'read', [], user.name);
    old.db.exec('ALTER TABLE schedules DROP COLUMN creator_key; ALTER TABLE queue DROP COLUMN schedule_creator; ALTER TABLE running_items DROP COLUMN schedule_creator');
    old.db.close();

    const upgraded = new Store(file);
    try {
      expect(upgraded.getSchedule(schedule.id)?.creator_key).toBe(user.id);
      upgraded.setProjectAccess(project.id, 'owner', []);
      expect(upgraded.popQueue(conv.id)).toBeNull();
    } finally { upgraded.db.close(); }
  });

  it('keeps context samples separate from usage and invalidates them on compaction or backend/session switches', () => {
    const { store, conv } = fresh();
    const turn = store.startTurn(conv.id, 'task');
    store.setThread(conv.id, 'session-a');
    const sample = (threadId: string, tokens: number) => store.addEvent(turn, 'context.usage', JSON.stringify({ type: 'context.usage', backend: 'codex', thread_id: threadId, tokens, window: 200_000 }));
    sample('session-a', 120_000);
    expect(store.contextUsage(conv.id)).toEqual({ tokens: 120_000, window: 200_000 });
    store.addEvent(turn, 'context.compacted', JSON.stringify({ type: 'context.compacted', thread_id: 'session-a', native_id: 'boundary-1' }));
    expect(store.contextUsage(conv.id)).toBeNull();
    expect(store.hasContextCompaction(conv.id, 'session-a', 'boundary-1')).toBe(true);
    sample('session-a', 12_000);
    expect(store.contextUsage(conv.id)?.tokens).toBe(12_000);
    store.setThread(conv.id, 'session-b');
    expect(store.contextUsage(conv.id)).toBeNull();
    sample('session-b', 14_000);
    store.setBackend(conv.id, 'claude');
    expect(store.contextUsage(conv.id)).toBeNull();
  });

  it('creates, lists and deletes projects (cascading to conversations)', () => {
    const { store, project, conv } = fresh();
    expect(store.listProjects().map((p) => p.id)).toEqual([project.id]);
    expect(project.sandbox).toBe('workspace-write');
    expect(store.getConversation(conv.id)?.status).toBe('idle');
    store.setReview(conv.id, { request: 'x', base: 'b', rounds: 0, reviewer: '' });
    expect(store.deleteProject(project.id)).toBe(true);
    expect(store.getConversation(conv.id)).toBeNull();
    expect(store.getKv(`review:${conv.id}`)).toBeNull(); // its chats' review state goes with them
    expect(store.deleteProject(project.id)).toBe(false);
  });

  it('gives legacy drafts one fresh inactivity window and leaves it alone on an identical save or restart', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-drafts-')), 'state.db');
    const old = new Store(file);
    const project = old.createProject('p', '/w/p');
    const chat = old.createConversation(project.id);
    const blank = old.createConversation(project.id);
    old.setDraft(chat.id, 'unfinished');
    old.db.exec('ALTER TABLE conversations DROP COLUMN draft_updated_at');
    old.db.close();
    const migrated = new Store(file);
    expect(migrated.getConversation(chat.id)?.draft_updated_at).toBeTruthy();
    expect(migrated.getConversation(blank.id)?.draft_updated_at).toBeNull();
    const previous = '2020-01-01 00:00:00';
    migrated.db.prepare('UPDATE conversations SET draft_updated_at=? WHERE id=?').run(previous, chat.id);
    migrated.db.close();
    const reopened = new Store(file);
    try {
      reopened.setDraft(chat.id, 'unfinished');
      expect(reopened.getConversation(chat.id)?.draft_updated_at).toBe(previous);
      reopened.setDraft(chat.id, '');
      expect(reopened.getConversation(chat.id)?.draft_updated_at).not.toBe(previous);
    } finally { reopened.db.close(); }
  });

  it('updates thread, status and draft', () => {
    const { store, conv } = fresh();
    store.setThread(conv.id, 't1');
    store.setStatus(conv.id, 'running');
    store.setDraft(conv.id, 'hi');
    expect(store.getConversation(conv.id)).toMatchObject({ thread_id: 't1', status: 'running', draft: 'hi' });
  });

  it('pops the queue in FIFO order and parses attachments', () => {
    const { store, conv } = fresh();
    store.enqueue(conv.id, 'one', ['/a']);
    const second = store.enqueue(conv.id, 'two', []);
    expect(store.listQueue(conv.id).map((q) => q.prompt)).toEqual(['one', 'two']);
    expect(store.popQueue(conv.id)).toMatchObject({ prompt: 'one', attachments: ['/a'] });
    expect(store.deleteQueueItem(second)).toBe(true);
    expect(store.popQueue(conv.id)).toBeNull();
  });

  it('stores turns and returns only newer events for a conversation', () => {
    const { store, conv } = fresh();
    const turn = store.startTurn(conv.id, 'p');
    const e1 = store.addEvent(turn, 'a', '{"type":"a"}');
    const e2 = store.addEvent(turn, 'b', '{"type":"b"}');
    store.endTurn(turn, 'completed', { input_tokens: 1 });
    expect(store.eventsAfter(conv.id, 0).map((e) => e.id)).toEqual([e1, e2]);
    expect(store.eventsAfter(conv.id, e1).map((e) => e.type)).toEqual(['b']);
    expect(store.listTurns(conv.id)[0]).toMatchObject({ status: 'completed', usage: '{"input_tokens":1}' });
  });

  it('keeps users, finds them by token hash, and cascades a delete to their sessions', () => {
    const { store } = fresh();
    const u = store.createUser('budi', 'hash-1', 'Budi@Example.com');
    expect(store.getUser(u.id)).toEqual({ id: u.id, name: 'budi', email: 'budi@example.com', created_at: expect.any(String) });
    expect(store.getUserByTokenHash('hash-1')!.id).toBe(u.id);
    expect(store.getUserByTokenHash('nope')).toBeNull();
    expect(() => store.createUser('budi', 'hash-2')).toThrow(); // unique name
    expect(() => store.createUser('other', 'hash-1')).toThrow(); // unique token

    store.createSession('s1', Date.now() + 60_000, u.id);
    expect(store.getSession('s1', Date.now())).toMatchObject({ user_id: u.id });
    expect(store.listUsers()[0]).toMatchObject({ name: 'budi' });

    store.setUserToken(u.id, 'hash-3'); // rotating drops the old token and every session
    expect(store.getUserByTokenHash('hash-1')).toBeNull();
    expect(store.getUserByTokenHash('hash-3')!.id).toBe(u.id);
    expect(store.getSession('s1', Date.now())).toBeNull();

    store.createSession('s2', Date.now() + 60_000, u.id);
    expect(store.deleteUser(u.id)).toBe(true);
    expect(store.getSession('s2', Date.now())).toBeNull();
    expect(store.deleteUser(u.id)).toBe(false);
  });

  it('adds the user columns to a database created before users existed', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lzvr-mig-')), 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
              CREATE TABLE passkeys (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT);
              INSERT INTO sessions VALUES ('old-session', 99999999999999);
              INSERT INTO passkeys VALUES ('old-pk', x'0102', 1, NULL);`);
    old.close();
    const store = new Store(file);
    expect(store.getSession('old-session', Date.now())).toMatchObject({ user_id: null }); // still valid, as the owner
    // passkey sign-in is gone, and its table with it
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name='passkeys'").get()).toBeUndefined();
  });

  it('drops user roles: a project that was for the owner and admins becomes one shared with those admins by name', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lzvr-roles-')), 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'dev',
                token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
              CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL,
                sandbox TEXT NOT NULL DEFAULT 'workspace-write', access TEXT NOT NULL DEFAULT 'all', members TEXT NOT NULL DEFAULT '[]');
              INSERT INTO users (id,name,role,token_hash) VALUES ('a1','sari','admin','h1'), ('a2','tono','admin','h2'), ('d1','budi','dev','h3');
              INSERT INTO projects (id,name,path,access,members) VALUES
                ('p1','1 admins','/p1','admin','[]'), ('p2','2 admins and a member','/p2','admin','["d1","a2"]'),
                ('p3','3 owner','/p3','owner','["d1"]'), ('p4','4 everyone','/p4','all','[]');`);
    old.close();
    const cols = (s: Store) => (s.db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
    const projects = (s: Store) => s.listProjects().map((p) => [p.id, p.access, p.members]);
    const after = [['p1', 'owner', ['a1', 'a2']], ['p2', 'owner', ['d1', 'a2', 'a1']], ['p3', 'owner', ['d1']], ['p4', 'all', []]];
    const store = new Store(file);
    expect(cols(store)).not.toContain('role');
    expect(projects(store)).toEqual(after);
    expect(store.listUsers().map((u) => u.name).sort()).toEqual(['budi', 'sari', 'tono']); // nobody lost, tokens kept
    expect(store.getUserByTokenHash('h3')!.id).toBe('d1');
    store.db.close();
    // Opening it again changes nothing, and an 'admin' level written without the column to tell who they were is everyone's.
    const again = new Store(file);
    expect(projects(again)).toEqual(after);
    again.db.prepare("UPDATE projects SET access='admin' WHERE id='p3'").run();
    again.db.close();
    expect(new Store(file).getProject('p3')).toMatchObject({ access: 'all', members: ['d1'] });
  });

  it('has indexes for sub-agents, a project\'s chats and a chat\'s queue, and dates old events once only', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lzvr-idx-')), 'i.db');
    const first = new Store(file);
    const indexes = (first.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(['conversations_parent', 'conversations_project', 'queue_conversation']));
    const backfills = () => {
      const run = vi.spyOn(Store.prototype as any, 'run');
      try { new Store(file); return run.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE events SET created_at')).length; }
      finally { run.mockRestore(); }
    };
    expect(backfills()).toBe(0); // the scan of every event ran with the first start
    first.deleteKv('events_created_at_filled'); // a database from before the flag
    expect(backfills()).toBe(1);
    expect(backfills()).toBe(0);
  });

  it('resetRunning fails stale rows and reports conversations that still have a queue', () => {
    const { store, conv } = fresh();
    store.setStatus(conv.id, 'running');
    store.startTurn(conv.id, 'stale');
    store.enqueue(conv.id, 'next', []);
    expect(store.resetRunning()).toEqual([conv.id]);
    expect(store.getConversation(conv.id)?.status).toBe('failed');
    expect(store.listTurns(conv.id)[0]?.status).toBe('failed');
  });

  it('resetRunning gives each stale turn a closing event so replaying clients stop showing it as live', () => {
    const { store, conv } = fresh();
    const turn = store.startTurn(conv.id, 'stale');
    store.addEvent(turn, 'user.prompt', '{"type":"user.prompt"}');
    store.resetRunning();
    const last = store.eventsAfter(conv.id, 0).at(-1)!;
    expect(last.type).toBe('turn.failed');
    expect(JSON.parse(last.payload).error.message).toMatch(/restarted/);
    store.resetRunning(); // a second reset must not add another
    expect(store.eventsAfter(conv.id, 0)).toHaveLength(2);
  });

  it('rechecks the creator’s access before resuming a scheduled prompt after restart', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dalang-resume-')), 'state.db');
    const store = new Store(file);
    const project = store.createProject('shared', '/workspace');
    const chat = store.createConversation(project.id);
    const creator = store.createUser('reader', 'token');
    store.enqueue(chat.id, 'scheduled task', [], creator.name, creator.name, '', undefined, creator.id);
    store.requeueResume(store.popQueue(chat.id)!);
    store.setProjectAccess(project.id, 'owner', []);
    store.db.close();

    const restarted = new Store(file);
    try {
      expect(restarted.listQueue(chat.id)).toMatchObject([{ resume: true, schedule_creator: creator.id }]);
      expect(restarted.popQueue(chat.id)).toBeNull();
    } finally { restarted.db.close(); }
  });

  it('records when a chat was made, and gives older chats their first turn or the upgrade as that time', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lzvr-created-')), 'c.db');
    const before = new Store(file);
    const project = before.createProject('p', '/w/p');
    expect(before.createConversation(project.id).created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const used = before.createConversation(project.id);
    before.startTurn(used.id, 'first');
    before.db.prepare("UPDATE turns SET started_at='2026-01-02 03:04:05' WHERE conversation_id=?").run(used.id);
    const empty = before.createConversation(project.id);
    before.db.exec('ALTER TABLE conversations DROP COLUMN created_at');
    before.db.close();

    const after = new Store(file);
    try {
      const at = new Map(after.listConversations(project.id).map((c) => [c.id, c.created_at]));
      expect(at.get(used.id)).toBe('2026-01-02 03:04:05');
      expect(at.get(empty.id)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    } finally { after.db.close(); }
  });

  it('queues the prompt a crash cut off again, to resume in its session, once', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lzvr-crash-')), 'c.db');
    const before = new Store(file);
    const project = before.createProject('p', '/w/p');
    const conv = before.createConversation(project.id);
    const sender = before.createUser('budi', 'token');
    before.enqueue(conv.id, 'task', ['a.txt'], 'budi', 'budi', '');
    before.enqueue(conv.id, 'next', []);
    const item = before.popQueue(conv.id)!;
    before.startTurn(conv.id, item.prompt);
    expect(before.listQueue(conv.id).map((q) => q.prompt)).toEqual(['next']); // running, so not shown as waiting
    before.db.close(); // the process dies here
    const after = new Store(file);
    expect(after.resetRunning()).toEqual([conv.id]);
    expect(after.listQueue(conv.id)).toMatchObject([{ prompt: 'task', attachments: ['a.txt'], author: 'budi', resume: true }, { prompt: 'next' }]);
    after.resetRunning();
    expect(after.listQueue(conv.id)).toHaveLength(2);
    expect(after.popQueue(conv.id)?.author_key).toBe(sender.id);
  });

  it('does not queue again a prompt whose turn ended, that shutdown queued already, or that a crash cut off before', () => {
    const { store, conv } = fresh();
    store.enqueue(conv.id, 'done', []);
    store.popQueue(conv.id);
    store.endRunning(conv.id);
    expect(store.resetRunning()).toEqual([]);
    store.enqueue(conv.id, 'shut down', []);
    store.requeueResume(store.popQueue(conv.id)!);
    store.resetRunning();
    expect(store.listQueue(conv.id).map((q) => q.prompt)).toEqual(['shut down']);
    store.resetRunning();
    store.popQueue(conv.id); // the resumed one runs and the server crashes again: it is not tried a third time
    expect(store.resetRunning()).toEqual([]);
  });
});

describe('chat backend', () => {
  it('is the chat\'s own: a project has none', () => {
    const store = new Store();
    const project = store.createProject('c', '/w/c', 'read-only');
    expect(store.getProject(project.id)).not.toHaveProperty('backend');
    expect(store.createConversation(project.id, 'claude').backend).toBe('claude');
    expect(store.createConversation(project.id).backend).toBe('codex');
  });
});

describe('global defaults per backend', () => {
  it('keeps Codex and Claude Code defaults apart', () => {
    const store = new Store();
    store.setDefaultModel('gpt-x');
    store.setDefaultModel('opus', 'claude');
    store.setDefaultEffort('high', 'claude');
    expect([store.getDefaultModel(), store.getDefaultModel('claude')]).toEqual(['gpt-x', 'opus']);
    expect([store.getDefaultEffort(), store.getDefaultEffort('claude')]).toEqual(['', 'high']);
  });
});
