// Checkpoints: the folder as it was right before and right after each agent turn, taken by the server without touching
// the branch or the index. A turn opens to the files it changed and their diffs, and the files can be put back as they
// were before it (or right after it). A restore can itself be undone.
import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Icon, Seg } from './ui.js';
import { guarded } from './store.js';
import { DiffView, diffStats } from './diff.js';
import { dateTime, plural } from './format.js';

const LETTER = { A: 'a', D: 'd', R: 'r' };

function TurnFiles({ id, turn, mode }) {
  const [selected, setSelected] = useState(null);
  const [diffs, setDiffs] = useState({});
  const preview = useRef(null);
  const active = diffs[selected];
  useLayoutEffect(() => {
    if (selected && active) preview.current?.scrollIntoView({ block: 'nearest' });
  }, [selected, active]);
  const show = (path) => {
    setSelected(selected === path ? null : path);
    if (selected === path || (path in diffs && !diffs[path]?.error)) return;
    setDiffs((d) => ({ ...d, [path]: null }));
    api(`/api/conversations/${id}/git/checkpoints/${turn.turn}/diff?path=${encodeURIComponent(path)}`)
      .then((r) => setDiffs((d) => ({ ...d, [path]: r })), (e) => setDiffs((d) => ({ ...d, [path]: { error: e.message } })));
  };
  if (!turn.files.length) return html`<div class="dim small cp-none">This turn changed no files.</div>`;
  return html`<div class="stash-files">${turn.files.map((f) => {
    const d = diffs[f.path];
    const st = d?.diff ? diffStats(d.diff) : null;
    return html`<div key=${f.path} ref=${selected === f.path ? preview : null}>
      <button aria-expanded=${selected === f.path} class=${cx('file', selected === f.path && 'selected')} onClick=${() => show(f.path)}>
        <span class=${cx('fstat', LETTER[f.status] || 'm')}>${f.status}</span>
        <span class="fpath" title=${f.path}>${f.from ? `${f.from} → ` : ''}${f.path}</span>
        ${st && html`<span class="diffstat">${st.add > 0 && html`<b class="add">+${st.add}</b>`}${st.del > 0 && html`<b class="del">−${st.del}</b>`}</span>`}
        <${Icon} name=${selected === f.path ? 'chevron-down' : 'chevron-right'} class="tiny" />
      </button>
      ${selected === f.path && html`<div class="stash-diff">${d == null
        ? html`<${Skeleton} kind="diff" mode=${mode} rows=${12} label="Loading diff" />`
        : d.error ? html`<div class="form-error" role="alert">${d.error}</div>`
          : html`<${DiffView} diff=${d.diff} path=${f.path} mode=${mode} />`}</div>`}
    </div>`;
  })}</div>`;
}

export function Checkpoints({ id, onClose, onDone }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const [mode, setMode] = useState(innerWidth > 1100 ? 'split' : 'unified');
  const load = () => api(`/api/conversations/${id}/git/checkpoints`).then(setData, (e) => setError(e.message));
  useEffect(() => { load(); }, [id]);

  const restore = (t, to) => guarded(async () => {
    if (!await confirmDialog({
      title: to === 'before' ? 'Undo this turn?' : 'Go back to right after this turn?',
      message: `The files go back to how they were ${to === 'before' ? 'just before' : 'right after'} this turn: changes made since then, by you or later turns, are undone too. Commits and branches stay as they are.\n\nYou can undo the restore afterwards.`,
      confirmText: 'Restore', danger: true,
    })) return;
    const r = await api(`/api/conversations/${id}/git/checkpoints/${t.turn}/restore`, { method: 'POST', body: { to } });
    await load();
    await onDone(r.files ? `Restored ${plural(r.files, 'file')}` : 'Nothing to restore: the files already match');
  });
  const undo = guarded(async () => {
    const r = await api(`/api/conversations/${id}/git/checkpoints/undo`, { method: 'POST' });
    await load();
    await onDone(`Restore undone (${plural(r.files, 'file')})`);
  });

  return html`<div class="dialog-body git-stashes">
    <div class="dialog-head"><h2><${Icon} name="history" />Agent checkpoints</h2>
      <div class="spacer"></div>
      ${open != null && html`<${Seg} small label="Diff layout" value=${mode} onChange=${setMode} options=${[['unified', 'Unified'], ['split', 'Split']]} />`}
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <div class="stash-create">
      <div class="stash-hint">Review the files changed in each turn. Restore the folder to just before or after that turn.</div>
      ${data?.undo && html`<div class="row"><${AsyncButton} class="btn ghost sm" icon="rotate-ccw" title="Put the files back as they were before the last restore" onClick=${undo}>Undo the last restore<//></div>`}
    </div>
    ${error && html`<div role="alert" class="form-error">${error}</div>`}
    <div class="stash-list">
      ${!data ? !error && html`<${Skeleton} kind="stashes" rows=${3} label="Loading checkpoints" />`
        : !data.checkpoints.length ? html`<div class="stash-empty"><${Icon} name="history" /><strong>No checkpoints yet</strong>Checkpoints start with the next agent turn in writable projects.</div>`
        : data.checkpoints.map((t, i) => html`<div key=${t.turn} class=${cx('stash', open === t.turn && 'open')}>
          <div class="stash-row">
            <button class="stash-title" aria-expanded=${open === t.turn} onClick=${() => setOpen(open === t.turn ? null : t.turn)} title=${t.prompt}>
              <${Icon} name=${open === t.turn ? 'chevron-down' : 'chevron-right'} class="tiny" />
              <span class="stash-msg">${t.prompt}</span>
              <span class="dim small">${t.files.length ? plural(t.files.length, 'file') : 'no files'} · ${dateTime(t.started_at)}${i === 0 ? ' · latest' : ''}</span>
            </button>
            ${t.files.length > 0 && html`<${AsyncButton} class="btn ghost sm" icon="undo-2" title="Put the files back as they were before this turn" onClick=${restore(t, 'before')}>Undo turn<//>`}
            ${t.files.length > 0 && html`<${AsyncButton} class="btn ghost sm" title="Put the files back as they were right after this turn" onClick=${restore(t, 'after')}>Restore after<//>`}
          </div>
          ${open === t.turn && html`<${TurnFiles} id=${id} turn=${t} mode=${mode} />`}
        </div>`)}
    </div>
  </div>`;
}
