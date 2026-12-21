// Only read known Word properties. XML elements, attributes and relationship targets
// are never forwarded to the browser as markup, stylesheets or navigation URLs.
import { h } from '../vendor/preact.js';

const word = ['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'];
const drawing = ['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main'];
const rel = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const invalid = () => { throw new Error('Invalid DOCX'); };
const children = (el, name) => Array.from(el?.children || []).filter(c =>
  word.includes(c.namespaceURI) && (!name || c.localName === name));
const child = (el, name) => children(el, name)[0];
const attr = (el, key = 'val') => el?.getAttributeNS(word[0], key) ?? el?.getAttributeNS(word[1], key);
const val = (el, name) => attr(child(el, name));
const num = (v, fallback = 0, max = 10000, min = 0) =>
  v != null && Number.isFinite(+v) ? Math.max(min, Math.min(max, +v)) : fallback;
const pt = v => v / 20 + 'pt';
const color = v => /^[a-f0-9]{6}$/i.test(v) ? '#' + v : undefined;
const on = el => !!el && !['0', 'false', 'off', 'none'].includes(attr(el));

function xmlReader(entries) {
  let bytes = 0, tags = 0;
  return (path, root) => {
    const data = entries.get(path);
    if (!data) return;
    if ((bytes += data.length) > 8_000_000) invalid();
    const source = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|\0/i.test(source)) invalid();
    for (const c of source) if (c === '<' && ++tags > 160000) invalid();
    const doc = new DOMParser().parseFromString(source, 'application/xml');
    const el = doc.documentElement;
    if (doc.doctype || el.localName !== root || doc.getElementsByTagName('parsererror').length ||
        (root !== 'Relationships' && !word.includes(el.namespaceURI))) invalid();
    const walker = doc.createTreeWalker(el, 1);
    const depth = new WeakMap([[el, 0]]);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const level = depth.get(node.parentNode) + 1;
      if (level > 64 || node.attributes.length > 64) invalid();
      for (const a of node.attributes) if (a.value.length > 4096) invalid();
      depth.set(node, level);
    }
    return el;
  };
}

// Check decoded dimensions before handing compressed data to an image decoder.
function raster(data) {
  if (!data || data.length < 24 || data.length > 12_000_000) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(12) === 0x49484452) {
    return ['image/png', view.getUint32(16), view.getUint32(20)];
  }
  if (view.getUint16(0) !== 0xffd8) return;
  for (let i = 2; i + 9 < data.length && i < 262144 && data[i] === 255;) {
    const code = data[i + 1], size = view.getUint16(i + 2);
    if (size < 2 || code === 0xda) return;
    if ([192, 193, 194].includes(code)) return ['image/jpeg', view.getUint16(i + 7), view.getUint16(i + 5)];
    i += 2 + size;
  }
}

function images(entries, relationships, urls) {
  const targets = new Map(), cache = new Map();
  let count = 0, pixels = 0, total = 0;
  for (const item of relationships?.children || []) {
    const target = item.getAttribute('Target') || '';
    if (item.localName === 'Relationship' && rel.some(ns => item.getAttribute('Type') === ns + '/image') &&
        (!item.hasAttribute('TargetMode') || item.getAttribute('TargetMode') === 'Internal') &&
        /^(?:\/word\/)?media\/[^/\\:?#%]+$/i.test(target)) {
      targets.set(item.getAttribute('Id'), target.startsWith('/') ? target.slice(1) : 'word/' + target);
    }
  }
  return node => {
    if (++count > 200) invalid();
    const blip = drawing.map(ns => node.getElementsByTagNameNS(ns, 'blip')[0]).find(Boolean);
    const path = targets.get(blip?.getAttributeNS(rel[0], 'embed') || blip?.getAttributeNS(rel[1], 'embed'));
    const alt = node.getElementsByTagNameNS('*', 'docPr')[0]?.getAttribute('descr') || '';
    if (!cache.has(path)) {
      const data = entries.get(path);
      const [type, w, h] = raster(data) || [];
      if (!type || !w || !h || w > 12000 || h > 12000 || w * h > 24000000) return alt || '[Image unavailable]';
      if ((pixels += w * h) > 48000000 || (total += data.length) > 32000000) invalid();
      const src = URL.createObjectURL(new Blob([data], { type }));
      urls.push(src);
      cache.set(path, { src, w, h });
    }
    const { src, w, h: height } = cache.get(path);
    const extent = node.getElementsByTagNameNS('*', 'extent')[0];
    const width = num(extent?.getAttribute('cx'), w * 9525, 19050000, 9525) / 9525;
    const tall = num(extent?.getAttribute('cy'), height * 9525, 19050000, 9525) / 9525;
    return h('img', { src, alt, width: Math.round(width), height: Math.round(tall),
      style: { aspectRatio: width + ' / ' + tall }, decoding: 'async', loading: 'lazy' });
  };
}

function runProps(el) {
  const style = {};
  for (const [name, prop, yes, no] of [
    ['b', 'fontWeight', 'bold', 'normal'], ['i', 'fontStyle', 'italic', 'normal'],
    ['caps', 'textTransform', 'uppercase', 'none'], ['smallCaps', 'fontVariant', 'small-caps', 'normal'],
    ['vanish', 'display', 'none', 'inline'],
  ]) {
    const flag = child(el, name);
    if (flag) style[prop] = on(flag) ? yes : no;
  }
  const u = child(el, 'u'), strike = child(el, 'strike') || child(el, 'dstrike');
  if (u || strike) style.textDecoration = [on(u) && 'underline', on(strike) && 'line-through'].filter(Boolean).join(' ') || 'none';
  const font = attr(child(el, 'rFonts'), 'ascii');
  if (font && /^[\p{L}\d ._-]{1,64}$/u.test(font)) {
    const fallback = /times|cambria|georgia|garamond/i.test(font) ? 'serif' : /courier|consolas/i.test(font) ? 'monospace' : 'Arial, sans-serif';
    style.fontFamily = '"' + font + '", ' + fallback;
  }
  if (val(el, 'sz')) style.fontSize = num(val(el, 'sz'), 22, 288, 4) / 2 + 'pt';
  const vertical = val(el, 'vertAlign');
  if (vertical === 'superscript' || vertical === 'subscript') {
    style.verticalAlign = vertical === 'superscript' ? 'super' : 'sub';
    style.fontSize = '75%';
  }
  const ink = color(val(el, 'color')), fill = color(attr(child(el, 'shd'), 'fill'));
  if (ink) style.color = ink;
  if (fill) style.backgroundColor = fill;
  const highlight = val(el, 'highlight');
  if (/^(?:black|blue|cyan|green|magenta|red|yellow|white|darkBlue|darkCyan|darkGreen|darkMagenta|darkRed|darkGray|lightGray)$/.test(highlight)) style.backgroundColor = highlight;
  return style;
}

function paragraphProps(el) {
  const style = {}, props = { style };
  const space = child(el, 'spacing'), indent = child(el, 'ind'), list = child(el, 'numPr');
  for (const [node, key, prop] of [[space, 'before', 'marginTop'], [space, 'after', 'marginBottom'],
    [indent, 'left', 'marginLeft'], [indent, 'start', 'marginLeft'], [indent, 'right', 'marginRight'],
    [indent, 'firstLine', 'textIndent'], [indent, 'hanging', 'textIndent']]) {
    if (attr(node, key) != null) style[prop] = pt(num(attr(node, key), 0, 6000) * (key === 'hanging' ? -1 : 1));
  }
  const line = attr(space, 'line');
  if (line) style.lineHeight = ['exact', 'atLeast'].includes(attr(space, 'lineRule')) ?
    pt(num(line, 240, 3600, 20)) : num(line, 240, 1440, 60) / 240;
  const align = val(el, 'jc');
  if (['left', 'right', 'start', 'end', 'center', 'both', 'distribute'].includes(align))
    style.textAlign = ['both', 'distribute'].includes(align) ? 'justify' : align;
  if (on(child(el, 'bidi'))) style.direction = 'rtl';
  const fill = color(attr(child(el, 'shd'), 'fill'));
  if (fill) style.backgroundColor = fill;
  if (val(list, 'numId')) props.id = val(list, 'numId');
  if (val(list, 'ilvl')) props.level = Math.floor(num(val(list, 'ilvl'), 0, 8));
  if (val(el, 'outlineLvl')) props.heading = num(val(el, 'outlineLvl'), 9, 9) + 1;
  if (child(el, 'keepNext')) props.keep = on(child(el, 'keepNext'));
  if (child(el, 'pageBreakBefore')) props.breakBefore = on(child(el, 'pageBreakBefore'));
  return props;
}

function styles(root) {
  const defaults = child(root, 'docDefaults');
  const base = { ...paragraphProps(child(child(defaults, 'pPrDefault'), 'pPr')),
    run: runProps(child(child(defaults, 'rPrDefault'), 'rPr')) };
  const definitions = new Map(), cache = new Map();
  let normal = 'Normal';
  for (const el of children(root, 'style')) {
    const id = attr(el, 'styleId');
    if (attr(el, 'type') === 'paragraph' && attr(el, 'default') === '1') normal = id;
    definitions.set(id, el);
  }
  function resolve(id, depth = 0) {
    if (cache.has(id)) return cache.get(id);
    if (depth > 20) invalid();
    const el = definitions.get(id);
    if (!el) return {};
    const parent = resolve(val(el, 'basedOn'), depth + 1);
    const p = paragraphProps(child(el, 'pPr'));
    const result = { ...parent, ...p, style: { ...parent.style, ...p.style },
      run: { ...parent.run, ...runProps(child(el, 'rPr')) } };
    cache.set(id, result);
    return result;
  }
  return { base, resolve, normal };
}

function numberText(n, format) {
  if (format === 'lowerLetter' || format === 'upperLetter') {
    let label = '';
    while (n > 0) {
      label = String.fromCharCode(65 + (n - 1) % 26) + label;
      n = Math.floor((n - 1) / 26);
    }
    return format === 'lowerLetter' ? label.toLowerCase() : label;
  }
  if ((format === 'lowerRoman' || format === 'upperRoman') && n < 4000) {
    let label = '';
    for (const [v, s] of [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],[50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']]) {
      while (n >= v) { label += s; n -= v; }
    }
    return format === 'lowerRoman' ? label.toLowerCase() : label;
  }
  return String(n);
}

function numbering(root) {
  const types = new Map(), lists = new Map();
  for (const def of children(root, 'abstractNum')) {
    const levels = [];
    for (const lvl of children(def, 'lvl')) {
      levels[Math.floor(num(attr(lvl, 'ilvl'), 0, 8))] = {
        start: Math.floor(num(val(lvl, 'start'), 1)), format: val(lvl, 'numFmt'),
        pattern: val(lvl, 'lvlText')?.slice(0, 64), style: paragraphProps(child(lvl, 'pPr')).style,
      };
    }
    types.set(attr(def, 'abstractNumId'), levels);
  }
  for (const instance of children(root, 'num')) {
    const levels = [...(types.get(val(instance, 'abstractNumId')) || [])];
    for (const override of children(instance, 'lvlOverride')) {
      const i = Math.floor(num(attr(override, 'ilvl'), 0, 8));
      if (val(override, 'startOverride')) levels[i] = { ...levels[i], start: Math.floor(num(val(override, 'startOverride'), 1)) };
    }
    lists.set(attr(instance, 'numId'), { levels, counts: [] });
  }
  return (id, level = 0) => {
    if (!id || id === '0') return {};
    const { levels = [], counts = [] } = lists.get(id) || {};
    const current = levels[level];
    counts.length = level + 1;
    counts[level] = counts[level] == null ? current?.start ?? 1 : counts[level] + 1;
    let marker = ['•', '◦', '▪'][level % 3];
    if (current?.format === 'none') marker = '';
    else if (current && current.format !== 'bullet') {
      marker = (current.pattern || '%' + (level + 1) + '.').replace(/%([1-9])/g, (_, i) =>
        numberText(counts[i - 1] ?? levels[i - 1]?.start ?? 1, levels[i - 1]?.format));
    } else if (current?.pattern && !/[\ue000-\uf8ff]/.test(current.pattern)) marker = current.pattern;
    return { marker, style: { marginLeft: (level + 1) * 36 + 'pt', textIndent: '-18pt', ...current?.style } };
  };
}

function paper(section) {
  const size = child(section, 'pgSz'), margins = child(section, 'pgMar');
  const width = num(attr(size, 'w'), 12240, 30000, 3600) / 15;
  const height = num(attr(size, 'h'), 15840, 36000, 3600) / 15;
  const [top, right, bottom, left] = ['top', 'right', 'bottom', 'left'].map((side, i) =>
    Math.min(num(attr(margins, side), 1440) / 15, (i % 2 ? width : height) * .35));
  return { width, height, available: height - top - bottom,
    style: { width: width + 'px', minHeight: height + 'px', padding: [top, right, bottom, left].map(v => v + 'px').join(' ') } };
}

export function renderDocx(entries, urls) {
  const read = xmlReader(entries);
  const body = child(read('word/document.xml', 'document'), 'body');
  if (!body) invalid();
  const { base, normal, resolve } = styles(read('word/styles.xml', 'styles'));
  const list = numbering(read('word/numbering.xml', 'numbering'));
  const image = images(entries, read('word/_rels/document.xml.rels', 'Relationships'), urls);
  let blocks = 0, cells = 0, textLength = 0;

  function paragraph(el, inCell) {
    const p = child(el, 'pPr'), id = val(p, 'pStyle') || normal;
    const inherited = resolve(id), direct = paragraphProps(p);
    const props = { ...base, ...inherited, ...direct };
    const { marker, style: indent } = list(props.id, props.level);
    const heading = props.heading ?? Number(/^heading\s*([1-6])$/i.exec(id)?.[1]);
    const title = /^title$/i.test(id);
    const fallback = title || heading <= 6 ? {
      fontWeight: 'bold', fontSize: (title ? 28 : [24, 20, 16, 14, 12, 11][heading - 1]) + 'pt',
      marginTop: '12pt', marginBottom: '6pt',
    } : {};
    const style = { ...base.style, ...fallback, ...inherited.style, ...indent, ...direct.style };
    const tag = heading <= 6 && Number.isInteger(heading) ? 'h' + heading : title ? 'h1' : 'p';
    const parts = [];
    let content = marker ? [h('span', { class: 'pv-docx-marker' }, marker)] : [];
    function flush() {
      parts.push({ keep: props.keep ?? (tag !== 'p'), before: !!parts.length || props.breakBefore,
        node: h(tag, { style }, content.length ? content : h('br')) });
      content = [];
    }
    function inline(parent) {
      for (const item of children(parent)) {
        if (['hyperlink', 'smartTag', 'ins', 'sdt', 'sdtContent', 'fldSimple'].includes(item.localName)) {
          inline(item);
          continue;
        }
        if (item.localName !== 'r') continue;
        const r = child(item, 'rPr');
        const font = { ...base.run, ...fallbackFont, ...inherited.run, ...resolve(val(r, 'rStyle')).run, ...runProps(r) };
        let run = [];
        for (const c of children(item)) {
          switch (c.localName) {
            case 't':
              if ((textLength += c.textContent.length) > 1500000) invalid();
              if (c.textContent) run.push(c.textContent);
              break;
            case 'tab': run.push('\t'); break;
            case 'noBreakHyphen': run.push('‑'); break;
            case 'drawing': run.push(image(c)); break;
            case 'cr':
            case 'br':
              if (!inCell && attr(c, 'type') === 'page') {
                if (run.length) content.push(h('span', { style: font }, run));
                flush();
                run = [];
              } else run.push(h('br'));
              break;
          }
        }
        if (run.length) content.push(h('span', { style: font }, run));
      }
    }
    const fallbackFont = fallback.fontSize ? { fontSize: fallback.fontSize, fontWeight: 'bold' } : {};
    inline(el);
    flush();
    return parts;
  }

  function table(el, depth) {
    const grid = children(child(el, 'tblGrid'), 'gridCol').map(col => num(attr(col, 'w')));
    if (grid.length > 128) invalid();
    const sum = grid.reduce((a, b) => a + b, 0);
    const columns = sum ? h('colgroup', null, grid.map(w => h('col', { style: { width: w / sum * 100 + '%' } }))) : null;
    const rows = children(el, 'tr').map(row => {
      const header = on(child(child(row, 'trPr'), 'tblHeader'));
      let width = 0;
      return h('tr', null, children(row, 'tc').map(cell => {
        const props = child(cell, 'tcPr');
        const span = Math.floor(num(val(props, 'gridSpan'), 1, 128, 1));
        if ((width += span) > 128 || (cells += span) > 10000) invalid();
        const align = val(props, 'vAlign');
        const style = { backgroundColor: color(attr(child(props, 'shd'), 'fill')),
          verticalAlign: align === 'center' ? 'middle' : align === 'bottom' ? 'bottom' : 'top' };
        return h(header ? 'th' : 'td', { colSpan: span, style }, flow(cell, depth + 1).map(b => b.node));
      }));
    });
    const makeTable = group => h('table', null, columns, h('tbody', null, group));
    return { node: makeTable(rows), rows, makeTable };
  }

  function flow(parent, depth = 0) {
    if (depth > 8) invalid();
    const result = [];
    for (const el of children(parent)) {
      if (++blocks > 15000) invalid();
      if (el.localName === 'p') result.push(...paragraph(el, depth > 0));
      if (el.localName === 'tbl') result.push(table(el, depth));
      if (el.localName === 'sdt') result.push(...flow(child(el, 'sdtContent'), depth + 1));
    }
    return result;
  }
  const items = flow(body);
  if (items.length > 12000) invalid();
  return { ...paper(child(body, 'sectPr')), items };
}

// Keep each paragraph and table row intact. Oversized blocks expand the page.
export function paginate(items, heights, available) {
  const pages = [[]];
  let used = 0;
  function nextPage() {
    if (pages.length >= 500) invalid();
    pages.push([]);
    used = 0;
  }
  items.forEach((item, i) => {
    if (item.rows) {
      let group = [];
      item.rows.forEach((row, j) => {
        const height = heights[i][j];
        if ((group.length || pages.at(-1).length) && used + height > available) {
          if (group.length) pages.at(-1).push(item.makeTable(group));
          nextPage();
          group = [];
        }
        group.push(row);
        used += height;
      });
      if (group.length) pages.at(-1).push(item.makeTable(group));
      return;
    }
    let needed = heights[i];
    if (item.keep && !items[i + 1]?.before) {
      const next = heights[i + 1];
      const together = needed + ((Array.isArray(next) ? next[0] : next) ?? 0);
      if (together <= available) needed = together;
    }
    if (pages.at(-1).length && (item.before || used + needed > available)) nextPage();
    pages.at(-1).push(item.node);
    used += heights[i];
  });
  return pages;
}
