// Commit and comparison dialogs only need line counts for files in view.
// The selected diff gets its own lane, including on mobile where the list is hidden.
import { useEffect, useMemo, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { diffStats } from './diff.js';
import { useNear } from './loading.js';

export function useDiffPreview(result, endpoint, selected) {
  const [snapshot, update] = useState(null);
  const queue = useMemo(() => {
    if (!result) return null;
    const controller = new AbortController();
    const { signal } = controller;
    const waiting = new Set();
    const started = new Set();
    const cache = new Map();
    let active = 0;
    const pump = () => {
      if (signal.aborted || active >= 2 || !waiting.size) return;
      const path = waiting.values().next().value;
      waiting.delete(path);
      load(path);
    };
    async function load(path) {
      if (signal.aborted || started.has(path)) return;
      started.add(path);
      waiting.delete(path);
      active++;
      let diff;
      try { ({ diff } = await api(endpoint + encodeURIComponent(path), { signal })); }
      catch { diff = ''; }
      if (signal.aborted) return;
      active--;
      cache.set(path, { diff, stats: diffStats(diff) });
      update({ result, cache });
      pump();
    }
    return {
      load, stop: () => controller.abort(),
      schedule(path) {
        if (!started.has(path)) waiting.add(path);
        pump();
      },
    };
  }, [result, endpoint]);
  useEffect(() => queue?.stop, [queue]);
  useEffect(() => { if (selected) queue?.load(selected); }, [queue, selected]);
  const cache = snapshot?.result === result ? snapshot.cache : null;
  return { diff: cache?.get(selected)?.diff, cache, queue };
}

export function DiffCount({ preview, path }) {
  const [ref, near] = useNear();
  const { queue, cache } = preview;
  useEffect(() => { if (near) queue.schedule(path); }, [near, queue, path]);
  const stats = cache?.get(path)?.stats;
  return html`<span ref=${ref} class="diffstat">
    ${stats?.add > 0 && html`<b class="add">+${stats.add}</b>`}
    ${stats?.del > 0 && html`<b class="del">−${stats.del}</b>`}
  </span>`;
}
