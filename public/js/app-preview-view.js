// The page that shows an app preview (/preview#c=<chat>&p=<port>&u=<path>): pictures of the page from the browser on the
// server (src/preview-browser.ts), drawn on a canvas, with this browser's mouse, touches and keyboard sent back.
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { cx, html } from './lib.js';
import { api, Unauthorized } from './api.js';
import { Icon, Modal } from './ui.js';
import { toast } from './store.js';
import { previewsApi } from './app-preview.js';
import { edited, keyAction, modifiers } from './app-preview-input.js';

const MAC = /^(?:Mac|iP)/.test(navigator.platform);
/** A phone or tablet: the previewed page is shown as on one. */
const TOUCH = matchMedia('(hover: none) and (pointer: coarse)').matches;
/** Kept in the text field while a soft keyboard types, so that Backspace has something to delete. */
const FILL = '\u200b'.repeat(8);

const target = () => {
  const q = new URLSearchParams(location.hash.slice(1));
  return { port: Number(q.get('p')), path: q.get('u') || '/' };
};

/** Keeps where the page went in the address, so that reloading this tab can go back there. */
function remember(url) {
  let u;
  try { u = new URL(url); } catch { return; }
  if (u.protocol !== 'http:' || u.hostname !== 'localhost') return;
  const q = new URLSearchParams(location.hash.slice(1));
  const next = `#c=${encodeURIComponent(q.get('c'))}&p=${u.port || 80}&u=${encodeURIComponent(u.pathname + u.search + u.hash)}`;
  if (next !== location.hash) history.replaceState(null, '', next);
}

/** The connection to the preview: opens again after a drop, until the server says that the preview ended. */
function connect({ id, size, on }) {
  let ws, timer, closed = false, tries = 0;
  // A reloaded tab goes on with the page as it is; a newly opened one asks for its own.
  let fresh = performance.getEntriesByType('navigation')[0]?.type !== 'reload';
  const again = () => { if (!closed) timer = setTimeout(open, Math.min(1000 * 2 ** tries++, 10_000)); };
  async function open() {
    let ticket;
    try {
      ({ ticket } = await api(previewsApi(id), { method: 'POST', body: target() }));
    } catch (e) {
      if (closed || e instanceof Unauthorized) return;
      if (e.status >= 400 && e.status < 500) on.end(e.message); else again();
      return;
    }
    if (closed) return;
    const socket = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminals/socket?ticket=${encodeURIComponent(ticket)}`);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => { send({ ...size(), new: fresh }); fresh = false; };
    socket.onmessage = (m) => {
      if (closed || ws !== socket) return;
      tries = 0;
      if (typeof m.data === 'string') on.message(JSON.parse(m.data)); else on.frame(m.data);
    };
    socket.onclose = (e) => {
      if (closed || ws !== socket) return;
      on.drop();
      if (e.code >= 4400) on.end(e.reason || 'The preview ended.'); else again();
    };
  }
  const send = (m) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
  void open();
  return {
    send,
    restart(anew) { clearTimeout(timer); const old = ws; ws = undefined; old?.close(); fresh = anew; tries = 0; void open(); },
    close() { closed = true; clearTimeout(timer); ws?.close(); },
  };
}

/** Puts text that is still on its way in the clipboard: asked for at once, while the key press still counts. */
function clipboard(text) {
  const blob = text.then((t) => new Blob([t], { type: 'text/plain' }));
  const done = globalThis.ClipboardItem && navigator.clipboard?.write
    ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
    : Promise.reject(new Error('no clipboard'));
  done.catch(() => text.then(() => toast('This browser did not allow copying from the preview.', 'err'), () => {}));
}

/** Passes the mouse, touches and keys on the canvas on. `scale()` gives where the page is on the screen. */
function listen({ canvas, keys, scale, send, act }) {
  const stop = new AbortController();
  const { signal } = stop;
  const at = (e) => { const s = scale(); return { x: Math.round((e.clientX - s.left) * s.k * 10) / 10, y: Math.round((e.clientY - s.top) * s.k * 10) / 10 }; };

  // Moves and wheel turns come faster than pictures: one of each for a picture is enough.
  let move, wheel, frame = 0;
  const flush = () => { cancelAnimationFrame(frame); frame = 0; if (move) send(move); if (wheel) send(wheel); move = wheel = undefined; };
  const soon = () => { frame ||= requestAnimationFrame(flush); };
  const mouse = (e, t, more) => ({ t, ...at(e), held: e.buttons, mod: modifiers(e, MAC), ...more });
  let dragging = false;
  canvas.addEventListener('mousedown', (e) => {
    e.preventDefault(); // or the text field would lose the focus right after getting it
    keys.focus({ preventScroll: true });
    if (e.button > 2) return;
    flush();
    dragging = true;
    send(mouse(e, 'press', { button: e.button, clicks: Math.min(e.detail, 3) }));
  }, { signal });
  addEventListener('mouseup', (e) => {
    if (e.button === 3 || e.button === 4) { if (e.target === canvas) { e.preventDefault(); act(e.button === 3 ? 'back' : 'forward'); } return; }
    if (!dragging) return;
    dragging = e.buttons !== 0;
    flush();
    send(mouse(e, 'release', { button: e.button, clicks: Math.min(e.detail, 3) }));
  }, { signal });
  addEventListener('mousemove', (e) => { if (dragging || e.target === canvas) { move = mouse(e, 'move'); soon(); } }, { signal });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? canvas.clientHeight : 1;
    wheel = { t: 'wheel', ...at(e), dx: (wheel?.dx ?? 0) + e.deltaX * unit, dy: (wheel?.dy ?? 0) + e.deltaY * unit, mod: modifiers(e, MAC) };
    soon();
  }, { signal, passive: false });

  let touch;
  for (const k of ['start', 'move', 'end', 'cancel']) {
    canvas.addEventListener(`touch${k}`, (e) => {
      e.preventDefault(); // no emulated mouse on top of it
      const points = [...e.targetTouches].map((p) => ({ ...at(p), id: p.identifier }));
      const m = { t: 'touch', k, points };
      if (k === 'move') { if (!touch) requestAnimationFrame(() => { if (touch) send(touch); touch = undefined; }); touch = m; return; }
      if (touch) send(touch);
      touch = undefined;
      send(m);
    }, { signal, passive: false });
  }

  // Keys go to a hidden text field, which also takes a paste, an input method and a phone's keyboard.
  const down = new Map();
  let value = keys.value = FILL;
  const reset = () => { value = keys.value = FILL; };
  const tap = (key, vk, text) => { for (const d of [true, false]) send({ t: 'key', down: d, key, code: key, vk, mod: 0, ...(d && text && { text }) }); };
  const up = (code) => { const m = down.get(code); if (m) { down.delete(code); send({ ...m, down: false, text: undefined }); } };
  keys.addEventListener('keydown', (e) => {
    const a = keyAction(e, MAC);
    if (!a || a.here === 'browser') return;
    e.preventDefault();
    if (a.here) {
      act(a.here);
      if (a.here === 'cut') for (const d of [true, false]) send({ t: 'key', down: d, key: 'x', code: 'KeyX', vk: 88, mod: 2 });
      return;
    }
    reset();
    down.set(e.code, a.key);
    send(a.key);
    if (MAC && e.metaKey) up(e.code); // macOS reports no release of a key pressed with Cmd
  }, { signal });
  keys.addEventListener('keyup', (e) => { up(e.code); }, { signal });
  const typed = () => {
    const { back, text } = edited(value, keys.value);
    value = keys.value;
    for (let i = 0; i < back; i++) tap('Backspace', 8);
    for (const [i, line] of text.split('\n').entries()) {
      if (i) tap('Enter', 13, '\r');
      if (line) send({ t: 'text', text: line });
    }
    if (text.includes('\n') || !value) reset();
  };
  // A phone's keyboard composes every word: each letter is passed on. Elsewhere only the finished text is.
  keys.addEventListener('input', (e) => { if (TOUCH || !e.isComposing) typed(); }, { signal });
  keys.addEventListener('compositionend', () => { typed(); setTimeout(reset); }, { signal });
  keys.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (text) send({ t: 'text', text });
  }, { signal });
  keys.addEventListener('blur', () => { for (const code of [...down.keys()]) up(code); reset(); }, { signal });
  return () => { stop.abort(); cancelAnimationFrame(frame); };
}

/** The list of a <select>, or a date or colour, of the page: this browser's own control, over the one in the picture. */
function Picker({ pick, box, onPick, onClose }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (pick.kind === 'select') el.selectedIndex = pick.value;
    el.focus({ preventScroll: true });
    try { el.showPicker(); } catch { /* not in this browser: the control is there to press */ }
  }, []);
  const common = {
    ref, class: 'app-pick', style: box, 'aria-label': pick.label || 'Choose a value', onBlur: onClose,
    onKeyDown: (e) => { if (e.key === 'Escape' || (e.key === 'Enter' && pick.kind !== 'select')) { e.preventDefault(); onClose(); } },
  };
  if (pick.kind !== 'select') {
    const limits = Object.fromEntries(['min', 'max', 'step'].filter((k) => pick[k]).map((k) => [k, pick[k]]));
    return html`<input ...${common} type=${pick.kind} defaultValue=${pick.value} ...${limits} onInput=${(e) => onPick(e.currentTarget.value)} />`;
  }
  const groups = [];
  pick.options.forEach((o, i) => {
    if (!groups.length || groups.at(-1).name !== o.group) groups.push({ name: o.group, options: [] });
    groups.at(-1).options.push(html`<option value=${i} disabled=${o.off} hidden=${o.hidden}>${o.text}</option>`);
  });
  return html`<select ...${common} onChange=${(e) => { onPick(Number(e.currentTarget.value)); onClose(); }}>
    ${groups.map((g) => (g.name ? html`<optgroup label=${g.name}>${g.options}</optgroup>` : g.options))}</select>`;
}

/** alert(), confirm() and prompt() of the page, which waits for the answer. */
function PageDialog({ dialog, onAnswer }) {
  const field = useRef(null);
  const ask = dialog?.kind === 'prompt';
  return html`<${Modal} open=${!!dialog} label="Message from the page" class="dialog confirm" onClose=${() => onAnswer(dialog.kind === 'alert')}>
    ${dialog && html`<form class="dialog-body" onSubmit=${(e) => { e.preventDefault(); onAnswer(true, field.current?.value ?? ''); }}>
      <h2>The page says</h2>
      <p class="confirm-message">${dialog.message}</p>
      ${ask && html`<input ref=${field} defaultValue=${dialog.value} autofocus aria-label="Answer" />`}
      <div class="row end">
        ${dialog.kind !== 'alert' && html`<button type="button" class="btn" onClick=${() => onAnswer(false)}>Cancel</button>`}
        <button class="btn primary" autofocus=${!ask}>${dialog.kind === 'beforeunload' ? 'Leave' : 'OK'}</button>
      </div>
    </form>`}
  <//>`;
}

export function AppPreview({ id }) {
  const stage = useRef(null), canvas = useRef(null), keys = useRef(null), address = useRef(null);
  const link = useRef(null), size = useRef({ w: 0, h: 0 }), copying = useRef(null);
  const [page, setPage] = useState(null);
  const [status, setStatus] = useState('starting'); // starting | live | lost | ended
  const [ended, setEnded] = useState('');
  const [dialog, setDialog] = useState(null);
  const [pick, setPick] = useState(null);
  const [typed, setTyped] = useState(null); // the address while it is being edited

  const send = (m) => link.current.send(m);
  const focusPage = () => keys.current.focus({ preventScroll: true });
  const go = (to, url) => send({ t: 'go', to, url });
  const act = (what) => {
    if (what === 'leave') { address.current.focus(); address.current.select(); return; }
    if (what !== 'copy' && what !== 'cut') { go(what); return; }
    copying.current?.fail();
    const text = new Promise((done, fail) => { copying.current = { done, fail }; });
    text.catch(() => {});
    clipboard(text);
    send({ t: 'copy' });
  };

  useEffect(() => {
    const el = canvas.current;
    const paper = el.getContext('2d', { alpha: false });
    let gone = false, drawing = Promise.resolve(), unseen = 0, drawn = false, arrived = false;
    const seen = () => { for (; unseen > 0 && !document.hidden; unseen--) send({ t: 'seen' }); };
    /** Not before the app's own page: the browser starts with an empty one. */
    const ready = () => { if (drawn && arrived) setStatus('live'); };
    const measure = () => {
      const w = Math.round(stage.current.clientWidth), h = Math.round(stage.current.clientHeight);
      size.current = { w: Math.min(Math.max(w, 200), 3840), h: Math.min(Math.max(h, 200), 2400) };
      return { t: 'size', ...size.current, d: devicePixelRatio, m: TOUCH, z: Intl.DateTimeFormat().resolvedOptions().timeZone };
    };
    const on = {
      frame(data) {
        drawing = drawing.then(async () => {
          const image = await createImageBitmap(new Blob([data], { type: 'image/jpeg' })).catch(() => null);
          if (image && !gone) {
            if (el.width !== image.width || el.height !== image.height) { el.width = image.width; el.height = image.height; }
            paper.drawImage(image, 0, 0);
            image.close();
            drawn = true;
            ready();
          }
          unseen++;
          if (!gone) seen(); // a hidden tab gets no more pictures until it is looked at
        });
      },
      message(m) {
        if (m.t === 'state') { setPage(m); remember(m.url); if (m.url && m.url !== 'about:blank') { arrived = true; ready(); } }
        else if (m.t === 'dialog') setDialog(m.kind ? m : null);
        else if (m.t === 'notice') toast(m.text, 'err');
        else if (m.t === 'copied') { if (m.text) copying.current?.done(m.text); else copying.current?.fail(); copying.current = null; }
        else if (m.t === 'pick') setPick({ ...m, key: Date.now() });
        else if (m.t === 'cursor') el.style.cursor = /^[a-z-]+$/.test(m.cursor) ? m.cursor : '';
        else if (m.t === 'typing' && TOUCH) { if (m.on) keys.current.focus({ preventScroll: true }); else keys.current.blur(); }
      },
      drop() { unseen = 0; drawn = arrived = false; setPick(null); setDialog(null); setStatus('lost'); },
      end(reason) { setEnded(reason); setStatus('ended'); },
    };
    // Laid out first: the browser on the server starts at this size.
    link.current = connect({ id, size: measure, on });
    let wait = 0;
    const resized = new ResizeObserver(() => {
      const { w, h } = size.current;
      clearTimeout(wait);
      wait = setTimeout(() => { const m = measure(); if (m.w !== w || m.h !== h) { setPick(null); send(m); } }, 120);
    });
    resized.observe(stage.current);
    const stop = listen({
      canvas: el, keys: keys.current, send, act,
      scale: () => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, k: size.current.w / r.width }; },
    });
    const elsewhere = () => { setStatus('starting'); link.current.restart(true); }; // another app of the chat, in this same tab
    addEventListener('hashchange', elsewhere);
    document.addEventListener('visibilitychange', seen);
    // iOS lays its keyboard over the page: the space left is the visual viewport's.
    const view = globalThis.visualViewport;
    const fit = () => { stage.current.parentElement.style.height = TOUCH ? `${view.height}px` : ''; scrollTo(0, 0); };
    view?.addEventListener('resize', fit);
    if (!TOUCH) focusPage();
    return () => {
      gone = true;
      link.current.close();
      resized.disconnect();
      clearTimeout(wait);
      stop();
      removeEventListener('hashchange', elsewhere);
      document.removeEventListener('visibilitychange', seen);
      view?.removeEventListener('resize', fit);
    };
  }, [id]);

  useEffect(() => { document.title = `${page?.title || 'App'} · Preview · Dalang`; }, [page?.title]);

  const live = status === 'live';
  const box = pick && (() => {
    const k = canvas.current.clientWidth / size.current.w;
    return { left: `${pick.x * k}px`, top: `${pick.y * k}px`, width: `${Math.max(pick.w * k, 24)}px`, height: `${Math.max(pick.h * k, 20)}px` };
  })();
  const url = (page?.url && page.url !== 'about:blank' ? page.url : `http://localhost:${target().port}${target().path}`).replace(/^http:\/\//, '');
  const button = (icon, label, off, run) => html`<button type="button" class="icon-btn" title=${label} aria-label=${label} disabled=${!live || off} onClick=${run}><${Icon} name=${icon} /></button>`;
  return html`<main class="app-page">
    <header class="app-bar">
      ${button('chevron-left', 'Back', !page?.back, () => go('back'))}
      ${button('chevron-right', 'Forward', !page?.forward, () => go('forward'))}
      <button type="button" class=${cx('icon-btn', page?.loading && live && 'busy')} title="Reload the page" aria-label="Reload the page"
        disabled=${!live} onClick=${() => go('reload')}><${Icon} name="refresh-cw" /></button>
      <form onSubmit=${(e) => { e.preventDefault(); if (live) go('url', address.current.value); setTyped(null); focusPage(); }}>
        <input ref=${address} class="app-address" value=${typed ?? url} aria-label="Address, on the server" disabled=${status === 'ended'}
          spellcheck="false" autocapitalize="off" autocomplete="off" inputmode="url" enterkeyhint="go"
          onInput=${(e) => setTyped(e.currentTarget.value)} onBlur=${() => setTyped(null)}
          onKeyDown=${(e) => { if (e.key === 'Escape') { setTyped(null); focusPage(); } }} />
      </form>
      ${TOUCH && html`<button type="button" class="btn sm" disabled=${!live} onClick=${focusPage}>Keyboard</button>`}
      ${page?.tabs > 1 && html`<button type="button" class="btn sm" disabled=${!live} title="Close the tab the page opened" onClick=${() => go('close')}>Close tab</button>`}
    </header>
    <div class="app-stage" ref=${stage}>
      <canvas ref=${canvas} role="img" aria-label=${`Picture of ${page?.title || 'the page'}. Keys go to the page; F6 moves to the address.`}></canvas>
      <textarea ref=${keys} class="app-keys" aria-label="Keyboard for the page. F6 moves to the address." autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
      ${pick && live && html`<${Picker} key=${pick.key} pick=${pick} box=${box} onPick=${(value) => send({ t: 'picked', value })}
        onClose=${() => { setPick(null); if (!TOUCH) focusPage(); }} />`}
      ${!live && html`<div class=${cx('app-cover', status === 'lost' && 'over')} role="status">
        ${status === 'ended' ? html`<p>${ended}</p><button class="btn primary" onClick=${() => { setStatus('starting'); link.current.restart(false); }}>Open again</button>`
          : html`<p>${status === 'lost' ? 'Connection lost. Connecting again…' : 'Opening the app…'}</p>`}
      </div>`}
    </div>
    <${PageDialog} dialog=${dialog} onAnswer=${(ok, value) => { setDialog(null); send({ t: 'dialog', ok, value }); }} />
  </main>`;
}
