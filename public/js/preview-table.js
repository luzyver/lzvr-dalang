import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Icon } from './ui.js';
import { column } from './preview-table-data.js';

let requestId = 0;
const ROW = 30, COL = 164, GUTTER = 68;
const sequence = (start, end) => Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);

/** Local, read-only spreadsheet preview. The worker owns one file for its lifetime. */
export default function PreviewTable({ blob, filename, ext, fail }) {
  const [book, setBook] = useState(null);
  const [active, setActive] = useState(null);
  const worker = useRef();
  const wanted = useRef(0);
  function open(index) {
    wanted.current = index;
    setActive(null);
    worker.current.postMessage({ open: index });
  }
  useLayoutEffect(() => {
    setBook(null);
    setActive(null);
    let parser, timer, stopped = false;
    function stop(message) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      parser?.terminate();
      if (message) fail(message);
    }
    const unavailable = () => stop('Could not load the table preview.');
    try {
      parser = worker.current = new Worker(new URL('./preview-table-worker.js', import.meta.url), { type: 'module' });
      parser.onerror = event => {
        event.preventDefault();
        unavailable();
      };
      parser.onmessageerror = unavailable;
      parser.onmessage = ({ data }) => {
        if (stopped) return;
        if (data.error) return stop(data.error);
        if (data.names) {
          setBook(data.names);
          open(0);
        } else if (data.sheet && data.index === wanted.current) {
          clearTimeout(timer);
          setActive(data);
        }
      };
      timer = setTimeout(() => stop('This table took too long to open.'), 20000);
      parser.postMessage({ blob, ext });
    } catch {
      unavailable();
    }
    return () => stop();
  }, [blob, ext, fail]);

  return html`<div class="pv-table">
    ${active ? html`<${Sheet} key=${active.index} ...${active} worker=${worker.current}
      filename=${filename} />`
      : html`<div class="pv-table-status" role="status">Opening table…</div>`}
    ${book?.length > 1 && html`<div class="pv-table-tabs" role="group" aria-label="Sheets">
      ${book.map((name, i) => html`<button type="button" class="btn ghost sm" key=${i}
        aria-pressed=${active?.index === i} disabled=${!active} onClick=${() => open(i)}>${name}</button>`)}
    </div>`}
  </div>`;
}

function Sheet({ sheet, index, worker, filename }) {
  const { rows, headers, width, merges, delimiter } = sheet;
  const viewport = useRef();
  const [view, setView] = useState({ top: 0, left: 0, height: 0, width: 0 });
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState(null);
  const [{ order, hits }, setResult] = useState({ order: null, hits: [] });
  const [match, setMatch] = useState(0);
  const hit = hits[match];

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    let frame;
    function update() {
      frame = null;
      setView({ top: el.scrollTop, left: el.scrollLeft, height: el.clientHeight, width: el.clientWidth });
    }
    function schedule() {
      frame ??= requestAnimationFrame(update);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    el.addEventListener('scroll', schedule);
    update();
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    const id = ++requestId;
    function receive({ data }) {
      if (data.id !== id) return;
      setMatch(0);
      setResult(data);
    }
    worker.addEventListener('message', receive);
    const timer = setTimeout(() => worker.postMessage({ index, query, sort, id }), query ? 140 : 0);
    return () => {
      clearTimeout(timer);
      worker.removeEventListener('message', receive);
    };
  }, [worker, index, query, sort]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !hit) return;
    el.scrollTop = hit[0] * ROW - Math.max(0, (el.clientHeight - 2 * ROW) / 2);
    el.scrollLeft = hit[1] * COL - Math.max(0, (el.clientWidth - GUTTER - COL) / 2);
  }, [hit]);

  function advance(delta) {
    if (hits.length) setMatch((match + delta + hits.length) % hits.length);
  }
  function sortBy(col) {
    viewport.current.scrollTop = 0;
    setSort(sort?.col !== col ? { col, direction: 1 } : sort.direction === 1 ? { col, direction: -1 } : null);
  }

  const columns = sequence(Math.max(0, Math.floor(view.left / COL) - 2),
    Math.min(width, Math.ceil((view.left + view.width) / COL) + 2));
  const visible = sequence(Math.max(0, Math.floor(view.top / ROW) - 5),
    Math.min(rows.length, Math.ceil((view.top + view.height) / ROW) + 5));
  const rendered = new Set();
  function cell(row, col) {
    const range = merges?.get(row * width + col);
    if (range && rendered.has(range)) return null;
    if (range) rendered.add(range);
    const r = range?.s.r ?? row, c = range?.s.c ?? col;
    const value = rows[order?.[r] ?? r]?.[c];
    const text = value?.text ?? value ?? '';
    const style = {
      left: GUTTER + c * COL + 'px', top: (r - row) * ROW + 'px',
      width: ((range?.e.c ?? c) - c + 1) * COL + 'px', height: ((range?.e.r ?? r) - r + 1) * ROW + 'px',
      backgroundColor: value?.colors?.[0], color: value?.colors?.[1],
      textAlign: value?.numeric ? 'right' : 'left',
    };
    return html`<div key=${c} role="cell" aria-colindex=${c + 2} style=${style} title=${text}
      class=${hit && r === hit[0] && c === hit[1] ? 'pv-table-hit' : ''}>${text}</div>`;
  }
  function heading(c) {
    const dir = sort?.col === c ? sort.direction : 0;
    const label = headers?.[c] || column(c);
    return html`<div key=${c} role="columnheader" aria-colindex=${c + 2}
      aria-sort=${dir ? (dir === 1 ? 'ascending' : 'descending') : undefined}
      style=${{ left: GUTTER + c * COL + 'px', width: COL + 'px' }}>
      ${headers ? html`<button type="button" title=${'Sort by ' + label} onClick=${() => sortBy(c)}>
        <span>${label}</span>${dir === 1 ? '↑' : dir === -1 ? '↓' : '↕'}
      </button>` : label}
    </div>`;
  }
  return html`
    <div class="pv-tools">
      <input type="search" aria-label="Find in sheet" placeholder="Find in sheet" maxlength="200"
        value=${query} onInput=${e => setQuery(e.currentTarget.value)}
        onKeyDown=${e => { if (e.key === 'Enter') { e.preventDefault(); advance(e.shiftKey ? -1 : 1); } }} />
      ${query && html`<span role="status">${hits.length ? (match + 1) + ' / ' + hits.length : 'No matches'}</span>
        <button type="button" class="icon-btn sm" aria-label="Previous match" disabled=${!hits.length}
          onClick=${() => advance(-1)}><${Icon} name="chevron-left" /></button>
        <button type="button" class="icon-btn sm" aria-label="Next match" disabled=${!hits.length}
          onClick=${() => advance(1)}><${Icon} name="chevron-right" /></button>`}
      <span>${rows.length.toLocaleString()} × ${width}${delimiter ? ' · ' + ({ ',': 'Comma', ';': 'Semicolon', '\t': 'Tab', '|': 'Pipe' }[delimiter] || delimiter) : ''}</span>
    </div>
    ${width ? html`<div class="pv-table-scroll" ref=${viewport} tabindex="0" role="region" aria-label=${filename}>
      <div role="table" aria-label=${sheet.name} aria-rowcount=${rows.length + 1} aria-colcount=${width + 1}
        style=${{ width: GUTTER + width * COL + 'px', height: (rows.length + 1) * ROW + 'px' }}>
        <div role="row" class="pv-table-head">
          <div role="rowheader">#</div>${columns.map(heading)}
        </div>
        ${visible.map(r => html`<div role="row" key=${r} aria-rowindex=${r + 2} style=${{ top: (r + 1) * ROW + 'px' }}>
          <div role="rowheader">${(order?.[r] ?? r) + 1}</div>${columns.map(c => cell(r, c))}
        </div>`)}
      </div>
    </div>` : html`<div class="pv-table-status">This sheet is empty.</div>`}
  `;
}
