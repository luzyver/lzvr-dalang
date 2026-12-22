import { beforeAll, describe, expect, it, vi } from 'vitest';

type VNode = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
let Markdown: (p: { text: string; conversationId: string | false }) => VNode;
let me: { value: unknown };

beforeAll(async () => {
  // The renderer's imports reach the panel's store, which reads the window as it loads.
  const store: Record<string, string> = {};
  vi.stubGlobal('innerWidth', 1400);
  vi.stubGlobal('location', new URL('https://dalang.test/'));
  vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } });
  ({ Markdown } = await import('../public/js/markdown.js' as string));
  ({ me } = await import('../public/js/store.js' as string));
});

/** What a rendered answer shows, in order: text as is, a link as <label|class or kind>. */
function shown(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return node.map(shown).join('');
  if (typeof node !== 'object') return String(node);
  const v = node as VNode;
  const inner = shown(v.props.children);
  if (v.type !== 'a') return inner;
  return `<${inner}|${v.props.class ?? (v.props.download ? 'download' : 'external')}>`;
}
const render = (text: string) => shown(Markdown({ text, conversationId: 'c1' }));

describe('links in an answer', () => {
  it('shows a file link once, as a download, with Open only for an HTML file', () => {
    expect(render('Ini [data.xlsx](/data/state/chat-files/c1/data.xlsx) ya')).toBe('Ini <data.xlsx|download>View ya');
    expect(render('[laporan](/data/state/chat-files/c1/laporan.html).')).toBe('<laporan|download><Open|file-open>.');
  });

  it('offers View alongside downloads only for local, supported media', () => {
    for (const name of ['photo.PNG', 'demo.mp4', 'clip.webm', 'song.mp3', 'voice.wav', 'test.PDF', 'x.docx', 'x.xls', 'x.pptx', 'x.csv', 'x.tsv', 'x.zip', 'x.md', 'x.py']) {
      expect(render(`[file](/tmp/${name})`)).toBe('<file|download>View');
    }
    const url = 'https://dalang.test/api/conversations/c1/files/download?path=demo.mp4';
    expect(render(url)).toBe(`<${url}|download>View`);
    expect(render('[file](/tmp/page.svg)')).toBe('<file|download>');
    expect(render('[file](https://example.org/demo.mp4)')).toBe('<file|external>');
  });

  it('supports spaces in local file links and leaves active file types download-only', () => {
    expect(render('[sales](/tmp/Sales Q1.XLSX)')).toBe('<sales|download>View');
    expect(render('[sales](</tmp/Sales Q1.XLSX>)')).toBe('<sales|download>View');
    expect(render('[installer](/tmp/run.exe)')).toBe('<installer|download>');
  });

  it('opens a localhost link as a preview only where previews are on', () => {
    const text = 'Buka http://localhost:8030/e-office/ atau [API](http://127.0.0.1:3030), bukan http://localhost.example.com/';
    const off = 'Buka <http://localhost:8030/e-office/|external> atau <API|external>, bukan <http://localhost.example.com/|external>';
    expect(render(text)).toBe(off);
    me.value = { name: 'owner', main: true, preview: true };
    expect(render(text)).toBe('Buka <http://localhost:8030/e-office/|app-link> atau <API|app-link>, bukan <http://localhost.example.com/|external>');
    vi.stubGlobal('location', new URL('http://localhost:9876/')); // the reader is on that machine
    expect(render(text)).toBe(off);
    vi.stubGlobal('location', new URL('https://dalang.test/'));
    me.value = null;
  });

  it('keeps a web link a link and leaves any other target as written', () => {
    expect(render('[situs](https://example.com/a.html)')).toBe('<situs|external>');
    expect(render('[c](data.xlsx)')).toBe('[c](data.xlsx)');
  });
});

it('skips inline markup in oversized joined preview blocks without changing normal chat', () => {
  const preview = (text: string) => shown(Markdown({ text, conversationId: false }));
  const line = '**bold**' + 'a'.repeat(2040);
  for (const text of [`> ${line}\n> ${line}`, `- ${line}\n  ${line}`]) {
    expect(preview(text)).toBe(`${line} ${line}`);
    expect(render(text)).not.toContain('**');
  }
  expect(preview('> **bold**\n> more')).toBe('bold more');
});
