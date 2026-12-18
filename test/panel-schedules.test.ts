import { expect, it } from 'vitest';

const { scheduleAgenda } = await import('../public/js/schedule-agenda.js' as string);
const items = [
  { id: 1, enabled: false, title: 'Checkout', created_by: 'Oli', prompt: 'Update totals' },
  { id: 2, enabled: true, next_run_at: 300, project: 'Shop API', prompt: 'Check metrics' },
  { id: 3, enabled: true, next_run_at: 100, project: 'Storefront', prompt: 'Check tests' },
  { id: 4, enabled: true, next_run_at: null, cron: '0 9 * * 1' },
];
const ids = (filter: string, query = '') => scheduleAgenda(items, filter, query).map((s: any) => s.id);

it('sorts active schedules by due time, then undated and paused schedules, without changing the input', () => {
  expect(ids('all')).toEqual([3, 2, 4, 1]);
  expect(items.map(s => s.id)).toEqual([1, 2, 3, 4]);
  expect(ids('paused')).toEqual([1]);
  expect(ids('active')).toEqual([3, 2, 4]);
});

it('combines status and case-insensitive search across the prompt, chat, project, author and cron', () => {
  expect(ids('active', '  CHECK  ')).toEqual([3, 2]);
  expect(ids('all', 'shop api')).toEqual([2]);
  expect(ids('paused', 'checkout')).toEqual([1]);
  expect(ids('all', 'oli')).toEqual([1]);
  expect(ids('active', '0 9 *')).toEqual([4]);
  expect(ids('active', 'update')).toEqual([]);
  expect(scheduleAgenda([], 'all', '')).toEqual([]);
});
