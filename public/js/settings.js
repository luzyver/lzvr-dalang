import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Field, Icon, Seg, Switch } from './ui.js';
import { closeSettings, guarded, isOwner, me, openSettings, toast, toggleSidebar, ui } from './store.js';
import { Appearance } from './appearance.js';
import { defaultChanges, settingsGroups } from './settings-nav.js';
import { enableNotifications } from './notifications.js';
import { AccountsSection } from './accounts.js';
import { UsersSection } from './users.js';
import { GitSection } from './git-auth.js';
import { McpSection } from './mcp-settings.js';
import { MemorySection } from './memory.js';
import { signOut } from './session.js';
import { SystemStatus } from './system-status.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function Device() {
  return html`
    <p class="dim">Manage notifications and your session on this device.</p>
    <section class="preference-list">
      <div class="setting-row">
        <${Icon} name="bell" />
        <div><strong>Notifications</strong><div class="dim small">Get notified when a turn finishes, fails or needs your input.</div></div>
        <${AsyncButton} class="btn" onClick=${guarded(async () => { await enableNotifications(); toast('Notifications on'); })}>Enable<//>
      </div>
      <div class="setting-row">
        <${Icon} name="user" />
        <div><strong>Current session</strong><div class="dim small">Signed in as ${me.value?.name}</div></div>
        <button class="btn danger" onClick=${signOut}><${Icon} name="log-out" />Sign out</button>
      </div>
    </section>`;
}

const BACKENDS = [['codex', 'Codex'], ['claude', 'Claude Code']];

function Defaults() {
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [models, setModels] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    try {
      const entries = await Promise.all(BACKENDS.map(async ([backend]) => {
        const q = backend === 'claude' ? '?backend=claude' : '';
        api(`/api/models${q}`).then((list) => setModels((m) => ({ ...m, [backend]: list }))).catch(() => {});
        const [{ model }, { effort }] = await Promise.all([
          api(`/api/settings/default-model${q}`), api(`/api/settings/default-effort${q}`),
        ]);
        return [backend, { model, effort }];
      }));
      const defaults = Object.fromEntries(entries);
      setSaved(defaults);
      setDraft(defaults);
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);
  if (error) return html`<div class="row"><span class="form-error" role="alert">${error}</span><button class="btn" onClick=${load}>Retry</button></div>`;
  if (!draft) return html`<p class="dim">These defaults apply when a chat has no model or reasoning effort of its own.</p>
    <${Skeleton} kind="providers" rows=${2} label="Loading model defaults" />`;

  const changes = defaultChanges(saved, draft);
  const save = guarded(async () => {
    setBusy(true);
    try {
      for (const { backend, field, value } of changes) {
        await api(`/api/settings/default-${field}`, { method: 'PUT', body: { backend, [field]: value } });
        // If a later request fails, Discard and Retry must reflect the fields already saved.
        setSaved((s) => ({ ...s, [backend]: { ...s[backend], [field]: value } }));
      }
      toast('Model and effort defaults saved');
    } finally { setBusy(false); }
  });

  return html`
    <p class="dim">These defaults apply when a chat has no model or reasoning effort of its own.</p>
    <div class="provider-pair">
    ${BACKENDS.map(([backend, title]) => {
      const { model, effort } = draft[backend];
      const change = (field) => (e) => setDraft({ ...draft, [backend]: { ...draft[backend], [field]: e.currentTarget.value } });
      const list = models[backend] || [];
      return html`<section class="model-defaults" key=${backend} aria-label=${title}>
        <h2><${Icon} name=${backend === 'codex' ? 'terminal' : 'bot'} />${title}</h2>
        <div class="model-fields">
          <${Field} label="Model"><select disabled=${busy} value=${model} onChange=${change('model')}>
            <option value="">${title} default</option>
            ${list.map((m) => html`<option key=${m.slug} value=${m.slug} title=${m.slug}>${m.name || m.slug}</option>`)}
            ${model && !list.some((m) => m.slug === model) && html`<option value=${model}>${model}</option>`}
          </select><//>
          <${Field} label="Reasoning effort"><select disabled=${busy} value=${effort} onChange=${change('effort')}>
            <option value="">Default</option>
            ${EFFORTS.map((v) => html`<option value=${v}>${v === 'xhigh' ? 'Extra high' : v[0].toUpperCase() + v.slice(1)}</option>`)}
          </select><//>
        </div>
      </section>`;
    })}
    </div>
    <div class="row end form-actions model-actions">
      ${changes.length > 0 && html`<span class="dim small" role="status">${changes.length} unsaved ${changes.length === 1 ? 'change' : 'changes'}</span>`}
      <button class="btn" disabled=${busy || !changes.length} onClick=${() => setDraft(saved)}>Discard</button>
      <${AsyncButton} class="btn primary" disabled=${!changes.length} onClick=${save}>Save changes<//>
    </div>`;
}

function SettingToggle({ title, description, checked, onChange, disabled }) {
  return html`<div class="setting-row">
    <div><strong>${title}</strong><div class="dim small">${description}</div></div>
    ${checked == null ? html`<span class="skeleton sk-switch" role="status" aria-label=${'Loading ' + title}></span>`
      : html`<${Switch} title=${title} checked=${checked} onChange=${onChange} disabled=${disabled} />`}
  </div>`;
}

function LimitInput({ label, hint, value, max, onChange }) {
  const change = (next) => onChange(Math.max(0, Math.min(max, Math.trunc(next) || 0)));
  return html`<div class="limit-row">
    <div><strong>${label}</strong><div class="dim small">${hint}</div></div>
    ${value == null ? html`<span class="number-stepper skeleton sk-form" role="status" aria-label=${'Loading ' + label}></span>`
      : html`<div class="number-stepper">
      <button aria-label=${`Decrease ${label.toLowerCase()}`} disabled=${value <= 0} onClick=${() => change(value - 1)}>−</button>
      <input type="number" aria-label=${label} min="0" max=${max} value=${value} onInput=${(e) => change(e.currentTarget.value)} />
      <button aria-label=${`Increase ${label.toLowerCase()}`} disabled=${value >= max} onClick=${() => change(value + 1)}>+</button>
    </div>`}
  </div>`;
}

function useSettingsData(path, prepare = value => value) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    try { setData(prepare(await api(path))); }
    catch (e) {
      if (data == null) setError(e.message);
      else toast(e.message, 'err');
    }
  };
  useEffect(() => { load(); }, [path]);
  const pending = error ? html`<div class="row"><span class="form-error" role="alert">${error}</span>
      <button class="btn" onClick=${load}>Try again</button></div>`
    : null;
  return [data, setData, pending, load];
}

function SubagentLimits() {
  const [p, setP, pending] = useSettingsData('/api/settings/subagents');
  const save = guarded(async () => {
    await api('/api/settings/subagents', { method: 'PUT', body: p });
    toast('Sub-agent settings saved');
  });
  if (pending) return pending;
  return html`<p class="dim">Choose how much work a chat can delegate to other agents.</p>
    <section class="form-section">
      <header><h2>Delegation limits</h2><p>Sub-agents report back to their parent and can use the same model and effort or a lower one.</p></header>
      <div class="form-controls">
        <${LimitInput} label="Sub-agents per chat" max=${50} value=${p?.maxChildren} hint="Set to 0 to disable sub-agents. Maximum 50."
          onChange=${(maxChildren) => setP({ ...p, maxChildren })} />
        <${LimitInput} label="Delegation depth" max=${5} value=${p?.maxDepth} hint="At level 1, only your chat can delegate. Maximum 5."
          onChange=${(maxDepth) => setP({ ...p, maxDepth })} />
      </div>
    </section>
    <section class="form-section">
      <header><h2>Approvals</h2><p>Applies to work within the same project.</p></header>
      <${SettingToggle} title="Send work automatically" checked=${p?.autoSend} onChange=${(autoSend) => setP({ ...p, autoSend })}
        description="When off, each prompt waits in Approvals." />
    </section>
    <div class="form-actions"><${AsyncButton} class="btn primary" disabled=${!p} onClick=${save}>Save changes<//></div>`;
}

/** A PUT replaces the whole policy. Keep all its switches on the saved values until it succeeds. */
function useSavedPolicy(path) {
  const [policy, setPolicy, pending] = useSettingsData(path);
  const [saving, setSaving] = useState(false);
  const save = guarded(async (next) => {
    setSaving(true);
    try {
      await api(path, { method: 'PUT', body: next });
      setPolicy(next);
      toast("Saved: applies from each chat's next turn");
    } finally { setSaving(false); }
  });
  return { policy, saving, save, pending };
}

/** Whether chat agents may commit and push themselves. By default the person does both from the Git panel. */
function AgentGit() {
  const { policy: p, saving, save, pending } = useSavedPolicy('/api/settings/agent-git');
  if (pending) return pending;
  return html`<p class="dim">Control what agents can do in Git. You can always commit and push from the Git panel.</p>
    <section class="form-section">
      <header><h2>Agent permissions</h2><p>Changes save automatically and apply from the next turn.</p></header>
      <div class="form-controls">
    <${SettingToggle} title="Allow commits" checked=${p?.commit} disabled=${saving} onChange=${(commit) => save({ ...p, commit })}
      description="Agents can create commits using the same message rules as the Git panel." />
    <${SettingToggle} title="Allow pushes" checked=${p?.push} disabled=${saving} onChange=${(push) => save({ ...p, push })}
      description="Agents can push commits to a remote repository." />
      </div>
    </section>`;
}

/** Impeccable's design detector: after an agent edits a UI file, its findings go into the agent's context. */
function DesignHook() {
  const { policy: p, saving, save, pending } = useSavedPolicy('/api/settings/design-hook');
  if (pending) return pending;
  return html`<section class="form-section">
    <header><h2>Design detector</h2><p>Changes save automatically.</p></header>
    <${SettingToggle} title="Check UI edits" checked=${p?.enabled} disabled=${saving} onChange=${(enabled) => save({ enabled })}
      description="Impeccable checks UI files after edits and again at the end of a turn. Projects with their own hook use that instead." />
  </section>`;
}

/** The automatic reviewer: after a person's chat changes files, a read-only sub-chat checks the work and sends back what is wrong. */
function ReviewerSettings() {
  const [p, setP, pending] = useSettingsData('/api/settings/reviewer', r => ({ ...r, guide: r.guide || r.defaultGuide }));
  const [models, setModels] = useState([]);
  // The models of the chosen agent, as in its defaults above.
  const backend = p?.backend;
  useEffect(() => {
    setModels([]);
    if (backend) api(`/api/models${backend === 'claude' ? '?backend=claude' : ''}`).then(setModels).catch(() => {});
  }, [backend]);
  // As with the orchestrator guide: the built-in guide unchanged stores nothing.
  const save = guarded(async () => {
    const { defaultGuide, ...body } = p;
    await api('/api/settings/reviewer', { method: 'PUT', body: { ...body, guide: p.guide.trim() === defaultGuide.trim() ? '' : p.guide.trim() } });
    toast('Reviewer settings saved');
  });
  if (!p) return pending || html`<${Skeleton} kind="form" rows=${3} label="Loading reviewer settings" />`;
  return html`<section class="form-section review-options">
    <header><h2>Automatic review</h2><p>Reviews use your account quota. Choose who checks the changes and how often.</p></header>
    <div class="form-controls">
    <${SettingToggle} title="Review code changes" checked=${p.enabled} onChange=${(enabled) => setP({ ...p, enabled })}
      description="A read-only agent reports issues back to the chat." />
    ${p.enabled && html`
      <div class="field-pair">
        <${Field} label="Agent">
          <select value=${p.backend} onChange=${(e) => setP({ ...p, backend: e.currentTarget.value, model: '' })}>
            <option value="">Same as chat</option><option value="codex">Codex</option><option value="claude">Claude Code</option>
          </select><//>
        <${Field} label="Rounds per request"><input type="number" min="1" max="10" value=${p.maxRounds}
          onInput=${(e) => setP({ ...p, maxRounds: Math.max(1, Math.min(10, Number(e.currentTarget.value) || 1)) })} /><//>
        ${p.backend && html`
          <${Field} label="Model"><select value=${p.model} onChange=${(e) => setP({ ...p, model: e.currentTarget.value })}>
            <option value="">Default</option>${models.map((m) => html`<option value=${m.slug}>${m.name} (${m.slug})</option>`)}
            ${p.model && !models.some((m) => m.slug === p.model) && html`<option value=${p.model}>${p.model}</option>`}
          </select><//>
          <${Field} label="Effort"><select value=${p.effort} onChange=${(e) => setP({ ...p, effort: e.currentTarget.value })}>
            <option value="">Default</option>${EFFORTS.map((x) => html`<option value=${x}>${x}</option>`)}
          </select><//>`}

      </div>
    `}
    </div>
  </section>
  ${p.enabled && html`<section class="form-section">
    <header><h2>Reviewer guide</h2><p>Tell the reviewer what to check and how to report issues.</p></header>
    <div class="form-controls">
      <textarea class="prompt-edit" rows="6" aria-label="Reviewer guide" value=${p.guide} onInput=${(e) => setP({ ...p, guide: e.currentTarget.value })}></textarea>
    </div>
  </section>`}
  <div class="form-actions">
    ${p.enabled && html`<button class="btn ghost sm reset-guide" onClick=${() => setP({ ...p, guide: p.defaultGuide })} disabled=${p.guide === p.defaultGuide}>Reset guide to default</button>`}
    <${AsyncButton} class="btn primary" onClick=${save}>Save changes<//>
  </div>`;
}

/** Custom skills: instructions written here, run in any chat by typing `/custom <name>` at the start of a prompt. */
function CustomSkills() {
  const [list, setList, pending] = useSettingsData('/api/settings/custom-skills');
  const [editing, setEditing] = useState(0);
  const nameInput = useRef(null);
  const focusNew = useRef(false);
  useLayoutEffect(() => {
    if (focusNew.current) nameInput.current?.focus();
    focusNew.current = false;
  }, [editing, list?.length]);
  const save = guarded(async () => {
    // Said here in plain words: the server would refuse the same with a schema error.
    const names = list.map((s) => s.name.toLowerCase());
    const bad = list.find((s) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s.name));
    if (bad) {
      setEditing(list.indexOf(bad));
      throw new Error(bad.name ? `"${bad.name}" is not a valid name: use letters, digits, "-" and "_"` : 'Every skill needs a name');
    }
    if (new Set(names).size !== names.length) throw new Error('Two skills have the same name');
    const empty = list.find((s) => !s.content.trim());
    if (empty) {
      setEditing(list.indexOf(empty));
      throw new Error(`"${empty.name}" has no instructions`);
    }
    await api('/api/settings/custom-skills', { method: 'PUT', body: { skills: list } });
    toast('Custom skills saved');
  });
  if (list == null) return pending || html`<${Skeleton} kind="resources" rows=${3} label="Loading settings" />`;
  const edit = (i, patch) => setList(list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const add = () => {
    focusNew.current = true;
    setEditing(list.length);
    setList([...list, { name: '', description: '', content: '' }]);
  };
  const skill = list[editing];
  return html`
    <p class="dim">Start a message with <code>/custom name</code> to run a skill. The rest of your message becomes its input.</p>
    <div class="resource-layout">
      <section class="resource-list">
        <div class="resource-heading"><h2>Skills (${list.length})</h2>
          <button class="btn ghost sm" onClick=${add}><${Icon} name="plus" />Add skill</button>
        </div>
        ${!list.length && html`<p class="dim">Add a skill to reuse instructions across chats.</p>`}
        <div class="skill-options">
          ${list.map((s, i) => html`<button key=${i} class="skill-heading" aria-pressed=${editing === i} onClick=${() => setEditing(i)}>
            <${Icon} name="sparkles" />
            <span><strong>${s.name || 'New skill'}</strong>${s.description && html`<small>${s.description}</small>`}</span>
            <${Icon} name="chevron-right" />
          </button>`)}
        </div>
      </section>
      ${skill && html`<section class="skill-editor" key=${editing}>
        <div class="resource-heading"><h2>Skill editor</h2>
          <button class="btn ghost danger sm" onClick=${() => {
            setEditing(Math.max(0, Math.min(editing, list.length - 2)));
            setList(list.filter((_, j) => j !== editing));
          }}><${Icon} name="trash-2" />Remove skill</button>
        </div>
        <div class="field-pair">
          <${Field} label="Name" hint="Letters, numbers, hyphens or underscores."><input ref=${nameInput} value=${skill.name} placeholder="release-notes" onInput=${(e) => edit(editing, { name: e.currentTarget.value.trim() })} /><//>
          <${Field} label="Description"><input value=${skill.description} onInput=${(e) => edit(editing, { description: e.currentTarget.value })} /><//>
        </div>
        <${Field} label="Instructions"><textarea class="prompt-edit" rows="9" value=${skill.content} onInput=${(e) => edit(editing, { content: e.currentTarget.value })}></textarea><//>
      </section>`}
    </div>
    <div class="form-actions"><${AsyncButton} class="btn primary" onClick=${save}>Save changes<//></div>`;
}

/** PDF templates: a .docx uploaded here with placeholders to fill, used in any chat by mentioning `@template:name`. */
function Templates() {
  const [list, , pending, load] = useSettingsData('/api/settings/templates');
  const [draft, setDraft] = useState({ name: '', description: '', file: null });
  const picker = useRef(null);
  const upload = guarded(async () => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(draft.name)) throw new Error('Name: use letters, digits, "-" and "_"');
    if (!draft.file) throw new Error('Choose a .docx file');
    const form = new FormData(); // the fields come before the file: the server reads them from the stream in that order
    form.append('name', draft.name);
    form.append('description', draft.description);
    form.append('file', draft.file);
    await api('/api/settings/templates', { method: 'PUT', form });
    setDraft({ name: '', description: '', file: null });
    if (picker.current) picker.current.value = ''; // the file input keeps its own value
    toast('Template saved');
    await load();
  });
  const remove = guarded(async (name) => {
    if (!await confirmDialog({ title: `Remove "${name}"?`, message: 'Chats will no longer be able to use this template.', confirmText: 'Remove', danger: true })) return;
    await api(`/api/settings/templates/${encodeURIComponent(name)}`, { method: 'DELETE' });
    await load();
  });
  if (list == null) return pending || html`<${Skeleton} kind="resources" rows=${3} label="Loading settings" />`;
  return html`
    <p class="dim">Mention <code>@template:name</code> with your data in a chat to generate a PDF.</p>
    <div class="resource-layout">
      <section class="resource-list">
        <div class="resource-heading"><h2>Templates (${list.length})</h2></div>
        ${!list.length && html`<p class="dim">Your uploaded templates will appear here.</p>`}
        ${list.map((t) => html`<div class="template-entry" key=${t.name}>
          <${Icon} name="file" /><div><strong>${t.name}</strong><small>${t.description}</small></div>
          <${AsyncButton} class="btn ghost danger sm" onClick=${() => remove(t.name)}>Remove<//>
        </div>`)}
      </section>
      <section class="template-upload">
        <h2>Upload a template</h2>
        <label class="template-picker">
          <${Icon} name="file" />
          <strong>${draft.file?.name || 'Choose a Word document'}</strong>
          <span class="dim small">.docx with placeholders like {{field}} or [Field]</span>
          <input type="file" accept=".docx" aria-label="Word document (.docx)" ref=${picker} onChange=${(e) => setDraft({ ...draft, file: e.currentTarget.files[0] || null })} />
        </label>
        <div class="field-pair">
          <${Field} label="Name" hint="Reusing a name replaces its template."><input value=${draft.name} placeholder="project-report" onInput=${(e) => setDraft({ ...draft, name: e.currentTarget.value.trim() })} /><//>
          <${Field} label="Description"><input value=${draft.description} onInput=${(e) => setDraft({ ...draft, description: e.currentTarget.value })} /><//>
        </div>
        <div class="form-actions"><${AsyncButton} class="btn primary" onClick=${upload}>Upload template<//></div>
      </section>
    </div>`;
}

function AgentAccounts({ section }) {
  return html`<p class="dim">When an account reaches its usage limit, the next available account resumes the turn.</p>
    <${Seg} label="Account type" options=${BACKENDS} value=${section} onChange=${openSettings} />
    <${AccountsSection} key=${section} backend=${section} />`;
}

const sections = {
  appearance: Appearance, device: Device, defaults: Defaults, subagents: SubagentLimits,
  review: () => html`<p class="dim">Choose how agents review code changes and check interface edits.</p><${ReviewerSettings} /><${DesignHook} />`,
  permissions: AgentGit, memory: MemorySection, skills: CustomSkills, templates: Templates, users: UsersSection,
  codex: AgentAccounts, git: GitSection, mcp: McpSection, system: SystemStatus,
};
const items = settingsGroups().flatMap((group) => group.items);
const backLabels = { chat: 'Back to chat', home: 'Back to home', approvals: 'Back to approvals', schedules: 'Back to scheduled', ssh: 'Back to SSH hosts' };

function activeItem(section) {
  return items.find((item) => item.id === (section === 'claude' ? 'codex' : section)) || items[0];
}

export function SettingsNav({ route, index = false, setIndex }) {
  const [query, setQuery] = useState('');
  const search = useRef(null);
  const current = activeItem(route.section);
  const groups = settingsGroups(query, isOwner.value);
  const navigate = (item) => openSettings(item.target || item.id, item.tab);
  const move = (e) => {
    if (e.isComposing || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const links = Array.from(e.currentTarget.querySelectorAll('.settings-link'));
    if (!links.length) return;
    e.preventDefault();
    const controls = [search.current, ...links];
    const next = controls.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
    controls[(next + controls.length) % controls.length].focus();
  };
  useLayoutEffect(() => { setQuery(''); }, [route]);
  useEffect(() => {
    const key = (e) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey ||
        ui.sidebarOpen.peek() || document.querySelector('dialog[open], .menu-pop')) return;
      if (e.key === '/' && !e.target.closest('input, textarea, select, [contenteditable]')) {
        e.preventDefault();
        if (!search.current?.offsetWidth) setIndex?.(true);
        requestAnimationFrame(() => search.current?.focus());
      }
      if (e.key === 'Escape') {
        if (query) { setQuery(''); search.current?.focus(); }
        else if (index) setIndex(false);
        else if (!e.target.closest('input, textarea, select, [contenteditable]') || e.target === search.current) closeSettings();
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [index, query, setIndex]);

  return html`<nav class="settings-nav" aria-label="Settings sections" onKeyDown=${move}>
    <label class="settings-search"><${Icon} name="search" />
      <input type="search" ref=${search} value=${query} placeholder="Search settings" aria-label="Search settings"
        onInput=${(e) => setQuery(e.currentTarget.value)}
        onKeyDown=${(e) => { if (e.key === 'Enter' && !e.isComposing && groups.length) navigate(groups[0].items[0]); }} />
      ${!query && html`<kbd>/</kbd>`}
    </label>
    ${groups.map(({ name, items }) => html`<div class="settings-group" key=${name}>
      <h2>${name}</h2>
      ${items.map((item) => html`<button class="settings-link" key=${item.id}
        aria-current=${item.id === current.id && (!item.target || item.target === route.section) && (!item.tab || item.tab === route.tab) ? 'page' : undefined} onClick=${() => navigate(item)}>
        <${Icon} name=${item.icon} /><span>${item.title}</span>
        <${Icon} name="chevron-right" class="tiny nav-next" />
      </button>`)}
    </div>`)}
    ${!groups.length && html`<div class="settings-empty"><strong role="status">No matching settings</strong>
      <button class="btn ghost sm" onClick=${() => { setQuery(''); search.current.focus(); }}>Clear search</button></div>`}
  </nav>`;
}

export function SettingsView({ route, docked }) {
  const { section, previous } = route;
  const [index, setIndex] = useState(false);
  const heading = useRef(null);
  const current = activeItem(section);
  const Body = sections[current.id];
  useLayoutEffect(() => { setIndex(false); }, [route, docked]);
  useLayoutEffect(() => {
    if (!index) heading.current?.focus({ preventScroll: true });
  }, [index, current.id]);

  return html`<main class=${cx('main settings-page', !docked && index && 'show-index')}>
    <header class="chat-head">
      <button class="icon-btn sidebar-toggle" aria-label="Show sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>
      ${index && html`<span class="settings-title"><${Icon} name="settings" />Settings</span>`}
      ${docked && html`<span class="settings-path">${current.group}<${Icon} name="chevron-right" class="tiny" />
        <strong>${current.title}</strong></span>`}
      ${!docked && !index && html`<button class="btn ghost settings-index" onClick=${() => setIndex(true)}><${Icon} name="chevron-left" />Settings</button>`}
      <div class="spacer"></div>
      <button class="btn ghost settings-back" onClick=${closeSettings}><${Icon} name="undo-2" />${backLabels[previous.view] || 'Back'}<kbd>Esc</kbd></button>
    </header>
    ${!docked && html`<${SettingsNav} route=${route} index=${index} setIndex=${setIndex} />`}
    <article class="settings-content" data-section=${current.id} key=${current.id} aria-labelledby="settings-heading">
      <h1 id="settings-heading" ref=${heading} tabindex="-1">${current.title}</h1>
      <div class="settings-body"><${Body} section=${section} tab=${route.tab} /></div>
    </article>
  </main>`;
}
