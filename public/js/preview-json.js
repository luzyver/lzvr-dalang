// Validate the grammar but format the original tokens. Re-serializing the parsed
// value would round large integers and collapse duplicate keys.
export function prettyJSON(text) {
  try { JSON.parse(text); } catch { return; }
  let out = '', depth = 0, lines = 1, previous;
  function newline() {
    out += '\n' + '  '.repeat(depth);
    lines++;
  }
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const closing = token === '}' || token === ']';
    const opened = previous === '{' || previous === '[';
    if (closing) depth--;
    if ((closing && !opened) || (opened && !closing) || previous === ',') newline();
    out += token === ':' ? ': ' : token;
    if (token === '{' || token === '[') depth++;
    if (depth > 100 || lines > 100000 || out.length > 4000000) return;
    previous = token;
  }
  return out;
}
