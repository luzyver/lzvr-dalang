// Codex / Claude Code accounts: the list with usage meters, and adding one by running the CLI's login on the server.
import { Skeleton } from './loading.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Empty, Field, Icon, BusyDots, Switch } from './ui.js';
import { guarded, toast } from './store.js';
import { refreshUsage } from './sidebar.js';
import { copyText } from './code.js';
import { duration } from './format.js';

/** One bar per usage window (the share still left) as last reported by the CLI during a turn. A window past its reset counts as full. */
function Limits({ l }) {
  if (!l) return html`<div class="dim small">Usage appears after this account runs its first turn.</div>`;
  return html`<div class="meters">${l.windows.map((w) => {
    const over = w.resetsAt * 1000 < Date.now();
    const left = over ? 100 : Math.max(0, 100 - Math.round(w.usedPercent));
    return html`<div class="meter-row" title=${`resets ${new Date(w.resetsAt * 1000).toLocaleString()}`}>
      <span class="meter-label">${w.label}</span>
      <div class="meter"><span class=${cx(left <= 10 ? 'hot' : left <= 30 && 'warm')} style=${{ width: `${left}%` }}></span></div>
      <span class="meter-pct">${left}%</span>
      <span class="dim small">${over ? 'reset' : `resets in ${duration(w.resetsAt * 1000 - Date.now()).replace(/ \d+s$/, '')}`}</span>
    </div>`;
  })}</div>`;
}

/** Adds an account, or with `relogin` (an existing account's name) signs that one in again. */
function AddAccount({ backend, label, onDone, relogin }) {
  const [name, setName] = useState(relogin ?? '');
  const [login, setLogin] = useState(null); // { id, status, output, url, code, error }
  const [code, setCode] = useState('');
  const timer = useRef(0);
  const poll = async (id) => {
    try {
      const s = await api(`/api/accounts/login/${id}`);
      setLogin({ id, ...s });
      if (s.status !== 'pending') {
        clearInterval(timer.current);
        if (s.status === 'success') { toast(`Account "${s.name}" ${relogin ? 'signed in again' : 'added'}`); if (!relogin) setName(''); }
        onDone();
      }
    } catch (e) { clearInterval(timer.current); toast(e.message, 'err'); }
  };
  useEffect(() => () => clearInterval(timer.current), []); // stops polling once the section is left
  const start = guarded(async () => {
    const r = await api('/api/accounts/login', { method: 'POST', body: { name: name.trim(), backend, ...(relogin && { relogin: true }) } });
    clearInterval(timer.current);
    timer.current = setInterval(() => poll(r.id), 1500);
    await poll(r.id);
  });
  const cancel = guarded(async () => { await api(`/api/accounts/login/${login.id}`, { method: 'DELETE' }); await poll(login.id); });
  const sendCode = guarded(async () => {
    await api(`/api/accounts/login/${login.id}/code`, { method: 'POST', body: { code: code.trim() } });
    setCode('');
    await poll(login.id);
  });
  const pending = login?.status === 'pending';
  return html`<section class=${relogin ? 'login-inline' : 'form-card'}>
    ${!relogin && html`<h2>Add an account</h2>`}
    <span class="dim small">${backend === 'claude'
      ? `Runs "claude auth login" on the server. A browser window opens on that machine; sign in with the account you want to ${relogin ? 'use' : 'add'} (or open the link below). If the page shows a code instead of finishing, paste it here.`
      : `Runs "codex login --device-auth" on the server. Open the link, enter the code and approve with the account you want to ${relogin ? 'use' : 'add'}.`}</span>
    <div class="row wrap account-login">
      ${!relogin && html`<${Field} label="Account name"><input value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="a-z, 0-9, - or _" disabled=${pending} /><//>`}
      ${pending ? html`<button class="btn danger" onClick=${cancel}>Cancel</button>` : html`<${AsyncButton} class="btn primary" icon="key-round" onClick=${start}>${relogin ? 'Sign in again' : 'Start login'}<//>`}
    </div>
    ${login && html`<div class="login-flow">
      ${pending && html`<div class="row"><${BusyDots} /><span>Waiting for the sign-in to finish…</span></div>`}
      ${login.url && /^https:\/\//.test(login.url) && html`<a class="btn" href=${login.url} target="_blank" rel="noopener noreferrer"><${Icon} name="external-link" />Open the ${label} sign-in page</a>`}
      ${login.code && html`<div class="row"><span>Code</span><code class="login-code">${login.code}</code>
        <button class="btn sm" onClick=${() => copyText(login.code)}><${Icon} name="copy" />Copy</button></div>`}
      ${backend === 'claude' && pending && html`<div class="row">
        <input value=${code} onInput=${(e) => setCode(e.currentTarget.value)} placeholder="code from the sign-in page" aria-label="Code from the sign-in page" />
        <${AsyncButton} class="btn" onClick=${sendCode}>Send code<//></div>`}
      ${login.status === 'success' && html`<div class="ok-text"><${Icon} name="circle-check" /> Account "${login.name}" ${relogin ? 'signed in again' : 'added'}.</div>`}
      ${login.status === 'cancelled' && html`<div class="dim">Cancelled.</div>`}
      ${login.status === 'failed' && html`<div class="form-error">Failed: ${login.error || 'unknown error'}</div>`}
      ${login.output && html`<details class="login-log"><summary>CLI output</summary><pre>${login.output}</pre></details>`}
    </div>`}
  </section>`;
}

/** `backend`: 'codex' or 'claude'. */
export function AccountsSection({ backend }) {
  const label = backend === 'claude' ? 'Claude Code' : 'Codex';
  const q = backend === 'claude' ? '?backend=claude' : '';
  const [list, setList] = useState(null);
  const load = guarded(async () => { setList(await api(`/api/accounts${q}`)); refreshUsage(); });
  useEffect(() => { load(); }, [backend]);

  const enable = (a) => guarded(async (enabled) => {
    await api(`/api/accounts/${encodeURIComponent(a.name)}/enabled`, { method: 'PUT', body: { enabled, backend } });
    await load();
  });
  const remove = (a) => guarded(async () => {
    if (!await confirmDialog({ title: `Remove account "${a.name}"?`, message: `Its ${label} login is deleted from this server. Chats and projects stay.`, confirmText: 'Remove', danger: true })) return;
    await api(`/api/accounts/${encodeURIComponent(a.name)}${q}`, { method: 'DELETE' });
    toast(`Removed ${a.name}`);
    await load();
  });
  const unblock = guarded(async () => { await api('/api/accounts/unblock', { method: 'POST' }); await load(); });

  return html`
    <div class="accounts-layout">
      <div class="account-list">
        <h2>${label} accounts</h2>
        ${list == null ? html`<${Skeleton} kind="identities" rows=${2} />`
          : !list.length ? html`<${Empty} icon="key-round" title=${`No ${label} accounts yet`}>Add an account to start running chats.<//>`
            : list.map((a) => {
              const state = !a.enabled ? ['off', 'dim'] : a.loggedIn === false ? ['not logged in', 'err'] : a.blockedUntil ? ['at limit', 'warn'] : ['ready', 'ok'];
              return html`<section class="account" key=${a.name}>
                <div class="account-head">
                  <${Switch} checked=${a.enabled} title="Use this account for new turns" onChange=${enable(a)} />
                  <strong>${a.name}</strong>
                  <span class=${cx('pill', state[1])}>${state[0]}</span>
                  <div class="spacer"></div>
                  ${a.blockedUntil && html`<${AsyncButton} class="btn sm" onClick=${unblock}>Unblock<//>`}
                  <button class="icon-btn sm danger" aria-label=${`Remove ${a.name}`} title="Remove" onClick=${remove(a)}><${Icon} name="trash-2" /></button>
                </div>
                <${Limits} l=${a.limits} />
                ${a.loggedIn === false && html`<${AddAccount} backend=${backend} label=${label} onDone=${load} relogin=${a.name} />`}
              </section>`;
            })}
      </div>
    <${AddAccount} backend=${backend} label=${label} onDone=${load} />
    </div>`;
}
