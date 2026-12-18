// Rendering a chat's thread: prompts, answers, foldable groups of tool steps, notes and what is running now.
import { Skeleton, useNear } from './loading.js';
import { Component } from '../vendor/preact.js';
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { Icon, Menu, MenuItem, Modal, Seg, BusyDots } from './ui.js';
import { Markdown } from './markdown.js';
import { DiffPath, DiffView, diffStats } from './diff.js';
import { copyText } from './code.js';
import { downloadFile, fetchBlob } from './api.js';
import { toast } from './store.js';
import { clock, duration, plural, tokens, usageTitle } from './format.js';
import { fullStep } from './stream.js';

/** Re-renders every second: for "running for 2m 14s". */
export function Elapsed({ since }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return since ? duration(Date.now() - since).replace(/\.\ds$/, 's') : '';
}

const CHANGE_LABEL = { add: 'Created', write: 'Wrote', delete: 'Deleted', update: 'Edited', edit: 'Edited' };
const CHANGE_ICON = { add: 'file-plus', write: 'file-plus', delete: 'file-minus' };
const slashes = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
/** `path` relative to the folder the chat works in, when it lies inside it. */
const relative = (path, root) => {
  const p = slashes(path);
  const r = slashes(root);
  return r && p.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? p.slice(r.length + 1) : p;
};

function DiffStat({ add, del }) {
  return html`<span class="diffstat">${add > 0 && html`<b class="add">+${add}</b>`}${del > 0 && html`<b class="del">−${del}</b>`}</span>`;
}

/** Previous / next step of the same kind, a click (or ← →) away; `onKeyDown` goes on the dialog. */
function useStepNav(list, current, onPick) {
  const i = list.indexOf(current);
  const step = (by) => { const f = list[i + by]; if (f) onPick(f.id); };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'k') { e.preventDefault(); step(-1); }
    if (e.key === 'ArrowRight' || e.key === 'j') { e.preventDefault(); step(1); }
  };
  const what = current.kind === 'file' ? 'file' : 'command';
  const nav = list.length > 1 && html`<div class="diff-nav">
    <button class="icon-btn sm" aria-label=${`Previous ${what}`} title=${`Previous ${what} (←)`} disabled=${i <= 0} onClick=${() => step(-1)}><${Icon} name="chevron-left" /></button>
    <span class="dim small">${i + 1} / ${list.length}</span>
    <button class="icon-btn sm" aria-label=${`Next ${what}`} title=${`Next ${what} (→)`} disabled=${i >= list.length - 1} onClick=${() => step(1)}><${Icon} name="chevron-right" /></button>
  </div>`;
  return [nav, onKeyDown];
}

/** The step in full: one whose long output the server cut is fetched while shown (null until it is). */
function useFull(s, conversationId) {
  const [full, setFull] = useState(null);
  useEffect(() => {
    setFull(null);
    if (!s?.cut || !conversationId) return undefined;
    let live = true;
    fullStep(conversationId, s).then((f) => { if (live) setFull(f); }, (e) => { if (live) { setFull(s); toast(e.message, 'err'); } });
    return () => { live = false; };
  }, [s?.id, conversationId]);
  return s?.cut && conversationId ? full : s;
}

const stepStat = (s) => s.stat || diffStats(s.diff);
const Loading = () => html`<${Skeleton} kind="code" rows=${8} label="Loading details" />`;

const ExitCode = ({ exit }) => (exit == null ? null
  : html`<span class=${cx('exit', exit === 0 ? 'ok' : 'bad')}><${Icon} name=${exit === 0 ? 'check' : 'x'} />exit ${exit}</span>`);

/** A file step's diff in a dialog, like the Changes tab's, with the turn's other changed files a click away. */
function StepDiffDialog({ list, current, root, conversationId, onPick, onClose }) {
  const [mode, setMode] = useState(innerWidth > 1100 ? 'split' : 'unified');
  const [nav, onKeyDown] = useStepNav(list, current, onPick);
  const full = useFull(current, conversationId);
  const path = current.movePath || current.path;
  return html`<div class="diff-dialog" tabindex="-1" onKeyDown=${onKeyDown}>
    <div class="diff-dialog-head">
      <${Icon} name=${CHANGE_ICON[current.change] || 'file-pen'} />
      <${DiffPath} path=${relative(path, root)} from=${current.movePath && relative(current.path, root)} />
      <${DiffStat} ...${stepStat(current)} />
      <div class="spacer"></div>
      <${Seg} small label="Diff layout" value=${mode} onChange=${setMode} options=${[['unified', 'Unified'], ['split', 'Split']]} />
      ${nav}
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button>
    </div>
    <div class="diff-dialog-body">${full ? html`<${DiffView} diff=${full.diff} path=${path} mode=${mode} />` : html`<${Loading} />`}</div>
  </div>`;
}

/** A command step and its output in a dialog, with the turn's other commands a click away. */
function StepCommandDialog({ list, current, conversationId, onPick, onClose }) {
  const [nav, onKeyDown] = useStepNav(list, current, onPick);
  const [wrap, setWrap] = useState(true);
  const full = useFull(current, conversationId);
  const command = full?.command ?? current.command;
  const output = full?.output;
  return html`<div class="command-dialog" tabindex="-1" onKeyDown=${onKeyDown}>
    <div class="command-head">
      <h2><${Icon} name="terminal" />Command</h2>
      <${ExitCode} exit=${current.exit} />
      <div class="spacer"></div>
      ${nav}
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button>
    </div>
    <div class="command-input">
      <code key=${current.id} class="step-cmd">${command || 'Command unavailable'}</code>
      <button class="icon-btn" aria-label="Copy command" title="Copy command" disabled=${!command || !full}
        onClick=${() => copyText(command, 'Command copied')}><${Icon} name="copy" /></button>
    </div>
    <div class="command-tools">
      <strong>Output</strong>
      <div class="spacer"></div>
      ${output && html`<button class="icon-btn" aria-label="Wrap output" aria-pressed=${wrap} title="Wrap output"
        onClick=${() => setWrap(!wrap)}><${Icon} name="wrap-text" /></button>
        <button class="icon-btn" aria-label="Copy output" title="Copy output" onClick=${() => copyText(output, 'Output copied')}><${Icon} name="copy" /></button>`}
    </div>
    ${!full ? html`<${Loading} />` : output
      ? html`<pre key=${current.id} class=${cx('command-output', wrap && 'wrapped')} tabindex="0" aria-label="Command output">${output}</pre>`
      : html`<div class="diff-empty">No output.</div>`}
  </div>`;
}

/** A thought, in full once opened. */
function Reasoning({ s, conversationId }) {
  const full = useFull(s, conversationId);
  return html`<div class="step-body"><div class="reasoning">${full ? full.text : html`<${Skeleton} kind="code" rows=${3} />`}</div></div>`;
}

/** What a tool call sent and got back, in full once opened. */
function ToolBody({ s, conversationId }) {
  const full = useFull(s, conversationId);
  return html`<div class="step-body">${!full ? html`<${Skeleton} kind="code" />` : full.body ? html`<pre class="output">${full.body}</pre>` : html`<div class="reasoning">No output.</div>`}</div>`;
}

function Step({ s, root, conversationId, onOpen }) {
  const [open, setOpen] = useState(false);
  let icon;
  let label;
  let detail;
  let side = null;
  let body = null;
  let pops = false; // opens in a dialog rather than inline
  if (s.kind === 'command') {
    icon = 'terminal';
    label = 'Ran';
    detail = s.command || 'command';
    side = html`<${ExitCode} exit=${s.exit} />`;
    pops = true;
  } else if (s.kind === 'file') {
    icon = CHANGE_ICON[s.change] || 'file-pen';
    label = CHANGE_LABEL[s.change] || 'Changed';
    detail = s.movePath ? `${relative(s.path, root)} → ${relative(s.movePath, root)}` : relative(s.path, root);
    side = html`<${DiffStat} ...${stepStat(s)} />`;
    pops = !!s.diff || s.cut;
  } else if (s.kind === 'reasoning') {
    icon = 'lightbulb';
    label = 'Thought';
    detail = s.text.split('\n')[0].slice(0, 160);
    body = html`<${Reasoning} s=${s} conversationId=${conversationId} />`;
  } else {
    icon = 'wrench';
    label = s.tool;
    detail = s.text;
    if (s.failed) side = html`<span class="exit bad"><${Icon} name="x" />failed</span>`;
    if (s.body || s.cut) body = html`<${ToolBody} s=${s} conversationId=${conversationId} />`;
  }
  if (s.elapsed != null) side = html`${side}<span class="step-time">${duration(s.elapsed)}</span>`;
  if (pops) return html`<li class="step expandable">
    <button class="step-line" aria-haspopup="dialog" onClick=${() => onOpen(s.id)}>
      <${Icon} name=${icon} /><span class="step-label">${label}</span><code title=${detail}>${detail}</code>${side}
    </button>
  </li>`;
  return html`<li class=${cx('step', open && 'open', body && 'expandable')}>
    <button class="step-line" disabled=${!body} aria-expanded=${body ? open : undefined} onClick=${() => setOpen(!open)}>
      <${Icon} name=${icon} /><span class="step-label">${label}</span><code title=${detail}>${detail}</code>${side}
    </button>
    ${open && body}
  </li>`;
}

function Prompt({ b, hit, onReuse }) {
  const initials = b.author?.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join('').toUpperCase();
  return html`<div class=${cx('block', hit && 'hit')} data-event=${b.eventId}>
    <div class="msg user">
      ${b.files.length > 0 && html`<div class="msg-files">${b.files.map((p) => html`<${Attachment} key=${p} path=${p} />`)}</div>`}
      ${b.text && html`<div class="bubble">${b.text}</div>`}
      <div class="msg-meta">
        ${b.text && html`<button class="icon-btn sm reuse" aria-label="Reuse prompt" title="Insert text into draft" onClick=${() => onReuse(b.text)}><${Icon} name="pencil" /></button>`}
        ${b.author && html`<span class="msg-author" title=${b.author}>${b.author}</span>`}
        ${b.resumed && 'Continued after a restart · '}${clock(b.at)}
        ${initials && html`<span class="prompt-avatar" aria-hidden="true">${initials}</span>`}
      </div>
    </div>
  </div>`;
}

function Answer({ b, focusEvent, conversationId }) {
  return html`<div class=${cx('block', b.eventId === focusEvent && 'hit')} data-event=${b.eventId}>
    <${Markdown} text=${b.text} conversationId=${conversationId} />
  </div>`;
}

/** A bounded preview. Never download full files while replaying a whole chat. */
function ChangePreview({ files, root, onOpen }) {
  const [selected, select] = useState(null);
  const file = files.find((f) => f.id === selected) || files[0];
  const path = relative(file.movePath || file.path, root);
  const name = path.split('/').at(-1);
  const ext = name.match(/\.([a-z0-9]{1,4})$/i)?.[1]?.toUpperCase();
  const label = html`<span class="file-kind">${ext || html`<${Icon} name="file" />`}</span>
    <code title=${path}><span>${path.slice(0, -name.length)}</span><strong>${name}</strong></code>`;
  return html`<div class="change-preview">
    <div class="change-tools">
      ${files.length > 1 ? html`<${Menu} label="Choose file change" icon="chevron-down" text=${label} buttonClass="choose-change" align="start">
        ${files.map((f) => html`<${MenuItem} key=${f.id} icon=${f.id === file.id ? 'check' : 'file'} onClick=${() => select(f.id)}>
          ${relative(f.movePath || f.path, root)} · ${clock(f.at)}
        <//>`)}
      <//>` : label}
      <${DiffStat} ...${stepStat(file)} />
      ${file.diff && html`<button class="icon-btn sm" title="Copy patch" aria-label="Copy patch" onClick=${() => copyText(file.diff)}><${Icon} name="copy" /></button>`}
      <button class="icon-btn sm" title="Open full diff" aria-label="Open full diff" onClick=${() => onOpen(file.id)}><${Icon} name="maximize-2" /></button>
    </div>
    ${file.cut ? html`<button class="btn ghost" onClick=${() => onOpen(file.id)}>Open large diff<${Icon} name="chevron-right" /></button>`
      : html`<${DiffView} key=${file.id} diff=${file.diff} path=${path} />`}
  </div>`;
}

function LiveCommand({ live }) {
  return html`<div class="live-command" aria-label=${live.label}>
    <div><${Icon} name=${live.label === 'Running' ? 'terminal' : 'wrench'} /><code>${live.detail}</code></div>
    ${live.output && html`<pre>${live.output.trimEnd().split('\n').slice(-4).join('\n')}</pre>`}
  </div>`;
}

function Activity({ model, steps, onOpen, root, conversationId }) {
  const { plan, live, liveSince } = model;
  const done = plan.filter((p) => p?.completed).length;
  const current = plan.findIndex((p) => !p?.completed);
  const inline = current >= 0 && !!live?.detail;
  const planList = useRef(null);
  useEffect(() => {
    const list = planList.current;
    const row = list?.querySelector('.current');
    if (row && list.scrollHeight > list.clientHeight) list.scrollTop = Math.max(0, row.offsetTop - 40);
  }, [current, inline]);
  return html`<div class="activity">
    ${plan.length > 0 ? html`<div class="plan-title"><strong>${plan[current]?.text || 'Plan'}</strong><span>${done} of ${plan.length} complete</span></div>
      <div class="plan-track" aria-hidden="true">${plan.map((p, i) => html`<i class=${p?.completed ? 'done' : i === current ? 'current' : ''}></i>`)}</div>
      <ol class="plan-list" ref=${planList}>${plan.map((p, i) => html`<li class=${i === current ? 'current' : p?.completed ? 'done' : ''}>
        <div class="plan-row">
          <${Icon} name=${p?.completed ? 'check' : i === current ? 'play' : 'circle-dashed'} />
          <span>${p?.text}</span>${!p?.completed && i !== current && html`<small>Pending</small>`}
          ${i === current && inline && liveSince && html`<span class="step-time"><${Elapsed} since=${liveSince} /></span>`}
        </div>
        ${i === current && inline && html`<${LiveCommand} live=${live} />`}
      </li>`)}</ol>`
      : steps.length > 0 && html`<ol class="steps recent">${steps.slice(-5).map((s) => html`<${Step} key=${s.id} s=${s} root=${root} conversationId=${conversationId} onOpen=${onOpen} />`)}</ol>`}
    ${!inline && html`<div class="live" role="status">
      <${BusyDots} /><strong>${live?.label || 'Working'}</strong>
      ${liveSince && live && html`<span class="step-time"><${Elapsed} since=${liveSince} /></span>`}
    </div>`}
    ${!inline && live?.detail && html`<${LiveCommand} live=${live} />`}
  </div>`;
}

function Timeline({ items, root, conversationId, focusEvent, onOpen, timeline }) {
  return html`<ol class="steps timeline" ref=${timeline}>
    ${items.map((s) => s.type === 'agent'
      ? html`<li key=${s.key} class="interim"><${Answer} b=${s} focusEvent=${focusEvent} conversationId=${conversationId} />
          <button class="icon-btn sm" aria-label="Copy update" onClick=${() => copyText(s.text)}><${Icon} name="copy" /></button></li>`
      : html`<${Step} key=${s.id} s=${s} root=${root} conversationId=${conversationId} onOpen=${onOpen} />`)}
  </ol>`;
}

function Response({ turn, active, root, conversationId, backend, focusEvent }) {
  const { prompt, answer, history, notes } = turn;
  const [expanded, setExpanded] = useState(null);
  const [viewing, setViewing] = useState(null);
  const [replay, setReplay] = useState(null);
  const head = useRef(null);
  const timeline = useRef(null);
  const steps = history.filter((s) => s.kind);
  const files = steps.filter((s) => s.kind === 'file' && (s.diff || s.cut));
  const commands = steps.filter((s) => s.kind === 'command');
  const current = steps.find((s) => s.id === viewing);
  const list = current?.kind === 'command' ? commands : files;
  const hit = focusEvent != null && history.some((s) => s.eventId === focusEvent);
  const open = (expanded && expanded.focusEvent === focusEvent ? expanded.open : hit) || replay != null;
  useEffect(() => { setReplay(null); }, [focusEvent]);
  const latest = answer || history.findLast((s) => s.type === 'agent');
  const time = answer?.at ?? history.at(-1)?.at;
  const took = time - prompt?.at;
  const claude = (prompt?.backend || backend) === 'claude';
  const u = latest?.usage;
  const hasBody = !!(latest || active || history.length);
  const passed = notes.findLast((n) => n.kind === 'review.passed');
  const finished = commands.filter((s) => s.exit != null);
  const failed = finished.filter((s) => s.exit !== 0);
  const toggle = () => { setReplay(null); setExpanded({ focusEvent, open: !open }); };
  useEffect(() => {
    if (replay == null) return;
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
    const timer = setTimeout(() => setReplay(replay < history.length ? replay + 1 : null), 1150);
    return () => clearTimeout(timer);
  }, [replay, history.length]);
  const play = () => {
    setExpanded({ focusEvent, open: true });
    setReplay(1);
    head.current?.scrollIntoView({ block: 'start' });
  };
  const common = { root, conversationId, onOpen: setViewing };
  return html`<section class="msg agent">
    ${hasBody && html`<div class="response-head" ref=${head}>
      <span class="agent-mark"><${Icon} name=${claude ? 'asterisk' : 'terminal'} /></span>
      <strong>${claude ? 'Claude Code' : 'Codex'}</strong>
      ${active ? html`<span class="working">Working</span>` : html`<span class="msg-meta">${clock(time)}</span>`}
      <div class="spacer"></div>
      ${history.length > 0 && html`<button class="activity-toggle" aria-expanded=${open} onClick=${toggle} title="Activity history">
        <${Icon} name="history" />${replay != null ? `Stop replay · ${replay}/${history.length}` : steps.length ? plural(steps.length, 'step') : 'Updates'}
        ${!active && took >= 1000 && ` · ${duration(took)}`}<${Icon} name="chevron-down" class="tiny" />
      </button>`}
      ${active && html`<span class="run-time"><${Icon} name="clock" /><${Elapsed} since=${active.startedAt ?? prompt?.at} /></span>`}
    </div>`}
    <div class="response-body">
      ${open && html`<${Timeline} ...${common} timeline=${timeline} items=${replay == null ? history : history.slice(0, replay)} focusEvent=${focusEvent} />`}
      ${(answer || (!open && latest)) && html`<${Answer} b=${latest} focusEvent=${focusEvent} conversationId=${conversationId} />`}
      ${active && html`<${Activity} ...${common} model=${active} steps=${open ? [] : steps} />`}
      ${!active && files.length > 0 && html`<${ChangePreview} files=${files} root=${root} onOpen=${setViewing} />`}
      ${!active && (finished.length > 0 || passed) && html`<div class="run-checks">
        ${finished.length > 0 && html`<button class=${failed.length ? 'failed' : ''} onClick=${() => setViewing((failed[0] || finished.at(-1)).id)}>
          <${Icon} name=${failed.length ? 'circle-x' : 'circle-check'} />
          ${failed.length ? `${plural(failed.length, 'command')} failed` : `${plural(finished.length, 'command')} succeeded`}
        </button>`}
        ${passed && html`<span title=${passed.text}><${Icon} name="shield-check" />${passed.text}</span>`}
      </div>`}
      ${notes.filter((n) => (active || n !== passed) && !(n.kind === 'review.started' && passed)).map((n) => html`<div key=${n.key} class=${cx('note', n.tone)}>
        <${Icon} name=${n.tone === 'err' ? 'circle-alert' : n.tone === 'warn' ? 'triangle-alert' : 'info'} /><span>${n.text}</span></div>`)}
      ${!active && (latest || history.length > 0) && html`<div class="msg-actions">
        ${latest && html`<button aria-label="Copy answer" title="Copy as Markdown" onClick=${() => copyText(latest.text)}><${Icon} name="copy" />Copy</button>`}
        ${history.length > 0 && html`<button onClick=${replay == null ? play : toggle} title="Watch recorded activity without running it again"><${Icon} name=${replay == null ? 'play' : 'square'} />${replay == null ? 'Replay' : 'Stop replay'}</button>`}
        ${u && html`<span class="msg-meta" title=${usageTitle(u)}>${tokens(u.input_tokens)} in · ${tokens(u.output_tokens)} out</span>`}
      </div>`}
    </div>
    <${Modal} open=${!!current} label=${current?.kind === 'command' ? 'Command' : 'Diff'} class="diff-modal" onClose=${() => setViewing(null)}>
      ${current && (current.kind === 'command'
        ? html`<${StepCommandDialog} list=${list} current=${current} conversationId=${conversationId} onPick=${setViewing} onClose=${() => setViewing(null)} />`
        : html`<${StepDiffDialog} list=${list} current=${current} root=${root} conversationId=${conversationId} onPick=${setViewing} onClose=${() => setViewing(null)} />`)}
    <//>
  </section>`;
}

/** Older turns keep their rendered Markdown and diffs while the last one streams. */
export class Turn extends Component {
  shouldComponentUpdate(next) {
    const prev = this.props;
    return !!next.active || prev.active !== next.active || prev.focusEvent !== next.focusEvent ||
      prev.root !== next.root || prev.backend !== next.backend || prev.turn.prompt !== next.turn.prompt ||
      prev.turn.answer !== next.turn.answer || prev.version !== next.version ||
      prev.turn.history.length !== next.turn.history.length || prev.turn.notes.length !== next.turn.notes.length;
  }

  render(props) {
    const { turn, active, focusEvent, onReuse } = props;
    return html`
      ${turn.prompt && html`<${Prompt} b=${turn.prompt} hit=${focusEvent === turn.prompt.eventId} onReuse=${onReuse} />`}
      ${(active || turn.answer || turn.history.length > 0 || turn.notes.length > 0) && html`<${Response} ...${props} />`}
    `;
  }
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** A file sent with a prompt: images as a thumbnail that opens larger, anything else as a chip that downloads it. */
function Attachment({ path }) {
  const [dir, name] = path.split(/[\\/]/).slice(-2);
  const url = `/api/uploads/${encodeURIComponent(dir)}/${encodeURIComponent(name)}`;
  const image = IMAGE.test(name);
  const [preview, near] = useNear();
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  const [actual, setActual] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!image || !near) return;
    let objectUrl = null;
    let live = true;
    fetchBlob(url).then((blob) => { objectUrl = URL.createObjectURL(blob); if (live) setSrc(objectUrl); else URL.revokeObjectURL(objectUrl); })
      .catch(() => live && setFailed(true));
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url, near]);
  const download = () => downloadFile(url, name).catch((e) => toast(e.message, 'err'));
  if (image && !failed) {
    return html`<button ref=${preview} class="msg-thumb" disabled=${!src} title=${name} aria-label=${`Open ${name}`} onClick=${() => { setActual(false); setOpen(true); }}>
        ${src ? html`<img src=${src} alt=${name} />` : html`<${Skeleton} kind="media" label="Loading image" />`}
      </button>
      <${Modal} open=${open} label=${name} class="image-modal" onClose=${() => setOpen(false)}>
        <div class="image-modal-bar"><span class="chip-text" title=${name}>${name}</span>
          <button class="icon-btn" aria-label=${actual ? 'Fit image' : 'Actual size'} title=${actual ? 'Fit image' : 'Actual size'}
            onClick=${() => setActual(!actual)}><${Icon} name=${actual ? 'minimize-2' : 'maximize-2'} /></button>
          <button class="icon-btn" aria-label="Download" title="Download" onClick=${download}><${Icon} name="arrow-down-to-line" /></button>
          <button class="icon-btn" aria-label="Close" onClick=${() => setOpen(false)}><${Icon} name="x" /></button></div>
        <div class=${cx('image-stage', actual && 'actual')} tabindex=${actual ? 0 : -1}><img src=${src} alt=${name} /></div>
      <//>`;
  }
  return html`<button class="chip msg-file" title=${`Download ${name}`} onClick=${download}><${Icon} name="paperclip" /><span class="chip-text">${name}</span></button>`;
}
