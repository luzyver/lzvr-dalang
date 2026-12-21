import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Icon } from './ui.js';
import { readOffice } from './preview-zip.js';
import { openDeck, rasterSize } from './preview-pptx-package.js';
import { renderSlide } from './preview-pptx-render.js';

const invalid = 'This presentation is damaged, unsupported or too complex to preview.';

// Share local raster URLs between the stage and visible thumbnails.
function imagePool(entries) {
  const images = new Map();
  let pixels = 0;
  function acquire(path, thumbnail) {
    if (!images.has(path)) {
      const bytes = entries.get(path);
      const size = rasterSize(bytes);
      // Reserve room for the current slide when the filmstrip is full.
      if (!size || pixels + size.pixels > (thumbnail ? 24000000 : 64000000)
          || images.size >= (thumbnail ? 48 : 128)) return null;
      const href = URL.createObjectURL(new Blob([bytes], { type: size.mime }));
      pixels += size.pixels;
      images.set(path, { ...size, href, refs: 0 });
    }
    const image = images.get(path);
    image.refs++;
    return image.href;
  }
  function release(path) {
    const image = images.get(path);
    if (image && !--image.refs) {
      pixels -= image.pixels;
      images.delete(path);
      URL.revokeObjectURL(image.href);
    }
  }
  return { acquire, release };
}

function Slide({ deck, index, fail }) {
  const [slide, setSlide] = useState(null);
  useEffect(() => {
    const urls = new Map();
    const frame = requestAnimationFrame(() => {
      try {
        setSlide(renderSlide(deck, index, path => {
          if (!urls.has(path)) urls.set(path, deck.pool.acquire(path, !fail));
          return urls.get(path);
        }));
      } catch {
        fail?.(invalid);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      for (const [path, url] of urls) if (url) deck.pool.release(path);
    };
  }, [deck, index, fail]);
  return slide;
}

function Thumbnails({ deck, index, go }) {
  const rail = useRef(null);
  const [range, setRange] = useState([0, 0]);
  useEffect(() => {
    const el = rail.current;
    const update = () => {
      const step = el.children[0].offsetWidth;
      if (!step) return;
      const start = Math.floor(el.scrollLeft / step);
      setRange([start, start + Math.min(20, Math.ceil(el.clientWidth / step) + 1)]);
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    el.addEventListener('scroll', update);
    update();
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, []);
  useEffect(() => {
    rail.current.children[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [index]);
  return html`<div class="pv-pptx-rail" ref=${rail} aria-label="Slides">
    ${deck.slides.map((_, i) => html`<button type="button" key=${i} aria-label=${'Slide ' + (i+1)}
      aria-current=${i === index ? 'page' : undefined} onClick=${() => go(i)}>
      <span class="pv-pptx-thumb" aria-hidden="true">
        ${i >= range[0] && i < range[1] && html`<${Slide} deck=${deck} index=${i} />`}
      </span>
      ${i+1}
    </button>`)}
  </div>`;
}

function Viewer({ deck, fail, fullscreen, toggleFullscreen }) {
  const [index, go] = useState(0);
  const last = deck.slides.length - 1;
  const stage = useRef(null);
  useEffect(() => { stage.current.focus({ preventScroll: true }); }, [fullscreen]);
  function navigate(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    switch (event.key) {
      case 'Home': go(0); break;
      case 'End': go(last); break;
      case 'PageUp': case 'ArrowLeft': case 'ArrowUp': go(Math.max(0, index-1)); break;
      case ' ':
        if (event.target !== stage.current) return;
        // fall through
      case 'PageDown': case 'ArrowRight': case 'ArrowDown': go(Math.min(last, index+1)); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  return html`<section class=${fullscreen ? 'pv-pptx pv-pptx-full' : 'pv-pptx'} onKeyDown=${navigate}>
    <div class="pv-tools">
      <button type="button" class="icon-btn" aria-label="Previous slide" disabled=${!index} onClick=${() => go(index-1)}>
        <${Icon} name="chevron-left" />
      </button>
      <span class="pv-pptx-count" aria-live="polite">Slide ${index+1} of ${last+1}</span>
      <button type="button" class="icon-btn" aria-label="Next slide" disabled=${index === last} onClick=${() => go(index+1)}>
        <${Icon} name="chevron-right" />
      </button>
      <span class="spacer"></span>
      <button type="button" class="btn ghost sm" onClick=${toggleFullscreen}>
        <${Icon} name=${fullscreen ? 'minimize-2' : 'maximize-2'} /> ${fullscreen ? 'Exit fullscreen' : 'Present'}
      </button>
    </div>
    <div class="pv-pptx-stage" ref=${stage} tabIndex="0" role="region" aria-label="Presentation. Use arrow keys to change slides.">
      <${Slide} key=${index} deck=${deck} index=${index} fail=${fail} />
    </div>
    ${!fullscreen && last > 0 && html`<${Thumbnails} deck=${deck} index=${index} go=${go} />`}
  </section>`;
}

export default function PptxPreview({ blob, filename, ext, fail, fullscreen, toggleFullscreen }) {
  const [deck, setDeck] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const entries = await readOffice(blob, signal);
        if (!signal.aborted) setDeck({ ...openDeck(entries), blob, pool: imagePool(entries) });
      } catch {
        if (!signal.aborted) fail(invalid);
      }
    }
    setDeck(null);
    load();
    return () => controller.abort();
  }, [blob, fail]);
  if (!deck || deck.blob !== blob) return html`<div class="pv-pptx" role="status">Loading presentation…</div>`;
  return html`<${Viewer} deck=${deck} fail=${fail} fullscreen=${fullscreen} toggleFullscreen=${toggleFullscreen} />`;
}
