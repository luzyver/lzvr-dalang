import { beforeAll, expect, it } from 'vitest';

let place: (anchor: { right: number; top: number; left: number; bottom: number }, width: number, height: number,
  viewport: { width: number; height: number }, align?: string) => Record<string, string>;
beforeAll(async () => { place = (await import('../public/js/popup.js' as string)).popupPosition; });

const viewport = { width: 360, height: 480 };
const anchor = { left: 12, right: 48, top: 30, bottom: 62 };

it('keeps end-aligned menus inside the left edge and opens below when there is room', () => {
  expect(place(anchor, 240, 120, viewport)).toMatchObject({ left: '8px', top: '68px' });
});

it('fits long menus into the larger space above a low trigger, even near the right edge', () => {
  const low = { left: 300, right: 340, top: 358, bottom: 390 };
  expect(place(low, 240, 600, viewport, 'start')).toEqual({ left: '112px', bottom: '128px', maxHeight: '344px' });
});

it('aligns short menus to the requested edge and limits tall ones on short screens', () => {
  const middle = { left: 96, right: 214, top: 128, bottom: 160 };
  expect(place(middle, 180, 82, viewport, 'start').left).toBe('96px');
  expect(place(middle, 180, 82, viewport).left).toBe('34px');
  expect(place(middle, 180, 600, viewport).maxHeight).toBe('306px');
});
