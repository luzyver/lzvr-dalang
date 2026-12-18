import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.stubGlobal('innerWidth', 1440);
vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
vi.stubGlobal('location', { pathname: '/', search: '' });
vi.stubGlobal('history', { replaceState() {} });

let store: any;
beforeAll(async () => {
  store = await import('../public/js/store.js' as string);
});
beforeEach(() => {
  store.me.value = { id: 'first' };
  store.beginProjectLoad();
});

const json = (data: unknown) => Response.json(data);
it('shows projects before the chat index, with a bounded number of requests', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const projects = Array.from({ length: 20 }, (_, i) => ({ id: String(i) }));
  let started = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/projects') return json(projects);
    started++;
    await gate;
    return json([]);
  });
  const loading = store.loadProjects();
  await vi.waitFor(() => expect(started).toBeGreaterThan(0));
  expect(started).toBeLessThan(projects.length);
  expect(store.projects.value).toEqual(projects);
  expect(store.projectPhase.value).toBe('chats');
  release();
  await loading;
  expect(store.convs.value.size).toBe(20);
  expect(store.projectPhase.value).toBe('ready');
  const refresh = store.loadProjects();
  expect(store.projectPhase.value).toBe('ready');
  await refresh;
});

it('does not publish a late response into another session', async () => {
  let finish!: (res: Response) => void;
  vi.stubGlobal('fetch', () => new Promise(resolve => { finish = resolve; }));
  const loading = store.loadProjects();
  store.me.value = { id: 'second' };
  store.beginProjectLoad();
  finish(json([{ id: 'old' }]));
  await loading;
  expect(store.projects.value).toEqual([]);
  expect(store.projectPhase.value).toBe('projects');
});

it('distinguishes an initial error from an empty account and allows a retry', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  await expect(store.loadProjects()).rejects.toThrow();
  expect(store.projectPhase.value).toBe('error');
  vi.stubGlobal('fetch', async () => json([]));
  await store.loadProjects();
  expect(store.projectPhase.value).toBe('ready');
  expect(store.projects.value).toEqual([]);
});

it('shares the in-flight project refresh with periodic polls', async () => {
  const fetch = vi.fn(async () => json([]));
  vi.stubGlobal('fetch', fetch);
  const first = store.loadProjects();
  await Promise.all([first, store.loadProjects({ poll: true })]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('waits for all approval sources before showing an empty inbox, only on first load', async () => {
  let finish!: (res: Response) => void;
  vi.stubGlobal('fetch', (url: string) => url.includes('valid-workspace')
    ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(json([])));
  const loading = store.refreshApprovals();
  expect(store.approvalsPending.value).toBe(true);
  finish(json([]));
  await loading;
  const poll = store.refreshApprovals({ poll: true });
  expect(store.approvalsPending.value).toBe(false);
  finish(json([]));
  await poll;
});

it('shares account requests during start-up but never across users or later refreshes', async () => {
  const fetch = vi.fn(async () => json([]));
  vi.stubGlobal('fetch', fetch);
  const first = store.loadAccountLists();
  const second = store.loadAccountLists();
  store.me.value = { id: 'second' };
  await Promise.all([first, second, store.loadAccountLists()]);
  expect(fetch).toHaveBeenCalledTimes(4);
  await store.loadAccountLists();
  expect(fetch).toHaveBeenCalledTimes(6);
});

it.each([
  ['activity', 'ov-chat', 'ov-time'],
  ['projects', 'project-mark', 'ov-copy'],
  ['accounts', 'ov-row', 'meter'],
  ['index', 'group-head', 'chat-title'],
  ['chat', 'bubble', 'response-head'],
  ['hosts', 'ssh-directory', 'ssh-detail'],
  ['stashes', 'stash-row', 'stash-title'],
])('reserves the %s layout while waiting for data', async (kind, first, second) => {
  const { Skeleton } = await import('../public/js/skeleton.js' as string);
  const classes = new Set<string>();
  function walk(node: any) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node?.props) return;
    for (const name of (node.props.class || '').split(' ')) classes.add(name);
    walk(node.props.children);
  }
  walk(Skeleton({ kind }));
  expect(classes).toContain(first);
  expect(classes).toContain(second);
});

it.each([['unified', 3], ['split', 4]] as const)('keeps the %s diff gutters in place', async (mode, count) => {
  const { Skeleton } = await import('../public/js/skeleton.js' as string);
  const table = Skeleton({ kind: 'diff', mode }).props.children;
  const [columns, body] = table.props.children;
  expect(columns.props.children.filter(Boolean)).toHaveLength(count);
  expect(body.props.children[0].props.children.props.colspan).toBe(count);
});

it('keeps successful approval sources visible, reports failures and clears stale data on denied access', async () => {
  let code = 503;
  store.dbApprovals.value = [{ id: 12 }];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/db/approvals') return code === 200 ? json([]) : new Response(null, { status: code });
    return json(url === '/api/ssh/approvals' ? [{ id: 1 }] : []);
  });
  await store.refreshApprovals();
  expect(store.sshApprovals.value).toEqual([{ id: 1 }]);
  expect(store.dbApprovals.value).toEqual([{ id: 12 }]);
  expect(store.approvalErrors.value).toEqual(['db']);
  code = 403;
  await store.refreshApprovals();
  expect(store.dbApprovals.value).toEqual([]);
  code = 200;
  await store.refreshApprovals();
  expect(store.approvalErrors.value).toEqual([]);
});

it('does not restore a request from a slow poll after a newer refresh removed it', async () => {
  let resolve!: (response: Response) => void;
  const delayed = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', (url: string) => url === '/api/db/approvals' ? delayed : Promise.resolve(json([])));
  const poll = store.refreshApprovals({ poll: true });
  vi.stubGlobal('fetch', async () => json([]));
  await store.refreshApprovals();
  resolve(json([{ id: 41 }]));
  await poll;
  expect(store.dbApprovals.value).toEqual([]);
});
