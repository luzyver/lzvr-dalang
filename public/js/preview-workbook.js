// Worker-only structural checks. SheetJS's sheetRows is per sheet, and does
// not bound allocation of cells, styles or hyperlinks across the workbook.
export const MAX_SHEETS = 64, MAX_ROWS = 200000, MAX_CELLS = 300000;
export const limit = new Error('Preview limit');
const invalid = () => { throw new Error('Invalid workbook'); };
const decoder = new TextDecoder('utf-8', { fatal: true });
const attr = (tag, pattern) => pattern.exec(tag)?.[1];
const rowOrCell = /\sr\s*=\s*["']([^"']*)["']/;
const reference = /\sref\s*=\s*["']([^"']*)["']/;

function address(ref) {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(ref);
  if (!match) invalid();
  let column = 0;
  for (const ch of match[1]) column = column * 26 + ch.charCodeAt(0) - 64;
  if (column > 16384 || +match[2] > MAX_ROWS) throw limit;
  return { column, row: +match[2] };
}

// Scan opening tags one at a time. Do not build a DOM or trust cached
// dimensions: blank rows, repeated cells and sparse addresses all cost work.
export function checkXlsx(files) {
  const xml = path => {
    if (!files.has(path)) invalid();
    const text = decoder.decode(files.get(path));
    if (text.includes('\0')) invalid();
    return text;
  };
  // SheetJS also recognizes other ZIP-based formats. Only let it parse
  // the same Excel package and workbook parts that we inspect here.
  if (!files.has('[Content_Types].xml')) invalid();
  for (const path of files.keys()) {
    if (/^(meta-inf\/manifest\.xml|objectdata\.xml|index\/document\.iwa)$/i.test(path)) invalid();
  }
  for (const [tag] of xml('[Content_Types].xml').matchAll(/<(?:[\w.-]+:)?Override\b[^<>]*>/g)) {
    const part = attr(tag, /\sPartName\s*=\s*["']([^"']*)["']/);
    if (/(?:sheet|template)\.[^"']*main\+xml|sheet\.binary/i.test(tag) && part !== '/xl/workbook.xml') invalid();
    if (/sharedStrings\+xml/i.test(tag) && part !== '/xl/sharedStrings.xml') invalid();
  }
  if (files.has('xl/sharedStrings.xml')) {
    let strings = 0;
    for (const _ of xml('xl/sharedStrings.xml').matchAll(/<(?:[\w.-]+:)?si\b/g)) {
      if (++strings > MAX_CELLS) throw limit;
    }
  }
  const targets = new Map();
  for (const [tag] of xml('xl/_rels/workbook.xml.rels').matchAll(/<(?:[\w.-]+:)?Relationship\b[^<>]*>/g)) {
    const id = attr(tag, /\sId\s*=\s*["']([^"']*)["']/);
    if (!id || targets.has(id)) invalid();
    if (targets.size >= 1500) throw limit;
    targets.set(id, attr(tag, /\sTarget\s*=\s*["']([^"']*)["']/));
  }
  const paths = new Set();
  for (const [tag] of xml('xl/workbook.xml').matchAll(/<(?:[\w.-]+:)?sheet\b[^<>]*>/g)) {
    if (paths.size >= MAX_SHEETS) throw limit;
    const path = targets.get(attr(tag, /\s(?:[\w.-]+:)?id\s*=\s*["']([^"']*)["']/))?.replace(/^\/xl\//, '');
    if (!/^worksheets\/[^/]+\.xml$/.test(path) || paths.has(path)) invalid();
    paths.add(path);
  }
  if (!paths.size) invalid();

  let rows = 0, cells = 0, columns = 0;
  for (const path of paths) {
    let height = 0, count = 0, lastRow = 0, merges = 0;
    const tags = /<(?:[\w.-]+:)?(row|c|dimension|mergeCell|hyperlink|col)\b[^<>]*>/g;
    for (const [tag, type] of xml('xl/' + path).matchAll(tags)) {
      if (type === 'row') {
        lastRow = Number(attr(tag, rowOrCell) ?? lastRow + 1);
        if (!Number.isSafeInteger(lastRow) || lastRow < 1) invalid();
        height = Math.max(height, lastRow, ++count);
      } else if (type === 'c') {
        ++cells;
        const ref = attr(tag, rowOrCell);
        if (ref) height = Math.max(height, address(ref).row);
      } else if (type === 'col') {
        const min = Number(attr(tag, /\smin\s*=\s*["']([^"']*)["']/)), max = Number(attr(tag, /\smax\s*=\s*["']([^"']*)["']/));
        if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) invalid();
        if (max > 16384 || (columns += max - min + 1) > MAX_CELLS) throw limit;
      } else {
        const ref = attr(tag, reference);
        if (!ref) invalid();
        const [start, end = start] = ref.split(':').map(address);
        if (start.column > end.column || start.row > end.row) invalid();
        height = Math.max(height, end.row);
        if (type === 'mergeCell' && ++merges > 10000) throw limit;
        // SheetJS creates a cell for every coordinate in a hyperlink range.
        if (type === 'hyperlink') cells += (end.row - start.row + 1) * (end.column - start.column + 1);
      }
      if (rows + height > MAX_ROWS || cells > MAX_CELLS) throw limit;
    }
    rows += height;
  }
}

// BIFF records in the OLE Workbook/Book stream. Count rows per substream
// and expand MulRK and MulBlank counts arithmetically, without creating cells.
const cellRecords = new Set([2, 3, 4, 5, 6, 0x1c, 0xbd, 0xbe, 0xd6, 0xfd,
  0x201, 0x203, 0x204, 0x205, 0x206, 0x27e, 0x406]);
export function checkBiff(bytes) {
  if (Array.isArray(bytes)) bytes = Uint8Array.from(bytes);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const short = pos => data.getUint16(pos, true);
  let sheets = 0, rows = 0, height = 0, count = 0, cells = 0;
  for (let pos = 0; pos < bytes.length;) {
    // OLE writers may pad a short workbook stream with zero bytes.
    if (pos + 4 > bytes.length) {
      if (bytes.subarray(pos).some(Boolean)) invalid();
      break;
    }
    const id = short(pos), length = short(pos + 2);
    pos += 4;
    if (pos + length > bytes.length || id === 0x2f) invalid(); // FilePass
    if (id === 0xfc && length >= 8 && data.getUint32(pos + 4, true) > MAX_CELLS) throw limit; // SST
    if (id === 0x85 && ++sheets > MAX_SHEETS) throw limit; // BoundSheet
    if (id === 0x0a) { // EOF
      rows += height;
      count = height = 0;
    } else if (id === 0x200 && length >= 8) { // Dimensions (last row exclusive)
      height = Math.max(height, length >= 14 ? data.getUint32(pos + 4, true) : short(pos + 2));
    } else if (id === 0x208 || cellRecords.has(id)) {
      if (length < 4) invalid();
      height = Math.max(height, short(pos) + 1);
      if (id === 0x208) height = Math.max(height, ++count);
      else if (id === 0xbd || id === 0xbe) {
        const n = (length - 6) / (id === 0xbd ? 6 : 2);
        if (n < 1 || n !== short(pos + length - 2) - short(pos + 2) + 1) invalid();
        cells += n;
      } else ++cells;
    } else if (id === 0x1b8 && length >= 8) { // HLink
      const h = short(pos + 2) - short(pos) + 1, w = short(pos + 6) - short(pos + 4) + 1;
      if (h < 1 || w < 1) invalid();
      height = Math.max(height, short(pos + 2) + 1);
      cells += h * w;
    }
    if (rows + height > MAX_ROWS || cells > MAX_CELLS) throw limit;
    pos += length;
  }
}
