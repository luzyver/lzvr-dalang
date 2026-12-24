// Small formatting helpers for project names, times, durations and token counts.

/** Two initials for a multi-word name, or the first two letters for a single word. */
export function projectInitials(name) {
  const words = name.normalize().match(/[\p{L}\p{N}]+/gu) || [];
  const text = words.length > 1 ? words.slice(0, 2).map(word => Array.from(word)[0]).join('') : words[0] || '?';
  return Array.from(text.toUpperCase()).slice(0, 2).join('');
}

/** A Date from epoch ms, an ISO string or SQLite's `YYYY-MM-DD HH:MM:SS` (UTC); null when it is none of those. */
export function toDate(value) {
  if (value == null || value === '') return null;
  const d = typeof value === 'number' ? new Date(value) : new Date(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** 14:05 today; 23 Oct, 14:05 on an earlier day; 23 Oct 2025, 14:05 in another year. */
export const clock = (value) => {
  const d = toDate(value);
  if (!d) return '';
  const now = new Date();
  const opts = { hour: '2-digit', minute: '2-digit' };
  if (d.toDateString() !== now.toDateString()) Object.assign(opts, { day: 'numeric', month: 'short' }, d.getFullYear() !== now.getFullYear() && { year: 'numeric' });
  return new Intl.DateTimeFormat(undefined, opts).format(d);
};

export const dateTime = (value) => {
  const d = toDate(value);
  return d ? d.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
};

/** 8.2s, 1m 42s, 2h 3m, 3d 4h */
export function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr}h ${m % 60}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

/** Time until an epoch-seconds or ms moment, e.g. "in 3h 12m". */
export const until = (ms) => (ms ? duration(Math.max(0, ms - Date.now())).replace(/\.\ds$/, 's') : '');

export const tokens = (n) => (n == null ? '?' : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));

export const usageText = (u) => `${tokens(u.input_tokens)} in${u.cached_input_tokens > 0 ? ` (${tokens(u.cached_input_tokens)} cached)` : ''} · ${tokens(u.output_tokens)} out`;

/** Exact counts on hover; cached input is a subset of input, not an extra charge added to it. */
export const usageTitle = (u) => [`Input: ${u.input_tokens.toLocaleString()} tokens`,
  ...(u.cached_input_tokens == null ? [] : [`Cached input (included): ${u.cached_input_tokens.toLocaleString()} tokens`]),
  ...(u.cache_write_input_tokens == null ? [] : [`Cache write (included): ${u.cache_write_input_tokens.toLocaleString()} tokens`]),
  `Output: ${u.output_tokens.toLocaleString()} tokens`].join('\n');

/** 812 MB, 9.7 GB, 1.5 TB (1024-based) */
export function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 2 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
