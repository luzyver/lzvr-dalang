import { describe, expect, it } from 'vitest';
import { ClickUp, ClickUpError, ClickUpUncertain, localParts, startOfDay } from '../src/clickup.js';
import { fakeClickUp, fakeClient, wib } from './fake-clickup-api.js';

describe('time helpers', () => {
  it('finds local midnight and wall-clock time in a zone', () => {
    expect(startOfDay('2026-10-08', 'Asia/Jakarta')).toBe(Date.parse('2026-10-07T17:00:00Z'));
    expect(startOfDay('2026-03-29', 'Europe/Amsterdam')).toBe(Date.parse('2026-03-28T23:00:00Z')); // DST starts that day
    expect(localParts(wib('2026-10-08T20:30:00'), 'Asia/Jakarta')).toMatchObject({ date: '2026-10-08', time: '20:30', weekday: 'Thu' });
  });
});

describe('ClickUp chat history', () => {
  it('lists my messages in the range with local dates and times', async () => {
    const calls: string[] = [];
    const r = await fakeClient(calls).history({ workspaceIds: ['900', '901'], from: '2026-10-05', to: '2026-10-11' });
    expect(r.time_zone).toBe('Asia/Jakarta');
    expect(r.messages.map((m) => [m.id, m.date, m.time])).toEqual([
      ['m1', '2026-10-08', '10:00'], ['m3', '2026-10-08', '20:30'], ['d1m', '2026-10-09', '23:00'], ['m4', '2026-10-10', '10:00'],
    ]);
    expect(r.messages[0]).toMatchObject({ workspace: 'Acme', channel: 'dev-team', author: 'luz', weekday: 'Thu' });
    // every workspace by default; a DM is named after who it is with
    expect(r.workspaces).toEqual(['Acme', 'Side']);
    expect(r.messages[2]).toMatchObject({ workspace: 'Side', channel: 'DM with Budi', channel_id: 'd1' });
    // stops paging once it reaches messages older than the range; no replies unless asked
    expect(calls.some((c) => c.includes('replies'))).toBe(false);
    expect(calls.find((c) => c.includes('/chat/channels?'))).toContain(`with_message_since=${startOfDay('2026-10-05', 'Asia/Jakarta')}`);
  });

  it('includes replies and other people on request', async () => {
    const r = await fakeClient().history({ from: '2026-10-08', to: '2026-10-08', includeReplies: true, mineOnly: false });
    expect(r.messages).toHaveLength(4);
    expect(r.messages.find((m) => m.id === 'r1')).toMatchObject({ reply_to: 'm3', content: 'done, deployed', time: '22:15', author: 'luz' });
  });

  it('reads only the workspaces asked for, or the configured default', async () => {
    const side = await fakeClient().history({ from: '2026-10-05', to: '2026-10-11', workspaceIds: ['901'] });
    expect(side.messages.map((m) => m.id)).toEqual(['d1m']);
    const calls: string[] = [];
    const one = await fakeClient(calls, '900').history({ from: '2026-10-05', to: '2026-10-11' });
    expect(one.workspaces).toEqual(['Acme']);
    expect(calls.some((c) => c.includes('/901/'))).toBe(false);
    await expect(fakeClient().history({ from: '2026-10-05', to: '2026-10-11', workspaceIds: ['777'] })).rejects.toThrow('no workspace 777 (it has: 900 Acme, 901 Side)');
  });

  it('lists channels across workspaces with DMs named, asking each DM for its members only once', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    const list = await c.channels(['900', '901']);
    expect(list.map((x) => [x.workspace, x.name, x.type])).toEqual([['Acme', 'dev-team', 'CHANNEL'], ['Acme', 'DM with sari', 'DM'], ['Side', 'DM with Budi', 'DM']]);
    await c.channels(['900', '901']);
    expect(calls.filter((x) => x.includes('/members')).length).toBe(2);
  });

  it('takes channel filters and a limit', async () => {
    const r = await fakeClient().history({ from: '2026-10-08', to: '2026-10-08', channelIds: ['c1', 'nope'], limit: 1 });
    expect(r.messages.map((m) => m.id)).toEqual(['m3']);
    expect(r.warnings).toEqual([
      'channel nope not found or has no messages in the range',
      '2 messages matched; only the last 1 are listed (raise limit or narrow the range)',
    ]);
  });

  it('refuses bad ranges', async () => {
    const c = fakeClient();
    await expect(c.history({ from: '2026-10-08', to: '2026-10-01' })).rejects.toThrow(/before/);
    await expect(c.history({ from: '2026-01-01', to: '2026-12-31' })).rejects.toThrow(/93 days/);
    await expect(c.history({ from: '8 Oct', to: '2026-10-08' })).rejects.toThrow(/dates/);
  });

  it('reports who it reads as', async () => {
    expect(await fakeClient().whoami()).toEqual({
      user: { id: '11', username: 'luz', email: 'luz@example.com' }, workspaces: [{ id: '900', name: 'Acme' }, { id: '901', name: 'Side' }],
      default_workspace: '900', time_zone: 'Asia/Jakarta',
    });
  });
});

describe('ClickUp send', () => {
  const posts = (calls: string[]) => calls.filter((c) => c.startsWith('POST '));

  it('sends to a channel found in any workspace, as markdown', async () => {
    const calls: string[] = [];
    const r = await fakeClient(calls).send({ channelId: 'd1', workspaceId: '901', content: '  **done**, deployed  ' });
    expect(r).toEqual({ sent: true, id: 'new1', workspace: 'Side', channel: 'DM with Budi', channel_id: 'd1', date: '2026-10-22', time: '09:30' });
    expect(posts(calls)).toEqual(['POST /api/v3/workspaces/901/chat/channels/d1/messages {"type":"message","content":"**done**, deployed","content_format":"text/md"}']);
  });

  it('replies in a thread', async () => {
    const calls: string[] = [];
    const r = await fakeClient(calls).send({ channelId: 'c1', content: 'on it', replyTo: 'm3', workspaceId: '900' });
    expect(r).toMatchObject({ sent: true, channel: 'dev-team', reply_to: 'm3' });
    expect(posts(calls)).toEqual(['POST /api/v3/workspaces/900/chat/messages/m3/replies {"type":"message","content":"on it","content_format":"text/md"}']);
    expect(calls).not.toContain('/api/v3/workspaces/901/chat/channels/c1'); // the named workspace only
  });

  it('makes a plain @full name of someone in the workspace a ClickUp mention, leaving the rest as written', async () => {
    const c = fakeClient([]);
    expect(await c.withMentions('cek ya @Sari, cc @luz dan @nobody; luz@example.com; [@sari](#user_mention#22) @sarina', '900'))
      .toBe('cek ya [@sari](#user_mention#22), cc [@luz](#user_mention#11) dan @nobody; luz@example.com; [@sari](#user_mention#22) @sarina');
    expect(await c.withMentions('@budi', '900')).toBe('@budi'); // someone of another workspace
    expect(await c.withMentions('@budi', '901')).toBe('[@budi](#user_mention#33)');
  });

  it('refuses an unknown channel or an empty or too long message, sending nothing', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    await expect(c.send({ channelId: 'nope', content: 'hi' })).rejects.toThrow(/channel nope not found/);
    await expect(c.send({ channelId: 'd1', content: 'hi', workspaceId: '900' })).rejects.toThrow(/not found/);
    await expect(c.send({ channelId: 'c1', content: '   ' })).rejects.toThrow(/empty/);
    await expect(c.send({ channelId: 'c1', content: 'x'.repeat(4001) })).rejects.toThrow(/4000/);
    expect(posts(calls)).toEqual([]);
  });

  it('messages a person privately, opening their DM first', async () => {
    const calls: string[] = [];
    const r = await fakeClient(calls).send({ toUserId: '22', content: 'hi' });
    expect(r).toMatchObject({ sent: true, channel: 'DM with sari', channel_id: 'c2', workspace: 'Acme' });
    expect(posts(calls)).toEqual([
      'POST /api/v3/workspaces/900/chat/channels/direct_message {"user_ids":["22"]}',
      'POST /api/v3/workspaces/900/chat/channels/c2/messages {"type":"message","content":"hi","content_format":"text/md"}',
    ]);
    const c = fakeClient(calls);
    await expect(c.send({ toUserId: '11', content: 'hi' })).rejects.toThrow(/no person 11/); // not oneself
    await expect(c.send({ toUserId: '22', channelId: 'c1', content: 'hi' })).rejects.toThrow(/either/);
    await expect(c.send({ toUserId: '22', replyTo: 'm3', content: 'hi' })).rejects.toThrow(/reply_to needs channel_id/);
    expect(posts(calls)).toHaveLength(2);
  });

  it('names the destination and the thread replied to before anything is sent', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    expect(await c.destination({ channelId: 'c1', replyTo: 'm3' })).toEqual({
      workspace_id: '900', workspace: 'Acme', channel_id: 'c1', channel: 'dev-team', reply_to: 'm3',
      thread: { author: 'luz', date: '2026-10-08', time: '20:30', weekday: 'Thu', preview: 'still fixing the invoice export' },
    });
    // The reply endpoint takes no channel: a message of another channel (or none) must not pass for a thread of this one.
    await expect(c.destination({ channelId: 'd1', workspaceId: '901', replyTo: 'm3' })).rejects.toThrow(/m3 is not among the latest 500/);
    await expect(c.destination({ channelId: 'c1', replyTo: 'old' })).rejects.toThrow(); // looked for, or could not be: refused either way
    expect(posts(calls)).toEqual([]);
    // A DM picked by id, without listing channels first, still says who it is with.
    expect(await fakeClient().destination({ channelId: 'd1', workspaceId: '901' })).toMatchObject({ channel_id: 'd1', channel: 'DM with Budi' });
  });

  it('lists threads to pick and people to message', async () => {
    const c = fakeClient();
    expect((await c.threads('c1')).messages.map((m) => [m.id, m.author, m.replies])).toEqual([['m4', 'luz', 0], ['m3', 'luz', 1]]);
    expect(await c.people('SAR')).toEqual([{ id: '22', name: 'sari', email: '', workspace_id: '900', workspace: 'Acme' }]);
    expect((await c.people(undefined, ['900', '901'])).map((p) => p.name)).toEqual(['sari', 'budi']);
  });

  it('reads everything it needs before posting, so a failure never leaves a sent message behind', async () => {
    const calls: string[] = [];
    const inner = fakeClickUp(calls);
    // the ClickUp user (time zone) cannot be read just now
    const flaky = (async (input: string | URL, init?: RequestInit) => (new URL(String(input)).pathname === '/api/v2/user'
      ? new Response('{"err":"busy"}', { status: 503 }) : inner(input, init))) as typeof fetch;
    const c = new ClickUp({ token: 'pk_test', workspaceId: '900', fetch: flaky });
    await expect(c.send({ channelId: 'c1', content: 'hi' })).rejects.toThrow(/503/);
    expect(posts(calls)).toEqual([]);
  });
});

describe('ClickUp files', () => {
  const file = (name: string) => ({ name, data: Buffer.from(name) });
  const uploads = (calls: string[]) => calls.filter((c) => c.startsWith('UPLOAD ')).map((c) => c.split(' ')[2]);

  it('finds a task by id, by link, and by a custom id, in the workspace of its link or else in each one read', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    const t1 = { id: 't1', name: 'Rekap transaksi', url: 'https://app.clickup.com/t/t1' };
    expect(await c.task('t1')).toEqual(t1);
    expect(await c.task('https://app.clickup.com/t/t1')).toEqual(t1);
    expect(await c.task('https://app.clickup.com/t/900/DEV-42')).toEqual(t1); // uploads then go to t1, its own id
    expect(calls).toContain('/api/v2/task/DEV-42?custom_task_ids=true&team_id=900');
    expect(await c.task('DEV-42')).toEqual(t1);
    await expect(c.task('DEV-99')).rejects.toThrow(/no task DEV-99/);
    await expect(c.task('not a task')).rejects.toThrow(/not a task id or link/);
  });

  it.each([{ ECODE: 'OAUTH_027' }, { err: 'Team not authorized' }])('resolves a bare custom id after a workspace-specific 401 (%j)', async (body) => {
    const inner = fakeClickUp();
    const client = new ClickUp({ token: 'pk_test', workspaceId: '900', fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/DEV-42') && !url.searchParams.has('team_id')) return Response.json(body, { status: 401 });
      return inner(input, init);
    } });
    expect(await client.task('DEV-42')).toMatchObject({ id: 't1' });
  });

  it.each([
    ['DEV-42', 'Token not found'],
    ['t1', 'Team not authorized'],
    ['https://app.clickup.com/t/900/DEV-42', 'Team not authorized'],
  ])('propagates the 401 for %s (%s) without searching other workspaces', async (ref, err) => {
    const paths: string[] = [];
    const client = new ClickUp({ token: 'pk_test', fetch: async (input) => {
      paths.push(new URL(String(input)).pathname);
      return Response.json({ err }, { status: 401 });
    } });
    await expect(client.task(ref)).rejects.toMatchObject({ status: 401, message: expect.stringContaining(err) });
    expect(paths).toHaveLength(1);
  });

  it('calls an upload refused up front failed, posting nothing', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    const err = await c.attach(await c.task('t1'), [file('bad-400.xlsx')]).catch((e) => e);
    expect(err).toBeInstanceOf(ClickUpError);
    expect(err).not.toBeInstanceOf(ClickUpUncertain);
    expect(calls.filter((x) => x.startsWith('POST '))).toEqual([]);
  });

  it('calls a failure once a file may be on the task uncertain, naming the files already uploaded', async () => {
    const calls: string[] = [];
    const c = fakeClient(calls);
    const dest = await c.destination({ channelId: 'c1' });
    const task = await c.task('t1');
    // the second upload is refused after the first went through
    const partial = await c.attach(task, [file('a.xlsx'), file('bad-400.xlsx')]).catch((e) => e);
    expect(partial).toBeInstanceOf(ClickUpUncertain);
    expect(partial.message).toMatch(/Already on task "Rekap transaksi".*a\.xlsx\]\(https:\/\/files\.example\/a\.xlsx\)/);
    // a 5xx says nothing about whether ClickUp kept it
    const lost = await c.attach(task, [file('bad-502.xlsx')]).catch((e) => e);
    expect(lost).toBeInstanceOf(ClickUpUncertain);
    expect(lost.message).toMatch(/Check the task before sending them again/);
    expect(uploads(calls)).toEqual(['a.xlsx', 'bad-400.xlsx', 'bad-502.xlsx']);
    expect(calls.filter((x) => x.startsWith('POST '))).toEqual([]);
  });
});

describe('Announcement subtype lookup', () => {
  const request = { channelId: 'c1', post: { kind: 'announcement' as const, title: 'REQ' } };
  function setup(status: number, history: unknown[]) {
    const inner = fakeClickUp();
    const cursors: (string | null)[] = [];
    const client = new ClickUp({ token: 'pk_test', workspaceId: '900', fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/post/subtypes')) return Response.json({ message: 'Not Found or Authorized' }, { status });
      if (url.pathname === '/api/v3/workspaces/900/chat/channels/c1/messages') {
        cursors.push(url.searchParams.get('cursor'));
        return Response.json(cursors.length === 1
          ? { data: [{ type: 'post', post_data: { title: 'Announcement', subtype: { name: 'Idea', id: 'wrong' } } }], next_cursor: 'older' }
          : { data: history });
      }
      return inner(input, init);
    } });
    return { client, cursors };
  }

  it('uses a previous Announcement in the target channel after a subtype 404', async () => {
    const { client, cursors } = setup(404, [{ type: 'post', post_data: { subtype: { name: 'Announcement', id: 'old-ann' } } }]);
    expect((await client.destination(request)).post).toEqual({ ...request.post, subtype_id: 'old-ann' });
    expect(cursors).toEqual([null, 'older']);
  });

  it('does not guess from titles, ordinary messages or incomplete metadata', async () => {
    const { client, cursors } = setup(404, [
      { type: 'message', post_data: { subtype: { name: 'Announcement', id: 'wrong' } } },
      { type: 'post', post_data: { subtype: { name: 'Announcement' } } },
    ]);
    await expect(client.destination(request)).rejects.toThrow(/404.*Not Found or Authorized/);
    expect(cursors).toEqual([null, 'older']);
  });

  it('does not scan history on authentication failure', async () => {
    const { client, cursors } = setup(401, []);
    await expect(client.destination(request)).rejects.toThrow(/401/);
    expect(cursors).toEqual([]);
  });
});
