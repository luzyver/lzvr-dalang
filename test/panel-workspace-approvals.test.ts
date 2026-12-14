import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('shows a sign-in requirement instead of hiding a blocked Workspace list and clears stale cards', async () => {
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('localStorage', { getItem: () => null });
  // @ts-expect-error The panel modules are plain JavaScript.
  const store = await import('../public/js/store.js');
  let status = 403;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url !== '/api/valid-workspace/approvals') return Response.json([]);
    return status === 200 ? Response.json([{ id: 'request' }]) : Response.json({}, { status });
  });
  store.me.value = { name: 'owner' };
  store.workspaceApprovals.value = [{ id: 'old' }];
  await store.refreshApprovals();
  expect(store.workspaceApprovals.value).toEqual([]);
  expect(store.workspaceApprovalError.value).toBe('signin');
  status = 200;
  await store.refreshApprovals();
  expect(store.workspaceApprovalError.value).toBe('');
  expect(store.personalApprovals.value).toEqual([{ id: 'request' }]);
  status = 503;
  await store.refreshApprovals();
  expect(store.workspaceApprovalError.value).toBe('unavailable');
  expect(store.workspaceApprovals.value).toEqual([{ id: 'request' }]);
  expect(store.personalApprovals.value).toHaveLength(1);
  status = 403;
  await store.refreshApprovals();
  expect(store.workspaceApprovals.value).toEqual([]);
  store.clearApprovals();
  expect(store.workspaceApprovalError.value).toBe('');
});

it('shares slow polls, publishes their result and coalesces intervening changes into one follow-up', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const store = await import('../public/js/store.js');
  const replies: ((r: Response) => void)[] = [];
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => replies.push(resolve)));
  store.me.value = { name: 'owner' };
  const first = store.refreshWorkspaceApprovals();
  const poll = store.refreshWorkspaceApprovals({ poll: true });
  const change = store.refreshWorkspaceApprovals();
  const more = store.refreshWorkspaceApprovals();
  expect(replies).toHaveLength(1);
  replies[0]!(Response.json([{ id: 'first' }]));
  await Promise.all([first, poll]);
  expect(store.workspaceApprovals.value).toEqual([{ id: 'first' }]);
  expect(replies).toHaveLength(2);
  const slowPoll = store.refreshWorkspaceApprovals({ poll: true });
  replies[1]!(Response.json([{ id: 'latest' }]));
  await Promise.all([change, more, slowPoll]);
  expect(store.workspaceApprovals.value).toEqual([{ id: 'latest' }]);
  expect(replies).toHaveLength(2);
});

it('isolates a new session from a pending Workspace response and its queued refresh', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const store = await import('../public/js/store.js');
  const replies: ((r: Response) => void)[] = [];
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => replies.push(resolve)));
  store.me.value = { name: 'owner' };
  const first = store.refreshWorkspaceApprovals();
  const queued = store.refreshWorkspaceApprovals();
  store.me.value = { name: 'sari' };
  const next = store.refreshWorkspaceApprovals();
  expect(replies).toHaveLength(2);
  replies[1]!(Response.json([{ id: 'sari' }]));
  await next;
  replies[0]!(Response.json([{ id: 'owner' }]));
  await Promise.all([first, queued]);
  expect(replies).toHaveLength(2);
  expect(store.workspaceApprovals.value).toEqual([{ id: 'sari' }]);
});

it.each(['new-key', 'original-key'])('ignores an old 401 after signing in with %s but handles a current 401', async key => {
  vi.stubGlobal('innerWidth', 1440);
  let token = '';
  vi.stubGlobal('localStorage', {
    getItem: () => token,
    setItem: (_: string, value: string) => { token = value; },
    removeItem: () => { token = ''; },
  });
  // @ts-expect-error The panel modules are plain JavaScript.
  const store = await import('../public/js/store.js');
  // @ts-expect-error The panel modules are plain JavaScript.
  const auth = await import('../public/js/session.js');
  // @ts-expect-error The panel modules are plain JavaScript.
  const { tokenStore } = await import('../public/js/api.js');
  const replies: ((r: Response) => void)[] = [];
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => replies.push(resolve)));
  tokenStore.set('original-key');
  store.me.value = { name: 'owner' };
  const old = store.refreshWorkspaceApprovals();
  auth.showLogin();
  tokenStore.set(key);
  store.me.value = { name: 'owner' };
  auth.session.value = 'in';
  const current = store.refreshWorkspaceApprovals();
  replies[1]!(Response.json([{ id: 'current' }]));
  await current;
  replies[0]!(new Response(null, { status: 401 }));
  await old;
  expect(token).toBe(key);
  expect(auth.session.value).toBe('in');
  expect(store.workspaceApprovals.value).toEqual([{ id: 'current' }]);
  const expired = store.refreshWorkspaceApprovals();
  replies[2]!(new Response(null, { status: 401 }));
  await expired;
  expect(token).toBe('');
  expect(auth.session.value).toBe('out');
  expect(store.workspaceApprovals.value).toEqual([]);
});

it('keeps cards through network errors only until a successful empty list or a session change', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const store = await import('../public/js/store.js');
  const pending = [{ id: 'pending' }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(pending))
    .mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(pending)).mockRejectedValueOnce(Error('offline')));
  store.me.value = { name: 'owner' };
  await store.refreshWorkspaceApprovals();
  await store.refreshWorkspaceApprovals();
  expect(store.workspaceApprovals.value).toEqual(pending);
  expect(store.workspaceApprovalError.value).toBe('unavailable');
  await store.refreshWorkspaceApprovals();
  expect(store.workspaceApprovals.value).toEqual([]);
  expect(store.workspaceApprovalError.value).toBe('');
  await store.refreshWorkspaceApprovals();
  expect(store.workspaceApprovals.value).toEqual(pending);
  store.me.value = { name: 'sari' };
  expect(store.workspaceApprovals.value).toEqual([]);
  await store.refreshWorkspaceApprovals();
  expect(store.workspaceApprovals.value).toEqual([]);
});
