// Home combines the active inbox across projects with shortcuts to start a chat.
import { useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { More, Skeleton } from './loading.js';
import { Icon, Logo } from './ui.js';
import {
  approvals, personalApprovals, convs, dbApprovals, me, newChat, openChat, openSettings, openView,
  guarded, loadProjects, projectPhase, railProjects, sshApprovals, toggleSidebar, ui,
} from './store.js';
import { ago, byStatus, WHY } from './inbox.js';
import { usage, usagePending } from './sidebar.js';
import { openProjectSettings } from './project-settings.js';
import { projectMark, projectGlyph } from './project-rail.js';
import { plural } from './format.js';

const addProject = () => { ui.addProject.value = true; };
const pageSize = 10;

function SidebarToggle() {
  return html`<button class="icon-btn sidebar-toggle" aria-label="Show sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>`;
}

function Welcome() {
  return html`<div class="ov-welcome">
    <${SidebarToggle} />
    <${Logo} size=${52} />
    <h1>Start with a project</h1>
    <p>Choose a folder where your agents can read files, make changes and run commands.</p>
    <button class="btn primary lg" onClick=${addProject}><${Icon} name="folder-plus" />Add your first project</button>
  </div>`;
}

function ChatLine({ chat, running }) {
  const { conv, project, why, count, at } = chat;
  const reason = WHY[why];
  const title = conv.title || 'New chat';
  const label = reason ? reason.label + (count > 1 ? ` (${count})` : '') : running ? 'Running' : '';
  return html`<li><button class="ov-row ov-chat" onClick=${() => openChat(conv.id)}>
    <span class=${cx('ov-symbol', reason?.tone, running && 'active')}>
      <${Icon} name=${reason?.icon || (running ? 'play' : 'message-square')} />
    </span>
    <span class="ov-copy"><strong title=${title}>${title}</strong>
      <span>${project.name}${conv.model ? ` · ${conv.model}` : ''}</span>
    </span>
    ${label && html`<span class=${cx('ov-status', reason?.tone, running && 'active')}>${label}</span>`}
    <span class="ov-time">${ago(at)}</span>
  </button></li>`;
}

function Activity({ attention, running, rest }) {
  const phase = projectPhase.value;
  const loading = phase !== 'ready';
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(pageSize);
  const tabs = [
    ['all', 'All chats', [...attention, ...running, ...rest], 'No active chats. Choose a project to start one.'],
    ['attention', 'Needs you', attention, 'You’re caught up. No chats need your attention.'],
    ['running', 'Running', running, 'No agents are running right now.'],
  ];
  const [, , rows, empty] = tabs.find(([id]) => id === filter);
  const active = new Set(running);
  return html`<section class="ov-activity" aria-label="Chat activity">
    <div class="ov-filters" role="group" aria-label="Filter chats">
      ${tabs.map(([id, name, items]) => html`<button key=${id} aria-pressed=${id === filter}
        onClick=${() => { setFilter(id); setLimit(pageSize); }}>
        <span>${name}</span>${loading ? html`<span class="ov-count sk-count" aria-hidden="true"></span>` : html`<span class="ov-count">${items.length}</span>`}
      </button>`)}
    </div>
    <div class="ov-feed" key=${filter}>
      ${phase === 'error' ? html`<div class="ov-empty" role="alert">Couldn’t load chats.
        <button class="btn" onClick=${guarded(loadProjects)}>Try again</button></div>`
        : loading ? html`<${Skeleton} kind="activity" rows=${pageSize} label="Loading chats" />`
        : rows.length ? html`<ul class="ov-list">
        ${rows.slice(0, limit).map(chat => html`<${ChatLine} key=${chat.conv.id} chat=${chat} running=${active.has(chat)} />`)}
      </ul>` : html`<p class="ov-empty" role="status">
        <${Icon} name=${filter === 'attention' ? 'circle-check' : 'message-square'} />${empty}
      </p>`}
      ${rows.length > limit && html`<${More} key=${limit} onMore=${() => setLimit(limit + pageSize)}>
        Show ${Math.min(pageSize, rows.length - limit)} more<${Icon} name="chevron-down" />
      <//>`}
    </div>
  </section>`;
}

export function Projects({ list, title = 'Start a chat' }) {
  return html`<section class="ov-projects">
    <div class="ov-head"><h2>${title}</h2>
      <button class="btn ghost" onClick=${addProject}><${Icon} name="plus" />Add project</button>
    </div>
    ${!list.length && projectPhase.value === 'projects' && html`<${Skeleton} kind="projects" rows=${8} label="Loading projects" />`}
    <ul class="ov-list">${list.map(p => {
      const chats = convs.value.get(p.id) || [];
      const last = chats.reduce((at, c) => ((c.last_at || '') > at ? c.last_at : at), '');
      return html`<li class="ov-project" key=${p.id}><button class="ov-row" title=${`New chat in ${p.name}`} onClick=${newChat(p)}>
        <span class=${projectMark(p.id)} aria-hidden="true">${projectGlyph(p)}</span>
        <span class="ov-copy"><strong>${p.name}</strong>
          ${projectPhase.value === 'ready' ? html`<span>${plural(chats.length, 'chat')}${last ? ` · last active ${ago(last)}` : ''}</span>`
            : projectPhase.value !== 'error' && html`<${Skeleton} kind="line" label="Loading chat count" />`}
        </span>
        <${Icon} name="square-pen" />
      </button><button class="icon-btn" aria-label=${`Project settings for ${p.name}`} title="Project settings"
        onClick=${() => openProjectSettings(p)}><${Icon} name="settings" /></button></li>`;
    })}</ul>
  </section>`;
}

export function Accounts() {
  if (usagePending.value) return html`<section class="ov-accounts"><h2>Account usage</h2>
    <${Skeleton} kind="accounts" rows=${2} label="Loading account usage" /></section>`;
  if (!usage.value.length) return null;
  return html`<section class="ov-accounts">
    <h2>Account usage</h2>
    <ul class="ov-list">${usage.value.map(u => html`<li key=${u.label}>
      <button class="ov-row" onClick=${() => openSettings(u.label === 'Codex' ? 'codex' : 'claude')}>
        <span class="ov-copy"><strong>${u.label}</strong><span title=${u.name}>${u.name}</span></span>
        <span class=${cx('ov-left', u.blocked && 'warn')}>
          ${u.blocked ? 'At limit' : u.left == null ? 'No data' : `${u.left}% left`}
        </span>
        ${u.left != null && !u.blocked && html`<span class="meter">
          <span class=${cx(u.left <= 10 ? 'hot' : u.left <= 30 && 'warm')} style=${{ width: `${u.left}%` }}></span>
        </span>`}
      </button>
    </li>`)}</ul>
  </section>`;
}

export function Home() {
  const [showProjects, setShowProjects] = useState(false);
  const list = railProjects.value;
  const { attention, running, rest } = byStatus.value;
  const waiting = approvals.value.length + dbApprovals.value.length + sshApprovals.value.length + personalApprovals.value.length;
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const summary = [
    attention.length && `${plural(attention.length, 'chat')} need${attention.length === 1 ? 's' : ''} your attention`,
    running.length && `${running.length} running`,
  ].filter(Boolean).join(' · ') || 'You’re all caught up.';
  return html`<main class="main home-page">
    ${!list.length && projectPhase.value === 'ready' ? html`<${Welcome} />` : html`<div class="overview">
      <div class="ov-intro">
        <${SidebarToggle} />
        <div class="ov-greeting"><h1>${greet}${me.value?.name ? `, ${me.value.name}` : ''}</h1>
          ${projectPhase.value === 'ready' ? html`<p>${summary}</p>`
            : projectPhase.value !== 'error' && html`<p><${Skeleton} kind="line" label="Loading activity" /></p>`}
        </div>
        ${waiting > 0 && html`<button class="btn ov-review" onClick=${() => openView('approvals')}>
          <${Icon} name="shield-check" />Review ${plural(waiting, 'approval')}<${Icon} name="chevron-right" class="tiny" />
        </button>`}
        <button class="btn ov-switch" onClick=${() => setShowProjects(!showProjects)}>
          <${Icon} name=${showProjects ? 'message-square' : 'folder'} />${showProjects ? 'Chats' : 'Projects'}
        </button>
      </div>
      <div class=${cx('ov-cols', showProjects && 'show-projects')}>
        <${Activity} attention=${attention} running=${running} rest=${rest} />
        <aside class="ov-side"><${Projects} list=${list} /><${Accounts} /></aside>
      </div>
    </div>`}
  </main>`;
}
