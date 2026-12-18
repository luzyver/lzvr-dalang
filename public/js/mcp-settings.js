import { Skeleton } from './loading.js';
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Field, Icon, Seg, Switch } from './ui.js';
import { guarded, isOwner, openSettings, projects, refreshWorkspaceApprovals, route, toast } from './store.js';
import { copyText } from './code.js';
import { DatabaseReadChoice, ProjectChoices } from './workspace-connect.js';
import { connectClickUp } from './clickup-connect.js';

/**
 * Your own ClickUp connection, workspace and time zone, for the ClickUp tools on /mcp (chat, tasks, time, Docs): every user connects their
 * own, and their turns read as their ClickUp user. Read-only unless the owner allows sending (for everyone).
 */
function ClickUpCard() {
  const [s, setS] = useState(null);
  const [apiKey, setApiKey] = useState('');
  const [result, setResult] = useState(null);
  const load = (v) => { setS(v); setResult(null); };
  useEffect(() => { api('/api/settings/clickup').then(load).catch((e) => toast(e.message, 'err')); }, []);
  const set = (k) => (e) => setS({ ...s, [k]: e.currentTarget.value });
  // Only the owner may say whether sending is allowed.
  const save = guarded(async () => {
    const trimmedKey = apiKey.trim();
    load(await api('/api/settings/clickup', { method: 'PUT', body: { workspaceId: s.workspaceId, timeZone: s.timeZone, ...(trimmedKey && { apiKey: trimmedKey }), ...(isOwner.value && { send: s.send }) } }));
    setApiKey('');
    toast('ClickUp settings saved');
  });
  const connect = guarded(connectClickUp);
  const disconnect = guarded(async () => {
    if (!await confirmDialog({ title: 'Disconnect ClickUp?', message: 'Doc content search and native chat attachments require this connection. ClickUp keeps the access until you also remove the app there (ClickUp → Settings → Apps).', confirmText: 'Disconnect', danger: true })) return;
    const v = await api('/api/settings/clickup/oauth', { method: 'DELETE' });
    load(v);
    setResult(null);
    toast('ClickUp disconnected');
  });
  const test = async () => {
    try { setResult({ ok: true, ...(await api('/api/settings/clickup/test', { method: 'POST' })) }); }
    catch (e) { setResult({ ok: false, error: e.message }); }
  };
  if (s == null) return html`<${Skeleton} kind="form" rows=${3} label="Loading settings" />`;
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return html`<section class="form-section">
    <header><h2>API access</h2><p>Use your personal key for tasks, messages, time tracking and Docs.</p></header>
    <div class="form-controls">
    <${Field} label="Personal API key" hint="Find your key in ClickUp → Settings → Apps.">
      <input type="password" autocomplete="new-password" placeholder=${s.hasApiKey ? 'Key saved' : 'pk_…'} value=${apiKey} onInput=${(e) => setApiKey(e.currentTarget.value)} /><//>
    ${s.hasApiKey && html`<div class="row wrap">
      <${AsyncButton} class="btn sm" onClick=${test}>Test API key<//>
      <${AsyncButton} class="btn ghost sm" onClick=${guarded(async () => {
        load(await api('/api/settings/clickup/key', { method: 'DELETE' }));
        setApiKey('');
      })}>Remove API key<//></div>`}
    ${result && (result.ok
      ? html`<p class="small"><${Icon} name="circle-check" /> Connected as <strong>${result.user.username || result.user.email}</strong>,
          workspace ${result.workspaces.map((w) => `${w.name || 'unnamed'} (${w.id})`).join(', ')}.
          Time zone ${result.time_zone}.</p>`
      : html`<div class="form-error" role="alert">${result.error}</div>`)}
    </div>
  </section>
  <section class="form-section">
    <header><h2>Workspace defaults</h2><p>Choose the workspace and time zone for your messages.</p></header>
    <div class="field-pair">
    <${Field} label="Default workspace ID" hint="Optional for a single workspace.">
      <input class="mono" inputmode="numeric" value=${s.workspaceId} onInput=${set('workspaceId')} placeholder="the connected workspace" /><//>
    <${Field} label="Time zone" hint="Leave blank to use your profile time zone.">
      <input list="clickup-zones" value=${s.timeZone} onInput=${set('timeZone')} placeholder="Asia/Jakarta" /><//>
    <datalist id="clickup-zones">${zones.map((z) => html`<option value=${z} />`)}</datalist>
    </div>
  </section>
  <section class="form-section">
    <header><h2>Write access</h2><p>This setting applies to all users.</p></header>
    ${isOwner.value
      ? html`<label class="check small"><input type="checkbox" checked=${s.send} onChange=${(e) => setS({ ...s, send: e.currentTarget.checked })} />
          <span>Allow messages and edits to tasks, comments, time entries and Docs. Each action requires approval from the user who requested it.</span></label>`
      : html`<span class="dim small">${s.send
          ? 'Sending and changes are allowed by the owner: a chat can ask to send ClickUp messages and to change tasks, comments, time entries and Docs as you; each one waits for your approval.'
          : 'Sending is not allowed by the owner: the tools only read.'}</span>`}
  </section>
  <div class="form-actions"><${AsyncButton} class="btn primary" onClick=${save}>Save changes<//></div>
  <section class="form-section">
    <header><h2>ClickUp MCP</h2><p>Connect the same account to search Docs and attach files to chat messages.</p></header>
    <div class="row wrap">
      ${s.connected
        ? html`<span class="small"><${Icon} name="circle-check" /> MCP connected</span>
            <button class="btn ghost danger sm" onClick=${disconnect}><${Icon} name="trash-2" />Disconnect</button>`
        : html`<${AsyncButton} class="btn primary sm" icon="external-link" onClick=${connect}>Connect ClickUp MCP<//>
            <span class="dim small">Opens ClickUp's sign-in, where you choose the workspace to allow.</span>`}
    </div>
  </section>`;
}

/** Starting points for "Add"; every field stays editable. */
const TEMPLATES = [
  { name: 'context7', label: 'Context7', url: 'https://mcp.context7.com/mcp',
    note: 'Up-to-date library docs. The API key (context7.com) is optional and raises the rate limit.' },
  { name: 'playwright', label: 'Playwright', command: 'npx', args: ['-y', '@playwright/mcp@latest', '--headless', '--isolated'],
    note: 'A headless browser the agent drives. Needs a browser on this machine (npx playwright install chromium).' },
  { name: 'sentry', label: 'Sentry', command: 'npx', args: ['-y', '@sentry/mcp-server@latest'], env: ['SENTRY_ACCESS_TOKEN='],
    note: 'Errors and issues from Sentry. Needs a Sentry user auth token.' },
  { name: '', label: 'Custom', url: '' },
];

const path = (name) => `/api/settings/mcp-servers/${encodeURIComponent(name)}`;

/** Add a server (from `template`) or edit the saved one `s`. `onSaved(name)` once it is saved. */
function ServerForm({ s, template, taken, onSaved, onCancel }) {
  const t = s ? { ...s, env: s.envKeys } : template;
  const [f, setF] = useState({
    name: t.name || '', kind: t.command ? 'stdio' : 'http', url: t.url || '', token: '', command: t.command || '',
    args: (t.args || []).join('\n'), env: (t.env || []).join('\n'), allUsers: s ? s.allUsers : false,
  });
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const save = guarded(async () => {
    const name = f.name.trim();
    if (!s && taken.includes(name)) throw new Error(`there already is a server named ${name}`);
    // "KEY=value" sets a value; a bare "KEY" keeps the saved one.
    const env = Object.fromEntries(f.env.split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => (l.includes('=') ? [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1)] : [l, null])));
    const common = { enabled: s ? s.enabled : true, allUsers: f.allUsers };
    await api(path(name), { method: 'PUT', body: f.kind === 'http'
      ? { ...common, url: f.url, ...(f.token.trim() && { token: f.token }) }
      : { ...common, command: f.command, args: f.args.split('\n').map((a) => a.trim()).filter(Boolean), env } });
    toast(`${name} saved`);
    onSaved(name);
  });
  return html`<section class="form-section">
    <header><h2>${s ? 'Connection' : template.name ? `Add ${template.label}` : 'Add a server'}</h2>
      ${template?.note && html`<p>${template.note}</p>`}</header>
    <div class="form-controls">
    ${!s && html`<${Field} label="Name" hint="Lowercase letters, digits, - and _. The agent sees its tools as mcp__name.">
      <input class="mono" value=${f.name} onInput=${set('name')} placeholder="context7" /><//>`}
    <${Seg} small label="Transport" value=${f.kind} options=${[['http', 'HTTP'], ['stdio', 'Command (stdio)']]} onChange=${(v) => setF({ ...f, kind: v })} />
    ${f.kind === 'http' ? html`
      <${Field} label="URL"><input class="mono" value=${f.url} onInput=${set('url')} placeholder="https://example.com/mcp" /><//>
      <${Field} label="Bearer token" hint=${s?.tokenHint ? `Saved (${s.tokenHint}). Leave empty to keep it.` : 'Optional. Sent as Authorization: Bearer ...'}>
        <input type="password" class="mono" autocomplete="off" value=${f.token} onInput=${set('token')} placeholder=${s?.tokenHint ? '••••••••' : ''} /><//>`
    : html`
      <${Field} label="Command" hint="Started on this machine by the CLI, for every turn that gets the server.">
        <input class="mono" value=${f.command} onInput=${set('command')} placeholder="npx" /><//>
      <${Field} label="Arguments" hint="One per line.">
        <textarea class="mono" rows="3" value=${f.args} onInput=${set('args')}></textarea><//>
      <${Field} label="Environment" hint="KEY=value, one per line. Saved values are never shown: a line with only the name keeps it.">
        <textarea class="mono" rows="2" value=${f.env} onInput=${set('env')} placeholder="API_KEY=..."></textarea><//>`}
    <label class="check small"><input type="checkbox" checked=${f.allUsers} onChange=${(e) => setF({ ...f, allUsers: e.currentTarget.checked })} />
      All users: their chats get it too, with these credentials</label>
    <div class="row wrap">
      <${AsyncButton} class="btn primary sm" onClick=${save}>Save<//>
      ${onCancel && html`<button class="btn ghost sm" onClick=${onCancel}>Cancel</button>`}
    </div>
    </div>
  </section>`;
}

/** One saved server's tab: on or off, remove, and its settings. */
function ServerTab({ s, onChange, onRemoved }) {
  // Saves the server back as it is, on or off (a null env value keeps the saved one).
  const toggle = guarded(async (enabled) => {
    const kind = s.url ? { url: s.url } : { command: s.command, args: s.args, env: Object.fromEntries(s.envKeys.map((k) => [k, null])) };
    await api(path(s.name), { method: 'PUT', body: { enabled, allUsers: s.allUsers, ...kind } });
    onChange();
  });
  const remove = guarded(async () => {
    if (!await confirmDialog({ title: `Remove ${s.name}?`, message: 'Chats stop getting its tools from their next turn.', confirmText: 'Remove', danger: true })) return;
    await api(path(s.name), { method: 'DELETE' });
    onRemoved();
  });
  return html`
    <div class="setting-row">
      <div><strong class="mono">${s.name}</strong>
        <div class="dim small">${s.enabled ? 'On: given to' : 'Off. When on, given to'} ${s.allUsers ? 'every user\'s turns' : 'your turns only'}, its tools as <span class="mono">mcp__${s.name}</span>.</div></div>
      <div class="row">
        <${Switch} title=${s.enabled ? 'On' : 'Off'} checked=${s.enabled} onChange=${toggle} />
        <button class="icon-btn" aria-label=${`Remove ${s.name}`} title="Remove" onClick=${remove}><${Icon} name="trash-2" /></button>
      </div>
    </div>
    <${ServerForm} key=${s.name} s=${s} onSaved=${onChange} />`;
}

/** "+ Add": pick a template, then fill it in. */
function AddTab({ list, onSaved }) {
  const [template, setTemplate] = useState(null);
  if (template) return html`<${ServerForm} key=${template.label} template=${template} taken=${list.map((s) => s.name)} onSaved=${onSaved} onCancel=${() => setTemplate(null)} />`;
  return html`<section class="form-section">
    <header><h2>Add a server</h2>
      <p>Tools are pre-approved for Codex and Claude Code from the next turn, including in read-only projects.</p></header>
    <div class="field-pair">
      ${TEMPLATES.filter((t) => !t.name || !list.some((s) => s.name === t.name)).map((t) => html`
        <button class="btn sm" title=${t.note} onClick=${() => setTemplate(t)}><${Icon} name="plus" />${t.label}</button>`)}
    </div>
  </section>`;
}

function WorkspaceTokenForm({ status, onConnect }) {
  const [token, setToken] = useState('');
  const [write, setWrite] = useState(false);
  const [checking, setChecking] = useState(false);
  const secureHint = 'Open Dalang over HTTPS or localhost to connect a Valid Workspace token.';
  if (!window.isSecureContext) return html`<span class="small" role="status">${secureHint}</span>`;
  const connect = guarded(async () => {
    if (!window.isSecureContext) throw new Error(secureHint);
    setChecking(true);
    try {
      await onConnect(token.trim(), status.send && write);
      setToken('');
      setWrite(false);
    } finally { setChecking(false); }
  });
  return html`
    <${Field} label="Valid Workspace token" hint=${status.connected
      ? 'A verified token will replace your current connection.'
      : 'Dalang checks the token before saving it. Access is read-only by default.'}>
      <input type="password" autocomplete="new-password" spellcheck="false" placeholder="vwb_…" disabled=${checking}
        value=${token} onInput=${e => setToken(e.currentTarget.value)} /><//>
    ${status.send && html`<label class="check small"><input type="checkbox" checked=${write} disabled=${checking}
      onChange=${e => setWrite(e.currentTarget.checked)} /> Request write access</label>`}
    <div class="row wrap">
      <${AsyncButton} class="btn sm" disabled=${!token.trim()} busyText="Checking token…" onClick=${connect}>Connect token<//>
    </div>`;
}

function jumpToWorkspace(id) {
  const heading = document.getElementById(id);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}

function ValidWorkspaceCard({ onPersonal }) {
  const path = '/api/settings/valid-workspace';
  const [status, setStatus] = useState(null);
  useEffect(() => { onPersonal(!!status?.connected && !status.viaToken); }, [status]);
  const [method, setMethod] = useState('oauth');
  useEffect(() => { api(path).then(s => {
    setMethod(s.viaToken ? 'token' : 'oauth');
    setStatus(s);
  }).catch(e => toast(e.message, 'err')); }, []);
  const connectToken = async (token, write) => {
    setStatus(await api(path + '/token', { method: 'POST', body: { token, write } }));
    toast('Valid Workspace token connected');
  };
  const connect = (write) => guarded(async () => {
    const { url } = await api(path + '/oauth/start', { method: 'POST', body: { write } });
    location.href = url;
  });
  const disconnect = guarded(async () => {
    if (!await confirmDialog({ title: 'Disconnect Valid Workspace?', message: 'Dalang will remove your personal connection and automation rules.', confirmText: 'Disconnect' })) return;
    setStatus(await api(path, { method: 'DELETE' }));
  });
  const toggle = guarded(async () => {
    const send = !status.send;
    if (!await confirmDialog({
      title: send ? 'Allow write access for everyone?' : 'Disable write access for everyone?',
      message: send
        ? 'Each user must authorize write access. Each change will wait for approval from the user who requested it.'
        : 'This disconnects everyone who granted write access and clears their automation rules. Pending changes cannot be approved after you disable writes.',
      confirmText: send ? 'Allow writes' : 'Disable writes',
    })) return;
    setStatus(await api(path, { method: 'PUT', body: { send } }));
  });
  return html`<section class="form-section workspace-settings-group">
    <header>
    <h2>Valid Workspace</h2>
    <p>Connect your own account at workspace.val.id. Only turns you send use this connection.</p>
    <nav class="row wrap workspace-links" aria-label="Workspace shortcuts">
      ${isOwner.value && html`<button onClick=${() => jumpToWorkspace('workspace-bot')}>Dalang bot <${Icon} name="chevron-down" /></button>`}
      <button onClick=${() => jumpToWorkspace('workspace-access')}>Project access <${Icon} name="chevron-down" /></button>
    </nav>
    </header>
    <div class="form-controls">
    ${status && html`
      <div class="row wrap">
        <span role="status">${status.reauthorize ? 'Reconnect to restore your personal connection.' : status.connected
          ? `Connected via ${status.viaToken ? 'token' : 'OAuth'} · ${status.write ? 'Read and write' : 'Read only'}` : 'Not connected'}</span>
        ${status.connected && html`<${AsyncButton} class="btn ghost sm" onClick=${disconnect}>Disconnect<//>`}
      </div>
      ${status.connected && !status.viaToken && html`<span class="small workspace-warning"><${Icon} name="circle-alert" />Reconnecting or switching accounts clears your automation rules.</span>`}
      <div class="row"><${Seg} small label="Connection method" value=${method}
        options=${[['oauth', 'OAuth'], ['token', 'Token']]} onChange=${setMethod} /></div>
      ${method === 'token' ? html`<${WorkspaceTokenForm} key=${status.send} status=${status} onConnect=${connectToken} />`
        : html`<div class="row wrap">
          <${AsyncButton} class="btn sm" onClick=${connect(false)}>${status.connected || status.reauthorize ? 'Reconnect read-only' : 'Connect read-only'}<//>
          ${status.send && html`<${AsyncButton} class="btn sm" onClick=${connect(true)}>${status.write ? 'Reconnect with write access' : 'Connect with write access'}<//>`}
        </div>`}
      <span class="dim small">${status.send
        ? 'Each change waits for your approval in the chat or in Approvals.'
        : 'The owner has disabled write access for everyone.'}</span>
      ${isOwner.value && html`<div class="row wrap">
        <${AsyncButton} class="btn ghost sm" onClick=${toggle}>${status.send ? 'Disable write access for everyone' : 'Allow write access for everyone'}<//>
      </div>`}
    `}
    </div>
  </section>`;
}

function WorkspaceBotCard() {
  const path = '/api/settings/valid-workspace/bot';
  const [status, setStatus] = useState(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { api(path).then(setStatus).catch(e => setError(e.message)); }, []);
  const update = method => guarded(async () => {
    if (!window.isSecureContext || busy) return;
    if (method === 'DELETE' && !await confirmDialog({
      title: 'Remove the Dalang bot token?',
      message: 'Pending bot replies will be cancelled. New project tasks will wait for approval. Personal connections stay connected.',
      confirmText: 'Remove token',
    })) return;
    setBusy(true);
    setError('');
    try {
      setStatus(await api(path, { method, body: method === 'PUT' ? { token: token.trim() } : undefined }));
      setToken('');
      toast(method === 'PUT' ? 'Bot token verified and saved' : 'Bot token removed');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  });
  return html`<section class="form-section workspace-settings-group" aria-label="Dalang bot">
    <header>
    <h2 id="workspace-bot" tabindex="-1">Dalang bot</h2>
    <p>Only the owner can manage this token. Automated jobs run as the requester and the bot replies in the original thread.</p>
    </header>
    <div class="form-controls">
    ${error && html`<span role="alert">${error}</span>`}
    ${status && html`
      <span role="status">${status.connected ? 'Bot token saved' : 'No bot token'}</span>
      <span class="dim small">Each user manages their own automation rules. Unmatched tasks wait for approval.</span>
      ${!window.isSecureContext ? html`<span>Open Dalang over HTTPS or localhost to manage the bot.</span>` : html`
        <${Field} label="Dalang bot token" hint="Use a dedicated Workspace bot with read and write access. You cannot view the token after saving.">
          <input type="password" autocomplete="new-password" spellcheck="false" placeholder="vwb_…" disabled=${busy}
            value=${token} onInput=${e => setToken(e.currentTarget.value)} /><//>
        <div class="row wrap">
          <${AsyncButton} class="btn primary sm" disabled=${busy || !token.trim()} busyText="Verifying…" onClick=${update('PUT')}>${status.connected ? 'Replace bot token' : 'Save bot token'}<//>
          ${status.connected && html`<${AsyncButton} class="btn ghost danger sm" disabled=${busy} onClick=${update('DELETE')}>Remove bot token<//>`}
        </div>`}
    `}
    </div>
  </section>`;
}

function WorkspaceRules({ active, disabled, personal }) {
  const path = '/api/settings/valid-workspace/inbound/rules';
  const [rules, setRules] = useState(null);
  const [project, setProject] = useState(active.project_ids[0]);
  const [stream, setStream] = useState('');
  const [allStreams, setAllStreams] = useState(false);
  const [allProjects, setAllProjects] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const choices = projects.value.filter(p => active.project_ids.includes(p.id));
  const projectLabel = p => [p.name, p.path, p.id].filter(Boolean).join(' · ');
  const selected = choices.find(p => p.id === project);
  const projectName = id => id === '*' ? 'All linked projects' : projectLabel(choices.find(p => p.id === id) || { id });
  const streamName = id => id === '*' ? 'All streams' : 'Stream · ' + id;
  useEffect(() => { api(path).then(setRules).catch(e => setError(e.message)); }, []);
  const sharing = rule => guarded(async () => {
    if (busy || disabled) return;
    const enabled = !rule.share_queries;
    if (enabled && !await confirmDialog({
      title: 'Share query results automatically?',
      message: [projectName(rule.project), streamName(rule.stream),
        'Questions and answers, including authorized SQL results, will be visible to the selected project’s members and everyone in the original thread.',
        rule.project === '*' && 'This includes projects you link later.',
        rule.stream === '*' && 'This includes all channels and direct messages accessible to the bot.',
      ].filter(Boolean).join('\n'),
      confirmText: 'Enable sharing',
    })) return;
    setBusy(true);
    setError('');
    try {
      setRules(await api(path + '/' + rule.id, { method: 'PUT', body: { enabled } }));
      toast(enabled ? 'Query sharing enabled' : 'Query sharing disabled');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  });
  const change = id => guarded(async () => {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      if (id) {
        const url = path + '/' + id;
        try {
          await api(url, { method: 'DELETE' });
        } catch (e) {
          if (e.status !== 409 || !e.detail?.confirmation) throw e;
          const rule = rules.find(r => r.id === id);
          if (!await confirmDialog({
            title: 'Remove rule and enable query sharing?',
            message: [projectName(rule.project), streamName(rule.stream),
              'A broader rule will automatically share future questions and answers, including authorized SQL results, in affected project chats and Workspace threads. Everyone with access can see them.',
              'To keep results private, cancel and stop sharing on the broader rule first.',
            ].join('\n'),
            confirmText: 'Remove and enable sharing', danger: true,
          })) return;
          await api(url, { method: 'DELETE', body: { confirmation: e.detail.confirmation } });
        }
        setRules(await api(path));
        toast('Automation rule removed');
      } else {
        setRules(await api(path, { method: 'POST', body: {
          project: allProjects ? '*' : project, stream: allStreams ? '*' : stream.trim(), revision: active.revision,
        } }));
        setStream('');
        setAllStreams(false);
        setAllProjects(false);
        toast('Automation rule saved');
      }
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  });
  return html`<section class="form-section workspace-settings-group" aria-label="My automation rules">
    <header>
    <h2>My automation rules</h2>
    <p>Rules run verified project tasks without Dalang approval. Query sharing is off by default. A stream-specific rule takes priority, then a project-specific rule.</p>
    </header>
    <div class="form-controls">
    ${error && html`<div class="form-error" role="alert">${error}</div>`}
    ${rules?.map(rule => {
      const linked = choices.find(p => p.id === rule.project);
      return html`<div key=${rule.id} class="setting-row workspace-rule">
        <div>
          <strong>${linked?.name || projectName(rule.project)}</strong>
          ${linked && html`<div class="dim small">${linked.path} · ${linked.id}</div>`}
          <div class=${cx('small', rule.stream !== '*' && 'mono')}>${streamName(rule.stream)}</div>
        </div>
        <div class="row wrap">
          <span class=${cx('small', rule.share_queries ? 'ok-text' : 'dim')}>${rule.share_queries ? 'Query sharing on' : 'Query sharing off'}</span>
          <${AsyncButton} class="btn sm" disabled=${busy || disabled} onClick=${sharing(rule)}>
            ${rule.share_queries ? 'Stop sharing' : 'Share query results'}<//>
          <${AsyncButton} class="btn ghost danger sm" disabled=${busy || disabled} onClick=${change(rule.id)}>Remove<//>
        </div>
      </div>`;
    })}
    ${!personal ? html`<span class="small">Connect your personal Workspace account via OAuth to add a rule. Read-only access is enough.</span>`
      : rules && html`
        <div class="workspace-rule-scope">
          <div>
            <label class="check"><input type="checkbox" disabled=${busy || disabled} checked=${allProjects}
              onChange=${e => setAllProjects(e.currentTarget.checked)} />All linked projects</label>
            ${allProjects ? html`<span class="dim small">Includes future linked projects. Specify one project per request when several match.</span>`
              : html`<${Field} label="Linked project" hint=${selected && [selected.path, selected.id].filter(Boolean).join(' · ')}>
                <select disabled=${busy || disabled} value=${project} onChange=${e => setProject(e.currentTarget.value)}>
                  ${choices.map(p => html`<option key=${p.id} value=${p.id}>${projectLabel(p)}</option>`)}
                </select><//>`}
          </div>
          <div>
            <label class="check"><input type="checkbox" disabled=${busy || disabled} checked=${allStreams}
              onChange=${e => setAllStreams(e.currentTarget.checked)} />All streams</label>
            ${allStreams ? html`<span class="dim small">Applies to your own requests in every channel and direct message the bot can access. Replies stay in the original thread.</span>`
              : html`<${Field} label="Workspace stream ID" hint="Paste the channel or direct message UUID. Dalang checks your access before saving.">
                <input disabled=${busy || disabled} value=${stream} spellcheck="false" onInput=${e => setStream(e.currentTarget.value)} /><//>`}
          </div>
        </div>
        <div class="row wrap">
          <${AsyncButton} class="btn sm" disabled=${busy || disabled || (!allStreams && (!stream.trim() || stream.trim() === '*')) || (!allProjects && !project)} busyText="Verifying…" onClick=${change()}>Add rule<//>
        </div>`}
    ${disabled && html`<span class="small">Save or undo your project access changes to edit rules.</span>`}
    </div>
  </section>`;
}

function WorkspaceInboundCard({ personal }) {
  const path = '/api/settings/valid-workspace/inbound';
  const [active, setActive] = useState(null);
  const [selected, setSelected] = useState([]);
  const [databaseRead, setDatabaseRead] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hint = 'Open Dalang over HTTPS or localhost to manage Workspace access.';
  const load = ({ token, ...grant }) => {
    setActive(grant);
    setSelected(grant.project_ids);
    setDatabaseRead(!!grant.database_read);
    setToken(token || '');
  };
  useEffect(() => {
    if (window.isSecureContext) api(path).then(load).catch(e => setError(e.message));
  }, []);
  const removing = active?.project_ids.some(id => !selected.includes(id));
  const dirty = removing || selected.length !== active?.project_ids.length || databaseRead !== !!active?.database_read;
  const change = method => guarded(async () => {
    const update = method === 'PUT';
    const revoke = method === 'DELETE';
    const action = revoke ? 'Revoke' : 'Replace';
    if (active.kind && (!update || removing) && !await confirmDialog({
      title: update ? 'Remove project access?' : action + ' Dalang connection?',
      confirmText: update ? 'Update access' : action, danger: true,
      message: update ? 'Removed projects will lose automation rules, pending requests and results. Approved chats continue.'
        : 'The current connection will stop working. Automation rules and pending requests will be removed. Approved chats continue.',
    })) return;
    if (!window.isSecureContext) throw new Error(hint);
    setBusy(true);
    try {
      const body = { revision: active.revision, ...(!revoke && { project_ids: selected, database_read: databaseRead }) };
      const grant = await api(path, { method, body });
      load(revoke ? await api(path) : grant);
      if (revoke) toast('Dalang connection revoked');
      if (update) toast('Workspace access updated');
      await refreshWorkspaceApprovals();
    } finally { setBusy(false); }
  });
  return html`<section class="form-section workspace-settings-group">
    <header>
    <h2 id="workspace-access" tabindex="-1">Run Dalang from Workspace</h2>
    <p>Choose which projects Workspace can reach. Project tasks wait in Approvals unless you enable automation.</p>
    </header>
    <div class="form-controls">
    ${!window.isSecureContext ? html`<span class="small" role="status">${hint}</span>`
      : error ? html`<div class="form-error" role="alert">${error}</div>`
      : !active ? html`<${Skeleton} kind="form" rows=${1} label="Loading server settings" />` : html`
      <${Field} label="MCP server URL" hint=${active.oauth_url
        ? 'Add this URL in Workspace → Settings → Outside services. Sign in to Dalang and choose projects.'
        : 'Workspace needs OAuth. Set LZVR_ORIGIN to the public HTTPS origin and disable authentication bypass.'}>
        <input class="mono" readonly value=${active.oauth_url || location.origin + '/mcp/workspace'} /><//>
      ${active.kind && html`<strong>${active.kind === 'oauth' ? 'Workspace OAuth connected' : 'Manual token active'}</strong>`}
      <span class="dim small">In Workspace → Outside services, set start_job to Change. Set query to Change only if you enable query sharing.</span>
      ${active.kind !== 'oauth' && html`<span class="dim small">Manual tokens are for other MCP clients. The Workspace Assistant uses OAuth.</span>`}
      <${ProjectChoices} projects=${projects.value} selected=${selected} disabled=${busy}
        onChange=${ids => { setSelected(ids); setToken(''); }} />
      <${DatabaseReadChoice} checked=${databaseRead} disabled=${busy}
        onChange=${value => { setDatabaseRead(value); setToken(''); }} />
      ${token && html`
        <${Field} label="Dalang MCP token" hint="Copy it now into the MCP client’s Bearer token field. You cannot view it again.">
          <input type="password" readonly autocomplete="off" value=${token} /><//>
        <div class="row wrap">
          <button class="btn primary sm" onClick=${() => copyText(token, 'Token copied')}><${Icon} name="copy" />Copy token</button>
          <button class="btn ghost sm" onClick=${() => setToken('')}>Done</button>
        </div>`}
      <div class="row wrap">
        ${active.kind && html`<${AsyncButton} class="btn primary sm" disabled=${busy || !selected.length || !dirty} onClick=${change('PUT')}>Save access<//>`}
        ${active.kind !== 'oauth' && html`<${AsyncButton} class="btn sm" disabled=${busy || !selected.length} onClick=${change('POST')}>${active.kind ? 'Replace token' : 'Create MCP token'}<//>`}
        ${active.kind && html`<${AsyncButton} class="btn ghost danger sm" disabled=${busy} onClick=${change('DELETE')}>Revoke connection<//>`}
      </div>`}
    </div>
  </section>
  ${active?.kind && html`<${WorkspaceRules} key=${active.revision + String(personal)} active=${active} disabled=${busy || dirty} personal=${personal} />`}`;
}

/** Personal connections for everyone. Only the owner manages additional servers. */
export function McpSection({ tab }) {
  const owner = isOwner.value;
  const [personal, setPersonal] = useState(false);
  const [list, setList] = useState(owner ? null : []);
  const setTab = (next) => {
    // An add or removal can finish after the user has left this tab.
    const current = route.peek();
    if (current.view === 'settings' && current.section === 'mcp' && current.tab === tab) openSettings('mcp', next);
  };
  const load = () => api('/api/settings/mcp-servers').then(setList).catch((e) => toast(e.message, 'err'));
  useEffect(() => { if (owner) load(); }, [owner]);
  if (list == null) return html`<${Skeleton} kind="form" rows=${3} label="Loading settings" />`;
  const server = list.find((s) => s.name === tab);
  const current = tab === 'clickup' || tab === 'valid.workspace' || tab === 'add' || server ? tab : 'clickup';
  const tabs = [['clickup', 'ClickUp', true], ['valid.workspace', 'Valid Workspace', true]];
  if (owner) tabs.push(...list.map((s) => [s.name, s.name, s.enabled]), ['add', 'Add', true]);
  return html`
    <p class="dim">ClickUp and Valid Workspace use your own connections.
      ${owner && ' Additional servers are yours unless you share them with all users.'}</p>
    <div class="tabs wrap" role="tablist" aria-label="MCP servers">
      ${tabs.map(([k, label, on]) => html`<button key=${k} role="tab" aria-selected=${current === k} class=${cx('tab', current === k && 'active', !on && 'off')}
        title=${on ? '' : 'Off'} onClick=${() => setTab(k)}>${k === 'add' && html`<${Icon} name="plus" />`}<span class=${cx(k !== 'clickup' && k !== 'valid.workspace' && k !== 'add' && 'mono')}>${label}</span></button>`)}
    </div>
    ${current === 'clickup' ? html`<${ClickUpCard} />`
      : current === 'valid.workspace' ? html`<${ValidWorkspaceCard} onPersonal=${setPersonal} />${owner && html`<${WorkspaceBotCard} />`}<${WorkspaceInboundCard} personal=${personal} />`
      : current === 'add' ? html`<${AddTab} list=${list} onSaved=${async (name) => { await load(); setTab(name); }} />`
      : html`<${ServerTab} key=${server.name} s=${server} onChange=${load} onRemoved=${async () => { await load(); setTab('clickup'); }} />`}`;
}
