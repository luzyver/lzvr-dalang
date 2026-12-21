import * as XLSX from '../vendor/xlsx.js';
import Papa from '../vendor/papa.js';
import { limit, MAX_CELLS, MAX_ROWS, MAX_SHEETS, checkXlsx, checkBiff } from './preview-workbook.js';
import { verifiedWorkbook } from './preview-zip.js';
import { fill, findCells, mergeIndex, sortRows } from './preview-table-data.js';

let remainingCells = MAX_CELLS, remainingChars = 12000000, remainingRows = MAX_ROWS;
let remainingMerged = 100000;
function checkText(text) {
  if (text.length > 32768 || (remainingChars -= text.length) < 0) throw limit;
  return text;
}

async function delimited(blob, ext) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (source.includes('\0')) throw new Error();
  // Papa may split the entire input before its first step callback. Reject
  // pathological line/delimiter counts before it can allocate those arrays.
  let lines = 0, separators = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') {
      if (++lines > 400000) throw limit;
      separators = 0;
    } else if (',;\t|'.includes(ch) && ++separators > 32768) throw limit;
  }
  const rows = [];
  let width = 0, delimiter;
  Papa.parse(source, {
    delimiter: ext === 'tsv' ? '\t' : '',
    delimitersToGuess: [',', ';', '\t', '|'],
    skipEmptyLines: true,
    step({ data, errors, meta }) {
      if (errors.some(error => error.code !== 'UndetectableDelimiter')) throw new Error();
      if (data.length > 2048 || --remainingRows < 0 || (remainingCells -= data.length) < 0) throw limit;
      data.forEach(checkText);
      delimiter = meta.delimiter;
      width = Math.max(width, data.length);
      rows.push(data);
    },
  });
  return [{ name: 'Data', headers: rows.shift() || [], width, rows, delimiter }];
}

async function workbook(blob, ext) {
  const options = {
    type: 'array', cellFormula: false, bookVBA: false, cellHTML: false, sheetRows: MAX_ROWS,
    cellStyles: true, cellText: true, cellDates: false, WTF: false,
  };
  let book;
  if (ext === 'xlsx') {
    const bytes = await verifiedWorkbook(blob, checkXlsx);
    book = XLSX.read(bytes, options);
  } else {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (![208, 207, 17, 224, 161, 177, 26, 225].every((b, i) => bytes[i] === b)) throw new Error();
    const container = XLSX.CFB.read(bytes, { type: 'array' });
    const stream = XLSX.CFB.find(container, '/Workbook') || XLSX.CFB.find(container, '/Book');
    if (!stream?.content) throw new Error();
    checkBiff(stream.content);
    book = XLSX.parse_xlscfb(container, options);
  }
  if (book.SheetNames.length > MAX_SHEETS) throw limit;
  const sheets = [];
  book.SheetNames.forEach((name, i) => {
    if (book.Workbook?.Sheets?.[i]?.Hidden) return;
    const ws = book.Sheets[name];
    if (!ws || (ws['!type'] && ws['!type'] !== 'sheet')) return;
    const rows = [];
    let width = 0;
    function include({ r, c }) {
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0 ||
          r >= remainingRows || c >= 16384) throw limit;
      rows.length = Math.max(rows.length, r + 1);
      width = Math.max(width, c + 1);
    }
    for (const address in ws) {
      if (!/^[A-Z]{1,3}[1-9]\d*$/.test(address)) continue;
      if (--remainingCells < 0) throw limit;
      const cell = ws[address];
      const colors = cell.s?.patternType === 'solid' ? fill(cell.s.fgColor?.rgb) : undefined;
      if (cell.v == null && !colors) continue;
      const { r, c } = XLSX.utils.decode_cell(address);
      include({ r, c });
      const text = checkText(String(cell.w ?? cell.v ?? ''));
      (rows[r] ??= {})[c] = { text, numeric: cell.t === 'n' || cell.t === 'd', colors };
    }
    const ranges = ws['!merges'] || [];
    if (ranges.length > 10000) throw limit;
    for (const range of ranges) include(range.e);
    const merges = mergeIndex(ranges, rows.length, width);
    if ((remainingMerged -= merges.size) < 0) throw limit;
    // Only the visible origin of a merge participates in search.
    for (const [key, { s }] of merges) {
      if (key !== s.r * width + s.c) delete rows[Math.floor(key / width)]?.[key % width];
    }
    remainingRows -= rows.length;
    sheets.push({ name: checkText(name), rows, width, merges });
  });
  if (!sheets.length) throw new Error();
  return sheets;
}

let sheets, order, sortKey;
self.onmessage = async ({ data }) => {
  try {
    if (data.blob) {
      const { blob, ext } = data;
      if (blob.size > 16 * 1024 * 1024) throw limit;
      sheets = ['csv', 'tsv'].includes(ext) ? await delimited(blob, ext) : await workbook(blob, ext);
      self.postMessage({ names: sheets.map(sheet => sheet.name) });
    } else if (data.open != null) {
      order = sortKey = null;
      self.postMessage({ sheet: sheets[data.open], index: data.open });
    } else {
      const { index, sort, query, id } = data;
      const { rows } = sheets[index];
      const key = JSON.stringify(sort);
      if (key !== sortKey) {
        order = sort ? sortRows(rows, sort.col, sort.direction) : null;
        sortKey = key;
      }
      self.postMessage({ id, order, hits: findCells(rows, order, query) });
    }
  } catch (error) {
    self.postMessage({ error: error === limit ? 'This table is too large to preview.'
      : 'Could not read this table. Check the file format and try again.' });
  }
};
