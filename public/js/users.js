// User management: create users with an email, change it, issue a new API token, delete.
import { Skeleton } from './loading.js';
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Field, Icon } from './ui.js';
import { guarded, toast } from './store.js';
import { copyText } from './code.js';

export function UsersSection() {
  const [users, setUsers] = useState(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [reveal, setReveal] = useState(null); // { who, token }, shown only once
  const load = guarded(async () => setUsers(await api('/api/users')));
  useEffect(() => { load(); }, []);

  const create = guarded(async () => {
    const r = await api('/api/users', { method: 'POST', body: { name: name.trim(), email: email.trim() } });
    setAdding(false);
    setName('');
    setEmail('');
    setReveal({ who: r.name, token: r.token });
    await load();
  });
  const changeEmail = (u) => guarded(async (e) => {
    const value = e.currentTarget.value.trim();
    if (value === (u.email || '')) return;
    try { await api(`/api/users/${u.id}`, { method: 'PATCH', body: { email: value } }); } finally { await load(); }
    toast(value ? `${u.name} signs in with ${value}` : `${u.name} can no longer sign in by email`);
  });
  const newToken = (u) => guarded(async () => {
    if (!await confirmDialog({ title: 'Issue a new token?', message: `${u.name}'s old token stops working.`, confirmText: 'Issue token' })) return;
    setReveal({ who: u.name, token: (await api(`/api/users/${u.id}/token`, { method: 'POST' })).token });
  });
  const remove = (u) => guarded(async () => {
    if (!await confirmDialog({ title: `Delete user "${u.name}"?`, message: 'Their token and sessions stop working.', confirmText: 'Delete', danger: true })) return;
    await api(`/api/users/${u.id}`, { method: 'DELETE' });
    await load();
  });

  return html`
    <p class="dim">Users sign in with an email code. Manage access separately for each project, database connection and SSH host.</p>
    <div class="resource-heading">
      <h2>People ${users && `(${users.length})`}</h2>
      <button class="btn ${adding ? 'ghost' : 'primary'}" aria-expanded=${adding} onClick=${() => setAdding(!adding)}>
        <${Icon} name=${adding ? 'x' : 'plus'} />${adding ? 'Cancel' : 'Add user'}
      </button>
    </div>
    ${adding && html`
      <div class="add-person">
        <${Field} label="User name"><input value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="a-z, 0-9, - or _" /><//>
        <${Field} label="Email"><input type="email" value=${email} onInput=${(e) => setEmail(e.currentTarget.value)} placeholder="name@example.com" /><//>
        <${AsyncButton} class="btn primary" icon="plus" onClick=${create}>Create<//>
      </div>
    `}
    ${reveal && html`<section class="form-card reveal">
      <strong>API token for ${reveal.who}</strong>
      <span class="dim small">It is shown only now. They sign in by email; this token is for the HTTP/MCP API (or signing in without email).</span>
      <div class="row"><input class="mono" readonly value=${reveal.token} onFocus=${(e) => e.currentTarget.select()} aria-label="Token" />
        <button class="btn" onClick=${() => copyText(reveal.token)}><${Icon} name="copy" />Copy</button>
        <button class="icon-btn" aria-label="Hide token" onClick=${() => setReveal(null)}><${Icon} name="x" /></button></div>
    </section>`}
    ${users == null ? html`<${Skeleton} kind="users" rows=${4} />` : html`<div class="table-wrap"><table class="users">
      <thead><tr><th>Name</th><th>Email</th><th></th></tr></thead>
      <tbody>${users.map((u) => html`<tr key=${u.id}>
        <td><strong>${u.name}</strong></td>
        <td><input type="email" key=${u.email || ''} value=${u.email || ''} placeholder="no email" aria-label=${`Email of ${u.name}`}
          onChange=${changeEmail(u)} onKeyDown=${(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></td>
        <td class="actions"><button class="btn ghost sm" onClick=${newToken(u)}>New API token</button>
          <button class="icon-btn sm danger" aria-label=${`Delete ${u.name}`} title="Delete" onClick=${remove(u)}><${Icon} name="trash-2" /></button></td>
      </tr>`)}</tbody>
    </table></div>`}`;
}
