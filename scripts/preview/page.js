// Runs in every page an app preview opens (src/preview-browser.ts), in a world of its own: the page cannot see it. The
// person sees a picture of the page, and what a browser draws outside the page is not in it: the list of a <select>, a
// date or colour picker, the mouse cursor. This reports those, and the panel shows its own.
(() => {
  if (globalThis.dalangPicked) return; // already here: a new page gets it both ways preview-browser.ts adds it
  const tell = (message) => globalThis.dalangPreview(JSON.stringify(message));
  const TYPED = /^(?:date|time|month|week|datetime-local|color)$/;
  const NOT_TEXT = /^(?:button|checkbox|radio|submit|reset|range|color|file|image|hidden)$/;
  const text = (el) => !!el && (el.isContentEditable || el.localName === 'textarea' || (el.localName === 'input' && !NOT_TEXT.test(el.type)));
  const usable = (el) => !el.disabled && !el.readOnly;
  const dropdown = (el) => el?.localName === 'select' && !el.multiple && el.size <= 1 && usable(el) && getComputedStyle(el).appearance !== 'base-select';
  /** The element under an event, inside shadow roots too. An <option> or a label inside it counts as the control. */
  const at = (e) => { const el = e.composedPath()[0]; return el instanceof Element ? el.closest('select, input') ?? el : null; };
  let picking = null;

  function pick(el, e) {
    picking = el;
    const box = el.getBoundingClientRect();
    // A frame does not know where it is on the page: a click tells the box from where the mouse is.
    const from = 'clientX' in e ? { near: true, x: box.x - e.clientX, y: box.y - e.clientY } : { near: false, x: box.x, y: box.y };
    const about = { ...from, w: box.width, h: box.height, label: (el.labels?.[0]?.textContent ?? el.ariaLabel ?? '').trim().slice(0, 100) };
    if (el.localName === 'select') {
      const options = [...el.options].slice(0, 3000).map((o) => ({
        text: o.label.trim().slice(0, 300), group: o.parentElement.localName === 'optgroup' ? o.parentElement.label.slice(0, 300) : '',
        off: o.disabled || !!o.closest('optgroup:disabled'), hidden: o.hidden,
      }));
      tell({ t: 'pick', kind: 'select', ...about, options, value: el.selectedIndex });
    } else tell({ t: 'pick', kind: el.type, ...about, value: el.value, min: el.min, max: el.max, step: el.step });
  }

  globalThis.dalangPicked = (value) => {
    const el = picking; // kept: a date can be changed more than once while its picker is open
    if (!el?.isConnected || !usable(el)) return;
    if (el.localName === 'select') {
      if (el.selectedIndex === value || !el.options[value]) return;
      el.selectedIndex = value;
    } else {
      if (el.value === value) return;
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  addEventListener('mousedown', (e) => {
    const el = at(e);
    if (!e.isTrusted || e.button !== 0 || !dropdown(el)) return;
    e.preventDefault();
    el.focus();
    pick(el, e);
  }, true);
  addEventListener('click', (e) => {
    const el = at(e);
    if (!e.isTrusted || el?.localName !== 'input' || !TYPED.test(el.type) || !usable(el)) return;
    // With a mouse only the icon at the end opens the picker, so the parts of a date can still be typed.
    if (el.type !== 'color' && e.pointerType === 'mouse' && e.clientX < el.getBoundingClientRect().right - 32) return;
    e.preventDefault();
    pick(el, e);
  }, true);
  addEventListener('keydown', (e) => {
    const el = at(e);
    if (!e.isTrusted || !dropdown(el)) return;
    if (e.key !== ' ' && e.key !== 'F4' && !(e.altKey && /^Arrow(?:Up|Down)$/.test(e.key))) return;
    e.preventDefault();
    pick(el, e);
  }, true);

  // Chromium tells the title a page starts with, not what its scripts make of it.
  if (window === top) {
    let title;
    const look = () => { if (document.title !== title) tell({ t: 'title', title: (title = document.title).slice(0, 300) }); };
    const watch = () => { look(); if (document.head) new MutationObserver(look).observe(document.head, { childList: true, characterData: true, subtree: true }); };
    if (document.readyState === 'loading') addEventListener('DOMContentLoaded', watch, { once: true });
    else watch();
  }

  let cursor = '';
  addEventListener('mouseover', (e) => {
    const el = e.composedPath()[0];
    if (!(el instanceof Element)) return;
    const style = getComputedStyle(el).cursor.split(',').at(-1).trim();
    const next = style === 'auto' ? (text(el) ? 'text' : 'default') : style;
    if (next !== cursor) tell({ t: 'cursor', cursor: cursor = next });
  }, { capture: true, passive: true });

  let typing = false;
  const focus = (e) => {
    const next = e.type === 'focusin' && text(e.composedPath()[0]);
    if (next !== typing) tell({ t: 'typing', on: typing = next });
  };
  addEventListener('focusin', focus, true);
  addEventListener('focusout', focus, true);
})();
