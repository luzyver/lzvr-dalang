// The keyboard of an app preview: what each key or edit becomes for the browser on the server. No imports: the tests
// load it.

/** The modifier bits of the Chrome DevTools Protocol. On a Mac, Cmd does what Ctrl does in the browser on the server. */
export const modifiers = (e, mac = false) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey || (mac && e.metaKey) ? 2 : 0) | (e.metaKey && !mac ? 4 : 0) | (e.shiftKey ? 8 : 0);

/**
 * What a key press does: { here } for the panel's own tab ('reload', 'back', 'forward', 'leave', 'copy', 'cut', or
 * 'browser' to leave it alone), or { key } with the message for the previewed page. Null: the text field takes it (an
 * input method, a paste).
 */
export function keyAction(e, mac = false) {
  const mod = modifiers(e, mac);
  const ctrl = mod === 2;
  const letter = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.isComposing || e.keyCode === 229 || ['Dead', 'Process', 'Unidentified'].includes(e.key)) return null;
  if (e.key === 'F6') return { here: 'leave' };
  if (e.key === 'F5' || ((mod === 2 || mod === 10) && letter === 'r')) return { here: 'reload' };
  if (/^F1[12]$/.test(e.key) || (mod === 10 && /^[ijc]$/.test(letter)) || ((ctrl || mod === 10) && /^[-+=_0]$/.test(e.key))) return { here: 'browser' };
  const history = mac ? ['[', ']'] : ['ArrowLeft', 'ArrowRight'];
  if (mod === (mac ? 2 : 1) && history.includes(e.key)) return { here: e.key === history[0] ? 'back' : 'forward' };
  if ((ctrl || mod === 10) && letter === 'v') return null;
  if (ctrl && letter === 'c') return { here: 'copy' };
  if (ctrl && letter === 'x') return { here: 'cut' };
  if (e.key === 'Meta' && mac) return { here: 'browser' };
  // AltGr (Ctrl+Alt on Windows) and the Mac's Option write a character.
  const character = [...e.key].length === 1;
  const typedWithAlt = character && (e.getModifierState?.('AltGraph') || (mac && e.altKey && !e.ctrlKey && !e.metaKey));
  const printable = character && (typedWithAlt || !(mod & 7));
  const text = printable ? e.key : e.key === 'Enter' && !(mod & 7) ? '\r' : undefined;
  return { key: { t: 'key', down: true, key: e.key, code: e.code, vk: e.keyCode, loc: e.location, mod: typedWithAlt ? mod & 8 : mod, again: e.repeat, ...(text && { text }) } };
}

/** What changed between two values of the text field a soft keyboard types in: characters to delete, then text to add. */
export function edited(before, after) {
  const a = [...before], b = [...after];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return { back: a.length - same, text: b.slice(same).join('') };
}
