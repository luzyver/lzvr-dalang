import { expect, it } from 'vitest';

const { approvalQueue, matchesApproval } = await import('../public/js/approval-queue.js' as string);
const chat = (id: string) => 'Project / Chat ' + id;

it('orders mixed timestamps newest first and keeps overlapping request IDs distinct', () => {
  const rows = approvalQueue({
    chat: [{ id: 1, from_conv: 'a', to_conv: 'b', created_at: '2026-01-01 01:00:00', prompt: 'Please review' }],
    db: [{ id: 1, at: Date.UTC(2026, 0, 1, 2), conn: 'shop', sql: 'UPDATE users', unsafe: ['UPDATE'] }],
    ssh: [{ id: 1, at: Date.UTC(2026, 0, 1), host: 'worker', sudo: true, command: 'command' }],
    workspace: [{ id: '1', inbound: true, project: 'API' }, { id: '1', tool: 'post_message', args: { body_md: 'Ready' } }],
  }, chat);
  expect(rows.map((r: any) => r.source)).toEqual(['db', 'chat', 'ssh', 'workspace', 'workspace']);
  expect(new Set(rows.map((r: any) => r.key)).size).toBe(5);
  expect(rows[0].warning).toBeTruthy();
  expect(rows[2].warning).toBeTruthy();
  expect(rows[3].time).toBeFalsy();
  expect(rows[4].preview).toBe('Ready');
  expect(matchesApproval(rows[1], 'chat', '  CHAT A ')).toBe(true);
  expect(matchesApproval(rows[1], 'db', 'review')).toBe(false);
});

it('finds a request by source, destination, action, chat or requester without changing the payload', () => {
  const msg = { id: 11, who: 'Rani', conv: 'c', content: 'Launch', dest: { to_user: { name: 'Alex' } } };
  const [row, change] = approvalQueue({ clickup: [msg, { id: 12, action: { title: 'Assign task' } }] }, chat);
  expect(row.a).toBe(msg);
  for (const query of ['alex', 'clickup', 'RANI', 'chat c', 'launch']) expect(matchesApproval(row, '', query)).toBe(true);
  expect(matchesApproval(change, 'clickup', 'assign')).toBe(true);
  expect(matchesApproval(change, '', 'unknown')).toBe(false);
});
