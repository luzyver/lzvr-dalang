/**
 * ClickUp client for the MCP gateway. Here: the requests themselves and ClickUp Chat (lists chat channels, reads
 * messages in a date range, each stamped with its local date, time and weekday, lists people and a channel's latest
 * threads, and sends a message, DM or thread reply). Tasks, time tracking and Docs are in clickup-work.ts.
 * Uses a personal API token (pk_...), so it sees what that ClickUp user sees and sends as them.
 */

import { ClickUpMcp, attachmentRef, type UploadTarget } from './clickup-mcp.js';

export interface ClickUpOpts {
  oauth?: string;
  token: string;
  /** Workspace (team) id read when a call names none; every sole workspace when unset. */
  workspaceId?: string;
  /** IANA time zone the dates are read in; the ClickUp user's own time zone when unset. */
  timeZone?: string;
  fetch?: typeof fetch;
}

export interface HistoryQuery {
  /** Local dates `YYYY-MM-DD`, both included. */
  from: string;
  to: string;
  /** Default: the configured workspace, else the sole workspace. */
  workspaceIds?: string[];
  channelIds?: string[];
  /** Only messages written by the token's own user (default true). */
  mineOnly?: boolean;
  /** Also read thread replies (one more request per thread, so slower). */
  includeReplies?: boolean;
  limit?: number;
}

export interface SendQuery {
  /** A channel, DM or group DM; or else `toUserId`. */
  channelId?: string;
  /** A person to message directly (their DM is opened, or made, on sending). */
  toUserId?: string;
  /** Markdown. */
  content: string;
  /** Reply in the thread of this message of the channel instead of posting to it. */
  replyTo?: string;
  /** The channel's or person's workspace; looked for among the workspaces read by default when unset. */
  workspaceId?: string;
  /** Start a post of this kind with this title in the channel instead of sending a plain message. */
  post?: { title: string; kind: PostKind };
}

/** Where a message goes, checked and named before it is sent (for the approval card, and to send it later). */
export interface Destination {
  workspace_id: string;
  workspace: string;
  /** Unset for a person whose DM is opened only on sending. */
  channel_id?: string;
  channel: string;
  to_user?: { id: string; name: string };
  reply_to?: string;
  /** The message replied to. */
  thread?: { author: string; date: string; time: string; weekday: string; preview: string };
  /** A post (an Announcement, say) with a title instead of a plain message; its subtype id is the workspace's own. */
  post?: ChatPost;
}

/** ClickUp's kinds of chat post, by the names it gives them. */
export const POST_KINDS = ['announcement', 'discussion', 'idea', 'update'] as const;
export type PostKind = typeof POST_KINDS[number];
export interface ChatPost { title: string; kind: PostKind; subtype_id: string }

/** A file copied from a chat for an approved ClickUp action. */
export interface OutFile { name: string; data: Buffer }
/** A file uploaded to a task. */
export interface Uploaded { name: string; url: string }
/** A link to an uploaded file, in markdown (for a chat message). */
export const fileLink = (f: Uploaded) => `📎 [${f.name.replace(/[[\]]/g, '')}](${f.url})`;
/** " Already on task …: links." for a failure after files went up, so nobody uploads them twice without knowing. */
export const onTask = (task: TaskRef, files: Uploaded[]) => (files.length ? ` Already on task "${task.name}" (${task.url}): ${files.map(fileLink).join(', ')}.` : '');
/** The task files are uploaded to. */
export interface TaskRef { id: string; name: string; url: string }

interface Channel { id: string; name: string; type: string; workspace_id: string; workspace: string }
interface Person { id: string; name: string; email: string }
export interface Workspace { id: string; name: string; members: Map<string, string>; people: Person[] }
interface RawMessage {
  type?: string;
  post_data?: { subtype?: { id?: string; name?: string } };
  id: string; user_id: string; content?: string; date: number; replies_count?: number; parent_message?: string;
}

export const DAY_MS = 86_400_000;
export const MAX_DAYS = 93;
export const MAX_REQUESTS = 250; // per call, so one question cannot spend the whole ClickUp rate limit (100/min on most plans)
const MAX_CONTENT = 1500;
export const MAX_SEND = 4000;
/** ClickUp's limit on a chat post's title. */
export const MAX_POST_TITLE = 255;
/** Files sent along with one message or change. */
export const MAX_FILES = 5;
const PREVIEW = 200;
const REPLY_LOOKBACK_MS = 7 * DAY_MS; // threads started this long before `from` are still read for replies
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Wall-clock parts of `ms` in `tz`. */
export function localParts(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    weekday: 'short', hourCycle: 'h23',
  }).formatToParts(ms);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return {
    date: `${p.year}-${p.month}-${p.day}`, time: `${String(hour).padStart(2, '0')}:${p.minute}`, weekday: p.weekday!,
    offsetMs: Date.UTC(+p.year!, +p.month! - 1, +p.day!, hour, +p.minute!, +p.second!) - Math.floor(ms / 1000) * 1000,
  };
}

/** Epoch ms of local midnight starting `date` (YYYY-MM-DD) in `tz`. */
export function startOfDay(date: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y!, m! - 1, d!);
  const first = guess - localParts(guess, tz).offsetMs;
  return guess - localParts(first, tz).offsetMs; // second pass settles days where the offset changes (DST)
}

export class ClickUpError extends Error {
  /** The HTTP status ClickUp answered with, for an error response. */
  constructor(message: string, readonly status?: number) { super(message); }
}
/** ClickUp rejected the OAuth token on its MCP endpoint. */
export class ClickUpOAuthError extends ClickUpError {}
/** Sending a message failed in a way that does not tell whether ClickUp kept it (a 5xx, a timeout, a lost connection). */
export class ClickUpUncertain extends ClickUpError {}

/** Query parameters; an array is sent once per value (ClickUp's `name[]` filters). */
export type Query = Record<string, string | number | boolean | undefined | (string | number)[]>;

const channelName = (c: any): string =>
  c.name ? String(c.name) : c.type === 'DM' ? 'Direct message' : c.type === 'GROUP_DM' ? 'Group DM' : String(c.id);

export class ClickUp {
  private readonly mcp?: ClickUpMcp;
  private matched?: Promise<void>;
  private readonly fetch: typeof fetch;
  private me?: Promise<{ id: string; username: string; email: string; timezone: string | null }>;
  private teams?: Promise<Workspace[]>;
  private dmNames = new Map<string, string>(); // DM channel id -> "DM with ...", learned once

  constructor(private readonly o: ClickUpOpts) {
    if (o.timeZone && !validTimeZone(o.timeZone)) throw new Error(`unknown time zone: ${o.timeZone}`);
    this.fetch = o.fetch ?? fetch;
    if (o.oauth) this.mcp = new ClickUpMcp({ token: o.oauth, fetch: this.fetch });
  }

  get hasMcp() { return Boolean(this.mcp); }

  /** Bind an MCP-only operation to the same ClickUp identity as the API key. */
  async special(): Promise<ClickUpMcp> {
    const mcp = this.mcp;
    if (!mcp) throw new ClickUpError('Connect ClickUp OAuth in Settings → MCP for chat attachments and Doc content search', 400);
    this.matched ??= Promise.all([this.user(), mcp.call('clickup_get_user')]).then(([api, result]) => {
      if (api.id !== String((result?.user ?? result)?.id)) throw new ClickUpError('The API key and MCP connection belong to different ClickUp users', 400);
    });
    try { await this.matched; } catch (e) { this.matched = undefined; throw e; }
    return mcp;
  }

  /** One GET, counted against `budget`. */
  get(path: string, query: Query = {}, budget?: { left: number }): Promise<any> {
    return this.request('GET', path, query, undefined, budget);
  }

  /** One request. A 429 is retried once after a short wait (ClickUp did nothing then); a longer wait is reported instead. */
  async request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, query: Query, payload?: unknown, budget?: { left: number }): Promise<any> {
    const form = payload instanceof FormData; // a file upload: fetch sets the multipart content type
    if (budget && budget.left-- <= 0) throw new ClickUpError('request budget for this call used up');
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (Array.isArray(v)) for (const x of v) qs.append(k, String(x)); // `statuses[]=a&statuses[]=b`
      else if (v !== undefined) qs.set(k, String(v));
    }
    const url = `https://api.clickup.com${path}${qs.size ? `?${String(qs).replace(/\+/g, '%20')}` : ''}`; // ClickUp wants spaces as %20
    const headers: Record<string, string> = { authorization: this.o.token, accept: 'application/json' };
    if (payload !== undefined && !form) headers['content-type'] = 'application/json';
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(url, {
        method, headers, redirect: 'error', body: payload === undefined ? undefined : form ? payload : JSON.stringify(payload),
        signal: AbortSignal.timeout(form ? 120_000 : 20_000),
      });
      if (res.status === 429 && attempt === 0) {
        const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
        const wait = reset ? reset - Date.now() : 5_000;
        if (wait <= 10_000) { await new Promise((r) => setTimeout(r, Math.max(wait, 500))); continue; }
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ClickUpError(`ClickUp ${res.status} on ${path}: ${body.slice(0, 300)}`, res.status);
      }
      const body = await res.text(); // a DELETE may answer with nothing
      return body ? JSON.parse(body) : {};
    }
  }

  user() {
    this.me ??= this.get('/api/v2/user').then((r) => {
      if (r?.user?.id == null) throw new ClickUpError('ClickUp did not return the API key owner');
      return {
        id: String(r.user.id), username: r.user.username ?? '', email: r.user.email ?? '', timezone: r.user.timezone ?? null,
      };
    });
    this.me.catch(() => { this.me = undefined; }); // a failure is not remembered
    return this.me;
  }

  /** Every workspace the token can see, with its members' names. */
  allWorkspaces() {
    this.teams ??= this.get('/api/v2/team').then((r) => ((r.teams ?? []) as any[]).map((t) => {
      const members = new Map<string, string>();
      const people: Person[] = [];
      for (const m of t.members ?? []) {
        if (!m.user) continue;
        const p = { id: String(m.user.id), name: String(m.user.username || m.user.email || m.user.id), email: String(m.user.email ?? '') };
        members.set(p.id, p.name);
        people.push(p);
      }
      return { id: String(t.id), name: String(t.name ?? ''), members, people };
    }));
    this.teams.catch(() => { this.teams = undefined; });
    return this.teams;
  }

  /** The workspaces a call reads: the ones it names, else the configured one, else the sole workspace. */
  async workspaces(ids?: string[]): Promise<Workspace[]> {
    const all = await this.allWorkspaces();
    const want = ids?.length ? ids : this.o.workspaceId ? [this.o.workspaceId] : null;
    if (!want) {
      if (!all.length) throw new ClickUpError('the token has no workspace');
      if (all.length > 1) throw new ClickUpError('Choose a default ClickUp workspace in Settings → MCP or provide workspace_ids');
      return all;
    }
    const unknown = want.filter((id) => !all.some((w) => w.id === id));
    if (unknown.length) throw new ClickUpError(`the token has no workspace ${unknown.join(', ')} (it has: ${all.map((w) => `${w.id} ${w.name}`).join(', ')})`);
    return all.filter((w) => want.includes(w.id));
  }

  async timeZone(): Promise<string> {
    return this.o.timeZone ?? this.userZone();
  }

  async userZone(): Promise<string> {
    const tz = (await this.user()).timezone;
    return tz && validTimeZone(tz) ? tz : this.o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  async whoami() {
    const [me, all, tz] = await Promise.all([this.user(), this.allWorkspaces(), this.timeZone()]);
    return {
      user: { id: me.id, username: me.username, email: me.email }, workspaces: all.map((w) => ({ id: w.id, name: w.name })),
      default_workspace: this.o.workspaceId ?? (all.length === 1 ? all[0]!.id : null), time_zone: tz,
    };
  }

  /**
   * Chat channels, DMs and group DMs the user can see, in the given workspaces (default: see `workspaces`); with
   * `sinceMs`, only those with a message since then. DMs are named after who they are with.
   */
  channels(workspaceIds?: string[]) { return this.recentChannels(undefined, workspaceIds); }

  private async recentChannels(sinceMs?: number, workspaceIds?: string[], budget: { left: number } = { left: MAX_REQUESTS }, nameDms = true): Promise<Channel[]> {
    const out: (Channel & { latest: number })[] = [];
    for (const ws of await this.workspaces(workspaceIds)) {
      let cursor: string | undefined;
      do {
        const r = await this.get(`/api/v3/workspaces/${ws.id}/chat/channels`,
          { limit: 100, cursor, with_message_since: sinceMs, include_closed: true }, budget);
        for (const c of r.data ?? []) {
          const id = String(c.id);
          out.push({ id, latest: Number(c.latest_comment_at) || 0, name: this.dmNames.get(id) ?? channelName(c), type: String(c.type ?? ''), workspace_id: ws.id, workspace: ws.name });
        }
        cursor = r.next_cursor || undefined;
      } while (cursor);
    }
    if (nameDms) await this.nameDms(out, budget);
    if (!nameDms) out.sort((a, b) => b.latest - a.latest);
    return out.map(({ latest: _latest, ...channel }) => channel);
  }

  /** "DM with sari" / "Group DM: sari, budi" for unnamed DMs: one request each (first page of members), best effort. */
  private async nameDms(channels: Channel[], budget: { left: number }): Promise<void> {
    const me = await this.user();
    for (const c of channels) {
      if ((c.type !== 'DM' && c.type !== 'GROUP_DM') || this.dmNames.has(c.id) || budget.left <= 0) continue;
      try {
        const r = await this.get(`/api/v3/workspaces/${c.workspace_id}/chat/channels/${c.id}/members`, { limit: 100 }, budget);
        const others = ((r.data ?? []) as any[]).filter((m) => String(m.id) !== me.id).map((m) => m.username || m.name || m.email);
        if (!others.length) continue;
        c.name = c.type === 'DM' ? `DM with ${others[0]}` : `Group DM: ${others.join(', ')}`;
        this.dmNames.set(c.id, c.name);
      } catch { /* keep the generic name */ }
    }
  }

  /** Top-level messages of a channel from `fromMs` on (newest first from the API), and optionally their replies. */
  private async channelMessages(wsId: string, channelId: string, fromMs: number, toMs: number, replies: boolean, budget: { left: number }) {
    const out: RawMessage[] = [];
    const threads: RawMessage[] = [];
    const oldest = replies ? fromMs - REPLY_LOOKBACK_MS : fromMs;
    let cursor: string | undefined;
    pages: do {
      const r = await this.get(`/api/v3/workspaces/${wsId}/chat/channels/${channelId}/messages`,
        { limit: 100, cursor, content_format: 'text/plain' }, budget);
      for (const m of (r.data ?? []) as RawMessage[]) {
        if (m.date < oldest) break pages;
        if (m.date >= fromMs && m.date < toMs) out.push(m);
        if (replies && (m.replies_count ?? 0) > 0 && m.date < toMs) threads.push(m);
      }
      cursor = r.next_cursor || undefined;
    } while (cursor);
    for (const t of threads) {
      let rc: string | undefined;
      do {
        const r = await this.get(`/api/v3/workspaces/${wsId}/chat/messages/${t.id}/replies`,
          { limit: 100, cursor: rc, content_format: 'text/plain' }, budget);
        for (const m of (r.data ?? []) as RawMessage[]) {
          if (m.date >= fromMs && m.date < toMs) out.push({ ...m, parent_message: t.id });
        }
        rc = r.next_cursor || undefined;
      } while (rc);
    }
    return out;
  }

  async history(q: HistoryQuery) {
    if (!DATE_RE.test(q.from) || !DATE_RE.test(q.to)) throw new ClickUpError('from and to must be dates like 2026-10-01');
    const [me, workspaces, tz] = await Promise.all([this.user(), this.workspaces(q.workspaceIds), this.timeZone()]);
    const members = new Map(workspaces.map((w) => [w.id, w.members]));
    const fromMs = startOfDay(q.from, tz);
    const [y, m, d] = q.to.split('-').map(Number);
    const endMs = startOfDay(new Date(Date.UTC(y!, m! - 1, d! + 1)).toISOString().slice(0, 10), tz); // midnight after `to`
    if (endMs <= fromMs) throw new ClickUpError('to must not be before from');
    if (endMs - fromMs > MAX_DAYS * DAY_MS) throw new ClickUpError(`at most ${MAX_DAYS} days per call; split the range`);

    const budget = { left: MAX_REQUESTS };
    const warnings: string[] = [];
    const all = await this.recentChannels(q.includeReplies ? undefined : fromMs, workspaces.map((w) => w.id), budget, false);
    const channels = q.channelIds?.length ? all.filter((c) => q.channelIds!.includes(c.id)) : all;
    for (const id of q.channelIds ?? []) if (!all.some((c) => c.id === id)) warnings.push(`channel ${id} not found or has no messages in the range`);

    const raw: { m: RawMessage; c: Channel }[] = [];
    let channelsRead = 0;
    for (const c of channels) {
      try {
        const messages = await this.channelMessages(c.workspace_id, c.id, fromMs, endMs, Boolean(q.includeReplies), budget);
        if (messages.length) await this.nameDms([c], budget);
        for (const m of messages) raw.push({ m, c });
        channelsRead++;
      } catch (e) {
        warnings.push(`${c.name}: ${(e as Error).message}`);
        if (budget.left <= 0) { warnings.push('stopped early: unread channels include ' + channels.slice(channels.indexOf(c), channels.indexOf(c) + 20).map((x) => x.name).join(', ')); break; }
      }
    }

    const mineOnly = q.mineOnly ?? true;
    const rows = raw
      .filter(({ m }) => !mineOnly || String(m.user_id) === me.id)
      .map(({ m, c }) => {
        const p = localParts(m.date, tz);
        const content = (m.content ?? '').trim();
        return {
          id: m.id, date: p.date, time: p.time, weekday: p.weekday,
          workspace: c.workspace, channel: c.name, channel_id: c.id, author: members.get(c.workspace_id)?.get(String(m.user_id)) ?? String(m.user_id),
          ...(m.parent_message && { reply_to: m.parent_message }),
          content: content.length > MAX_CONTENT ? `${content.slice(0, MAX_CONTENT)}…` : content,
          ts: m.date,
        };
      })
      .sort((a, b) => a.ts - b.ts);

    const limit = q.limit ?? 300;
    if (rows.length > limit) warnings.push(`${rows.length} messages matched; only the last ${limit} are listed (raise limit or narrow the range)`);
    return {
      time_zone: tz, range: { from: q.from, to: q.to }, user: mineOnly ? me.username : 'everyone',
      workspaces: workspaces.map((w) => w.name), channels_read: channelsRead,
      messages: rows.slice(-limit).map(({ ts: _ts, ...r }) => r),
      ...(warnings.length && { warnings }),
    };
  }

  /** The channel `id` in the first of the given workspaces (default: see `workspaces`) that has it. */
  private async findChannel(id: string, workspaceIds?: string[]): Promise<Channel> {
    for (const ws of await this.workspaces(workspaceIds)) {
      let c: any;
      try {
        const r = await this.get(`/api/v3/workspaces/${ws.id}/chat/channels/${encodeURIComponent(id)}`);
        c = r?.data ?? r;
      } catch (e) {
        if ((e as Error).message.startsWith('ClickUp 404 ')) continue;
        throw e;
      }
      const found: Channel = { id, name: this.dmNames.get(id) ?? channelName({ ...c, id }), type: String(c?.type ?? ''), workspace_id: ws.id, workspace: ws.name };
      if (!c?.name) await this.nameDms([found], { left: 1 }); // a DM picked by id still shows who it is with
      return found;
    }
    throw new ClickUpError(`channel ${id} not found (ids from clickup_list_channels)`);
  }

  /** People of the given workspaces (default: see `workspaces`) but the token's own user, by name or email containing `query`. */
  async people(query?: string, workspaceIds?: string[]) {
    const [me, workspaces] = await Promise.all([this.user(), this.workspaces(workspaceIds)]);
    const q = query?.trim().toLowerCase();
    return workspaces.flatMap((w) => w.people
      .filter((p) => p.id !== me.id && (!q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)))
      .map((p) => ({ ...p, workspace_id: w.id, workspace: w.name })));
  }

  /** The latest top-level messages of a channel (newest first), to pick one to reply to in its thread. */
  async threads(channelId: string, workspaceId?: string, limit = 20) {
    const [c, tz] = await Promise.all([this.findChannel(channelId, workspaceId ? [workspaceId] : undefined), this.timeZone()]);
    const list = await this.latest(c, Math.min(Math.max(limit, 1), 100));
    return {
      workspace: c.workspace, channel: c.name, channel_id: c.id, time_zone: tz,
      messages: list.map(({ m, author }) => ({ id: m.id, ...stamp(m.date, tz), author, replies: m.replies_count ?? 0, content: preview(m) })),
    };
  }

  /** One page of a channel's newest top-level messages, with their authors' names. */
  private async latest(c: Channel, limit: number) {
    const members = (await this.allWorkspaces()).find((w) => w.id === c.workspace_id)?.members;
    const r = await this.get(`/api/v3/workspaces/${c.workspace_id}/chat/channels/${encodeURIComponent(c.id)}/messages`,
      { limit, content_format: 'text/plain' });
    return ((r.data ?? []) as RawMessage[]).slice(0, limit)
      .map((m) => ({ m, author: members?.get(String(m.user_id)) ?? String(m.user_id) }));
  }

  /** Search at most the latest 500 top-level messages in the selected channel. */
  private async *recentMessages(c: Channel): AsyncGenerator<RawMessage> {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await this.get(`/api/v3/workspaces/${c.workspace_id}/chat/channels/${encodeURIComponent(c.id)}/messages`,
        { limit: 100, cursor, content_format: 'text/plain' });
      yield* r.data ?? [];
      cursor = r.next_cursor || undefined;
      if (!cursor) break;
    }
  }

  private async topMessage(c: Channel, id: string) {
    const members = (await this.allWorkspaces()).find((w) => w.id === c.workspace_id)?.members;
    for await (const m of this.recentMessages(c)) {
      if (m.id === id) return { m, author: members?.get(String(m.user_id)) ?? String(m.user_id) };
    }
  }

  /**
   * Checks where a message goes and names it, sending nothing: a channel (and the thread replied to, which must be one
   * of its latest 500 messages), or a person of a workspace for a DM.
   */
  async destination(q: Omit<SendQuery, 'content'>): Promise<Destination> {
    if (!q.channelId === !q.toUserId) throw new ClickUpError('give either channel_id or to_user_id');
    const ws = q.workspaceId ? [q.workspaceId] : undefined;
    if (q.toUserId) {
      if (q.replyTo) throw new ClickUpError('reply_to needs channel_id: a thread is in a channel');
      if (q.post) throw new ClickUpError('a post goes to a channel: give channel_id');
      const p = (await this.people(undefined, ws)).find((x) => x.id === q.toUserId);
      if (!p) throw new ClickUpError(`no person ${q.toUserId} in the workspace (ids from clickup_find_people)`);
      return { workspace_id: p.workspace_id, workspace: p.workspace, channel: `DM with ${p.name}`, to_user: { id: p.id, name: p.name } };
    }
    if (q.post && q.replyTo) throw new ClickUpError('a post starts its own thread: give it without reply_to');
    const c = await this.findChannel(q.channelId!, ws);
    const d: Destination = { workspace_id: c.workspace_id, workspace: c.workspace, channel_id: c.id, channel: c.name };
    if (q.post) {
      const title = q.post.title.trim();
      if (!title) throw new ClickUpError('a post needs a title');
      if (title.length > MAX_POST_TITLE) throw new ClickUpError(`at most ${MAX_POST_TITLE} characters in a post title`);
      return { ...d, post: { title, kind: q.post.kind, subtype_id: await this.postSubtype(c, q.post.kind) } };
    }
    if (!q.replyTo) return d;
    const [found, tz] = await Promise.all([this.topMessage(c, q.replyTo), this.timeZone()]);
    if (!found) throw new ClickUpError(`message ${q.replyTo} is not among the latest 500 of "${c.name}" (ids from clickup_list_threads)`);
    return { ...d, reply_to: q.replyTo, thread: { author: found.author, ...stamp(found.m.date, tz), preview: preview(found.m) } };
  }

  /**
   * The workspace's id for a kind of chat post: ClickUp gives each workspace its own. Its answer is not documented
   * (it is `{ comment_subtypes: [{ id, name }] }`), so any object in it with an id and a name (or title) counts.
   */
  private async postSubtype(c: Channel, kind: PostKind): Promise<string> {
    let r: unknown;
    try {
      r = await this.get(`/api/v3/workspaces/${encodeURIComponent(c.workspace_id)}/comments/types/post/subtypes`);
    } catch (error) {
      if (!(error instanceof ClickUpError) || error.status !== 404 || kind !== 'announcement') throw error;
      // Some workspaces allow reading posts but return 404 for the subtype list.
      for await (const message of this.recentMessages(c)) {
        if (message.type !== 'post') continue;
        const subtype = message.post_data?.subtype;
        if (typeof subtype?.name === 'string' && subtype.name.trim().toLowerCase() === kind
          && typeof subtype.id === 'string' && subtype.id.trim()) return subtype.id.trim();
      }
      throw new ClickUpError(`${error.message}. No Announcement subtype found in the latest 500 messages of "${c.name}".`, error.status);
    }
    const found: { id: string; name: string }[] = [];
    const walk = (x: unknown, depth: number) => {
      if (!x || typeof x !== 'object' || depth > 4) return;
      if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
      const o = x as Record<string, unknown>;
      const name = o.name ?? o.title;
      if ((typeof o.id === 'string' || typeof o.id === 'number') && typeof name === 'string') found.push({ id: String(o.id), name });
      for (const v of Object.values(o)) walk(v, depth + 1);
    };
    walk(r, 0);
    const hit = found.find((x) => x.name.trim().toLowerCase() === kind);
    if (!hit) {
      throw new ClickUpError(`this workspace has no "${kind}" post type${found.length ? ` (it has: ${[...new Set(found.map((x) => x.name))].join(', ')})` : ''}`);
    }
    return hit.id;
  }

  /**
   * A task files can be uploaded to, by id or link, named for the approval card. A link with a workspace
   * (`…/t/<workspace>/<id>`) holds a custom task id, which ClickUp looks up only with that workspace; the task's own
   * id it gives back is the one uploads go to.
   */
  async task(ref: string): Promise<TaskRef> {
    const t = await this.rawTask(ref);
    return { id: String(t.id), name: String(t.name ?? t.id), url: String(t.url ?? `https://app.clickup.com/t/${t.id}`) };
  }

  /**
   * A task as ClickUp gives it, by id or link. A custom id given bare (`DEV-42`) says no workspace, so when ClickUp
   * knows no task of that id it is looked for as a custom id in each workspace read by default; found in more than one,
   * it is refused, since only a link says which.
   */
  async rawTask(ref: string, query: Query = {}): Promise<any> {
    const found = taskId(ref);
    if (!found) throw new ClickUpError(`not a task id or link: ${ref}`);
    const { id, team } = found;
    const bareCustomId = !team && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(id);
    const none = (e: unknown) => {
      const s = e instanceof ClickUpError ? e.status : undefined;
      return s !== undefined && (s === 400 || s === 404);
    };
    const path = `/api/v2/task/${encodeURIComponent(id)}`;
    let status: number | undefined;
    try {
      return await this.get(path, { ...query, ...(team && { custom_task_ids: true, team_id: team }) });
    } catch (e) {
      if (!(e instanceof ClickUpError)) throw e;
      // ClickUp can reject an unscoped custom ID with a workspace authorization error.
      const needsWorkspace = bareCustomId && e.status === 401
        && /\b(?:team not authorized|OAUTH_0(?:23|26|27|29|3\d|4[0-5]))\b/i.test(e.message);
      if (!none(e) && !needsWorkspace) throw e;
      status = e.status;
    }
    if (bareCustomId) {
      // Every workspace is asked: the same custom id in two of them must not pick a task by the order they come in.
      const hits: { ws: Workspace; task: any }[] = [];
      for (const ws of await this.workspaces()) {
        try { hits.push({ ws, task: await this.get(path, { ...query, custom_task_ids: true, team_id: ws.id }) }); } catch (e) { if (!none(e)) throw e; }
      }
      if (hits.length > 1) {
        throw new ClickUpError(`${id} is a task in ${hits.length} workspaces (${hits.map((h) => h.ws.name).join(', ')}); `
          + `give its link instead, like https://app.clickup.com/t/${hits[0]!.ws.id}/${id}`);
      }
      if (hits.length) return hits[0]!.task;
    }
    throw new ClickUpError(`no task ${id} that this ClickUp user can open`, status);
  }

  /** Send `content` (markdown) as the token's user to a channel, person or thread (see `destination`). */
  async send(q: SendQuery) {
    const content = checkContent(q.content);
    return this.deliver(await this.destination(q), content);
  }

  /**
   * Uploads files to a task and returns links for a comment. A refusal with nothing uploaded yet did nothing; any failure after
   * that is uncertain and names the files already on the task.
   */
  async attach(task: TaskRef, files: OutFile[]): Promise<Uploaded[]> {
    const links: Uploaded[] = [];
    const uploaded = () => onTask(task, links);
    for (const f of files) {
      const form = new FormData();
      form.append('attachment', new Blob([new Uint8Array(f.data)]), f.name);
      let a: any;
      try {
        a = await this.request('POST', `/api/v2/task/${encodeURIComponent(task.id)}/attachment`, {}, form);
      } catch (e) {
        const msg = `uploading ${f.name} failed: ${(e as Error).message}.${uploaded()}`;
        throw refused(e) && !links.length ? new ClickUpError(msg) : new ClickUpUncertain(`${msg} Check the task before sending them again.`);
      }
      if (!a?.url) throw new ClickUpUncertain(`ClickUp gave no link for ${f.name}.${uploaded()} Check the task before sending them again.`);
      links.push({ name: String(a.title || f.name), url: String(a.url) });
    }
    return links;
  }

  /**
   * A plain `@Full Name` of someone in the workspace made a ClickUp mention (`[@Name](#user_mention#id)`, as ClickUp
   * writes its own): sent as plain text it is only black text that tags nobody. Names given to more than one person,
   * and ones already written as a mention, are left as they are; so is everything when the people cannot be read.
   */
  async withMentions(content: string, workspaceId: string): Promise<string> {
    if (!content.includes('@')) return content;
    let people: Person[];
    try {
      people = (await this.allWorkspaces()).find((w) => w.id === workspaceId)?.people ?? [];
    } catch { return content; }
    const byName = new Map<string, Person[]>();
    for (const p of people) if (p.name.trim()) {
      const k = p.name.trim().toLowerCase();
      byName.set(k, [...(byName.get(k) ?? []), p]);
    }
    const names = [...byName.entries()].filter(([, ps]) => ps.length === 1).map(([k, ps]) => ({ k, p: ps[0]! }))
      .sort((a, b) => b.k.length - a.k.length);
    if (!names.length) return content;
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^\\[\\w@])@(${names.map((n) => esc(n.k)).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
    const find = new Map(names.map((n) => [n.k, n.p]));
    return content.replace(re, (all, pre: string, name: string) => {
      const p = find.get(name.toLowerCase());
      return p ? `${pre}[@${p.name.trim()}](#user_mention#${p.id})` : all;
    });
  }

  /**
   * Send an approved message. Native chat attachments use the OAuth upload and message tools. A post goes out over the
   * API, which takes no files, so its files follow as the first reply in its thread; the post stands even when they fail.
   */
  async deliver(d: Destination, raw: string, files: OutFile[] = []) {
    const content = await this.withMentions(checkContent(raw), d.workspace_id);
    const tz = await this.timeZone();
    const mcp = files.length ? await this.special() : undefined;
    let channelId = d.channel_id;
    if (!channelId) {
      const dm = await this.request('POST', `/api/v3/workspaces/${d.workspace_id}/chat/channels/direct_message`, {}, { user_ids: [d.to_user!.id] });
      channelId = String((dm?.data ?? dm)?.id ?? '');
      if (!channelId) throw new ClickUpError('ClickUp did not open the DM');
    }
    const viaMcp = async (target: UploadTarget, text: string) => {
      const refs: string[] = [];
      for (const f of files) refs.push(attachmentRef(await mcp!.upload(target, f, d.workspace_id)));
      // ClickUp resolves its MCP attachment references in messages sent through that connection.
      const sent = await mcp!.call('clickup_send_chat_message', { ...target, content: [text, ...refs].filter(Boolean).join('\n\n'), content_format: 'text/md', workspace_id: d.workspace_id });
      if (sent?.success === false || !sent?.message_id) throw new ClickUpUncertain('ClickUp did not confirm the chat message');
      return String(sent.message_id);
    };
    if (mcp && !d.post) {
      const id = await viaMcp(d.reply_to ? { parent_message_id: d.reply_to } : { channel_id: channelId }, content);
      return { sent: true, id, workspace: d.workspace, channel: d.channel, channel_id: channelId,
        ...(d.reply_to && { reply_to: d.reply_to }), attached: files.length, ...stamp(Date.now(), tz) };
    }
    const path = d.reply_to
      ? `/api/v3/workspaces/${d.workspace_id}/chat/messages/${encodeURIComponent(d.reply_to)}/replies`
      : `/api/v3/workspaces/${d.workspace_id}/chat/channels/${encodeURIComponent(channelId)}/messages`;
    const body = d.post
      ? { type: 'post', content, content_format: 'text/md', post_data: { title: d.post.title, subtype: { id: d.post.subtype_id } } }
      : { type: 'message', content, content_format: 'text/md' };
    let r: any;
    try {
      r = await this.request('POST', path, {}, body);
    } catch (e) {
      // Only a 4xx answer (but a timeout) says the message was refused; anything else may have been kept.
      if (refused(e)) throw e;
      throw new ClickUpUncertain(`${(e as Error).message}`, e instanceof ClickUpError ? e.status : undefined);
    }
    const m = r?.data ?? r ?? {};
    const p = localParts(typeof m.date === 'number' ? m.date : Date.now(), tz);
    const id = m.id ? String(m.id) : null;
    let attached = 0; let filesError: string | undefined;
    if (mcp) {
      try {
        if (!id) throw new Error('ClickUp gave no id for the post to reply to');
        await viaMcp({ parent_message_id: id }, '');
        attached = files.length;
      } catch (e) {
        filesError = (e as Error).message;
      }
    }
    return {
      sent: true, id, workspace: d.workspace, channel: d.channel, channel_id: channelId,
      ...(d.reply_to && { reply_to: d.reply_to }), date: p.date, time: p.time,
      ...(files.length && { attached }), ...(filesError && { files_error: filesError }),
    };
  }
}

/** The id in a task id or link (`…/t/<id>`, or `…/t/<workspace>/<custom id>` with its workspace). */
export function taskId(ref: string): { id: string; team?: string } | null {
  const r = ref.trim();
  const m = /\/t\/(?:(\d+)\/)?([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/.exec(r);
  if (m) return { id: m[2]!, ...(m[1] && { team: m[1] }) };
  return /^[A-Za-z0-9_-]+$/.test(r) ? { id: r } : null;
}

/** Whether a failed request says ClickUp refused it (a 4xx but a timeout); anything else may have been kept. */
export const refused = (e: unknown) => {
  const s = e instanceof ClickUpError ? e.status : undefined;
  return s !== undefined && s >= 400 && s < 500 && s !== 408;
};

function checkContent(raw: string): string {
  const content = raw.trim();
  if (!content) throw new ClickUpError('the message is empty');
  if (content.length > MAX_SEND) throw new ClickUpError(`at most ${MAX_SEND} characters per message`);
  return content;
}

export function stamp(ms: number, tz: string) {
  const p = localParts(ms, tz);
  return { date: p.date, time: p.time, weekday: p.weekday };
}

function preview(m: RawMessage): string {
  const t = (m.content ?? '').trim();
  return t.length > PREVIEW ? `${t.slice(0, PREVIEW)}…` : t;
}
