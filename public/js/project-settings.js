// Edit a snapshot. Send only changed settings so a rename never writes back old permissions.
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { signal } from '../vendor/signals.js';
import { html } from './lib.js';
import { api } from './api.js';
import { guarded, isOwner, loadProjects, me, projects, toast } from './store.js';
import { AsyncButton, Field, Icon, Modal, Seg } from './ui.js';
import { Skeleton } from './loading.js';
import { projectGlyph, projectMark } from './project-rail.js';

async function previewIcon(file) {
  if (!/\.ico$/i.test(file.name)) throw new Error('Choose a file with the .ico extension.');
  if (file.size > 512 * 1024) throw new Error('Choose an icon no larger than 512 KB.');
  const header = new DataView(await file.slice(0, 6).arrayBuffer());
  if (header.byteLength < 6 || header.getUint32(0, true) !== 65536 || !header.getUint16(4, true)) {
    throw new Error('This file is not a valid ICO image.');
  }
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read this icon. Try another file.'));
    reader.readAsDataURL(file.slice(0, file.size, 'image/x-icon'));
  });
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { throw new Error('Could not display this icon. Try another .ico file.'); }
  return url;
}
const editing = signal(null);
const close = () => { editing.value = null; };
me.subscribe(close);
export const openProjectSettings = p => { editing.value = p; };

function Settings({ p }) {
  const [name, setName] = useState(p.name);
  const input = useRef(null);
  // null keeps the saved version, an empty string restores initials, a data URL previews a replacement.
  const [preview, setPreview] = useState(null);
  const [reading, setReading] = useState(false);
  const [iconError, setIconError] = useState('');
  const hasIcon = preview === null ? p.icon?.startsWith('ico-') : !!preview;
  const chooseIcon = async e => {
    const file = e.currentTarget.files[0];
    e.currentTarget.value = '';
    if (!file) return;
    setReading(true);
    setIconError('');
    try { setPreview(await previewIcon(file)); }
    catch (err) { setIconError(err.message); }
    finally { setReading(false); }
  };
  const [sandbox, setSandbox] = useState(p.sandbox);
  const [access, setAccess] = useState(p.access);
  const [members, setMembers] = useState(new Set(p.members));
  const [users, setUsers] = useState(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const restricted = access === 'owner';
  useEffect(() => {
    if (!restricted || users || failed) return;
    const controller = new AbortController();
    api('/api/users', { signal: controller.signal }).then(setUsers, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [restricted, users, failed]);

  // The owner is implicit. A panel user must keep their own access.
  const self = users?.find(u => u.name === me.value?.name);
  const selected = new Set(members);
  if (self) selected.add(self.id);
  const toggle = id => {
    const next = new Set(members);
    if (!next.delete(id)) next.add(id);
    setMembers(next);
  };
  const patch = {};
  if (name.trim() !== p.name) patch.name = name.trim();
  if (preview !== null && (preview || p.icon)) patch.icon = preview.slice(preview.indexOf(',') + 1);
  if (sandbox !== p.sandbox && isOwner.value) patch.sandbox = sandbox;
  if (access !== p.access) patch.access = access;
  const previous = p.members || [];
  if (restricted && (patch.access || selected.size !== previous.length || previous.some(id => !selected.has(id)))) {
    patch.members = [...selected];
  }
  const ready = name.trim() && Object.keys(patch).length && (!patch.members || (users && (isOwner.value || self)));
  const accessHint = !restricted ? 'Everyone signed in to Dalang can open this project.'
    : !users ? 'The owner always has access.'
    : !selected.size ? 'Only the owner can open this project.'
    : `The owner and ${selected.size} selected ${selected.size === 1 ? 'user' : 'users'} can open this project.`;
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const saved = await api(`/api/projects/${p.id}`, { method: 'PATCH', body: patch });
      if (editing.peek() !== p) return;
      projects.value = projects.peek().map(project => project.id === p.id ? saved : project);
      close();
      toast('Project settings saved');
      void guarded(loadProjects)();
    } catch (e) { setError(e.message); setBusy(false); }
  };
  return html`<div class="dialog-body">
    <div class="dialog-head"><h2>Project settings</h2>
      <button class="icon-btn" aria-label="Close" onClick=${close}><${Icon} name="x" /></button></div>
    <fieldset disabled=${busy} class="project-fields">
      <div class="project-identity">
        <span class=${projectMark(p.id)} aria-hidden="true">
          ${preview ? html`<img src=${preview} alt="" draggable="false" />` : projectGlyph({ id: p.id, name, icon: preview ?? p.icon })}
        </span>
        <${Field} label="Project name"><input value=${name} maxLength="160" onInput=${e => setName(e.currentTarget.value)} /><//>
      </div>
      <div class="project-folder" title="Project folder (read-only)"><${Icon} name="folder" />
        <code>${p.path}</code><span>Fixed path</span></div>
      <div class="project-setting">
        <span class="field-label">Project icon</span>
        <div class="project-upload">
          <input hidden type="file" ref=${input} accept=".ico" aria-label="Project icon file" onChange=${chooseIcon} />
          <button class="btn" disabled=${reading} onClick=${() => input.current.click()}>
            <${Icon} name="upload" />${hasIcon ? 'Replace icon' : 'Upload icon'}</button>
          ${hasIcon && html`<button class="btn ghost" disabled=${reading} onClick=${() => { setPreview(''); setIconError(''); }}>Use initials</button>`}
          <span class="dim small">.ico · up to 512 KB</span>
        </div>
        ${iconError && html`<span role="alert" class="form-error">${iconError}</span>`}
      </div>
      <div class="project-setting">
        <${Field} label="Sandbox"><select value=${sandbox} disabled=${!isOwner.value} onChange=${e => setSandbox(e.currentTarget.value)}>
          <option value="read-only">Read only</option>
          <option value="workspace-write">Workspace write</option>
          <option value="danger-full-access">Full access</option>
        </select><//>
        ${sandbox === 'danger-full-access' ? html`<div class="dialog-warning"><${Icon} name="shield-alert" />Full access lets the agent change files outside the project folder.</div>`
          : html`<span class="dim small">${sandbox === 'read-only' ? 'The agent can read files without editing them.' : 'The agent can edit files in the project folder.'}</span>`}
        ${!isOwner.value ? html`<span class="dim small">Only the owner can change the sandbox.</span>`
          : patch.sandbox && html`<span class="dim small">Applies to the next agent turn. Running turns keep their current sandbox.</span>`}
      </div>
      <div class="project-setting project-access">
        <span class="field-label">Who can open this project?</span>
        <${Seg} label="Project access" value=${access} onChange=${setAccess} options=${[['all', 'Everyone'], ['owner', 'Selected users']]} />
        <span class="dim small" aria-live="polite">${accessHint}</span>
        ${restricted && html`<div class="member-list" role="group" aria-label="Users">
          ${failed ? html`<div class="row"><span role="alert">Could not load users.</span><button class="btn sm" onClick=${() => setFailed(false)}>Try again</button></div>`
            : !users ? html`<${Skeleton} kind="projectMembers" rows=${3} label="Loading users" />`
            : !users.length ? html`<div class="dim small">Only the owner has access. Add users in Settings → Users.</div>`
            : users.map(u => html`<label key=${u.id} class="row member">
              <input type="checkbox" disabled=${u === self} checked=${selected.has(u.id)} onChange=${() => toggle(u.id)} />
              <span class="member-info"><span class="member-name">${u.name}${u === self ? ' (you)' : ''}</span>
                ${u.email && html`<span class="dim small">${u.email}</span>`}</span></label>`)}
        </div>`}
      </div>
    </fieldset>
    ${error && html`<div class="form-error" role="alert">${error}</div>`}
    <div class="row end"><button class="btn" onClick=${close}>Cancel</button>
      <${AsyncButton} class="btn primary" icon="check" disabled=${reading || !ready} onClick=${save}>Save changes<//></div>
  </div>`;
}

export function ProjectSettingsModal() {
  const p = editing.value;
  return html`<${Modal} open=${!!p} label="Project settings" class="dialog project-settings" onClose=${close}>
    ${p && html`<${Settings} key=${p.id} p=${p} />`}<//>`;
}
