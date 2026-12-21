import { afterEach, expect, it, vi } from 'vitest';
import { AUTH, turnsDone, until } from './helpers.js';
import { setupApp } from './setup-app.js';

afterEach(() => vi.unstubAllGlobals());

it('opens one local draft per project without creating a conversation', async () => {
  vi.stubGlobal('innerWidth', 1400);
  vi.stubGlobal('history', { replaceState() {} });
  vi.stubGlobal('location', { pathname: '/', search: '' });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
  const fetch = vi.fn(async () => Response.json({ backend: 'claude' }));
  vi.stubGlobal('fetch', fetch);
  const store = await import('../public/js/store.js' as string);
  store.me.value = { id: 'a' };
  const project = { id: 'p' };
  store.projects.value = [project];
  await store.newChat(project)();
  const draft = store.route.value.draft;
  await store.newChat(project)();
  expect(fetch.mock.calls).toEqual([['/api/projects/p/chat-defaults', expect.objectContaining({ method: 'GET' })]]);
  expect(store.route.value.view).toBe('draft');
  expect(store.route.value.draft).toBe(draft);
  expect(draft.value.backend).toBe('claude');
  draft.value = { ...draft.value, text: 'first' };
  fetch.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: 400 }));
  await expect(store.sendFirstPrompt(draft, 'first', [])).rejects.toThrow('rejected');
  expect(store.route.value.draft.value.text).toBe('first');
  fetch.mockResolvedValueOnce(Response.json({ id: 'saved' }))
    .mockResolvedValueOnce(Response.json([project]))
    .mockResolvedValueOnce(Response.json([{ id: 'saved', title: 'first' }]));
  const pending = store.sendFirstPrompt(draft, 'first', []);
  store.goHome();
  await pending;
  expect(store.route.value.view).toBe('home');
  expect(store.convs.value.get('p')).toHaveLength(1);
  await store.newChat(project)();
  expect(store.route.value.draft.value.text).toBe('');
});

it('creates and queues the first prompt together only after validation', async () => {
  const t = setupApp();
  const project = (await t.app.inject({ method: 'POST', url: '/api/projects', headers: AUTH, payload: { name: 'proj', path: 'proj' } })).json();
  const base = '/api/projects/' + project.id;
  const send = (payload: object) => t.app.inject({ method: 'POST', url: base + '/prompts', headers: AUTH, payload });
  expect((await t.app.inject({ url: base + '/chat-defaults', headers: AUTH })).json()).toEqual({ backend: 'codex' });
  for (const payload of [{ prompt: '  ' }, { prompt: 'hi', attachments: ['missing'] }, { prompt: 'hi', model: '--bad' }]) {
    expect((await send(payload)).statusCode).toBe(400);
  }
  expect(t.store.listConversations(project.id)).toEqual([]);
  const fail = vi.spyOn(t.store, 'enqueue').mockImplementationOnce(() => { throw Error('queue unavailable'); });
  expect((await send({ prompt: 'hi' })).statusCode).toBe(500);
  fail.mockRestore();
  expect(t.store.listConversations(project.id)).toEqual([]);
  const result = await send({ prompt: 'hi', backend: 'codex', model: 'test', effort: 'high' });
  expect(result.statusCode).toBe(202);
  const { id } = result.json();
  await until(() => turnsDone(t.store, id, 1));
  expect(t.store.listConversations(project.id)).toMatchObject([{ id, model: 'test', effort: 'high' }]);
  expect(t.store.listTurns(id)).toMatchObject([{ prompt: 'hi' }]);
});
