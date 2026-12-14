import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('shows an access error instead of hiding a blocked Workspace list and clears stale cards', async () => {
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
  expect(store.workspaceApprovalError.value).toBe('denied');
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

it('previews the exact Workspace message and destination without serializing the request', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const { WorkspaceApprovalCard } = await import('../public/js/approvals.js');
  const args = { stream_id: 'stream-1', body_md: 'Hello\n<team>', idempotency_key: 'internal', reply_to_id: 'msg-2', mentions_everyone: true };
  const a = { tool: 'post_message', args, status: 'pending' };
  const card = WorkspaceApprovalCard({ a });
  expect(card.props.a.action.message).toBe(args.body_md);
  expect(card.props.a.action.details).toEqual([
    { label: 'Stream ID', value: 'stream-1' },
    { label: 'Reply to ID', value: 'msg-2' },
    { label: 'Mentions everyone', value: 'true' },
  ]);
  expect(card.props.a.args).toEqual(args);
});

it('presents nested Workspace changes as labeled fields, including false and zero', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const { WorkspaceApprovalCard } = await import('../public/js/approvals.js');
  const a = { tool: 'update_task', args: { task_id: 't-1', changes: { done: false, order: 0 } } };
  const { title, details } = WorkspaceApprovalCard({ a }).props.a.action;
  expect(title).toBe('Update task');
  expect(details).toEqual([
    { label: 'Task ID', value: 't-1' },
    { label: 'Changes / Done', value: 'false' },
    { label: 'Changes / Order', value: '0' },
  ]);
});

it('bounds the Workspace preview across large arrays and keeps the full request for inspection', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const { WorkspaceApprovalCard } = await import('../public/js/approvals.js');
  const ids = Array.from({ length: 5000 }, (_, i) => 'id-' + i);
  const args = { stream_id: 'destination', member_ids: ids, flags: { notify: false }, idempotency_key: 'key' };
  const { a } = WorkspaceApprovalCard({ a: { tool: 'add_members', args, status: 'pending' } }).props;
  expect(a.action.details).toHaveLength(6);
  expect(a.action.details.at(-1)).toEqual({ label: 'Member IDs [5]', value: 'id-4' });
  expect(a.action.remaining).toBe(4996);
  expect(a.args).toBe(args);
  expect(a.args.member_ids.at(-1)).toBe('id-4999');
});

it('reserves the first post_message preview row for the destination even after six mentions', async () => {
  vi.stubGlobal('innerWidth', 1440);
  // @ts-expect-error The panel modules are plain JavaScript.
  const { WorkspaceApprovalCard } = await import('../public/js/approvals.js');
  const mentions = ['a', 'b', 'c', 'd', 'e', 'f'];
  const args = { mentions, body_md: 'Hello', stream_id: 'target-stream' };
  const { action } = WorkspaceApprovalCard({ a: { tool: 'post_message', args, status: 'pending' } }).props.a;
  expect(action.details[0]).toEqual({ label: 'Stream ID', value: args.stream_id });
  expect(action.details).toHaveLength(6);
  expect(action.details[5]).toEqual({ label: 'Mentions [5]', value: 'e' });
  expect(action.remaining).toBe(1);
  expect(action.message).toBe('Hello');
});
