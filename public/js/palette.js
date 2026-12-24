// The command palette (Ctrl/⌘ K): jump to a chat, search what was said in every chat, or run an action.
import { Skeleton } from './loading.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api, Unauthorized } from './api.js';
import { Icon, Modal, PaletteHelp } from './ui.js';
import { newChat, openChat, openSettings, openSqlEditor, openView, projects, route, toggleInspector, ui } from './store.js';
import { theme } from './theme.js';
import { ago, paletteChats } from './inbox.js';
import { projectMark, projectGlyph } from './project-rail.js';
import { signOut } from './session.js';

/** `text` with every search word wrapped in <mark>, as vnodes. */
function marked(text, terms) {
  const words = terms.filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return text;
  return String(text).split(new RegExp(`(${words.join('|')})`, 'gi')).map((part, i) => (i % 2 ? html`<mark>${part}</mark>` : part));
}

function actions() {
  const list = [];
  const r = route.value;
  if (r.view === 'chat') {
    list.push({ id: 'changes', icon: 'git-branch', label: 'Open Changes', run: () => toggleInspector(true, 'changes') });
    list.push({ id: 'sched-chat', icon: 'clock', label: 'Schedule a prompt in this chat', run: () => toggleInspector(true, 'schedules') });
  }
  for (const p of projects.value) {
    list.push({ id: `new-${p.id}`, icon: 'plus', label: `New chat in ${p.name}`, run: () => newChat(p)() });
    list.push({ id: `wt-${p.id}`, icon: 'git-branch', label: `New chat in own worktree: ${p.name}`, run: () => newChat(p, true)() });
  }
  list.push({ id: 'schedules', icon: 'clock', label: 'Scheduled prompts', run: () => openView('schedules') });
  list.push({ id: 'sql', icon: 'database', label: 'Open SQL Editor', run: () => { ui.palette.value = false; openSqlEditor(); } });
  list.push({ id: 'approvals', icon: 'shield-check', label: 'Approvals', run: () => openView('approvals') });
  list.push({ id: 'ssh', icon: 'terminal', label: 'SSH hosts', run: () => openView('ssh') });
  list.push({ id: 'add-project', icon: 'folder-plus', label: 'Add project', run: () => { ui.addProject.value = true; } });
  list.push({ id: 'codex', icon: 'key-round', label: 'Settings: Codex accounts', run: () => openSettings('codex') });
  list.push({ id: 'claude', icon: 'key-round', label: 'Settings: Claude Code accounts', run: () => openSettings('claude') });
  list.push({ id: 'defaults', icon: 'sliders-horizontal', label: 'Settings: Model & effort defaults', run: () => openSettings('defaults') });
  list.push({ id: 'users', icon: 'users', label: 'Settings: Users', run: () => openSettings('users') });
  list.push({ id: 'system', icon: 'cpu', label: 'Settings: System status', run: () => openSettings('system') });
  list.push({ id: 'appearance', icon: 'palette', label: 'Settings: Appearance', run: () => openSettings('appearance') });
  list.push({ id: 'theme', icon: theme.value === 'dark' ? 'sun' : 'moon', label: `Switch to ${theme.value === 'dark' ? 'light' : 'dark'} theme`,
    run: () => { theme.value = theme.value === 'dark' ? 'light' : 'dark'; } });
  list.push({ id: 'signout', icon: 'log-out', label: 'Sign out', run: signOut });
  return list;
}

function Palette() {
  const [q, setQ] = useState('');
  const [scope, setScope] = useState('All');
  const [selected, setSelected] = useState(null);
  const [response, setResponse] = useState(null);
  const input = useRef(null);
  const listRef = useRef(null);
  const query = q.trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const includes = (group) => scope === 'All' || scope === group;
  const lookup = includes('Messages') && query.length >= 2 ? query : '';
  const result = lookup && response?.query === lookup ? response : null;
  const searching = !!lookup && !result;
  const reset = () => {
    setSelected(null);
    if (listRef.current) listRef.current.scrollTop = 0;
    input.current?.focus();
  };

  useEffect(() => {
    if (!lookup) { setResponse(null); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      api(`/api/search?q=${encodeURIComponent(lookup)}`)
        .then((r) => { if (live) setResponse({ query: lookup, hits: r.filter((x) => x.kind !== 'title') }); })
        .catch((e) => { if (live && !(e instanceof Unauthorized)) setResponse({ query: lookup, error: true }); });
    }, 220);
    return () => { live = false; clearTimeout(t); };
  }, [lookup]);

  const matches = (s) => terms.every((t) => s.toLowerCase().includes(t));
  const chats = includes('Chats') ? paletteChats(terms, query ? 20 : scope === 'All' ? 5 : 30) : [];
  const acts = !includes('Actions') ? [] : !query && scope === 'All' ? actions().slice(0, 4) : actions().filter((a) => matches(a.label));
  const groups = [
    [query ? 'Chats' : 'Recent chats', chats.map(({ project, conv: c, at }) => ({ key: `c${c.id}`, project, at, title: c.title || 'New chat', dot: c.status,
      icon: c.worktree ? 'git-branch' : c.parent ? 'bot' : null, run: () => openChat(c.id) }))],
    ['Messages', (result?.hits || []).map((x) => ({ key: `h${x.conversation_id}-${x.event_id}`, icon: x.kind === 'prompt' ? 'user' : 'bot',
      title: x.title || 'New chat', project: projects.value.find(p => p.id === x.project_id) || { id: x.project_id, name: x.project }, at: x.created_at, snippet: x.text, run: () => openChat(x.conversation_id, x.event_id) }))],
    ['Actions', acts.map((a) => ({ key: a.id, icon: a.icon, title: a.label, run: a.run }))],
  ].filter(([, items]) => items.length);
  const flat = groups.flatMap(([, items]) => items);
  const active = Math.max(0, flat.findIndex((item) => item.key === selected));
  const pick = (it) => { ui.palette.value = false; it.run(); };

  useEffect(() => {
    listRef.current?.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKey = (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length) setSelected(flat[(active + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length].key);
    } else if (e.key === 'Enter' && flat[active]) {
      e.preventDefault();
      pick(flat[active]);
    }
  };

  let n = -1;
  return html`<div class="palette-body">
    <div class="palette-input">
      <${Icon} name="search" />
      <input ref=${input} autofocus value=${q} maxlength="200" placeholder=${scope === 'All' ? 'Search across projects…' : `Search ${scope.toLowerCase()}…`} aria-label="Search" role="combobox" aria-expanded="true"
        aria-controls="search-options" aria-activedescendant=${flat[active] && `search-item-${active}`}
        onInput=${(e) => { setQ(e.currentTarget.value); reset(); }} onKeyDown=${onKey} />
      ${q && html`<button class="icon-btn" aria-label="Clear search" title="Clear search" onClick=${() => { setQ(''); reset(); }}><${Icon} name="circle-x" /></button>`}
      <button class="icon-btn" aria-label="Close" onClick=${() => { ui.palette.value = false; }}><${Icon} name="x" /></button>
    </div>
    <div class="search-filters" role="group" aria-label="Search in">
      ${['All', 'Chats', 'Messages', 'Actions'].map((name) => html`<button aria-pressed=${scope === name}
        onClick=${() => { setScope(name); reset(); }}>${name}</button>`)}
    </div>
    <div class="palette-list" ref=${listRef} role="listbox" id="search-options" aria-label="Search results">
      ${groups.map(([label, items]) => html`${scope === 'All' && html`<div class="group-label">${label}</div>`}
        ${items.map((it) => {
          n++;
          const i = n;
          return html`<button key=${it.key} role="option" id=${`search-item-${i}`} tabIndex="-1" aria-selected=${i === active} class=${cx('palette-item', i === active && 'active')}
            onMouseMove=${() => { if (i !== active) setSelected(it.key); }} onClick=${() => pick(it)}>
            ${it.project ? html`<span class=${projectMark(it.project.id)} aria-hidden="true">${projectGlyph(it.project)}</span>` : html`<${Icon} name=${it.icon} />`}
            <div class="palette-text"><strong>${marked(it.title, terms)}</strong>
              ${it.project && html`<span class="search-context">
                ${it.icon && html`<${Icon} name=${it.icon} class="tiny" />`}
                <span>${marked(it.project.name, terms)}</span>
                ${(it.dot === 'running' || it.dot === 'failed') && html`<span class=${cx('dot', it.dot)} title=${it.dot}></span>`}
              </span>`}
              ${it.snippet && html`<span class="search-snippet">${marked(it.snippet, terms)}</span>`}</div>
            ${it.at && html`<span class="search-time">${ago(it.at)}</span>`}
          </button>`;
        })}`)}
    </div>
    ${searching && html`<${Skeleton} kind="compact" rows=${2} label="Searching messages" />`}
    ${!searching && (!flat.length || result?.error) && html`<div class="palette-empty" role="status">${result?.error ? 'Message search failed. Try again.'
      : scope === 'Messages' && !lookup ? 'Type at least two characters to search messages.' : 'No results. Try a different search.'}</div>`}
    <${PaletteHelp} />
  </div>`;
}

export function CommandPalette() {
  useEffect(() => {
    const key = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); ui.palette.value = !ui.palette.value; }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return html`<${Modal} open=${ui.palette.value} label="Command palette" class="palette search-dialog" onClose=${() => { ui.palette.value = false; }}><${Palette} /><//>`;
}
