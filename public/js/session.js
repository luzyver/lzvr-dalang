// Signing in and out, and loading what the app needs once signed in.
import { batch, signal } from '../vendor/signals.js';
import { api, currentToken, publicApi, setUnauthorizedHandler, tokenStore, Unauthorized } from './api.js';
import { beginProjectLoad, loadAccountLists, loadProjects, me, openChat, openSettings, projectPhase, refreshApprovals, route, toast } from './store.js';
import { disableNotifications, restoreNotifications } from './notifications.js';
import { refreshScheduleCount } from './schedules.js';

export const workspaceConsentId = /^#workspace-connect=([\w-]{43})$/.exec(globalThis.location?.hash ?? '')?.[1];
/** 'checking' (a stored token is being tried, or whether one is needed at all), 'out' or 'in'. */
export const session = signal('checking');
export const loginMessage = signal('');
export const loginMethods = signal(null);
let timer = 0;

export function showLogin(message = '') {
  clearInterval(timer);
  tokenStore.clear();
  batch(() => {
    me.value = null;
    loginMethods.value = null;
    route.value = { view: 'home' };
    loginMessage.value = message;
    session.value = 'out';
  });
}

/** Revoke the session on the server (sessions last 30 days), then forget the token here. */
export async function signOut() {
  try { await disableNotifications(); } catch { /* still revoke the session */ }
  try { await fetch('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${currentToken()}` } }); } catch { /* offline: still sign out locally */ }
  showLogin();
}

export async function startSession() {
  let user;
  try { user = await api('/api/me'); } catch (e) { if (!(e instanceof Unauthorized)) showLogin(e.message); return; }
  // Every page names the chat with #c=<id>; under /code or /preview it opens that view of the chat, from its first frame (never the chat view in between).
  const initialHash = location.hash;
  const fromHash = /#c=([\w-]+)/.exec(initialHash);
  const code = fromHash && location.pathname.startsWith('/code');
  const preview = fromHash && location.pathname.startsWith('/preview');
  const sql = location.pathname.startsWith('/sql');
  batch(() => {
    me.value = user;
    beginProjectLoad();
    if (code) route.value = { view: 'code', id: fromHash[1] };
    else if (preview) route.value = { view: 'preview', id: fromHash[1] };
    else if (sql) route.value = { view: 'sql' };
    session.value = 'in';
  });
  if (workspaceConsentId) return;
  const initial = loadProjects();
  void restoreNotifications().catch(() => {});
  refreshScheduleCount();
  refreshApprovals();
  // First run: nothing works until an account exists, so whoever signs in lands straight in the sign-in step.
  loadAccountLists()
    .then(([a, c]) => { if (!a.length && !c.length && route.peek().view !== 'settings' && me.peek() === user) openSettings('codex'); }).catch(() => {});
  clearInterval(timer);
  // Agents start sub-agents and chats change status on their own: keep the sidebar current while the panel is in view.
  timer = setInterval(() => {
    refreshApprovals({ poll: true });
    if (document.visibilityState === 'visible' && ['ready', 'error'].includes(projectPhase.peek())) loadProjects({ poll: true }).catch(() => {});
  }, 15000);
  try { await initial; } catch (e) { if (!(e instanceof Unauthorized)) toast(e.message, 'err'); return; }
  if (me.peek() === user && fromHash && !code && !preview && !sql && route.peek().view === 'home' && location.hash === initialHash) openChat(fromHash[1]);
}

/**
 * On load: try the stored token. Without one, ask the server first instead of showing the sign-in form straight away:
 * with AUTH_BYPASS (local development) there is nothing to sign in with, and the form would only flash.
 */
export function bootSession() {
  if (currentToken()) { startSession(); return; }
  publicApi('/api/auth/status').then((s) => {
    if (s.bypass) startSession();
    else { loginMethods.value = s; session.value = 'out'; }
  }, () => { session.value = 'out'; });
}

setUnauthorizedHandler(() => showLogin());
