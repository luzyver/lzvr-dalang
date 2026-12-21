// Only traverse known presentation relationships. Targets never become browser URLs.
export function check(ok) {
  if (!ok) throw new Error('Invalid presentation');
}

export function partPath(owner, target) {
  if (!target || target.length > 512 || /[:\\%?#\x00-\x1f]/.test(target)) return null;
  const parts = target.startsWith('/') ? [] : owner.split('/').slice(0, -1);
  for (const segment of target.replace(/^\//, '').split('/')) {
    if (!segment) return null;
    if (segment === '..') {
      if (parts.length <= 1) return null;
      parts.pop();
    } else if (segment !== '.') parts.push(segment);
  }
  return parts[0] === 'ppt' ? parts.join('/') : null;
}

export function parseXml(bytes) {
  check(bytes && bytes.length <= 2_000_000);
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  check(!/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)|\0/i.test(xml));
  check((xml.match(/</g)?.length || 0) <= 40000);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  check(!doc.doctype && !doc.getElementsByTagNameNS('*', 'parsererror').length);
  // Limit repeated scans of inherited master and layout properties.
  function validate(node, depth) {
    check(depth <= 64 && node.childElementCount <= 2048 && node.attributes.length <= 64);
    for (const a of node.attributes) check(a.value.length <= 4096);
    for (let e = node.firstElementChild; e; e = e.nextElementSibling) validate(e, depth + 1);
  }
  validate(doc.documentElement, 0);
  return doc.documentElement;
}

export function rasterSize(bytes) {
  if (!bytes || bytes.length < 12 || bytes.length > 12_000_000) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const valid = (mime, w, h) => w && h && w <= 8192 && h <= 8192 && w * h <= 16000000
    ? { mime, pixels: w * h } : null;
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
    return valid('image/png', view.getUint32(16), view.getUint32(20));
  }
  if (view.getUint16(0) !== 0xffd8) return null;
  for (let i = 2; i + 9 < bytes.length && i < 1000000;) {
    if (bytes[i] !== 255) break;
    const marker = bytes[i + 1], length = view.getUint16(i + 2);
    if (length < 2 || i + 2 + length > bytes.length) break;
    if ([192, 193, 194].includes(marker) && length >= 8) {
      return valid('image/jpeg', view.getUint16(i + 7), view.getUint16(i + 5));
    }
    if (marker === 218 || marker === 217) break;
    i += 2 + length;
  }
  return null;
}

export const attr = (node, key, fallback = null) => node?.getAttribute(key) ?? fallback;
export const children = (node, name) => Array.from(node?.children || []).filter(e => e.localName === name);
export function child(node, ...names) {
  let current = node;
  for (const name of names) {
    let next = current?.firstElementChild;
    while (next && next.localName !== name) next = next.nextElementSibling;
    if (!next) return null;
    current = next;
  }
  return current;
}

export function relId(node, key = 'id') {
  for (const a of node?.attributes || []) {
    if (a.localName === key && a.namespaceURI?.endsWith('/relationships')) return a.value;
  }
  return null;
}

export function openDeck(entries) {
  const cache = new Map();
  function part(path, expected) {
    if (!path) return null;
    if (!cache.has(path)) {
      const root = parseXml(entries.get(path));
      const split = path.lastIndexOf('/') + 1;
      const bytes = entries.get(path.slice(0, split) + '_rels/' + path.slice(split) + '.rels');
      const links = new Map(), types = new Map();
      if (bytes) {
        for (const rel of children(parseXml(bytes), 'Relationship')) {
          if (attr(rel, 'TargetMode', 'Internal') !== 'Internal') continue;
          const target = partPath(path, attr(rel, 'Target'));
          if (!target || !attr(rel, 'Id')) continue;
          links.set(attr(rel, 'Id'), target);
          types.set(attr(rel, 'Type', '').split('/').pop(), target);
        }
      }
      if (cache.size >= 12) cache.delete(cache.keys().next().value);
      cache.set(path, { root, links, types });
    }
    const result = cache.get(path);
    check(result.root.localName === expected);
    return result;
  }

  const presentation = part('ppt/presentation.xml', 'presentation');
  const slides = children(child(presentation.root, 'sldIdLst'), 'sldId')
    .map(node => presentation.links.get(relId(node)));
  check(slides.length && slides.length <= 500 && slides.every(path => path && entries.has(path)));
  const size = child(presentation.root, 'sldSz');
  const width = Number(attr(size, 'cx', 9144000)) / 9525;
  const height = Number(attr(size, 'cy', 6858000)) / 9525;
  check(width >= 48 && height >= 48 && width <= 6000 && height <= 6000);
  return { slides, width, height, entries, part };
}
