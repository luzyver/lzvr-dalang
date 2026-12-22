// Dalang panel: the app shell. Preact components (js/*) render from signals (js/store.js); there is no build step.
// Every server-provided string is rendered as text, never parsed as HTML (highlighted code is the one exception: see
// js/highlight.js).
import { lazyView } from './js/loading.js';
import { LoadingFrame } from './js/loading-frames.js';
import { render } from './vendor/preact.js';
import { useEffect, useState } from './vendor/preact-hooks.js';
import { html, cx } from './js/lib.js';
import { ConfirmDialog, Toasts } from './js/ui.js';
import { openChat, ownTab, route, toggleInspector, ui } from './js/store.js';
import { initTheme } from './js/theme.js';
import { WorkspaceConsent } from './js/workspace-connect.js';
import { bootSession, session, workspaceConsentId } from './js/session.js';
import { finishMcpSignIn } from './js/clickup-connect.js';
import { Login } from './js/login.js';
import { ProjectSettingsModal } from './js/project-settings.js';
import { AddProjectModal, Sidebar, useUsage } from './js/sidebar.js';
import { MobileInbox, MobileNavigation } from './js/mobile.js';
import { ChatView } from './js/chat-view.js';
import { SchedulesView } from './js/schedules.js';
import { ApprovalsView } from './js/approvals.js';
import { Home } from './js/home.js';
import { CommandPalette } from './js/palette.js';

initTheme();

const settingsModule = () => import('./js/settings.js');
const SettingsView = lazyView(settingsModule, 'SettingsView', 'main');
const SettingsNav = lazyView(settingsModule, 'SettingsNav', 'nav');
const SshHostsView = lazyView(() => import('./js/ssh-hosts.js'), 'SshHostsView', 'main');
const Inspector = lazyView(() => import('./js/inspector.js'), 'Inspector', 'inspector');
const CodeTab = lazyView(() => import('./js/code-editor.js'), 'CodeEditor', 'boot');
const PreviewTab = lazyView(() => import('./js/app-preview-view.js'), 'AppPreview', 'boot');
const SqlTab = lazyView(() => import('./js/sql-editor.js'), 'SqlEditor', 'boot');

// Mobile navigation replaces the rail. Settings keeps its index inline.
const drawer = matchMedia('(max-width: 900px)');

function Shell() {
  useUsage();
  const [narrow, setNarrow] = useState(drawer.matches);
  useEffect(() => {
    const update = () => { ui.sidebarOpen.value = false; setNarrow(drawer.matches); };
    drawer.addEventListener('change', update);
    return () => drawer.removeEventListener('change', update);
  }, []);
  const r = route.value;
  // Keep the chat and inspector mounted so a round trip preserves drafts, attachments and scroll position.
  const settings = r.view === 'settings';
  const docked = settings && !narrow && !ui.sidebarHidden.value;
  const prior = settings ? r.previous : r;
  const draft = prior.view === 'draft' ? prior.draft : null;
  const chat = draft ? { id: `draft-${prior.project.id}` } : prior.view === 'chat' ? prior : null;
  const focused = !settings && chat && !narrow && ui.chatFocus.value;
  const inspector = !settings && chat && !draft && !focused && ui.inspectorOpen.value;
  const close = () => toggleInspector(false);
  return html`<div class=${cx('app', narrow && 'mobile-shell', !settings && 'with-rail', focused && 'focus-chat', inspector && ui.review.value === 'diff' && !ui.inspectorMax.value && 'review-dock', ui.sidebarHidden.value && 'no-side', !inspector && 'no-insp', inspector && ui.inspectorMax.value && 'insp-max')}
    style=${{ '--preferred-insp-w': `${ui.inspectorWidth.value}px` }}>
    ${!narrow && html`<${Sidebar} settingsNav=${docked && html`<${SettingsNav} route=${r} />`} />`}
    ${chat && html`<${ChatView} key=${chat.id} id=${chat.id} draft=${draft} project=${prior.project} focusEvent=${chat.focusEvent} hidden=${settings} mobile=${narrow} />`}
    ${settings ? html`<${SettingsView} route=${r} docked=${docked} />`
      : chat ? null
      : r.view === 'schedules' ? html`<${SchedulesView} />`
        : r.view === 'approvals' ? html`<${ApprovalsView} />`
        : r.view === 'ssh' ? html`<${SshHostsView} />`
          : narrow ? html`<${MobileInbox} />` : html`<${Home} />`}
    ${narrow && html`<${MobileNavigation} route=${r} />`}
    ${chat && !draft && html`<${Inspector} key=${`workspace-${chat.id}`} id=${chat.id} visible=${!!inspector} mobile=${narrow} />`}
    <div class="scrim" onClick=${close}></div>
    <${CommandPalette} />
    <${AddProjectModal} />
    <${ProjectSettingsModal} />
  </div>`;
}

function Boot() {
  if (location.pathname.startsWith('/sql')) return html`<${LoadingFrame} name="SqlEditor" />`;
  if (location.pathname.startsWith('/code')) return html`<${LoadingFrame} name="CodeEditor" />`;
  if (location.pathname.startsWith('/preview')) return html`<${LoadingFrame} name="AppPreview" />`;
  if (drawer.matches) return html`<div class="app mobile-shell no-insp" inert aria-busy="true">
    <${MobileInbox} loading /><${MobileNavigation} route=${{ view: 'home' }} />
  </div>`;
  return html`<${LoadingFrame} name="Home" hiddenSidebar=${ui.sidebarHidden.value} />`;
}

function App() {
  const s = session.value;
  const r = route.value;
  const main = s !== 'in' ? (s === 'out' ? html`<${Login} />` : html`<${Boot} />`)
    : workspaceConsentId ? html`<${WorkspaceConsent} id=${workspaceConsentId} />`
    : r.view === 'code' ? html`<${CodeTab} id=${r.id} />` : r.view === 'sql' ? html`<${SqlTab} />`
    : r.view === 'preview' ? html`<${PreviewTab} id=${r.id} />` : html`<${Shell} />`;
  return html`${main}<${Toasts} /><${ConfirmDialog} />`;
}

// ---------- boot ----------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  // A tapped notification opens its chat in the panel that is already open.
  navigator.serviceWorker.addEventListener('message', (m) => {
    if (m.data && m.data.convId && session.value === 'in' && !ownTab(route.value)) openChat(m.data.convId);
  });
}
render(html`<${App} />`, document.getElementById('root'));
bootSession();
// An MCP sign-in that came back to the panel is finished once the person is signed in here.
session.subscribe((v) => { if (v === 'in' && !workspaceConsentId) finishMcpSignIn(); });
