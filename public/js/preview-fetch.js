import { sessionFetch } from './api.js';
import { fileSize } from './preview-type.js';

// Never report server bodies in the UI or console. Count actual bytes even for chunked downloads.
export async function fetchPreview(href, limit, signal, progress) {
  const response = await sessionFetch(href, { signal, redirect: 'error' });
  const size = Number(response.headers.get('content-length'));
  const reader = response.body?.getReader();
  const chunks = [];
  let received = 0;
  try {
    if (!response.ok) return { error: [401,403].includes(response.status) ? 'Access denied.' : 'File unavailable.' };
    if (size > limit) return { error: 'Preview limit is ' + fileSize(limit) + '.' };
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > limit) return { error: 'Preview limit is ' + fileSize(limit) + '.' };
      chunks.push(value);
      progress?.(received, size);
    }
    return { blob: new Blob(chunks, { type: response.headers.get('content-type') || '' }) };
  } finally {
    await reader?.cancel().catch(() => {});
  }
}
