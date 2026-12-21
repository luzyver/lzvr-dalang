import { describe, it, expect, vi, afterEach } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
const { previewType, validatePreview } = await import('../public/js/preview-type.js' as string);
const { fetchPreview } = await import('../public/js/preview-fetch.js' as string);
const { readOffice, indexZip, verifiedWorkbook, unpack } = await import('../public/js/preview-zip.js' as string);

function archive(path = 'a.txt', content = 'demo', flags = 0) {
  const data = Buffer.from(content);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt32LE(crc32(data), 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(path.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  header.copy(central, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + path.length, 12);
  end.writeUInt32LE(30 + path.length + data.length, 16);
  return Buffer.concat([header, Buffer.from(path), data, central, Buffer.from(path), end]);
}

describe('preview limits', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('detects uppercase, spaced names and MIME without enabling active formats', () => {
    expect(previewType('Q1 Sales.XLSX').kind).toBe('table');
    expect(previewType('download', 'application/pdf').kind).toBe('pdf');
    expect(previewType('x.html','text/plain')).toBeUndefined();
    expect(previewType('x.svg')).toBeUndefined();
    expect(previewType('x.exe')).toBeUndefined();
  });
  it('rejects empty, oversized and mislabeled files', async () => {
    const spec = previewType('a.pdf');
    expect(await validatePreview(new Blob(), spec)).toMatch(/empty/);
    expect(await validatePreview(new Blob(['test']), spec)).toMatch(/match/);
    expect(await validatePreview(new Blob(['test']), { ...spec, limit: 2 })).toMatch(/limit/);
  });
  it('bounds downloads even when Content-Length is missing', async () => {
    vi.stubGlobal('fetch', async () => new Response('abcdef'));
    expect((await fetchPreview('/file', 3)).error).toMatch(/limit/);
    expect((await fetchPreview('/file', 6)).blob.size).toBe(6);
  });
  it('does not display error response contents', async () => {
    vi.stubGlobal('fetch', async () => new Response('private', { status: 403 }));
    expect((await fetchPreview('/file', 100)).error).toBe('Access denied.');
    vi.stubGlobal('fetch', async () => { throw new TypeError(); });
    await expect(fetchPreview('/file', 100)).rejects.toThrow();
  });
  it('round trips checked Office entries', async () => {
    const inspect = vi.fn();
    const bytes = await verifiedWorkbook(new Blob([archive('xl/workbook.xml')]), inspect);
    expect(inspect).toHaveBeenCalledWith(expect.any(Map));
    expect(new TextDecoder().decode((await readOffice(new Blob([bytes]))).get('xl/workbook.xml'))).toBe('demo');
  });
  it('checks entry counts, expansion ratios and the actual size of Deflate output', async () => {
    const tooMany = archive();
    tooMany.writeUInt16LE(1501, tooMany.length - 12);
    tooMany.writeUInt16LE(1501, tooMany.length - 14);
    await expect(indexZip(new Blob([tooMany]))).rejects.toThrow();

    const tooLarge = archive();
    const central = tooLarge.readUInt32LE(tooLarge.length - 6);
    tooLarge.writeUInt16LE(8, 8);
    tooLarge.writeUInt16LE(8, central + 10);
    tooLarge.writeUInt32LE(1024 * 1024, central + 24);
    await expect(indexZip(new Blob([tooLarge]))).rejects.toThrow();

    const data = Buffer.from('sample data');
    const compressed = deflateRawSync(data);
    const entry = { data: compressed, start: 0, packed: compressed.length, size: data.length, method: 8, crc: crc32(data) };
    expect(Buffer.from(await unpack(entry))).toEqual(data);
    await expect(unpack({ ...entry, size: 2 })).rejects.toThrow();
    await expect(unpack(entry, AbortSignal.abort())).rejects.toThrow();
  });

  it('blocks traversal, encrypted and corrupt ZIP files', async () => {
    for (const name of ['../x','/abs','C:/a','folder/../x','a\\..\\b']) {
      await expect(indexZip(new Blob([archive(name)]))).rejects.toThrow();
    }
    await expect(indexZip(new Blob([archive('x','a',1)]))).rejects.toThrow();
    const bad = archive();
    bad[35] = bad[35]! ^ 1;
    await expect(readOffice(new Blob([bad]))).rejects.toThrow();
    await expect(indexZip(new Blob(['no']))).rejects.toThrow();
  });
});

it('formats JSON without changing long identifiers or expanding excessive nesting', async () => {
  const { prettyJSON } = await import('../public/js/preview-json.js' as string);
  expect(prettyJSON('{"id":12345678901234567890,"city":"A, B"}')).toBe('{\n  "id": 12345678901234567890,\n  "city": "A, B"\n}');
  expect(prettyJSON('['.repeat(1000) + ']'.repeat(1000))).toBeUndefined();
  expect(prettyJSON('{not JSON}')).toBeUndefined();
});
