// App state as signals: who is signed in, the projects and their chats, what the main area shows, and the open
// overlays. Components read `.value` and re-render when it changes; actions below are the only writers.
import { batch, computed, signal } from '../vendor/signals.js';
import { api, Unauthorized } from './api.js';
import { convs, projects, rootOf } from './chat-family.js';

export { convs, projects };

export const me = signal(null);
export const isOwner = computed(() => me.value?.name === 'owner'); // the main token or the owner's sign-in (no panel user may take the name)
/** The time the chat lists were last loaded: what decides which chats count as archived (see inbox.js). */
export const now = signal(Date.now());
/**
 * What the main area shows: { view: 'home' } | { view: 'draft', project, draft } | { view: 'chat', id, focusEvent } | { view: 'schedules' } | { view: 'approvals' } | { view: 'ssh' },
 * { view: 'settings', section, tab?, previous }, or, in a tab of its own, { view: 'code', id }, { view: 'preview', id } or
 * { view: 'sql' }.
 */
export const route = signal({ view: 'home' });
export const approvals = signal([]);
export const approvalsPending = signal(true);
export const approvalErrors = signal([]);
/** Database writes agents asked for on "write with approval" connections of the SQL editor. */
export const dbApprovals = signal([]);
/** Commands agents asked to run on SSH hosts set to "every command after approval". */
export const sshApprovals = signal([]);
/** ClickUp messages agents ask to send as you (your own ClickUp user), waiting for you; nobody else sees them. */
export const clickupApprovals = signal([]);
export const workspaceApprovals = signal([]);
export const workspaceApprovalError = signal('');
export const personalApprovals = computed(() => [...clickupApprovals.value, ...workspaceApprovals.value]);

const wide = () => innerWidth > 1280;
const pref = (k, v) => { try { const s = localStorage.getItem(k); return s == null ? v : JSON.parse(s); } catch { return v; } };
const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

export const ui = {
  /** Mobile chat picker and desktop sidebar visibility. */
  sidebarOpen: signal(false),
  chatFocus: signal(false),
  sidebarHidden: signal(pref('dalang-sidebar-hidden', false)),
  /** Closed until asked for, or until a turn in the open chat leaves changed files (see autoOpenInspector). */
  inspectorOpen: signal(wide() && pref('dalang-inspector', false)),
  /** The inspector's width in px on wide screens (dragged at its edge), and whether it fills the main area. */
  inspectorWidth: signal(pref('dalang-inspector-width', 340)),
  inspectorMax: signal(false),
  sections: signal(new Set(['changes', 'agents'])),
  reveal: signal(null),
  review: signal(null), // 'diff' (wide file review) or 'git' (full Git controls)
  railId: signal(null),
  palette: signal(false),
  addProject: signal(false),
  collapsed: signal(new Set(pref('dalang-collapsed', []))),
  /**
   * How the sidebar lists chats: 'project' (each project with its chats), 'status' (needs you, running, recent) or
   * 'archive' (the chats left idle for a while, by project).
   */
  groupBy: signal(pref('dalang-group-by', 'project')),
};

/** Only confirmed pins for the signed-in account. The server protects the whole chat family. */
export const pins = signal(new Set());
const orderKey = (user) => `dalang-project-order:${user.id ?? user.name}`;
const projectOrder = signal([]);
me.subscribe((user) => {
  pins.value = new Set();
  const order = user && pref(orderKey(user), []);
  projectOrder.value = Array.isArray(order) ? order : [];
  ui.railId.value = null;
});
const savePin = (id, pinned) => api(`/api/conversations/${encodeURIComponent(id)}/pin`, { method: 'PUT', body: { pinned } });
export const isPinned = (id, agents = []) => pins.value.has(id) || agents.some(c => pins.value.has(c.id));
export async function togglePin(id, agents = []) {
  const user = me.peek();
  const pinned = !isPinned(id, agents);
  await savePin(id, pinned);
  if (user !== me.peek()) return;
  const next = new Set(pins.peek());
  for (const key of pinned ? [id] : [id, ...agents.map(c => c.id)]) {
    // A poll started before this write may still be reading another project.
    if (latestLoad?.pending) latestLoad.pinChanges.set(key, pinned);
    if (pinned) next.add(key);
    else next.delete(key);
  }
  pins.value = next;
}

/** Import device-only shortcuts once, retaining failed writes for the next refresh. */
async function importPins(user, chats, confirmed) {
  if (!user) return;
  const key = `dalang-pins:${user.id ?? user.name}`;
  const saved = pref(key, []);
  if (!Array.isArray(saved) || !saved.length) return;
  const visible = new Set(chats.map(c => c.id));
  const pending = new Set(saved);
  let failed = false;
  await Promise.all([...pending].filter(id => visible.has(id)).map(async id => {
    try {
      if (!confirmed.has(id)) await savePin(id, true);
      pending.delete(id);
      confirmed.add(id);
    } catch { failed = true; }
  }));
  keep(key, [...pending]);
  if (failed && me.peek() === user) toast('Some old pins couldn’t be saved. Those chats may still expire. Retrying on refresh.', 'err');
}

/** Sort only the sidebar. New projects follow saved ones in server order. */
export const railProjects = computed(() => {
  const order = projectOrder.value;
  if (!order.length) return projects.value;
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...projects.value].sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length));
});

/** A project switch only changes the list. Opening a chat follows its top-level parent. */
export const railProject = computed(() => {
  const r = route.value.view === 'settings' ? route.value.previous : route.value;
  return railProjects.value.find((p) => p.id === ui.railId.value)
    ?? (r.view === 'chat' ? rootOf(r.id)?.project : null) ?? railProjects.value[0];
});

export function moveProject(id, targetId) {
  const ids = railProjects.peek().map(p => p.id);
  const from = ids.indexOf(id);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return;
  // When there is no open chat, the first project is implicitly selected.
  if (route.peek().view !== 'chat' && !ui.railId.peek()) ui.railId.value = ids[0];
  ids.splice(from, 1);
  ids.splice(to, 0, id);
  projectOrder.value = ids;
  if (me.peek()) keep(orderKey(me.peek()), ids);
}

export function selectProject(id) {
  ui.railId.value = id;
  setGroupBy('project');
  if (innerWidth > 900 && ui.sidebarHidden.value) toggleSidebar();
}

export function setGroupBy(by) {
  ui.groupBy.value = by;
  keep('dalang-group-by', by);
}

/**
 * chat id -> the `last_at` of its last turn when it was last looked at, so a chat that finished a turn since shows as
 * unread. Kept on this device only. Before the first look ever, every chat counts as seen (seeded in loadProjects).
 * The mark only moves forward, so details that come back late cannot turn a read turn unread again.
 */
export const seen = signal(pref('dalang-seen', null));
function markSeen(list) {
  const next = { ...seen.value };
  let changed = false;
  for (const c of list) if (c.last_at && !(next[c.id] >= c.last_at)) { next[c.id] = c.last_at; changed = true; }
  if (!changed) return;
  seen.value = next;
  keep('dalang-seen', next);
}

/** Chats whose inspector was closed by hand: changed files do not open it again there until the page reloads. */
const dismissed = new Set();

export function toggleSection(name, open) {
  const next = new Set(ui.sections.peek());
  if (open) next.add(name); else next.delete(name);
  ui.sections.value = next;
}

export function toggleInspector(open = !ui.inspectorOpen.value, tab) {
  const r = route.peek();
  if (r.view === 'chat') { if (open) dismissed.delete(r.id); else dismissed.add(r.id); }
  batch(() => {
    if (open) ui.chatFocus.value = false;
    if (!open || tab) ui.review.value = null;
    if (tab) {
      toggleSection(tab, true);
      ui.reveal.value = { name: tab };
    }
    ui.inspectorOpen.value = open;
    if (!open) ui.inspectorMax.value = false;
  });
  if (wide()) keep('dalang-inspector', open);
}

/** The open chat's files changed: show them, on a screen wide enough for a column, unless it was closed there. */
export function autoOpenInspector(id, changed) {
  if (!changed || !wide() || ui.chatFocus.peek() || ui.inspectorOpen.peek() || dismissed.has(id)) return;
  batch(() => { toggleSection('changes', true); ui.inspectorOpen.value = true; });
}

export function setInspectorWidth(px) {
  // Only the docked column shares space with the sidebar and chat.
  const max = wide() ? innerWidth - 760 : innerWidth;
  const w = Math.round(Math.min(Math.max(px, 320), max));
  ui.inspectorWidth.value = w;
  keep('dalang-inspector-width', w);
}
export function toggleSidebar() {
  if (innerWidth <= 900) ui.sidebarOpen.value = !ui.sidebarOpen.value;
  else { ui.sidebarHidden.value = !ui.sidebarHidden.value; keep('dalang-sidebar-hidden', ui.sidebarHidden.value); }
}
export function toggleCollapsed(projectId) {
  const next = new Set(ui.collapsed.value);
  if (next.has(projectId)) next.delete(projectId); else next.add(projectId);
  ui.collapsed.value = next;
  keep('dalang-collapsed', [...next]);
}

// ---------- toasts ----------
export const toasts = signal([]);
let toastId = 0;
export function dismissToast(id) { toasts.value = toasts.value.filter((t) => t.id !== id); }
/** A short message at the bottom of the screen; `tone`: 'ok' | 'err'. */
export function toast(text, tone = 'ok') {
  if (!text) return;
  const id = ++toastId;
  toasts.value = [...toasts.value.slice(-3), { id, text, tone }];
  setTimeout(() => dismissToast(id), tone === 'err' ? 8000 : 4000);
}
/** Wraps an async handler: a failure becomes an error toast (a 401 already sent the user to the sign-in screen). */
export const guarded = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) { if (!(e instanceof Unauthorized)) toast(e.message, 'err'); return undefined; }
};

// ---------- projects and chats ----------
export function findConv(id) {
  for (const project of projects.value) {
    const conv = (convs.value.get(project.id) || []).find((c) => c.id === id);
    if (conv) return { project, conv };
  }
  return null;
}

// The onboarding check and sidebar quota display can share the same initial requests.
let accountRequest;
export function loadAccountLists() {
  const user = me.peek();
  if (accountRequest?.user === user) return accountRequest.promise;
  const promise = Promise.all([api('/api/accounts'), api('/api/accounts?backend=claude')])
    .finally(() => { if (accountRequest?.promise === promise) accountRequest = null; });
  accountRequest = { user, promise };
  return promise;
}

// Publish names first, but keep the cross-project chat tree atomic. A child can
// belong to a different project and would briefly look like a top-level chat.
export const projectPhase = signal('ready');
export function beginProjectLoad() {
  batch(() => {
    projects.value = [];
    convs.value = new Map();
    projectPhase.value = 'projects';
  });
}

let latestLoad;
export function loadProjects({ poll = false } = {}) {
  if (poll && latestLoad?.pending && latestLoad.user === me.peek()) return latestLoad.promise;
  const request = { user: me.peek(), pending: true, pinChanges: new Map() };
  latestLoad = request;
  request.promise = readProjects(request).finally(() => { request.pending = false; });
  return request.promise;
}

async function readProjects(request) {
  const initial = projectPhase.peek() !== 'ready';
  const current = () => latestLoad === request && me.peek() === request.user;
  if (initial) projectPhase.value = 'projects';
  let list;
  const entries = [];
  try {
    list = await api('/api/projects');
    if (initial && current() && list.length) batch(() => {
      projects.value = list;
      projectPhase.value = 'chats';
    });
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
      while (request.pending && current() && next < list.length) {
        const index = next++;
        const { id } = list[index];
        entries[index] = [id, await api(`/api/projects/${id}/conversations`)];
      }
    }));
  } catch (error) {
    if (current() && initial) projectPhase.value = 'error';
    if (current()) throw error;
  }
  if (!current()) return latestLoad.user === request.user && latestLoad !== request ? latestLoad.promise : undefined;
  const chats = entries.flatMap(([, list]) => list);
  const confirmed = new Set(chats.filter(c => c.pinned).map(c => c.id));
  await importPins(request.user, chats, confirmed);
  if (!current()) return latestLoad.user === request.user && latestLoad !== request ? latestLoad.promise : undefined;
  for (const [id, pinned] of request.pinChanges) {
    if (pinned) confirmed.add(id);
    else confirmed.delete(id);
  }
  batch(() => {
    // A refresh can discover a deletion before DELETE returns. The old tree still identifies the sidebar project.
    const currentRoute = route.peek();
    const open = currentRoute.view === 'settings' ? currentRoute.previous : currentRoute;
    if (open.view === 'chat' && !chats.some(c => c.id === open.id)) {
      ui.railId.value = railProject.peek()?.id ?? null;
    }
    pins.value = confirmed;
    projects.value = list;
    convs.value = new Map(entries);
    now.value = Date.now();
    projectPhase.value = 'ready';
    if (!seen.value) { seen.value = {}; markSeen(chats); }
  });
  // The open chat is gone (deleted elsewhere, or its project removed); the one in view is read as it changes.
  const r = route.value;
  for (const id of drafts.keys()) if (!list.some(p => p.id === id)) drafts.delete(id);
  const prior = r.view === 'settings' ? r.previous : r;
  if (prior.view === 'draft' && !drafts.has(prior.project.id)) {
    if (r.view === 'settings') route.value = { ...r, previous: { view: 'home' } };
    else goHome();
  } else if (r.view === 'chat' && !findConv(r.id)) goHome();
  else if (r.view === 'chat') markSeen([findConv(r.id).conv]);
  else if (r.view === 'settings' && r.previous.view === 'chat' && !findConv(r.previous.id)) {
    route.value = { ...r, previous: { view: 'home' } };
    setHash('');
  }
}

/**
 * Patch a chat in the sidebar's lists (status, title or last turn changed in the open chat). The chat in view, or one
 * whose turn was watched to its end (`read`), is read as it changes, so the next poll does not show it as unread.
 * A patch older than what the list has (details that came back after newer ones) is dropped.
 */
export function patchConv(id, patch, read = false) {
  const found = findConv(id);
  if (!found || (patch.last_at && found.conv.last_at && patch.last_at < found.conv.last_at)) return;
  const conv = { ...found.conv, ...patch };
  const r = route.peek();
  if (read || (r.view === 'chat' && r.id === id)) markSeen([conv]);
  if (Object.entries(patch).every(([k, v]) => found.conv[k] === v)) return;
  const next = new Map(convs.value);
  next.set(found.project.id, next.get(found.project.id).map((c) => (c.id === id ? conv : c)));
  convs.value = next;
}

const setHash = (hash) => history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);

/** `focusEvent`: the id of a message to scroll to and mark (from a search result). */
export function openChat(id, focusEvent) {
  if (!findConv(id)) { goHome(); return; }
  batch(() => {
    const current = route.peek();
    if (current.view !== 'settings' || current.previous.id !== id) {
      if (innerWidth <= 900) {
        ui.inspectorOpen.value = false;
        ui.inspectorMax.value = false;
      }
      if (current.id !== id) ui.review.value = null;
      ui.railId.value = null;
    }
    route.value = { view: 'chat', id, focusEvent };
    ui.sidebarOpen.value = false;
    ui.palette.value = false;
  });
  markSeen([findConv(id).conv]);
  setHash(`#c=${encodeURIComponent(id)}`);
}

export function goHome() {
  openView('home');
}

export function openView(view) {
  if (view === 'approvals') void refreshWorkspaceApprovals();
  batch(() => {
    route.value = { view };
    ui.sidebarOpen.value = false;
    ui.palette.value = false;
  });
  setHash('');
}

/** Whether a route fills a browser tab of its own, without the rest of the panel. */
export const ownTab = (r) => r.view === 'code' || r.view === 'sql' || r.view === 'preview';

/** The code editor on a chat's folder, in a new browser tab (it signs in with the same stored token). */
export function openCodeEditor(id) {
  window.open(`/code#c=${encodeURIComponent(id)}`, `dalang-code-${id}`);
}

/** The SQL editor in its own browser tab: the panel's database connections, not tied to a chat. */
export function openSqlEditor() {
  window.open('/sql', 'dalang-sql');
}

// Unsent messages and their files belong to this signed-in session, never to the shared chat list.
const drafts = new Map();
me.subscribe(() => drafts.clear());

export async function sendFirstPrompt(draft, prompt, attachments) {
  const { project, backend, model, effort } = draft.peek();
  if (drafts.get(project) !== draft) return;
  const { id } = await api(`/api/projects/${project}/prompts`, {
    method: 'POST', body: { prompt, attachments, backend, model, effort },
  });
  if (drafts.get(project) !== draft) return;
  drafts.delete(project);
  // The message is already queued. A failed sidebar refresh must not invite another send.
  const current = route.peek();
  const previous = current.view === 'settings' ? current.previous : current;
  if (previous.draft === draft) {
    const next = new Map(convs.peek());
    const list = next.get(project) || [];
    if (!list.some(c => c.id === id)) {
      next.set(project, [...list, { id, project_id: project, backend, model, effort, title: prompt.slice(0, 80) }]);
      convs.value = next;
    }
    if (current.view === 'settings') route.value = { ...current, previous: { view: 'chat', id } };
    else openChat(id);
  }
  await loadProjects().catch(() => toast('Message sent. Could not refresh the chat list.', 'err'));
}

/** `worktree`: the chat gets its own git branch and folder, so it cannot collide with other chats in the project. */
export const newChat = (project, worktree = false) => guarded(async () => {
  if (!worktree) {
    const user = me.peek();
    const current = route.peek();
    let draft = drafts.get(project.id);
    if (!draft) {
      const { backend } = await api(`/api/projects/${project.id}/chat-defaults`);
      if (user !== me.peek() || current !== route.peek()) return;
      draft = signal({ project: project.id, backend, model: '', effort: '', text: '', files: [], sending: false });
      drafts.set(project.id, draft);
    }
    batch(() => {
      if (ui.groupBy.peek() === 'archive') setGroupBy('project');
      ui.railId.value = project.id;
      ui.sidebarOpen.value = false;
      ui.palette.value = false;
      ui.review.value = null;
      route.value = { view: 'draft', project, draft };
    });
    setHash('');
    return;
  }
  const c = await api(`/api/projects/${project.id}/conversations`, { method: 'POST', body: { worktree } });
  await loadProjects();
  if (ui.groupBy.peek() === 'archive') setGroupBy('project');
  openChat(c.id);
});

/** Emptied between sessions: the next one may not see them. */
function clearSharedApprovals() {
  batch(() => { approvals.value = []; dbApprovals.value = []; sshApprovals.value = []; });
}
export function clearApprovals() {
  batch(() => { approvalsPending.value = true; approvalErrors.value = []; clearSharedApprovals(); clickupApprovals.value = []; workspaceApprovals.value = []; workspaceApprovalError.value = ''; });
}

// A new session must start empty even if its first poll fails.
me.subscribe(clearApprovals);

let workspaceRequest;
export function refreshWorkspaceApprovals({ poll = false } = {}) {
  const user = me.value;
  if (!user) return;
  const current = workspaceRequest;
  if (current?.user === user) {
    // A slow poll still gets to publish. Changes during it need just one fresh read afterwards.
    if (poll) return current.promise;
    return current.followUp ??= current.promise.then(() => {
      if (me.value === user) return refreshWorkspaceApprovals({ poll: true });
    });
  }
  const request = { user };
  workspaceRequest = request;
  request.promise = api('/api/valid-workspace/approvals').then(workspace => {
    if (me.value === user) batch(() => { workspaceApprovals.value = workspace; workspaceApprovalError.value = ''; });
  }, err => {
    if (me.value === user) batch(() => {
      if (err.status === 403 || err instanceof Unauthorized) workspaceApprovals.value = [];
      workspaceApprovalError.value = err.status === 403 ? 'denied' : 'unavailable';
    });
  }).finally(() => {
    if (workspaceRequest === request) workspaceRequest = null;
  });
  return request.promise;
}

const approvalFeeds = [
  { key: 'chat', url: '/api/approvals', list: approvals },
  { key: 'db', url: '/api/db/approvals', list: dbApprovals },
  { key: 'ssh', url: '/api/ssh/approvals', list: sshApprovals },
  { key: 'clickup', url: '/api/clickup/approvals', list: clickupApprovals },
];

let approvalRead = 0;
export async function refreshApprovals({ poll = false } = {}) {
  const user = me.value;
  if (!user) return;
  const read = ++approvalRead;
  // A slow or unavailable service must not hide requests from the others. A poll that
  // started before a decision must not restore the old list after a newer read.
  const reads = approvalFeeds.map(async feed => {
    const { key, url, list } = feed;
    let items, failure;
    try { items = await api(url); } catch (error) { failure = error; }
    if (me.value !== user || feed.applied > read) return;
    feed.applied = read;
    batch(() => {
      if (!failure) list.value = items;
      else if (failure.status === 403 || failure instanceof Unauthorized) list.value = [];
      const errors = approvalErrors.peek();
      if (failure && !errors.includes(key)) approvalErrors.value = [...errors, key];
      if (!failure && errors.includes(key)) approvalErrors.value = errors.filter(k => k !== key);
    });
  });
  await Promise.all([refreshWorkspaceApprovals({ poll }), ...reads]);
  if (me.value === user) approvalsPending.value = false;
}

export function openSettings(section = 'appearance', tab) {
  const current = route.peek();
  if (ownTab(current)) return;
  const previous = current.view === 'settings' ? current.previous : current;
  if (section === 'mcp' && !tab) tab = current.view === 'settings' && current.section === 'mcp' ? current.tab : 'clickup';
  batch(() => {
    route.value = { view: 'settings', section, previous, ...(tab && { tab }) };
    ui.palette.value = false;
    ui.sidebarOpen.value = false;
  });
}

export function closeSettings() {
  const r = route.peek();
  if (r.view !== 'settings') return;
  const { previous } = r;
  if (previous.view === 'chat') openChat(previous.id, previous.focusEvent);
  else route.value = previous;
}
