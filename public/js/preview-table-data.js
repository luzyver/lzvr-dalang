// Zero-based coordinates throughout, including search hits in displayed row order.
export function column(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name;
  }
  return name;
}

export function sortRows(rows, col, direction) {
  const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  const values = rows.map(row => row[col]?.trim() || '');
  const numeric = values.every(v => !v || Number.isFinite(Number(v)));
  return rows.map((_, i) => i).sort((a, b) => {
    const x = values[a], y = values[b];
    if (!x || !y) return Number(!x) - Number(!y);
    return direction * (numeric ? Number(x) - Number(y) : compare(x, y));
  });
}

export function findCells(rows, order, query) {
  const hits = [];
  if (!query) return hits;
  const needle = query.toLowerCase();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[order?.[i] ?? i];
    if (!row) continue;
    for (const c in row) {
      if ((row[c].text ?? row[c]).toLowerCase().includes(needle)) hits.push([i, +c]);
    }
  }
  return hits;
}

// Bound the total covered area, including empty cells. This also makes viewport
// lookup constant-time when a merge starts above or to the left of the window.
export function mergeIndex(ranges, height, width) {
  const index = new Map();
  for (const range of ranges) {
    const { s, e } = range;
    if (![s.r, s.c, e.r, e.c].every(Number.isInteger) || s.r < 0 || s.c < 0 ||
        e.r < s.r || e.c < s.c || e.r >= height || e.c >= width ||
        index.size + (e.r - s.r + 1) * (e.c - s.c + 1) > 100000) throw new Error('Invalid merge');
    for (let r = s.r; r <= e.r; r++) {
      for (let c = s.c; c <= e.c; c++) {
        const key = r * width + c;
        if (index.has(key)) throw new Error('Overlapping merges');
        index.set(key, range);
      }
    }
  }
  return index;
}

export function fill(rgb) {
  if (typeof rgb !== 'string' || !/^(?:[\da-f]{2})?[\da-f]{6}$/i.test(rgb)) return;
  const hex = rgb.slice(-6);
  const [r, g, b] = hex.match(/../g).map(pair => {
    const value = parseInt(pair, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return ['#' + hex, 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000' : '#fff'];
}
