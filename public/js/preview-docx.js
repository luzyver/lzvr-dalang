import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { readOffice } from './preview-zip.js';
import { paginate, renderDocx } from './preview-docx-render.js';

const error = 'This document could not be previewed. It may be invalid, unsupported or too complex.';

export default function DocxPreview({ blob, filename, fail }) {
  const viewport = useRef(null);
  const measure = useRef(null);
  const [doc, setDoc] = useState(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(null);
  const current = doc?.blob === blob ? doc : null;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const urls = [];
    setZoom(null);
    setDoc(null);
    readOffice(blob, signal).then(entries => {
      if (!signal.aborted) setDoc({ blob, ...renderDocx(entries, urls) });
    }).catch(() => {
      if (!signal.aborted) fail(error);
    });
    return () => {
      controller.abort();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [blob, fail]);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!current || current.pages) return;
    try {
      const height = el => el.getBoundingClientRect().height;
      const heights = Array.from(measure.current.children, (el, i) =>
        current.items[i].rows ? Array.from(el.firstElementChild.rows, height) : height(el));
      const pages = paginate(current.items, heights, current.available);
      setDoc({ ...current, pages });
      viewport.current.scrollTop = viewport.current.scrollLeft = 0;
    } catch {
      fail(error);
    }
  }, [current, fail]);

  const fit = current && width ? Math.min(1, width / current.width) : 1;
  const scale = zoom ?? fit;
  const change = delta => setZoom(Math.min(3, Math.max(.1, Math.round((scale + delta) * 100) / 100)));
  return html`<div class="pv-docx">
    <div class="pv-tools">
      <button type="button" class="icon-btn sm" aria-label="Zoom out" title="Zoom out"
        disabled=${scale <= .1} onClick=${() => change(-.1)}>−</button>
      <button type="button" class="btn ghost sm pv-docx-percent" title="Actual size" aria-label="Reset zoom to 100%"
        onClick=${() => setZoom(1)}>${Math.round(scale * 100)}%</button>
      <button type="button" class="icon-btn sm" aria-label="Zoom in" title="Zoom in"
        disabled=${scale >= 3} onClick=${() => change(.1)}>+</button>
      <button type="button" class="btn ghost sm" aria-pressed=${zoom === null}
        onClick=${() => setZoom(null)}>Fit width</button>
      <span class="spacer"></span>
    </div>
    <div class="pv-docx-scroll" ref=${viewport} role="region" aria-label=${filename} tabIndex="0">
      ${!current && html`<div class="dim" role="status">Opening document…</div>`}
      ${current && !current.pages && html`<div ref=${measure} class="pv-docx-page pv-docx-measure" style=${current.style}>
        ${current.items.map(item => html`<div class="pv-docx-block">${item.node}</div>`)}
      </div>`}
      ${current?.pages && html`<div class="pv-docx-stack" style=${{ zoom: String(scale) }}>
        ${current.pages.map((page, index) => html`<section key=${index} class="pv-docx-page"
          aria-label=${'Page ' + (index + 1)} style=${current.style}>
          ${page.map(node => html`<div class="pv-docx-block">${node}</div>`)}
        </section>`)}
      </div>`}
    </div>
  </div>`;
}
