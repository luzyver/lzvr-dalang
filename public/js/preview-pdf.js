import * as pdfjs from '../vendor/pdf.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Icon } from './ui.js';
import { findMatches, pageLayout, rasterSize } from './preview-pdf-utils.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.js';
const MAX_RESULTS = 1000;
const GAP = 12;

export default function PdfPreview({ blob, filename, fail }) {
  const [loaded, setLoaded] = useState(null);
  useLayoutEffect(() => {
    let stopped = false, task;
    setLoaded(null);
    async function load() {
      if (!blob.size || blob.size > 40 * 1024 * 1024) return fail('PDF is empty or exceeds 40 MiB.');
      const data = new Uint8Array(await blob.arrayBuffer());
      if (stopped) return;
      // Only canvas and text extraction. No scripting manager, links, forms or attachment handling.
      task = pdfjs.getDocument({
        data, verbosity: 0, isEvalSupported: false, enableXfa: false,
        useWorkerFetch: false, useWasm: false, disableAutoFetch: true,
        disableStream: true, disableRange: true, disableWorkerRendering: true,
        maxImageSize: 16_000_000, canvasMaxAreaInBytes: 32_000_000,
      });
      const doc = await task.promise;
      if (stopped) return;
      if (!doc.numPages || doc.numPages > 300) return fail('Preview supports PDFs with 1 to 300 pages.');
      // Read geometry once so mixed paper sizes do not shift scroll targets during rendering.
      const pages = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        if (stopped) return;
        const { width, height } = page.getViewport({ scale: 1 });
        pageLayout(width, height, 0, 1, 1, 1);
        pages.push({ page, width, height });
      }
      setLoaded({ blob, pages });
    }
    load().catch(error => {
      if (!stopped) fail(error?.name === 'PasswordException'
        ? 'Password-protected PDFs cannot be previewed.' : 'Unable to open this PDF.');
    });
    return () => {
      stopped = true;
      task?.destroy().catch(() => {});
    };
  }, [blob, fail]);

  return loaded?.blob === blob
    ? html`<${Viewer} pages=${loaded.pages} filename=${filename} fail=${fail} />`
    : html`<div class="pv-pdf dim" role="status">Opening PDF…</div>`;
}

function PageCanvas({ page, viewport, fail }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    let task, disposed = false;
    async function paint() {
      const { width, height } = rasterSize(viewport.width, viewport.height, window.devicePixelRatio || 1);
      canvas.width = width;
      canvas.height = height;
      task = page.render({
        canvas, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE,
        transform: [width / viewport.width, 0, 0, height / viewport.height, 0, 0],
      });
      await task.promise;
    }
    paint().catch(() => {
      if (!disposed) fail('Unable to render this PDF page.');
    });
    return () => {
      disposed = true;
      task?.cancel();
      canvas.width = canvas.height = 0;
      page.cleanup();
    };
  }, [page, viewport, fail]);
  return html`<canvas ref=${ref} aria-label=${'Page ' + page.pageNumber} />`;
}

function useSearch(pages, query) {
  const [result, setResult] = useState({ hits: [] });
  useEffect(() => {
    setResult({ hits: [] });
    if (!query.trim()) return;
    let cancelled = false, reader;
    async function scan() {
      let remaining = 4_000_000;
      const hits = [];
      for (const [index, { page }] of pages.entries()) {
        const items = [];
        reader = page.streamTextContent().getReader();
        while (true) {
          const { value, done } = await reader.read();
          if (cancelled) return;
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue;
            remaining -= item.str.length + 1;
            if (remaining < 0 || items.length >= 50000) {
              reader.cancel().catch(() => {});
              setResult({ query, hits, limited: true });
              return;
            }
            items.push(item);
          }
        }
        reader = null;
        for (const hit of findMatches(items, query, MAX_RESULTS - hits.length)) hits.push({ ...hit, index });
        if (hits.length >= MAX_RESULTS) break;
      }
      setResult({ query, hits, limited: hits.length >= MAX_RESULTS });
    }
    const timer = setTimeout(() => scan().catch(() => {
      if (!cancelled) setResult({ query, hits: [], error: true });
    }), 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      reader?.cancel().catch(() => {});
    };
  }, [pages, query]);
  if (!query.trim()) return { hits: [], label: '' };
  if (result.query !== query) return { hits: [], label: 'Searching…' };
  return { ...result, label: result.error ? 'Search unavailable' : result.limited ? 'Partial results' : 'No matches' };
}

// Estimate the selected portion of the first text run in viewport coordinates.
function marker({ item, offset, length }, viewport) {
  const [a, b, c, d, x, y] = pdfjs.Util.transform(viewport.transform, item.transform);
  const unit = item.width / item.str.length * Math.hypot(...viewport.transform.slice(0, 2));
  const angle = Math.atan2(b, a);
  const height = Math.hypot(c, d);
  const count = Math.min(length, item.str.length - offset);
  const start = unit * (item.dir === 'rtl' ? item.str.length - offset - count : offset);
  const left = x + start * Math.cos(angle), top = y + start * Math.sin(angle);
  if (![left, top, height, unit, angle].every(Number.isFinite)) return null;
  return { left, top, width: Math.max(4, unit * count), height: Math.max(4, height),
    transform: 'rotate(' + angle + 'rad) translateY(-85%)' };
}

function Viewer({ pages, filename, fail }) {
  const root = useRef(null);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [scroll, setScroll] = useState(0);
  const [mode, setMode] = useState('width');
  const [rotation, setRotation] = useState(0);
  const [draft, setDraft] = useState(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const { hits, label, limited } = useSearch(pages, query);
  const hit = hits[selected];

  useLayoutEffect(() => {
    const el = root.current;
    const measure = () => setSize({ width: Math.max(1, el.clientWidth - GAP * 2),
      height: Math.max(1, el.clientHeight - GAP * 2) });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => {
    let top = GAP;
    return pages.map(({ page, width, height }) => {
      const { scale } = pageLayout(width, height, rotation, mode, size.width, size.height);
      const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
      const entry = { page, viewport, top, scale };
      top += viewport.height + GAP;
      return entry;
    });
  }, [pages, rotation, mode, size]);
  const last = layout.at(-1);
  const width = Math.max(size.width, ...layout.map(p => p.viewport.width));
  const height = last.top + Math.max(last.viewport.height, size.height) + GAP;
  const current = Math.max(0, layout.findLastIndex(p => p.top <= scroll + GAP + 1));
  const scale = layout[current].scale;
  const anchor = useRef(0);
  const previousHit = useRef(null);
  // Pages share a stack as wide as the widest page. Align the left edge
  // of a zoomed page, or center it when it fits in the viewport.
  const pageLeft = index => (width - Math.max(size.width, layout[index].viewport.width)) / 2;
  const go = index => {
    const el = root.current;
    el.scrollLeft = pageLeft(index);
    el.scrollTop = layout[index].top - GAP;
    setScroll(el.scrollTop);
  };
  useLayoutEffect(() => { go(anchor.current); }, [layout]);


  const highlight = useMemo(() => hit && marker(hit, layout[hit.index].viewport), [hit, layout]);
  useLayoutEffect(() => {
    const changed = previousHit.current !== hit;
    previousHit.current = hit;
    if (!hit || (!changed && anchor.current !== hit.index)) return;
    const el = root.current;
    const p = layout[hit.index];
    go(hit.index);
    if (highlight) {
      el.scrollTop += Math.max(0, Math.min(p.viewport.height, highlight.top) - size.height / 2);
      el.scrollLeft = (width - p.viewport.width) / 2 + highlight.left - size.width / 2;
      setScroll(el.scrollTop);
    }
  }, [hit, layout]);
  useLayoutEffect(() => {
    anchor.current = current;
    // Continuous scrolling can also move from a wide page to a narrow one.
    // Preserve horizontal panning as long as the new page is still visible.
    const el = root.current;
    const w = layout[current].viewport.width;
    const x = GAP + (width - w) / 2;
    if (x >= el.scrollLeft + el.clientWidth || x + w <= el.scrollLeft) el.scrollLeft = pageLeft(current);
  }, [current]);

  function submitPage() {
    const n = Number(draft);
    if (Number.isInteger(n) && n >= 1 && n <= pages.length) go(n - 1);
    setDraft(null);
  }
  function step(delta) {
    if (hits.length) setSelected(i => (i + delta + hits.length) % hits.length);
  }
  const icon = (name, title, action, disabled = false) => html`
    <button type="button" class="icon-btn sm" aria-label=${title} title=${title} disabled=${disabled}
      onClick=${action}><${Icon} name=${name} /></button>`;
  const zoom = factor => setMode(Math.max(0.1, Math.min(6, scale * factor)));
  return html`<div class="pv-pdf">
    <div class="pv-tools">
      ${icon('chevron-left', 'Previous page', () => go(current - 1), !current)}
      <input class="pv-pdf-number" aria-label="Page number" inputmode="numeric" maxlength="3"
        value=${draft ?? current + 1} onInput=${e => setDraft(e.currentTarget.value)}
        onFocus=${e => e.currentTarget.select()} onBlur=${submitPage}
        onKeyDown=${e => { if (e.key === 'Enter') { e.preventDefault(); submitPage(); } }} />
      <span>/ ${pages.length}</span>
      ${icon('chevron-right', 'Next page', () => go(current + 1), current === pages.length - 1)}
      <button type="button" class="btn ghost sm" aria-label="Zoom out" disabled=${scale <= 0.1} onClick=${() => zoom(0.8)}>−</button>
      <span>${Math.round(scale * 100)}%</span>
      <button type="button" class="btn ghost sm" aria-label="Zoom in" disabled=${scale >= 6} onClick=${() => zoom(1.25)}>+</button>
      <button type="button" class="btn ghost sm" aria-pressed=${mode === 'width'} onClick=${() => setMode('width')}>Fit width</button>
      <button type="button" class="btn ghost sm" aria-pressed=${mode === 'page'} onClick=${() => setMode('page')}>Fit page</button>
      ${icon('rotate-ccw', 'Rotate left', () => setRotation(r => (r + 270) % 360))}
      <input type="search" placeholder="Find in PDF" aria-label="Find in PDF" maxlength="128" value=${query}
        onInput=${e => { setQuery(e.currentTarget.value); setSelected(0); }}
        onKeyDown=${e => { if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
      <span role="status">${hits.length ? (selected + 1) + ' / ' + hits.length + (limited ? '+' : '') : label}</span>
      ${icon('chevron-left', 'Previous match', () => step(-1), !hits.length)}
      ${icon('chevron-right', 'Next match', () => step(1), !hits.length)}
    </div>
    <div class="pv-pdf-scroll" ref=${root} tabindex="0" role="region" aria-label=${filename}
      onKeyDown=${e => {
        const next = { PageDown: current + 1, PageUp: current - 1, Home: 0, End: pages.length - 1 }[e.key];
        if (typeof next === 'number') { e.preventDefault(); go(Math.max(0, Math.min(pages.length - 1, next))); }
      }}
      onScroll=${e => setScroll(e.currentTarget.scrollTop)}>
      <div class="pv-pdf-stack" style=${{ width: width + GAP * 2 + 'px', height: height + 'px' }}>
        ${layout.map(({ page, viewport, top }, index) => {
          if (size.width <= 1 || size.height <= 1 || top > scroll + size.height + 200 || top + viewport.height < scroll - 200) return null;
          return html`<div key=${index} class="pv-pdf-sheet" style=${{
            top: top + 'px', left: GAP + (width - viewport.width) / 2 + 'px',
            width: viewport.width + 'px', height: viewport.height + 'px',
          }}>
            <${PageCanvas} page=${page} viewport=${viewport} fail=${fail} />
            ${hit?.index === index && highlight && html`<div class="pv-pdf-hit" style=${{
              left: highlight.left + 'px', top: highlight.top + 'px', width: highlight.width + 'px',
              height: highlight.height + 'px', transform: highlight.transform,
            }}></div>`}
          </div>`;
        })}
      </div>
    </div>
  </div>`;
}
