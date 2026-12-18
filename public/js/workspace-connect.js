import { Skeleton } from './loading.js';
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { Icon, Logo } from './ui.js';
import { copyText } from './code.js';

export function ProjectChoices({ projects, selected, onChange, disabled }) {
  if (!projects.length) return html`<p class="dim small">No projects are available for this account.</p>`;
  return html`<fieldset class="workspace-projects" disabled=${disabled}>
    <legend>Allowed projects</legend>
    ${projects.length > 1 && (projects.length <= 200 ? html`
      <label class="check small">
        <input type="checkbox" checked=${projects.every(p => selected.includes(p.id))}
          onChange=${e => onChange(e.currentTarget.checked ? projects.map(p => p.id) : [])} />
        Select all projects (${projects.length})
      </label>` : html`<p class="small">Select up to 200 projects.</p>`)}
    <div>
      ${projects.map(p => html`<div class="workspace-project" key=${p.id}>
        <label class="check">
          <input type="checkbox" checked=${selected.includes(p.id)}
            onChange=${e => onChange(e.currentTarget.checked ? [...selected, p.id] : selected.filter(id => id !== p.id))} />
          <span>${p.name}<span class="dim small">${p.path}</span><span class="dim small mono">${p.id}</span></span>
        </label>
        <button type="button" class="icon-btn" title="Copy project ID"
          aria-label=${'Copy project ID for ' + p.name + ' ' + p.path + ' ' + p.id}
          onClick=${() => copyText(p.id, 'Project ID copied')}><${Icon} name="copy" /></button>
      </div>`)}
    </div>
  </fieldset>`;
}

export function DatabaseReadChoice({ checked, onChange, disabled }) {
  return html`<label class="check">
    <input type="checkbox" checked=${checked} disabled=${disabled} onChange=${e => onChange(e.currentTarget.checked)} />
    <span>Allow SQL database reads<br />
      <span class="dim small">Questions can read all your agent-enabled SQL connections across projects without further approval.</span>
    </span>
  </label>`;
}

export function WorkspaceConsent({ id }) {
  const path = '/api/settings/valid-workspace/inbound/oauth/' + id;
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState([]);
  const [databaseRead, setDatabaseRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!window.isSecureContext) {
      setError('Open Dalang over HTTPS or localhost to connect.');
      return;
    }
    setDatabaseRead(false);
    api(path).then(setData).catch(e => setError(e.message));
  }, [path]);
  const decide = async approve => {
    if (busy || !window.isSecureContext) return;
    setBusy(true);
    try {
      const body = approve ? { approve, project_ids: selected, database_read: databaseRead } : { approve };
      const { redirect } = await api(path, { method: 'POST', body });
      if (new URL(redirect).origin !== data.callback) throw new Error('Unexpected Workspace address.');
      location.replace(redirect);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return html`<main class="login-screen workspace-consent">
    <section class="login">
      <${Logo} size=${32} />
      <h1>Connect Valid Workspace</h1>
      ${error && html`<div class="form-error" role="alert">${error}</div>`}
      ${data ? html`
        <div><strong>${data.account}</strong><p class="dim">${data.callback}</p></div>
        <p>Workspace can ask questions and read results as you. Project tasks require your approval unless you enable automatic execution and bot replies for a project and stream in MCP settings.</p>
        ${data.replacing && html`<p>This replaces your current connection and removes its pending requests. Approved chats continue.</p>`}
        <${ProjectChoices} projects=${data.projects} selected=${selected} onChange=${setSelected} disabled=${busy} />
        <${DatabaseReadChoice} checked=${databaseRead} onChange=${setDatabaseRead} disabled=${busy} />
        <div class="row wrap">
          <button class="btn" disabled=${busy} onClick=${() => decide(false)}>Deny</button>
          <button class="btn primary" disabled=${busy || !selected.length} onClick=${() => decide(true)}>Allow access</button>
        </div>` : !error && html`<${Skeleton} kind="compact" rows=${3} label="Loading permissions" />`}
    </section>
  </main>`;
}
