import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { Icon } from './ui.js';
import { PreviewModal } from './preview.js';
import { downloadBlob } from './api.js';
import { previewType, fileSize } from './preview-type.js';
import { unpack, indexZip } from './preview-zip.js';

function tree(entries) {
  const root = new Map();
  let nodes = 0;
  for (const entry of entries) {
    let level = root;
    const parts = entry.name.replace(/\/$/, '').split('/');
    for (const [i, name] of parts.entries()) {
      if (!level.has(name)) {
        if (++nodes > 3000) throw new Error();
        level.set(name, { name, children: new Map() });
      }
      const node = level.get(name);
      if (!entry.folder && i === parts.length - 1) node.entry = entry;
      level = node.children;
    }
  }
  return root;
}

export default function Archive({ blob, fail }) {
  const [root, setRoot] = useState(null);
  const [search, setSearch] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef(null);
  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    indexZip(blob, controller.signal).then(entries => setRoot(tree(entries))).catch(e => {
      if (!controller.signal.aborted) fail(e.message === 'Password protected archive.' ? e.message : 'Invalid, unsupported or oversized archive.');
    });
    return () => controller.abort();
  }, [blob]);
  async function open(entry, name, preview) {
    setBusy(true);
    try {
      const bytes = await unpack(entry, abort.current.signal);
      if (abort.current.signal.aborted) return;
      const source = new Blob([bytes]);
      if (preview) setFile({ source, filename: name });
      else downloadBlob(source, name);
    } catch { if (!abort.current.signal.aborted) fail('Unable to verify this archive entry.'); }
    finally { setBusy(false); }
  }
  if (!root) return html`<div class="pv-status" role="status">Reading archive…</div>`;
  function rows(level, parent = '') {
    const result = [];
    for (const { name, children, entry } of level.values()) {
      const path = parent + name;
      if (!entry || children.size) {
        const sub = rows(children, path + '/');
        if (!search || sub.length || path.toLowerCase().includes(search.toLowerCase())) result.push(html`<details key=${path+'/'} open=${!!search}>
          <summary><${Icon} name="folder" /> ${name}</summary>${sub}</details>`);
      }
      if (!entry || !path.toLowerCase().includes(search.toLowerCase())) continue;
      const spec = previewType(name);
      result.push(html`<div class="pv-entry" key=${path}>
        <div><span>${name}</span><small>${fileSize(entry.size)} · ${entry.method ? 'Deflate' : 'Stored'} · ${fileSize(entry.packed)} packed</small></div>
        ${spec && spec.kind !== 'archive' && html`<button class="btn sm" disabled=${busy} onClick=${() => open(entry,name,true)}>View</button>`}
        <button class="icon-btn" disabled=${busy} aria-label=${'Download ' + name} onClick=${() => open(entry,name,false)}><${Icon} name="arrow-down-to-line" /></button>
      </div>`);
    }
    return result;
  }
  const content = rows(root);
  return html`<div class="pv-tools"><input type="search" placeholder="Search files" aria-label="Search files" value=${search} onInput=${e => setSearch(e.target.value)} />
    ${busy && html`<span role="status">Verifying file…</span>`}</div>
    <div class="pv-archive">${content.length ? content : search ? 'No matching files.' : 'Empty archive.'}</div>
    ${file && html`<${PreviewModal} ...${file} close=${() => setFile(null)} />`}`;
}
