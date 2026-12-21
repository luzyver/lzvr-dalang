export function pageLayout(width, height, rotation, mode, availableWidth, availableHeight) {
  if (![width, height].every(n => Number.isFinite(n) && n > 0 && n <= 100000)) throw new RangeError();
  if (rotation % 180) [width, height] = [height, width];
  const fit = mode === 'page' ? Math.min(availableWidth / width, availableHeight / height) : availableWidth / width;
  const scale = Math.min(typeof mode === 'number' ? mode : fit, 12000 / Math.max(width, height));
  return { width: width * scale, height: height * scale, scale };
}

export function rasterSize(width, height, dpi) {
  const ratio = Math.min(dpi, 4096 / width, 4096 / height, Math.sqrt(4_000_000 / (width * height)));
  return { width: Math.max(1, Math.floor(width * ratio)), height: Math.max(1, Math.floor(height * ratio)) };
}

// Keep offsets in the original UTF-16 strings, including when case folding changes length.
export function findMatches(items, query, limit) {
  const words = query.trim().split(/\s+/);
  if (!words[0] || limit < 1) return [];
  const literal = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const pattern = new RegExp(literal, 'giu');
  const text = items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
  const hits = [];
  let index = 0, start = 0;
  for (const match of text.matchAll(pattern)) {
    while (start + items[index].str.length <= match.index) {
      const item = items[index++];
      start += item.str.length + (item.hasEOL ? 1 : 0);
    }
    hits.push({ item: items[index], offset: match.index - start, length: match[0].length });
    if (hits.length >= limit) break;
  }
  return hits;
}
