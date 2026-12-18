// The SSH hosts page: servers agents run shell commands on through the gateway's ssh_* MCP tools. Dalang
// keeps each login; agents see a host's name, label and note only, and the secrets are taken out of what commands print.
import { Skeleton, useNear, More } from './loading.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Field, Icon, Seg } from './ui.js';
import { guarded, isOwner, toast, toggleSidebar } from './store.js';

const ACCESS = { all: 'Everyone', owner: 'Owner only' };
const AGENT = { off: 'Off', approve: 'Require approval', run: 'Run with safeguards' };
const AGENT_HINT = {
  off: 'Agents cannot see or use this host.',
  approve: 'Each command waits in Approvals. The result returns to the requesting chat.',
  run: 'Agents run commands immediately. Potentially dangerous commands wait for approval, with or without sudo. Detection is best effort and can miss risks. All commands are logged.',
};
const MODE = { off: 'Off', approve: 'Approval', run: 'Run' };
const LOG_PAGE = 25;
const path = (id) => `/api/ssh/hosts/${encodeURIComponent(id)}`;

/** "3 min ago" for a time in ms. */
const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

/** Add a host, or edit the saved one `h`. An empty secret field keeps the saved secret. */
function HostForm({ h, taken, keys, onSaved, onCancel, onKeys }) {
  const [f, setF] = useState({
    // The saved key it logs in with ('' = a key of its own); a new host starts on the first saved key there is.
    keyId: h ? h.keyId ?? '' : keys[0]?.id ?? '',
    id: h?.id ?? '', label: h?.label ?? '', host: h?.host ?? '', port: h?.port ? String(h.port) : '', user: h?.user ?? '',
    auth: h?.auth ?? 'password', password: '', privateKey: '', passphrase: '', sudoPassword: '', note: h?.note ?? '',
    access: h?.access ?? 'all', agent: h?.agent ?? 'approve', holdPatterns: (h?.holdPatterns ?? []).join('\n'),
  });
  // The key Test connection saw, trusted once the host is saved with it.
  const [tested, setTested] = useState(null);
  const testResult = useRef(null);
  useEffect(() => {
    if (tested) testResult.current?.scrollIntoView({ block: 'center' });
  }, [tested]);
  // A test only applies to the endpoint and credentials it used, even if it finishes after an edit.
  const revision = useRef(0);
  const update = (key, value) => {
    if (['host', 'port', 'user', 'auth', 'keyId', 'password', 'passphrase', 'privateKey'].includes(key)) {
      revision.current++;
      setTested(null);
    }
    setF((prev) => ({ ...prev, [key]: value }));
  };
  const set = (key) => (e) => update(key, e.currentTarget.value);
  const loadKey = (e) => {
    const file = e.currentTarget.files?.[0];
    if (file) file.text().then((text) => update('privateKey', text));
    e.currentTarget.value = '';
  };
  const body = () => {
    const secret = (k) => (f[k] ? { [k]: f[k] } : {});
    return {
      label: f.label.trim() || f.id.trim(), host: f.host.trim(), port: Number(f.port) || 22, user: f.user.trim(), auth: f.auth, note: f.note,
      access: f.access, agent: f.agent, holdPatterns: f.holdPatterns.split('\n').map((l) => l.trim()).filter(Boolean), ...secret('sudoPassword'),
      ...(f.auth === 'password' ? secret('password') : f.keyId ? { keyId: f.keyId } : { keyId: '', ...secret('privateKey'), ...secret('passphrase') }),
    };
  };
  const id = (h?.id ?? f.id).trim();
  // `acceptKey`: a changed server key the person accepted (the server refuses to log in to one otherwise).
  const test = async (acceptKey) => {
    const request = ++revision.current;
    try {
      const result = await api('/api/ssh/test', { method: 'POST', body: { ...body(), ...(h && { id: h.id }), ...(acceptKey && { acceptKey }) } });
      if (request === revision.current) setTested({ ok: true, ...result });
    } catch (e) {
      if (request === revision.current) setTested({ ok: false, error: e.message, changedKey: e.detail?.changedKey });
    }
  };
  const save = guarded(async () => {
    if (!h && taken.includes(id)) throw new Error(`there already is a host named ${id}`);
    const saved = await api(path(id), { method: 'PUT', body: { ...body(), ...(tested?.ok && { hostKey: tested.hostKey }) } });
    toast(`${saved.label} saved`);
    onSaved(saved.id);
  });
  const access = Object.keys(ACCESS).filter((k) => k !== 'owner' || isOwner.value || h?.access === 'owner');
  const trusted = h?.hostKey && h.host === f.host.trim() && h.port === (Number(f.port) || 22);
  const changedKey = tested?.ok && h?.hostKey && tested.hostKey !== h.hostKey;
  return html`<section class="ssh-form">
    <h1>${h ? 'Edit host' : 'Add host'}</h1>
    <section class="ssh-block">
      <h2><${Icon} name="terminal" />Connection</h2>
      <div class="ssh-pair">
        <${Field} label="Name" hint=${h ? 'The name agents use for this host.' : 'Lowercase letters, digits, - and _.'}>
          <input class="mono" readonly=${!!h} value=${f.id} onInput=${set('id')} placeholder="staging" /><//>
        <${Field} label="Label"><input value=${f.label} onInput=${set('label')} placeholder="Staging VM" /><//>
      </div>
    <div class="ssh-addr">
      <${Field} label="Host"><input class="mono" value=${f.host} onInput=${set('host')} placeholder="10.0.0.12 or vm.example.com" /><//>
      <${Field} label="Port"><input class="mono" inputmode="numeric" value=${f.port} onInput=${set('port')} placeholder="22" /><//>
      <${Field} label="User"><input class="mono" value=${f.user} onInput=${set('user')} placeholder="deploy" /><//>
    </div>
    </section>
    <section class="ssh-block">
    <h2><${Icon} name="key-round" />Authentication</h2>
    <${Seg} label="Login with" value=${f.auth} options=${[['password', 'Password'], ['key', 'Private key']]} onChange=${(v) => update('auth', v)} />
    ${f.auth === 'password' ? html`<${Field} label="Password" hint=${h?.hasPassword ? 'Leave blank to keep the saved password.' : ''}>
        <input type="password" class="mono" autocomplete="new-password" value=${f.password} onInput=${set('password')} placeholder=${h?.hasPassword ? '••••••••' : ''} /><//>`
      : html`<${Field} label="Key" hint=${html`Saved keys can be reused across hosts.${' '}
          <a href="#" onClick=${(e) => { e.preventDefault(); onKeys(); }}>Manage keys</a>`}>
        <select value=${f.keyId} onChange=${set('keyId')}>
          ${keys.map((k) => html`<option value=${k.id}>${k.label} (${k.id})</option>`)}
          ${h?.keyId && !keys.some((k) => k.id === h.keyId) && html`<option value=${h.keyId}>${h.keyId} (not visible to you)</option>`}
          <option value="">A key for this host only…</option>
        </select><//>
      ${!f.keyId && html`<div class="field"><span class="field-head">Private key
          <label class="btn ghost sm sql-key-file"><${Icon} name="upload" />Load a key file<input type="file" aria-label="Load a key file" onChange=${loadKey} /></label></span>
        <textarea aria-label="Private key" class="mono sql-key" rows="4" spellcheck="false" value=${f.privateKey} onInput=${set('privateKey')}
          placeholder=${h?.hasKey && !h.keyId ? 'Saved; never shown. Paste another to replace it.' : '-----BEGIN OPENSSH PRIVATE KEY-----'}></textarea>
        <span class="field-hint">The key file's text (id_ed25519, id_rsa, ...), not the .pub one.</span></div>
      <${Field} label="Passphrase" hint=${h?.hasPassphrase && !h.keyId ? 'Saved. Leave empty to keep it.' : 'Only if the key has one.'}>
        <input type="password" class="mono" autocomplete="new-password" value=${f.passphrase} onInput=${set('passphrase')} placeholder=${h?.hasPassphrase && !h.keyId ? '••••••••' : ''} /><//>`}`}
    <${Field} label="Sudo password (optional)" hint=${h?.hasSudoPassword ? 'Saved. Leave empty to keep it.'
      : 'Leave blank to use the login password. With a key, sudo must then be passwordless.'}>
      <input type="password" class="mono" autocomplete="new-password" value=${f.sudoPassword} onInput=${set('sudoPassword')} placeholder=${h?.hasSudoPassword ? '••••••••' : ''} /><//>
    </section>
    <section class="ssh-block">
    <h2><${Icon} name="shield-check" />Access & approvals</h2>
    <div class="ssh-pair">
      <${Field} label="Who may use it"><select value=${f.access} onChange=${set('access')}>
        ${access.map((k) => html`<option value=${k}>${ACCESS[k]}</option>`)}</select><//>
      <${Field} label="Agents"><select value=${f.agent} onChange=${set('agent')}>
        ${Object.entries(AGENT).map(([k, l]) => html`<option value=${k}>${l}</option>`)}</select><//>
    </div>
    <p class="dim small">${AGENT_HINT[f.agent]} Access follows the user requesting the command.</p>
    ${f.agent === 'run' && html`<${Field} label="Also hold for approval" hint="Regular expressions, one per line, case-insensitive: a command matching one waits too.">
      <textarea class="mono" rows="2" spellcheck="false" value=${f.holdPatterns} onInput=${set('holdPatterns')} placeholder=${'\\bnginx -s\n/opt/app/data'}></textarea><//>`}
    <${Field} label="Note for agents" hint="Describe the service and where it runs. Do not include secrets.">
      <textarea rows="2" value=${f.note} onInput=${set('note')} placeholder="Staging web server running app.service in /opt/app"></textarea><//>
    </section>
    <section class="ssh-block ssh-test" ref=${testResult} aria-live="polite">
      <h2><${Icon} name="shield-check" />Server key</h2>
      ${tested?.ok ? html`<span class="small">${changedKey ? 'New key' : 'Key'} will be trusted when you save.</span><code>${tested.hostKey}</code>`
        : trusted ? html`<code>${h.hostKey}</code>`
        : html`<span class="small dim">Test the connection, verify the server key and save to allow agent access.</span>`}
    ${tested && (tested.ok ? html`<p class="small"><${Icon} name="circle-check" /> Logged in${tested.info ? html`: <span class="mono">${tested.info}</span>` : ''}</p>`
      : html`<div class="form-error" role="alert">${tested.error}</div>
        ${tested.changedKey && html`<span class="small">Verify this new server key before accepting it.</span>
          <code>${tested.changedKey}</code>
          <${AsyncButton} class="btn sm" icon="triangle-alert" onClick=${() => test(tested.changedKey)}>Accept the new key and test<//>`}`)}
    </section>
    <div class="ssh-actions">
      ${onCancel && html`<button class="btn ghost" onClick=${onCancel}>Cancel</button>`}
      <${AsyncButton} class="btn" icon="refresh-cw" onClick=${() => test()}>Test connection<//>
      <${AsyncButton} class="btn primary" onClick=${save}>Save host<//>
    </div>
  </section>`;
}

const copy = async (text, what) => {
  try { await navigator.clipboard.writeText(text); toast(what); } catch { toast('copy failed: the browser refused the clipboard', 'err'); }
};

/** Add or edit a saved key: pasted, loaded from a file, or generated here (then its public half goes in authorized_keys). */
function KeyForm({ k, taken, onSaved, onCancel }) {
  const [f, setF] = useState({ id: k?.id ?? '', label: k?.label ?? '', access: k?.access ?? 'all', source: k ? 'keep' : 'paste', privateKey: '', passphrase: '' });
  const set = (n) => (e) => setF({ ...f, [n]: e.currentTarget.value });
  const loadKey = (e) => {
    const file = e.currentTarget.files?.[0];
    const name = file?.name.toLowerCase().replace(/\.[^.]*$/, '').replace(/[^a-z0-9_-]/g, '-').replace(/^[-_]+/, '').slice(0, 32);
    if (file) file.text().then((t) => setF((x) => ({ ...x, privateKey: t, ...(!x.id && name && { id: name }) })));
    e.currentTarget.value = '';
  };
  const id = (k?.id ?? f.id).trim();
  const save = guarded(async () => {
    if (!k && taken.includes(id)) throw new Error(`there already is a key named ${id}`);
    const secret = f.source === 'generate' ? { generate: true }
      : f.source === 'paste' ? { privateKey: f.privateKey, passphrase: f.passphrase }
      : f.passphrase ? { passphrase: f.passphrase } : {};
    const saved = await api(`/api/ssh/keys/${encodeURIComponent(id)}`, { method: 'PUT', body: { label: f.label.trim() || id, access: f.access, ...secret } });
    toast(f.source === 'generate' ? `${saved.label} made: copy its public key into each server's authorized_keys` : `${saved.label} saved`);
    onSaved(saved.id);
  });
  const access = Object.keys(ACCESS).filter((a) => a !== 'owner' || isOwner.value || k?.access === 'owner');
  const sources = k ? [['keep', 'Keep'], ['paste', 'Replace'], ['generate', 'Generate']] : [['paste', 'Paste or load'], ['generate', 'Generate (Ed25519)']];
  return html`<section class="ssh-form">
    <h1>${k ? `Edit ${k.label}` : 'Add key'}</h1>
    <section class="ssh-block">
    <h2><${Icon} name="key-round" />Key details</h2>
    <div class="ssh-pair">
    ${!k && html`<${Field} label="Name" hint="Lowercase letters, digits, - and _."><input class="mono" value=${f.id} onInput=${set('id')} placeholder="deploy-ed25519" /><//>`}
    <${Field} label="Label"><input value=${f.label} onInput=${set('label')} placeholder="Deploy key (all VMs)" /><//>
    </div>
    <${Seg} label="Key" value=${f.source} options=${sources} onChange=${(v) => setF({ ...f, source: v })} />
    ${f.source === 'paste' && html`<div class="field"><span class="field-head">Private key
        <label class="btn ghost sm sql-key-file"><${Icon} name="upload" />Load a key file<input type="file" aria-label="Load a key file" onChange=${loadKey} /></label></span>
      <textarea aria-label="Private key" class="mono sql-key" rows="4" spellcheck="false" value=${f.privateKey} onInput=${set('privateKey')} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
      <span class="field-hint">The key file's text (id_ed25519, id_rsa, ...), not the .pub one. Never shown again.</span></div>`}
    ${f.source !== 'generate' && html`<${Field} label="Passphrase" hint=${k?.hasPassphrase && f.source === 'keep' ? 'Saved. Leave empty to keep it.' : 'Only if the key has one.'}>
      <input type="password" class="mono" autocomplete="new-password" value=${f.passphrase} onInput=${set('passphrase')} placeholder=${k?.hasPassphrase && f.source === 'keep' ? '••••••••' : ''} /><//>`}
    ${f.source === 'generate' && html`<span class="small dim">Dalang makes a new ed25519 key${k ? ', replacing this one for every host on it' : ''}. Put its public key
      (shown after saving) in <span class="mono">~/.ssh/authorized_keys</span> on each server.</span>`}
    <${Field} label="Who may see and pick it"><select value=${f.access} onChange=${set('access')}>
      ${access.map((a) => html`<option value=${a}>${ACCESS[a]}</option>`)}</select><//>
    </section>
    <div class="ssh-actions">
      ${onCancel && html`<button class="btn ghost" onClick=${onCancel}>Cancel</button>`}
      <${AsyncButton} class="btn primary" onClick=${save}>Save key<//>
    </div>
  </section>`;
}

function HostLog({ id }) {
  const [container, near] = useNear();
  const [log, setLog] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [max, setMax] = useState(LOG_PAGE);
  const load = async () => {
    setError('');
    try { setLog(await api(`${path(id)}/log`)); }
    catch (e) { setError(e.message); }
  };
  useEffect(() => { if (near) load(); }, [id, near]);
  const needle = query.trim().toLowerCase();
  const hits = log?.filter((row) => !needle || `${row.command} ${row.who} ${row.error ?? ''}`.toLowerCase().includes(needle)) ?? [];
  return html`<section ref=${container} class="ssh-block">
    <div class="ssh-log-tools">
      <h2>Agent commands ${log && html`<span class="dim small">${hits.length}</span>`}</h2>
      <div class="row">
        ${!!log?.length && html`<input type="search" value=${query} onInput=${(e) => { setQuery(e.currentTarget.value); setMax(LOG_PAGE); }}
          placeholder="Filter commands" aria-label="Filter commands" />`}
        <button class="icon-btn" aria-label="Refresh commands" title="Refresh commands" onClick=${load}><${Icon} name="refresh-cw" /></button>
      </div>
    </div>
    ${error && html`<div class="form-error" role="alert">${error}</div>`}
    ${!log ? !error && html`<${Skeleton} kind="log" rows=${3} label="Loading command history" />`
      : !hits.length ? html`<p class="dim">${log.length ? 'No matching commands.' : 'No agent commands recorded yet.'}</p>`
      : html`<div class="ssh-log">
        ${hits.slice(0, max).map((e, i) => {
          const success = e.ok && e.exitCode === 0;
          return html`<div class="ssh-log-row" key=${i}>
            <span class=${success ? 'ok-text' : 'form-error'}><${Icon} name=${success ? 'circle-check' : 'circle-alert'} /></span>
            <div><code>${e.sudo ? 'sudo ' : ''}${e.command}</code>
              <div class="dim small">${e.who || 'An agent'} · <time title=${new Date(e.at).toLocaleString()}>${ago(e.at)}</time>${e.ok && ` · ${e.ms} ms`}</div>
              ${!e.ok && html`<div class="form-error">${e.error}</div>`}
            </div>
            <span class=${cx('small mono', success ? 'dim' : 'form-error')}>${e.ok ? e.exitCode == null ? 'Cut off' : `exit ${e.exitCode}` : 'Failed'}</span>
          </div>`;
        })}
        ${hits.length > max && html`<${More} key=${max} onMore=${() => setMax(max + LOG_PAGE)}>Show ${Math.min(LOG_PAGE, hits.length - max)} more<//>`}
      </div>`}
  </section>`;
}

function DetailHeader({ item, kind, onEdit, onRemove }) {
  const host = kind === 'host';
  const remove = guarded(async () => {
    if (!await confirmDialog({
      title: `Remove ${item.label}?`, danger: true, confirmText: 'Remove',
      message: host ? 'Agents lose access immediately. The saved login and command history will be deleted.' : 'The private key will be deleted from Dalang.',
    })) return;
    await api(host ? path(item.id) : `/api/ssh/keys/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    await onRemove();
  });
  return html`<header class="ssh-title">
    <div>
      <h1>${item.label}</h1>
      <div class="dim mono small">${host ? `${item.user}@${item.host}:${item.port}` : item.id}</div>
    </div>
    <div class="row">
      <button class="btn" onClick=${onEdit}><${Icon} name="pencil" />Edit ${kind}</button>
      <button class="icon-btn danger" aria-label=${`Remove ${kind}`} title=${`Remove ${kind}`} onClick=${remove}><${Icon} name="trash-2" /></button>
    </div>
  </header>`;
}

function HostOverview({ item: h, keys, onEdit, onRemove, openKey }) {
  const key = keys.find((k) => k.id === h.keyId);
  return html`
    <${DetailHeader} item=${h} kind="host" onEdit=${onEdit} onRemove=${onRemove} />
    <section class="ssh-overview">
      <div class="ssh-trust">
        <span class=${h.hostKey ? 'ok-text' : 'ssh-caution'}><${Icon} name=${h.hostKey ? 'shield-check' : 'shield-alert'} />
          ${h.hostKey ? 'Trusted server key' : 'Server key not trusted'}</span>
        ${h.hostKey ? html`<code>${h.hostKey}</code>` : html`<span>Edit this host, test the connection and save before agents can use it.</span>`}
      </div>
      <dl class="ssh-facts">
        <div><dt>Authentication</dt><dd>${h.auth !== 'key' ? 'Password' : key
          ? html`<button class="ssh-link" onClick=${() => openKey(key.id)}><${Icon} name="key-round" />${key.label}</button>`
          : h.keyId || 'Private key'}</dd></div>
        <div><dt>Access</dt><dd>${ACCESS[h.access]}</dd></div>
        <div><dt>Agent commands</dt><dd>${AGENT[h.agent]}</dd></div>
      </dl>
    </section>
    ${h.note && html`<div class="ssh-note"><strong>Note for agents</strong><p class="dim">${h.note}</p></div>`}
    <${HostLog} key=${h.id} id=${h.id} />`;
}

function KeyOverview({ item: k, onEdit, onRemove, openHost }) {
  return html`
    <${DetailHeader} item=${k} kind="key" onEdit=${onEdit} onRemove=${onRemove} />
    <section class="ssh-overview">
      <div class="ssh-trust"><span><${Icon} name="key-round" />Fingerprint</span><code>${k.fingerprint}</code></div>
      <dl class="ssh-facts">
        <div><dt>Access</dt><dd>${ACCESS[k.access]}</dd></div>
        <div><dt>Passphrase</dt><dd>${k.hasPassphrase ? 'Saved' : 'None'}</dd></div>
        <div><dt>Linked hosts</dt><dd>${k.usedBy.length}</dd></div>
      </dl>
    </section>
    <section class="ssh-block">
      <div class="ssh-log-tools"><h2>Public key</h2>
        <button class="btn" onClick=${() => copy(k.publicKey, 'Public key copied')}><${Icon} name="copy" />Copy public key</button></div>
      <code class="ssh-public">${k.publicKey}</code>
      <p class="dim small">Add this public key to <code>~/.ssh/authorized_keys</code> on each server.</p>
    </section>
    <section class="ssh-block">
      <h2>Linked hosts</h2>
      ${k.usedBy.length ? html`<div class="row wrap">${k.usedBy.map((id) => html`<button class="btn" key=${id} onClick=${() => openHost(id)}>
        <${Icon} name="terminal" />${id}<${Icon} name="chevron-right" /></button>`)}</div>`
        : html`<p class="dim">No hosts use this key yet.</p>`}
      <p class="dim small">Replacing this key changes the login for every linked host.</p>
    </section>`;
}

function Directory({ items, kind, selected, onSelect, query, onSearch }) {
  const hosts = kind === 'host';
  const needle = query.trim().toLowerCase();
  const hits = items.filter((item) => [item.id, item.label, item.note, item.host, item.user, item.fingerprint]
    .some((v) => v?.toLowerCase().includes(needle)));
  const label = `Find a ${kind}`;
  return html`<nav class="ssh-directory" aria-label=${hosts ? 'SSH hosts' : 'SSH keys'}>
    <label class="ssh-find"><${Icon} name="search" />
      <input type="search" value=${query} onInput=${(e) => onSearch(e.currentTarget.value)} placeholder=${label} aria-label=${label} />
    </label>
    <div class="ssh-list">
      ${hits.map((item) => html`<button key=${item.id} class="ssh-item" aria-current=${selected === item.id ? 'true' : undefined} onClick=${() => onSelect(item.id)}>
        <span class="ssh-item-top"><strong>${item.label}</strong>
          ${hosts && html`<span class=${cx('ssh-mode', item.agent)}>${MODE[item.agent]}</span>`}
        </span>
        <span class="ssh-item-id"><${Icon} name=${hosts ? 'terminal' : 'key-round'} class="tiny" /><span>${item.id}</span>
          ${hosts && !item.hostKey && html`<span class="ssh-caution" title="Server key not trusted" aria-label="Server key not trusted"><${Icon} name="triangle-alert" /></span>`}
        </span>
      </button>`)}
      ${!hits.length && html`<div class="ssh-no-results"><p role="status">No matching ${kind}s</p>
        <button class="btn ghost" onClick=${() => onSearch('')}>Clear search</button></div>`}
    </div>
  </nav>`;
}

const initial = { id: null, query: '', editing: false, adding: false, detail: false };

export function SshHostsView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('host');
  const [views, setViews] = useState({ host: initial, key: initial });
  const load = async () => {
    setError('');
    try {
      const [host, key] = await Promise.all([api('/api/ssh/hosts'), api('/api/ssh/keys')]);
      setData({ host, key });
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);
  const update = (kind, patch) => setViews((prev) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }));
  const open = (kind, id) => {
    if (!data[kind].some((item) => item.id === id)) return toast('This entry is no longer available.', 'err');
    update(kind, { ...initial, id, detail: true });
    setTab(kind);
  };
  const panel = (kind) => {
    const hosts = kind === 'host';
    const state = views[kind];
    const items = data[kind];
    const item = state.adding ? null : items.find((entry) => entry.id === state.id) ?? items[0];
    const edit = state.editing || !item;
    const select = (id) => update(kind, { id, detail: true, editing: false, adding: false });
    const cancel = () => update(kind, { editing: false, adding: false });
    const saved = async (id) => {
      await load();
      update(kind, { ...initial, id, detail: true });
    };
    const removed = async () => { await load(); update(kind, initial); };
    const options = { taken: items.map((entry) => entry.id), onSaved: saved, onCancel: items.length ? cancel : null };
    const summary = { item, onEdit: () => update(kind, { editing: true, detail: true }), onRemove: removed };
    return html`<div key=${kind} hidden=${tab !== kind} class=${cx('ssh-workspace', !items.length && 'single', state.detail && 'detail-open')}>
      ${items.length > 0 && html`<${Directory} items=${items} kind=${kind} selected=${item?.id} onSelect=${select}
        query=${state.query} onSearch=${(query) => update(kind, { query })} />`}
      <article class="ssh-detail" key=${`${edit ? 'edit' : 'show'}:${item?.id ?? ''}`}>
        ${items.length > 0 && html`<button class="btn ghost ssh-back" onClick=${() => update(kind, { detail: false, editing: false, adding: false })}>
          <${Icon} name="chevron-left" />All ${kind}s</button>`}
        ${edit ? hosts
          ? html`<${HostForm} ...${options} h=${item} keys=${data.key} onKeys=${() => setTab('key')} />`
          : html`<${KeyForm} ...${options} k=${item} />`
          : hosts
            ? html`<${HostOverview} ...${summary} keys=${data.key} openKey=${(id) => open('key', id)} />`
            : html`<${KeyOverview} ...${summary} openHost=${(id) => open('host', id)} />`}
      </article>
    </div>`;
  };
  return html`<main class="main ssh-page">
    <header class="chat-head">
      <button class="icon-btn sidebar-toggle" aria-label="Show sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>
      <div class="crumbs"><span class="crumb-title">SSH hosts</span></div>
      <div class="spacer"></div>
      ${data && !!data[tab].length && !views[tab].adding && html`<button class="btn primary" onClick=${() => update(tab, { adding: true, detail: true, editing: true })}>
        <${Icon} name="plus" />Add ${tab}</button>`}
    </header>
    ${error && html`<div class="ssh-error row wrap"><span class="form-error" role="alert">${error}</span>
      <button class="btn" onClick=${load}>Retry</button></div>`}
    ${!data ? !error && html`<${Skeleton} kind="hosts" rows=${6} label="Loading SSH hosts" />` : html`
      <div class="ssh-toolbar">
        <${Seg} label="SSH resources" value=${tab} onChange=${setTab} options=${[
          ['host', `Hosts · ${data.host.length}`, 'terminal'], ['key', `Keys · ${data.key.length}`, 'key-round'],
        ]} />
        <details class="ssh-help">
          <summary><${Icon} name="shield-check" />Agent access</summary>
          <p>Agents see the host name, label and note. Dalang keeps the login private and redacts credentials from command output.
            Chats need <code>MCP_INJECT=1</code> for <code>ssh_list_hosts</code> and <code>ssh_exec</code>.</p>
        </details>
      </div>
      ${['host', 'key'].map((kind) => (tab === kind || views[kind].editing || !data[kind].length) && panel(kind))}
    `}
  </main>`;
}
