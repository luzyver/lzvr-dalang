// Independent workspace sections, plus a wide diff review and the full Git controls.
import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { AsyncButton, Icon, sheetDrag } from './ui.js';
import { findConv, guarded, setInspectorWidth, toggleInspector, toggleSection, ui } from './store.js';
import { chat, refreshGit } from './chat-view.js';
import { ChangesPane, fileStatus, splitPath, useChanges } from './git.js';
import { DiffView } from './diff.js';
import { plural } from './format.js';
import { SchedulesPane, schedulesByChat } from './schedules.js';
import { AgentSummary, AgentsPane, descendants, rootOf } from './agent-tree.js';

function InfoPane({ id }) {
  const c = chat.conv.value;
  chat.version.value; // the account comes from the thread model
  const project = findConv(id)?.project;
  const rows = [
    ['Project', project?.name],
    ['Agent', c?.backend === 'claude' ? 'Claude Code' : 'Codex'],
    ['Account', chat.model.account || '—'],
    ['Folder', c?.worktree || project?.path],
    ['Branch', c?.branch && `${c.branch}${c.base_branch ? ` (from ${c.base_branch})` : ''}`],
    ['Sandbox', project?.sandbox],
    ['Access', project && `${project.access}${project.access !== 'all' && project.members?.length ? ' + selected users' : ''}`],
    ['Model', c?.model || 'default'],
    ['Effort', c?.effort || 'default'],
    ['Session', c?.thread_id],
    ['Chat id', id],
  ].filter(([, v]) => v);
  return html`<dl class="info">${rows.map(([k, v]) => html`<dt>${k}</dt><dd class=${cx(/Folder|Session|Chat id|Branch/.test(k) && 'mono')}>${v}</dd>`)}</dl>`;
}


/** The inspector's left edge: drag it, or focus it and use the arrow keys, to make the column wider or narrower. */
function ResizeHandle() {
  const drag = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    document.documentElement.classList.add('resizing');
    const move = (m) => setInspectorWidth(innerWidth - m.clientX);
    const up = () => {
      el.removeEventListener('pointermove', move);
      document.documentElement.classList.remove('resizing');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up, { once: true });
    el.addEventListener('pointercancel', up, { once: true });
  };
  const key = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    // A saved width may have been capped by CSS after the window shrank.
    const width = e.currentTarget.parentElement.getBoundingClientRect().width;
    const step = e.shiftKey ? 96 : 24;
    setInspectorWidth(width + (e.key === 'ArrowLeft' ? step : -step));
  };
  return html`<div class="insp-resize" role="separator" aria-orientation="vertical" aria-label="Resize inspector" title="Drag to resize"
    tabindex="0" aria-valuenow=${ui.inspectorWidth.value} onPointerDown=${drag} onKeyDown=${key} onDblClick=${() => setInspectorWidth(340)}></div>`;
}

function Section({ name, label, icon, count, summary, detail, children }) {
  const open = ui.sections.value.has(name);
  const head = useRef(null);
  const wasOpen = useRef(open);
  const reveal = ui.reveal.value;
  useLayoutEffect(() => {
    const justOpened = open && !wasOpen.current;
    wasOpen.current = open;
    if (justOpened && !reveal) head.current.parentElement.scrollIntoView({ block: 'nearest' });
    if (reveal?.name !== name) return;
    head.current.focus({ preventScroll: true });
    head.current.scrollIntoView({ block: 'start' });
    ui.reveal.value = null;
  }, [open, reveal]);
  return html`<section class="workspace-section">
    <button class="section-toggle" ref=${head} aria-expanded=${open} aria-controls=${`workspace-${name}`}
      onClick=${() => toggleSection(name, !open)}>
      <span class="section-icon"><${Icon} name=${icon} /></span>
      <span class="section-label">
        <span>${label}${open && count > 0 && html`<span class="tab-count">${count}</span>`}</span>
        ${!open && summary && html`<small>${summary}</small>`}
      </span>
      ${detail}
      <${Icon} name="chevron-right" class="section-chevron" />
    </button>
    <div class="section-content" id=${`workspace-${name}`} hidden=${!open}>${children}</div>
  </section>`;
}

const Stats = ({ stats }) => stats && html`<span class="diffstat">
  ${stats.add > 0 && html`<b class="add">+${stats.add}</b>`}
  ${stats.del > 0 && html`<b class="del">−${stats.del}</b>`}
</span>`;

const FILE_ICONS = { A: 'file-plus', D: 'file-minus', M: 'file-pen', R: 'file', U: 'triangle-alert' };

function FileSummary({ changes, selected, onPick, files = changes.files }) {
  const active = useRef(null);
  useLayoutEffect(() => { active.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  return html`<div class="change-files">
    ${files.map(f => {
      const [dir, name] = splitPath(f.path);
      const [letter, status] = fileStatus(f.status);
      return html`<button class=${cx('change-entry', selected === f.path && 'selected')} key=${f.path}
        ref=${selected === f.path ? active : null} aria-label=${`${f.path}, ${status}`}
        title=${f.from ? `${f.from} → ${f.path}` : f.path} onClick=${() => onPick(f.path)}>
        <${Icon} class=${cx('file-kind', letter === 'A' && 'add', (letter === 'D' || letter === 'U') && 'del')} name=${FILE_ICONS[letter]} />
        <span class="file-label"><span>${name}</span>${dir && html`<small>${dir.slice(0, -1)}</small>`}</span>
        <${Stats} stats=${changes.stats.get(f.path)} />
      </button>`;
    })}
  </div>`;
}

const PREVIEW_LIMIT = 4;

function ChangesSummary({ changes, review }) {
  const [expanded, setExpanded] = useState(false);
  const { files, s } = changes;
  if (!s) return changes.pending;
  if (!s.repo || !files.length) return html`<div class="workspace-note">
    <${Icon} name=${s.repo ? 'circle-check' : 'folder'} />${s.repo ? 'No uncommitted changes' : 'Not a Git repository'}
  </div>`;
  return html`<${FileSummary} changes=${changes} files=${expanded ? files : files.slice(0, PREVIEW_LIMIT)} onPick=${review} />
    <div class="change-actions">
      ${files.length > PREVIEW_LIMIT && html`<button class="files-more" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
        ${expanded ? 'Show less' : `Show ${files.length - PREVIEW_LIMIT} more`}</button>`}
      <button class="review-link" onClick=${() => review(files[0].path)}>
        Review changes<${Icon} name="chevron-right" class="tiny" />
      </button>
    </div>`;
}

function Review({ changes, path, onPick }) {
  useEffect(() => { if (path) changes.loadDiff(path); }, [path]);
  if (!changes.s) return changes.pending;
  if (!path) return html`<p class="dim">No uncommitted changes.</p>`;
  const diff = changes.diffs[path];
  return html`<div class="review-body">
    <${FileSummary} changes=${changes} selected=${path} onPick=${onPick} />
    <div class="review-code" key=${path}>
      <code title=${path}>${path}</code>
      ${diff == null ? html`<${Skeleton} kind="diff" rows=${12} label="Loading diff" />` : html`<${DiffView} path=${path} diff=${diff} />`}
    </div>
  </div>`;
}

export function Inspector({ id, visible, mobile }) {
  const panel = useRef(null);
  useLayoutEffect(() => {
    if (!mobile || !visible) return;
    const escape = e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open], .menu-pop')) toggleInspector(false);
    };
    panel.current.focus({ preventScroll: true });
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [mobile, visible]);
  const changes = useChanges(id, visible);
  const { s, files, totals } = changes;
  const root = rootOf(id);
  const agents = root ? descendants(root.conv.id) : [];
  const max = ui.inspectorMax.value;
  const mode = ui.review.value;
  const [selected, setSelected] = useState(null);
  const path = files.some(f => f.path === selected) ? selected : files[0]?.path;
  const review = (file) => { setSelected(file); ui.review.value = 'diff'; };
  const git = () => { ui.review.value = 'git'; };
  const back = () => { ui.review.value = null; };
  const [visitedGit, setVisitedGit] = useState(false);
  const [visitedSchedules, setVisitedSchedules] = useState(false);
  const schedules = visible && !mode && ui.sections.value.has('schedules');
  const scheduleCount = schedulesByChat.value.get(id) || 0;
  const conv = chat.conv.value;
  const chatSummary = [conv?.backend === 'claude' ? 'Claude Code' : 'Codex', conv?.model || findConv(id)?.project?.name].filter(Boolean).join(' · ');
  const gitNotice = s?.operation ? 'Resolve ' + s.operation : s?.upstream?.behind ? `${s.upstream.behind} behind` : '';
  // Mount forms on demand and keep unsaved messages when returning to the overview.
  useEffect(() => { if (mode === 'git') setVisitedGit(true); }, [mode]);
  useEffect(() => { if (schedules) setVisitedSchedules(true); }, [schedules]);
  return html`<aside ref=${panel} class=${cx('inspector', mode && 'review-mode')} aria-label="Inspector"
    role=${mobile ? 'dialog' : undefined} aria-modal=${mobile ? 'true' : undefined} tabindex=${mobile ? -1 : undefined}>
    ${!max && html`<${ResizeHandle} />`}
    <div class="insp-head" onPointerDown=${mobile ? e => sheetDrag(e, () => toggleInspector(false)) : undefined}>
      ${mode && html`<button class="icon-btn" aria-label="Back to workspace" title="Back to workspace" onClick=${back}><${Icon} name="chevron-left" /></button>`}
      <strong>${mode === 'diff' ? 'Changes' : mode === 'git' ? 'Git' : 'Workspace'}</strong>
      <div class="insp-actions">
        ${!mode && html`<${AsyncButton} class="icon-btn" title="Refresh changes" icon="refresh-cw" onClick=${guarded(() => refreshGit(id))} />`}
        <button class="icon-btn insp-max-btn" aria-label=${max ? 'Restore inspector' : 'Maximize inspector'} title=${max ? 'Restore' : 'Maximize'} aria-pressed=${max}
          onClick=${() => { ui.inspectorMax.value = !max; }}><${Icon} name=${max ? 'minimize-2' : 'maximize-2'} /></button>
        <button class="icon-btn" aria-label="Close inspector" title="Close" onClick=${() => toggleInspector(false)}><${Icon} name="x" /></button>
      </div>
    </div>
    <div class="insp-body workspace-body" hidden=${!!mode}>
      <${Section} name="changes" label="Changes" icon="git-compare" count=${files.length}
        summary=${!s ? chat.gitError.value || html`<${Skeleton} kind="line" label="Loading changes" />` : !s.repo ? 'Not a Git repository' : files.length ? `${plural(files.length, 'file')} changed` : 'Working tree clean'}
        detail=${html`<${Stats} stats=${totals} />`}>
        <${ChangesSummary} key=${id} changes=${changes} review=${review} />
      <//>
      <${Section} name="agents" label="Agents" icon="bot" count=${agents.length}
        summary=${agents.length ? plural(agents.length, 'sub-agent') : 'Main chat only'} detail=${html`<${AgentSummary} agents=${agents} />`}>
        <${AgentsPane} id=${id} agents=${agents} root=${root} />
      <//>
      <${Section} name="schedules" label="Schedules" icon="clock" count=${scheduleCount}
        summary=${scheduleCount ? plural(scheduleCount, 'scheduled prompt') : 'Schedule a prompt'}>
        ${(schedules || visitedSchedules) && html`<${SchedulesPane} id=${id} />`}
      <//>
      <${Section} name="info" label="Chat info" icon="info" summary=${chatSummary}><${InfoPane} id=${id} /><//>
    </div>
    ${!mode && s?.repo && html`<button class="workspace-branch" title="Git controls and commit" onClick=${git}>
      <${Icon} name="git-branch" /><span>${s.branch || 'detached HEAD'}</span>
      ${gitNotice && html`<small class="warn">${gitNotice}</small>`}
      <${Icon} name="chevron-right" class="tiny" />
    </button>`}
    ${mode === 'diff' && html`<${Review} changes=${changes} path=${path} onPick=${setSelected} />`}
    ${(mode === 'git' || visitedGit) && html`<div class="insp-body git-body" hidden=${mode !== 'git'}><${ChangesPane} id=${id} changes=${changes} /></div>`}
  </aside>`;
}
