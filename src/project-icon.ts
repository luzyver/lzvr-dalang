const ICON_LIMIT = 512 * 1024;
const png = Buffer.from('89504e470d0a1a0a', 'hex');

/** Check each ICO directory entry before storing it. Windows icons can mix PNG and DIB frames. */
export function decodeProjectIcon(encoded: unknown): Buffer | null {
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(ICON_LIMIT / 3)) return null;
  const data = Buffer.from(encoded, 'base64');
  if (data.length > ICON_LIMIT || data.length < 22 || data.toString('base64') !== encoded) return null;
  if (data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== 1) return null;
  const count = data.readUInt16LE(4);
  const end = 6 + count * 16;
  if (!count || end > data.length) return null;
  for (let i = 6; i < end; i += 16) {
    const width = data[i] || 256;
    const height = data[i + 1] || 256;
    const length = data.readUInt32LE(i + 8);
    const offset = data.readUInt32LE(i + 12);
    if (offset < end || length < 40 || offset + length > data.length) return null;
    const frame = data.subarray(offset, offset + length);
    if (frame.subarray(0, 8).equals(png)) {
      if (frame.readUInt32BE(8) !== 13 || frame.toString('latin1', 12, 16) !== 'IHDR'
        || frame.readUInt32BE(16) !== width || frame.readUInt32BE(20) !== height
        || frame.toString('latin1', length - 8, length - 4) !== 'IEND') return null;
    } else {
      const header = frame.readUInt32LE(0);
      const bits = frame.readUInt16LE(14);
      // A DIB's height includes the transparency mask below the color bitmap.
      if (![40, 52, 56, 108, 124].includes(header) || frame.readUInt32LE(4) !== width
        || frame.readUInt32LE(8) !== height * 2 || frame.readUInt16LE(12) !== 1
        || ![1, 4, 8, 16, 24, 32].includes(bits) || header + Math.ceil(width * bits / 32) * 4 * height > length) return null;
    }
  }
  return data;
}
