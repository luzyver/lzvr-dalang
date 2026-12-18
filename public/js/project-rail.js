import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { computed } from '../vendor/signals.js';
import { html } from './lib.js';
import { api } from './api.js';
import { projectInitials } from './format.js';
import { me, moveProject, projects, railProjects } from './store.js';

// Colors follow the original project list, independent of its display order.
const marks = computed(() => new Map(projects.value.map((p, i) => [p.id, `project-mark mark-${i % 5}`])));
export const projectMark = (id) => marks.value.get(id);

// Share one authenticated request between the rail, Home, search and project settings.
const images = new Map();
me.subscribe(() => images.clear());
projects.subscribe(list => {
  const visible = new Set(list.map(p => p.icon));
  for (const key of images.keys()) if (!visible.has(key)) images.delete(key);
});

function ProjectImage({ id, icon, name }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    let active = true;
    let request = images.get(icon);
    if (!request) {
      request = api(`/api/projects/${id}/icon/${icon}`).then(({ data }) => 'data:image/x-icon;base64,' + data);
      images.set(icon, request);
    }
    request.then(url => { if (active) setSrc(url); }, () => {
      if (images.get(icon) === request) images.delete(icon);
    });
    return () => { active = false; };
  }, [id, icon]);
  return src ? html`<img src=${src} alt="" draggable="false" onError=${() => setSrc('')} />` : projectInitials(name);
}

export const projectGlyph = p => p.icon?.startsWith('ico-')
  ? html`<${ProjectImage} key=${p.icon} id=${p.id} icon=${p.icon} name=${p.name} />` : projectInitials(p.name);

/** Preview the move without reparenting the captured button. Only a drop commits the new order. */
function startDrag(e, gesture) {
  if (!e.isPrimary || e.button !== 0) return;
  gesture.current?.cancel?.();
  gesture.current = null;
  const button = e.currentTarget;
  const list = button.parentElement;
  const items = [...list.children];
  if (items.length < 2) return;
  const from = items.indexOf(button);
  const step = items[1].offsetTop - items[0].offsetTop;
  const initialScroll = list.scrollTop;
  const touch = e.pointerType === 'touch';
  const { pointerId, clientX: startX, clientY: startY } = e;
  let y = startY;
  let target = from;
  let frame, hold;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  const preview = () => {
    const delta = y - startY + list.scrollTop - initialScroll;
    const offset = Math.max(-from * step, Math.min(delta, (items.length - 1 - from) * step));
    button.style.translate = `0 ${offset}px`;
    const next = from + Math.round(offset / step);
    if (next === target) return;
    target = next;
    items.forEach((item, i) => {
      if (item === button) return;
      const shift = i > from && i <= target ? -step : i < from && i >= target ? step : 0;
      item.style.translate = shift ? `0 ${shift}px` : '';
    });
  };
  const scroll = () => {
    const rect = list.getBoundingClientRect();
    const edge = Math.min(30, rect.height / 3);
    const speed = Math.max(0, y - rect.bottom + edge) - Math.max(0, rect.top + edge - y);
    if (!speed) return;
    const before = list.scrollTop;
    list.scrollTop += Math.max(-10, Math.min(10, speed / 3));
    if (before !== list.scrollTop) {
      preview();
      frame = requestAnimationFrame(scroll);
    }
  };
  const begin = () => {
    session.dragged = true;
    list.classList.add('sorting');
    button.classList.add('dragging');
  };
  const move = (event) => {
    if (event.pointerId !== pointerId) return;
    y = event.clientY;
    if (!session.dragged) {
      if (Math.hypot(event.clientX - startX, y - startY) < 5) return;
      if (touch) return cancel(); // A swipe before the hold scrolls the list normally.
      begin();
    }
    preview();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(scroll);
  };
  function cancel() {
    listeners.abort();
    clearTimeout(hold);
    cancelAnimationFrame(frame);
    if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
    list.classList.remove('sorting');
    button.classList.remove('dragging');
    for (const item of items) item.style.translate = '';
    gesture.current = { dragged: session.dragged };
  }
  const session = { cancel, dragged: false };
  gesture.current = session;
  button.setPointerCapture(pointerId);
  button.addEventListener('pointermove', move, options);
  button.addEventListener('pointerup', (event) => {
    if (event.pointerId !== pointerId) return;
    const { left, right, top, bottom } = list.getBoundingClientRect();
    const inside = event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
    cancel();
    if (session.dragged && inside) moveProject(button.dataset.project, items[target].dataset.project);
  }, options);
  button.addEventListener('lostpointercapture', cancel, options);
  button.addEventListener('pointercancel', cancel, options);
  window.addEventListener('blur', cancel, options);
  window.addEventListener('keydown', event => { if (event.key === 'Escape') cancel(); }, options);
  if (touch) {
    hold = setTimeout(begin, 320);
    button.addEventListener('touchmove', event => { if (session.dragged && event.cancelable) event.preventDefault(); }, { ...options, passive: false });
    button.addEventListener('contextmenu', event => event.preventDefault(), options);
  }
}

export function ProjectButtons({ selected, browse }) {
  const gesture = useRef(null);
  const active = useRef(null);
  useEffect(() => () => gesture.current?.cancel?.(), []);
  useEffect(() => { active.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  const moveByKey = (e) => {
    if (!e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const item = e.currentTarget;
    const next = e.key === 'ArrowUp' ? item.previousElementSibling : item.nextElementSibling;
    if (!next) return;
    moveProject(item.dataset.project, next.dataset.project);
    requestAnimationFrame(() => { item.focus({ preventScroll: true }); item.scrollIntoView({ block: 'nearest' }); });
  };
  return html`<div class="rail-projects" role="group" aria-label="Projects">
    ${railProjects.value.map(p => html`<button key=${p.id} data-project=${p.id} ref=${selected === p.id ? active : null}
      class=${projectMark(p.id)} aria-label=${p.name} aria-pressed=${selected === p.id} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      title=${`${p.name} · ${p.path}\nDrag or use Alt + ↑ / ↓ to reorder`}
      onPointerDown=${e => startDrag(e, gesture)} onKeyDown=${moveByKey}
      onClick=${e => { if (!e.detail || !gesture.current?.dragged) browse('project', p.id); }}>
      ${projectGlyph(p)}
    </button>`)}
  </div>`;
}
