let unauthorizedHandler = () => {};
export const setUnauthorizedHandler = (fn) => { unauthorizedHandler = fn; };
let sessionVersion = 0;

export const tokenStore = {
  get() { try { return localStorage.getItem('lzvr_token') || ''; } catch { return ''; } },
  set(t) { sessionVersion++; try { localStorage.setItem('lzvr_token', t); } catch { /* private mode: login lasts until reload */ memoryToken = t; } },
  clear() { sessionVersion++; try { localStorage.removeItem('lzvr_token'); } catch { /* ignore */ } memoryToken = ''; },
};
let memoryToken = '';
export const currentToken = () => tokenStore.get() || memoryToken;

export class Unauthorized extends Error {}

/** A late 401 must not sign out a newer session, even if it reused the same access token. */
export async function sessionFetch(path, options = {}) {
  const version = sessionVersion;
  const token = currentToken();
  const headers = { ...options.headers, authorization: `Bearer ${token}` };
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401 && version === sessionVersion && token === currentToken()) unauthorizedHandler();
  return res;
}

/** `signal`: aborting it stops waiting (fetch rejects with an AbortError) and closes the request. */
export async function api(path, { method = 'GET', body, form, signal } = {}) {
  const headers = {};
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await sessionFetch(path, { method, headers, body: payload, signal });
  if (res.status === 401) throw new Unauthorized();
  if (!res.ok) {
    let msg = res.statusText;
    let detail;
    try { detail = await res.json(); msg = detail.error || msg; } catch { /* not json */ }
    throw Object.assign(new Error(msg), { status: res.status, detail });
  }
  return res.status === 204 ? null : res.json();
}

export async function publicApi(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  return res.json();
}

/** A file from the API as a Blob: an <img> or a link cannot send the bearer token itself. */
export async function fetchBlob(path, signal) {
  const res = await sessionFetch(path, { signal });
  if (res.status === 401) throw new Unauthorized();
  if (!res.ok) {
    let message = res.statusText;
    try { message = (await res.json()).error || message; } catch { /* not JSON */ }
    throw Object.assign(new Error(message), { status: res.status });
  }
  return res.blob();
}

export async function downloadFile(path, filename) {
  downloadBlob(await fetchBlob(path), filename);
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Opens an HTML file of the chat as a page in a new tab. The tab cannot send the token, so this asks for a single-use
 * ticket first; the tab is opened before that answer, while the click still counts, or the browser blocks it.
 */
export async function openPage(url, path) {
  const tab = window.open('', '_blank');
  try {
    const { ticket } = await api(url, { method: 'POST', body: { path } });
    const target = `/api/files/view?ticket=${encodeURIComponent(ticket)}`;
    if (!tab) throw new Error('the browser blocked the new tab');
    tab.opener = null; // the page is an agent's: it gets no handle on the panel
    tab.location.replace(target);
  } catch (e) {
    tab?.close();
    throw e;
  }
}
