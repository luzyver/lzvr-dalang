// Only preview known passive formats through the authenticated file routes.
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { Icon, Modal } from './ui.js';
import { Skeleton, useNear } from './loading.js';
import { fetchBlob, downloadFile } from './api.js';
import { toast } from './store.js';

const types = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
}));

export function mediaType(name) {
  return types.get(/\.([^.]+)$/.exec(name)?.[1].toLowerCase());
}

export function MediaButton({ href, filename, attachment = false, children }) {
  const type = mediaType(filename);
  const image = type.startsWith('image/');
  const thumb = attachment && image;
  const [preview, near] = useNear();
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  const [actual, setActual] = useState(false);
  const [open, setOpen] = useState(false);
  const load = open || (thumb && near);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    let url;
    fetchBlob(href, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      // Downloads arrive as application/octet-stream.
      url = URL.createObjectURL(blob.slice(0, blob.size, type));
      setSrc(url);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [href, type, load]);

  const download = () => downloadFile(href, filename).catch(e => toast(e.message, 'err'));
  const close = () => {
    setOpen(false);
    setActual(false);
    if (!thumb) { setSrc(null); setFailed(false); }
  };
  const label = `View ${filename}`;
  const error = () => setFailed(true);
  if (thumb && failed && !open) return html`<button class="chip msg-file" title=${`Download ${filename}`} onClick=${download}>
    <${Icon} name="paperclip" /><span class="chip-text">${filename}</span></button>`;
  return html`<button ref=${thumb ? preview : null} class=${thumb ? 'msg-thumb' : attachment ? 'chip msg-file' : 'file-open'}
      disabled=${thumb && !src} title=${label} aria-label=${label} onClick=${() => setOpen(true)}>
      ${thumb ? (src ? html`<img src=${src} alt=${filename} onError=${error} />` : html`<${Skeleton} kind="media" label="Loading image" />`)
        : attachment ? html`<${Icon} name="play" /><span class="chip-text">${filename}</span>` : children}
    </button>
    <${Modal} open=${open} label=${filename} class="image-modal" onClose=${close}>
      <div class="image-modal-bar"><span class="chip-text" title=${filename}>${filename}</span>
        ${image && src && !failed && html`<button class="icon-btn" aria-label=${actual ? 'Fit image' : 'Actual size'} title=${actual ? 'Fit image' : 'Actual size'}
          onClick=${() => setActual(!actual)}><${Icon} name=${actual ? 'minimize-2' : 'maximize-2'} /></button>`}
        <button class="icon-btn" aria-label="Download" title="Download" onClick=${download}><${Icon} name="arrow-down-to-line" /></button>
        <button class="icon-btn" aria-label="Close" onClick=${close}><${Icon} name="x" /></button></div>
      <div class=${cx('image-stage', actual && 'actual')} tabindex=${actual ? 0 : -1}>
        ${failed ? html`<span role="alert">Preview unavailable. Try downloading the file.</span>`
          : !src ? html`<span role="status">Loading media…</span>`
          : image ? html`<img src=${src} alt=${filename} onError=${error} />`
          : type.startsWith('video/') ? html`<video controls playsinline src=${src} onError=${error} />`
          : html`<audio controls src=${src} onError=${error} />`}
      </div>
    <//>`;
}
