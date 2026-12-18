// The sidebar: new chat and search, Approvals / Scheduled, the chats by project, by status or archived, the tools,
// account usage and settings.
// Also the Add project and project access dialogs.
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { signal } from '../vendor/signals.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { plural, projectInitials } from './format.js';
import { ProjectButtons, projectMark } from './project-rail.js';
import { AsyncButton, confirmDialog, Field, Icon, Logo, Menu, MenuItem, Modal, Seg } from './ui.js';
import {
  approvals, personalApprovals, dbApprovals, sshApprovals, goHome, guarded, isOwner, loadProjects, me, newChat, openChat, openSettings, openSqlEditor, openView, railProjects, route,
  pins, selectProject, setGroupBy, togglePin, toggleCollapsed, toggleInspector, toggleSidebar, ui,
} from './store.js';
import { scheduleCount } from './schedules.js';
import { ago, archiveGroups, byStatus, canArchive, chatLists, isUnread, needs, projectGroups, railProject, WHY } from './inbox.js';
import { removeChat, rootOf } from './agent-tree.js';

/** Per backend, the first account that is ready and how much of its tightest usage window is left. */
export const usage = signal([]);
export async function refreshUsage() {
  try {
    const [codex, claude] = await Promise.all([api('/api/accounts'), api('/api/accounts?backend=claude')]);
    const pick = (label, list) => {
      const a = list.find((x) => x.enabled && x.loggedIn !== false && !x.blockedUntil) || list.find((x) => x.enabled);
      if (!a) return null;
      const left = a.limits?.windows?.length
        ? Math.min(...a.limits.windows.map((w) => (w.resetsAt * 1000 < Date.now() ? 100 : Math.max(0, 100 - Math.round(w.usedPercent)))))
        : null;
      return { label, name: a.name, left, blocked: !!a.blockedUntil };
    };
    usage.value = [pick('Codex', codex), pick('Claude Code', claude)].filter(Boolean);
  } catch { /* shown on the next refresh */ }
}

/** Who may open a project (the server enforces it). The owner always may; anyone else may only pick what keeps them in. */
const ACCESS = { all: 'Everyone', owner: 'Owner only' };
const grantable = () => Object.keys(ACCESS).filter((k) => isOwner.value || k !== 'owner');
/** The same in words: below "Everyone" a project is the owner's and that of the users it is shared with. */
const accessLabel = (p) => (p.access === 'all' ? ACCESS.all : p.members?.length ? 'Owner and selected users' : ACCESS.owner);

/** The project whose access dialog is open. */
const sharing = signal(null);

/** Who may open a project: everyone, or the owner and the users ticked here. */
function ProjectAccess({ p }) {
  const [access, setAccess] = useState(p.access);
  const [members, setMembers] = useState(new Set(p.members || []));
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api('/api/users').then(setUsers, (e) => setError(e.message)); }, []);
  const close = () => { sharing.value = null; };
  const toggle = (id) => () => { const next = new Set(members); if (!next.delete(id)) next.add(id); setMembers(next); };
  const save = async () => {
    setError('');
    try {
      await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { access, members: [...members] } });
      close();
      await loadProjects();
    } catch (e) { setError(e.message); }
  };
  // The owner always may; anyone else may pick "selected users" only while they are one of them (the server checks).
  const levels = [['all', 'Everyone'], ['owner', 'Selected users']];
  const hint = { all: 'Every user of this panel may open it.', owner: 'The owner always has access. Select anyone else who can open this project.' }[access];
  return html`<div class="dialog-body">
    <div class="dialog-head"><h2><${Icon} name="users" /><span>Access to ${p.name}</span></h2><button class="icon-btn" aria-label="Close" onClick=${close}><${Icon} name="x" /></button></div>
    <${Seg} label="Who may open it" value=${access} onChange=${setAccess} options=${levels} />
    <div class="dim small">${hint}</div>
    ${access !== 'all' && html`<div class="member-list" role="group" aria-label="Users">
      ${!users ? html`<div class="dim small">Loading users…</div>`
        : !users.length ? html`<div class="dim small">No users yet. Add them in Settings → Users.</div>`
        : users.map((u) => html`<label key=${u.id} class="row member">
          <input type="checkbox" checked=${members.has(u.id)} onChange=${toggle(u.id)} />
          <span class="member-info"><span class="member-name">${u.name}${u.name === me.value?.name ? ' (you)' : ''}</span>
            ${u.email && html`<span class="dim small">${u.email}</span>`}</span></label>`)}
    </div>`}
    ${error && html`<div class="form-error">${error}</div>`}
    <div class="row end"><button class="btn" onClick=${close}>Cancel</button>
      <${AsyncButton} class="btn primary" icon="check" onClick=${save}>Save<//></div>
  </div>`;
}
export const ProjectAccessModal = () => html`<${Modal} open=${!!sharing.value} label="Project access" class="dialog" onClose=${() => { sharing.value = null; }}>
  ${sharing.value && html`<${ProjectAccess} key=${sharing.value.id} p=${sharing.value} />`}<//>`;

/** `my-app` from `git@github.com:acme/my-app.git` or `https://host/acme/my-app`. */
const repoName = (url) => url.trim().replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop() || '';

function AddProject() {
  const [form, setForm] = useState({ name: '', path: '', sandbox: 'workspace-write', access: 'all', clone: '' });
  const [source, setSource] = useState('folder'); // or 'clone': the folder is made by cloning a repository
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm({ ...form, [k]: e.currentTarget.value });
  // A repository address fills in the name and folder while they are still untouched (or were filled in by it).
  const setClone = (e) => {
    const url = e.currentTarget.value;
    const before = repoName(form.clone);
    setForm({ ...form, clone: url, ...(form.name === before && { name: repoName(url) }), ...(form.path === before && { path: repoName(url) }) });
  };
  const close = () => { ui.addProject.value = false; };
  const create = async () => {
    setError('');
    const { clone, ...rest } = form;
    try {
      const created = await api('/api/projects', { method: 'POST', body: { ...rest, name: form.name.trim(), path: form.path.trim(), ...(source === 'clone' && { clone: clone.trim() }) } });
      close();
      await loadProjects();
      selectProject(created.id);
    } catch (e) { setError(e.message); }
  };
  return html`<div class="dialog-body">
    <div class="dialog-head"><h2><${Icon} name="folder-plus" /><span>Add project</span></h2><button class="icon-btn" aria-label="Close" onClick=${close}><${Icon} name="x" /></button></div>
    <${Seg} label="Source" value=${source} onChange=${setSource} options=${[['folder', 'Existing folder', 'folder'], ['clone', 'Clone a repository', 'git-branch']]} />
    ${source === 'clone' && html`<${Field} label="Repository" hint="SSH or HTTPS address. It is cloned with your git login (Settings → Git & forges).">
      <input class="mono" value=${form.clone} onInput=${setClone} autofocus placeholder="git@github.com:acme/my-app.git" /><//>`}
    <${Field} label="Name"><input value=${form.name} onInput=${set('name')} autofocus=${source === 'folder'} placeholder="my-app" /><//>
    <${Field} label="Folder" hint=${source === 'clone' ? 'A new folder, relative to the projects root on the server.' : 'Absolute, or relative to the projects root on the server.'}>
      <input class="mono" value=${form.path} onInput=${set('path')} placeholder=${source === 'clone' ? 'my-app' : '/srv/code/my-app'} /><//>
    <div class="row wrap">
      <${Field} label="Sandbox"><select value=${form.sandbox} onChange=${set('sandbox')}>
        ${['workspace-write', 'read-only', 'danger-full-access'].map((v) => html`<option value=${v}>${v}</option>`)}</select><//>
      <${Field} label="Access"><select value=${form.access} onChange=${set('access')}>
        ${grantable().map((k) => html`<option value=${k}>${ACCESS[k]}</option>`)}</select><//>
    </div>
    ${form.sandbox === 'danger-full-access' && html`<div class="dialog-warning"><${Icon} name="shield-alert" />Full access lets the agent change files outside the project folder.</div>`}
    ${error && html`<div class="form-error">${error}</div>`}
    <div class="row end"><button class="btn" onClick=${close}>Cancel</button>
      <${AsyncButton} class="btn primary" icon="folder-plus" busyText=${source === 'clone' ? 'Cloning…' : undefined} onClick=${create}>${source === 'clone' ? 'Clone and create' : 'Create'}<//></div>
  </div>`;
}

export const AddProjectModal = () => html`<${Modal} open=${ui.addProject.value} label="Add project" class="dialog" onClose=${() => { ui.addProject.value = false; }}><${AddProject} /><//>`;

/**
 * One chat in the sidebar: a chat a person started. Its sub-agents and reviewers (`agents`) are not listed; a badge
 * says how many there are and whether one is running, and opens the Agents tab. The row is marked while one of them
 * is open.
 */
function ChatRow({ c, active, agents = [], project, why, archived = false }) {
  const title = c.title || 'New chat';
  const remove = removeChat(c, active);
  const archiveBlocked = !archived && !canArchive(c, agents);
  const move = guarded(async () => {
    await api(`/api/conversations/${c.id}/archive`, { method: 'PUT', body: { archived: !archived } });
    if (!archived && pins.peek().has(c.id)) togglePin(c.id);
    await loadProjects();
  });
  const pinned = pins.value.has(c.id);
  const unread = isUnread(c);
  const status = why ? WHY[why].label : unread ? 'New answer' : c.status;
  const n = agents.length;
  const busy = agents.filter((a) => a.status === 'running').length;
  const showAgents = (e) => { e.preventDefault(); e.stopPropagation(); openChat(c.id); toggleInspector(true, 'agents'); };
  return html`<div class=${cx('chat-row', active && 'active', unread && 'unread')}>
    <a class="chat" href=${`#c=${c.id}`} aria-current=${active ? 'page' : undefined} onClick=${(e) => { e.preventDefault(); openChat(c.id); }}>
      ${why || unread || c.status === 'running' || c.status === 'failed'
        ? html`<span class=${cx('dot', c.status, why === 'approval' && 'waiting')} title=${status} role="img" aria-label=${status}></span>`
        : html`<${Icon} name=${archived ? 'archive' : 'message-square'} class="row-chat-icon" />`}
      <span class="chat-title" title=${project ? `${title} · ${project.name}` : title}>${title}${project && html`<small class="chat-project">${project.name}</small>`}</span>

      ${c.worktree && html`<span class="chat-branch" title=${`Own worktree on ${c.branch}`}><${Icon} name="git-branch" class="tiny" /></span>`}
      ${!n && c.last_at && html`<span class="chat-time">${ago(c.last_at)}</span>`}
    </a>
    ${n > 0 && html`<button class=${cx('chat-kids', busy > 0 && 'busy')} onClick=${showAgents}
      title=${`${n} agent${n > 1 ? 's' : ''}${busy ? `, ${busy} running` : ''}: click to show them`}
      aria-label=${`Show ${n} agents for ${title}`}><${Icon} name="bot" class="tiny" />${n}</button>`}
    <${Menu} label=${`Chat options for ${title}`} buttonClass="sm row-action">
      <${MenuItem} icon=${pinned ? 'x' : 'pin'} onClick=${() => togglePin(c.id)}
        title="A shortcut on this device. Archived chats still expire.">${pinned ? 'Unpin chat' : 'Pin chat'}<//>
      <${MenuItem} icon=${archived ? 'undo-2' : 'archive'} disabled=${archiveBlocked}
        title=${archiveBlocked ? 'Available when the chat and its agents finish running and approvals are resolved' : undefined}
        onClick=${move}>${archived ? 'Restore chat' : 'Move to archive'}<//>
      <${MenuItem} icon="trash-2" danger onClick=${remove}>Delete chat<//>
    <//>
  </div>`;
}

const SANDBOX_TAGS = {
  'read-only': { name: 'eye', label: 'read-only' },
  'workspace-write': { name: 'pencil', label: 'workspace-write' },
  'danger-full-access': { name: 'shield-alert', label: 'danger-full-access', danger: true },
};

const Tag = ({ name, label, danger }) => name
  && html`<span class=${cx('project-tag', danger && 'danger')} title=${label} aria-label=${label} role="img"><${Icon} name=${name} /></span>`;

function ProjectMenu({ p, archive = false }) {
  const remove = guarded(async () => {
    if (!await confirmDialog({ title: `Remove project "${p.name}"?`, message: 'It and its chats leave the panel. Files stay untouched.', confirmText: 'Remove', danger: true })) return;
    await api(`/api/projects/${p.id}`, { method: 'DELETE' });
    await loadProjects();
  });
  return html`<${Menu} label=${archive ? `Project options for ${p.name}` : 'Project options'} buttonClass="sm">
    ${archive && html`<div class="menu-label">${p.name} · ${p.sandbox}</div>
      <${MenuItem} icon="square-pen" onClick=${newChat(p)}>New chat<//>`}
    <${MenuItem} icon="git-branch" onClick=${newChat(p, true)}>New chat in own worktree<//>
    <${MenuItem} icon="users" title=${`Now: ${accessLabel(p)}`} onClick=${() => { sharing.value = p; }}>Access…<//>
    <div class="menu-sep"></div>
    <${MenuItem} icon="trash-2" danger onClick=${remove}>Remove project<//>
  <//>`;
}

/** The sidebar row to mark: the open chat, or the chat a person started that it runs under. */
const openTop = () => (route.value.view === 'chat' ? rootOf(route.value.id)?.conv.id ?? route.value.id : null);

/** The chats across projects: what needs a person first, then what runs, then the rest by recent activity. */
function StatusList() {
  const { attention, running, rest } = byStatus.value;
  const current = openTop();
  const rows = (list) => list.map((x) => html`<${ChatRow} key=${x.conv.id} c=${x.conv} agents=${x.agents} project=${x.project} why=${x.why} active=${x.conv.id === current} />`);
  const group = (label, list, cls) => list.length > 0 && html`<div class=${cx('status-group', cls)}>
    <div class="group-head"><span>${label}</span><span class="count">${list.length}</span></div>
    <div class="chats flat">${rows(list)}</div></div>`;
  return html`${group('Needs you', attention, 'attention')}${group('Running', running)}${group('Recent', rest.slice(0, 40))}
    ${!attention.length && !running.length && !rest.length && html`<div class="side-empty">No chats yet.</div>`}`;
}

function ProjectOption({ project, current, onClick }) {
  return html`<button type="button" role="menuitem" class="menu-item" title=${project.path}
    aria-current=${current || undefined} onClick=${onClick}>
    <span class=${projectMark(project.id)} aria-hidden="true">${projectInitials(project.name)}</span>
    <span>${project.name}</span>${current && html`<${Icon} name="check" />`}
  </button>`;
}

/** Start a chat: straight away with one project, otherwise pick the project from a menu. */
function NewChat({ project }) {
  const list = project ? [project] : railProjects.value;
  if (list.length <= 1) {
    return html`<button class="new-chat" disabled=${!list.length} onClick=${list[0] && newChat(list[0])}><${Icon} name="square-pen" /><span>New chat</span></button>`;
  }
  return html`<${Menu} icon="square-pen" text="New chat" label="New chat in a project" align="start" class="new-chat-menu" buttonClass="new-chat">
    ${list.map((p) => html`<${ProjectOption} key=${p.id} project=${p} onClick=${newChat(p)} />`)}
  <//>`;
}

function Rail({ selected, browse }) {
  const view = route.value.view;
  const waiting = approvals.value.length + dbApprovals.value.length + sshApprovals.value.length + personalApprovals.value.length;
  const nav = (icon, label, action, active, count) => html`<button class="rail-btn" title=${label}
    aria-label=${count ? `${label} (${count})` : label} aria-current=${active ? 'page' : undefined} onClick=${action}>
    <${Icon} name=${icon} />${count > 0 && html`<span class=${cx('count', icon === 'shield-check' && 'attention')}>${count}</span>`}
  </button>`;
  return html`<nav class="project-rail" aria-label="Workspace navigation">
    <button class="rail-btn" title="Dalang home" aria-label="Dalang home" onClick=${() => { ui.sidebarOpen.value = false; goHome(); }}><${Logo} size=${31} /></button>
    ${nav('search', 'Search or run a command', () => { ui.palette.value = true; })}
    ${nav('shield-check', 'Approvals', () => openView('approvals'), view === 'approvals', waiting)}
    ${nav('clock', 'Scheduled', () => openView('schedules'), view === 'schedules', scheduleCount.value)}
    ${nav('inbox', 'Chats by status', () => browse('status'), ui.groupBy.value === 'status')}
    <${ProjectButtons} selected=${selected} browse=${browse} />
    ${nav('plus', 'Add project', () => { ui.addProject.value = true; })}
    <div class="spacer"></div>
    ${nav('database', 'SQL Editor', openSqlEditor)}
    ${nav('terminal', 'SSH Hosts', () => openView('ssh'), view === 'ssh')}
    ${nav('settings', 'Settings', () => openSettings(), view === 'settings')}
  </nav>`;
}

/** Project and archive lists share the same rows. Search temporarily opens matching archive groups. */
function ChatGroup({ label, rows, project, searching }) {
  const [expanded, setExpanded] = useState(true);
  const saved = project && !searching;
  const open = saved ? !ui.collapsed.value.has(project.id) : expanded;
  const current = openTop();
  return html`<div class=${cx('project-group', project && 'archive-group')}>
    <div class="group-bar">
      <button class="group-head" aria-expanded=${open} onClick=${() => saved ? toggleCollapsed(project.id) : setExpanded(!open)}>
        ${project ? html`
          <span class=${projectMark(project.id)} aria-hidden="true">${projectInitials(project.name)}</span>
          <span class="project-name" title=${project.path}>${project.name}</span>
          <span class="count">${rows.length}</span>`
          : html`${label === 'Pinned' && html`<${Icon} name="pin" class="tiny" />`}${label}`}
        <span class="spacer"></span><${Icon} name=${open ? 'chevron-down' : 'chevron-right'} class="tiny" />
      </button>
      ${project && html`<${ProjectMenu} p=${project} archive />`}
    </div>
    ${open && html`<div class="chats flat">${rows.map(x => html`<${ChatRow} key=${x.conv.id} c=${x.conv}
      agents=${x.agents} why=${needs(x.conv, x.agents)} archived=${!!project || x.archived} active=${x.conv.id === current} />`)}</div>`}
  </div>`;
}

function ArchiveList({ query }) {
  const groups = archiveGroups(query);
  const searching = !!query.trim();
  return html`
    ${groups.map(({ project, rows }) => html`<${ChatGroup} key=${`${project.id}-${searching}`}
      project=${project} rows=${rows} searching=${searching} />`)}
    ${!groups.length && html`<p class="side-empty">${searching ? 'No matching chats or projects.' : 'No archived chats yet.'}</p>`}
    ${!searching && html`<details class="archive-policy">
      <summary><${Icon} name="info" />Auto-delete rules<${Icon} name="chevron-down" class="tiny" /></summary>
      <p>Chats move here after 3 idle hours. Daily cleanup can permanently delete completed chats and chats idle for more than 10 days.</p>
    </details>`}
  `;
}

function ProjectList({ project, query }) {
  const groups = projectGroups(project.id, query);
  return html`${groups.map(([label, rows]) => html`<${ChatGroup} key=${label} label=${label} rows=${rows} />`)}
    ${!groups.length && html`<p class="side-empty">${query ? 'No matching chats.' : 'No active chats. Start a new chat or check the archive.'}</p>`}`;
}

function ChatList({ project }) {
  const [query, setQuery] = useState(null);
  const search = useRef(null);
  const input = useRef(null);
  const scope = project ? 'project chats' : 'archived chats';
  const action = query === null ? `Search ${scope}` : 'Close search';
  const closeSearch = () => { setQuery(null); search.current?.focus(); };
  useEffect(() => { if (query === '') input.current?.focus(); }, [query]);
  return html`<div class="project-chats">
    <div class="side-actions">
      ${query === null ? html`<${NewChat} project=${project} />`
        : html`<input ref=${input} type="search" aria-label=${`Filter ${scope}`} placeholder=${project ? 'Find a chat' : 'Find a chat or project'} value=${query}
          onInput=${e => setQuery(e.currentTarget.value)} onKeyDown=${e => { if (e.key === 'Escape') { e.preventDefault(); closeSearch(); } }} />`}
      <button class="search-trigger" ref=${search} aria-label=${action} title=${action}
        onClick=${() => query === null ? setQuery('') : closeSearch()}>
        <${Icon} name=${query === null ? 'search' : 'x'} />
      </button>
    </div>
    <div class="side-section">
      ${project ? html`<${ProjectList} project=${project} query=${query || ''} />` : html`<${ArchiveList} query=${query || ''} />`}
    </div>
  </div>`;
}

export function Sidebar({ settingsNav }) {
  const by = ui.groupBy.value;
  const project = railProject.value;
  const selected = by === 'project' && project;
  const browse = (mode, id) => {
    if (mode === 'project') selectProject(id);
    else {
      setGroupBy(mode);
      if (innerWidth > 900 && ui.sidebarHidden.value) toggleSidebar();
    }
  };
  useEffect(() => {
    refreshUsage();
    const t = setInterval(refreshUsage, 60000);
    return () => clearInterval(t);
  }, []);
  const hide = html`<button class="icon-btn" aria-label="Hide sidebar" title="Hide sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>`;
  if (settingsNav) return html`<aside class="sidebar" aria-label="Settings">
    <div class="side-top"><a class="brand" href="#" onClick=${(e) => { e.preventDefault(); goHome(); }}><${Logo} /><span class="brand-name">Dalang</span></a>${hide}</div>
    ${settingsNav}
  </aside>`;
  const title = by === 'status' ? 'Status' : by === 'archive' ? 'Archive' : project?.name || 'Projects';
  return html`<aside class="sidebar rail-layout" aria-label="Projects and chats">
    <${Rail} selected=${selected?.id} browse=${browse} />
    <div class="chat-index">
      <div class="index-head">
        <${Menu} class="project-picker" icon="chevron-down" text=${title} label="Switch project" align="start" buttonClass="project-title">
          ${railProjects.value.map(p => html`<${ProjectOption} key=${p.id} project=${p} current=${selected?.id === p.id}
            onClick=${() => browse('project', p.id)} />`)}
          <div class="menu-sep"></div>
          <${MenuItem} icon="folder-plus" onClick=${() => { ui.addProject.value = true; }}>Add project<//>
          <${MenuItem} icon="inbox" onClick=${() => browse('status')}>Chats by status<//>
          <${MenuItem} icon="archive" onClick=${() => browse('archive')}>Archived chats<//>
        <//>
        ${by === 'archive' && html`<span class="archive-count">${plural(chatLists.value.archived.length, 'chat')}</span>`}
        ${selected && html`<span class="project-meta">
          <${Tag} ...${SANDBOX_TAGS[project.sandbox]} />
          ${project.access && project.access !== 'all' && html`<${Tag} name="users" label=${`Access: ${accessLabel(project)}`} />`}
        </span><${ProjectMenu} p=${project} />`}
        ${hide}
      </div>
      ${selected || by === 'archive' ? html`<${ChatList} key=${selected ? `project-${project.id}` : 'archive'} project=${selected} />` : html`
        <div class="side-actions"><${NewChat} /></div>
        <div class="side-section" key=${by}>
          ${by === 'status' ? html`<${StatusList} />` : html`
            <button class="btn" onClick=${() => { ui.addProject.value = true; }}><${Icon} name="folder-plus" />Add project</button>`}
        </div>`}
      <button class="nav-item archive-link" onClick=${() => browse(by === 'archive' ? 'project' : 'archive', project?.id)}>
        <${Icon} name=${by === 'archive' ? 'chevron-left' : 'archive'} />${by === 'archive' ? 'Back to chats' : 'Archived chats'}
        ${by !== 'archive' && html`<span class="count">${chatLists.value.archived.length || ''}</span>`}
      </button>
      ${usage.value.length > 0 && html`<div class="side-bottom">
      ${usage.value.map((u) => html`<button class="usage" key=${u.label} title=${`${u.label} · ${u.name}`} onClick=${() => openSettings(u.label === 'Codex' ? 'codex' : 'claude')}>
        <div class="usage-row"><span>${u.label === 'Claude Code' ? 'Claude' : u.label}</span><span class=${cx(u.blocked ? 'warn' : 'dim')}>${u.blocked ? 'at limit' : u.left == null ? '' : `${u.left}% left`}</span></div>
        ${u.left != null && html`<div class="meter"><span class=${cx(u.left <= 10 ? 'hot' : u.left <= 30 && 'warm')} style=${{ width: `${u.left}%` }}></span></div>`}
      </button>`)}
      </div>`}
    </div>
  </aside>`;
}
