import { beforeAll, expect, it } from 'vitest';

let selection: any;
beforeAll(async () => { selection = await import('../public/js/git-selection.js' as string); });

const files = [
  { path: 'src/main.js' },
  { path: 'test/main.js', from: 'spec/Main.test.js' },
  { path: 'docs/api.md' },
];
const partial = { picks: new Set([1]), fp: '12345678' };

it('loads the file opened from blame first even when it falls outside the initial diff batch', () => {
  expect(selection.initialDiffFiles(files, 'docs/api.md', 2)).toEqual([files[2], files[0]]);
  expect(selection.initialDiffFiles(files, 'test/main.js', 3)).toEqual([files[1], files[0], files[2]]);
  expect(selection.initialDiffFiles(files, 'missing', 2)).toEqual(files.slice(0, 2));
  expect(selection.initialDiffFiles([], undefined, 50)).toEqual([]);
  expect(files[0]?.path).toBe('src/main.js');
});

it('filters loaded history by subject, author, ref or hash, including file logs without refs', () => {
  const commits = [
    { subject: 'Fix login', author: 'Alex', hash: 'ab1234', refs: ['origin/main'] },
    { subject: 'Add tests', author: 'Rani', hash: 'cd5678' },
  ];
  expect(selection.filterCommits(commits, ' login ')).toEqual([commits[0]]);
  expect(selection.filterCommits(commits, 'MAIN')).toEqual([commits[0]]);
  expect(selection.filterCommits(commits, 'rani')).toEqual([commits[1]]);
  expect(selection.filterCommits(commits, 'CD56')).toEqual([commits[1]]);
  expect(selection.filterCommits(commits, 'missing')).toEqual([]);
  expect(selection.filterCommits(commits, '  ')).toBe(commits);
});

it('filters by folder, filename and the old path of a rename', () => {
  expect(selection.filterFiles(files, ' MAIN.js ')).toEqual(files.slice(0, 2));
  expect(selection.filterFiles(files, 'spec/')).toEqual([files[1]]);
  expect(selection.filterFiles(files, '  ')).toEqual(files);
});

it('counts lines only for matching files and flags diffs still missing', () => {
  const stats = new Map([['src/main.js', { add: 11, del: 3 }], ['docs/api.md', { add: 60, del: 0 }]]);
  const matches = selection.filterFiles(files, 'main.js');
  expect(selection.lineTotals(matches, stats)).toEqual({ add: 11, del: 3, loaded: 1 });
  expect(selection.lineTotals([], stats)).toEqual({ add: 0, del: 0, loaded: 0 });
});

it('clears only matching files, keeping hidden whole files and partial hunks intact', () => {
  const hunks = { 'src/main.js': partial };
  const result = selection.pickVisible([files[1]], new Set(), hunks, false);
  expect(result.unpicked).toEqual(new Set(['test/main.js']));
  expect(result.hunks).toEqual(hunks);
});

it('selects full matching files without reselecting hidden files', () => {
  const skipped = new Set(['docs/api.md', 'test/main.js']);
  const hunks = { 'src/main.js': partial };
  const result = selection.pickVisible(files.slice(0, 2), skipped, hunks, true);
  expect(result.unpicked).toEqual(new Set(['docs/api.md']));
  expect(result.hunks).toEqual({});
  expect(skipped.size).toBe(2);
  expect(hunks['src/main.js']).toBe(partial);
});
