// Preview app: the web apps running in a chat's folder, each opened in a browser tab that shows it through a browser on
// the server (js/app-preview-view.js). Also where a http://localhost link in an answer leads, since that machine is not
// the reader's.
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { Skeleton } from './loading.js';
import { AsyncButton, Empty, Icon, Modal } from './ui.js';

export const previewsApi = (conversationId) => `/api/conversations/${encodeURIComponent(conversationId)}/previews`;

/** The page that shows an app of a chat, and the tab it opens in: one for each chat, since it has one browser. */
export const previewUrl = (conversationId, port, path) => `/preview#c=${encodeURIComponent(conversationId)}&p=${port}&u=${encodeURIComponent(path)}`;
export const previewTab = (conversationId) => `dalang-preview-${conversationId}`;

/** The path last opened, per chat and port: many apps answer only below one (/e-office/). */
const pathKey = (conversationId, port) => `lzvr_preview_${conversationId}_${port}`;
const lastPath = (key) => { try { return localStorage.getItem(key) || '/'; } catch { return '/'; } };

function AppRow({ app, conversationId }) {
  const key = pathKey(conversationId, app.port);
  const [path, setPath] = useState(() => lastPath(key));
  return html`<form class="preview-app" onSubmit=${(e) => {
    e.preventDefault();
    const at = `/${path.trim().replace(/^\/+/, '')}`;
    window.open(previewUrl(conversationId, app.port, at), previewTab(conversationId));
    try { localStorage.setItem(key, at); } catch { /* private mode: asked again next time */ }
  }}>
    <div class="preview-app-name"><strong>${app.program || 'App'}</strong>
      <span class="dim small">Port ${app.port}${app.folder !== '.' && ` · ${app.folder}`}</span></div>
    <input value=${path} onInput=${(e) => setPath(e.currentTarget.value)} aria-label=${`Path to open on port ${app.port}`}
      spellcheck="false" autocapitalize="off" autocomplete="off" />
    <button class="btn primary"><${Icon} name="external-link" />Open</button>
  </form>`;
}

function PreviewDialog({ conversationId, onClose }) {
  const [apps, setApps] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    try { setApps((await api(previewsApi(conversationId))).apps); } catch (e) { setError(e.message); }
  };
  useEffect(() => { void load(); }, []);
  return html`<div class="dialog-body">
    <div class="dialog-head"><h2><${Icon} name="monitor" />Preview app</h2>
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <p class="dim small">Web apps running in this chat's folder. Each opens in a browser on the server, shown in a new tab.</p>
    ${error ? html`<div role="alert" class="form-error">${error}</div>`
      : apps == null ? html`<${Skeleton} kind="form" rows=${2} label="Looking for running apps" />`
      : !apps.length ? html`<${Empty} icon="monitor" title="No app is running">
          Ask the agent to start the app, or start it in a terminal of this chat.<//>`
      : html`<div class="preview-apps">${apps.map((a) => html`<${AppRow} key=${a.port} app=${a} conversationId=${conversationId} />`)}</div>`}
    <div class="row end"><${AsyncButton} class="btn" icon="refresh-cw" onClick=${load}>Refresh<//></div>
  </div>`;
}

/** The running apps of a chat, opened from the chat tools menu. */
export function PreviewModal({ conversationId, open, onClose }) {
  return html`<${Modal} open=${open} label="Preview app" class="dialog preview-app-modal" onClose=${onClose}>
    <${PreviewDialog} key=${conversationId} conversationId=${conversationId} onClose=${onClose} />
  <//>`;
}
