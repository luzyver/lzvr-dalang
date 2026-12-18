import { html } from './lib.js';

// Use just enough trailing path to tell two tabs with the same name apart.
export function tabFolders(docs) {
  const counts = new Map();
  for (const { path } of docs) {
    for (let i = path.lastIndexOf('/'); ; i = path.lastIndexOf('/', i - 1)) {
      const suffix = path.slice(i + 1);
      counts.set(suffix, (counts.get(suffix) || 0) + 1);
      if (i <= 0) break;
    }
  }
  const hints = new Map();
  for (const { path } of docs) {
    const end = path.lastIndexOf('/');
    if (counts.get(path.slice(end + 1)) === 1) continue;
    let start = end;
    while (start > 0 && counts.get(path.slice(start + 1)) > 1) start = path.lastIndexOf('/', start - 1);
    hints.set(path, end < 0 ? './' : path.slice(start + 1, end));
  }
  return hints;
}

const marks = {
  ts: 'TS', tsx: 'TS', js: 'JS', mjs: 'JS', cjs: 'JS', jsx: 'JS', py: 'PY', css: '#', scss: '#',
  json: '{}', html: '<>', vue: 'V', md: 'MD', sql: 'SQL', go: 'Go', rs: 'RS', php: 'PHP', sh: '$',
};

export function FileMark({ name }) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const mark = name.includes('.') && Object.hasOwn(marks, ext) && marks[ext];
  return mark ? html`<span class="code-mark" data-mark=${mark} aria-hidden="true">${mark}</span>`
    : html`<span class="code-mark" aria-hidden="true"><span class="i"></span></span>`;
}
