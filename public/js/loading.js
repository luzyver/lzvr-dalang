// Reserve space for the incoming content. Rows are decorative, with one status per region.
import { useEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';

import { LoadingFrame } from './loading-frames.js';
import { Skeleton } from './skeleton.js';
export { Skeleton };

/** Once a surface approaches the viewport, leave it mounted to preserve work and scroll position. */
export function useNear() {
  const ref = useRef(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    if (!globalThis.IntersectionObserver) { setNear(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      setNear(true);
    }, { rootMargin: '240px 0px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, near];
}

/** Keep the same button available for keyboard navigation and older browsers. */
export function More({ onMore, children }) {
  const [ref, near] = useNear();
  useEffect(() => {
    if (near && globalThis.IntersectionObserver) onMore();
  }, [near]);
  return html`<button ref=${ref} class="btn ghost lazy-more" onClick=${onMore}>${children}</button>`;
}

// Import each page once. An inspector hidden after its first visit retains unsaved drafts.
export function lazyView(load, name, region) {
  let View;
  return function DeferredView(props) {
    const [ready, setReady] = useState(!!View && props.visible !== false);
    const [error, setError] = useState('');
    const [attempt, retry] = useState(0);
    useEffect(() => {
      if (ready || props.visible === false) return;
      let active = true;
      load().then(module => {
        View = module[name];
        if (active) setReady(true);
      }, e => { if (active) setError(e.message); });
      return () => { active = false; };
    }, [ready, props.visible, attempt]);
    if (ready) return html`<${View} ...${props} />`;
    if (props.visible === false) return null;
    if (!error) return html`<${LoadingFrame} name=${name} />`;
    const content = html`<div class="form-error" role="alert">${error}
      <button class="btn" onClick=${() => { setError(''); retry(attempt + 1); }}>Try again</button></div>`;
    return region === 'nav' ? content : html`<div class=${region}>${content}</div>`;
  };
}
