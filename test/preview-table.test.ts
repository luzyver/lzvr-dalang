import { it } from 'vitest';
import assert from 'node:assert/strict';
// @ts-expect-error Browser modules are plain JavaScript.
import { column, sortRows, findCells, mergeIndex, fill } from '../public/js/preview-table-data.js';

it('labels columns beyond Z', () => {
  assert.deepEqual([0, 25, 26, 701, 702].map(column), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
});

it('sorts numeric fields stably, leaves blanks last and searches in display order', () => {
  const rows = [['10', 'abc'], ['2', 'ABC'], [], ['2']];
  const order = sortRows(rows, 0, 1);
  assert.deepEqual(order, [1, 3, 0, 2]);
  assert.deepEqual(sortRows(rows, 0, -1), [0, 1, 3, 2]);
  assert.deepEqual(findCells(rows, order, 'Ab'), [[0, 1], [2, 1]]);
  assert.deepEqual(findCells([[{ text: '12.50%' }]], null, '%'), [[0, 0]]);
});

it('finds an offscreen merge origin and rejects oversized or overlapping spans', () => {
  const range = { s: { r: 1, c: 2 }, e: { r: 5, c: 4 } };
  assert.deepEqual(mergeIndex([range], 6, 5).get(29), range);
  assert.throws(() => mergeIndex([range, range], 6, 5));
  assert.throws(() => mergeIndex([{ s: range.s, e: { r: 99999, c: 999 } }], 100000, 1000));
});

it('allows only RGB fills and supplies contrasting text', () => {
  assert.deepEqual(fill('FF003366'), ['#003366', '#fff']);
  assert.deepEqual(fill('FFFFFF'), ['#FFFFFF', '#000']);
  assert.equal(fill('url(https://example.org)'), undefined);
});

function workbook(...sheets: string[]) {
  const xml = (s: string) => new TextEncoder().encode(s);
  const files = new Map<string, Uint8Array>();
  files.set('[Content_Types].xml', xml('<Types/>'));
  files.set('xl/workbook.xml', xml('<sheets>' + sheets.map((_, i) => `<sheet r:id="r${i}"/>`).join('') + '</sheets>'));
  files.set('xl/_rels/workbook.xml.rels', xml(sheets.map((_, i) =>
    `<Relationship Id="r${i}" Target="worksheets/sheet${i}.xml"/>`).join('')));
  sheets.forEach((s, i) => files.set(`xl/worksheets/sheet${i}.xml`, xml(`<worksheet><sheetData>${s}</sheetData></worksheet>`)));
  return files;
}

it('checks combined worksheet dimensions, actual rows and cells before SheetJS', async () => {
  const { checkXlsx } = await import('../public/js/preview-workbook.js' as string);
  checkXlsx(workbook('<row r="100000"/>', '<row><c r="XFD100000"/></row>'));
  for (const files of [
    workbook(...Array(65).fill('')),
    workbook('<row/>').set('xl/sharedStrings.xml', new TextEncoder().encode('<si/>'.repeat(300001))),
    workbook('<row r="150000"/>', '<x:row r="50001"/>'),
    workbook('<dimension ref="A1:A1"/><row><c r="B200001"/></row>'),
    workbook('<row/>'.repeat(200001)),
    workbook(('<row>' + '<c/>'.repeat(1000) + '</row>').repeat(300), '<row><c/></row>'),
    workbook('<hyperlink ref="A1:B200000"/>'),
    workbook('<col min="1" max="999999999"/>'),
  ]) assert.throws(() => checkXlsx(files), /Preview limit/);
});

it('counts packed BIFF cells and sparse rows across legacy sheets before parsing', async () => {
  const { checkBiff } = await import('../public/js/preview-workbook.js' as string);
  const record = (id: number, size: number) => {
    const bytes = Buffer.alloc(4 + size);
    bytes.writeUInt16LE(id);
    bytes.writeUInt16LE(size, 2);
    return bytes;
  };
  const row = record(0x208, 16);
  row.writeUInt16LE(60000, 4);
  const sheet = Buffer.concat([row, record(0x0a, 0)]);
  const packed = record(0xbd, 6 + 256 * 6);
  packed.writeUInt16LE(255, packed.length - 2);
  checkBiff(Buffer.concat([sheet, sheet, packed]));
  checkBiff([...sheet, 0, 0, 0, 0, 0, 0]); // xlwt pads OLE streams to sector boundaries
  assert.throws(() => checkBiff([...sheet, 0, 1]));
  assert.throws(() => checkBiff(Buffer.concat(Array(4).fill(sheet))), /Preview limit/);
  assert.throws(() => checkBiff(Buffer.concat(Array(1172).fill(packed))), /Preview limit/);
  assert.throws(() => checkBiff(Buffer.concat(Array(65).fill(record(0x85, 10)))), /Preview limit/);
});
