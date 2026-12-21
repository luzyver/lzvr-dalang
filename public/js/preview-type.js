// Only passive viewers. HTML keeps the separate, sandboxed Open flow.
const registry = new Map();
const byMime = new Map();
function add(kind, extensions, mime, mb) {
  for (const ext of extensions.split(' ')) {
    const spec = { kind, ext, mime, limit: mb * 1024 ** 2 };
    registry.set(ext, spec);
    if (mime && !byMime.has(mime)) byMime.set(mime, spec);
  }
}
add('pdf', 'pdf', 'application/pdf', 40);
add('docx', 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 24);
add('pptx', 'pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 32);
add('table', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 16);
add('table', 'xls', 'application/vnd.ms-excel', 12);
add('table', 'csv', 'text/csv', 12);
add('table', 'tsv', 'text/tab-separated-values', 12);
add('archive', 'zip', 'application/zip', 40);
add('text', 'md markdown', 'text/markdown', 0.5);
add('text', 'json', 'application/json', 2);
add('text', 'xml', 'application/xml', 2);
add('text', 'txt log yaml yml sql js ts php py go java css scss c h cpp hpp cc cs rb rs kt swift sh bash zsh ini cfg conf toml diff patch jsx tsx mjs cjs mts cts jsonc vue makefile dockerfile env', 'text/plain', 2);
for (const [ext, mime] of Object.entries({
  png: 'image/png', 'jpg jpeg': 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  'mp4 m4v': 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
})) add('media', ext, mime, mime.startsWith('image/') ? 24 : 128);

export function previewType(name, mime = '') {
  const ext = name.split('.').pop().toLowerCase();
  if (['html', 'htm', 'svg'].includes(ext)) return;
  return registry.get(ext) || byMime.get(mime.split(';')[0].trim().toLowerCase());
}

export function fileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
}

export async function validatePreview(blob, spec) {
  if (!blob.size) return 'This file is empty.';
  if (blob.size > spec.limit) return 'Preview limit is ' + fileSize(spec.limit) + '.';
  const head = String.fromCharCode(...new Uint8Array(await blob.slice(0, 1024).arrayBuffer()));
  const ole = head.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1');
  const zipped = head.startsWith('PK\x03\x04') || head.startsWith('PK\x05\x06');
  if (['docx','xlsx','pptx'].includes(spec.ext) && ole) return 'Encrypted or legacy Office document.';
  const mismatch = 'The contents do not match the file type.';
  if (spec.ext === 'pdf') return head.includes('%PDF-') ? undefined : mismatch;
  if (['docx', 'xlsx', 'pptx', 'zip'].includes(spec.ext)) return zipped ? undefined : mismatch;
  if (spec.ext === 'xls') return ole ? undefined : mismatch;
  // Let browser media decoders check codec and container support.
  if (spec.kind === 'media') return;
  const utf16 = spec.kind === 'table' && /^(?:\xff\xfe|\xfe\xff)/.test(head);
  if (ole || zipped || (head.includes('\0') && !utf16) || head.startsWith('%PDF-')) return mismatch;
}
