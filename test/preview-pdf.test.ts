import { it } from 'vitest';
import assert from 'node:assert/strict';

const { pageLayout, findMatches, rasterSize } = await import('../public/js/preview-pdf-utils.js' as string);

it('fits rotated pages inside the available height and keeps manual zoom independent of fit', () => {
  assert.deepEqual(pageLayout(600, 800, 90, 'page', 800, 300), { width: 400, height: 300, scale: 0.5 });
  assert.deepEqual(pageLayout(600, 800, 0, 'width', 300, 300), { width: 300, height: 400, scale: 0.5 });
  assert.equal(pageLayout(600, 800, 270, 2, 300, 300).width, 1600);
  assert.throws(() => pageLayout(Infinity, 800, 0, 1, 300, 300));
});

it('bounds high DPI canvas storage even on extreme aspect ratios', () => {
  for (const [width, height] of [[12000, 12000], [10, 12000], [12000, 5]]) {
    const size = rasterSize(width, height, 4);
    assert.ok(size.width * size.height <= 4_000_000);
    assert.ok(size.width <= 4096 && size.height <= 4096);
    assert.ok(size.width >= 1 && size.height >= 1);
  }
});

it('finds literal matches across PDF text runs and line breaks and retains their locations', () => {
  const items = [{ str: 'Dal' }, { str: 'ang', hasEOL: true }, { str: 'PDF. PDF.' }];
  const hits = findMatches(items, 'dalang pdf.', 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].item, items[0]);
  assert.equal(findMatches(items, '.', 10).length, 2);
  assert.equal(findMatches(items, 'PDF', 10)[1].offset, 5);
  assert.equal(findMatches(items, '.', 1).length, 1);
  assert.deepEqual(findMatches(items, ' ', 10), []);
});
