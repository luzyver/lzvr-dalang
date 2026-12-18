import { expect, it } from 'vitest';

const { tabFolders } = await import('../public/js/code-labels.js' as string);

it('only shows folder names when tabs share a file name', () => {
  const docs = ['src/index.ts', 'src/style.css', 'tests/index.ts', 'index.ts'].map(path => ({ path }));
  expect([...tabFolders(docs)]).toEqual([
    ['src/index.ts', 'src'], ['tests/index.ts', 'tests'], ['index.ts', './'],
  ]);
  expect(tabFolders(docs.slice(0, 2)).size).toBe(0);
});

it('includes enough of the path to distinguish same-named parent folders', () => {
  const paths = ['frontend/src/config.ts', 'backend/src/config.ts', 'src/config.ts', 'tools/config.ts'];
  const folders = tabFolders(paths.map(path => ({ path })));
  expect(paths.map(path => folders.get(path))).toEqual(['frontend/src', 'backend/src', 'src', 'tools']);
});
