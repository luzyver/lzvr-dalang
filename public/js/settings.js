import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, Field, Icon, Seg, Spinner, Switch } from './ui.js';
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

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function Device() {
  return html`
    <div class="setting-row">
      <div><strong>Notifications</strong><div class="dim small">A push notification when a turn finishes, fails or needs input, on this device.</div></div>
      <${AsyncButton} class="btn" icon="bell" onClick=${guarded(async () => { await enableNotifications(); toast('Notifications on'); })}>Enable<//>
    </div>
    <div class="setting-row">
      <div><strong>Sign out</strong><div class="dim small">Signed in as ${me.value?.name}.</div></div>
      <button class="btn danger" onClick=${signOut}><${Icon} name="log-out" />Sign out</button>
    </div>`;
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
  if (!draft) return html`<div class="pane-loading"><${Spinner} /></div>`;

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
    ${BACKENDS.map(([backend, title]) => {
      const { model, effort } = draft[backend];
      const change = (field) => (e) => setDraft({ ...draft, [backend]: { ...draft[backend], [field]: e.currentTarget.value } });
      const list = models[backend] || [];
      return html`<section class="model-defaults" key=${backend} aria-label=${title}>
        <h2>${title}</h2>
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
    <div class="row end model-actions">
      <button class="btn" disabled=${busy || !changes.length} onClick=${() => setDraft(saved)}>Discard</button>
      <${AsyncButton} class="btn primary" disabled=${!changes.length} onClick=${save}>Save changes<//>
    </div>`;
}

function SettingToggle({ title, description, checked, onChange, disabled }) {
  return html`<div class="setting-row">
    <div><strong>${title}</strong><div class="dim small">${description}</div></div>
    <${Switch} title=${title} checked=${checked} onChange=${onChange} disabled=${disabled} />
  </div>`;
}

function SubagentLimits() {
  const [p, setP] = useState(null);
  useEffect(() => { api('/api/settings/subagents').then(setP).catch((e) => toast(e.message, 'err')); }, []);
  const save = guarded(async () => {
    await api('/api/settings/subagents', { method: 'PUT', body: p });
    toast('Sub-agent settings saved');
  });
  if (p == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  const num = (k, max) => (e) => setP({ ...p, [k]: Math.max(0, Math.min(max, Number(e.currentTarget.value) || 0)) });
  return html`<section class="form-card">
    <strong>Delegation limits</strong>
    <span class="dim small">Sub-agents can use the same model and effort as their parent or a lower one. They report back to the chat that started them.</span>
    <div class="row wrap">
      <${Field} label="Sub-agents per chat" hint="0 turns sub-agents off"><input type="number" min="0" max="50" value=${p.maxChildren} onInput=${num('maxChildren', 50)} /><//>
      <${Field} label="Levels deep" hint="1: only a person's chat starts them"><input type="number" min="0" max="5" value=${p.maxDepth} onInput=${num('maxDepth', 5)} /><//>
    </div>
    <${SettingToggle} title="Send work automatically" checked=${p.autoSend} onChange=${(autoSend) => setP({ ...p, autoSend })}
      description="Let agents assign work within the same project. When off, each prompt waits in Approvals." />
    <div class="row"><${AsyncButton} class="btn primary" onClick=${save}>Save changes<//></div>
  </section>`;
}

/** A PUT replaces the whole policy. Keep all its switches on the saved values until it succeeds. */
function useSavedPolicy(path) {
  const [policy, setPolicy] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { api(path).then(setPolicy).catch((e) => toast(e.message, 'err')); }, [path]);
  const save = guarded(async (next) => {
    setSaving(true);
    try {
      await api(path, { method: 'PUT', body: next });
      setPolicy(next);
      toast("Saved: applies from each chat's next turn");
    } finally { setSaving(false); }
  });
  return { policy, saving, save };
}

/** Whether chat agents may commit and push themselves; by default the person does both from the chat's Changes tab. */
function AgentGit() {
  const { policy: p, saving, save } = useSavedPolicy('/api/settings/agent-git');
  if (p == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  return html`<section class="form-card">
    <strong>Agent permissions</strong>
    <span class="dim small">These permissions apply from the next turn. You can always commit and push from the Changes tab.</span>
    <${SettingToggle} title="Allow commits" checked=${p.commit} disabled=${saving} onChange=${(commit) => save({ ...p, commit })}
      description="Agents can create commits using the same message rules as the Changes tab." />
    <${SettingToggle} title="Allow pushes" checked=${p.push} disabled=${saving} onChange=${(push) => save({ ...p, push })}
      description="Agents can push commits to a remote repository." />
  </section>`;
}

/** Impeccable's design detector: after an agent edits a UI file, its findings go into the agent's context. */
function DesignHook() {
  const { policy: p, saving, save } = useSavedPolicy('/api/settings/design-hook');
  if (p == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  return html`<section class="form-card">
    <strong>Design detector</strong>
    <${SettingToggle} title="Check UI edits" checked=${p.enabled} disabled=${saving} onChange=${(enabled) => save({ enabled })}
      description="Impeccable checks UI files after edits and again at the end of a turn. Projects with their own hook use that instead." />
  </section>`;
}

/** The automatic reviewer: after a person's chat changes files, a read-only sub-chat checks the work and sends back what is wrong. */
function ReviewerSettings() {
  const [p, setP] = useState(null);
  const [models, setModels] = useState([]);
  useEffect(() => {
    api('/api/settings/reviewer').then((r) => setP({ ...r, guide: r.guide || r.defaultGuide })).catch((e) => toast(e.message, 'err'));
  }, []);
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
  if (p == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  return html`<section class="form-card">
    <strong>Automatic review</strong>
    <${SettingToggle} title="Review code changes" checked=${p.enabled} onChange=${(enabled) => setP({ ...p, enabled })}
      description="A second agent checks changes in read-only mode and reports issues to the chat. Reviews count toward account limits." />
    ${p.enabled && html`
      <div class="row wrap">
        <${Field} label="Agent" hint="Same as chat: the reviewed chat's agent and its defaults">
          <select value=${p.backend} onChange=${(e) => setP({ ...p, backend: e.currentTarget.value, model: '' })}>
            <option value="">Same as chat</option><option value="codex">Codex</option><option value="claude">Claude Code</option>
          </select><//>
        ${p.backend && html`
          <${Field} label="Model"><select value=${p.model} onChange=${(e) => setP({ ...p, model: e.currentTarget.value })}>
            <option value="">Default</option>${models.map((m) => html`<option value=${m.slug}>${m.name} (${m.slug})</option>`)}
            ${p.model && !models.some((m) => m.slug === p.model) && html`<option value=${p.model}>${p.model}</option>`}
          </select><//>
          <${Field} label="Effort"><select value=${p.effort} onChange=${(e) => setP({ ...p, effort: e.currentTarget.value })}>
            <option value="">Default</option>${EFFORTS.map((x) => html`<option value=${x}>${x}</option>`)}
          </select><//>`}
        <${Field} label="Rounds per request" hint="Reviews of one request at most"><input type="number" min="1" max="10" value=${p.maxRounds}
          onInput=${(e) => setP({ ...p, maxRounds: Math.max(1, Math.min(10, Number(e.currentTarget.value) || 1)) })} /><//>
      </div>
      <${Field} label="Reviewer guide"><textarea class="prompt-edit" rows="6" aria-label="Reviewer guide" value=${p.guide} onInput=${(e) => setP({ ...p, guide: e.currentTarget.value })}></textarea><//>
      <div class="row">
        <button class="btn ghost sm" onClick=${() => setP({ ...p, guide: p.defaultGuide })} disabled=${p.guide === p.defaultGuide}>Reset guide to default</button>
        ${p.guide.trim() !== p.defaultGuide.trim() && html`<span class="dim small">Customised</span>`}
      </div>`}
    <div class="row"><${AsyncButton} class="btn primary sm" onClick=${save}>Save<//></div>
  </section>`;
}

/** Custom skills: instructions written here, run in any chat by typing `/custom <name>` at the start of a prompt. */
function CustomSkills() {
  const [list, setList] = useState(null);
  useEffect(() => { api('/api/settings/custom-skills').then(setList).catch((e) => toast(e.message, 'err')); }, []);
  const save = guarded(async () => {
    // Said here in plain words: the server would refuse the same with a schema error.
    const names = list.map((s) => s.name.toLowerCase());
    const bad = list.find((s) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s.name));
    if (bad) throw new Error(bad.name ? `"${bad.name}" is not a valid name: use letters, digits, "-" and "_"` : 'Every skill needs a name');
    if (new Set(names).size !== names.length) throw new Error('Two skills have the same name');
    const empty = list.find((s) => !s.content.trim());
    if (empty) throw new Error(`"${empty.name}" has no instructions`);
    await api('/api/settings/custom-skills', { method: 'PUT', body: { skills: list } });
    toast('Custom skills saved');
  });
  if (list == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  const edit = (i, patch) => setList(list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return html`<section class="form-card">
    <span class="dim small">Write instructions once, then run them in any chat by starting a message with <code>/custom name</code>;
      the rest of the message is the input. A name is letters, digits, "-" and "_".</span>
    ${list.map((s, i) => html`<div class="form-card" key=${i}>
      <div class="row wrap">
        <${Field} label="Name"><input value=${s.name} placeholder="release-notes" onInput=${(e) => edit(i, { name: e.currentTarget.value.trim() })} /><//>
        <${Field} label="Description"><input value=${s.description} onInput=${(e) => edit(i, { description: e.currentTarget.value })} /><//>
        <button class="btn danger sm" onClick=${() => setList(list.filter((_, j) => j !== i))}>Remove</button>
      </div>
      <textarea class="prompt-edit" rows="6" aria-label="Instructions of ${s.name || 'skill'}" value=${s.content} onInput=${(e) => edit(i, { content: e.currentTarget.value })}></textarea>
    </div>`)}
    <div class="row">
      <button class="btn ghost sm" onClick=${() => setList([...list, { name: '', description: '', content: '' }])}>Add skill</button>
      <${AsyncButton} class="btn primary sm" onClick=${save}>Save<//>
    </div>
  </section>`;
}

/** PDF templates: a .docx uploaded here with placeholders to fill, used in any chat by mentioning `@template:name`. */
function Templates() {
  const [list, setList] = useState(null);
  const [draft, setDraft] = useState({ name: '', description: '', file: null });
  const picker = useRef(null);
  const load = () => api('/api/settings/templates').then(setList).catch((e) => toast(e.message, 'err'));
  useEffect(() => { load(); }, []);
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
    await api(`/api/settings/templates/${encodeURIComponent(name)}`, { method: 'DELETE' });
    await load();
  });
  if (list == null) return html`<div class="pane-loading"><${Spinner} /></div>`;
  return html`<section class="form-card">
    <span class="dim small">Upload a Word file (.docx) with the fields to fill written as placeholders, such as <code>{{field}}</code> or <code>[Field]</code>. In a chat, mention
      <code>@template:name</code> and give the data in the message: the agent fills the template and makes a PDF. Uploading a name again replaces it.</span>
    ${list.map((t) => html`<div class="row wrap" key=${t.name}>
      <code>${t.name}</code><span class="dim small">${t.description}</span>
      <${AsyncButton} class="btn danger sm" onClick=${() => remove(t.name)}>Remove<//>
    </div>`)}
    <div class="form-card">
      <div class="row wrap">
        <${Field} label="Name"><input value=${draft.name} placeholder="surat-penawaran" onInput=${(e) => setDraft({ ...draft, name: e.currentTarget.value.trim() })} /><//>
        <${Field} label="Description"><input value=${draft.description} onInput=${(e) => setDraft({ ...draft, description: e.currentTarget.value })} /><//>
        <${Field} label="File (.docx)"><input type="file" accept=".docx" ref=${picker} onChange=${(e) => setDraft({ ...draft, file: e.currentTarget.files[0] || null })} /><//>
      </div>
      <div class="row"><${AsyncButton} class="btn primary sm" onClick=${upload}>Upload<//></div>
    </div>
  </section>`;
}

function AgentAccounts({ section }) {
  return html`<${Seg} label="Account type" options=${BACKENDS} value=${section} onChange=${openSettings} />
    <${AccountsSection} key=${section} backend=${section} />`;
}

const sections = {
  appearance: Appearance, device: Device, defaults: Defaults, subagents: SubagentLimits,
  review: () => html`<${ReviewerSettings} /><${DesignHook} />`,
  permissions: AgentGit, memory: MemorySection, skills: CustomSkills, templates: Templates, users: UsersSection,
  codex: AgentAccounts, git: GitSection, mcp: McpSection,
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
  const navigate = (item) => openSettings(item.id, item.tab);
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
        if (query) setQuery('');
        else if (index) setIndex(false);
        else if (!e.target.closest('input, textarea, select, [contenteditable]') || e.target === search.current) closeSettings();
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [index, query, setIndex]);

  return html`<nav class="settings-nav" aria-label="Settings sections">
    <label class="settings-search"><${Icon} name="search" />
      <input type="search" ref=${search} value=${query} placeholder="Search settings" aria-label="Search settings"
        onInput=${(e) => setQuery(e.currentTarget.value)}
        onKeyDown=${(e) => { if (e.key === 'Enter' && !e.isComposing && groups.length) navigate(groups[0].items[0]); }} />
      ${!query && html`<kbd>/</kbd>`}
    </label>
    ${groups.map(({ name, items }) => html`<div class="settings-group" key=${name}>
      <h2>${name}</h2>
      ${items.map((item) => html`<button class="settings-link" key=${item.id}
        aria-current=${item.id === current.id && (!item.tab || item.tab === route.tab) ? 'page' : undefined} onClick=${() => navigate(item)}>
        <${Icon} name=${item.icon} />${item.title}
      </button>`)}
    </div>`)}
    ${!groups.length && html`<p class="dim small" role="status">No settings found. Try a different search.</p>`}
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
      ${(docked || index) && html`<span class="settings-title"><${Icon} name="settings" />Settings</span>`}
      ${docked && html`<span class="settings-path"><${Icon} name="chevron-right" class="tiny" />${current.group}</span>`}
      ${!docked && !index && html`<button class="btn ghost settings-index" onClick=${() => setIndex(true)}><${Icon} name="chevron-left" />Settings</button>`}
      <div class="spacer"></div>
      <button class="btn ghost settings-back" onClick=${closeSettings}><${Icon} name="undo-2" />${backLabels[previous.view] || 'Back'}</button>
    </header>
    ${!docked && html`<${SettingsNav} route=${route} index=${index} setIndex=${setIndex} />`}
    <article class="settings-content" key=${current.id} aria-labelledby="settings-heading">
      <h1 id="settings-heading" ref=${heading} tabindex="-1">${current.title}</h1>
      <div class="settings-body"><${Body} section=${section} tab=${route.tab} /></div>
    </article>
  </main>`;
}
