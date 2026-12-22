// An open chat: the header (context, run state, branch), the thread and the composer. Its state lives in `chat`, which
// the inspector (Changes, Schedules, Info) reads too.
import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { batch, signal } from '../vendor/signals.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { Icon, Menu, MenuItem } from './ui.js';
import { projectGlyph, projectMark } from './project-rail.js';
import {
  refreshWorkspaceApprovals, findConv, goHome, me, openCodeEditor, patchConv, route, toast, autoOpenInspector, toggleInspector, toggleSidebar, ui,
} from './store.js';
import { groupTurns, historyPage, startStream, ThreadModel } from './stream.js';
import { Turn } from './thread.js';
import { Composer } from './composer.js';
import { chatRequests, ChatRequest } from './approvals.js';
import { MemoryModal } from './memory.js';
import { PreviewModal } from './app-preview.js';
import { clock } from './format.js';

/** The open chat, shared with the inspector. `version` goes up whenever the thread model changed. */
export const chat = {
  id: signal(null),
  conv: signal(null),
  git: signal(null),
  gitError: signal(''),
  queue: signal([]),
  version: signal(0),
  model: new ThreadModel(),
  /** The turns not loaded yet: `{ before, more, loading }`; null until the first page came. */
  older: signal(null),
  /** The events the model was built from, so earlier turns can be folded in ahead of them. */
  events: [],
  /** Goes up each time a chat is opened (also the same one again): an answer for an earlier opening is dropped. */
  session: 0,
  /** A search hit to load back to once the page being loaded is in (it may not reach that far). */
  focus: null,
  /** The first event loaded (set as a page comes, before its events are folded in). */
  first: null,
};

/**
 * Fold the page of turns before the loaded ones in ahead of them (back to event `focus` when given): the model is built
 * again from all of them. `beforeSwap` runs just before the thread changes (to keep the scroll position).
 */
async function loadEarlier(id, focus, beforeSwap) {
  const o = chat.older.peek();
  if (!o?.more) return;
  if (o.loading) { if (focus) chat.focus = focus; return; }
  const session = chat.session;
  chat.older.value = { ...o, loading: true };
  try {
    const page = await historyPage(id, { before: o.before, focus });
    if (chat.session !== session) return;
    chat.events = [...page.events, ...chat.events];
    chat.first = page.events[0]?.id ?? chat.first;
    const model = new ThreadModel();
    model.apply(chat.events);
    beforeSwap?.();
    batch(() => {
      chat.model = model;
      chat.older.value = { before: page.before, more: page.more };
      chat.version.value++;
    });
  } catch (e) {
    if (chat.session !== session) return;
    chat.older.value = o;
    toast(e.message, 'err');
  }
  if (chat.session === session) await focusWanted(id, beforeSwap);
}

/** A search hit asked for while a page loaded, and not in what is loaded now: load back to it. */
async function focusWanted(id, beforeSwap) {
  const wanted = chat.focus;
  chat.focus = null;
  if (wanted && chat.first && Number(wanted) < chat.first) await loadEarlier(id, wanted, beforeSwap);
}

/**
 * Load the chat's details. The sidebar's copy is patched even when another chat opened meanwhile; `watched` (a turn's
 * end shown in this chat) marks that turn read then too, so the answer coming late does not leave it unread. Details
 * older than the ones already shown (two refreshes answered out of order) are not shown.
 */
export async function refreshConv(id = chat.id.value, watched = false) {
  const c = await api(`/api/conversations/${id}`);
  patchConv(id, { status: c.status, last_at: c.last_at, last_turn: c.turns?.at(-1)?.status ?? null, ...(c.title && { title: c.title }) }, watched);
  if (chat.id.value === id && !(chat.conv.value?.id === id && chat.conv.value.last_at > c.last_at)) chat.conv.value = c;
}
export async function refreshQueue(id = chat.id.value) {
  const q = await api(`/api/conversations/${id}/queue`);
  if (chat.id.value === id) chat.queue.value = q;
}
export async function refreshGit(id = chat.id.value) {
  const session = chat.session;
  const current = () => chat.session === session && chat.id.peek() === id;
  if (current()) chat.gitError.value = '';
  try {
    const s = await api(`/api/conversations/${id}/git`);
    if (!current()) return;
    chat.git.value = s;
    autoOpenInspector(id, s?.files?.length);
  } catch (e) {
    if (current() && !chat.git.peek()) chat.gitError.value = e.message;
    throw e;
  }
}

const TURN_END = new Set(['turn.completed', 'turn.failed', 'turn.status', 'process.exit', 'user.prompt']);

function ChatHead({ draft, project, conv, turns, onJump, earlier, mobile }) {
  const c = chat.conv.value || conv;
  const [memory, setMemory] = useState(false);
  const [preview, setPreview] = useState(false);
  const focused = ui.chatFocus.value;
  const branch = chat.git.value?.branch || c?.branch;
  const prompts = turns.map((t) => t.prompt).filter(Boolean).reverse();
  useEffect(() => {
    const small = matchMedia('(max-width: 900px)');
    const reset = () => { ui.chatFocus.value = false; };
    const esc = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open], .menu-pop, .mention-pop')) reset();
    };
    small.addEventListener('change', reset);
    addEventListener('keydown', esc);
    return () => { small.removeEventListener('change', reset); removeEventListener('keydown', esc); reset(); };
  }, []);
  return html`<header class="chat-head">
    ${mobile ? html`<button class="icon-btn" aria-label="Back to inbox" onClick=${goHome}><${Icon} name="chevron-left" /></button>
      <button class="mobile-conversation" aria-label=${`Switch chats · ${project?.name || ''} · ${c?.title || 'New chat'}`} onClick=${toggleSidebar}>
        ${project && html`<span class=${projectMark(project.id)}>${projectGlyph(project)}</span>`}
        <span class="crumbs"><span class="crumb-title">${c?.title || 'New chat'}</span>
          <span class="chat-location"><span>${project?.name}</span><${Icon} name="chevron-down" class="tiny" /></span>
        </span>
      </button>` : html`<button class="icon-btn sidebar-toggle" aria-label="Show sidebar" title="Sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>
    <div class="crumbs">
      <span class="crumb-title" title=${c?.title || 'New chat'}>${c?.title || 'New chat'}</span>
      ${(branch || project?.name) && html`<span class="chat-location" title=${branch || project.name}>
        <${Icon} name=${branch ? 'git-branch' : 'folder'} class="tiny" /><span>${branch || project.name}</span>
      </span>`}
    </div>
    <div class="spacer"></div>`}
    <${Menu} label="Prompt history" icon="history" class="prompt-history">
      <div class="menu-label">Jump to prompt</div>
      ${prompts.map((p) => html`<${MenuItem} key=${p.key} title=${p.text} onClick=${() => onJump(p.eventId)}>
        <small>${clock(p.at)}</small>${p.text || 'Attachment'}
      <//>`)}
      ${!prompts.length && html`<div class="menu-label">No prompts yet</div>`}
      ${chat.older.value?.more && html`<${MenuItem} icon="arrow-up" disabled=${chat.older.value.loading} onClick=${() => earlier()}>Load earlier turns<//>`}
    <//>
    <button class="icon-btn chat-max" aria-label="Focus chat" title=${focused ? 'Restore panels (Esc)' : 'Focus chat'} aria-pressed=${focused} onClick=${() => { ui.chatFocus.value = !focused; }}><${Icon} name=${focused ? 'minimize-2' : 'maximize-2'} /></button>
    <${Menu} label="Chat tools">
      ${project && html`<${MenuItem} icon="lightbulb" onClick=${() => setMemory(true)}>Memory<//>`}
      ${!draft && html`<${MenuItem} icon="square-code" onClick=${() => openCodeEditor(chat.id.value)}>Open code editor<//>`}
      ${!draft && me.value?.preview && html`<${MenuItem} icon="monitor" onClick=${() => setPreview(true)}>Preview app<//>`}
    <//>
    <${MemoryModal} project=${project} open=${memory} onClose=${() => setMemory(false)} />
    ${!draft && html`<${PreviewModal} conversationId=${chat.id.value} open=${preview} onClose=${() => setPreview(false)} />`}
    ${!mobile && !draft && html`<button class="icon-btn" aria-label="Inspector" title="Workspace · Changes, agents, schedules and chat info" aria-pressed=${!focused && ui.inspectorOpen.value} onClick=${() => toggleInspector(focused || !ui.inspectorOpen.value)}><${Icon} name="panel-right" /></button>`}
  </header>`;
}

export function ChatView({ id, focusEvent, hidden, mobile, draft, project }) {
  const found = draft ? { project } : findConv(id);
  const [attached, setAttached] = useState([]);
  const files = draft ? draft.value.files : attached;
  const setFiles = draft ? (update) => {
    const state = draft.peek();
    if (!state.sending) draft.value = { ...state, files: typeof update === 'function' ? update(state.files) : update };
  } : setAttached;
  const [draggingFiles, setDraggingFiles] = useState(false);
  const onDragOver = (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDraggingFiles(true);
  };
  const onDrop = (e) => {
    setDraggingFiles(false);
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    const dropped = [...e.dataTransfer.files];
    setFiles((current) => [...current, ...dropped]);
  };
  const scroller = useRef(null);
  const reuse = useRef(null);
  const jump = (eventId) => {
    const el = scroller.current?.querySelector(`[data-event="${eventId}"]`);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ block: 'start' });
    el.querySelector('button')?.focus({ preventScroll: true });
  };
  const stick = useRef(true); // follow new output while the user is at the bottom
  const pinned = useRef(0); // a search hit was just scrolled to: the replay after it must not scroll it away
  const keep = useRef(null); // earlier turns go in above: where the view was, so it stays put
  const hitShown = useRef(null);
  const keepScroll = () => {
    const el = scroller.current;
    if (el) keep.current = { height: el.scrollHeight, top: el.scrollTop };
  };

  // Reset during render, not in an effect, so the first frame of a newly opened chat never shows the previous one.
  if (chat.id.peek() !== id) {
    batch(() => {
      chat.id.value = id;
      chat.conv.value = found?.conv || null;
      chat.git.value = null;
      chat.gitError.value = '';
      chat.queue.value = [];
      chat.model = new ThreadModel();
      chat.older.value = draft ? { more: false } : null;
      chat.events = [];
      chat.session++;
      chat.focus = null;
      chat.first = null;
      chat.version.value++;
    });
  }

  const session = chat.session;
  useEffect(() => {
    if (draft) return;
    stick.current = true;
    hitShown.current = null;
    let frame = 0;
    let pending = [];
    let stop = () => {};
    let gone = false;
    const current = () => !gone && chat.session === session && chat.id.peek() === id;
    // Many events arrive at once while the history replays: fold them in once per frame.
    const flush = () => {
      frame = 0;
      if (!current()) return;
      const events = pending;
      pending = [];
      // Rebuilding after pagination needs each command start and finish, not every intermediate log snapshot.
      for (const event of events) {
        if (event.type !== 'item.updated' || event.data?.item?.type !== 'command_execution') chat.events.push(event);
      }
      chat.model.apply(events);
      chat.version.value++;
      if (events.some((e) => TURN_END.has(e.type))) {
        refreshQueue(id).catch(() => {});
        refreshConv(id, route.peek().view === 'chat').catch(() => {});
      }
      if (events.some((e) => e.type === 'turn.status')) {
        refreshGit(id).catch(() => {});
        void refreshWorkspaceApprovals();
      }
      if (events.some((e) => e.type === 'conversation.title')) refreshConv(id).catch(() => {});
    };
    const take = (events) => {
      if (!current()) return;
      pending.push(...events);
      frame ||= requestAnimationFrame(flush);
    };
    // The last turns first (a long chat is megabytes), then the stream on from them; earlier turns on request.
    historyPage(id, { focus: focusEvent }).then((page) => {
      if (!current()) return;
      chat.older.value = { before: page.before, more: page.more };
      chat.first = page.events[0]?.id ?? null;
      if (page.events.length) take(page.events);
      focusWanted(id, keepScroll); // a search hit in this chat that came while this page loaded
      stop = startStream(id, take, page.last);
    }, () => {
      if (!current()) return;
      chat.older.value = { before: null, more: false };
      stop = startStream(id, take); // the whole history over the stream
    });
    refreshConv(id).catch(() => {});
    refreshQueue(id).catch(() => {});
    refreshGit(id).catch(() => {});
    return () => {
      gone = true;
      stop();
      cancelAnimationFrame(frame);
      if (chat.session === session && chat.id.peek() === id) chat.id.value = null; // reopening it later replays the stream into a fresh model
    };
  }, [id]);

  const earlier = (focus) => loadEarlier(id, focus, keepScroll);
  // A search hit in this chat, before the turns loaded: load back to it.
  useEffect(() => {
    if (!focusEvent) return;
    const o = chat.older.peek();
    if (!o || o.loading) { chat.focus = focusEvent; return; } // a page is on its way: on from it once it is in
    if (chat.first && Number(focusEvent) < chat.first) earlier(focusEvent);
  }, [focusEvent]);

  const version = chat.version.value;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || hidden) return;
    const kept = keep.current;
    keep.current = null;
    if (!focusEvent) hitShown.current = null;
    if (focusEvent && hitShown.current !== focusEvent) {
      const hit = el.querySelector(`[data-event="${focusEvent}"]`);
      if (hit) {
        hit.scrollIntoView({ block: 'center' });
        pinned.current = Date.now() + 2000;
        stick.current = false;
        hitShown.current = focusEvent;
        return;
      }
    }
    if (kept) { el.scrollTop = kept.top + el.scrollHeight - kept.height; return; }
    if (stick.current && Date.now() > pinned.current) el.scrollTop = el.scrollHeight;
  }, [version, hidden, focusEvent]);

  // The queue, attachments and growing draft can shrink the viewport after the events have painted.
  useLayoutEffect(() => {
    const el = scroller.current;
    const observer = new ResizeObserver(() => {
      if (stick.current && el.clientHeight && Date.now() > pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const onScroll = (e) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 200 && !stick.current) earlier(); // reading up to the top: the turns before come on their own
  };

  const model = chat.model;
  const conv = chat.conv.value || found?.conv;
  const running = conv?.status === 'running';
  const turns = groupTurns(model.blocks);
  if (chat.older.value && running && !turns.length) turns.push({ key: 'starting', history: [], notes: [] });
  const requests = chatRequests(id);
  const older = chat.older.value;

  return html`<main class="main chat-drop-zone" hidden=${hidden} inert=${mobile && !draft && ui.inspectorOpen.value} onDragOver=${onDragOver} onDrop=${onDrop}
    onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDraggingFiles(false); }}>
    ${draggingFiles && html`<div class="file-drop-hint"><span>Drop files to attach</span></div>`}
    <${ChatHead} draft=${draft} mobile=${mobile} turns=${turns} onJump=${jump} earlier=${earlier} project=${found?.project} conv=${found?.conv} />
    <div class="thread" ref=${scroller} onScroll=${onScroll}>
      <div class="thread-inner">
        ${!older && !model.blocks.length && html`<${Skeleton} kind="chat" label="Loading chat history" />`}
        ${older?.more && html`<button class="btn sm thread-earlier" disabled=${older.loading} onClick=${() => earlier()}>
          ${older.loading ? html`<${Skeleton} kind="line" label="Loading earlier turns" />` : html`<${Icon} name="arrow-up" />Load earlier turns`}</button>`}
        ${older && !model.blocks.length && !running && !requests.length && html`<div class="thread-empty">
          <div class="empty-icon"><${Icon} name="message-square" /></div>
          <strong>Start the conversation</strong>
          <span class="dim">${found?.project?.name}: the agent works in ${conv?.worktree ? `its own worktree on ${conv.branch}` : 'the project folder'}.</span>
        </div>`}
        ${turns.map((turn) => html`<${Turn} key=${turn.key} turn=${turn} version=${turn.answer?.v}
          focusEvent=${focusEvent} active=${running && turn === turns.at(-1) ? model : null}
          backend=${conv?.backend} root=${conv?.worktree || found?.project?.path} conversationId=${id}
          onReuse=${(text) => reuse.current?.(text)} />`)}
        ${requests.map(row => html`<${ChatRequest} key=${row.key} row=${row} />`)}
      </div>
    </div>
    <${Composer} draft=${draft} reuse=${reuse} files=${files} setFiles=${setFiles} id=${id} />
  </main>`;
}
