// Memory: facts kept for later chats, apart from the chats (a deleted chat leaves its memories behind): a project's,
// for every chat of it, and each person's own preferences, for their turns in any project (only they see those).
// The chat header's button opens both: search, add, edit and remove.
// Settings → Project memory: whether each finished turn is mined for them, and with what model.
import { Skeleton } from './loading.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Empty, Field, Icon, Modal, Seg, Switch } from './ui.js';
import { guarded, toast } from './store.js';
import { dateTime } from './format.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Where a memory came from, for its card. */
function origin(m) {
  const who = m.created_by === 'agent' ? 'an agent' : m.created_by || null;
  const chat = m.source_title ? `"${m.source_title}"` : null;
  if (chat) return `from chat ${chat}${who && who !== 'an agent' ? ` (${who})` : who ? `, saved by ${who}` : ''}`;
  return who ? `added by ${who}` : '';
}

function MemoryCard({ m, base, reload }) {
  const [text, setText] = useState(null); // the text being edited, or null
  const save = guarded(async () => {
    if (!text.trim()) throw new Error('Write what to remember, or delete it');
    await api(`${base}/${m.id}`, { method: 'PATCH', body: { text } });
    setText(null);
    await reload();
  });
  const remove = guarded(async () => {
    if (!await confirmDialog({ title: 'Forget this?', message: m.text, confirmText: 'Forget', danger: true })) return;
    await api(`${base}/${m.id}`, { method: 'DELETE' });
    await reload();
  });
  return html`<div class="memory-entry">
    ${text == null
      ? html`<div class="memory-text">${m.text}</div>`
      : html`<textarea aria-label="Edit memory" rows="3" value=${text} onInput=${(e) => setText(e.currentTarget.value)} autofocus></textarea>`}
    <div class="row wrap memory-meta"><span>${dateTime(m.updated_at)}${origin(m) && ` · ${origin(m)}`}</span>
      ${text == null
        ? html`<button class="btn ghost sm" onClick=${() => setText(m.text)}><${Icon} name="pencil" />Edit</button>`
        : html`<${AsyncButton} class="btn primary sm" onClick=${save}>Save<//><button class="btn ghost sm" onClick=${() => setText(null)}>Cancel</button>`}
      <button class="btn ghost danger sm" onClick=${remove}><${Icon} name="trash-2" />Forget</button>
    </div>
  </div>`;
}

const KINDS = {
  project: {
    note: 'Shared with everyone in this project. Memories remain after the original chat is deleted.',
    placeholder: 'Something every chat here should know', added: 'Kept in the project memory',
  },
  mine: {
    note: 'Only you can see these preferences. They apply to your chats across all projects.',
    placeholder: 'e.g. Answer in Indonesian; never add a Co-Authored-By line', added: 'Kept in your memory',
  },
};

function MemoryDialog({ project, onClose }) {
  const [kind, setKind] = useState('project');
  const [drafts, setDrafts] = useState({});
  return html`<div class="dialog-body memory-dialog">
    <div class="dialog-head"><h2><${Icon} name="brain" />Memory</h2>
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <${Seg} label="Whose memory" value=${kind} onChange=${setKind}
      options=${[['project', project.name, 'folder'], ['mine', 'Mine', 'user']]} />
    <p class="dim small">${KINDS[kind].note}</p>
    <${MemoryList} key=${kind} kind=${kind} project=${project} draft=${drafts[kind] || ''}
      setDraft=${(value) => setDrafts((old) => ({ ...old, [kind]: value }))} />
  </div>`;
}

function MemoryList({ project, kind, draft, setDraft }) {
  const base = kind === 'mine' ? '/api/me/memories' : `/api/projects/${project.id}/memories`;
  const k = KINDS[kind];
  const [list, setList] = useState(null);
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const asked = useRef(0); // the newest search, so an older answer that comes late is dropped
  const load = async (query = q) => {
    const n = ++asked.current;
    setError('');
    try {
      const r = await api(`${base}${query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ''}`);
      if (n === asked.current) setList(r);
    } catch (e) { if (n === asked.current) setError(e.message); }
  };
  useEffect(() => { const t = setTimeout(() => load(q), q ? 250 : 0); return () => clearTimeout(t); }, [q, base]);
  const add = guarded(async () => {
    if (!draft.trim()) throw new Error('Write what to remember');
    await api(base, { method: 'POST', body: { text: draft } });
    setDraft('');
    setAdding(false);
    toast(k.added);
    await load();
  });
  return html`<div class="memory-tools">
      <label class="branch-find"><${Icon} name="search" /><input inputmode="search" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} placeholder="Search memories" aria-label="Search memories" /></label>
      <button class="btn primary" aria-expanded=${adding} onClick=${() => setAdding(!adding)}><${Icon} name="plus" />Add memory</button>
    </div>
    ${adding && html`<div class="memory-add">
      <textarea aria-label="New memory" rows="3" value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)} placeholder=${k.placeholder} autofocus></textarea>
      <div class="row end"><button class="btn ghost" onClick=${() => { setAdding(false); setDraft(''); }}>Cancel</button>
        <${AsyncButton} class="btn primary" disabled=${!draft.trim()} onClick=${add}>Save memory<//></div>
    </div>`}
    <div class="memory-list">
      ${error ? html`<div role="alert" class="form-error">${error} <button class="btn sm" onClick=${() => load()}>Retry</button></div>`
        : list == null ? html`<${Skeleton} kind="memory" rows=${3} label="Loading memory" />`
        : !list.length ? html`<${Empty} icon="lightbulb" title=${q ? 'No matching memories' : 'No memories yet'}>
            ${q ? 'Try a different search.' : 'Add a memory to give future chats useful context.'}<//>`
        : html`<strong class="memory-count">${list.length} ${list.length === 1 ? 'memory' : 'memories'}</strong>
          ${list.map((m) => html`<${MemoryCard} key=${`${kind}:${m.id}:${m.updated_at}`} m=${m} base=${base} reload=${() => load()} />`)}`}
    </div>`;
}

/** Project and personal memory, opened from the chat tools menu. */
export function MemoryModal({ project, open, onClose }) {
  if (!project) return null;
  return html`<${Modal} open=${open} label="Memory" class="dialog memory-modal" onClose=${onClose}>
    <${MemoryDialog} key=${project.id} project=${project} onClose=${onClose} />
  <//>`;
}

/** One backend's extraction model: the chat's own by default. */
function ModelFor({ backend, title, value, onChange }) {
  const [models, setModels] = useState([]);
  useEffect(() => { api(`/api/models${backend === 'claude' ? '?backend=claude' : ''}`).then(setModels).catch(() => {}); }, []);
  const options = [['', "The chat's own model"], ...models.map((m) => [m.slug, `${m.name} (${m.slug})`])];
  if (value && !models.some((m) => m.slug === value)) options.push([value, value]);
  return html`<${Field} label=${title}><select value=${value} onChange=${(e) => onChange(e.currentTarget.value)}>
    ${options.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select><//>`;
}

/** Settings → Project memory. */
export function MemorySection() {
  const [p, setP] = useState(null);
  useEffect(() => { api('/api/settings/memory').then(setP).catch((e) => toast(e.message, 'err')); }, []);
  const save = guarded(async () => {
    setP(await api('/api/settings/memory', { method: 'PUT', body: { auto: p.auto, user: p.user, effort: p.effort, models: p.models } }));
    toast('Saved: applies from the next finished turn');
  });
  if (p == null) return html`<${Skeleton} kind="form" rows=${3} label="Loading settings" />`;
  const model = (b) => (v) => setP({ ...p, models: { ...p.models, [b]: v } });
  return html`
    <p class="dim">Project facts are shared across chats in a project. Personal preferences stay private and follow you across projects.</p>
    <section class="form-section">
      <header><h2>Automatic memory</h2><p>Each main chat turn uses one extra read-only request when enabled. This counts toward account usage.</p></header>
      <div class="form-controls">
      <div class="setting-row">
        <div><strong>Save project facts</strong>
          <div class="dim small">Keep useful facts after each turn. Turn off to save only explicit entries.</div></div>
        <${Switch} title="Save project facts" checked=${p.auto} onChange=${(auto) => setP({ ...p, auto })} />
      </div>
      <div class="setting-row">
        <div><strong>Remember personal preferences</strong>
          <div class="dim small">Save only preferences people explicitly ask to keep for later.</div></div>
        <${Switch} title="Remember personal preferences" checked=${p.user} disabled=${!p.auto} onChange=${(user) => setP({ ...p, user })} />
      </div>
      </div>
    </section>
    ${p.auto && html`<section class="form-section">
      <header><h2>Extraction model</h2><p>A small model is enough to identify useful facts and preferences.</p></header>
      <div class="field-pair memory-fields">
        <${ModelFor} backend="codex" title="Codex model" value=${p.models.codex ?? ''} onChange=${model('codex')} />
        <${ModelFor} backend="claude" title="Claude Code model" value=${p.models.claude ?? ''} onChange=${model('claude')} />
        <${Field} label="Reasoning effort"><select value=${p.effort} onChange=${(e) => setP({ ...p, effort: e.currentTarget.value })}>
          <option value="">The chat's own</option>${EFFORTS.map((v) => html`<option value=${v}>${v}</option>`)}</select><//>
      </div>
    </section>`}
      ${p.serverOff && html`<div class="form-error" role="alert">The server runs with AUTO_MEMORY=0, so nothing is kept from turns whatever is set here.</div>`}
    <div class="form-actions"><${AsyncButton} class="btn primary" onClick=${save}>Save changes<//></div>
    <details class="memory-scope">
      <summary>How to manage saved memories</summary>
      <p>Deleting a chat keeps its memories. Open Memory in the chat header to review, edit or delete them. Agents can also manage them with memory tools.</p>
      <p>Codex and Claude Code share project facts. Only the main chat extracts memories from your messages and final replies. Sub-agents do not run a separate extraction.</p>
    </details>`;
}
