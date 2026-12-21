// A deliberately narrow ZIP32 reader. Never trust the size in the directory alone.
const MiB = 1024 ** 2;
const invalid = () => { throw new Error('Invalid or unsupported archive.'); };
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});
function checksum(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = (c >>> 8) ^ crcTable[(c ^ bytes[i]) & 255];
  return (~c) >>> 0;
}

export async function indexZip(blob, signal) {
  if (blob.size > 40 * MiB) invalid();
  const data = new Uint8Array(await blob.arrayBuffer());
  signal?.throwIfAborted();
  const view = new DataView(data.buffer);
  const short = i => view.getUint16(i, true);
  const long = i => view.getUint32(i, true);
  let end = data.length - 22;
  while (end >= Math.max(0, data.length - 65557) && long(end) !== 0x06054b50) end--;
  if (end < 0 || long(end) !== 0x06054b50 || short(end+20) + end + 22 !== data.length || long(end+4)) invalid();
  const count = short(end+10);
  let pos = long(end+16);
  if (count > 1500 || short(end+8) !== count || pos + long(end+12) !== end) invalid();
  const directory = pos, entries = [], seen = new Set();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (long(pos) !== 0x02014b50 || short(pos+34)) invalid();
    const flags = short(pos+8), method = short(pos+10), crc = long(pos+16);
    const packed = long(pos+20), size = long(pos+24), len = short(pos+28), offset = long(pos+42);
    if (flags & 0x41) throw new Error('Password protected archive.');
    if (![0,8].includes(method) || len > 512 || !len || (long(pos+38) >>> 28) === 10) invalid();
    const name = decoder.decode(data.subarray(pos+46, pos+46+len));
    const folder = name.endsWith('/');
    const parts = name.replace(/\/$/, '').split('/');
    if (seen.has(name) || parts.length > 20 || /[\\:\x00-\x1f\u202a-\u202e]/.test(name) ||
        parts.some(s => !s || s === '..' || s === '.')) invalid();
    seen.add(name);
    total += size;
    if (total > 64 * MiB || size > 24 * MiB || size > Math.max(256 * 1024, packed * 200)) invalid();
    if (long(offset) !== 0x04034b50 || short(offset+6) !== flags || short(offset+8) !== method ||
        short(offset+26) !== len || decoder.decode(data.subarray(offset+30, offset+30+len)) !== name) invalid();
    const start = offset + 30 + len + short(offset+28);
    if (start + packed > directory || (!method && packed !== size)) invalid();
    entries.push({ name, folder, size, packed, method, crc, offset, start, data });
    pos += 46 + len + short(pos+30) + short(pos+32);
  }
  if (pos !== end) invalid();
  let last = 0;
  for (const entry of entries.slice().sort((a,b) => a.offset - b.offset)) {
    if (entry.offset < last) invalid();
    last = entry.start + entry.packed;
  }
  return entries;
}

export async function unpack({ data, start, packed, size, method, crc }, signal) {
  signal?.throwIfAborted();
  const input = data.subarray(start, start + packed);
  let bytes = input;
  if (method === 8) {
    bytes = new Uint8Array(size);
    const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate-raw'), { signal });
    const reader = stream.getReader();
    let n = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (n + value.length > size) invalid();
        bytes.set(value, n);
        n += value.length;
      }
      if (n !== size) invalid();
    } finally { await reader.cancel().catch(() => {}); }
  }
  if (checksum(bytes) !== crc) invalid();
  return bytes;
}

export async function readOffice(blob, signal) {
  const files = new Map();
  for (const entry of await indexZip(blob, signal)) {
    if (entry.folder) continue;
    const bytes = await unpack(entry, signal);
    if (/\.(xml|rels)$/i.test(entry.name) && /<!DOCTYPE|<!ENTITY/i.test(new TextDecoder().decode(bytes))) invalid();
    files.set(entry.name, bytes);
  }
  return files;
}

// SheetJS parses ZIP headers itself. Rebuild stored entries so it never sees unchecked
// metadata, duplicate names, hidden local records or another compressed stream.
export async function verifiedWorkbook(blob, inspect) {
  const files = await readOffice(blob);
  inspect(files);
  if (!files.has('xl/workbook.xml')) invalid();
  const local = [], directory = [];
  let offset = 0, length = 0;
  for (const [path, bytes] of files) {
    const name = new TextEncoder().encode(path);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 2048, true);
    head.setUint32(14, checksum(bytes), true);
    head.setUint32(18, bytes.length, true);
    head.setUint32(22, bytes.length, true);
    head.setUint16(26, name.length, true);
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, 20, true);
    new Uint8Array(record.buffer).set(new Uint8Array(head.buffer, 4), 6);
    record.setUint32(42, offset, true);
    local.push(head, name, bytes);
    directory.push(record, name);
    offset += 30 + name.length + bytes.length;
    length += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.size, true);
  end.setUint16(10, files.size, true);
  end.setUint32(12, length, true);
  end.setUint32(16, offset, true);
  return new Uint8Array(await new Blob([...local, ...directory, end]).arrayBuffer());
}
