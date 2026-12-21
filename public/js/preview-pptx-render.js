import { h } from '../vendor/preact.js';
import { attr, child, children, check, relId } from './preview-pptx-package.js';

const clamp = (v, limit) => Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0;
const num = (node, key, fallback = 0) => Number(attr(node, key, fallback));
const px = (node, key, fallback = 0) => clamp(num(node, key, fallback * 9525) / 9525, 20000);
const yes = value => value === '1' || value === 'true';
const tree = part => child(part?.root, 'cSld', 'spTree');
const placeholder = shape => child(shape?.firstElementChild, 'nvPr', 'ph');
const transform = shape => child(shape, 'spPr', 'xfrm') || child(shape, 'grpSpPr', 'xfrm') || child(shape, 'xfrm');
const aliases = new Map([['tx1','dk1'], ['tx2','dk2'], ['bg1','lt1'], ['bg2','lt2']]);

function color(node, palette, fallback) {
  const scheme = child(node, 'schemeClr');
  const key = attr(scheme, 'val');
  const rgb = child(node, 'srgbClr');
  const value = attr(rgb, 'val') || attr(child(node, 'sysClr'), 'lastClr');
  const base = /^[\da-f]{6}$/i.test(value) ? '#' + value : palette.get(key) || fallback;
  if (!base?.startsWith('#')) return base;
  const source = rgb || scheme;
  const alpha = num(child(source, 'alpha'), 'val', 100000);
  const factor = num(child(source, 'lumMod') || child(source, 'shade'), 'val', 100000);
  const offset = num(child(source, 'lumOff'), 'val');
  if (alpha === 100000 && factor === 100000 && !offset) return base;
  const channels = [1, 3, 5].map(i => clamp((parseInt(base.slice(i, i + 2), 16) * factor + offset * 255) / 100000, 255));
  return 'rgba(' + channels.join(',') + ',' + clamp(alpha / 100000, 1) + ')';
}

function paint(node, palette, fallback) {
  if (child(node, 'noFill')) return 'none';
  return color(child(node, 'solidFill') || child(node, 'gradFill', 'gsLst', 'gs'), palette, fallback);
}

function geometry(kind, w, hgt, props) {
  const x = w / 2, y = hgt / 2;
  switch (kind) {
    case 'ellipse': return h('ellipse', { ...props, cx: x, cy: y, rx: x, ry: y });
    case 'line': case 'straightConnector1': return h('line', { ...props, x2: w, y2: hgt });
    case 'triangle': return h('polygon', { ...props, points: `${x},0 ${w},${hgt} 0,${hgt}` });
    case 'diamond': return h('polygon', { ...props, points: `${x},0 ${w},${y} ${x},${hgt} 0,${y}` });
    case 'rightArrow': case 'leftArrow':
      return h('polygon', { ...props, transform: kind === 'leftArrow' ? `rotate(180 ${x} ${y})` : undefined,
        points: `0,${y/2} ${x},${y/2} ${x},0 ${w},${y} ${x},${hgt} ${x},${1.5*y} 0,${1.5*y}` });
    default: return h('rect', { ...props, width: w, height: hgt, rx: kind === 'roundRect' ? Math.min(x,y)/3 : 0 });
  }
}

function textBox(ctx, body, w, height, inherited = [], type = '', fontRef = null) {
  if (!body || !w || !height) return null;
  const title = /^(ctrTitle|title)$/.test(type);
  const master = child(ctx.master?.root, 'txStyles', title ? 'titleStyle' : type === 'body' ? 'bodyStyle' : 'otherStyle');
  const bodies = [body, ...inherited.map(s => child(s, 'txBody'))];
  const bp = bodies.map(b => child(b, 'bodyPr'));
  const anchor = bp.map(b => attr(b, 'anchor')).find(Boolean);
  const padding = ['tIns','rIns','bIns','lIns'].map((key,i) =>
    Math.max(0, px(bp.find(b => b?.hasAttribute(key)), key, i % 2 ? 9.6 : 4.8)) + 'px').join(' ');
  const style = { padding, justifyContent: anchor === 'ctr' ? 'center' : anchor === 'b' ? 'flex-end' : 'flex-start',
    whiteSpace: attr(bp[0], 'wrap') === 'none' ? 'pre' : 'pre-wrap' };
  const levelCache = new Map();
  const paragraphs = children(body, 'p').map(p => {
    check(--ctx.budget >= 0);
    const pp = child(p, 'pPr');
    const level = 'lvl' + (Math.max(0, Math.floor(clamp(num(pp, 'lvl'), 8))) + 1) + 'pPr';
    if (!levelCache.has(level)) {
      levelCache.set(level, [...bodies.map(b => child(b, 'lstStyle', level)), child(master, level)]);
    }
    const styles = [pp, ...levelCache.get(level)].filter(Boolean);
    const defaults = styles.map(s => child(s, 'defRPr')).filter(Boolean);
    const align = attr(styles.find(s => s.hasAttribute('algn')), 'algn');
    const bullet = styles.find(s => child(s, 'buNone') || child(s, 'buChar') || child(s, 'buAutoNum'));
    const prefix = attr(child(bullet, 'buChar'), 'char') || (child(bullet, 'buAutoNum') ? '•' : '');
    const paragraph = {
      textAlign: align === 'ctr' ? 'center' : align === 'r' ? 'right' : align === 'just' ? 'justify' : 'left',
      marginLeft: px(styles.find(s => s.hasAttribute('marL')), 'marL') + 'px',
      textIndent: px(pp, 'indent') + 'px',
      marginTop: clamp(num(child(pp, 'spcBef', 'spcPts'), 'val') / 75, 600) + 'px',
      marginBottom: clamp(num(child(pp, 'spcAft', 'spcPts'), 'val') / 75, 600) + 'px',
      lineHeight: Math.max(.2, clamp(num(child(pp, 'lnSpc', 'spcPct'), 'val', 115000) / 100000, 5)),
    };
    const runs = [];
    for (const run of p.children) {
      check(--ctx.budget >= 0);
      if (run.localName === 'br') runs.push(h('br'));
      if (!['r','fld'].includes(run.localName)) continue;
      const text = child(run, 't')?.textContent || '';
      check((ctx.chars -= text.length) >= 0);
      const props = [child(run, 'rPr'), ...defaults].filter(Boolean);
      const get = key => attr(props.find(r => r.hasAttribute(key)), key);
      const face = attr(child(props.find(r => child(r, 'latin')), 'latin'), 'typeface');
      const fontSize = Math.max(1, clamp(Number(get('sz') ?? (title ? 3200 : 1800)) / 75, 600));
      const ink = color(fontRef, ctx.palette, ctx.palette.get('tx1'));
      const runStyle = {
        fontSize: fontSize + 'px', fontWeight: yes(get('b')) ? 700 : 400, fontStyle: yes(get('i')) ? 'italic' : 'normal',
        fontFamily: /^[\w -]{1,64}$/.test(face || '') ? '"' + face + '", Arial, sans-serif' : undefined,
        textDecoration: get('u') && get('u') !== 'none' ? 'underline' : get('strike') === 'sngStrike' ? 'line-through' : 'none',
        color: paint(props.find(r => child(r, 'solidFill')), ctx.palette, ink),
      };
      if (!runs.length) paragraph.fontSize = fontSize + 'px';
      runs.push(h('span', { style: runStyle }, (runs.length ? '' : prefix ? prefix + ' ' : '') + text));
    }
    return h('div', { style: paragraph }, runs.length ? runs : '\u00a0');
  });
  return h('foreignObject', { width: w, height }, h('div', { class: 'pv-pptx-text', style }, paragraphs));
}

function placeholders(part) {
  const result = new Map();
  for (const shape of children(tree(part), 'sp')) {
    const ph = placeholder(shape);
    if (!ph) continue;
    result.set('idx' + attr(ph, 'idx', '0'), shape);
    result.set(attr(ph, 'type', 'obj'), shape);
  }
  return result;
}

function picture(ctx, part, fill, width, height) {
  const path = part.links.get(relId(child(fill, 'blip'), 'embed'));
  if (!path?.startsWith('ppt/media/') || !width || !height) return null;
  const href = ctx.image(path);
  if (!href) return null;
  const crop = child(fill, 'srcRect');
  const [l,t,r,b] = ['l','t','r','b'].map(key => clamp(num(crop, key) / 100000, 1));
  const w = width / Math.max(.05, 1-l-r), hgt = height / Math.max(.05, 1-t-b);
  return h('svg', { width, height, overflow: 'hidden' },
    h('image', { href, x: -l*w, y: -t*hgt, width: w, height: hgt, preserveAspectRatio: 'none' }));
}

function table(ctx, tbl, width, height) {
  const columns = children(child(tbl, 'tblGrid'), 'gridCol').map(c => px(c, 'w'));
  const rows = children(tbl, 'tr');
  check(columns.length <= 100 && rows.length <= 200);
  const scaleX = width / Math.max(1, columns.reduce((a,b) => a+b, 0));
  const scaleY = height / Math.max(1, rows.reduce((a,b) => a + px(b, 'h'), 0));
  let y = 0;
  return rows.map(row => {
    let x = 0;
    const dy = px(row, 'h') * scaleY;
    const cells = children(row, 'tc').map((cell, i) => {
      check(--ctx.budget >= 0);
      const dx = (columns[i] || 0) * scaleX;
      const group = h('g', { transform: `translate(${x} ${y})` },
        h('rect', { width: dx, height: dy, stroke: '#bbb', fill: paint(child(cell, 'tcPr'), ctx.palette, 'none') }),
        textBox(ctx, child(cell, 'txBody'), dx, dy));
      x += dx;
      return group;
    });
    y += dy;
    return cells;
  });
}

function draw(ctx, part, shape, depth = 0) {
  check(depth <= 12 && --ctx.budget >= 0);
  const kind = shape.localName;
  if (!['sp','pic','grpSp','cxnSp','graphicFrame'].includes(kind)) return null;
  if (yes(attr(child(shape.firstElementChild, 'cNvPr'), 'hidden'))) return null;
  const ph = placeholder(shape);
  if (ph && part !== ctx.slide) return null;
  const layout = ph && ctx.layouts.get('idx' + attr(ph, 'idx', '0'));
  const type = attr(ph, 'type') || attr(placeholder(layout), 'type', ph ? 'obj' : '');
  const masterType = type === 'ctrTitle' ? 'title' : ['obj','subTitle'].includes(type) ? 'body' : type;
  const master = ph && ctx.masters.get(masterType);
  const xf = transform(shape) || transform(layout) || transform(master);
  if (!xf) return null;
  const off = child(xf, 'off'), ext = child(xf, 'ext');
  const w = Math.max(0, px(ext, 'cx')), height = Math.max(0, px(ext, 'cy'));
  const sx = yes(attr(xf, 'flipH')) ? -1 : 1, sy = yes(attr(xf, 'flipV')) ? -1 : 1;
  const angle = clamp(num(xf, 'rot') / 60000, 3600);
  const group = { transform: `translate(${px(off,'x')+w/2} ${px(off,'y')+height/2}) rotate(${angle}) scale(${sx} ${sy}) translate(${-w/2} ${-height/2})` };
  if (kind === 'grpSp') {
    const origin = child(xf, 'chOff'), box = child(xf, 'chExt');
    const x = clamp(w / (px(box,'cx') || w || 1), 100), y = clamp(height / (px(box,'cy') || height || 1), 100);
    group.transform += ` scale(${x} ${y}) translate(${-px(origin,'x')} ${-px(origin,'y')})`;
    return h('g', group, Array.from(shape.children, s => draw(ctx, part, s, depth+1)));
  }
  if (kind === 'graphicFrame') {
    const tbl = child(shape, 'graphic', 'graphicData', 'tbl');
    return tbl && h('g', group, table(ctx, tbl, w, height));
  }
  const sp = child(shape, 'spPr'), style = child(shape, 'style');
  const line = child(sp, 'ln'), connector = kind === 'cxnSp';
  const stroke = paint(line, ctx.palette, color(child(style, 'lnRef'), ctx.palette, connector || line ? '#555555' : 'none'));
  const fill = paint(sp, ctx.palette, color(child(style, 'fillRef'), ctx.palette, 'none'));
  const preset = attr(child(sp, 'prstGeom'), 'prst', connector ? 'line' : 'rect');
  return h('g', group,
    geometry(preset, w, height, { stroke, fill, 'stroke-width': Math.max(0, px(line, 'w', 1)) }),
    picture(ctx, part, child(shape, 'blipFill') || child(sp, 'blipFill'), w, height),
    textBox(ctx, child(shape, 'txBody'), w, height, [layout, master], type, child(style, 'fontRef')));
}

export function renderSlide(deck, index, image) {
  const { width, height, part } = deck;
  const slide = part(deck.slides[index], 'sld');
  const layout = part(slide.types.get('slideLayout'), 'sldLayout');
  const master = part(layout?.types.get('slideMaster'), 'sldMaster');
  const theme = part(master?.types.get('theme'), 'theme');
  const palette = new Map([['dk1','#000000'],['lt1','#ffffff'],['accent1','#4472c4']]);
  for (const item of child(theme?.root, 'themeElements', 'clrScheme')?.children || []) {
    const value = color(item, palette);
    if (value) palette.set(item.localName, value);
  }
  const mapping = child(slide.root, 'clrMapOvr', 'overrideClrMapping') || child(master?.root, 'clrMap');
  for (const [key, name] of aliases) palette.set(key, palette.get(attr(mapping, key, name)) || palette.get(name));
  const ctx = { slide, master, palette, image, layouts: placeholders(layout), masters: placeholders(master),
    budget: 3500, chars: 100000 };
  const layers = [master, layout, slide].filter(Boolean);
  const owner = layers.findLast(p => child(p.root, 'cSld', 'bg')) || slide;
  const bg = child(owner.root, 'cSld', 'bg'), props = child(bg, 'bgPr');
  const fill = paint(props, palette, color(child(bg, 'bgRef'), palette, '#ffffff'));
  const showMaster = [slide, layout].every(p => !['0','false'].includes(attr(p?.root, 'showMasterSp')));
  return h('svg', { viewBox: `0 0 ${width} ${height}`, class: 'pv-pptx-slide', role: 'img', 'aria-label': 'Slide ' + (index+1) },
    h('rect', { width, height, fill: fill === 'none' ? '#ffffff' : fill }),
    picture(ctx, owner, child(props, 'blipFill'), width, height),
    layers.map(p => p === master && !showMaster ? null : Array.from(tree(p)?.children || [], s => draw(ctx, p, s))));
}
