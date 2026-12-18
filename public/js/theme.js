// Theme (light / dark / system) and accent palette, kept in localStorage and applied as data attributes on <html>.
import { computed, effect, signal } from '../vendor/signals.js';

export const THEMES = [['light', 'Light', 'sun'], ['dark', 'Dark', 'moon'], ['system', 'System', 'monitor']];
export const PALETTES = [
  ['iris', 'Iris × Slate', 'Violet accents with cool grays.'],
  ['jade', 'Jade × Sage', 'Teal accents with soft green grays.'],
  ['amber', 'Blencong × Sand', 'Golden accents with warm neutrals.'],
];

const saved = (k, v) => { try { return localStorage.getItem(k) || v; } catch { return v; } };
const save = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: lasts until reload */ } };

export const theme = signal(saved('dalang-theme', 'system'));
export const palette = signal(saved('dalang-palette', 'iris'));

const systemDark = signal(false);
export const isDark = computed(() => theme.value === 'system' ? systemDark.value : theme.value === 'dark');

/** Install the browser listeners once, when the panel boots. */
export function initTheme() {
  const dark = matchMedia('(prefers-color-scheme: dark)');
  systemDark.value = dark.matches;
  dark.addEventListener('change', () => { systemDark.value = dark.matches; });

  effect(() => {
    const d = document.documentElement;
    d.dataset.theme = theme.value;
    d.dataset.palette = palette.value;
    d.dataset.mode = isDark.value ? 'dark' : 'light';
    save('dalang-theme', theme.value);
    save('dalang-palette', palette.value);
    // The browser chrome (and the installed app's title bar) follows the panel's background.
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.content = getComputedStyle(d).getPropertyValue('--bg-side').trim() || meta.content;
  });
}
