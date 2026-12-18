// Scheduled prompts: a prompt queued into a chat on a cron schedule, as if someone pressed Send at that time.
// The Schedules section of a chat (its schedules and a form), and the Scheduled view with every schedule.
import { Skeleton } from './loading.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { signal } from '../vendor/signals.js';
import cronstrue from '../vendor/cronstrue.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Empty, Field, Icon, Menu, MenuItem, Modal, Seg, Switch } from './ui.js';
import { convs, findConv, guarded, openChat, projectPhase, projects, toast, toggleSidebar } from './store.js';
import { dateTime, until } from './format.js';
import { scheduleAgenda } from './schedule-agenda.js';

const PRESETS = [
  ['0 * * * *', 'Every hour'],
  ['0 9 * * *', 'Every day at 09:00'],
  ['0 9 * * 1-5', 'Weekdays at 09:00'],
  ['0 9 * * 1', 'Mondays at 09:00'],
  ['0 9 1 * *', 'First of the month at 09:00'],
];

/** How many schedules exist, for the sidebar. */
export const scheduleCount = signal(0);
export const schedulesByChat = signal(new Map());
export async function refreshScheduleCount() {
  try {
    const all = await api('/api/schedules');
    updateCounts(all);
  } catch { /* shown on the next refresh */ }
}

function updateCounts(all) {
  const counts = new Map();
  for (const s of all) counts.set(s.conversation_id, (counts.get(s.conversation_id) || 0) + 1);
  scheduleCount.value = all.length;
  schedulesByChat.value = counts;
}

/** "At 02:00 AM, Monday through Friday", or '' for an expression cronstrue cannot read (the server's check decides). */
export function describeCron(expr) {
  try { return cronstrue.toString(expr, { use24HourTimeFormat: true, verbose: false }); } catch { return ''; }
}

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

function ScheduleCard({ s, overview, reload, edit }) {
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const path = `/api/schedules/${s.id}`;
  const toggle = guarded(async enabled => {
    setBusy(true);
    try {
      await api(path, { method: 'PATCH', body: { enabled } });
      await reload();
    } finally { setBusy(false); }
  });
  const run = guarded(async () => {
    await api(`${path}/run`, { method: 'POST' });
    toast('Prompt queued');
    await reload();
  });
  const remove = guarded(async () => {
    if (!await confirmDialog({ title: 'Delete this scheduled prompt?', message: s.prompt.slice(0, 180), confirmText: 'Delete', danger: true })) return;
    await api(path, { method: 'DELETE' });
    await reload();
  });
  const next = s.enabled && s.next_run_at;
  const title = s.title || 'New chat';
  const human = describeCron(s.cron);
  const preview = Array.from(s.prompt.slice(0, 482).split('\n', 3).join('\n')).slice(0, 240).join('');
  const clipped = preview.length < s.prompt.length;
  return html`<article class=${cx('sched', !s.enabled && 'off')} aria-label=${title}>
    <div class="sched-time" title=${next ? `Next run · ${dateTime(next)} · ${zone}` : undefined}>
      ${next ? html`<span>Next run</span><time dateTime=${new Date(next).toISOString()}>${time.format(next)}</time>
        <span>${day.format(next)}</span>` : html`<span>${s.enabled ? 'No next run' : 'Paused'}</span>`}
    </div>
    <div class="sched-top">
      ${overview && html`<button class="sched-chat" onClick=${() => openChat(s.conversation_id)} title=${`Open ${s.project} / ${title}`}>
        <span>${s.project}</span><${Icon} name="chevron-right" class="tiny" /><strong>${title}</strong></button>`}
      <div class="sched-controls">
        ${s.can_edit && html`<${Switch} checked=${s.enabled} disabled=${busy} title=${`Run on schedule · ${title}`} onChange=${toggle} />`}
        <${Menu} label="Schedule options" buttonClass="sm">
          ${s.can_edit && html`<${MenuItem} icon="pencil" onClick=${() => edit(s)}>Edit schedule<//>`}
          <${MenuItem} icon="trash-2" danger onClick=${remove}>Delete schedule<//>
        <//>
      </div>
    </div>
    <div class="sched-prompt">${clipped && !showAll ? preview.trimEnd() + '…' : s.prompt}${clipped && html` <button
      class="sched-more" aria-expanded=${showAll} onClick=${() => setShowAll(!showAll)}>${showAll ? 'Show less' : 'Show more'}</button>`}</div>
    <div class="sched-bottom">
      <button class="sched-rule" aria-expanded=${expanded} title="Schedule details" onClick=${() => setExpanded(!expanded)}>
        <${Icon} name="clock" /><span>${human || s.cron}</span><${Icon} name="chevron-down" class="tiny" />
      </button>
      ${s.can_edit && html`<${AsyncButton} class="btn sm" icon="play" title="Queue this prompt once without changing the schedule" onClick=${run}>Run now<//>`}
    </div>
    ${expanded && html`<dl class="sched-facts">
      ${next && html`<div><dt>Next run · ${zone}</dt><dd>${next > Date.now() ? `In ${until(next)}` : dateTime(next)}</dd></div>`}
      <div><dt>Cron · server time</dt><dd><code>${s.cron}</code></dd></div>
      <div><dt>Last run</dt><dd>${s.last_run_at ? dateTime(s.last_run_at) : 'Not run yet'}</dd></div>
      <div><dt>Created by</dt><dd>${s.created_by || 'Unknown'}</dd></div>
    </dl>`}
  </article>`;
}

function ChatField({ selected, choose, disabled }) {
  const groups = projects.value.map(p => ({ project: p, chats: (convs.value.get(p.id) || []).filter(c => !c.parent) })).filter(g => g.chats.length);
  if (projectPhase.value === 'error') return html`<div class="form-error" role="alert">Could not load chats.</div>`;
  if (projectPhase.value !== 'ready') return html`<${Skeleton} kind="line" label="Loading chats" />`;
  return html`<${Field} label="Chat">
    <select disabled=${disabled} value=${selected} onChange=${e => choose(e.currentTarget.value)}>
      <option value="">${groups.length ? 'Choose a chat' : 'Create a chat first'}</option>
      ${groups.map(({ project, chats }) => html`<optgroup key=${project.id} label=${project.name}>
        ${chats.map(c => html`<option value=${c.id}>${project.name} / ${c.title || 'New chat'}</option>`)}
      </optgroup>`)}
    </select><//>`;
}

function ScheduleForm({ s, convId, close, reload }) {
  const [chat, setChat] = useState(convId || '');
  const [prompt, setPrompt] = useState(s?.prompt || '');
  const [cron, setCron] = useState(s?.cron || PRESETS[1][0]);
  const [custom, setCustom] = useState(!PRESETS.some(([v]) => v === cron));
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const expr = cron.trim();
  useEffect(() => {
    if (!expr) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = await api(`/api/schedules/preview?cron=${encodeURIComponent(expr)}`, { signal: controller.signal });
        if (!controller.signal.aborted) setPreview({ ...data, expr });
      } catch (e) { if (!controller.signal.aborted) setPreview({ error: e.message, expr }); }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [expr]);
  const save = async () => {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await api(s ? `/api/schedules/${s.id}` : `/api/conversations/${chat}/schedules`, {
        method: s ? 'PATCH' : 'POST', body: { prompt: prompt.trim(), cron: expr },
      });
      toast(s ? 'Schedule updated' : 'Schedule added');
      close();
      await reload();
    } catch (e) { setError(e.message); setBusy(false); }
  };
  const title = s ? 'Edit schedule' : 'New schedule';
  const current = preview?.expr === expr ? preview : null;
  return html`<${Modal} open label=${title} class="dialog schedule-dialog" onClose=${() => { if (!busy) close(); }}>
    <div class="dialog-body">
      <div class="dialog-head"><h2><${Icon} name="clock" />${title}</h2>
        <button class="icon-btn" aria-label="Close" disabled=${busy} onClick=${close}><${Icon} name="x" /></button></div>
      ${s ? html`<div class="dim small">${s.project} / ${s.title || 'New chat'}${!s.enabled && ' · Paused'}</div>`
        : convId ? html`<div class="dim small">${findConv(convId)?.conv.title || 'This chat'}</div>`
        : html`<${ChatField} selected=${chat} choose=${setChat} disabled=${busy} />`}
      <${Field} label="Prompt"><textarea rows="4" maxLength="100000" value=${prompt} disabled=${busy} onInput=${e => setPrompt(e.currentTarget.value)}
        placeholder="What should the agent do each time?"></textarea><//>
      <${Field} label="Repeat" hint=${current?.timeZone ? `Server time · ${current.timeZone}` : 'Uses the server time zone'}>
        <select value=${custom ? '' : cron} disabled=${busy} onChange=${e => {
          const value = e.currentTarget.value;
          setCustom(!value);
          if (value) setCron(value);
        }}>
          ${PRESETS.map(([v, l]) => html`<option value=${v}>${l}</option>`)}<option value="">Custom cron</option>
        </select><//>
      ${custom && html`<${Field} label="Cron expression" hint="Minute, hour, day of month, month, day of week">
        <input class="mono" maxLength="200" value=${cron} disabled=${busy} onInput=${e => setCron(e.currentTarget.value)} /><//>`}
      <div class="schedule-preview" aria-live="polite">
        ${!expr ? 'Enter a cron expression.' : !current ? html`<${Skeleton} kind="line" label="Checking upcoming runs" />`
          : current.error ? html`<span class="err">${current.error}</span>`
          : html`<strong>${s && !s.enabled ? 'If resumed' : 'Next runs'} · ${zone}</strong>
            <div>${current.next.map(at => html`<span>${dateTime(at)}</span>`)}</div>`}
      </div>
      <p class="dim small">If the prompt is still queued at the next run, that run is skipped.</p>
      ${error && html`<div class="form-error" role="alert">${error}</div>`}
      <div class="row end"><button class="btn" disabled=${busy} onClick=${close}>Cancel</button>
        <${AsyncButton} class="btn primary" icon=${s ? 'check' : 'plus'} onClick=${save}
          disabled=${!prompt.trim() || !expr || (!s && !chat) || busy}>${s ? 'Save changes' : 'Add schedule'}<//></div>
    </div>
  <//>`;
}

function ScheduleList({ convId }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [form, setForm] = useState(null);
  const request = useRef(0);
  const load = async () => {
    const seq = ++request.current;
    setError('');
    try {
      const next = await api(convId ? `/api/conversations/${convId}/schedules` : '/api/schedules');
      if (seq !== request.current) return;
      setItems(next);
      if (convId) refreshScheduleCount();
      else updateCounts(next);
    } catch (e) { if (seq === request.current) setError(e.message); }
  };
  useEffect(() => { load(); return () => { request.current++; }; }, [convId]);
  const active = items?.filter(s => s.enabled).length;
  const visible = scheduleAgenda(items || [], filter, query);
  const reset = () => { setFilter('all'); setQuery(''); };
  const countLabel = (name, count) => html`<span>${name}${count != null && html` <span class="schedule-count">${count}</span>`}</span>`;
  const add = html`<button class=${cx('btn', convId ? 'sm' : 'primary')} aria-label="New schedule" title="New schedule" onClick=${() => setForm({})}><${Icon} name="plus" /><span>New schedule</span></button>`;
  return html`
    ${convId ? html`<div class="schedule-pane-head">${add}</div>` : html`
      <header class="chat-head">
        <button class="icon-btn sidebar-toggle" aria-label="Show sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>
        <h1>Scheduled prompts</h1><div class="spacer"></div>
        <button class="icon-btn" title="Refresh schedules" aria-label="Refresh schedules" onClick=${load}><${Icon} name="refresh-cw" /></button>${add}
      </header>
      <div class="schedule-tools">
        <${Seg} label="Schedule status" value=${filter} onChange=${setFilter} options=${[
          ['all', countLabel('All', items?.length)], ['active', countLabel('Active', active)],
          ['paused', countLabel('Paused', items && items.length - active)],
        ]} />
        <label class="schedule-search"><${Icon} name="search" /><input type="search" aria-label="Search schedules" placeholder="Search schedules" value=${query} onInput=${e => setQuery(e.currentTarget.value)} /></label>
      </div>`}
    <div class="schedule-scroll"><div class="schedule-list">
      ${error && html`<div class="form-error" role="alert">${error} <button class="btn" onClick=${load}>Try again</button></div>`}
      ${items == null ? !error && html`<${Skeleton} kind="schedule" rows=${convId ? 2 : 4} label="Loading schedules" />`
        : visible.length ? visible.map(s => html`<${ScheduleCard} key=${s.id} s=${s} overview=${!convId} reload=${load} edit=${item => setForm({ item })} />`)
        : items.length ? html`<${Empty} icon="search" title="No matching schedules"><button class="btn sm" onClick=${reset}>Clear filters</button><//>`
        : convId ? html`<p class="dim small">No scheduled prompts in this chat.</p>`
        : html`<${Empty} icon="clock" title="No scheduled prompts">Create a schedule to send a recurring prompt to a chat.<//>`}
    </div></div>
    ${form && html`<${ScheduleForm} s=${form.item} convId=${convId} close=${() => setForm(null)} reload=${async () => {
      if (!form.item) reset();
      await load();
    }} />`}
  `;
}

export const SchedulesPane = ({ id }) => html`<div class="schedule-pane"><${ScheduleList} key=${id} convId=${id} /></div>`;
export const SchedulesView = () => html`<main class="main schedules-page"><${ScheduleList} /></main>`;
