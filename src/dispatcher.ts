import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { Accounts, DEFAULT_LIMIT_RE, isBusy, isLimit, retryAfter, retryAfterMs, windowsResetMs } from './accounts.js';
import { agentGitEnv, agentGitGuide, NO_ATTRIBUTION_ARGS } from './agent-git.js';
import { contextGuide, DEFAULT_COMPACT_TOKENS } from './context.js';
import { gitWriting } from './git-writing.js';
import { designHookArgs, excludeCache, mergeHookArgs } from './design-hook.js';
import { withHistory } from './chat-context.js';
import { customInvocation, customSkillPrompt,loadSkills, skillsGuide } from './skills.js';
import { filesGuide, mentionedTemplates, templatePrompt, templateWorkDir } from './templates.js';
import { runClaudeTurn } from './claude.js';
import { runTurn } from './codex.js';
import { loadConnections } from './databases.js';
import { loadHosts } from './ssh-hosts.js';
import { applyOps, extractionPrompt, memoryGuide, parseOps, pickFor } from './memory.js';
import { codexDiffs, rolloutFileChanges, type FileDiff } from './diff.js';
import { checkpoint as gitCheckpoint, isRepo, saveCheckpoint } from './git.js';
import type { McpLaunch } from './mcp-servers.js';
import { buildReviewPrompt, collectChange, isEarlierReview, parseVerdict, promptReview, reviewDiffDir, REVIEWER_ROLE, REVIEWER_TITLE, reviewerMessage, reviewKey, writeChangeFile } from './reviewer.js';
import { inheritedEnv, RAW, type CodexEvent } from './runner.js';
import { codexSessionInfo, findRollout, type LimitWindow } from './sessions.js';
import { CeilingError, EFFORTS, refuseChoice, refuseEffort, refuseModel, runOf, TOP_EFFORT } from './model-ceiling.js';
import { type Conversation, type Project, type QueueItem, type Store } from './store.js';
import { type Backend, BACKENDS } from './util.js';

export { withHistory } from './chat-context.js';

function codexMcpArgs(url: string) {
  return ['-c', `mcp_servers.dalang.url=${JSON.stringify(url)}`, '-c', 'mcp_servers.dalang.bearer_token_env_var="LZVR_MCP_TOKEN"',
    '-c', 'mcp_servers.dalang.default_tools_approval_mode="approve"'];
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const DB_GUIDE = `Databases: when asked to check, query or change data in a database, use the dalang MCP tools db_list_connections,
db_schema and db_query (in Claude Code they may need loading first: search your tools for "mcp__dalang"). Start with
db_list_connections to find the connection, db_schema for its tables and columns, then db_query. Do not connect any other
way (psql, mysql, mongosh, redis-cli, a script, or credentials from .env or config files) unless the person asks for that
explicitly. If the database is not in db_list_connections, or you may only read and need to write, say so instead of
working around it. A write that answers pending_approval waits for a person's approval: do not send it again.`;
const SSH_GUIDE = `Servers: when asked to run something on a server or VM, use the dalang MCP tools ssh_list_hosts and ssh_exec
(in Claude Code they may need loading first: search your tools for "mcp__dalang"). Dalang keeps the logins: do not look
for SSH keys, passwords or addresses yourself, and do not run ssh, scp or sshpass unless the person asks for that
explicitly. If the server is not in ssh_list_hosts, say so. A command that answers pending_approval waits for a person's approval:
do not send it again.`;
/** The abort reason of a turn shutdown() stopped (a person's cancel has the default one). */
const SHUTDOWN = 'shutdown';
/** Codex rollout files remembered by thread (see withCodexDiffs); the oldest is forgotten past this. */
const ROLLOUTS_KEPT = 500;
/** How much of a sub-agent's last answer goes into its report to the parent. */
const REPORT_MAX = 6000;

export interface LiveEvent { id: number; type: string; payload: string; created_at: string }


export interface DispatcherOpts {
  /** One CODEX_HOME per account, in failover order. */
  homes: string[];
  command?: string[];
  /** Claude Code accounts (CLAUDE_CONFIG_DIR), in failover order, and how to start the CLI. */
  claudeHomes?: string[];
  claudeCommand?: string[];
  env?: Record<string, string>;
  blockMs?: number;
  limitRe?: RegExp;
  /** The waits before trying a turn again when the model is at capacity (see isBusy); one retry per entry. */
  busyRetryMs?: number[];
  /** When set, each turn gets this MCP endpoint and a token bound to its conversation (see issueMcpToken). */
  mcpUrl?: string;
  /** Have the chat's agent give each new chat a short title from its first prompt (else the prompt itself is the title). */
  autoTitle?: boolean;
  /**
   * Project memory (see memory.ts): after each finished turn of a person's chat, keep what is worth keeping from it, when
   * Settings has it on (else only agents and people add memories). Every turn is shown the project's memory either way.
   */
  autoMemory?: boolean;
  /** 0 keeps native CLI settings. Applies only to chat turns, not title/memory/commit-message requests. */
  contextCompactTokens?: number;
  /** Snapshot the agent's folder before and after each turn, so a turn's changes can be shown and undone (default on). */
  checkpoints?: boolean;
  /** Where each chat's folder of files made for the person is (see filesDir); a temp folder when not set. */
  filesDir?: string;
  /** Dalang's own skills (see skills.ts), offered to every turn ahead of the account's own. */
  skillsDir?: string;
  /** Called after every turn (completed, failed or cancelled), e.g. to send a push notification. */
  onTurnEnd?: (e: { convId: string; project: string; status: string; lastMessage: string }) => void;
}

export interface ModelInfo { slug: string; name: string; description: string; efforts: string[] }

export function parseCodexModels(out: string): ModelInfo[] {
  const j = JSON.parse(out) as { models: { slug: string; display_name?: string; description?: string; visibility?: string; supported_reasoning_levels?: { effort: string }[] }[] };
  return j.models.filter((m) => m.visibility === 'list').map((m) => ({
    slug: m.slug, name: m.display_name ?? m.slug, description: m.description ?? '', efforts: (m.supported_reasoning_levels ?? []).map((r) => r.effort),
  }));
}

/** The model list from Claude Code's reply to an `initialize` control request, one JSON object per line. */
export function parseClaudeModels(out: string): ModelInfo[] {
  type M = { value: string; displayName?: string; description?: string; supportedEffortLevels?: string[] | null };
  for (const line of out.split('\n')) {
    let j: { type?: string; response?: { response?: { models?: M[] } } };
    try { j = JSON.parse(line); } catch { continue; }
    const models = j.type === 'control_response' ? j.response?.response?.models : undefined;
    // "default" is the CLI's own fallback, not a --model value; leaving the model unset already means that.
    if (models) return models.filter((m) => m.value !== 'default').map((m) => ({
      slug: m.value, name: m.displayName ?? m.value, description: m.description ?? '', efforts: m.supportedEffortLevels ?? [],
    }));
  }
  return [];
}

/** Wait `ms`, or less when `signal` aborts first (the turn was cancelled or Dalang is stopping). */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const t = setTimeout(finish, ms);
    function finish() { clearTimeout(t); signal.removeEventListener('abort', finish); done(); }
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** The first line of an answer, without the quotes, heading marks or final full stop agents like to add. */
export function cleanTitle(answer: string): string {
  const line = answer.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const bare = (s: string) => s.replace(/^["'`*]+|["'`*]+$/g, '').replace(/[.!。]+$/, '').trim();
  return bare(bare(line.replace(/^(?:#+\s*)?(?:title:\s*)?/i, ''))).slice(0, 80); // twice: `"Fix it".` as well as `"Fix it."`
}

export class Dispatcher {
  readonly accounts: Accounts;
  readonly claudeAccounts: Accounts;
  private modelCache = new Map<Backend, { at: number; list: ModelInfo[] }>();
  private active = new Map<string, AbortController>();
  /** The queue item each running turn came from (who asked for it). */
  private running = new Map<string, QueueItem>();
  /** Chats whose running turn is over and only finishing up (checkpoint, report): shutdown must not run it again. */
  private finishing = new Set<string>();
  /** Chats holding back their report to their parent until the sub-agents they gave work to are done. */
  private awaiting = new Set<string>();
  private bus = new EventEmitter();
  private stopping = false;
  /** Shutting down but letting running turns finish: queued prompts wait in the queue for after the restart. */
  private draining = false;
  private mcpTokens = new Map<string, { convId: string; author: string }>(); // token -> the turn it was minted for
  /**
   * The environment that makes git, gh, glab and ssh inside a turn work as the panel user it runs for (QueueItem.on_behalf,
   * by name; 'owner' = the server's own setup). Set by the app; unset, turns use whatever the server has.
   */
  gitEnvFor?: (name: string, projectId: string) => Record<string, string>;
  /** The other MCP servers (Settings → MCP) a turn sent by `authorKey` gets. Set by the app; unset, none. */
  mcpServersFor?: (authorKey: string, convId: string, lifetime: AbortSignal, personalOnly?: boolean) => McpLaunch | Promise<McpLaunch>;
  private rollouts = new Map<string, string>(); // Codex thread id -> its rollout file (the newest ROLLOUTS_KEPT)
  /** Per project, the memory extraction running last: they run one after another, each seeing what the one before kept. */
  private remembering = new Map<string, Promise<void>>();
  private hookTrustFlag: Promise<boolean> | null = null;

  constructor(private store: Store, private opts: DispatcherOpts) {
    this.accounts = new Accounts([...opts.homes], opts.blockMs); // own copy: accounts can be added while running
    this.claudeAccounts = new Accounts([...(opts.claudeHomes ?? [])], opts.blockMs);
    this.bus.setMaxListeners(0);
  }

  /**
   * Whether the Codex CLI knows `--dangerously-bypass-hook-trust`,
   * read once from `codex exec --help`: an unknown flag would fail every turn. Restart Dalang after updating Codex.
   */
  private codexTrustsHooks(): Promise<boolean> {
    this.hookTrustFlag ??= new Promise((resolve) => {
      const [cmd, ...pre] = this.opts.command ?? ['codex'];
      execFile(cmd!, [...pre, 'exec', '--help'], { env: { ...inheritedEnv(), ...this.opts.env }, timeout: 15_000, maxBuffer: 4e6 },
        (err, out) => resolve(!err && String(out).includes('--dangerously-bypass-hook-trust')));
    });
    return this.hookTrustFlag;
  }

  private accountsOf(backend: Backend): Accounts { return backend === 'claude' ? this.claudeAccounts : this.accounts; }

  /** The agent a new chat runs on: `prefer`, unless it has no account switched on and the other one does. */
  backendFor(prefer: Backend = 'codex'): Backend {
    const usable = (b: Backend) => this.accountsOf(b).list().some((a) => a.enabled);
    return usable(prefer) ? prefer : BACKENDS.find(usable) ?? prefer;
  }

  /** Carry the composer's most recent choice over to a new top-level chat in the same project. */
  chatBackend(projectId: string): Backend {
    return this.backendFor(this.store.listConversations(projectId).filter(c => !c.parent).at(-1)?.backend);
  }

  /** Usage windows last seen for an account (null until one of its turns reported them). */
  limitsFor(backend: Backend, name: string): { windows: LimitWindow[]; at: number } | null {
    try { return JSON.parse(this.store.getKv(`limits:${backend}:${name}`) ?? 'null'); } catch { return null; }
  }
  private recordLimits(backend: Backend, home: string, windows: LimitWindow[]): void {
    if (windows.length) this.store.setKv(`limits:${backend}:${basename(home)}`, JSON.stringify({ windows, at: Date.now() }));
  }

  /** Switch an account on or off for new turns. Returns false if there is no such account. */
  setEnabled(backend: Backend, name: string, enabled: boolean): boolean {
    const accounts = this.accountsOf(backend);
    const home = accounts.homes.find((h) => basename(h) === name);
    if (!home) return false;
    accounts.setEnabled(home, enabled);
    const off = new Set(this.disabledList());
    if (enabled) off.delete(`${backend}:${name}`); else off.add(`${backend}:${name}`);
    this.store.setKv('disabled_accounts', JSON.stringify([...off]));
    return true;
  }
  private disabledList(): string[] {
    try { return JSON.parse(this.store.getKv('disabled_accounts') ?? '[]') as string[]; } catch { return []; }
  }
  /** Re-apply the saved on/off switches once the accounts are loaded at startup. */
  loadDisabled(): void {
    for (const key of this.disabledList()) {
      const [backend, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      if (backend === 'codex' || backend === 'claude') this.setEnabled(backend, name, false);
    }
  }

  /** Start the next queued prompt if this conversation is idle. Safe to call any time. */
  kick(convId: string): void {
    if (this.stopping || this.draining || this.active.has(convId)) return;
    // A chat a person stopped (cancel): a report (QueueItem.kind) arriving after that waits in its queue instead of
    // starting it again, until something else is queued (the person going on), which then runs after it. Both are
    // kept in the store, so a restart holds it too.
    if (this.store.isHeld(convId)) {
      if (this.store.listQueue(convId).every((q) => q.kind === 'report')) return;
      this.store.setHeld(convId, false);
    }
    const item = this.store.popQueue(convId);
    if (!item) {
      // Nothing more will run in a chat that was deleted: forget what was kept for it.
      if (!this.store.getConversation(convId)) this.awaiting.delete(convId);
      return;
    }
    const ac = new AbortController();
    this.active.set(convId, ac);
    this.running.set(convId, item);
    void this.run(convId, item, ac)
      .catch((e) => console.error('dispatcher run failed', e))
      .finally(() => {
        this.active.delete(convId);
        this.running.delete(convId);
        this.finishing.delete(convId);
        try { this.store.endRunning(convId); this.kick(convId); } catch (e) { console.error('dispatcher kick failed', e); } // must not become an unhandled rejection
      });
  }

  /**
   * A bearer token that only works on /mcp and identifies the calling agent as running in `convId`.
   * The agent cannot choose who it is: the identity comes from the token, never from a header it sends.
   * `author` is the panel user who sent the turn's prompt ('owner' for the owner, '' for an agent or approval).
   */
  issueMcpToken(convId: string, author = ''): string {
    const token = randomBytes(32).toString('hex');
    this.mcpTokens.set(token, { convId, author });
    return token;
  }
  mcpConversation(token: string): string | null { return this.mcpTokens.get(token)?.convId ?? null; }
  mcpAuthor(token: string): string { return this.mcpTokens.get(token)?.author ?? ''; }
  revokeMcpToken(token: string): void { this.mcpTokens.delete(token); }

  /**
   * Stop for good. No new turn starts; running ones get up to `drainMs` to finish, then are queued again with `resume`
   * (so after the restart they continue in the same session) and killed (status `interrupted`). Resolves once nothing
   * runs, or after `timeoutMs` more.
   */
  async shutdown(drainMs = 0, timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    const idle = async (ms: number) => {
      const start = Date.now();
      while (this.active.size && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 25));
    };
    if (this.active.size && drainMs > 0) {
      console.log(`waiting up to ${Math.round(drainMs / 1000)}s for ${this.active.size} running turn(s) to finish before stopping`);
      await idle(drainMs);
    }
    this.stopping = true;
    for (const [convId, ac] of this.active) {
      // Queued again before the kill: stopping the agent and the checkpoint after it may outlast `timeoutMs`, and the
      // process exits then. One the person cancelled meanwhile is not resumed.
      const item = this.running.get(convId);
      if (item && !ac.signal.aborted && !this.finishing.has(convId)) {
        try { this.store.requeueResume(item); } catch (e) { console.error(`cannot queue chat ${convId} to resume`, e); }
      }
      ac.abort(SHUTDOWN);
    }
    await idle(timeoutMs);
  }

  // Show an isolated Workspace read as a live turn without queuing it for a project agent or crash resume.
  async workspaceRead(conv: string, question: string, author: string,
    run: (signal: AbortSignal) => Promise<string | undefined>) {
    const ac = new AbortController();
    const turn = this.store.startTurn(conv, question);
    this.active.set(conv, ac);
    try {
      this.store.setStatus(conv, 'running');
      this.emit(conv, turn, { type: 'user.prompt', text: question, source: 'user', author });
      const answer = await run(ac.signal);
      if (!this.store.getConversation(conv)) return;
      const ok = answer !== undefined && !ac.signal.aborted;
      if (ok) this.emit(conv, turn, { type: 'item.completed', item: { type: 'agent_message', text: answer } });
      else this.emit(conv, turn, { type: 'turn.failed', error: { message: 'Workspace query interrupted or unavailable.' } });
      this.store.endTurn(turn, ok ? 'completed' : 'failed', null);
      this.store.setStatus(conv, ok ? 'idle' : 'failed');
      this.emit(conv, turn, { type: 'turn.status', status: ok ? 'idle' : 'failed' });
    } finally {
      this.active.delete(conv);
      this.kick(conv);
    }
  }

  isRunning(convId: string): boolean { return this.active.has(convId); }
  /** The chats with a turn running now, longest running first. */
  runningIds(): string[] { return [...this.active.keys()]; }
  /** Whether a restart or stop is under way: running turns may finish, new ones wait. */
  isStopping(): boolean { return this.draining || this.stopping; }

  /** The chat's folder of files its agent makes for the person (see templateWorkDir): served by the chat's download route. */
  filesDir(convId: string): string { return templateWorkDir(convId, this.opts.filesDir); }

  cancel(convId: string): boolean {
    const ac = this.active.get(convId);
    if (!ac) return false;
    ac.abort();
    // Held (see kick); stopped on purpose: a crash now must not run it again.
    try { this.store.setHeld(convId, true); this.store.preventResume(convId); } catch { /* the chat is being deleted */ }
    return true;
  }

  subscribe(convId: string, fn: (e: LiveEvent) => void): () => void {
    this.bus.on(convId, fn);
    return () => this.bus.off(convId, fn);
  }

  /**
   * The models the CLI offers, cached 10 minutes. Empty if it cannot say (the panel falls back to free text).
   * Codex: `codex debug models`. Claude Code: the `initialize` reply of its stream-json control protocol (what /model lists).
   * Every account is asked and the longest list wins: the CLI's server-side experiments can give one account a picker
   * with only the aliases (opus/sonnet/haiku) while the others list every model.
   */
  async models(backend: Backend = 'codex'): Promise<ModelInfo[]> {
    const cached = this.modelCache.get(backend);
    if (cached && Date.now() - cached.at < 600_000) return cached.list;
    const homes = this.accountsOf(backend).homes;
    const answers = await Promise.all((homes.length ? homes : [null]).map((home) => this.modelsOf(backend, home)));
    const ok = answers.filter((a) => a.ok || a.list.length);
    const list = ok.reduce<ModelInfo[]>((best, a) => (a.list.length > best.length ? a.list : best), []);
    if (ok.length) this.modelCache.set(backend, { at: Date.now(), list });
    return list;
  }

  /**
   * `effort` brought down to the highest one `model` on `backend` takes, for an effort handed over from a chat on
   * another model or CLI: first to the CLI's own top (Codex has no max), then to what its model list gives for the
   * model (its CLI's default model when null, any of its models when that is unknown too), when it lists it.
   */
  async fitEffort(backend: Backend, model: string | null, effort: string): Promise<string> {
    const below = (e: string, ok: (x: string) => boolean) => {
      const at = EFFORTS.indexOf(e as never);
      return at < 0 || ok(e) ? e : EFFORTS.slice(0, at).reverse().find(ok) ?? e;
    };
    const top = EFFORTS.indexOf(TOP_EFFORT[backend] as never);
    const capped = below(effort, (x) => EFFORTS.indexOf(x as never) <= top);
    const list = await this.models(backend).catch(() => [] as ModelInfo[]);
    const slug = model || this.store.getDefaultModel(backend) || null;
    const known = slug ? list.find((m) => m.slug === slug)?.efforts : [...new Set(list.flatMap((m) => m.efforts))];
    return known?.length ? below(capped, (x) => known.includes(x)) : capped;
  }

  /** What one account's CLI lists; `ok` is false when the CLI failed (missing, timed out). */
  private modelsOf(backend: Backend, home: string | null): Promise<{ ok: boolean; list: ModelInfo[] }> {
    const claude = backend === 'claude';
    const [cmd, ...pre] = (claude ? this.opts.claudeCommand : this.opts.command) ?? [claude ? 'claude' : 'codex'];
    const args = claude ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['debug', 'models'];
    const homeEnv = home ? { [claude ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: home } : {};
    return new Promise((done) => {
      const child = execFile(cmd!, [...pre, ...args], { env: { ...inheritedEnv(), ...this.opts.env, ...homeEnv }, timeout: 30_000, maxBuffer: 8e6 }, (err, out) => {
        let list: ModelInfo[] = [];
        try { list = claude ? parseClaudeModels(out) : parseCodexModels(out); } catch { /* not JSON / CLI missing */ }
        done({ ok: !err, list });
      });
      // Claude answers `initialize` and exits at end of input; Codex reads nothing, so it must not wait on stdin either.
      child.stdin?.on('error', () => {}); // EPIPE when the CLI is missing or exits early
      if (claude) child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
      child.stdin?.end();
    });
  }

  /**
   * One throwaway request outside any chat, e.g. drafting a commit message: read-only, no tools by default, no session kept
   * (so nothing shows up to adopt or resume). Tries each account once, skipping ones at their limit. Returns the answer.
   */
  async ask(backend: Backend, prompt: string, o: { cwd: string; model?: string; effort?: string; timeoutMs?: number; signal?: AbortSignal; isolated?: boolean; queryMcp?: { url: string; token: string } }): Promise<string> {
    const claude = backend === 'claude';
    const accounts = this.accountsOf(backend);
    const model = o.model || this.store.getDefaultModel(backend);
    const effort = o.effort || this.store.getDefaultEffort(backend);
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 120_000);
    const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
    signal.throwIfAborted();
    let error = accounts.homes.length ? accounts.exhaustedReason() : `no ${claude ? 'Claude Code' : 'Codex'} account has been added yet`;
    for (let home = accounts.pick(); home; home = accounts.pick()) {
      const extraArgs = claude
        ? ['--no-session-persistence', '--tools', '']
        : ['--ephemeral', ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : [])];
      const db = o.queryMcp;
      const env = db ? { ...this.opts.env, LZVR_MCP_TOKEN: db.token } : this.opts.env;
      if (o.isolated || db) {
        if (claude) extraArgs.push('--disable-slash-commands', '--settings', '{"disableAllHooks":true}');
        else extraArgs.push('--ignore-user-config', '--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'web_search="disabled"',
          '-c', 'features.multi_agent=false', '-c', 'features.view_image=false', '-c', 'features.image_generation=false', '-c', 'features.goals=false');
      }
      if (db && !claude) extraArgs.push(...codexMcpArgs(db.url));
      const events = claude
        ? runClaudeTurn({ command: this.opts.claudeCommand, home, env, mcpUrl: db?.url, cwd: o.cwd, sandbox: 'read-only', prompt, model, effort, extraArgs, signal })
        : runTurn({ command: this.opts.command, home, env, cwd: o.cwd, sandbox: 'read-only', prompt, extraArgs, signal });
      let answer = '';
      let limited = false;
      error = 'the agent gave no answer';
      for await (const ev of events) {
        const item = ev.item as { type?: string; text?: unknown } | undefined;
        if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') answer = item.text;
        if (ev.type === 'turn.failed' || ev.type === 'error' || ev.type === 'process.exit') {
          const e = ev as { error?: { message?: string }; message?: string; stderr?: string };
          error = String(e.error?.message ?? e.message ?? e.stderr ?? ev.type).slice(-500);
          if (!limited && isLimit(ev, this.opts.limitRe ?? DEFAULT_LIMIT_RE)) {
            limited = true;
            accounts.block(home, retryAfterMs(ev, this.opts.blockMs ?? 60 * 60 * 1000));
          }
        }
      }
      if (signal.aborted) throw new Error('no answer within the time limit');
      if (answer.trim()) return answer;
      if (!limited) break;
    }
    throw new Error(error);
  }

  /** Ask for a short title for a chat from its first prompt and store it. On failure the first prompt stays the title. */
  private async titleChat(conv: Conversation, turnId: number, cwd: string, prompt: string): Promise<void> {
    const ask = 'Write a short title for a chat that starts with the request below: at most 6 words, in the same language '
      + 'as the request, naming what it is about. No quotes, no punctuation at the end. Do not run any tools. Reply with the '
      + `title only.\n\nRequest:\n${prompt.slice(0, 4000)}`;
    try {
      const title = cleanTitle(await this.ask(conv.backend, ask, { cwd, model: conv.model, effort: conv.effort, timeoutMs: 60_000 }));
      if (!title || !this.store.getConversation(conv.id)) return; // nothing usable, or the chat was deleted meanwhile
      this.store.setTitle(conv.id, title);
      this.emit(conv.id, turnId, { type: 'conversation.title', title });
    } catch (e) {
      console.warn(`could not title chat ${conv.id}: ${(e as Error).message}`);
    }
  }

  /**
   * Keep what is worth keeping from one finished exchange in its project's memory, and the preferences `author` (the
   * panel user who wrote the prompt; '' for none) gave in their own (see memory.ts). Runs after the turn, one at a time
   * per project; a failure is only logged. Resolves when this one is done.
   */
  remember(conv: Conversation, project: Project, prompt: string, answer: string, author: string): Promise<void> {
    const policy = this.store.getMemoryPolicy();
    const userKey = policy.user ? this.store.userKeyOf(author) : '';
    const job = async () => {
      if (!this.store.getProject(project.id)) return; // deleted meanwhile
      const picked = pickFor(this.store, project.id, userKey, `${prompt}\n${answer}`, true);
      const shown = [...picked.project.shown, ...(picked.user?.shown ?? [])];
      const ask = extractionPrompt(project.name, { project: picked.project.shown, user: picked.user?.shown ?? null }, prompt, answer);
      try {
        const reply = await this.ask(conv.backend, ask, {
          cwd: project.path, model: policy.models[conv.backend] || conv.model, effort: policy.effort || conv.effort, timeoutMs: 180_000,
        });
        const ops = parseOps(reply, new Set(shown.map((m) => m.id)), !!userKey);
        if (!ops) throw new Error(`no JSON in the answer: ${reply.slice(0, 200)}`);
        if (!this.store.getProject(project.id)) return;
        applyOps(this.store, ops, { projectId: project.id, userKey },
          { conv: conv.id, title: this.store.getConversation(conv.id)?.title ?? conv.title ?? '', by: author });
      } catch (e) {
        console.warn(`could not update the memory of project ${project.name} from chat ${conv.id}: ${(e as Error).message}`);
      }
    };
    const next = (this.remembering.get(project.id) ?? Promise.resolve()).then(job);
    this.remembering.set(project.id, next);
    void next.finally(() => { if (this.remembering.get(project.id) === next) this.remembering.delete(project.id); });
    return next;
  }

  private emit(convId: string, turnId: number, ev: CodexEvent | { type: 'turn.status'; status: 'idle' | 'failed' }): void {
    const payload = (ev as { [RAW]?: string })[RAW] ?? JSON.stringify(ev);
    const id = this.store.addEvent(turnId, ev.type, payload);
    const created_at = this.store.eventCreatedAt(id) ?? new Date().toISOString();
    this.bus.emit(convId, { id, type: ev.type, payload, created_at } satisfies LiveEvent);
  }

  /**
   * Codex's exec JSON only names the changed files; the diffs are in the session's rollout, which Codex writes at about
   * the same moment, so wait for it briefly. Without a match the event goes out as it is.
   */
  private async withCodexDiffs(ev: CodexEvent, threadId: string | null, sinceMs: number, used: Set<string>): Promise<CodexEvent> {
    const item = ev.item as { changes?: FileDiff[] };
    const home = this.accounts.primary();
    if (!threadId || !home || !Array.isArray(item.changes) || !item.changes.length) return ev;
    for (let i = 0; i < 8; i++) {
      if (i) await new Promise((r) => setTimeout(r, 125));
      const file = this.rollouts.get(threadId) ?? findRollout(home, threadId);
      if (!file) continue;
      this.rollouts.set(threadId, file);
      if (this.rollouts.size > ROLLOUTS_KEPT) this.rollouts.delete(this.rollouts.keys().next().value!);
      const changes = codexDiffs(item.changes, rolloutFileChanges(file, sinceMs), used);
      if (changes) return { ...ev, item: { ...item, changes } };
    }
    return ev;
  }

  /** A checkpoint of the folder (see saveCheckpoint). Never fails the turn: one that cannot be taken is only logged. */
  private async checkpoint(cwd: string, convId: string, name: string): Promise<void> {
    if (!this.store.getConversation(convId)) return; // deleted meanwhile: its checkpoints are being dropped
    try { await saveCheckpoint(cwd, convId, name); } catch (e) { console.warn(`no checkpoint ${name} for chat ${convId}: ${(e as Error).message}`); }
  }

  private async run(convId: string, item: QueueItem, ac: AbortController): Promise<void> {
    const found = this.store.getConversation(convId);
    const project = found && this.store.getProject(found.project_id);
    if (!found || !project) return; // deleted while queued
    let conv = found;

    const claude = conv.backend === 'claude';
    // A reviewer reads its chat's folder and never writes: read-only, so no checkpoints either.
    const reviewer = conv.role === REVIEWER_ROLE;
    const reviewed = reviewer ? this.store.getConversation(conv.parent ?? '') : null;
    const cwd = (reviewer ? reviewed?.worktree : conv.worktree) ?? project.path; // a chat with its own worktree never touches the project folder
    const sandbox = reviewer ? 'read-only' : project.sandbox;
    const accounts = claude ? this.claudeAccounts : this.accounts;
    const label = claude ? 'Claude Code' : 'Codex';
    // Claude Code takes no image flag: it opens attached images itself from the path in the prompt.
    const images = claude ? [] : item.attachments.filter((p) => IMAGE_EXT.has(extname(p).toLowerCase()));
    const others = item.attachments.filter((p) => !images.includes(p));
    // `/custom <name>` becomes that skill's instructions (see skills.ts); what the chat shows stays what was typed.
    const customSkills = this.store.getCustomSkills();
    // `@template:<name>` adds how to fill that template (templates.ts), to a request only: not to a report coming back,
    // nor for a reviewer, whose prompt quotes the request.
    const fills = !reviewer && item.kind !== 'report';
    const templates = fills ? this.store.getTemplates() : [];
    const typed = customSkillPrompt(item.prompt, customSkills);
    const said = fills ? templatePrompt(typed, templates, this.filesDir(convId)) : typed;
    const prompt = others.length
      ? `${said}\n\nAttached files:\n${others.map((p) => `- ${p}`).join('\n')}`
      : said;

    const started = performance.now();
    const turnId = this.store.startTurn(convId, item.prompt, item.from_turn ?? null, item.execution_id);
    let failed = false;
    let usage: unknown = null;
    let lastMessage = '';
    let checkpoints = false;
    let mcpToken: string | null = null;
    const mcpLifetime = new AbortController();
    try {
      this.store.setStatus(convId, 'running');
      if (!reviewer) conv = await this.holdBelowParents(conv);
      const model = conv.model || this.store.getDefaultModel(conv.backend);
      const effort = conv.effort || this.store.getDefaultEffort(conv.backend);
      const current = { backend: conv.backend, model };
      const previous = this.store.lastTurnSelection(convId);
      const changed = previous && (previous.backend !== current.backend || previous.model !== current.model);
      this.emit(convId, turnId, { type: 'turn.selection', current, ...(changed && { previous }) });
      const source = item.from_conv || item.kind === 'report' ? 'agent' : item.schedule_creator ? 'scheduled'
        : item.author ? 'user' : 'unknown';
      this.emit(convId, turnId, { type: 'user.prompt', text: item.prompt, source, ...(item.author && { author: item.author }), ...(item.resume && { resumed: true }),
        ...(item.attachments.length > 0 && { attachments: item.attachments }) }); // so replayed history shows what was asked
      if (this.opts.autoTitle && !conv.auto_title && this.store.listTurns(convId).length === 1) {
        void this.titleChat(conv, turnId, cwd, item.prompt); // alongside the turn: it must not hold it up
      }
      checkpoints = this.opts.checkpoints !== false && sandbox !== 'read-only' && (await isRepo(cwd).catch(() => false));
      if (checkpoints) await this.checkpoint(cwd, convId, `${turnId}-before`);
      // A new request of the person (not a reviewer's or sub-agent's report coming back, nor a turn a restart cut off
      // going on) starts what the reviewer checks: what was typed, and apart from it a custom skill's instructions.
      if (!conv.parent && !item.resume && item.kind !== 'report') {
        const instructions = customInvocation(item.prompt, customSkills)?.skill?.content;
        this.store.setReview(convId, { request: item.prompt, base: `${turnId}-before`, rounds: 0, reviewer: '', ...(instructions && { instructions }) });
      }
      // Did an earlier attempt of THIS turn already do something (run a command, answer, ...)? One a restart cut off may have.
      let workDone = !!item.resume;
      let cutBy = item.resume ? 'Dalang restarted' : 'its account hit a usage limit';
      const busyWaits = [...(this.opts.busyRetryMs ?? [15_000, 30_000, 60_000])]; // what is left of them for this turn
      // Optional: let the agent call this gateway's MCP endpoint, as exactly this conversation.
      mcpToken = this.opts.mcpUrl ? this.issueMcpToken(convId, item.author) : null;
      // The agent's own git commands (commit, push) work as the user this turn runs for, never as someone else.
      const gitEnv = this.gitEnvFor?.(item.on_behalf || item.author, project.id) ?? {};
      // `codex exec` cannot ask before an MCP call (it fails with "requires approval, but approval policy is never"), so
      // the gateway's tools are approved up front; the per-turn token already limits them to what this chat may do.
      const extraArgs = this.opts.mcpUrl && !claude ? codexMcpArgs(this.opts.mcpUrl) : [];
      // Approved Workspace tasks must not inherit MCP servers from the CLI account's configuration.
      if (item.execution_id && !claude) extraArgs.push('--ignore-user-config');
      const servers = await this.mcpServersFor?.(item.author_key, convId, AbortSignal.any([ac.signal, mcpLifetime.signal]), !!item.execution_id);
      const compactTokens = this.opts.contextCompactTokens ?? DEFAULT_COMPACT_TOKENS;
      if (servers && !claude) extraArgs.push(...servers.codexArgs);
      if (!claude) {
        if (compactTokens > 0) extraArgs.push('-c', `model_auto_compact_token_limit=${compactTokens}`);
        if (model) extraArgs.push('-m', model);
        if (effort) extraArgs.push('-c', `model_reasoning_effort="${effort}"`);
      }
      // Whether the agent may commit and push itself (else the person does it from the panel): told, and blocked in its git.
      const agentGit = this.store.getAgentGit();
      const skills = this.opts.skillsDir ? loadSkills(this.opts.skillsDir) : [];
      // Claude Code reads outside its folder only from directories it was given.
      if (claude && skills.length) extraArgs.push(`--add-dir=${this.opts.skillsDir}`);
      const filled = mentionedTemplates(typed, templates);
      if (claude) for (const dir of new Set(filled.map((t) => dirname(t.file)))) extraArgs.push(`--add-dir=${dir}`);
      // Files made for the person (an export, a filled template) go outside the project, in the chat's own folder
      // (filesDir, see filesGuide): Claude Code writes there only if given the folder, and so does Codex in its
      // workspace-write sandbox, which otherwise writes to the project and temp folders only.
      // Also in a turn that takes a report (a sub-agent's, a reviewer's): what the agent does with it may be such a file.
      const makesFiles = !reviewer && sandbox !== 'read-only';
      if (makesFiles || filled.length) {
        mkdirSync(this.filesDir(convId), { recursive: true });
        if (claude) extraArgs.push(`--add-dir=${this.filesDir(convId)}`);
        else if (sandbox === 'workspace-write') extraArgs.push('--add-dir', this.filesDir(convId));
      }
      // A reviewer reads the whole change from its diff file (writeChangeFile), outside the folder.
      if (claude && reviewer) extraArgs.push(`--add-dir=${reviewDiffDir(conv.id)}`);
      const guide = [
        // A reviewer's MCP only reads (see REVIEWER_TOOLS in mcp.ts): no sub-agents, databases, servers or memory_save.
        ...(mcpToken ? [reviewer ? '' : this.orchestratorGuide(conv, project.id), reviewer ? '' : this.databaseGuide(), reviewer ? '' : this.sshGuide()] : []),
        // The person's own memories go with the turns they asked for, also those an agent or an approval queued for them.
        memoryGuide(pickFor(this.store, project.id, this.store.userKeyOf(item.author || item.on_behalf), item.prompt), !!mcpToken && !reviewer, !!this.opts.autoMemory && this.store.getMemoryPolicy().auto),
        skillsGuide(skills),
        agentGitGuide(agentGit, gitWriting),
        makesFiles ? filesGuide(this.filesDir(convId)) : '',
        ...(compactTokens > 0 ? [contextGuide(mcpToken ? convId : undefined)] : []),
      ].filter(Boolean).join('\n\n');
      // Impeccable's design detector after UI edits (see design-hook.ts), in turns that may write.
      const design = sandbox === 'read-only' ? null
        : designHookArgs(this.store.getDesignHook(), this.opts.skillsDir, conv.backend, [...new Set([cwd, project.path])]);
      if (design && (claude || await this.codexTrustsHooks())) {
        await excludeCache(cwd);
        extraArgs.push(...design);
      }
      // An agent that may commit or push does not sign what it makes (Claude Code would; Codex is told, like Claude Code).
      if (claude && (agentGit.commit || agentGit.push)) extraArgs.splice(0, extraArgs.length, ...mergeHookArgs(extraArgs, NO_ATTRIBUTION_ARGS));
      // One attempt per account: a usage limit moves the SAME turn to the next account, resuming the thread.
      while (!ac.signal.aborted) {
        const home = accounts.pick();
        if (!home) {
          failed = true;
          this.emit(convId, turnId, {
            type: 'account.exhausted',
            message: accounts.homes.length === 0
              ? `no ${label} account has been added yet: add one in the panel and sign in`
              : accounts.exhaustedReason(),
          });
          break;
        }
        this.emit(convId, turnId, { type: 'account.selected', account: basename(home) });
        failed = false;
        let completed = false;
        let limited = false;
        let busy = false;
        let limitMs: number | null = null; // how long the limit lasts, when the failure says
        let windows: LimitWindow[] = []; // the account's usage as the CLI last reported it in this attempt
        let worked = false;
        const threadId = this.store.getConversation(convId)?.thread_id ?? null;
        const attemptStart = Date.now() - 1000;
        const usedDiffs = new Set<string>();
        // After work has already happened, resending the bare request makes the agent redo it (commits, deploys...).
        const asked = workDone
          ? `Continue where you left off. An earlier attempt of this request was interrupted when ${cutBy}. ` +
            `Check what is already done and do not repeat completed steps.\n\nOriginal request:\n${prompt}`
          : prompt;
        // No session yet in a chat that already has turns (it moved to this CLI, or its first ones never got one): the
        // new session is told the chat so far, else it starts knowing nothing of it.
        const attemptPrompt = threadId ? asked : withHistory(this.store.priorTurns(convId, turnId), asked,
          mcpToken ? { conversationId: convId, beforeTurn: turnId } : undefined);
        const turnEnv = { ...this.opts.env, ...servers?.env, ...gitEnv,
          ...(claude && compactTokens > 0 && { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactTokens) }),
          ...(mcpToken && { LZVR_MCP_TOKEN: mcpToken }) };
        const env = { ...turnEnv, ...agentGitEnv(agentGit, { ...process.env, ...turnEnv }) };
        // The guide goes in a file, not on the command line: with every skill listed it is past Windows' 32k limit
        // (spawn ENAMETOOLONG). Codex has no file flag for it, so it gets a profile in its home (`-p`, read from there).
        const guideFile = guide ? join(home, claude ? `dalang-${turnId}.md` : `dalang-${turnId}.config.toml`) : null;
        // A JSON string is also a valid TOML basic string.
        if (guideFile) {
          mkdirSync(home, { recursive: true });
          writeFileSync(guideFile, claude ? guide : `developer_instructions = ${JSON.stringify(guide)}\n`);
        }
        const args = guideFile ? [...extraArgs, ...(claude ? ['--append-system-prompt-file', guideFile] : ['-p', `dalang-${turnId}`])] : extraArgs;
        const events = claude
          ? runClaudeTurn({
            command: this.opts.claudeCommand, home, env, cwd, sandbox, threadId,
            prompt: attemptPrompt, model, effort, mcpUrl: this.opts.mcpUrl, mcpServers: servers?.claudeServers, extraArgs: args.length ? args : undefined, signal: ac.signal,
          })
          : runTurn({
            command: this.opts.command, home, extraArgs: args, env, cwd, sandbox, threadId,
            prompt: attemptPrompt, images, signal: ac.signal,
          });
        try {
          for await (let ev of events) {
            if (!claude && ev.type === 'item.completed' && (ev.item as { type?: string } | undefined)?.type === 'file_change') {
              ev = await this.withCodexDiffs(ev, this.store.getConversation(convId)?.thread_id ?? null, attemptStart, usedDiffs);
            }
            if (ev.type === 'account.limits') { windows = ev.windows as LimitWindow[]; this.recordLimits('claude', home, windows); continue; }
            if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') this.store.setThread(convId, ev.thread_id);
            if (ev.type === 'context.usage' || ev.type === 'context.compacted') {
              ev = { ...ev, backend: conv.backend, thread_id: this.store.getConversation(convId)?.thread_id };
            }
            if (ev.type.startsWith('item.')) worked = true;
            if (ev.type === 'turn.completed') { usage = ev.usage ?? null; failed = false; completed = true; }
            const msg = ev.item as { type?: string; text?: unknown } | undefined;
            if (ev.type === 'item.completed' && msg?.type === 'agent_message' && typeof msg.text === 'string') lastMessage = msg.text;
            if (ev.type === 'turn.failed' || ev.type === 'error' || ev.type === 'process.exit') {
              failed = true;
              if (!limited && isLimit(ev, this.opts.limitRe ?? DEFAULT_LIMIT_RE)) {
                limited = true;
                limitMs = retryAfter(ev);
              }
              if (!limited && isBusy(ev)) busy = true;
            }
            this.emit(convId, turnId, ev);
          }
        } finally {
          if (guideFile) rmSync(guideFile, { force: true });
        }
        if (!claude) { // Codex's active-context samples and rate-limit windows live in its session rollout.
          const t = this.store.getConversation(convId)?.thread_id;
          if (t) {
            const info = codexSessionInfo(home, t);
            this.recordLimits('codex', home, windows = info.limits);
            if (info.compactedAt && Date.parse(info.compactedAt) >= attemptStart && !this.store.hasContextCompaction(convId, t, info.compactedAt)) {
              this.emit(convId, turnId, { type: 'context.compacted', backend: 'codex', thread_id: t, native_id: info.compactedAt });
            }
            if (info.context) this.emit(convId, turnId, { type: 'context.usage', backend: 'codex', thread_id: t, ...info.context });
          }
        }
        if (limited && !completed && !ac.signal.aborted) {
          // Not said in the failure: until the used-up usage window resets, else the configured time.
          accounts.block(home, limitMs ?? windowsResetMs(windows) ?? this.opts.blockMs ?? 60 * 60 * 1000);
          this.emit(convId, turnId, { type: 'account.switched', from: basename(home) });
          workDone ||= worked;
          cutBy = 'its account hit a usage limit';
          continue;
        }
        // The model is full on the provider's side: every account would get the same answer, so wait and try again.
        const wait = busy && !limited && !completed && !ac.signal.aborted ? busyWaits.shift() : undefined;
        if (wait !== undefined) {
          this.emit(convId, turnId, { type: 'model.busy', retryInMs: wait });
          await abortableSleep(wait, ac.signal);
          workDone ||= worked;
          cutBy = 'the model was at capacity';
          continue;
        }
        break;
      }
    } catch (e) {
      failed = true;
      if (e instanceof CeilingError) lastMessage = e.message;
      this.emit(convId, turnId, { type: 'process.exit', code: -1, stderr: String(e) });
    } finally {
      mcpLifetime.abort();
      if (mcpToken) this.revokeMcpToken(mcpToken);
    }
    // From here the turn has ended: a shutdown now lets it finish up instead of queuing it to run again.
    this.finishing.add(convId);
    this.store.preventResume(convId);
    const cancelled = ac.signal.aborted;
    const interrupted = cancelled && ac.signal.reason === SHUTDOWN;
    const status = interrupted ? 'interrupted' : cancelled ? 'cancelled' : failed ? 'failed' : 'completed';
    if (checkpoints) await this.checkpoint(cwd, convId, `${turnId}-after`);
    this.store.endTurn(turnId, status, usage);
    if (item.execution_id) console.info(JSON.stringify({ event: 'workspace_worker', tool: 'start_job', execution_id: item.execution_id,
      resumed: !!item.resume, status, elapsed_ms: Math.round(performance.now() - started) }));
    if (!this.store.getConversation(convId)) return; // deleted while it ran: no one to tell, nothing to report
    const conversationStatus = failed && !cancelled ? 'failed' : 'idle';
    this.store.setStatus(convId, conversationStatus);
    this.emit(convId, turnId, { type: 'turn.status', status: conversationStatus });
    if (interrupted) return; // shutting down: no notification, shutdown queued the turn to go on after the restart
    // A sub-agent's work comes back to its parent, whose turn reading the report is remembered instead.
    if (this.opts.autoMemory && status === 'completed' && !conv.parent && lastMessage.trim() && this.store.getMemoryPolicy().auto) {
      void this.remember(conv, project, item.prompt, lastMessage, item.author);
    }
    if (reviewer) this.finishReview(conv, item, status, lastMessage);
    else {
      try { this.reportToParent(convId, item, status, lastMessage); } catch (e) { console.error('sub-agent report failed', e); }
      if (status === 'completed' && checkpoints && !conv.parent) {
        this.startReview(conv, cwd, lastMessage, item).catch((e) => console.error(`review of chat ${convId} failed`, e));
      }
    }
    try { this.opts.onTurnEnd?.({ convId, project: project.name, status, lastMessage }); } catch (e) { console.error('onTurnEnd failed', e); }
  }

  /**
   * With sub-agents on 'auto', what a turn is told about starting them itself: the guide, then what this chat may still
   * do. Empty when it is not to be told (mode 'asked', sub-agents off, or this chat at the depth limit).
   */
  /**
   * While any SQL editor connection is open to agents, a turn is told to reach databases through the gateway's db_*
   * tools (which keep to each connection's access, approvals and log) instead of a client or credentials of its own.
   */
  databaseGuide(): string {
    return loadConnections(this.store).some((c) => c.agent !== 'off') ? DB_GUIDE : '';
  }

  /** While any SSH host is open to agents, a turn is told to run commands on servers through the gateway's ssh_* tools. */
  sshGuide(): string {
    return loadHosts(this.store).some((h) => h.agent !== 'off') ? SSH_GUIDE : '';
  }

  /**
   * A sub-agent never runs above any chat over it, also when one of those moved down after starting it (or a person
   * moved it up). Model and effort come down apart, each to the lowest of the chats above: the model only on the same
   * CLI (a name means nothing to the other one), the effort anywhere. What still runs above then fails the turn with
   * the reason, which goes to its parent as the report.
   */
  private async holdBelowParents(conv: Conversation): Promise<Conversation> {
    const ups: Conversation[] = [];
    for (let up = this.store.getConversation(conv.parent); up && ups.length < 100; up = this.store.getConversation(up.parent)) ups.push(up);
    for (const up of ups) {
      const cap = runOf(this.store, up);
      const same = up.backend === conv.backend;
      if (same && refuseModel(runOf(this.store, this.store.getConversation(conv.id)!), cap)) this.store.setModel(conv.id, cap.model ?? '');
      const now = runOf(this.store, this.store.getConversation(conv.id)!);
      if (refuseEffort(now, cap)) this.store.setEffort(conv.id, cap.effort ? await this.fitEffort(conv.backend, now.model, cap.effort) : same ? '' : 'low');
    }
    const c = this.store.getConversation(conv.id)!;
    for (const up of ups) {
      const why = refuseChoice(runOf(this.store, c), runOf(this.store, up));
      if (why) throw new CeilingError(`This sub-agent did not run: it may not run above chat ${up.id} (${why}). Lower it with set_model, then send the task again.`);
    }
    return c;
  }

  /**
   * While a turn may still start a sub-agent, one line on the limits it works in. When and how to is the
   * orchestrating-subagents skill's to say: the agent reads it when the task looks like it could be split.
   */
  orchestratorGuide(conv: Conversation, projectId: string): string {
    const p = this.store.getSubagentPolicy();
    if (!p.maxChildren || this.store.depthOf(conv.id) + 1 > p.maxDepth) return '';
    const left = Math.max(0, p.maxChildren - this.store.countChildren(conv.id));
    const model = conv.model || this.store.getDefaultModel(conv.backend) || 'the CLI default';
    const effort = conv.effort || this.store.getDefaultEffort(conv.backend) || 'the CLI default';
    return `Sub-agents (dalang MCP tools create_conversation and send_prompt): project_id ${projectId}; ${left} more allowed (of ${p.maxChildren}); `
      + `none may run above your own model (${model}) and effort (${effort})${p.autoSend ? '' : '; every prompt to one waits for a person to approve it'}. `
      + 'Whether to use them is yours to decide: read the orchestrating-subagents skill before you start one.';
  }

  /**
   * Whether sub-agent `c` still owes `boss` (its parent) an answer: it runs or has queued a prompt `boss` sent, or holds
   * back its report until its own sub-agents are done. Work someone else gave it does not count: it never reports back.
   */
  private workingFor(c: Conversation, boss: string): boolean {
    return this.running.get(c.id)?.from_conv === boss || this.store.listQueue(c.id).some((q) => q.from_conv === boss)
      || (c.parent === boss && this.awaiting.has(c.id));
  }

  /**
   * A sub-agent's turn that its parent asked for comes back to the parent as a new prompt, so the parent goes on
   * without polling. It waits until the sub-agent has nothing more of the parent's queued, and until the sub-agents it
   * gave work to itself are done: their reports wake it again, and the turn that reads the last one reports up (those
   * turns are queued as asked for by its parent). So the parent gets one report per batch, once everything below is done.
   */
  private reportToParent(convId: string, item: QueueItem, status: string, lastMessage: string): void {
    const conv = this.store.getConversation(convId);
    if (!conv?.parent || item.from_conv !== conv.parent) return;
    const parent = this.store.getConversation(conv.parent);
    if (!parent || this.store.listQueue(convId).some((q) => q.from_conv === parent.id)) return;
    if (status === 'completed' && this.store.listChildren(convId).some((c) => this.workingFor(c, convId))) {
      this.awaiting.add(convId);
      return;
    }
    this.awaiting.delete(convId);
    const model = conv.model || this.store.getDefaultModel(conv.backend) || 'the CLI default';
    const answer = lastMessage.length > REPORT_MAX ? `${lastMessage.slice(0, REPORT_MAX)}\n[cut here; get_events has the rest]` : lastMessage;
    const busy = this.store.listChildren(parent.id).filter((c) => c.id !== convId && !c.role && this.workingFor(c, parent.id)).length;
    const text = `[Sub-agent] "${conv.title ?? 'untitled'}" (conversation ${conv.id}, model ${model}) `
      + `${status === 'completed' ? 'finished' : `stopped: ${status}`}.${busy ? ` ${busy} other sub-agent(s) of yours are still working.` : ''}\n\n`
      + `Its last answer:\n\n${answer || '(none)'}\n\n`
      + 'Check the work before relying on it. send_prompt gives it more to do; set_model moves it up a model if this fell short.';
    // A report still waiting behind a running turn is joined by this one, so the parent reads both in one turn.
    // Only one this method queued itself (QueueItem.kind), never a person's prompt that happens to look like a report.
    const last = this.store.listQueue(parent.id).at(-1);
    const joined = last?.kind === 'report' && last.prompt.startsWith('[Sub-agent]') && !last.resume && last.on_behalf === item.on_behalf;
    if (joined) this.store.deleteQueueItem(last.id);
    this.store.enqueue(parent.id, joined ? `${last.prompt}\n\n---\n\n${text}` : text, [], '', item.on_behalf, parent.parent, 'report');
    this.kick(parent.id);
  }
  /**
   * After a completed turn of a person's chat that changed files, its reviewer (a read-only sub-chat) checks the change
   * since the person's request against that request. Not while its sub-agents still work for it or more is queued: the
   * turn that goes on from there is reviewed instead. At most `maxRounds` reviews per request.
   */
  private async startReview(conv: Conversation, cwd: string, lastMessage: string, item: QueueItem): Promise<void> {
    const policy = this.store.getReviewerPolicy();
    const review = this.store.getReview(conv.id);
    if (!policy.enabled || !review || review.rounds >= policy.maxRounds) return;
    // A review is still awaited: a new round now would make its answer look late. And a turn on the findings of an
    // earlier request is not reviewed against the latest request, nor counted in its rounds.
    if (review.reviewer || isEarlierReview(item.prompt)) return;
    // Still the same request, and no review of it started meanwhile (the person may have asked something new).
    const current = () => { const r = this.store.getReview(conv.id); return r?.base === review.base && r.rounds === review.rounds; };
    if (this.store.listQueue(conv.id).length || this.store.listChildren(conv.id).some((c) => !c.role && this.workingFor(c, conv.id))) return;
    const after = this.store.listTurns(conv.id).at(-1);
    const [base, head] = await Promise.all([gitCheckpoint(cwd, conv.id, review.base), after && gitCheckpoint(cwd, conv.id, `${after.id}-after`)]);
    if (!base || !head || !current()) return;
    const { files, diffs } = await collectChange(cwd, base, head);
    if (!files.length || !current()) return;
    let rev = this.store.listChildren(conv.id).find((c) => c.role === REVIEWER_ROLE);
    if (!rev) {
      rev = this.store.createConversation(conv.project_id, policy.backend || conv.backend, conv.id);
      this.store.setRole(rev.id, REVIEWER_ROLE);
      this.store.setTitle(rev.id, REVIEWER_TITLE);
      if (policy.backend && policy.model) this.store.setModel(rev.id, policy.model);
      if (policy.backend && policy.effort) this.store.setEffort(rev.id, policy.effort);
    }
    review.rounds++;
    review.reviewer = rev.id;
    this.store.setReview(conv.id, review);
    const diffFile = await writeChangeFile(cwd, base, head, rev.id)
      .catch((e) => { console.warn(`no diff file for the review of chat ${conv.id}: ${(e as Error).message}`); return undefined; });
    const prompt = buildReviewPrompt({ request: review.request, answer: lastMessage, base, after: head, files, diffs, guide: policy.guide,
      round: review.rounds, key: reviewKey(review), diffFile, instructions: review.instructions });
    this.store.enqueue(rev.id, prompt, [], '', item.on_behalf || item.author, conv.id);
    this.emit(conv.id, after!.id, { type: 'review.started', reviewer: rev.id, round: review.rounds, files: files.length });
    this.kick(rev.id);
  }

  /**
   * A reviewer's verdict: passed, or its issues go back to the reviewed chat as a new prompt for its agent to fix. Also
   * when the person asked something new while the reviewer worked (which starts a new review state): its issues still
   * hold for the code, so they go back marked as about an earlier change, without counting for the new request.
   */
  private finishReview(conv: Conversation, item: QueueItem, status: string, lastMessage: string): void {
    const main = conv.parent ? this.store.getConversation(conv.parent) : null;
    if (!main || item.from_conv !== main.id) return;
    const review = this.store.getReview(main.id);
    const asked = promptReview(item.prompt);
    // A prompt without the key (started before keys existed) only counts when no newer review of this chat is queued behind it.
    const newer = this.store.listQueue(conv.id).some((q) => q.from_conv === main.id);
    const awaited = !!review && review.reviewer === conv.id && (asked ? asked.key === reviewKey(review) : !newer);
    if (awaited) this.store.setReview(main.id, { ...review, reviewer: '' });
    const turn = this.store.listTurns(main.id).at(-1);
    if (!turn) return;
    const round = awaited ? review.rounds : asked?.round ?? 0;
    const note = { reviewer: conv.id, round, ...(!awaited && { earlier: true }) };
    if (status !== 'completed') { this.emit(main.id, turn.id, { type: 'review.failed', ...note, status }); return; }
    const verdict = parseVerdict(lastMessage);
    if (verdict.ok) { this.emit(main.id, turn.id, { type: 'review.passed', ...note }); return; }
    this.emit(main.id, turn.id, { type: 'review.issues', ...note });
    const maxRounds = this.store.getReviewerPolicy().maxRounds;
    const message = reviewerMessage({ reviewer: conv.id, issues: verdict.issues, round, maxRounds, earlier: !awaited });
    this.store.enqueue(main.id, message, [], '', item.on_behalf, main.parent, 'report');
    this.kick(main.id);
  }
}
