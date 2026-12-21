import { expect, test } from 'vitest';
// @ts-expect-error The panel modules are plain JavaScript.
import { partPath, parseXml, rasterSize } from '../public/js/preview-pptx-package.js';

test('resolves relationships against the owning part and stays inside ppt', () => {
  const owner = 'ppt/slides/slide1.xml';
  expect(partPath(owner, '../media/image 1.png')).toBe('ppt/media/image 1.png');
  expect(partPath(owner, '/ppt/media/image.png')).toBe('ppt/media/image.png');
  for (const path of ['https://host', '//host', 'file:x', '../../ppt/x', '..\\x', '%2e%2e/x', 'x#id']) {
    expect(partPath(owner, path)).toBeNull();
  }
});

test('rejects declarations and excessive XML before DOM parsing', () => {
  for (const xml of ['<!DOCTYPE slide><slide/>', '<?xml-stylesheet href="remote"?><slide/>', '<x/>'.repeat(50000)]) {
    expect(() => parseXml(new TextEncoder().encode(xml))).toThrow(/Invalid presentation/);
  }
});

test('limits raster dimensions and excludes active image formats', () => {
  const header = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,1,0,0,0,0,64);
  expect(rasterSize(header)).toEqual({ mime: 'image/png', pixels: 16384 });
  header[16] = 1;
  expect(rasterSize(header)).toBeNull();
  expect(rasterSize(new TextEncoder().encode('<svg/>'))).toBeNull();
  expect(rasterSize(Uint8Array.of(255,216,255,192,0,8,8,0,20,0,10,1))).toEqual({ mime: 'image/jpeg', pixels: 200 });
});
