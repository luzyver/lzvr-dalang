// A small Markdown renderer for the agents' answers. It builds vnodes, never HTML, so a message can only ever show
// text, external links, project-scoped file downloads and highlighted code.
import { html } from './lib.js';
import { CodeBlock } from './code.js';
import { downloadFile, openPage } from './api.js';
import { me, toast } from './store.js';
import { previewTab, previewUrl } from './app-preview.js';
import { PreviewButton } from './media.js';
import { previewType } from './preview-type.js';
import { INLINE, localApp, localDownload, ownDownload } from './file-link.js';

export const PREVIEW_INLINE_LIMIT = 4096;
function inline(text, conversationId) {
  // Quotes and wrapped list items may join many individually short lines.
  if (conversationId === false && text.length >= PREVIEW_INLINE_LIMIT) return [text];
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] != null) out.push(html`<code>${m[1]}</code>`);
    else if (m[2] != null) out.push(html`<strong>${inline(m[2], conversationId)}</strong>`);
    else if (m[3] != null) out.push(html`<em>${inline(m[3], conversationId)}</em>`);
    else {
      const label = m[4] ?? m[6];
      const target = m[5] ?? m[6];
      if (conversationId === false) { out.push(label); last = m.index + m[0].length; continue; }
      const file = m[4] != null ? localDownload(target, conversationId) : ownDownload(target);
      if (file) {
        out.push(html`<a href=${file.href} download=${file.filename} onClick=${(event) => {
          event.preventDefault();
          void downloadFile(file.href, file.filename).catch((error) => {
            toast(`Could not download file: ${error.message}`, 'err');
          });
        }}>${label}</a>`);
        if (file.view) out.push(html`<a class="file-open" href="#" title="Open as a page in a new tab" onClick=${(event) => {
          event.preventDefault();
          void openPage(file.view.url, file.view.path).catch((error) => toast(`Could not open file: ${error.message}`, 'err'));
        }}>Open</a>`);
        if (previewType(file.filename)) out.push(html`<${PreviewButton} key=${file.href + ':' + m.index} ...${file}>View<//>`);
      }
      else if (conversationId && me.value?.preview && localApp(target)) {
        const app = localApp(target);
        out.push(html`<a href=${previewUrl(conversationId, app.port, app.path)} target=${previewTab(conversationId)} class="app-link"
          title=${`${target} · opens in a preview`}>${label}</a>`);
      }
      else if (/^https?:\/\//i.test(target)) out.push(html`<a href=${target} target="_blank" rel="noopener noreferrer">${label}</a>`);
      else out.push(m[0]);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const LIST_ITEM = /^\s*([-*+]|\d+\.)\s+/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export function Markdown({ text, conversationId }) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const isBlock = (l) => /^(```|#{1,6}\s|>\s?|\s*---+\s*$)/.test(l) || LIST_ITEM.test(l);
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    let m;
    if (!l.trim()) { i++; continue; }
    if ((m = /^```\s*([\w+#.-]*)/.exec(l))) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      i++;
      blocks.push(html`<${CodeBlock} code=${code.join('\n')} remember=${conversationId !== false} lang=${m[1].toLowerCase()} />`);
    } else if ((m = /^(#{1,6})\s+(.*)/.exec(l))) {
      const Tag = `h${Math.min(m[1].length + 2, 6)}`;
      blocks.push(html`<${Tag}>${inline(m[2], conversationId)}</${Tag}>`); i++;
    } else if (/^\s*---+\s*$/.test(l)) {
      blocks.push(html`<hr />`); i++;
    } else if (/^>\s?/.test(l)) {
      const q = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i++) q.push(lines[i].replace(/^>\s?/, ''));
      blocks.push(html`<blockquote>${inline(q.join(' '), conversationId)}</blockquote>`);
    } else if (l.includes('|') && TABLE_SEP.test(lines[i + 1] || '')) {
      const head = cells(l);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(cells(lines[i]));
      blocks.push(html`<div class="table-wrap"><table>
        <thead><tr>${head.map((c) => html`<th>${inline(c, conversationId)}</th>`)}</tr></thead>
        <tbody>${rows.map((r) => html`<tr>${head.map((_, j) => html`<td>${inline(r[j] || '', conversationId)}</td>`)}</tr>`)}</tbody>
      </table></div>`);
    } else if (LIST_ITEM.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items = [];
      for (; i < lines.length && (LIST_ITEM.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length)); i++) {
        if (LIST_ITEM.test(lines[i])) items.push(lines[i].replace(LIST_ITEM, ''));
        else items[items.length - 1] += ` ${lines[i].trim()}`; // a wrapped continuation line
      }
      const lis = items.map((t) => {
        const task = /^\[([ xX])\]\s+/.exec(t);
        return task
          ? html`<li class="task"><input type="checkbox" disabled checked=${task[1] !== ' '} />${inline(t.slice(task[0].length), conversationId)}</li>`
          : html`<li>${inline(t, conversationId)}</li>`;
      });
      blocks.push(ordered ? html`<ol>${lis}</ol>` : html`<ul>${lis}</ul>`);
    } else {
      const p = [];
      for (; i < lines.length && lines[i].trim() && (!p.length || !isBlock(lines[i])) && !(lines[i].includes('|') && TABLE_SEP.test(lines[i + 1] || '')); i++) p.push(lines[i]);
      blocks.push(html`<p>${p.flatMap((x, j) => (j ? [html`<br />`, ...inline(x, conversationId)] : inline(x, conversationId)))}</p>`);
    }
  }
  return html`<div class="md">${blocks}</div>`;
}
