import { fromHunks, wholeFile, type FileDiff, type Hunk } from './diff.js';
import { runProcess, type CodexEvent } from './runner.js';

export interface ClaudeTurnOpts {
  command?: string[];
  env?: Record<string, string>;
  /** CLAUDE_CONFIG_DIR of the account (login + sessions live here). */
  home: string;
  cwd: string;
  sandbox: string;
  threadId?: string | null;
  prompt: string;
  model?: string;
  effort?: string;
  /** Gateway MCP endpoint; the bearer token is read from LZVR_MCP_TOKEN in `env`. */
  mcpUrl?: string;
  /** Other MCP servers (Settings → MCP), as `--mcp-config` entries; their secrets are read from `env`. */
  mcpServers?: Record<string, object>;
  /** Extra CLI options, placed before `--resume`. */
  extraArgs?: string[];
  signal?: AbortSignal;
  killGraceMs?: number;
  /** ms Claude Code may stay alive after its result before it is killed (default 30000). */
  exitGraceMs?: number;
}

// Claude Code has no OS sandbox, only tool permissions. In headless mode nothing can ask, so each project
// sandbox maps to the closest fixed policy.
// read-only is the default mode, not plan mode: headless, default refuses every tool that would need asking (edits,
// Bash that changes things) while reads still work, and the edit tools are refused outright in case the account's own
// settings allow them. Plan mode would also refuse MCP tools even when allowed, and end turns asking to leave plan mode.
// ponytail: workspace-write allows Bash unrestricted (Codex confines it to the workspace); use read-only for untrusted projects.
const PERMISSION: Record<string, string[]> = {
  'read-only': ['--permission-mode', 'default', '--disallowedTools=Edit,Write,NotebookEdit'],
  'workspace-write': ['--permission-mode', 'acceptEdits', '--allowedTools=Bash'],
  'danger-full-access': ['--permission-mode', 'bypassPermissions'],
};

export function buildClaudeArgs(o: Pick<ClaudeTurnOpts, 'sandbox' | 'threadId' | 'model' | 'effort' | 'mcpUrl' | 'mcpServers' | 'extraArgs'>): string[] {
  const a = ['-p', '--output-format', 'stream-json', '--verbose', ...(PERMISSION[o.sandbox] ?? PERMISSION['read-only']!)];
  if (o.model) a.push('--model', o.model);
  if (o.effort) a.push('--effort', o.effort);
  const servers: Record<string, object> = { ...o.mcpServers };
  if (o.mcpUrl) servers.dalang = { type: 'http', url: o.mcpUrl, headers: { Authorization: 'Bearer ${LZVR_MCP_TOKEN}' } };
  // Without this Claude Code adds the connectors of its own claude.ai account and the servers in the account's settings,
  // which act as whoever owns that account, not as the person the turn runs for. Only the servers named here are used.
  a.push('--strict-mcp-config');
  if (Object.keys(servers).length) {
    a.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
    // Nothing can ask before an MCP call either, so the servers' tools are allowed up front (the gateway's per-turn
    // token already limits its tools to what this chat may do; the others are the owner's choice in Settings → MCP).
    a.push(`--allowedTools=${Object.keys(servers).map((n) => `mcp__${n}`).join(',')}`);
  }
  a.push(...(o.extraArgs ?? []));
  if (o.threadId) a.push('--resume', o.threadId);
  return a;
}

type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown>;
  tool_use_id?: string; content?: unknown; is_error?: boolean };

const asText = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: Block) => b.text ?? '').join('\n') : '';

/** One-line description of a tool call for the panel. */
const summary = (input: Record<string, unknown> = {}): string =>
  String(input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '').slice(0, 200);

type EditResult = { type?: string; filePath?: string; content?: string; structuredPatch?: Hunk[] };

/** A finished Edit/Write as a file change, with the patch Claude Code reports in the tool result (`tool_use_result`). */
function fileDiff(file: string, result: unknown): FileDiff {
  const r = (result && typeof result === 'object' ? result : {}) as EditResult;
  const path = r.filePath || file;
  if (r.type === 'create') return { path, kind: 'add', diff: wholeFile(String(r.content ?? ''), '+') };
  return { path, kind: 'update', ...(Array.isArray(r.structuredPatch) && r.structuredPatch.length && { diff: fromHunks(r.structuredPatch) }) };
}

/**
 * Translates Claude Code's stream-json into the Codex-shaped events the dispatcher, store and panel already speak
 * (thread.started, item.*, turn.completed / turn.failed).
 */
export class ClaudeEvents {
  private readonly mcpServers: string[];

  constructor(servers: readonly string[] = []) {
    // Both server and tool names can contain "__". Prefer the longest configured prefix.
    this.mcpServers = [...servers].sort((a, b) => b.length - a.length);
  }

  private mcpTool(name: string) {
    if (!name.startsWith('mcp__')) return;
    const qualified = name.slice('mcp__'.length);
    const server = this.mcpServers.find((s) => qualified.startsWith(s + '__'))
      ?? qualified.split('__', 1)[0];
    if (!server) return;
    const tool = qualified.slice(server.length + 2);
    if (tool) return { server, tool };
  }

  private mcpCalls = new Map<string, { server: string; tool: string; arguments: Record<string, unknown> }>();
  private commands = new Map<string, string>(); // Bash tool_use id -> command, until its result arrives
  private edits = new Map<string, string>(); // file tool_use id -> path, until its result (with the patch) arrives
  private started = false;
  private ended = false;
  private answered = false;
  private context: { tokens: number; model: string } | null = null;
  /** Set once Claude Code says a request was refused by the account's usage limit: the turn's failure is then one. */
  private limit: { resetsAt?: number } | null = null;

  map(ev: CodexEvent): CodexEvent[] {
    switch (ev.type) {
      case 'system': {
        if (ev.subtype === 'status' && ev.status === 'compacting') return [{ type: 'context.compacting' }];
        if (ev.subtype === 'compact_boundary') {
          this.context = null;
          const metadata = ev.compact_metadata as { pre_tokens?: number; trigger?: string } | undefined;
          return [{ type: 'context.compacted', ...(metadata?.trigger && { trigger: metadata.trigger }),
            ...(Number.isFinite(metadata?.pre_tokens) && { before_tokens: metadata!.pre_tokens }) }];
        }
        if (ev.subtype !== 'init' || this.started || typeof ev.session_id !== 'string') return [];
        this.started = true;
        return [{ type: 'thread.started', thread_id: ev.session_id }];
      }
      case 'assistant': this.noteLimit(ev); return this.assistant(ev);
      case 'user': return this.toolResults(ev);
      case 'result': {
        this.ended = true;
        this.noteLimit(ev);
        const models = ev.modelUsage as Record<string, { contextWindow?: number }> | undefined;
        const window = this.context ? models?.[this.context.model]?.contextWindow : undefined;
        const context = this.context ? [{ type: 'context.usage', tokens: this.context.tokens,
          ...(typeof window === 'number' && Number.isFinite(window) && window > 0 && { window }) }] : [];
        if (ev.is_error) {
          const message = String(ev.result || ev.terminal_reason || ev.subtype || 'Claude Code failed');
          return [...context, { type: 'turn.failed', error: { message }, ...(this.limit && { limit: this.limit }) }];
        }
        const u = (ev.usage ?? {}) as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
        return [...context, { type: 'turn.completed', usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens,
          ...(u.cache_read_input_tokens !== undefined && { cache_read_input_tokens: u.cache_read_input_tokens }),
          ...(u.cache_creation_input_tokens !== undefined && { cache_creation_input_tokens: u.cache_creation_input_tokens }),
        } }];
      }
      case 'rate_limit_event': return this.limits(ev);
      default: return []; // stream_event, ...
    }
  }

  /** A process that died without a result after a usage limit was reported: still a limit. */
  exit(ev: CodexEvent): CodexEvent {
    return this.limit && !this.ended ? { ...ev, limit: this.limit } : ev;
  }

  /** Text from a superseded result stays in the chat but cannot answer the resumed work. */
  resetAnswer(): void {
    this.answered = false;
  }

  /** A progress message before a tool call is not a final answer. Some replies arrive only in the result. */
  finish(result?: CodexEvent): CodexEvent[] {
    if (this.ended) return []; // an explicit failure was already delivered
    if (!result) return [this.exit({ type: 'turn.failed', error: { message: 'Claude Code stopped before confirming its final reply.' } })];
    if (this.answered) return this.map(result);
    if (typeof result.result === 'string' && result.result.trim()) {
      return [{ type: 'item.completed', item: { type: 'agent_message', text: result.result } }, ...this.map(result)];
    }
    return [this.exit({ type: 'turn.failed', error: { message: 'Claude Code ended without a reply. Check any completed steps before continuing.' } })];
  }

  /**
   * The API error Claude Code wraps in an assistant message (and repeats on the result) names its cause: at a usage limit
   * `api_error` is `usage_limit_reached` (older versions: `error: 'rate_limit'`), with when it resets.
   */
  private noteLimit(ev: CodexEvent): void {
    if (ev.api_error !== 'usage_limit_reached' && ev.error !== 'rate_limit') return;
    const info = (ev.api_error_params as { rate_limit_info?: { resetsAt?: unknown } } | undefined)?.rate_limit_info;
    this.limit = typeof info?.resetsAt === 'number' ? { resetsAt: info.resetsAt } : (this.limit ?? {});
  }

  /** Both rate windows Claude reports (utilization is 0-1), as the account's usage for the panel. */
  private limits(ev: CodexEvent): CodexEvent[] {
    const info = ev.rate_limit_info as { status?: string; resetsAt?: number; unifiedWindows?: Record<string, { utilization: number; resetsAt: number }> } | undefined;
    if (info?.status === 'rejected') this.limit = typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : (this.limit ?? {});
    const names: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
    const windows = Object.entries(info?.unifiedWindows ?? {}).filter(([k]) => names[k])
      .map(([k, w]) => ({ label: names[k]!, usedPercent: Math.round(w.utilization * 1000) / 10, resetsAt: w.resetsAt }));
    return windows.length ? [{ type: 'account.limits', windows }] : [];
  }

  private blocks(ev: CodexEvent): Block[] {
    const m = ev.message as { content?: unknown; model?: string } | undefined;
    // Synthetic assistant messages only repeat the error the `result` event reports.
    if (!m || m.model === '<synthetic>' || !Array.isArray(m.content)) return [];
    return m.content as Block[];
  }

  private assistant(ev: CodexEvent): CodexEvent[] {
    const out: CodexEvent[] = [];
    const message = ev.message as { model?: string; usage?: Record<string, unknown> } | undefined;
    const usage = message?.usage;
    if (message?.model !== '<synthetic>' && typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens) && usage.input_tokens >= 0) {
      const count = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
      this.context = { tokens: usage.input_tokens + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.output_tokens), model: message?.model || '' };
    }
    for (const b of this.blocks(ev)) {
      if (b.type === 'text' && b.text?.trim()) {
        this.answered = true;
        out.push({ type: 'item.completed', item: { type: 'agent_message', text: b.text } });
      } else if (b.type === 'thinking' && b.thinking) out.push({ type: 'item.completed', item: { type: 'reasoning', text: b.thinking } });
      else if (b.type === 'tool_use') {
        this.answered = false;
        const name = b.name ?? 'tool';
        const mcp = this.mcpTool(name);
        if (mcp && b.id) {
          const call = { ...mcp, arguments: b.input ?? {} };
          this.mcpCalls.set(b.id, call);
          out.push({ type: 'item.started', item: { id: b.id, type: 'mcp_tool_call', ...call, status: 'in_progress' } });
        } else if (name === 'Bash' && b.id) {
          const command = String(b.input?.command ?? '');
          this.commands.set(b.id, command);
          out.push({ type: 'item.started', item: { id: b.id, type: 'command_execution', command, status: 'in_progress' } });
        } else if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name) && b.id) {
          this.edits.set(b.id, String(b.input?.file_path ?? b.input?.notebook_path ?? ''));
        } else {
          out.push({ type: 'item.completed', item: { type: 'tool_call', tool: name, text: summary(b.input) } });
        }
      }
    }
    return out;
  }

  private toolResults(ev: CodexEvent): CodexEvent[] {
    const out: CodexEvent[] = [];
    for (const b of this.blocks(ev)) {
      if (b.type !== 'tool_result' || !b.tool_use_id) continue;
      const call = this.mcpCalls.get(b.tool_use_id);
      if (call) {
        this.mcpCalls.delete(b.tool_use_id);
        const item = { id: b.tool_use_id, type: 'mcp_tool_call', ...call };
        if (b.is_error) {
          const error = { message: asText(b.content) || 'MCP tool call failed' };
          out.push({ type: 'item.completed', item: { ...item, status: 'failed', error } });
        } else {
          // The panel shows non-text blocks by type only. Avoid storing binary payloads.
          const content = Array.isArray(b.content)
            ? b.content.map((c: Block) => c?.type === 'text' ? { type: 'text', text: c.text } : { type: c?.type })
            : [{ type: 'text', text: asText(b.content) }];
          out.push({ type: 'item.completed', item: { ...item, status: 'completed', result: { content } } });
        }
        continue;
      }
      if (this.edits.has(b.tool_use_id)) {
        const edit = this.edits.get(b.tool_use_id)!;
        this.edits.delete(b.tool_use_id);
        if (!b.is_error) out.push({ type: 'item.completed', item: { type: 'file_change', changes: [fileDiff(edit, ev.tool_use_result)] } });
        continue;
      }
      if (!this.commands.has(b.tool_use_id)) continue;
      const command = this.commands.get(b.tool_use_id)!;
      this.commands.delete(b.tool_use_id);
      // Claude Code reports no exit code, only whether the tool errored.
      out.push({ type: 'item.completed', item: {
        id: b.tool_use_id, type: 'command_execution', command, aggregated_output: asText(b.content), exit_code: b.is_error ? 1 : 0, status: 'completed',
      } });
    }
    return out;
  }
}

// Rate-limit notices and hook cleanup can trail a real result. Only new work invalidates it.
const resumesTurn = (ev: CodexEvent) => ev.type === 'assistant' || ev.type === 'user' || ev.type === 'stream_event'
  || ev.type === 'tool_progress' || (ev.type === 'system' && (ev.status === 'compacting' || ev.subtype === 'compact_boundary'));

export async function* runClaudeTurn(o: ClaudeTurnOpts): AsyncGenerator<CodexEvent> {
  const servers = Object.keys(o.mcpServers ?? {});
  if (o.mcpUrl) servers.push('dalang');
  const events = new ClaudeEvents(servers);
  // Claude can emit a successful result before the first command. Stream work immediately, but only
  // publish the last unsuperseded result once the process exits or its exit grace runs out.
  let result: CodexEvent | undefined;
  for await (const ev of runProcess({
    command: o.command ?? ['claude'], args: buildClaudeArgs(o), env: { ...o.env, CLAUDE_CONFIG_DIR: o.home },
    cwd: o.cwd, prompt: o.prompt, signal: o.signal, killGraceMs: o.killGraceMs, exitGraceMs: o.exitGraceMs,
    endTypes: ['result'], resumesTurn: (ev) => !!result && resumesTurn(ev),
  })) {
    if (ev.type === 'process.exit') { yield events.exit(ev); return; }
    if (ev.type === 'result') {
      result = ev.is_error ? undefined : ev;
      if (ev.is_error) yield* events.map(ev);
      continue;
    }
    if (result && resumesTurn(ev)) {
      result = undefined;
      events.resetAnswer(); // the event below may itself contain the new reply
    }
    if (ev.type === 'raw') yield ev;
    else yield* events.map(ev);
  }
  if (!o.signal?.aborted) yield* events.finish(result);
}
