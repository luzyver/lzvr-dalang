import { expect, it } from 'vitest';

const { paginate, renderDocx } = await import('../public/js/preview-docx-render.js' as string);

it('rejects DTDs, entities and stylesheet references before invoking the browser XML parser', () => {
  for (const source of [
    '<!DOCTYPE document SYSTEM "https://example.invalid/dtd"><document/>',
    '<!ENTITY test "hidden">',
    '<?xml-stylesheet href="https://example.invalid/style.xsl"?><document/>',
  ]) {
    const entries = new Map([['word/document.xml', new TextEncoder().encode(source)]]);
    expect(() => renderDocx(entries, [])).toThrow('Invalid DOCX');
  }
});

it('limits XML byte and markup counts before DOM construction', () => {
  for (const bytes of [new Uint8Array(8_000_001), new TextEncoder().encode('<p/>'.repeat(160_001))]) {
    expect(() => renderDocx(new Map([['word/document.xml', bytes]]), [])).toThrow('Invalid DOCX');
  }
});

it('respects explicit breaks, exact fits and oversized paragraphs without adding blank pages', () => {
  const blocks = [{ node: 'a', before: true }, { node: 'b' }, { node: 'c', before: true }, { node: 'd' }];
  expect(paginate(blocks, [60, 40, 140, 10], 100)).toEqual([['a', 'b'], ['c'], ['d']]);
});

it('splits tables between rows while sharing the page with adjacent paragraphs', () => {
  const table = { rows: ['a', 'b', 'c'], makeTable: (rows: string[]) => rows };
  const blocks = [{ node: 'heading' }, table, { node: 'end' }];
  expect(paginate(blocks, [20, [30, 50, 60], 40], 100)).toEqual([
    ['heading', ['a', 'b']], [['c'], 'end'],
  ]);
});

it('bounds page count even when every paragraph requests a break', () => {
  const blocks = Array(501).fill({ node: 'p', before: true });
  expect(() => paginate(blocks, Array(501).fill(1), 100)).toThrow('Invalid DOCX');
});

it('keeps headings with the following paragraph when both fit on a fresh page', () => {
  const blocks = [{ node: 'a' }, { node: 'h', keep: true }, { node: 'p' }];
  expect(paginate(blocks, [80, 15, 30], 100)).toEqual([['a'], ['h', 'p']]);
});
