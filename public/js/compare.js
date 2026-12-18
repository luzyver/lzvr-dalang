// Compare: two branches, tags or commits side by side, as a Merge Request from one into the other would show them: the
// commits it would bring, and what it changes against their merge base, file by file.
import { Skeleton } from './loading.js';
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { AsyncButton, Icon, Seg } from './ui.js';
import { DiffView } from './diff.js';
import { DiffCount, useDiffPreview } from './diff-preview.js';
import { plural } from './format.js';

const LETTER = { A: 'a', D: 'd', R: 'r' };

export function Compare({ id, remotes, onBack, onOpen }) {
  const [refs, setRefs] = useState([]);
  const [base, setBase] = useState('');
  const [head, setHead] = useState('');
  const [r, setR] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [mode, setMode] = useState(innerWidth > 1100 ? 'split' : 'unified');

  useEffect(() => {
    Promise.all([api(`/api/conversations/${id}/git/branches`), api(`/api/conversations/${id}/git/tags`).catch(() => [])]).then(([b, tags]) => {
      const remote = remotes[0];
      setRefs([...b.local, ...(remote ? b.remote.map((x) => `${remote}/${x}`) : []), ...tags.map((t) => t.name)]);
      // From the checked-out branch into the default one; on the default branch itself, against its remote copy.
      const head0 = b.current || '';
      const main = ['main', 'master'].find((n) => b.local.includes(n) && n !== head0);
      setHead((h) => h || head0);
      setBase((x) => x || main || (remote && head0 ? `${remote}/${head0}` : b.local.find((n) => n !== head0) || ''));
    }, (e) => setError(e.message));
  }, [id]);

  const preview = useDiffPreview(r, `/api/conversations/${id}/git/compare/diff?${r?.q}&path=`, selected);
  const query = `base=${encodeURIComponent(base.trim())}&head=${encodeURIComponent(head.trim())}`;
  const run = async () => {
    setError('');
    try {
      const x = await api(`/api/conversations/${id}/git/compare?${query}`);
      setR({ ...x, q: query });
      setSelected(x.files[0]?.path ?? null);
    } catch (e) { setR(null); setError(e.message); }
  };
  const file = r?.files.find((f) => f.path === selected);
  const d = preview.diff;

  return html`<div class="dialog-head">
      <button class="btn ghost sm" onClick=${onBack}><${Icon} name="chevron-left" />History</button>
      <h2>Compare</h2>
      <div class="spacer"></div>
      ${r?.files.length > 0 && html`<${Seg} small label="Diff layout" value=${mode} onChange=${setMode} options=${[['unified', 'Unified'], ['split', 'Split']]} />`}
    </div>
    <datalist id="compare-refs">${refs.map((x) => html`<option value=${x} />`)}</datalist>
    <form class="row compare-form" onSubmit=${(e) => { e.preventDefault(); run(); }}>
      <label>Base<input class="mono" list="compare-refs" value=${base} onInput=${(e) => setBase(e.currentTarget.value)} placeholder="Target branch, tag or commit" aria-label="Base" /></label>
      <button type="button" class="icon-btn sm" aria-label="Swap" title="Swap" onClick=${() => { setBase(head); setHead(base); }}><${Icon} name="git-compare" /></button>
      <label>Head<input class="mono" list="compare-refs" value=${head} onInput=${(e) => setHead(e.currentTarget.value)} placeholder="Source branch, tag or commit" aria-label="Head" /></label>
      <${AsyncButton} class="btn primary sm" icon="git-compare" disabled=${!base.trim() || !head.trim()} onClick=${run}>Compare<//>
    </form>
    ${error && html`<div class="form-error">${error}</div>`}
    ${r && html`<div class="dim small">${r.commits.length ? `${plural(r.commits.length, 'commit')} on ${r.head} that ${r.base} lacks` : `${r.head} has nothing ${r.base} lacks`}${
      r.behind ? ` · ${r.base} has ${plural(r.behind, 'commit')} ${r.head} lacks` : ''} · ${plural(r.files.length, 'file')} changed</div>
      ${r.commits.length > 0 && html`<div class="log compare-log">${r.commits.map((c) => html`<div key=${c.hash} class="log-row" title="Show what this commit changed" onClick=${() => onOpen(c.hash)}>
        <div class="log-main"><button type="button" class="log-subject" title=${c.subject}>${c.subject}</button>
          <span class="log-meta dim"><span class="mono">${c.hash.slice(0, 7)}</span><span>${c.author}</span></span></div>
      </div>`)}</div>`}
      ${r.files.length > 0 && html`<div class="commit-split commit-changes">
        <select class="commit-picker" aria-label="Changed file" value=${selected} onChange=${(e) => setSelected(e.currentTarget.value)}>
          ${r.files.map((f) => html`<option key=${f.path} value=${f.path}>${f.status} · ${f.path}</option>`)}
        </select>
        <div class="commit-files">${r.files.map((f) => {
          const i = f.path.lastIndexOf('/');
          return html`<button key=${f.path} class=${cx('file', f.path === selected && 'selected')} aria-pressed=${f.path === selected} onClick=${() => setSelected(f.path)}>
            <span class=${cx('fstat', LETTER[f.status] || 'm')}>${f.status}</span>
            <span class="commit-filename" title=${f.path}><strong>${f.path.slice(i + 1)}</strong>
              ${i >= 0 && html`<span>${f.path.slice(0, i)}</span>`}</span>
            <${DiffCount} preview=${preview} path=${f.path} />
          </button>`;
        })}</div>
        <div class="commit-diff">
          ${file && html`<div class="commit-diff-path mono" title=${file.path}>${file.from ? `${file.from} → ` : ''}${file.path}</div>`}
          ${d == null ? html`<${Skeleton} kind="diff" mode=${mode} rows=${12} label="Loading diff" />` : html`<${DiffView} diff=${d} path=${file.path} mode=${mode} />`}
        </div>
      </div>`}`}`;
}
