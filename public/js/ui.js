// Shared UI primitives: icons, dialogs, menus, segmented controls, switches, toasts, empty states and pane resizers.
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { signal } from '../vendor/signals.js';
import { html, cx } from './lib.js';
import { toasts, dismissToast } from './store.js';
import { focusCommand, placePopup } from './popup.js';

/** A Lucide icon from /icons, drawn as a CSS mask so it takes the text colour. */
export function Icon({ name, class: cls }) {
  return html`<span class=${cx('i', cls)} style=${{ '--m': `url(/icons/${name}.svg)` }} aria-hidden="true"></span>`;
}

/** Swipe down on the header, leaving scroll gestures and header buttons alone. */
export function sheetDrag(event, close) {
  if (!event.isPrimary || event.button !== 0 || event.target.closest('button, input, a')) return;
  const head = event.currentTarget;
  const { pointerId, clientY, clientX } = event;
  head.setPointerCapture(pointerId);
  const listeners = new AbortController();
  const stop = () => listeners.abort();
  const options = { signal: listeners.signal };
  head.addEventListener('pointercancel', stop, options);
  head.addEventListener('lostpointercapture', stop, options);
  head.addEventListener('pointerup', e => {
    if (e.pointerId !== pointerId) return;
    stop();
    if (e.clientY - clientY > Math.max(52, Math.abs(e.clientX - clientX))) close();
  }, options);
}

/**
 * The Dalang mark: a gunungan (the leaf-shaped wayang figure that opens and closes a play) with the tree of life inside,
 * branching like the agents one dalang drives. Coloured by the theme, so it follows the accent palette.
 */
/** The database engines' names, by driver. */
export const DRIVERS = { postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', sqlite: 'SQLite', mongodb: 'MongoDB', redis: 'Redis', elasticsearch: 'Elasticsearch' };
/** Each engine's logo (public/icons/db-*.svg, from Simple Icons), in its own colour (public/css). */
export const ENGINE_ICONS = { postgres: 'db-postgresql', mysql: 'db-mysql', mariadb: 'db-mariadb', sqlite: 'db-sqlite', mongodb: 'db-mongodb', redis: 'db-redis', elasticsearch: 'search' };
export const EngineIcon = ({ driver, class: cls }) => html`<${Icon} name=${ENGINE_ICONS[driver] || 'database'} class=${cx('engine', `engine-${driver}`, cls)} />`;

export const Logo = ({ size = 26 }) => html`<svg class="logo" width=${size} height=${size} viewBox="0 0 32 32" aria-hidden="true">
  <rect class="logo-tile" width="32" height="32" rx="7.5" />
  <g transform="translate(5.6 5.4) scale(.866)">
    <path class="logo-mark" d="M12 2.2C14.2 5.4 18.6 9 18.6 13.6C18.6 16.6 16 18.4 12 18.4C8 18.4 5.4 16.6 5.4 13.6C5.4 9 9.8 5.4 12 2.2Z" />
    <path class="logo-cut" d="M12 16.6V9M12 12.6 9.4 10.4M12 12.6l2.6-2.2" />
    <path class="logo-base" d="M8.5 21h7" />
  </g>
</svg>`;

// A small inline indicator keeps the action label visible during a write.
export const BusyDots = ({ class: cls }) => html`<span class=${cx('busy-dots', cls)} aria-hidden="true"><span></span><span></span><span></span></span>`;

/**
 * A native modal <dialog>: focus trap, Esc and the backdrop come for free. `open` drives it; `onClose` runs when the
 * user closes it (Esc or a click on the backdrop). Children only render while open.
 */
export function Modal({ open, onClose, class: cls, label, descriptionId, children }) {
  const ref = useRef(null);
  const backdrop = useRef(false);
  useLayoutEffect(() => {
    const d = ref.current;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return html`<dialog ref=${ref} class=${cx('modal', cls)} aria-label=${label} aria-describedby=${descriptionId}
    onClose=${() => open && onClose()} onCancel=${(e) => { e.preventDefault(); onClose(); }}
    onPointerDown=${(e) => { backdrop.current = e.target === ref.current; }}
    onClick=${(e) => { if (backdrop.current && e.target === ref.current) onClose(); }}>${open && children}</dialog>`;
}

const asking = signal(null);

/**
 * Asks the user to confirm an action in a modal, in place of window.confirm. Resolves true when they confirm, false
 * when they cancel or close it. `danger` styles the confirm button for actions that delete or throw work away.
 */
export function confirmDialog({ title, message, confirmText = 'Confirm', danger = false }) {
  asking.value?.resolve(false);
  return new Promise((resolve) => { asking.value = { title, message, confirmText, danger, resolve }; });
}

/** Renders the dialog `confirmDialog` asks; mounted once at the app root. */
export function ConfirmDialog() {
  const a = asking.value;
  const done = (ok) => { asking.value = null; a.resolve(ok); };
  return html`<${Modal} open=${!!a} label=${a?.title} descriptionId=${a?.message ? 'confirm-message' : undefined}
    class="dialog confirm" onClose=${() => done(false)}>
    ${a && html`<div class="dialog-body">
      <div class="confirm-copy">
        <${Icon} name=${a.danger ? 'triangle-alert' : 'info'} class=${a.danger ? 'warning' : 'notice'} />
        <div><h2>${a.title}</h2>
          ${a.message && html`<p id="confirm-message" class="confirm-message">${a.message}</p>`}
        </div>
      </div>
      <div class="row end">
        <button class="btn" autofocus=${a.danger} onClick=${() => done(false)}>Cancel</button>
        <button class=${cx('btn primary', a.danger && 'danger')} autofocus=${!a.danger} onClick=${() => done(true)}>${a.confirmText}</button>
      </div>
    </div>`}
  <//>`;
}

/**
 * A button that opens a small menu. The menu is fixed-positioned from the button's place on screen, so a scrolling
 * sidebar cannot clip it, and it opens upwards near the bottom of the screen. With `text` the button shows it next to
 * the icon instead of being an icon button; `align="start"` lines the menu up with the button's left edge, not its right.
 */
export function Menu({ icon = 'ellipsis', label, text, align = 'end', children, class: cls, buttonClass }) {
  const [initial, setInitial] = useState(null);
  const wrap = useRef(null);
  const trigger = useRef(null);
  const menu = useRef(null);
  const close = () => setInitial(null);
  const dismiss = () => {
    if (menu.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    close();
  };
  useLayoutEffect(() => {
    if (!initial) return;
    placePopup(menu.current, trigger.current, align);
    focusCommand(menu.current, initial);
  }, [initial, align]);
  useEffect(() => {
    if (!initial) return undefined;
    const outside = (e) => { if (!e.composedPath().includes(wrap.current)) close(); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    // Scrolling a long list inside the popup does not move its anchor.
    addEventListener('scroll', outside, true);
    addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      removeEventListener('scroll', outside, true);
      removeEventListener('resize', close);
    };
  }, [initial]);
  const key = (e) => {
    if (initial) menuKey(e, menu.current, dismiss);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setInitial(e.key === 'ArrowDown' ? 'Home' : 'End');
    }
  };
  return html`<div class=${cx('menu', cls)} ref=${wrap} onKeyDown=${key}>
    <button type="button" ref=${trigger} class=${cx(!text && 'icon-btn', buttonClass)} aria-label=${text ? undefined : label} title=${label}
      aria-haspopup="menu" aria-expanded=${!!initial} onClick=${(e) => { e.stopPropagation(); setInitial(initial ? null : 'Home'); }}>
      <${Icon} name=${icon} />${text && html`<span>${text}</span>`}</button>
    ${initial && html`<div class="menu-pop" ref=${menu} role="menu" tabIndex="-1" aria-label=${label}
      onClick=${(e) => { e.stopPropagation(); if (e.target.closest('button:enabled')) dismiss(); }}>${children}</div>`}
  </div>`;
}

function menuKey(e, menu, dismiss) {
  if (e.key === 'Tab') { dismiss(); return; }
  if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') dismiss();
  else focusCommand(menu, e.key);
}

export const MenuItem = ({ icon, danger, disabled, onClick, title, children }) => html`
  <button type="button" role="menuitem" disabled=${disabled} class=${cx('menu-item', danger && 'danger')} title=${title} onClick=${onClick}>
    ${icon && html`<${Icon} name=${icon} />`}<span>${children}</span>
  </button>`;

export const PaletteHelp = () => html`<div class="palette-help">
  <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
  <span><kbd>Enter</kbd> Select</span>
  <span><kbd>Esc</kbd> Close</span>
</div>`;

/** A segmented control: `options` is [value, label, icon?][]. */
export const Seg = ({ value, options, onChange, label, small }) => html`
  <div class=${cx('seg', small && 'sm')} role="radiogroup" aria-label=${label}>
    ${options.map(([v, text, icon]) => html`<button key=${v} role="radio" aria-checked=${v === value} class=${cx(v === value && 'active')} onClick=${() => onChange(v)}>
      ${icon && html`<${Icon} name=${icon} />`}${text}</button>`)}
  </div>`;

export const Switch = ({ checked, onChange, title, disabled }) => html`
  <label class="switch" title=${title}>
    <input type="checkbox" role="switch" checked=${checked} disabled=${disabled} aria-label=${title} onChange=${(e) => onChange(e.currentTarget.checked)} /><span></span>
  </label>`;

export const Empty = ({ icon, title, children }) => html`
  <div class="empty">
    ${icon && html`<div class="empty-icon"><${Icon} name=${icon} /></div>`}
    ${title && html`<strong>${title}</strong>`}
    ${children && html`<div class="empty-body">${children}</div>`}
  </div>`;

/** A labelled form field. */
export const Field = ({ label, hint, children }) => html`
  <label class="field"><span class="field-label">${label}</span>${children}${hint && html`<span class="field-hint">${hint}</span>`}</label>`;

/** A button that indicates progress while its async `onClick` runs, and cannot be pressed twice meanwhile. */
export function AsyncButton({ onClick, class: cls, icon, busyText, title, disabled, children }) {
  const [busy, setBusy] = useState(false);
  const run = async (e) => {
    setBusy(true);
    try { await onClick(e); } finally { setBusy(false); }
  };
  return html`<button class=${cls} title=${title} disabled=${busy || disabled} onClick=${run}>
    ${busy ? html`<${BusyDots} />` : icon && html`<${Icon} name=${icon} />`}${busy && busyText ? busyText : children}
  </button>`;
}

export function Toasts() {
  return html`<div class="toasts" role="status" aria-live="polite">
    ${toasts.value.map((t) => html`<div key=${t.id} class=${cx('toast', t.tone)}>
      <${Icon} name=${t.tone === 'err' ? 'circle-alert' : 'circle-check'} /><span>${t.text}</span>
      <button class="icon-btn sm" aria-label="Dismiss" onClick=${() => dismissToast(t.id)}><${Icon} name="x" /></button>
    </div>`)}
  </div>`;
}

/** A menu at the pointer (a right click, or a row's ⋯), kept on screen; a click outside, Esc or a click on an item closes it. */
export function ContextMenu({ at, onClose, children }) {
  const ref = useRef(null);
  const previous = useRef(document.activeElement);
  const dismiss = () => { previous.current?.focus({ preventScroll: true }); onClose(); };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.top = `${Math.max(8, Math.min(at.y, innerHeight - el.offsetHeight - 8))}px`;
    el.style.left = `${Math.max(8, Math.min(at.x, innerWidth - el.offsetWidth - 8))}px`;
    focusCommand(el, 'Home');
  }, [at]);
  useEffect(() => {
    const away = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc);
    addEventListener('blur', onClose);
    addEventListener('resize', onClose);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc); removeEventListener('blur', onClose); removeEventListener('resize', onClose); };
  }, []);
  return html`<div class="menu-pop ctx-menu" role="menu" tabIndex="-1" ref=${ref} onKeyDown=${(e) => menuKey(e, ref.current, dismiss)}
    onClick=${(e) => { if (e.target.closest('button:enabled')) onClose(); }}>${children}</div>`;
}

/** A drag handle between two panes; `onMove(dx, dy)` gets the distance from where the drag started. */
export function Resizer({ dir, onMove, onEnd }) {
  const down = (e) => {
    e.preventDefault();
    const x0 = e.clientX;
    const y0 = e.clientY;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add(dir === 'v' ? 'resizing-v' : 'resizing-h');
    const move = (m) => onMove(m.clientX - x0, m.clientY - y0);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing-v', 'resizing-h');
      onEnd?.();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };
  return html`<div class=${cx('ide-resize', dir)} role="separator" aria-orientation=${dir === 'v' ? 'vertical' : 'horizontal'} onPointerDown=${down}></div>`;
}
