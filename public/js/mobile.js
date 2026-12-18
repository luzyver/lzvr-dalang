// The mobile inbox and conversation share the same live data and actions as the rail.
import { useLayoutEffect, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { Icon, Logo, Modal, sheetDrag } from './ui.js';
import { More, Skeleton } from './loading.js';
import { ago, mobileInbox, railProject, WHY } from './inbox.js';
import { Accounts, Projects } from './home.js';
import { ChatList } from './sidebar.js';
import { ApprovalsView } from './approvals.js';
import { ProjectButtons, projectGlyph, projectMark } from './project-rail.js';
import {
  approvals, dbApprovals, goHome, guarded, loadProjects, openChat, openCodeEditor, openSettings,
  openSqlEditor, openView, personalApprovals, projectPhase, railProjects, refreshWorkspaceApprovals,
  sshApprovals, toggleInspector, ui,
} from './store.js';

const search = () => { ui.palette.value = true; };
const addProject = () => { ui.addProject.value = true; };
const pageSize = 20;

function InboxRow({ item }) {
  const { conv, project, why, running, archived, at } = item;
  const reason = WHY[why];
  const subtitle = archived ? 'Archived' : reason?.label || (running ? 'Running' : conv.model);
  return html`<li><button class="ov-row mobile-row" onClick=${() => openChat(conv.id)}>
    <span class=${projectMark(project.id)} aria-hidden="true">${projectGlyph(project)}</span>
    <span class="mobile-copy"><strong>${conv.title || 'New chat'}</strong>
      <span class=${cx('mobile-status', reason?.tone, running && 'ok')}>
        ${reason && html`<${Icon} name=${reason.icon} class="tiny" />`}
        <span>${subtitle ? `${subtitle} · ${project.name}` : project.name}</span>
      </span>
    </span>
    <span class="mobile-time">${ago(at)}</span>
  </button></li>`;
}

function Feed({ rows, filter }) {
  const [limit, setLimit] = useState(pageSize);
  if (projectPhase.value === 'error') return html`<div class="ov-empty" role="alert">Couldn’t load chats.
    <button class="btn" onClick=${guarded(loadProjects)}>Try again</button></div>`;
  if (projectPhase.value !== 'ready') return html`<${Skeleton} kind="activity" rows=${10} label="Loading chats" />`;
  if (!railProjects.value.length) return html`<div class="ov-empty"><strong>Start with a project</strong>
    <button class="btn primary" onClick=${addProject}><${Icon} name="folder-plus" />Add your first project</button></div>`;
  const count = rows.pinned.length + rows.recent.length;
  if (!count) return html`<p class="ov-empty" role="status">${filter === 'attention' ? 'No chats need your attention.'
    : filter === 'running' ? 'No agents are running.' : 'No active chats. Tap + to start a chat.'}</p>`;
  const group = (label, items) => items.length > 0 && html`<section>
    <h2>${label === 'Pinned' && html`<${Icon} name="pin" class="tiny" />`}${label}</h2>
    <ul class="ov-list">${items.map(item => html`<${InboxRow} key=${item.conv.id} item=${item} />`)}</ul>
  </section>`;
  return html`${group('Pinned', rows.pinned.slice(0, limit))}
    ${group('Recent', rows.recent.slice(0, Math.max(0, limit - rows.pinned.length)))}
    ${count > limit && html`<${More} key=${limit} onMore=${() => setLimit(limit + pageSize)}>Show more chats<//>`}`;
}

export function MobileInbox({ loading = false }) {
  const [projectId, setProject] = useState('');
  const [filter, setFilter] = useState('all');
  const projects = railProjects.value;
  const project = projects.find(p => p.id === projectId);
  const rows = loading ? {} : mobileInbox(project?.id, filter);
  const tabs = [['all', 'All chats'], ['attention', 'Needs you'], ['running', 'Running']];
  return html`<main class="main mobile-inbox">
    <header class="mobile-brand"><${Logo} size=${30} /><strong>Dalang</strong><div class="spacer"></div>
      <button class="icon-btn" aria-label="Search chats and actions" onClick=${search}><${Icon} name="search" /></button>
      <button class="icon-btn" aria-label="Settings" onClick=${() => openSettings()}><${Icon} name="settings" /></button>
    </header>
    <div class="mobile-title"><h1>Chats</h1>
      <label><span>${project?.name || 'All projects'}</span><${Icon} name="chevron-down" class="tiny" />
        <select aria-label="Filter by project" value=${project?.id || ''} onChange=${e => setProject(e.currentTarget.value)}>
          <option value="">All projects</option>
          ${projects.map(p => html`<option key=${p.id} value=${p.id}>${p.name}</option>`)}
        </select>
      </label>
    </div>
    <div class="mobile-filters" role="group" aria-label="Filter chats">
      ${tabs.map(([key, label]) => html`<button key=${key} aria-pressed=${filter === key} onClick=${() => setFilter(key)}>
        ${label}${rows[key] > 0 && html`<span>${rows[key]}</span>`}</button>`)}
    </div>
    <div class="mobile-feed" key=${filter + ':' + (project?.id || '')}>
      ${loading ? html`<${Skeleton} kind="activity" rows=${10} label="Loading chats" />` : html`<${Feed} rows=${rows} filter=${filter} />`}
    </div>
  </main>`;
}

const titles = { chats: 'Chats', new: 'New chat', archive: 'Archived chats', more: 'More', approvals: 'Approvals' };

function Action({ icon, label, action, onClick }) {
  return html`<button class="mobile-action" data-action=${action} onClick=${onClick}>
    <${Icon} name=${icon} />${label}<span class="spacer"></span><${Icon} name="chevron-right" class="tiny" />
  </button>`;
}

function ChatPicker({ show, close, archive }) {
  const [id, setId] = useState(null);
  const project = !archive && (railProjects.value.find(p => p.id === id) || railProject.value);
  return html`<div class="mobile-picker">
    ${project && html`<${ProjectButtons} horizontal selected=${project.id} browse=${(_, next) => setId(next)} />`}
    ${projectPhase.value === 'error' ? html`<button class="btn" onClick=${guarded(loadProjects)}>Retry loading chats</button>`
      : projectPhase.value !== 'ready' ? html`<${Skeleton} kind="index" rows=${5} label="Loading chats" />`
      : project || archive ? html`<${ChatList} mobile key=${project?.id || 'archive'} project=${project} />`
      : html`<button class="btn" onClick=${addProject}>Add project</button>`}
    <${Action} icon="inbox" label="All projects" action="home" onClick=${() => { close(); goHome(); }} />
    <${Action} icon="ellipsis" label="More tools" onClick=${() => show('more')} />
  </div>`;
}

function Tools({ route, show, close }) {
  const action = (icon, label, run) => html`<${Action} icon=${icon} label=${label} onClick=${() => { close(); run(); }} />`;
  return html`<div class="mobile-tools">
    <${Action} icon="folder" label="Projects and chats" onClick=${() => show('chats')} />
    <${Action} icon="archive" label="Archived chats" onClick=${() => show('archive')} />
    ${action('folder-plus', 'Add project', addProject)}
    ${action('search', 'Search or run a command', search)}
    ${route.view === 'chat' && action('square-code', 'Code editor', () => openCodeEditor(route.id))}
    ${action('database', 'SQL editor', openSqlEditor)}
    ${action('terminal', 'SSH hosts', () => openView('ssh'))}
    ${action('clock', 'Scheduled prompts', () => openView('schedules'))}
    ${action('settings', 'Settings', () => openSettings())}
    <${Accounts} />
  </div>`;
}

export function MobileNavigation({ route }) {
  const [panel, setPanel] = useState(null);
  const chat = route.view === 'chat';
  const screen = panel || (ui.sidebarOpen.value ? 'chats' : null);
  const close = () => { ui.sidebarOpen.value = false; setPanel(null); };
  // A palette result, notification or new conversation can also change the route.
  useLayoutEffect(() => { setPanel(null); }, [route]);
  const count = approvals.value.length + dbApprovals.value.length + sshApprovals.value.length + personalApprovals.value.length;
  const review = () => {
    if (!chat) return openView('approvals');
    void refreshWorkspaceApprovals();
    setPanel('approvals');
  };
  const tab = (name, icon, click, current, badge) => html`<button aria-label=${badge ? `${name} (${badge})` : name}
    aria-current=${current ? 'page' : undefined} onClick=${click}>
    <span class="mobile-icon"><${Icon} name=${icon} />${badge > 0 && html`<span class="mobile-badge">${badge > 99 ? '99+' : badge}</span>`}</span>
    ${name}
  </button>`;
  return html`
    ${route.view !== 'settings' && html`<nav class=${cx('mobile-nav', chat && 'conversation-nav')} inert=${chat && ui.inspectorOpen.value} aria-label=${chat ? 'Conversation' : 'Main navigation'}>
      ${tab('Chats', 'message-square', () => chat ? setPanel('chats') : goHome(), route.view === 'home')}
      ${tab('Approvals', 'shield-check', review, route.view === 'approvals', count)}
      ${chat ? tab('Workspace', 'panel-right', () => toggleInspector(true)) : html`
        <button class="mobile-create" aria-label="New chat" onClick=${() => setPanel('new')}><span><${Icon} name="plus" /></span></button>
        ${tab('Scheduled', 'clock', () => openView('schedules'), route.view === 'schedules')}
        ${tab('More', 'ellipsis', () => setPanel('more'), route.view === 'ssh')}`}
    </nav>`}
    <${Modal} class="mobile-sheet" open=${!!screen} label=${titles[screen]} onClose=${close}>
      <div class="sheet-content" key=${screen} data-panel=${screen}>
        <div class="sheet-head" onPointerDown=${e => sheetDrag(e, close)}>
          <h2>${titles[screen]}</h2>
          <button class="icon-btn sheet-close" aria-label="Close panel" onClick=${close}><${Icon} name="x" /></button>
        </div>
        ${screen === 'approvals' ? html`<${ApprovalsView} />`
          : screen === 'new' ? html`<${Projects} title="Choose a project" list=${railProjects.value} />`
          : screen === 'more' ? html`<${Tools} route=${route} show=${setPanel} close=${close} />`
          : html`<${ChatPicker} show=${setPanel} close=${close} archive=${screen === 'archive'} />`}
      </div>
    <//>`;
}
