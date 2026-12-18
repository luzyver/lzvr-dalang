/** Fit a fixed popup to its trigger. Keep the near edge anchored when the list shrinks. */
export function popupPosition(anchor, width, height, viewport, align = 'end') {
  const edge = 8;
  const gap = 6;
  const left = align === 'start' ? anchor.left : anchor.right - width;
  const above = anchor.top - gap - edge;
  const below = viewport.height - anchor.bottom - gap - edge;
  const up = below < height && above > below;
  return {
    left: `${Math.max(edge, Math.min(left, viewport.width - width - edge))}px`,
    ...(up ? { bottom: `${viewport.height - anchor.top + gap}px` } : { top: `${anchor.bottom + gap}px` }),
    maxHeight: `${Math.max(0, up ? above : below)}px`,
  };
}

export function placePopup(el, trigger, align) {
  const pos = popupPosition(trigger.getBoundingClientRect(), el.offsetWidth, el.offsetHeight,
    { width: innerWidth, height: innerHeight }, align);
  const { maxHeight, ...offset } = pos;
  Object.assign(el.style, { top: 'auto', bottom: 'auto', ...offset });
  el.style.setProperty('--available-height', maxHeight);
}

/** Only focus enabled commands. Scroll the menu itself without moving its trigger. */
export function focusCommand(menu, key) {
  const items = [...menu.querySelectorAll('button:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
    : (i + (key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
  const item = items[next];
  if (!item) { menu.focus({ preventScroll: true }); return; }
  item.focus({ preventScroll: true });
  const bounds = menu.getBoundingClientRect();
  const row = item.getBoundingClientRect();
  if (row.top < bounds.top + 6) menu.scrollTop -= bounds.top + 6 - row.top;
  else if (row.bottom > bounds.bottom - 6) menu.scrollTop += row.bottom - bounds.bottom + 6;
}
