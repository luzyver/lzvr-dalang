import { useCallback, useEffect, useLayoutEffect, useRef, useState, useErrorBoundary } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Modal, Icon } from './ui.js';
import { toast } from './store.js';
import { downloadFile, downloadBlob } from './api.js';
import { fetchPreview } from './preview-fetch.js';
import { previewType, validatePreview, fileSize } from './preview-type.js';

const viewers = {
  media: () => import('./media.js'),
  text: () => import('./preview-text.js'),
  pdf: () => import('./preview-pdf.js'),
  docx: () => import('./preview-docx.js'),
  pptx: () => import('./preview-pptx.js'),
  table: () => import('./preview-table.js'),
  archive: () => import('./preview-archive.js'),
};

function Content({ href, source, filename, spec, onSize, retry, ...props }) {
  const [error, fail] = useState('');
  const [crash] = useErrorBoundary();
  const [result, setResult] = useState(null);
  const [progress, setProgress] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      let last = -1;
      const { blob, error } = source ? { blob: source } : await fetchPreview(href, spec.limit, signal, (n, total) => {
        const percent = total ? Math.min(100, Math.floor(100 * n / total)) : 0;
        if (last !== percent) setProgress(total ? percent + '%' : '');
        last = percent;
      });
      if (signal.aborted) return;
      if (error) return fail(error);
      onSize(blob.size);
      const problem = await validatePreview(blob, spec);
      if (problem) return fail(problem);
      const { default: View } = await viewers[spec.kind]();
      if (!signal.aborted) setResult({ View, blob });
    }
    load().catch(() => { if (!signal.aborted) fail('Unable to load this file.'); });
    return () => controller.abort();
  }, [href, source, spec]);
  if (error || crash) return html`<div class="pv-status" role="alert">${error || 'Preview unavailable.'}
    <button class="btn sm" onClick=${retry}>Retry</button></div>`;
  if (!result) return html`<div class="pv-status" role="status">Loading preview… ${progress}</div>`;
  return html`<${result.View} ...${props} ...${spec} filename=${filename} blob=${result.blob} fail=${fail} />`;
}

export function PreviewModal({ href, filename, source, close }) {
  const spec = previewType(filename, source?.type);
  const [size, setSize] = useState(source?.size);
  const [attempt, setAttempt] = useState(0);
  const [full, setFull] = useState(false);
  const panel = useRef(null);
  const opener = useRef(document.activeElement);
  useLayoutEffect(() => () => {
    const el = opener.current;
    queueMicrotask(() => el?.focus({ preventScroll: true }));
  }, []);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === panel.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement === panel.current) document.exitFullscreen();
    else if (!full && panel.current.requestFullscreen) panel.current.requestFullscreen().catch(() => setFull(true));
    else setFull(!full);
  }, [full]);
  const download = () => source ? downloadBlob(source, filename) : downloadFile(href, filename).catch(() => toast('Download failed', 'err'));
  const icon = (name, title, action) => html`<button class="icon-btn" title=${title} aria-label=${title} onClick=${action}><${Icon} name=${name} /></button>`;
  return html`<${Modal} open label=${filename} class=${'pv-modal' + (full ? ' pv-full' : '')} onClose=${close}>
    <div class="pv-panel" ref=${panel} onKeyDown=${e => {
      if (e.key === "Escape" && !document.fullscreenElement) { e.preventDefault(); e.stopPropagation(); close(); }
    }}>
      <div class="pv-head">
        <span class="chip-text" title=${filename}>${filename}</span>
        ${size != null && html`<small>${fileSize(size)}</small>`}
        ${icon('arrow-down-to-line', 'Download', download)}
        ${icon(full ? 'minimize-2' : 'maximize-2', full ? 'Exit fullscreen' : 'Fullscreen', toggleFullscreen)}
        ${icon('x', 'Close', close)}
      </div>
      <${Content} key=${attempt} href=${href} source=${source} filename=${filename} spec=${spec} onSize=${setSize}
        fullscreen=${full} toggleFullscreen=${toggleFullscreen} retry=${() => setAttempt(attempt + 1)} />
    </div>
  <//>`;
}
