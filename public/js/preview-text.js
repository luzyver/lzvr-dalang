import { useEffect, useMemo, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { prettyJSON } from './preview-json.js';
import { Markdown, PREVIEW_INLINE_LIMIT } from './markdown.js';
import { copyText } from './code.js';
import { highlight, languageFor } from './highlight.js';

const pageSize = 400;
export default function TextPreview({ blob, filename, ext, fail }) {
  const md = ext === 'md' || ext === 'markdown';
  const [raw, setRaw] = useState(!md);
  const [text, setText] = useState(null);
  const [pretty, setPretty] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState(0);
  const [page, setPage] = useState(0);
  const area = useRef(null);
  useEffect(() => {
    let active = true;
    blob.arrayBuffer().then(bytes => {
      if (!active) return;
      const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (value.includes('\0') || value.split('\n').length > 100000) return fail('Binary or too many lines.');
      setText(value);
    }).catch(() => { if (active) fail('Unable to read UTF-8 text.'); });
    return () => { active = false; };
  }, [blob]);
  const formatted = useMemo(() => ext === 'json' && text != null ? prettyJSON(text) : null, [text, ext]);
  const value = pretty ? formatted : text;
  const lines = useMemo(() => (value || '').split(/\r?\n/), [value]);
  const hits = useMemo(() => {
    const needle = query.toLowerCase();
    return needle ? lines.flatMap((l,i) => l.toLowerCase().includes(needle) ? [i] : []) : [];
  }, [query, lines]);
  const target = hits[match];
  const scrollToMatch = () => area.current?.querySelector('.pv-hit')?.scrollIntoView({ block: 'center' });
  useEffect(() => {
    if (target != null && Math.floor(target / pageSize) === page) scrollToMatch();
    else area.current?.scrollTo(0,0);
  }, [page, target, raw]);
  useEffect(() => { if (target != null) setPage(Math.floor(target / pageSize)); }, [target, query, pretty]);
  if (text == null) return html`<div role="status" class="pv-status">Reading text…</div>`;
  const lang = languageFor(filename);
  const begin = page * pageSize;
  function move(step) {
    if (!hits.length) return;
    const next = (match + step + hits.length) % hits.length;
    const nextPage = Math.floor(hits[next] / pageSize);
    // A single result can be offscreen even when neither state value changes.
    if (next === match && nextPage === page) return scrollToMatch();
    setPage(nextPage);
    setMatch(next);
  }
  // Bound markdown nodes, wide tables and pathological inline patterns.
  const safe = md && text.length <= 150000 && lines.length <= 4000 &&
    lines.every(l => l.length < PREVIEW_INLINE_LIMIT && l.split('|').length <= Math.min(48, 1 + 30000 / lines.length));
  return html`<div class="pv-tools">
    ${md && html`<button class="btn sm" onClick=${() => setRaw(!raw)}>${raw ? 'Preview' : 'Raw'}</button>`}
    ${raw && html`<input type="search" maxlength="256" aria-label="Find text" placeholder="Find text" value=${query}
      onInput=${e => { setMatch(0); setQuery(e.target.value); }}
      onKeyDown=${e => { if (e.key === 'Enter') move(e.shiftKey ? -1 : 1); }} />
      ${query && html`<span>${hits.length ? match+1 : 0} / ${hits.length} lines</span>
        <button class="btn sm" disabled=${!hits.length} onClick=${() => move(-1)}>Prev</button>
        <button class="btn sm" disabled=${!hits.length} onClick=${() => move(1)}>Next</button>`}
      <button class="btn sm" aria-pressed=${wrap} onClick=${() => setWrap(!wrap)}>Wrap</button>
      ${formatted && html`<button class="btn sm" aria-pressed=${pretty} onClick=${() => { setPretty(!pretty); setMatch(0); setPage(0); }}>Pretty print</button>`}
      ${lines.length > pageSize && html`<button class="btn sm" disabled=${!page} onClick=${() => setPage(page-1)}>Earlier</button>
        ${begin+1}–${Math.min(begin+pageSize, lines.length)} / ${lines.length}
        <button class="btn sm" disabled=${begin+pageSize >= lines.length} onClick=${() => setPage(page+1)}>Later</button>`}`}
    <button class="btn sm" onClick=${() => copyText(value)}>Copy</button></div>
    <div ref=${area} class="pv-text" tabindex="0">
      ${!raw ? (safe ? html`<article><${Markdown} text=${text} conversationId=${false} /></article>` : 'Markdown too complex. Choose Raw to read it.')
        : lines.slice(begin, begin + pageSize).map((line, i) => {
          const markup = highlight(line, lang, false);
          return html`<div class=${'pv-line' + (wrap ? ' wrap' : '') + (target === begin+i ? ' pv-hit' : '')}>
            <span aria-hidden="true">${begin+i+1}</span>
            ${markup == null ? html`<code>${line}</code>` : html`<code class="hljs" dangerouslySetInnerHTML=${{ __html: markup }} />`}
          </div>`;
        })}
    </div>`;
}
