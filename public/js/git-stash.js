// Stashes: uncommitted work put aside (new files too) and brought back later, here or in another chat of the same
// repository, since git keeps one list per repository. Each one lists its files, and a file opens to its diff.
import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, confirmDialog, Icon, Seg } from './ui.js';
import { guarded, toast } from './store.js';
import { DiffView } from './diff.js';
import { plural } from './format.js';
import { opNote } from './git-sync.js';

const LETTER = { A: 'a', D: 'd', R: 'r' };
const when = (s) => new Date(s * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function Stashes({ id, branch, changes, onClose, onDone }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState(null); // index of the stash whose files are shown
  const [file, setFile] = useState(null); // { index, path, diff }
  const preview = useRef(null);
  useLayoutEffect(() => {
    if (file && (file.diff != null || file.error)) preview.current?.scrollIntoView({ block: 'nearest' });
  }, [file]);
  const [mode, setMode] = useState(innerWidth > 1100 ? 'split' : 'unified');
  const load = () => {
    setError('');
    setList(null);
    setOpen(null);
    setFile(null);
    return api(`/api/conversations/${id}/git/stashes`).then(setList, (e) => setError(e.message));
  };
  useEffect(() => { load(); }, [id]);

  const push = guarded(async () => {
    await api(`/api/conversations/${id}/git/stashes`, { method: 'POST', body: { message: message.trim() } });
    setMessage('');
    await load();
    await onDone('Changes stashed');
  });
  const apply = (s, pop) => guarded(async () => {
    const r = await api(`/api/conversations/${id}/git/stashes/${s.index}/apply`, { method: 'POST', body: { pop } });
    await load();
    await onDone(opNote(r, pop ? 'Stash brought back and dropped' : 'Stash brought back (kept in the list)'));
  });
  const drop = (s) => guarded(async () => {
    if (!await confirmDialog({ title: 'Drop this stash?', message: `${s.message}\n\nIts changes are gone for good.`, confirmText: 'Drop', danger: true })) return;
    await api(`/api/conversations/${id}/git/stashes/${s.index}/drop`, { method: 'POST' });
    toast('Stash dropped');
    await load();
  });
  const show = (s, path) => {
    if (file?.index === s.index && file.path === path) { setFile(null); return; }
    const pending = { index: s.index, path, diff: null };
    setFile(pending);
    const finish = (result) => setFile((f) => f === pending ? { ...pending, ...result } : f);
    api(`/api/conversations/${id}/git/stashes/${s.index}/diff?path=${encodeURIComponent(path)}`)
      .then((r) => finish({ diff: r.diff }), (e) => finish({ error: e.message }));
  };

  return html`<div class="dialog-body git-stashes">
    <div class="dialog-head"><h2><${Icon} name="archive" />Stashes</h2>
      ${file && html`<${Seg} small label="Diff layout" value=${mode} onChange=${setMode} options=${[['unified', 'Unified'], ['split', 'Split']]} />`}
      <button class="icon-btn" aria-label="Close" onClick=${onClose}><${Icon} name="x" /></button></div>
    <div class="stash-create">
      <div class="stash-context">
        <strong>${changes ? 'Save changes' : 'No changes to stash'}</strong>
        ${branch && html`<span title=${branch}><${Icon} name="git-branch" /><span>${branch}</span></span>`}
      </div>
      ${!!changes && html`<div class="row stash-new">
        <input aria-label="Stash message" value=${message} onInput=${(e) => setMessage(e.currentTarget.value)} placeholder="Stash message (optional)" />
        <${AsyncButton} class="btn primary" icon="archive" busyText="Stashing…" onClick=${push}>Stash ${plural(changes, 'change')}<//>
      </div>
      <span class="stash-hint">Saves all changes, including new files, and resets the working folder to the last commit.</span>`}
    </div>
    <div class="stash-list">
      ${error ? html`<div class="stash-empty" role="alert"><span>${error}</span><button class="btn sm" onClick=${load}>Retry</button></div>`
        : !list ? html`<${Skeleton} kind="stashes" rows=${3} label="Loading stashes" />`
        : !list.length ? html`<div class="stash-empty"><${Icon} name="inbox" /><strong>No stashes yet</strong>
            <span>Stashes saved in any chat using this repository will appear here.</span></div>`
        : html`<div class="stash-summary"><strong>Saved stashes (${list.length})</strong><span>Shared across this repository</span></div>
        ${list.map((s) => html`<div key=${s.index} class=${cx('stash', open === s.index && 'open')}>
          <div class="stash-row">
            <button class="stash-title" title=${s.message} aria-expanded=${open === s.index} onClick=${() => { setOpen(open === s.index ? null : s.index); setFile(null); }}>
              <${Icon} name=${open === s.index ? 'chevron-down' : 'chevron-right'} class="tiny" />
              <span class="stash-msg">${s.message}</span><span class="dim small"><span class="mono">stash@{${s.index}}</span> · ${plural(s.files.length, 'file')} · ${when(s.date)}</span>
            </button>
            <${AsyncButton} class="btn sm" icon="undo-2" title="Restore changes and keep the stash" onClick=${apply(s, false)}>Apply<//>
            <${AsyncButton} class="btn ghost sm" title="Restore changes and remove the stash" onClick=${apply(s, true)}>Pop<//>
            <button class="icon-btn sm danger" aria-label="Drop this stash" title="Drop this stash" onClick=${drop(s)}><${Icon} name="trash-2" /></button>
          </div>
          ${open === s.index && html`<div class="stash-files">
            ${s.files.map((f) => html`<div key=${f.path} ref=${file?.path === f.path ? preview : null}>
              <button class=${cx('file', file?.path === f.path && 'selected')} aria-expanded=${file?.path === f.path} onClick=${() => show(s, f.path)}>
                <span class=${cx('fstat', LETTER[f.status] || 'm')}>${f.status}</span>
                <span class="fpath" title=${f.path}>${f.from ? `${f.from} → ` : ''}${f.path}</span>
                <${Icon} class="tiny" name=${file?.path === f.path ? 'chevron-down' : 'chevron-right'} />
              </button>
              ${file?.path === f.path && html`<div class="stash-diff">${file.error ? html`<div class="form-error" role="alert">${file.error}</div>` : file.diff == null
                ? html`<${Skeleton} kind="diff" mode=${mode} rows=${12} label="Loading diff" />` : html`<${DiffView} diff=${file.diff} path=${f.path} mode=${mode} />`}</div>`}
            </div>`)}
          </div>`}
        </div>`)}`}
    </div>
  </div>`;
}
