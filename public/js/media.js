// Keep attachment thumbnails lazy. Open a viewer only on request.
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Icon } from './ui.js';
import { Skeleton, useNear } from './loading.js';
import { downloadFile } from './api.js';
import { toast } from './store.js';
import { previewType } from './preview-type.js';
import { fetchPreview } from './preview-fetch.js';
import { PreviewModal } from './preview.js';

export function PreviewButton({ href, filename, attachment, children }) {
  const spec = previewType(filename);
  const thumb = attachment && spec.mime.startsWith('image/');
  const [preview, near] = useNear();
  const [image, setImage] = useState(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!thumb || !near) return;
    const controller = new AbortController();
    let url;
    fetchPreview(href, spec.limit, controller.signal).then(({ blob }) => {
      if (controller.signal.aborted) return;
      if (!blob) return setFailed(true);
      url = URL.createObjectURL(blob.slice(0, blob.size, spec.mime));
      setImage({ blob, url });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [href, near, thumb]);
  const label = 'View ' + filename;
  const download = () => downloadFile(href, filename).catch(() => toast('Download failed', 'err'));
  return html`
    ${thumb && !failed ? html`<button ref=${preview} class="msg-thumb" disabled=${!image} title=${label} aria-label=${label} onClick=${() => setOpen(true)}>
      ${image ? html`<img src=${image.url} alt=${filename} onError=${() => setFailed(true)} />` : html`<${Skeleton} kind="media" label="Loading image" />`}
    </button>` : html`
      ${attachment && html`<button class="chip msg-file" title=${'Download ' + filename} onClick=${download}>
        <${Icon} name="paperclip" /><span class="chip-text">${filename}</span></button>`}
      <button class=${attachment ? 'chip msg-file' : 'file-open'} title=${label} aria-label=${label} onClick=${() => setOpen(true)}>${children || 'View'}</button>`}
    ${open && html`<${PreviewModal} href=${href} filename=${filename} source=${image?.blob} close=${() => setOpen(false)} />`}`;
}

export default function Media({ blob, mime, filename, fail }) {
  const [src, setSrc] = useState('');
  const [actual, setActual] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(blob.slice(0, blob.size, mime));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob, mime]);
  const error = () => fail('This browser could not display the media.');
  if (!src) return null;
  const image = mime.startsWith('image/');
  return html`${image && html`<div class="pv-tools"><button class="btn ghost sm" onClick=${() => setActual(!actual)}>${actual ? 'Fit image' : 'Actual size'}</button></div>`}
    <div class=${actual ? 'image-stage actual' : 'image-stage'} tabindex="0">
      ${image ? html`<img src=${src} alt=${filename} onError=${error} />`
        : mime.startsWith('video/') ? html`<video controls playsinline src=${src} onError=${error} />`
        : html`<audio controls src=${src} onError=${error} />`}
    </div>`;
}
