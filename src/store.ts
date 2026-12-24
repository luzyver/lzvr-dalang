import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Sealer } from './secrets.js';
import { sessionHash } from './auth.js';
import { AGENT_GIT_DEFAULTS, type AgentGitPolicy } from './agent-git.js';
import { DESIGN_HOOK_DEFAULTS, type DesignHookPolicy } from './design-hook.js';
import { REVIEWER_DEFAULTS, type ReviewerPolicy, type ReviewState } from './reviewer.js';
import { summarizeUsage, type ChatUsage } from './token-usage.js';
import type { ContextUsage } from './context.js';
import type { CustomSkill } from './skills.js';
import type { Template } from './templates.js';
import { canOpen, type Backend, type ProjectAccess } from './util.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL,
  sandbox TEXT NOT NULL DEFAULT 'workspace-write', access TEXT NOT NULL DEFAULT 'all');
CREATE TABLE IF NOT EXISTS project_icons (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  thread_id TEXT, status TEXT NOT NULL DEFAULT 'idle', draft TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '', backend TEXT NOT NULL DEFAULT 'codex');
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL, attachments TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', usage TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, ended_at TEXT);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS uploads (path TEXT PRIMARY KEY, user_key TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS upload_projects (path TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(path, project_id));
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, from_conv TEXT NOT NULL, to_conv TEXT NOT NULL,
  prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL, cron TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER, last_run_at INTEGER, created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE, user_key TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL, source_conv TEXT NOT NULL DEFAULT '', source_title TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((project_id IS NULL) <> (user_key = '')));
CREATE TABLE IF NOT EXISTS running_items (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL, attachments TEXT NOT NULL, author TEXT NOT NULL, on_behalf TEXT NOT NULL, from_conv TEXT NOT NULL,
  from_turn INTEGER, resume INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS held_chats (conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE);
`;

export interface Approval {
  id: number; from_conv: string; to_conv: string; prompt: string;
  status: 'pending' | 'approved' | 'rejected'; created_at: string;
  /** The panel user the sending agent was working for (see QueueItem.on_behalf). */
  on_behalf: string;
}

export interface User { id: string; name: string; email: string | null; created_at: string }
export interface UserSummary { id: string; name: string; email: string | null; createdAt: string }
const WORKSPACE_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_grants (
  user_key TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, revision TEXT NOT NULL, kind TEXT NOT NULL, db_consent TEXT);
-- A disconnected account must not return to the revision seen before its last sign-in.
CREATE TABLE IF NOT EXISTS workspace_revocations (user_key TEXT PRIMARY KEY, revision TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS workspace_grant_revoked AFTER DELETE ON workspace_grants BEGIN
  INSERT OR REPLACE INTO workspace_revocations(user_key,revision) VALUES (OLD.user_key,lower(hex(randomblob(16))));
END;
CREATE TABLE IF NOT EXISTS workspace_oauth_clients (
  id TEXT PRIMARY KEY, redirects TEXT NOT NULL, method TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_oauth_sessions (
  grant_hash TEXT PRIMARY KEY REFERENCES workspace_grants(hash) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES workspace_oauth_clients(id), resource TEXT NOT NULL,
  access_hash TEXT NOT NULL UNIQUE, access_until INTEGER NOT NULL, refresh_hash TEXT NOT NULL UNIQUE, refresh_until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_oauth_used (
  hash TEXT PRIMARY KEY, grant_hash TEXT NOT NULL REFERENCES workspace_oauth_sessions(grant_hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS workspace_oauth_used_grant ON workspace_oauth_used(grant_hash);
CREATE TABLE IF NOT EXISTS workspace_oauth_retired (
  access_hash TEXT PRIMARY KEY, grant_hash TEXT NOT NULL REFERENCES workspace_oauth_sessions(grant_hash) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS workspace_retired_expiry ON workspace_oauth_retired(expires_at);
CREATE INDEX IF NOT EXISTS workspace_retired_grant ON workspace_oauth_retired(grant_hash);
CREATE TABLE IF NOT EXISTS workspace_projects (
  grant_hash TEXT NOT NULL REFERENCES workspace_grants(hash) ON DELETE CASCADE,
  project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, PRIMARY KEY(grant_hash,project));
CREATE TABLE IF NOT EXISTS workspace_bot_rules (
  id TEXT PRIMARY KEY, grant_hash TEXT NOT NULL REFERENCES workspace_grants(hash) ON DELETE CASCADE,
  project TEXT, stream TEXT NOT NULL, author TEXT NOT NULL, query_consent TEXT,
  UNIQUE(grant_hash,project,stream),
  FOREIGN KEY(grant_hash,project) REFERENCES workspace_projects(grant_hash,project) ON DELETE CASCADE);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_all_projects ON workspace_bot_rules(grant_hash,stream) WHERE project IS NULL;
CREATE TABLE IF NOT EXISTS workspace_jobs (
  id TEXT PRIMARY KEY, grant_hash TEXT NOT NULL REFERENCES workspace_grants(hash) ON DELETE CASCADE, project TEXT NOT NULL,
  request_hash TEXT NOT NULL, pending INTEGER NOT NULL, payload TEXT NOT NULL, expires_at INTEGER NOT NULL,
  UNIQUE(grant_hash,project,request_hash));
CREATE INDEX IF NOT EXISTS workspace_pending ON workspace_jobs(grant_hash,pending);
CREATE INDEX IF NOT EXISTS workspace_expiry ON workspace_jobs(expires_at) WHERE payload<>'';
CREATE TRIGGER IF NOT EXISTS workspace_project_removed AFTER DELETE ON workspace_projects BEGIN
  UPDATE workspace_jobs SET pending=0,payload='' WHERE grant_hash=OLD.grant_hash AND project=OLD.project;
  UPDATE workspace_grants SET revision=lower(hex(randomblob(16))) WHERE hash=OLD.grant_hash;
END;`;

export interface WorkspaceGrant { user_key: string; hash: string; revision: string; kind: 'token' | 'oauth'; db_consent: string | null }
export interface WorkspaceDbSource { id: string; database?: string; target: string }
export interface WorkspaceJob {
  project: string; id: string; request: string; digest: string;
  prompt?: string; conv?: string; execution?: number;
  replyBody?: string;
  sourceHash?: string;
  botRule?: string;
  queryConsent?: string;
  target?: { stream_id: string; thread_root_id: string; source_message_id?: string; source_seq?: number };
  query?: { status: 'running' | 'done' | 'failed'; answer?: string; databases?: WorkspaceDbSource[]; dbConsent?: string };
}
// A decided manual request no longer has its original prompt. Keep a scoped source lookup
// so an old raw-text fingerprint cannot be bypassed by padding the prompt.
function workspaceSourceKey(target: WorkspaceJob['target']) {
  return target?.source_message_id
    ? sessionHash(JSON.stringify([target.stream_id, target.thread_root_id, target.source_message_id])) : '';
}
const WORKSPACE_JOB_TTL = 7 * 86400_000;

/** `access`: who may open it (see canAccess). `members`: ids of the users it is shared with on top of that (see canOpen). */
export interface Project { id: string; name: string; path: string; icon: string; sandbox: string; access: ProjectAccess; members: string[] }
type ProjectRow = Omit<Project, 'members'> & { members: string };
const toProject = (r: ProjectRow): Project => ({ ...r, members: JSON.parse(r.members) as string[] });
export interface TurnSelection { backend: Backend; model: string }
export interface Conversation {
  id: string; project_id: string; thread_id: string | null;
  /** For display: the title the agent gave the chat, or else the start of its first prompt (null before any). */
  title?: string | null;
  /** The generated title alone (null until one exists). */
  auto_title?: string | null;
  /** In a project's list of chats: when its last turn ended, or started while it runs (null before any turn). */
  last_at?: string | null;
  archived_at?: string | null;
  restored_at?: string | null;
  draft_updated_at?: string | null;
  /** In a project's list of chats: how its last turn ended (completed|cancelled|interrupted|failed, running while it runs; null before any turn). */
  last_turn?: string | null;
  status: 'idle' | 'running' | 'failed'; draft: string;
  /** Codex model for this chat; empty = Codex's own default. */
  model: string;
  /** Reasoning effort (low|medium|high|xhigh|max); empty = Codex's default for the model. */
  effort: string;
  /** Which agent CLI runs this chat. */
  backend: Backend;
  /** The chat's own git worktree (its agent works there instead of the project folder), or null. */
  worktree: string | null;
  /** The worktree's branch, and the branch of the project folder it was started from. */
  branch: string | null;
  base_branch: string | null;
  /** The Merge Request / pull request this chat opened last, or null, and the branch it is for (null in older rows). */
  pr_url: string | null;
  pr_branch: string | null;
  /** The branch picked for this chat's Merge Request to go into, or null for the usual one (see mrTarget). */
  mr_base: string | null;
  /** The chat whose agent created this one over MCP (a sub-agent), or '' when a person or an outside client did. */
  parent: string;
  /** What the chat is for: '' for a normal one, 'reviewer' for the automatic reviewer of its parent (see reviewer.ts). */
  role: string;
  /** When the chat was made (UTC, `YYYY-MM-DD HH:MM:SS`): its age before its first turn, for the panel's archive. */
  created_at: string | null;
}
/**
 * `author`: the panel user who sent the prompt (or made its schedule); empty when an agent (MCP) or an approval queued it.
 * `on_behalf`: whose git setup the turn uses ('owner' = the server's): the author, or for a prompt one agent sent another
 * the user that agent was working for.
 */
export interface QueueItem {
  /** Original queue ID for an approved Workspace run. Remains stable across retries. */
  execution_id?: number;
  id: number; conversation_id: string; prompt: string; attachments: string[]; author: string; on_behalf: string;
  /** The chat whose agent sent this prompt over MCP, or ''. A sub-agent's answer to its parent goes back to it. */
  from_conv: string;
  /** The turn of `from_conv` it was sent in (its latest when queued; for a review, the turn under review), or null. */
  from_turn: number | null;
  /** Set on the turn a restart cut off, queued again so it continues in the same session after the restart. */
  resume?: boolean;
  /** Sender at enqueue time. Never infer a missing ID from a potentially reused name on dispatch. */
  author_key: string;
  /** Stable account key to recheck before a scheduled prompt starts or resumes. */
  schedule_creator?: string;
  /**
   * 'report': an agent's report coming back (a sub-agent's or reviewer's), queued by the dispatcher itself. A prompt a
   * person or an agent wrote that only starts like one ("[Sub-agent] ...") is none.
   */
  kind?: 'report';
}
/**
 * How far agents may go with sub-agents: chats per parent, levels below a person's chat, and sending to them unasked.
 * When and how to use them is up to the agent: the orchestrating-subagents skill says how (see Dispatcher.orchestratorGuide).
 */
export interface SubagentPolicy { maxChildren: number; maxDepth: number; autoSend: boolean }
export const SUBAGENT_DEFAULTS: SubagentPolicy = { maxChildren: 5, maxDepth: 2, autoSend: true };
/**
 * Project and personal memory (see memory.ts). `auto`: after each finished turn of a person's chat, a small read-only
 * request picks what is worth keeping from it; `user`: that request may also keep the preferences the person states for
 * their own memory. `models`: what runs that request per backend ('' = the chat's own model); `effort` likewise.
 */
export interface MemoryPolicy { auto: boolean; user: boolean; models: Partial<Record<Backend, string>>; effort: string }
export const MEMORY_DEFAULTS: MemoryPolicy = { auto: true, user: true, models: {}, effort: 'low' };
export interface Turn {
  id: number; conversation_id: string; prompt: string; status: string;
  usage: string | null; started_at: string; ended_at: string | null;
  /** The turn of another chat whose agent sent this one's prompt, or null. */
  from_turn?: number | null;
}
/** A prompt queued into a chat on a cron schedule. Times are epoch milliseconds; `next_run_at` is null when off. */
export interface Schedule {
  id: number; conversation_id: string; prompt: string; cron: string; enabled: boolean;
  next_run_at: number | null; last_run_at: number | null; creator_key: string; created_by: string; created_at: string;
}
/** A schedule with the names the overview shows. */
export interface ScheduleSummary extends Schedule { project_id: string; project: string; title: string | null }

/**
 * A fact kept for later chats (see memory.ts): of a project (`project_id`), or a person's own (`user_key`, see userKeyOf),
 * never both. It belongs to the project or the person, not to the chat it came from: `source_conv` and `source_title`
 * only say where it came from, and stay when that chat is deleted.
 * `created_by`: the panel user whose turn it came from, 'agent' when an agent saved it itself, or ''.
 */
export interface Memory {
  id: number; project_id: string | null; user_key: string; text: string; source_conv: string; source_title: string; created_by: string;
  created_at: string; updated_at: string;
}
/** Whose memories: a project's, or a person's own (their userKeyOf). */
export type MemoryScope = { projectId: string } | { userKey: string };
const scopeWhere = (s: MemoryScope): [string, string] => ('projectId' in s ? ['project_id=?', s.projectId] : ['user_key=?', s.userKey]);

/** A search match: a chat's title, one of its prompts or one of the agent's answers (then `event_id` locates it). */
export interface SearchHit {
  kind: 'title' | 'prompt' | 'answer'; conversation_id: string; project_id: string; project: string;
  title: string | null; text: string; event_id: number | null; created_at: string | null;
}

export interface StoredEvent { id: number; conversation_id: string; type: string; payload: string; created_at: string }

const TITLE = `COALESCE(c.auto_title, (SELECT substr(prompt, 1, 80) FROM turns t WHERE t.conversation_id=c.id ORDER BY t.id LIMIT 1))`;
/** When the chat's last turn ended, or started while it runs (UTC, `YYYY-MM-DD HH:MM:SS`); null before any turn. */
const LAST_AT = `(SELECT COALESCE(t.ended_at, t.started_at) FROM turns t WHERE t.conversation_id=c.id ORDER BY t.id DESC LIMIT 1)`;
const LAST_TURN = `(SELECT t.status FROM turns t WHERE t.conversation_id=c.id ORDER BY t.id DESC LIMIT 1)`;
const TURN_ANSWER = `(SELECT json_extract(e.payload, '$.item.text') FROM events e
  WHERE e.turn_id = t.id AND e.type = 'item.completed' AND e.payload LIKE '%"agent_message"%' AND json_valid(e.payload)
    AND json_extract(e.payload, '$.item.type') = 'agent_message' ORDER BY e.id DESC LIMIT 1)`;

/** A LIKE pattern (used with `ESCAPE '\'`) in which `%`, `_` and `\` match themselves. */
const likeTerm = (t: string) => `%${t.replace(/[\\%_]/g, '\\$&')}%`;

type ScheduleRow = Omit<Schedule, 'enabled'> & { enabled: number };
const toSchedule = <T extends ScheduleRow>(r: T): Omit<T, 'enabled'> & { enabled: boolean } => ({ ...r, enabled: !!r.enabled });

interface QueueRow { author_key: string; schedule_creator: string; execution_id: number | null; id: number; conversation_id: string; prompt: string; attachments: string; author: string; on_behalf: string; from_conv: string; from_turn: number | null; resume: number; kind: string }
const toItem = ({ resume, kind, schedule_creator, execution_id, ...r }: QueueRow): QueueItem =>
  ({ ...r, ...(execution_id && { execution_id }), ...(schedule_creator && { schedule_creator }), attachments: JSON.parse(r.attachments) as string[], ...(resume ? { resume: true } : {}), ...(kind === 'report' ? { kind } : {}) });

export class Store {
  readonly db: DatabaseSync;
  readonly accessListeners = new Set<() => void>();
  // Grant edits and database ACLs also affect running Workspace reads. Keep these checks
  // separate from accessListeners, which themselves may withdraw project grants.
  readonly workspaceAccessListeners = new Set<() => void>();
  workspaceAccessChanged(): void { for (const check of this.workspaceAccessListeners) check(); }
  private accessChanged(): void {
    for (const check of this.accessListeners) check();
    this.workspaceAccessChanged();
  }

  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    this.atomically(() => {
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_pins'").get()) {
        this.db.exec(`CREATE TABLE conversation_pins (
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          user_key TEXT NOT NULL, PRIMARY KEY(conversation_id, user_key))`);
        // The first startup sweep precedes sign-in. Give older browsers time to send their local pins.
        if (this.db.prepare('SELECT 1 FROM conversations LIMIT 1').get()) {
          this.setKv('pin_import_until', String(Date.now() + 86_400_000));
        }
      }
      // The old grant's project was a cascading FK. Rebuild both tables together, copying ciphertext unchanged.
      const legacy = this.db.prepare("SELECT 1 FROM pragma_table_info('workspace_grants') WHERE name='project'").get();
      if (legacy) {
        this.ensureColumn('workspace_jobs', 'expires_at', 'INTEGER');
        this.db.exec(`ALTER TABLE workspace_jobs RENAME TO workspace_jobs_old;
          ALTER TABLE workspace_grants RENAME TO workspace_grants_old;
          DROP INDEX IF EXISTS workspace_pending;
          DROP INDEX IF EXISTS workspace_expiry;`);
      }
      // NULL project follows the grant. Concrete projects still cascade on unlink.
      const oldRules = this.db.prepare(`SELECT 1 FROM pragma_table_info('workspace_bot_rules')
        WHERE name='project' AND "notnull"=1`).get();
      if (oldRules) {
        this.ensureColumn('workspace_bot_rules', 'query_consent', 'TEXT');
        this.db.exec('ALTER TABLE workspace_bot_rules RENAME TO workspace_bot_rules_old');
      }
      this.db.exec(WORKSPACE_SCHEMA);
      if (oldRules) this.db.exec(`INSERT INTO workspace_bot_rules(id,grant_hash,project,stream,author,query_consent)
        SELECT id,grant_hash,project,stream,author,query_consent FROM workspace_bot_rules_old ORDER BY rowid;
        DROP TABLE workspace_bot_rules_old;`);
      // NULL keeps every pre-consent grant evidence-only, including legacy tokens restored below.
      this.ensureColumn('workspace_grants', 'db_consent', 'TEXT');
      if (legacy) {
        this.db.exec(`INSERT INTO workspace_grants(user_key,hash,revision,kind) SELECT user_key,hash,lower(hex(randomblob(16))),'token' FROM workspace_grants_old;
          INSERT INTO workspace_projects SELECT hash,project FROM workspace_grants_old;`);
        this.run(`INSERT INTO workspace_jobs SELECT j.id,j.grant_hash,g.project,j.request_hash,j.pending,j.payload,coalesce(j.expires_at,?)
          FROM workspace_jobs_old j JOIN workspace_grants_old g ON g.hash=j.grant_hash`, Date.now() + WORKSPACE_JOB_TTL);
        this.db.exec('DROP TABLE workspace_jobs_old; DROP TABLE workspace_grants_old;');
      }
    });
    // Databases made by earlier versions lack these columns; CREATE TABLE IF NOT EXISTS does not add them.
    this.ensureColumn('workspace_jobs', 'source_key', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS workspace_source ON workspace_jobs(grant_hash,project,source_key)');
    this.ensureColumn('workspace_jobs', 'reply_at', 'INTEGER');
    this.ensureColumn('workspace_jobs', 'reply_attempts', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_bot_events (
      source TEXT UNIQUE, thread TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS workspace_bot_window ON workspace_bot_events(thread,created);`);
    this.db.exec('CREATE INDEX IF NOT EXISTS workspace_replies ON workspace_jobs(reply_at) WHERE reply_at IS NOT NULL');
    this.ensureColumn('sessions', 'user_id', 'TEXT REFERENCES users(id) ON DELETE CASCADE');
    this.ensureColumn('push_subs', 'user_key', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('push_subs', 'auth_hash', "TEXT NOT NULL DEFAULT ''");
    this.run("DELETE FROM push_subs WHERE user_key=''"); // old subscriptions have no provable recipient
    if (!this.getKv('upload_acl_migrated')) {
      // Preserve historical attachments' project access. Unattached legacy files remain owner-only.
      this.db.exec(`INSERT OR IGNORE INTO upload_projects(path,project_id)
        SELECT j.value,c.project_id FROM events e JOIN turns t ON t.id=e.turn_id
        JOIN conversations c ON c.id=t.conversation_id, json_each(e.payload,'$.attachments') j
        WHERE e.type='user.prompt' AND j.type='text';
        INSERT OR IGNORE INTO upload_projects(path,project_id)
        SELECT j.value,c.project_id FROM queue q JOIN conversations c ON c.id=q.conversation_id,
        json_each(q.attachments) j WHERE j.type='text';`);
      this.setKv('upload_acl_migrated', '1');
    }
    this.ensureColumn('conversations', 'model', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('conversations', 'effort', "TEXT NOT NULL DEFAULT ''");
    this.dropColumn('projects', 'backend'); // a project no longer has an agent of its own: each chat has one
    this.ensureColumn('projects', 'access', "TEXT NOT NULL DEFAULT 'all'");
    this.ensureColumn('projects', 'members', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('projects', 'icon', "TEXT NOT NULL DEFAULT ''"); // Empty uses initials.
    this.run("UPDATE projects SET access='all' WHERE access='dev'"); // 'dev' (owner, admins and devs) was the same as 'all'
    // Users no longer have a role (every one of them may do what admins could). A project that was for the owner and
    // the admins stays with exactly those people: it becomes one shared with them by name.
    if (this.hasColumn('users', 'role')) {
      const admins = this.all<{ id: string }>("SELECT id FROM users WHERE role='admin'").map((u) => u.id);
      for (const p of this.all<{ id: string; members: string }>("SELECT id, members FROM projects WHERE access='admin'")) {
        const members = [...new Set([...(JSON.parse(p.members) as string[]), ...admins])];
        this.run("UPDATE projects SET access='owner', members=? WHERE id=?", JSON.stringify(members), p.id);
      }
      this.dropColumn('users', 'role');
    }
    this.run("UPDATE projects SET access='all' WHERE access='admin'"); // none left after the above, unless written by hand
    this.ensureColumn('conversations', 'backend', "TEXT NOT NULL DEFAULT 'codex'");
    this.ensureColumn('events', 'created_at', 'TEXT');
    this.ensureColumn('conversations', 'worktree', 'TEXT');
    this.ensureColumn('conversations', 'branch', 'TEXT');
    this.ensureColumn('conversations', 'base_branch', 'TEXT');
    this.ensureColumn('conversations', 'archived_at', 'TEXT');
    this.ensureColumn('conversations', 'restored_at', 'TEXT');
    this.atomically(() => {
      if (this.ensureColumn('conversations', 'draft_updated_at', 'TEXT')) {
        this.run("UPDATE conversations SET draft_updated_at=CURRENT_TIMESTAMP WHERE draft<>''");
      }
    });
    this.ensureColumn('conversations', 'auto_title', 'TEXT');
    this.ensureColumn('conversations', 'pr_url', 'TEXT');
    this.ensureColumn('conversations', 'pr_branch', 'TEXT');
    this.ensureColumn('conversations', 'mr_base', 'TEXT');
    this.ensureColumn('conversations', 'parent', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('conversations', 'role', "TEXT NOT NULL DEFAULT ''");
    // ALTER TABLE takes no CURRENT_TIMESTAMP default: new chats write it, and older ones get their first turn's start
    // (or now, without one), so a chat never started is not archived the moment this column appears.
    if (this.ensureColumn('conversations', 'created_at', 'TEXT')) {
      this.run(`UPDATE conversations SET created_at=COALESCE((SELECT MIN(started_at) FROM turns WHERE conversation_id=conversations.id),
        CURRENT_TIMESTAMP) WHERE created_at IS NULL`);
    }
    this.ensureColumn('users', 'email', 'TEXT');
    this.ensureColumn('queue', 'author', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('queue', 'on_behalf', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('queue', 'from_conv', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('queue', 'resume', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('approvals', 'on_behalf', "TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email)'); // ALTER TABLE cannot add UNIQUE
    // A chat's history is read by its turns: without these, reading one chat scans the events of every chat.
    this.db.exec('CREATE INDEX IF NOT EXISTS turns_conversation ON turns(conversation_id); CREATE INDEX IF NOT EXISTS events_turn ON events(turn_id)');
    // Sub-agents, a project's chats and a chat's queue are looked up on every turn's end (reports, reviews, kicks).
    this.db.exec(`CREATE INDEX IF NOT EXISTS conversations_parent ON conversations(parent);
      CREATE INDEX IF NOT EXISTS conversations_project ON conversations(project_id); CREATE INDEX IF NOT EXISTS queue_conversation ON queue(conversation_id)`);
    this.db.exec('DROP TABLE IF EXISTS passkeys'); // passkey sign-in was removed
    // Events from before created_at existed get their turn's start, once: every event since is written with its time,
    // and the scan of the whole table must not run at every start.
    if (!this.getKv('events_created_at_filled')) {
      this.run(`UPDATE events SET created_at=(SELECT started_at FROM turns WHERE turns.id=events.turn_id) WHERE created_at IS NULL`);
      this.setKv('events_created_at_filled', '1');
    }
    this.atomically(() => {
      if (this.ensureColumn('schedules', 'creator_key', "TEXT NOT NULL DEFAULT ''")) {
        this.run(`UPDATE schedules SET creator_key = CASE WHEN created_by='owner' THEN 'owner' ELSE
          COALESCE((SELECT id FROM users WHERE name=schedules.created_by AND users.created_at<schedules.created_at), '') END`);
        this.run("UPDATE schedules SET enabled=0,next_run_at=NULL WHERE creator_key=''");
      }
      // Older queues did not distinguish scheduled prompts from a person typing the same text.
      // Apply the same identity check to any matching entry, including a turn waiting to resume.
      for (const table of ['queue', 'running_items']) {
        if (this.ensureColumn(table, 'schedule_creator', "TEXT NOT NULL DEFAULT ''")) {
          this.run(`UPDATE ${table} SET schedule_creator=COALESCE((
            SELECT CASE WHEN MIN(creator_key)='' THEN 'revoked' ELSE MIN(creator_key) END FROM schedules
            WHERE conversation_id=${table}.conversation_id AND prompt=${table}.prompt AND created_by=${table}.author
          ), '') WHERE author<>''`);
        }
        if (this.ensureColumn(table, 'author_key', "TEXT NOT NULL DEFAULT ''")) {
          // Even a pre-existing schedule_creator may be a text match from an earlier upgrade.
          this.run(`UPDATE ${table} SET author_key='owner' WHERE author='owner'`);
        }
      }
    });
    this.ensureColumn('queue', 'from_turn', 'INTEGER');
    this.ensureColumn('queue', 'kind', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('running_items', 'no_resume', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('running_items', 'kind', "TEXT NOT NULL DEFAULT ''");
    for (const table of ['queue', 'running_items', 'turns']) this.ensureColumn(table, 'execution_id', 'INTEGER');
    this.db.exec(`CREATE INDEX IF NOT EXISTS turns_execution ON turns(execution_id) WHERE execution_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS queue_execution ON queue(execution_id) WHERE execution_id IS NOT NULL`);
    if (this.ensureColumn('turns', 'from_turn', 'INTEGER')) {
      // Turns of sub-chats from before this was recorded: the parent's last turn that had started by then.
      this.run(`UPDATE turns SET from_turn=(SELECT MAX(p.id) FROM turns p JOIN conversations c ON p.conversation_id=c.parent
        WHERE c.id=turns.conversation_id AND p.started_at <= turns.started_at)
        WHERE conversation_id IN (SELECT id FROM conversations WHERE parent<>'')`);
    }
    // Clear manual archives in the same write as the new turn, even when both actions share a timestamp.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS turns_unarchive AFTER INSERT ON turns BEGIN
      UPDATE conversations SET archived_at=NULL WHERE archived_at IS NOT NULL AND id IN (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.conversation_id UNION SELECT c.parent FROM conversations c JOIN ancestors a ON c.id=a.id WHERE c.parent!=''
        ) SELECT id FROM ancestors
      );
    END`);
    this.fts = this.memoryIndex();
  }

  /** Whether memories have a full-text index (SQLite's FTS5), which matchMemories ranks with; without it, it counts words. */
  private readonly fts: boolean;

  /**
   * The full-text index of the memories, kept in step by triggers (also when a project's go with it). Built from the
   * table when it is new. False when this SQLite has no FTS5.
   */
  private memoryIndex(): boolean {
    const had = this.get("SELECT 1 FROM sqlite_master WHERE name='memories_fts'") !== null;
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text); END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
          INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text); END;`);
      if (!had) this.db.exec("INSERT INTO memories_fts(memories_fts) VALUES ('rebuild')");
      return true;
    } catch (e) {
      console.warn(`project memory: no full-text index (${(e as Error).message}); matching counts words instead`);
      return false;
    }
  }

  /** Add a column earlier databases lack; true when it was added now. */
  private hasColumn(table: string, column: string): boolean {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).some((c) => c.name === column);
  }
  private dropColumn(table: string, column: string): void {
    if (this.hasColumn(table, column)) this.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  private ensureColumn(table: string, column: string, ddl: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
    if (cols.some((c) => c.name === column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    return true;
  }

  private get<T>(sql: string, ...args: (string | number)[]): T | null {
    return (this.db.prepare(sql).get(...args) as unknown as T | undefined) ?? null;
  }
  private all<T>(sql: string, ...args: (string | number)[]): T[] {
    return this.db.prepare(sql).all(...args) as unknown as T[];
  }
  private run(sql: string, ...args: (string | number | null | Uint8Array)[]) {
    return this.db.prepare(sql).run(...args);
  }

  // --- panel users; the personal token is stored only as a hash ---
  /** `email` is stored lowercased; it is what the user signs in with (a one-time code is mailed to it). */
  createUser(name: string, tokenHash: string, email: string | null = null): User {
    const id = randomUUID();
    this.run('INSERT INTO users (id,name,token_hash,email) VALUES (?,?,?,?)', id, name, tokenHash, email?.toLowerCase() ?? null);
    return this.getUser(id)!;
  }
  getUser(id: string): User | null { return this.get('SELECT id,name,email,created_at FROM users WHERE id=?', id); }
  getUserByTokenHash(hash: string): User | null { return this.get('SELECT id,name,email,created_at FROM users WHERE token_hash=?', hash); }
  getUserByEmail(email: string): User | null { return this.get('SELECT id,name,email,created_at FROM users WHERE email=?', email.toLowerCase()); }
  /** Throws when another user already has this email. */
  setUserEmail(id: string, email: string | null): boolean {
    return Number(this.run('UPDATE users SET email=? WHERE id=?', email?.toLowerCase() ?? null, id).changes) > 0;
  }
  listUsers(): UserSummary[] {
    return this.all('SELECT id, name, email, created_at AS createdAt FROM users ORDER BY rowid');
  }
  /** New token for a user; their old token and every open session stop working. */
  setUserToken(id: string, tokenHash: string): boolean {
    const changed = Number(this.run('UPDATE users SET token_hash=? WHERE id=?', tokenHash, id).changes) > 0;
    if (changed) { this.run('DELETE FROM sessions WHERE user_id=?', id); this.run('DELETE FROM push_subs WHERE user_key=?', id); }
    if (changed) this.accessChanged();
    return changed;
  }
  /** Their personal memory goes with them. */
  deleteUser(id: string): boolean {
    // Only once a user really went: 'owner' (whose memories are kept under that key) has no row and must not lose them.
    const deleted = Number(this.run('DELETE FROM users WHERE id=?', id).changes) > 0;
    if (deleted) {
      this.run('DELETE FROM conversation_pins WHERE user_key=?', id);
      this.run('DELETE FROM memories WHERE user_key=?', id); this.run('DELETE FROM push_subs WHERE user_key=?', id);
      for (const p of this.listProjects()) if (p.members.includes(id)) this.setProjectAccess(p.id, p.access, p.members.filter((m) => m !== id));
    }
    if (deleted) {
      this.accessChanged();
      this.run('DELETE FROM workspace_revocations WHERE user_key=?', id);
    }
    return deleted;
  }

  // --- login sessions, push subscriptions, small key/value settings ---
  /** `userId` null = a session of the owner (an owner email sign-in, not a panel user). */
  createSession(tokenHash: string, expiresAt: number, userId: string | null = null): void {
    this.run('DELETE FROM sessions WHERE expires_at<=?', Date.now()); // opportunistic cleanup
    this.run('INSERT OR REPLACE INTO sessions (token_hash,expires_at,user_id) VALUES (?,?,?)', tokenHash, expiresAt, userId);
  }
  deleteSession(tokenHash: string): void {
    this.run('DELETE FROM sessions WHERE token_hash=?', tokenHash);
    this.run('DELETE FROM push_subs WHERE auth_hash=?', tokenHash);
    this.accessChanged();
  }
  getSession(tokenHash: string, now: number): { user_id: string | null; expires_at: number } | null {
    return this.get('SELECT user_id,expires_at FROM sessions WHERE token_hash=? AND expires_at>?', tokenHash, now);
  }
  hasSession(tokenHash: string, now: number): boolean { return this.getSession(tokenHash, now) !== null; }

  addPushSub(endpoint: string, sub: string, userKey: string, authHash: string): void {
    this.run('INSERT OR REPLACE INTO push_subs (endpoint,sub,user_key,auth_hash) VALUES (?,?,?,?)', endpoint, sub, userKey, authHash);
  }
  removePushSub(endpoint: string, userKey: string): void { this.run('DELETE FROM push_subs WHERE endpoint=? AND user_key=?', endpoint, userKey); }
  listPushSubs(): { endpoint: string; sub: string; user_key: string; auth_hash: string }[] { return this.all('SELECT * FROM push_subs ORDER BY rowid'); }

  recordUpload(path: string, userKey: string): void { this.run('INSERT OR IGNORE INTO uploads(path,user_key) VALUES (?,?)', path, userKey); }
  uploadOwner(path: string): string | null { return this.get<{ user_key: string }>('SELECT user_key FROM uploads WHERE path=?', path)?.user_key ?? null; }
  uploadProjects(path: string): string[] { return this.all<{ project_id: string }>('SELECT project_id FROM upload_projects WHERE path=?', path).map((p) => p.project_id); }
  attachUpload(path: string, projectId: string): void { this.run('INSERT OR IGNORE INTO upload_projects(path,project_id) VALUES (?,?)', path, projectId); }

  createApproval(fromConv: string, toConv: string, prompt: string, onBehalf = ''): number {
    return Number(this.run('INSERT INTO approvals (from_conv,to_conv,prompt,on_behalf) VALUES (?,?,?,?)', fromConv, toConv, prompt, onBehalf).lastInsertRowid);
  }
  getApproval(id: number): Approval | null { return this.get('SELECT * FROM approvals WHERE id=?', id); }
  listApprovals(status: Approval['status']): Approval[] { return this.all('SELECT * FROM approvals WHERE status=? ORDER BY id', status); }
  setApprovalStatus(id: number, status: Approval['status']): void { this.run('UPDATE approvals SET status=? WHERE id=?', status, id); }

  private sealer: Sealer | null = null;
  private sealed = new Set<string>();

  /**
   * From now on the KV entries `keys` are stored encrypted with `sealer` (see secrets.ts). Those stored before in clear
   * are encrypted now, and the file is compacted so their old text does not linger in free pages. Throws when a stored
   * one was encrypted with another key (before anything is changed).
   */
  sealKv(sealer: Sealer, keys: string[]): { migrated: string[] } {
    const rows = keys.map((key) => ({ key, value: this.get<{ value: string }>('SELECT value FROM kv WHERE key=?', key)?.value ?? null }));
    for (const r of rows) if (r.value !== null) sealer.open(r.value);
    const sample = this.get<{ payload: string }>("SELECT payload FROM workspace_jobs WHERE payload<>'' LIMIT 1");
    if (sample) sealer.open(sample.payload);
    this.sealer = sealer;
    this.sealed = new Set(keys);
    const migrated = rows.filter((r) => r.value !== null && !Sealer.isSealed(r.value)).map((r) => r.key);
    for (const key of migrated) this.setKv(key, rows.find((r) => r.key === key)!.value!);
    if (migrated.length) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    return { migrated };
  }

  getKv(key: string): string | null {
    const value = this.get<{ value: string }>('SELECT value FROM kv WHERE key=?', key)?.value ?? null;
    return value !== null && this.sealer && this.sealed.has(key) ? this.sealer.open(value) : value;
  }
  setKv(key: string, value: string): void {
    const stored = this.sealer && this.sealed.has(key) ? this.sealer.seal(value) : value;
    this.run('INSERT OR REPLACE INTO kv (key,value) VALUES (?,?)', key, stored);
    if (key === 'db_connections') this.workspaceAccessChanged();
  }
  deleteKv(key: string): void {
    this.run('DELETE FROM kv WHERE key=?', key);
    if (key === 'db_connections') this.workspaceAccessChanged();
  }

  workspaceBotRules(hash: string) {
    return this.all<{ id: string; project: string; stream: string; author: string; share_queries: number }>(
      `SELECT id,coalesce(project,'*') AS project,stream,author,query_consent IS NOT NULL AS share_queries
       FROM workspace_bot_rules WHERE grant_hash=? ORDER BY rowid`, hash);
  }
  workspaceBotRule(hash: string, project: string, stream: string, excludeId = '') {
    return this.get<{ id: string; author: string; query_consent: string | null }>(
      // The most specific rule controls both tasks and sharing. Prefer an exact stream on a tie.
      `SELECT id,author,query_consent FROM workspace_bot_rules
       WHERE grant_hash=? AND (project=? OR project IS NULL) AND stream IN (?, '*') AND id<>?
       AND EXISTS (SELECT 1 FROM workspace_projects WHERE grant_hash=? AND project=?)
       ORDER BY (stream <> '*') DESC, (project IS NOT NULL) DESC LIMIT 1`, hash, project, stream, excludeId, hash, project);
  }
  addWorkspaceBotRule(hash: string, project: string, stream: string, author: string) {
    return !!this.run('INSERT OR IGNORE INTO workspace_bot_rules(id,grant_hash,project,stream,author) VALUES (?,?,?,?,?)', randomUUID(), hash, project === '*' ? null : project, stream, author).changes;
  }
  setWorkspaceQuerySharing(hash: string, id: string, enabled: boolean) {
    return !!this.run(`UPDATE workspace_bot_rules SET query_consent=CASE WHEN ? THEN coalesce(query_consent,?) ELSE NULL END
      WHERE grant_hash=? AND id=?`, Number(enabled), randomUUID(), hash, id).changes;
  }
  removeWorkspaceBotRule(hash: string, id: string) {
    return !!this.run('DELETE FROM workspace_bot_rules WHERE grant_hash=? AND id=?', hash, id).changes;
  }
  clearWorkspaceBotRules(user: string) {
    this.run('DELETE FROM workspace_bot_rules WHERE grant_hash IN (SELECT hash FROM workspace_grants WHERE user_key=?)', user);
  }
  workspaceBotRemoval() { return this.getKv('workspace_bot_removal'); }
  workspaceBotGeneration() { return this.getKv('workspace_bot_generation'); }
  setWorkspaceBotToken(token: string | null) {
    if (!this.sealer || !this.sealed.has('workspace_bot')) throw Error('Bot storage requires encryption');
    this.atomically(() => {
      // A reinstalled credential must never revive an operation authorized before removal.
      this.setKv('workspace_bot_generation', randomUUID());
      if (token) this.setKv('workspace_bot', token);
      else {
        this.setKv('workspace_bot_removal', randomUUID());
        this.deleteKv('workspace_bot');
        this.run('UPDATE workspace_jobs SET reply_at=NULL WHERE reply_at IS NOT NULL');
      }
    });
  }

  // Workspace tokens and client request IDs are looked up by hash. Only the matching payload is decrypted.
  workspaceGrant(user: string) {
    return this.get<WorkspaceGrant>('SELECT * FROM workspace_grants WHERE user_key=?', user);
  }
  workspaceConnection(user: string) {
    const grant = this.workspaceGrant(user);
    const revision = grant?.revision ?? this.get<{ revision: string }>(
      'SELECT revision FROM workspace_revocations WHERE user_key=?', user)?.revision ?? null;
    return { grant, revision };
  }
  workspaceGrantByHash(hash: string) {
    return this.get<WorkspaceGrant>('SELECT * FROM workspace_grants WHERE hash=?', hash);
  }
  workspaceGrants() { return this.all<WorkspaceGrant>('SELECT * FROM workspace_grants'); }
  revokeWorkspaceGrant(user: string) {
    if (this.run('DELETE FROM workspace_grants WHERE user_key=?', user).changes) this.workspaceAccessChanged();
  }
  workspaceProjects(hash: string) {
    return this.all<{ project: string }>('SELECT project FROM workspace_projects WHERE grant_hash=? ORDER BY rowid', hash).map(p => p.project);
  }
  hasWorkspaceProject(hash: string, id: string) {
    return !!this.get('SELECT 1 FROM workspace_projects WHERE grant_hash=? AND project=?', hash, id);
  }
  setWorkspaceGrant(user: string, hash: string, projects: string[], kind: WorkspaceGrant['kind'] = 'token', databaseRead = false) {
    this.atomically(() => {
      this.run('INSERT OR REPLACE INTO workspace_grants(user_key,hash,revision,kind) VALUES (?,?,?,?)', user, hash, randomUUID(), kind);
      this.updateWorkspaceProjects(hash, projects, databaseRead);
    });
  }
  updateWorkspaceProjects(hash: string, projects: string[], databaseRead?: boolean) {
    this.atomically(() => {
      if (!projects.length) {
        this.run('DELETE FROM workspace_grants WHERE hash=?', hash);
        return;
      }
      for (const id of this.workspaceProjects(hash)) {
        if (!projects.includes(id)) this.run('DELETE FROM workspace_projects WHERE grant_hash=? AND project=?', hash, id);
      }
      for (const id of projects) this.run('INSERT OR IGNORE INTO workspace_projects VALUES (?,?)', hash, id);
      // Project-only edits keep consent. A new opt-in never revives workers or results from before a revocation.
      if (databaseRead !== undefined) {
        this.run('UPDATE workspace_grants SET db_consent=CASE WHEN ? THEN coalesce(db_consent, ?) ELSE NULL END WHERE hash=?',
          Number(databaseRead), randomUUID(), hash);
      }
      this.run('UPDATE workspace_grants SET revision=? WHERE hash=?', randomUUID(), hash);
    });
    this.workspaceAccessChanged();
  }
  private openWorkspaceJob(row: { payload: string; project: string }): WorkspaceJob {
    if (!this.sealer) throw new Error('Workspace storage requires encryption');
    return { ...JSON.parse(this.sealer.open(row.payload)), project: row.project };
  }
  workspaceJob(hash: string, project: string, request: string) {
    const row = this.get<{ payload: string; project: string; expires_at: number }>(
      'SELECT payload,project,expires_at FROM workspace_jobs WHERE grant_hash=? AND project=? AND request_hash=?', hash, project, sessionHash(request));
    if (row && (!row.payload || row.expires_at <= Date.now())) return 'expired' as const;
    return row && this.openWorkspaceJob(row);
  }
  workspaceJobBySource(hash: string, project: string, target: WorkspaceJob['target']) {
    const key = workspaceSourceKey(target);
    if (!key) return;
    // Backfill only this grant's pre-upgrade rows, once, without rewriting request hashes.
    const legacy = this.all<{ id: string; payload: string; project: string }>(`SELECT id,payload,project FROM workspace_jobs
      WHERE grant_hash=? AND project=? AND source_key IS NULL AND payload<>''`, hash, project);
    if (legacy.length) this.atomically(() => {
      for (const row of legacy) {
        const source = workspaceSourceKey(this.openWorkspaceJob(row).target);
        this.run('UPDATE workspace_jobs SET source_key=? WHERE id=?', source, row.id);
      }
    });
    const row = this.get<{ payload: string; project: string; expires_at: number }>(`SELECT payload,project,expires_at FROM workspace_jobs
      WHERE grant_hash=? AND project=? AND source_key=? ORDER BY rowid LIMIT 1`, hash, project, key);
    if (row && (!row.payload || row.expires_at <= Date.now())) return 'expired' as const;
    return row && this.openWorkspaceJob(row);
  }
  workspaceJobById(hash: string, id: string) {
    const row = this.get<{ payload: string; project: string }>("SELECT payload,project FROM workspace_jobs WHERE grant_hash=? AND id=? AND expires_at>? AND payload<>''", hash, id, Date.now());
    return row && this.openWorkspaceJob(row);
  }
  pendingWorkspaceJobs(hash: string) {
    return this.all<{ payload: string; project: string }>('SELECT payload,project FROM workspace_jobs WHERE grant_hash=? AND pending=1 AND expires_at>? ORDER BY rowid', hash, Date.now())
      .map(row => this.openWorkspaceJob(row));
  }
  // Follow the execution across dispatch, restart and grant rotation. A reply retry holds no slot.
  workspaceExecutionBusy(user: string, project: string) {
    return !!this.get(`SELECT 1 FROM (
      SELECT conversation_id,author_key FROM queue WHERE execution_id IS NOT NULL
      UNION ALL
      SELECT conversation_id,author_key FROM running_items WHERE execution_id IS NOT NULL
    ) work JOIN conversations c ON c.id=work.conversation_id
    WHERE work.author_key=? OR c.project_id=? LIMIT 1`, user, project);
  }
  // Separate rolling windows for job starts and outgoing attempts, shared across grants.
  private reserveBotEvent(thread: string, source: string | null, now: number) {
    const key = sessionHash((source ? 'start:' : 'send:') + thread);
    return !!this.run(`INSERT OR IGNORE INTO workspace_bot_events(source,thread,created)
      SELECT ?,?,? WHERE (SELECT count(*) FROM workspace_bot_events WHERE thread=? AND created>?) < 3`,
      source && sessionHash(source), key, now, key, now - 60_000).changes;
  }
  reserveWorkspaceMessage(thread: string, source: string, now: number) {
    return this.reserveBotEvent(thread, source, now);
  }
  workspaceSendLimited(thread: string, now: number) {
    return !!this.get('SELECT 1 FROM workspace_bot_events WHERE thread=? AND created>? LIMIT 1 OFFSET 2',
      sessionHash('send:' + thread), now - 60_000);
  }
  reserveWorkspaceSend(thread: string, now: number) {
    return this.reserveBotEvent(thread, null, now);
  }
  // Persist the next deadline before network I/O. A crash counts as an ambiguous attempt.
  beginWorkspaceAttempt(id: string, expected: number) {
    return !!this.run(`UPDATE workspace_jobs SET reply_attempts=reply_attempts+1,
      reply_at=CASE WHEN reply_attempts=0 THEN ? WHEN reply_attempts=1 THEN ? ELSE NULL END
      WHERE id=? AND reply_attempts=? AND reply_attempts<3 AND reply_at IS NOT NULL`, Date.now() + 60_000, Date.now() + 300_000, id, expected).changes;
  }
  // A thread can fill during lookup. No send was attempted, including on the last reserved try.
  deferWorkspaceAttempt(id: string, previous: number) {
    this.run('UPDATE workspace_jobs SET reply_attempts=?, reply_at=? WHERE id=? AND reply_attempts=?',
      previous, Date.now() + 60_000, id, previous + 1);
  }
  dueWorkspaceReplies() {
    const now = Date.now();
    return this.all<{ id: string; grant_hash: string; reply_attempts: number }>(`SELECT id,grant_hash,reply_attempts FROM workspace_jobs
      WHERE reply_at<=? AND expires_at>? AND payload<>'' ORDER BY reply_at LIMIT 20`, now, now);
  }
  scheduleWorkspaceReply(id: string, at: number | null) {
    this.run('UPDATE workspace_jobs SET reply_at=? WHERE id=?', at, id);
  }
  expireWorkspaceJobs() {
    this.run('DELETE FROM workspace_bot_events WHERE created<?', Date.now() - 3600_000);
    // Retain the unique request hash until revocation so a late retry cannot apply the same fix again.
    this.run("UPDATE workspace_jobs SET payload='', pending=0 WHERE expires_at<=? AND payload<>''", Date.now());
  }
  workspaceJobCounts(hash: string) {
    return this.get<{ total: number; pending: number }>(
      'SELECT count(*) AS total, coalesce(sum(pending),0) AS pending FROM workspace_jobs WHERE grant_hash=?', hash)!;
  }
  saveWorkspaceJob(hash: string, job: WorkspaceJob) {
    if (!this.sealer) throw new Error('Workspace storage requires encryption');
    this.run(`INSERT INTO workspace_jobs(id,grant_hash,project,request_hash,pending,payload,expires_at,source_key) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET pending=excluded.pending,payload=excluded.payload
      WHERE workspace_jobs.grant_hash=excluded.grant_hash AND workspace_jobs.project=excluded.project AND workspace_jobs.payload<>''`,
      job.id, hash, job.project, sessionHash(job.request), job.prompt ? 1 : 0, this.sealer.seal(JSON.stringify(job)), Date.now() + WORKSPACE_JOB_TTL, workspaceSourceKey(job.target));
  }

  /** Legacy shutdowns assigned a fresh queue ID on each resume. Follow only the original task's uninterrupted history. */
  bindWorkspaceExecution(conv: string, execution: number) {
    if (this.run('UPDATE queue SET execution_id=? WHERE conversation_id=? AND id=?', execution, conv, execution).changes) return;
    type Attempt = { id: number; status: string; prompt: string; queue_id: number | null; resumed: number | null };
    const nextAttempt = (after: number) => this.get<Attempt>(`SELECT t.id,t.status,t.prompt,
          CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.queue_id') END AS queue_id,
          CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.resumed') END AS resumed
        FROM turns t LEFT JOIN events e ON e.id=(SELECT min(id) FROM events WHERE turn_id=t.id AND type='user.prompt')
        WHERE t.conversation_id=? AND t.id>? ORDER BY t.id LIMIT 1`, conv, after);
    let last = nextAttempt(0);
    if (last?.queue_id !== execution) return;
    let queueId = execution;
    for (;;) {
      this.run('UPDATE turns SET execution_id=? WHERE id=?', execution, last.id);
      if (last.status !== 'interrupted' && last.status !== 'running') return;
      const next = nextAttempt(last.id);
      if (!next) break;
      // An intervening panel turn ends the chain, even if the same prompt was submitted again.
      if (next.resumed !== 1 || next.prompt !== last.prompt || typeof next.queue_id !== 'number' || next.queue_id <= queueId) return;
      queueId = next.queue_id;
      last = next;
    }
    if (last.status === 'running') {
      this.run('UPDATE running_items SET execution_id=? WHERE conversation_id=? AND prompt=?', execution, conv, last.prompt);
    }
    // Shutdown queues the resume before the old turn is marked interrupted. Never guess between candidates.
    this.run(`UPDATE queue SET execution_id=? WHERE conversation_id=? AND resume=1 AND id>? AND prompt=?
      AND (SELECT count(*) FROM queue WHERE conversation_id=? AND resume=1)=1`, execution, conv, queueId, last.prompt, conv);
  }
  // Global model/effort defaults are kept per backend: a Codex model name means nothing to Claude Code.
  private defaultKey(name: string, backend: Backend): string { return backend === 'claude' ? `${name}_claude` : name; }
  getDefaultModel(backend: Backend = 'codex'): string { return this.getKv(this.defaultKey('default_model', backend)) ?? ''; }
  setDefaultModel(model: string, backend: Backend = 'codex'): void { this.setKv(this.defaultKey('default_model', backend), model); }
  getDefaultEffort(backend: Backend = 'codex'): string { return this.getKv(this.defaultKey('default_effort', backend)) ?? ''; }
  setDefaultEffort(effort: string, backend: Backend = 'codex'): void { this.setKv(this.defaultKey('default_effort', backend), effort); }
  getSubagentPolicy(): SubagentPolicy {
    let saved: Partial<SubagentPolicy> = {};
    try { saved = JSON.parse(this.getKv('subagents') ?? '{}') as Partial<SubagentPolicy>; } catch { /* the defaults */ }
    // Only the known fields: older settings also held a mode and a guide, which the skill replaced.
    const { maxChildren, maxDepth, autoSend } = { ...SUBAGENT_DEFAULTS, ...saved };
    return { maxChildren, maxDepth, autoSend };
  }
  setSubagentPolicy(p: SubagentPolicy): void { this.setKv('subagents', JSON.stringify(p)); }
  /** Whether chat agents may commit and push themselves (see agent-git.ts); by default neither. */
  getAgentGit(): AgentGitPolicy {
    try { return { ...AGENT_GIT_DEFAULTS, ...(JSON.parse(this.getKv('agent_git') ?? '{}') as Partial<AgentGitPolicy>) }; } catch { return AGENT_GIT_DEFAULTS; }
  }
  setAgentGit(p: AgentGitPolicy): void { this.setKv('agent_git', JSON.stringify(p)); }
  /** Whether turns that may write run Impeccable's design detector after UI edits (see design-hook.ts); by default on. */
  getDesignHook(): DesignHookPolicy {
    try { return { ...DESIGN_HOOK_DEFAULTS, ...(JSON.parse(this.getKv('design_hook') ?? '{}') as Partial<DesignHookPolicy>) }; } catch { return DESIGN_HOOK_DEFAULTS; }
  }
  setDesignHook(p: DesignHookPolicy): void { this.setKv('design_hook', JSON.stringify(p)); }
  getCustomSkills(): CustomSkill[] {
    try { const v = JSON.parse(this.getKv('custom_skills') ?? '[]') as CustomSkill[]; return Array.isArray(v) ? v : []; } catch { return []; }
  }
  setCustomSkills(skills: CustomSkill[]): void { this.setKv('custom_skills', JSON.stringify(skills)); }
  getTemplates(): Template[] {
    try { const v = JSON.parse(this.getKv('templates') ?? '[]') as Template[]; return Array.isArray(v) ? v : []; } catch { return []; }
  }
  setTemplates(templates: Template[]): void { this.setKv('templates', JSON.stringify(templates)); }
  getMemoryPolicy(): MemoryPolicy {
    try { return { ...MEMORY_DEFAULTS, ...(JSON.parse(this.getKv('memory') ?? '{}') as Partial<MemoryPolicy>) }; } catch { return MEMORY_DEFAULTS; }
  }
  setMemoryPolicy(p: MemoryPolicy): void { this.setKv('memory', JSON.stringify(p)); }
  getReviewerPolicy(): ReviewerPolicy {
    try { return { ...REVIEWER_DEFAULTS, ...(JSON.parse(this.getKv('reviewer') ?? '{}') as Partial<ReviewerPolicy>) }; } catch { return REVIEWER_DEFAULTS; }
  }
  setReviewerPolicy(p: ReviewerPolicy): void { this.setKv('reviewer', JSON.stringify(p)); }
  getReview(convId: string): ReviewState | null {
    try { return JSON.parse(this.getKv(`review:${convId}`) ?? 'null') as ReviewState | null; } catch { return null; }
  }
  setReview(convId: string, r: ReviewState): void { this.setKv(`review:${convId}`, JSON.stringify(r)); }

  createProject(name: string, path: string, sandbox = 'workspace-write', access: ProjectAccess = 'all', members: string[] = []): Project {
    const p = { id: randomUUID(), name, path, icon: '', sandbox, access, members };
    this.run('INSERT INTO projects (id,name,path,sandbox,access,members) VALUES (?,?,?,?,?,?)', p.id, name, path, sandbox, access, JSON.stringify(members));
    return p;
  }
  setProjectAccess(id: string, access: ProjectAccess, members: string[]): boolean {
    const changed = Number(this.run('UPDATE projects SET access=?, members=? WHERE id=?', access, JSON.stringify(members), id).changes) > 0;
    if (changed) this.accessChanged();
    return changed;
  }
  projectIcon(id: string): Uint8Array | null {
    return this.get<{ data: Uint8Array }>('SELECT data FROM project_icons WHERE project_id=?', id)?.data ?? null;
  }
  /** Keep image bytes out of the frequently polled project list. Only send a new version on replacement. */
  updateProjectSettings({ id, name, sandbox, access, members }: Omit<Project, 'path' | 'icon'>, image?: Uint8Array | null): void {
    this.atomically(() => {
      const version = image === undefined ? null : image ? 'ico-' + randomUUID() : '';
      this.run('UPDATE projects SET name=?, icon=COALESCE(?,icon), sandbox=?, access=?, members=? WHERE id=?',
        name, version, sandbox, access, JSON.stringify(members), id);
      if (image) this.run('INSERT OR REPLACE INTO project_icons(project_id,data) VALUES (?,?)', id, image);
      else if (image === null) this.run('DELETE FROM project_icons WHERE project_id=?', id);
    });
    this.accessChanged();
  }
  listProjects(): Project[] { return this.all<ProjectRow>('SELECT * FROM projects ORDER BY name').map(toProject); }
  getProject(id: string): Project | null { const r = this.get<ProjectRow>('SELECT * FROM projects WHERE id=?', id); return r ? toProject(r) : null; }
  deleteConversation(id: string): boolean {
    this.deleteKv(`review:${id}`);
    const changed = Number(this.run('DELETE FROM conversations WHERE id=?', id).changes) > 0;
    if (changed) this.accessChanged();
    return changed;
  }
  deleteProject(id: string): boolean {
    // Its chats go by cascade, which never reaches their review state in kv.
    this.run("DELETE FROM kv WHERE key IN (SELECT 'review:' || id FROM conversations WHERE project_id=?)", id);
    const changed = Number(this.run('DELETE FROM projects WHERE id=?', id).changes) > 0;
    if (changed) this.accessChanged();
    return changed;
  }

  createConversation(projectId: string, backend: Backend = 'codex', parent = ''): Conversation {
    const id = randomUUID();
    this.run('INSERT INTO conversations (id,project_id,thread_id,backend,parent,created_at) VALUES (?,?,NULL,?,?,CURRENT_TIMESTAMP)', id, projectId, backend, parent);
    return this.getConversation(id)!;
  }
  listConversations(projectId: string): Conversation[] {
    return this.all(`SELECT c.*, ${TITLE} AS title, ${LAST_AT} AS last_at, ${LAST_TURN} AS last_turn FROM conversations c WHERE project_id=? ORDER BY c.rowid`, projectId);
  }
  pinnedIds(projectId: string, userKey: string): Set<string> {
    const rows = this.all<{ id: string }>(`SELECT c.id FROM conversations c JOIN conversation_pins p
      ON p.conversation_id=c.id WHERE c.project_id=? AND p.user_key=?`, projectId, userKey);
    return new Set(rows.map(c => c.id));
  }
  setPinned(id: string, userKey: string, pinned: boolean): void {
    this.run(pinned
      ? 'INSERT OR IGNORE INTO conversation_pins(conversation_id,user_key) VALUES (?,?)'
      : 'DELETE FROM conversation_pins WHERE conversation_id=? AND user_key=?', id, userKey);
  }
  /** Roots visible in the archive across all projects, including chats whose parent was removed. */
  chatRootIds(): string[] {
    return this.all<{ id: string }>(`SELECT c.id FROM conversations c
      WHERE c.parent='' OR NOT EXISTS (SELECT 1 FROM conversations p WHERE p.id=c.parent)`).map(c => c.id);
  }
  /** Current family and latest turn state, read together before a retention decision. */
  archiveFamily(id: string): (Conversation & { has_pin: number })[] {
    return this.all(`WITH RECURSIVE family(id) AS (
      SELECT c.id FROM conversations c WHERE c.id=? AND NOT EXISTS (SELECT 1 FROM conversations p WHERE p.id=c.parent)
      UNION SELECT c.id FROM conversations c JOIN family f ON c.parent=f.id)
      SELECT c.*, ${LAST_AT} AS last_at, ${LAST_TURN} AS last_turn,
        EXISTS(SELECT 1 FROM conversation_pins p WHERE p.conversation_id=c.id) AS has_pin
      FROM conversations c JOIN family f ON c.id=f.id
      ORDER BY c.id<>?, c.rowid`, id, id);
  }
  /** The sub-agents a chat's agent started (that still exist); its automatic reviewer does not count. */
  countChildren(id: string): number { return this.get<{ n: number }>("SELECT count(*) AS n FROM conversations WHERE parent=? AND role=''", id)!.n; }
  setRole(id: string, role: string): void { this.run('UPDATE conversations SET role=? WHERE id=?', role, id); }
  /** The sub-agents a chat's agent started, in any project. */
  listChildren(id: string): Conversation[] { return this.all(`SELECT c.*, ${TITLE} AS title FROM conversations c WHERE parent=? ORDER BY c.rowid`, id); }
  /** Every chat under `id` at any depth and in any project (sub-agents may run in another project than their parent). */
  listDescendants(id: string): Conversation[] {
    const out: Conversation[] = [];
    const seen = new Set([id]);
    const walk = (p: string) => { for (const c of this.listChildren(p)) if (!seen.has(c.id)) { seen.add(c.id); out.push(c); walk(c.id); } };
    walk(id);
    return out;
  }
  /** How many sub-agent levels a chat is below a chat a person started (0 for that one). */
  depthOf(id: string): number {
    let depth = 0;
    for (let c = this.getConversation(id); c?.parent && depth < 100; c = this.getConversation(c.parent)) depth++;
    return depth;
  }
  getConversation(id: string): Conversation | null { return this.get(`SELECT c.*, ${TITLE} AS title FROM conversations c WHERE id=?`, id); }
  /** When the chat's last turn ended (or started, while it runs): the `last_at` its project's chat list shows. */
  lastAt(id: string): string | null { return this.get<{ last_at: string | null }>(`SELECT ${LAST_AT} AS last_at FROM conversations c WHERE id=?`, id)?.last_at ?? null; }
  setArchived(id: string, archived: boolean): void {
    this.run(archived
      ? 'UPDATE conversations SET archived_at=CURRENT_TIMESTAMP, restored_at=NULL WHERE id=?'
      : 'UPDATE conversations SET archived_at=NULL, restored_at=CURRENT_TIMESTAMP WHERE id=?', id);
  }
  setTitle(id: string, title: string): void { this.run('UPDATE conversations SET auto_title=? WHERE id=?', title, id); }
  setWorktree(id: string, w: { dir: string; branch: string; base: string | null }): void {
    this.run('UPDATE conversations SET worktree=?, branch=?, base_branch=? WHERE id=?', w.dir, w.branch, w.base, id);
  }
  setBranch(id: string, branch: string): void { this.run('UPDATE conversations SET branch=? WHERE id=?', branch, id); }
  setPrUrl(id: string, url: string, branch: string): void { this.run('UPDATE conversations SET pr_url=?, pr_branch=? WHERE id=?', url, branch, id); }
  setMrBase(id: string, base: string | null): void { this.run('UPDATE conversations SET mr_base=? WHERE id=?', base, id); }
  setThread(id: string, threadId: string): void { this.run('UPDATE conversations SET thread_id=? WHERE id=?', threadId, id); }
  setStatus(id: string, status: Conversation['status']): void { this.run('UPDATE conversations SET status=? WHERE id=?', status, id); }
  setDraft(id: string, draft: string): void {
    this.run('UPDATE conversations SET draft=?, draft_updated_at=CURRENT_TIMESTAMP WHERE id=? AND draft<>?', draft, id, draft);
  }
  setModel(id: string, model: string): void { this.run('UPDATE conversations SET model=? WHERE id=?', model, id); }
  setEffort(id: string, effort: string): void { this.run('UPDATE conversations SET effort=? WHERE id=?', effort, id); }
  /**
   * Move a chat to another agent CLI. Its session (thread) belongs to the old one and its model/effort names mean nothing
   * to the new one, so all three are cleared: the next turn starts a new session, told the chat so far (see priorTurns).
   */
  setBackend(id: string, backend: Backend): void {
    this.run("UPDATE conversations SET backend=?, thread_id=NULL, model='', effort='' WHERE id=? AND backend<>?", backend, id, backend);
  }
  enqueue(convId: string, prompt: string, attachments: string[], author = '', onBehalf = author, fromConv = '', kind: QueueItem['kind'] = undefined, scheduleCreator = '', authorKey = scheduleCreator || this.userKeyOf(author)): number {
    const r = this.run(`INSERT INTO queue (conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,kind,schedule_creator,author_key)
      VALUES (?,?,?,?,?,?,(SELECT MAX(id) FROM turns WHERE conversation_id=?),?,?,?)`,
      convId, prompt, JSON.stringify(attachments), author, onBehalf, fromConv, fromConv, kind ?? '', scheduleCreator, authorKey);
    return Number(r.lastInsertRowid);
  }
  /** The caller commits the chat, queue item and approval together. */
  enqueueWorkspace(conv: string, prompt: string, author: string) {
    const execution = this.enqueue(conv, prompt, [], author);
    this.run('UPDATE queue SET execution_id=? WHERE id=?', execution, execution);
    return execution;
  }
  /** Queue a turn a restart cut off again, ahead of what was waiting behind it (see QueueItem.resume). */
  requeueResume(item: QueueItem): void {
    this.atomically(() => {
      this.run('INSERT INTO queue (conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,resume,kind,schedule_creator,author_key,execution_id) VALUES (?,?,?,?,?,?,?,1,?,?,?,?)',
        item.conversation_id, item.prompt, JSON.stringify(item.attachments), item.author, item.on_behalf, item.from_conv, item.from_turn ?? null, item.kind ?? '', item.schedule_creator ?? '', item.author_key, item.execution_id ?? null);
      this.endRunning(item.conversation_id); // queued again already: a crash before the turn is gone must not add a second
    });
  }
  listQueue(convId: string): Omit<QueueItem, 'author_key' | 'execution_id'>[] {
    // The panel and MCP list the queue. Only the dispatcher needs the account and execution IDs.
    return this.all<QueueRow>('SELECT * FROM queue WHERE conversation_id=? ORDER BY resume DESC, id', convId)
      .map(toItem).map(({ author_key, execution_id, ...item }) => item);
  }
  /** How many prompts wait in all the queues. */
  queueSize(): number { return this.get<{ n: number }>('SELECT COUNT(*) AS n FROM queue')!.n; }
  /** When the chat's running turn began (SQLite UTC time), or null. */
  runningSince(convId: string): string | null {
    return this.get<{ at: string }>("SELECT started_at AS at FROM turns WHERE conversation_id=? AND status='running' ORDER BY id DESC LIMIT 1", convId)?.at ?? null;
  }
  /** Throws when the database cannot be read. */
  ping(): void { this.get('SELECT 1 FROM projects LIMIT 1'); }
  /** The chat a queued prompt waits in, or null. */
  queueConversation(id: number): string | null {
    return this.get<{ conversation_id: string }>('SELECT conversation_id FROM queue WHERE id=?', id)?.conversation_id ?? null;
  }
  deleteQueueItem(id: number): boolean { return Number(this.run('DELETE FROM queue WHERE id=?', id).changes) > 0; }
  /**
   * Take the next prompt to run. It leaves the queue but is kept in running_items until its turn is over (endRunning), so
   * a crash that gives the turn no chance to be queued again (resetRunning) does not lose it.
   */
  popQueue(convId: string): QueueItem | null {
    const next = () => this.get<QueueRow>('SELECT * FROM queue WHERE conversation_id=? ORDER BY resume DESC, id LIMIT 1', convId);
    let row = next();
    while (row && ((row.schedule_creator && !this.scheduleAuthor(convId, row.schedule_creator)) ||
      (row.execution_id && this.scheduleAuthor(convId, row.author_key) !== row.author))) {
      this.deleteQueueItem(row.id);
      row = next();
    }
    if (!row) return null;
    this.atomically(() => {
      this.run(`INSERT OR REPLACE INTO running_items (conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,resume,kind,schedule_creator,author_key,execution_id)
        SELECT conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,resume,kind,schedule_creator,author_key,execution_id FROM queue WHERE id=?`, row.id);
      this.run('DELETE FROM queue WHERE id=?', row.id);
    });
    return toItem(row);
  }
  /** Keep the execution slot during cancellation and the final checkpoint, without replaying work after a crash. */
  preventResume(convId: string): void { this.run('UPDATE running_items SET no_resume=1 WHERE conversation_id=?', convId); }
  /** Release the slot once the turn ends or its replacement is queued. */
  endRunning(convId: string): void { this.run('DELETE FROM running_items WHERE conversation_id=?', convId); }
  /**
   * A chat a person stopped: reports queued for it wait until something else is queued (see Dispatcher.kick). Kept here
   * so a restart does not start it again on a report; gone with the chat.
   */
  isHeld(convId: string): boolean { return !!this.get('SELECT 1 AS x FROM held_chats WHERE conversation_id=?', convId); }
  setHeld(convId: string, held: boolean): void {
    if (held) this.run('INSERT OR IGNORE INTO held_chats (conversation_id) VALUES (?)', convId);
    else this.run('DELETE FROM held_chats WHERE conversation_id=?', convId);
  }
  /** Run synchronous store changes in a single, nestable SQLite transaction. */
  atomically<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT atomically');
    try { const result = fn(); this.db.exec('RELEASE atomically'); return result; } catch (e) { this.db.exec('ROLLBACK TO atomically; RELEASE atomically'); throw e; }
  }

  /** `fromTurn`: the turn of another chat whose agent sent this prompt (QueueItem.from_turn). */
  startTurn(convId: string, prompt: string, fromTurn: number | null = null, execution: number | null = null): number {
    return Number(this.run('INSERT INTO turns (conversation_id,prompt,from_turn,execution_id) VALUES (?,?,?,?)', convId, prompt, fromTurn, execution).lastInsertRowid);
  }
  endTurn(turnId: number, status: string, usage: unknown): void {
    this.run('UPDATE turns SET status=?, usage=?, ended_at=CURRENT_TIMESTAMP WHERE id=?', status, usage == null ? null : JSON.stringify(usage), turnId);
  }
  /**
   * Which agents each turn of `rootId` put to work: the chats that got a prompt sent in it (queued or run), and the
   * chats those turns sent prompts to in turn, at any depth. One row per turn and agent, oldest turn first.
   */
  agentTurns(rootId: string): { turn: number; conv: string }[] {
    return this.all(`WITH RECURSIVE link(root_turn, turn_id, conv) AS (
        SELECT t.from_turn, t.id, t.conversation_id FROM turns t JOIN turns r ON r.id=t.from_turn
          WHERE r.conversation_id=? AND t.conversation_id<>?
        UNION SELECT l.root_turn, t.id, t.conversation_id FROM turns t JOIN link l ON t.from_turn=l.turn_id WHERE t.conversation_id<>?)
      SELECT root_turn AS turn, conv FROM link
      UNION SELECT q.from_turn, q.conversation_id FROM queue q JOIN turns r ON r.id=q.from_turn WHERE r.conversation_id=? AND q.conversation_id<>?
      ORDER BY turn, conv`, rootId, rootId, rootId, rootId, rootId);
  }
  listTurns(convId: string): Turn[] {
    return this.all('SELECT id,conversation_id,prompt,status,usage,started_at,ended_at,from_turn FROM turns WHERE conversation_id=? ORDER BY id', convId);
  }
  /** A queued resume supersedes its interrupted attempt. Later prompts have a different execution ID. */
  workspaceExecution(conv: string, execution: number): { status: string; answer?: string } {
    if (this.get('SELECT 1 FROM queue WHERE execution_id=? AND conversation_id=?', execution, conv)) return { status: 'queued' };
    const turn = this.get<{ status: string; answer: unknown }>(`SELECT t.status,
      CASE WHEN t.status='completed' THEN ${TURN_ANSWER} END AS answer
      FROM turns t WHERE t.execution_id=? AND t.conversation_id=? ORDER BY t.id DESC LIMIT 1`, execution, conv);
    if (!turn) return { status: 'unavailable' };
    if (turn.status !== 'completed') return { status: turn.status };
    return { status: 'completed', answer: typeof turn.answer === 'string' ? turn.answer : '' };
  }
  /** A chat's turns before turn `before`, oldest first: what was asked and the agent's last answer in it ('' when none). */
  priorTurns(convId: string, before: number): { id: number; prompt: string; answer: string }[] {
    return this.all<{ id: number; prompt: string; answer: string | null }>(
      `SELECT t.id, t.prompt, ${TURN_ANSWER} AS answer
       FROM turns t WHERE t.conversation_id=? AND t.id<? ORDER BY t.id`, convId, before)
      .map((r) => ({ id: r.id, prompt: r.prompt, answer: typeof r.answer === 'string' ? r.answer : '' }));
  }

  /** Dalang emits the first user.prompt before the CLI starts. Older events may carry only an author, or neither field. */
  promptOrigins(convId: string) {
    const rows = this.all<{ id: number; from_turn: number | null; author: string | null; source: string | null }>(
      `SELECT t.id,t.from_turn,
         CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.author') END AS author,
         CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.source') END AS source
       FROM turns t LEFT JOIN events e ON e.id=(SELECT MIN(p.id) FROM events p WHERE p.turn_id=t.id AND p.type='user.prompt')
       WHERE t.conversation_id=?`, convId);
    return new Map(rows.map(row => {
      const author = typeof row.author === 'string' && row.author.trim() ? row.author : undefined;
      const source = row.from_turn != null || row.source === 'agent' ? 'agent' : row.source === 'scheduled' ? 'scheduled'
        : author && (!row.source || row.source === 'user') ? 'user' : 'unknown';
      return [row.id, { source, author }] as const;
    }));
  }

  addEvent(turnId: number, type: string, payload: string): number {
    return Number(this.run('INSERT INTO events (turn_id,type,payload,created_at) VALUES (?,?,?,?)', turnId, type, payload, new Date().toISOString()).lastInsertRowid);
  }
  /** The selection used by the previous turn, including the resolved panel default model. */
  lastTurnSelection(convId: string): TurnSelection | null {
    const row = this.get<{ payload: string }>(
      `SELECT e.payload FROM events e JOIN turns t ON t.id=e.turn_id
       WHERE t.conversation_id=? AND e.type='turn.selection' ORDER BY e.id DESC LIMIT 1`, convId);
    return row ? (JSON.parse(row.payload) as { current: TurnSelection }).current : null;
  }
  eventCreatedAt(id: number): string | null { return this.get<{ created_at: string }>('SELECT created_at FROM events WHERE id=?', id)?.created_at ?? null; }
  /** A compaction boundary invalidates the preceding sample until the next inference reports fresh context. */
  contextUsage(convId: string): ContextUsage | null {
    const conv = this.getConversation(convId);
    if (!conv?.thread_id) return null;
    const row = this.get<{ type: string; payload: string }>(
      `SELECT e.type,e.payload FROM events e JOIN turns t ON t.id=e.turn_id
       WHERE t.conversation_id=? AND e.type IN ('context.usage','context.compacted') ORDER BY e.id DESC LIMIT 1`, convId);
    if (!row || row.type === 'context.compacted') return null;
    const data = JSON.parse(row.payload) as ContextUsage & { backend: Backend; thread_id: string };
    return data.backend === conv.backend && data.thread_id === conv.thread_id ? { tokens: data.tokens, ...(data.window && { window: data.window }) } : null;
  }
  hasContextCompaction(convId: string, threadId: string, nativeId: string): boolean {
    return this.get(`SELECT 1 FROM events e JOIN turns t ON t.id=e.turn_id
      WHERE t.conversation_id=? AND e.type='context.compacted'
        AND json_extract(e.payload,'$.thread_id')=? AND json_extract(e.payload,'$.native_id')=? LIMIT 1`, convId, threadId, nativeId) !== null;
  }
  /** Only the small accounting events, so totals never require loading the chat's tool output or history pages. */
  tokenUsage(convId: string): ChatUsage {
    return summarizeUsage(this.all<{ id: number; type: string; payload: string }>(
      `SELECT e.id,e.type,e.payload FROM events e JOIN turns t ON t.id=e.turn_id
       WHERE t.conversation_id=? AND e.type IN ('thread.started','turn.completed') ORDER BY e.id`, convId));
  }
  /** Seed a reconnecting stream's session counters without retaining the historical events. */
  usageThrough(convId: string, through: number) {
    return this.db.prepare(`SELECT e.id,e.type,e.payload FROM events e JOIN turns t ON t.id=e.turn_id
      WHERE t.conversation_id=? AND e.id<=? AND e.type IN ('thread.started','turn.completed') ORDER BY e.id`)
      .iterate(convId, through) as Iterable<{ id: number; type: string; payload: string }>;
  }
  /** `limit`: at most that many (all when not given). */
  eventsAfter(convId: string, afterId: number, limit?: number): StoredEvent[] {
    return this.all(
      `SELECT e.id, t.conversation_id, e.type, e.payload, e.created_at FROM events e
       JOIN turns t ON t.id = e.turn_id
       WHERE t.conversation_id=? AND e.id>? ORDER BY e.id${limit ? ' LIMIT ?' : ''}`, convId, afterId, ...(limit ? [limit] : []));
  }
  /** One event of a chat (null when it is not one of its). */
  eventOf(convId: string, id: number): StoredEvent | null {
    return this.get(
      `SELECT e.id, t.conversation_id, e.type, e.payload, e.created_at FROM events e
       JOIN turns t ON t.id = e.turn_id WHERE e.id=? AND t.conversation_id=?`, id, convId);
  }
  /**
   * A page of a chat's history in whole turns, so it folds into the thread on its own: the last `turns` turns before
   * turn `before` (the newest when not given), reaching back to the turn of event `focus` when that lies before them.
   * `first` is the page's first turn (the `before` of the page above it); `more` whether turns lie before it.
   */
  historyPage(convId: string, o: { turns: number; before?: number; focus?: number }): { events: StoredEvent[]; first: number | null; more: boolean } {
    const before = o.before ?? Number.MAX_SAFE_INTEGER;
    const ids = this.all<{ id: number }>('SELECT id FROM turns WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT ?', convId, before, o.turns);
    let first = ids.length ? ids[ids.length - 1]!.id : null;
    if (o.focus) {
      const at = this.get<{ turn_id: number }>('SELECT e.turn_id FROM events e JOIN turns t ON t.id = e.turn_id WHERE e.id=? AND t.conversation_id=?', o.focus, convId);
      if (at && at.turn_id < before && (first === null || at.turn_id < first)) first = at.turn_id;
    }
    if (first === null) return { events: [], first: null, more: false };
    const events = this.all<StoredEvent>(
      `SELECT e.id, t.conversation_id, e.type, e.payload, e.created_at FROM events e
       JOIN turns t ON t.id = e.turn_id
       WHERE t.conversation_id=? AND e.turn_id>=? AND e.turn_id<? ORDER BY e.id`, convId, first, before);
    const more = this.get('SELECT 1 FROM turns WHERE conversation_id=? AND id<? LIMIT 1', convId, first) !== null;
    return { events, first, more };
  }

  // --- project and personal memory (see memory.ts) ---
  /**
   * Whose personal memory a panel user's name stands for: their id, 'owner' for the owner, '' for nobody (an agent, an
   * approval) or a name no user has.
   */
  userKeyOf(name: string): string {
    if (name === 'owner') return 'owner';
    return name ? this.get<{ id: string }>('SELECT id FROM users WHERE name=?', name)?.id ?? '' : '';
  }
  /** One scope's memories, most recently changed first. */
  listMemories(scope: MemoryScope): Memory[] {
    const [where, arg] = scopeWhere(scope);
    return this.all(`SELECT * FROM memories WHERE ${where} ORDER BY updated_at DESC, id DESC`, arg);
  }
  /** Memories containing every term (case-insensitive for ASCII letters), most recently changed first. */
  searchMemories(scope: MemoryScope, terms: string[]): Memory[] {
    const [where, arg] = scopeWhere(scope);
    const like = terms.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ');
    return this.all(`SELECT * FROM memories WHERE ${where}${terms.length ? ` AND ${like}` : ''} ORDER BY updated_at DESC, id DESC`,
      arg, ...terms.map(likeTerm));
  }
  getMemory(id: number): Memory | null { return this.get('SELECT * FROM memories WHERE id=?', id); }
  addMemory(scope: MemoryScope, text: string, from: { conv?: string; title?: string; by?: string } = {}): Memory {
    const now = new Date().toISOString();
    const r = this.run('INSERT INTO memories (project_id,user_key,text,source_conv,source_title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
      'projectId' in scope ? scope.projectId : null, 'userKey' in scope ? scope.userKey : '', text, from.conv ?? '', from.title ?? '', from.by ?? '', now, now);
    return this.getMemory(Number(r.lastInsertRowid))!;
  }
  updateMemory(id: number, text: string): boolean {
    return Number(this.run('UPDATE memories SET text=?, updated_at=? WHERE id=?', text, new Date().toISOString(), id).changes) > 0;
  }
  deleteMemory(id: number): boolean { return Number(this.run('DELETE FROM memories WHERE id=?', id).changes) > 0; }
  /**
   * One scope's memories that contain any of `terms` (lowercased words; each also matches as the start of a longer
   * one), best match first (BM25), at most `limit`.
   */
  matchMemories(scope: MemoryScope, terms: string[], limit = 50): Memory[] {
    if (!terms.length) return [];
    if (this.fts) {
      const query = terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
      const [where, arg] = scopeWhere(scope);
      return this.all(`SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
        WHERE memories_fts MATCH ? AND m.${where} ORDER BY bm25(memories_fts) LIMIT ?`, query, arg, limit);
    }
    const scored = this.listMemories(scope).map((m) => {
      const words = m.text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
      return { m, n: terms.filter((t) => words.some((w) => w.startsWith(t))).length };
    });
    return scored.filter((s) => s.n).sort((a, b) => b.n - a.n).slice(0, limit).map((s) => s.m);
  }

  // --- scheduled prompts ---
  scheduleAuthor(convId: string, key: string): string | null {
    const conv = this.getConversation(convId);
    const project = conv && this.getProject(conv.project_id);
    if (!project) return null;
    if (key === 'owner') return 'owner';
    const user = this.getUser(key);
    return user && canOpen(user, project) ? user.name : null;
  }
  createSchedule(convId: string, s: { prompt: string; cron: string; enabled: boolean; nextRunAt: number | null; createdBy: string }): Schedule {
    const r = this.run('INSERT INTO schedules (conversation_id,prompt,cron,enabled,next_run_at,created_by,creator_key) VALUES (?,?,?,?,?,?,?)',
      convId, s.prompt, s.cron, s.enabled ? 1 : 0, s.enabled ? s.nextRunAt : null, s.createdBy, this.userKeyOf(s.createdBy));
    return this.getSchedule(Number(r.lastInsertRowid))!;
  }
  getSchedule(id: number): Schedule | null {
    const r = this.get<ScheduleRow>('SELECT * FROM schedules WHERE id=?', id);
    return r && toSchedule(r);
  }
  /** One chat's schedules, or every schedule when `convId` is omitted; with the project and chat names. */
  listSchedules(convId?: string): ScheduleSummary[] {
    const rows = this.db.prepare(`SELECT s.*, c.project_id, p.name AS project, ${TITLE} AS title FROM schedules s
      JOIN conversations c ON c.id = s.conversation_id JOIN projects p ON p.id = c.project_id
      WHERE ? IS NULL OR s.conversation_id = ? ORDER BY p.name, s.id`).all(convId ?? null, convId ?? null) as unknown as (ScheduleRow & Omit<ScheduleSummary, keyof Schedule>)[];
    return rows.map(toSchedule);
  }
  updateSchedule(id: number, s: { prompt: string; cron: string; enabled: boolean; nextRunAt: number | null }): void {
    this.run('UPDATE schedules SET prompt=?, cron=?, enabled=?, next_run_at=? WHERE id=?', s.prompt, s.cron, s.enabled ? 1 : 0, s.enabled ? s.nextRunAt : null, id);
  }
  deleteSchedule(id: number): boolean { return Number(this.run('DELETE FROM schedules WHERE id=?', id).changes) > 0; }
  /** Enabled schedules whose next run is due at `now`. */
  dueSchedules(now: number): Schedule[] {
    return this.all<ScheduleRow>('SELECT * FROM schedules WHERE enabled=1 AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at', now).map(toSchedule);
  }
  /** Record a run; `nextRunAt` null switches the schedule off (it would never fire again). */
  markScheduleRun(id: number, at: number, nextRunAt: number | null): void {
    this.run('UPDATE schedules SET last_run_at=?, next_run_at=?, enabled=CASE WHEN ? IS NULL THEN 0 ELSE enabled END WHERE id=?', at, nextRunAt, nextRunAt, id);
  }

  /**
   * Chats whose title, prompts or agent answers contain every term (case-insensitive for ASCII letters), newest first.
   * Only what a person reads is searched: commands, their output and tool calls are not.
   */
  search(terms: string[], o: { projectId?: string; limit?: number } = {}): SearchHit[] {
    const limit = o.limit ?? 50;
    const project = o.projectId ?? null;
    const likes = terms.map(likeTerm);
    const all = (col: string) => terms.map(() => `${col} LIKE ? ESCAPE '\\'`).join(' AND ');
    // Generated titles only: without one, the title is the first prompt, which the events below already cover.
    const titles = this.db.prepare(`SELECT 'title' AS kind, c.id AS conversation_id, c.project_id, p.name AS project,
        c.auto_title AS title, NULL AS event_id, NULL AS created_at FROM conversations c JOIN projects p ON p.id = c.project_id
        WHERE (? IS NULL OR c.project_id = ?) AND c.auto_title IS NOT NULL AND ${all('c.auto_title')} ORDER BY p.name, c.auto_title LIMIT ?`)
      .all(project, project, ...likes, limit) as unknown as SearchHit[];
    // The events that hold text: what was asked (user.prompt) and what the agent answered (an agent_message item).
    const events = this.db.prepare(`SELECT * FROM (SELECT
        CASE e.type WHEN 'user.prompt' THEN 'prompt' ELSE 'answer' END AS kind,
        t.conversation_id, c.project_id, p.name AS project, e.id AS event_id, e.created_at,
        CASE e.type WHEN 'user.prompt' THEN json_extract(e.payload, '$.text') ELSE json_extract(e.payload, '$.item.text') END AS text
      FROM events e JOIN turns t ON t.id = e.turn_id JOIN conversations c ON c.id = t.conversation_id JOIN projects p ON p.id = c.project_id
      WHERE (? IS NULL OR c.project_id = ?)
        AND (e.type = 'user.prompt' OR (e.type = 'item.completed' AND e.payload LIKE '%"agent_message"%'))
        AND json_valid(e.payload)
        AND (e.type = 'user.prompt' OR json_extract(e.payload, '$.item.type') = 'agent_message'))
      WHERE typeof(text) = 'text' AND ${all('text')} ORDER BY event_id DESC LIMIT ?`)
      .all(project, project, ...likes, limit) as unknown as SearchHit[];
    const titleOf = new Map(titles.map((t) => [t.conversation_id, t.title]));
    for (const e of events) {
      if (!titleOf.has(e.conversation_id)) titleOf.set(e.conversation_id, this.getConversation(e.conversation_id)?.title ?? null);
      e.title = titleOf.get(e.conversation_id) ?? null;
    }
    return [...titles.map((t) => ({ ...t, text: t.title ?? '' })), ...events].slice(0, limit);
  }

  /**
   * Mark rows left `running` by a crash as failed, and queue the prompts they ran again to resume in their session
   * (QueueItem.resume), ahead of the rest; return conversations that still have queued prompts. A prompt that was
   * itself resuming is not tried a third time: it may be what brings the server down.
   */
  resetRunning(): string[] {
    this.atomically(() => {
      this.run(`INSERT INTO queue (conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,resume,kind,schedule_creator,author_key,execution_id)
        SELECT conversation_id,prompt,attachments,author,on_behalf,from_conv,from_turn,1,kind,schedule_creator,author_key,execution_id FROM running_items WHERE resume=0 AND no_resume=0 ORDER BY rowid`);
      this.run('DELETE FROM running_items');
    });
    // Close each stale turn in the event stream too, or a replaying client would show it as still live.
    this.run(`INSERT INTO events (turn_id,type,payload,created_at) SELECT id, 'turn.failed',
      '{"type":"turn.failed","error":{"message":"gateway restarted while this turn was running"}}', ?
      FROM turns WHERE status='running'`, new Date().toISOString());
    this.run(`UPDATE turns SET status='failed', ended_at=CURRENT_TIMESTAMP WHERE status='running'`);
    this.run(`UPDATE conversations SET status='failed' WHERE status='running'`);
    return this.all<{ conversation_id: string }>('SELECT DISTINCT conversation_id FROM queue').map((r) => r.conversation_id);
  }
}
