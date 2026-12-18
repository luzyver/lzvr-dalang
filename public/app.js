// Dalang panel: the app shell. Preact components (js/*) render from signals (js/store.js); there is no build step.
// Every server-provided string is rendered as text, never parsed as HTML (highlighted code is the one exception: see
// js/highlight.js).
import { render } from './vendor/preact.js';
import { useEffect, useState } from './vendor/preact-hooks.js';
import { html, cx } from './js/lib.js';
import { ConfirmDialog, Toasts } from './js/ui.js';
import { openChat, route, toast, ui } from './js/store.js';
import { initTheme } from './js/theme.js';
import { WorkspaceConsent } from './js/workspace-connect.js';
import { bootSession, session, workspaceConsentId } from './js/session.js';
import { finishMcpSignIn } from './js/clickup-connect.js';
import { Login } from './js/login.js';
import { AddProjectModal, ProjectAccessModal, Sidebar } from './js/sidebar.js';
import { ChatView } from './js/chat-view.js';
import { Inspector } from './js/inspector.js';
import { SchedulesView } from './js/schedules.js';
import { ApprovalsView } from './js/approvals.js';
import { SshHostsView } from './js/ssh-hosts.js';
import { Home } from './js/home.js';
import { CommandPalette } from './js/palette.js';
import { SettingsNav, SettingsView } from './js/settings.js';

initTheme();

// Below this breakpoint the project sidebar is a drawer. Settings keeps its index inline.
const drawer = matchMedia('(max-width: 900px)');

function Shell() {
  const [narrow, setNarrow] = useState(drawer.matches);
  useEffect(() => {
    const update = () => setNarrow(drawer.matches);
    drawer.addEventListener('change', update);
    return () => drawer.removeEventListener('change', update);
  }, []);
  const r = route.value;
  // Keep the chat and inspector mounted so a round trip preserves drafts, attachments and scroll position.
  const settings = r.view === 'settings';
  const docked = settings && !narrow && !ui.sidebarHidden.value;
  const prior = settings ? r.previous : r;
  const chat = prior.view === 'chat' ? prior : null;
  const focused = !settings && chat && !narrow && ui.chatFocus.value;
  const inspector = !settings && chat && !focused && ui.inspectorOpen.value;
  const close = () => { ui.sidebarOpen.value = false; ui.inspectorOpen.value = false; };
  return html`<div class=${cx('app', !settings && 'with-rail', focused && 'focus-chat', inspector && ui.review.value === 'diff' && !ui.inspectorMax.value && 'review-dock', ui.sidebarHidden.value && 'no-side', !inspector && 'no-insp', inspector && ui.inspectorMax.value && 'insp-max', ui.sidebarOpen.value && 'side-open')}
    style=${{ '--preferred-insp-w': `${ui.inspectorWidth.value}px` }}>
    <${Sidebar} settingsNav=${docked && html`<${SettingsNav} route=${r} />`} />
    ${chat && html`<${ChatView} key=${chat.id} id=${chat.id} focusEvent=${chat.focusEvent} hidden=${settings} />`}
    ${settings ? html`<${SettingsView} route=${r} docked=${docked} />`
      : chat ? null
      : r.view === 'schedules' ? html`<${SchedulesView} />`
        : r.view === 'approvals' ? html`<${ApprovalsView} />`
        : r.view === 'ssh' ? html`<${SshHostsView} />`
          : html`<${Home} />`}
    ${chat && html`<${Inspector} key=${`workspace-${chat.id}`} id=${chat.id} />`}
    <div class="scrim" onClick=${close}></div>
    <${CommandPalette} />
    <${AddProjectModal} />
    <${ProjectAccessModal} />
  </div>`;
}

/** The code editor fills its own tab; its module (with CodeMirror and xterm.js) loads only there. */
function CodeTab({ id }) {
  const [mod, setMod] = useState(null);
  useEffect(() => { import('./js/code-editor.js').then(setMod, (e) => toast(`the code editor did not load: ${e.message}`, 'err')); }, []);
  return mod ? html`<${mod.CodeEditor} id=${id} />` : html`<div class="boot"></div>`;
}

/** The SQL editor fills its own tab too, with the same CodeMirror bundle. */
function SqlTab() {
  const [mod, setMod] = useState(null);
  useEffect(() => { import('./js/sql-editor.js').then(setMod, (e) => toast(`the SQL editor did not load: ${e.message}`, 'err')); }, []);
  return mod ? html`<${mod.SqlEditor} />` : html`<div class="boot"></div>`;
}

function App() {
  const s = session.value;
  const r = route.value;
  const main = s !== 'in' ? (s === 'out' ? html`<${Login} />` : html`<div class="boot"></div>`)
    : workspaceConsentId ? html`<${WorkspaceConsent} id=${workspaceConsentId} />`
    : r.view === 'code' ? html`<${CodeTab} id=${r.id} />` : r.view === 'sql' ? html`<${SqlTab} />` : html`<${Shell} />`;
  return html`${main}<${Toasts} /><${ConfirmDialog} />`;
}

// ---------- boot ----------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  // A tapped notification opens its chat in the panel that is already open.
  navigator.serviceWorker.addEventListener('message', (m) => {
    if (m.data && m.data.convId && session.value === 'in' && route.value.view !== 'code' && route.value.view !== 'sql') openChat(m.data.convId);
  });
}
render(html`<${App} />`, document.getElementById('root'));
bootSession();
// An MCP sign-in that came back to the panel is finished once the person is signed in here.
session.subscribe((v) => { if (v === 'in' && !workspaceConsentId) finishMcpSignIn(); });
