import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('innerWidth', 1440);
vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
vi.stubGlobal('history', { replaceState() {} });
vi.stubGlobal('location', { pathname: '/', search: '' });

let store: any;
beforeAll(async () => {
  // @ts-expect-error The panel modules are plain JavaScript.
  store = await import('../public/js/store.js');
});

describe('Settings navigation', () => {
  beforeEach(() => {
    store.projects.value = [{ id: 'p' }];
    store.convs.value = new Map([['p', [{ id: 'a' }]]]);
    store.goHome();
  });

  it('keeps the original chat across account shortcuts and section changes', () => {
    store.openChat('a', 42);
    store.ui.sidebarOpen.value = store.ui.palette.value = true;
    store.openSettings('claude');
    expect(store.route.value).toMatchObject({ view: 'settings', section: 'claude' });
    expect(store.ui.sidebarOpen.value || store.ui.palette.value).toBe(false);
    store.openSettings('defaults');
    store.closeSettings();
    expect(store.route.value).toEqual({ view: 'chat', id: 'a', focusEvent: 42 });
  });

  it('returns home if the original chat disappeared', () => {
    store.openChat('a');
    store.openSettings();
    store.convs.value = new Map();
    store.closeSettings();
    expect(store.route.value).toEqual({ view: 'home' });
  });

  it('opens the requested MCP provider without losing the original view', () => {
    store.openChat('a');
    store.openSettings('mcp', 'valid.workspace');
    expect(store.route.value).toMatchObject({ section: 'mcp', tab: 'valid.workspace' });
    store.openSettings('mcp');
    expect(store.route.value.tab).toBe('valid.workspace');
    store.openSettings('mcp', 'clickup');
    expect(store.route.value.tab).toBe('clickup');
    store.closeSettings();
    expect(store.route.value.id).toBe('a');
  });

  it.each([['vw_', 'valid.workspace'], ['cu_', 'clickup']])('returns to the right MCP tab after %s sign-in', async (state, tab) => {
    // @ts-expect-error The panel modules are plain JavaScript.
    const { finishMcpSignIn } = await import('../public/js/clickup-connect.js');
    vi.stubGlobal('location', { pathname: '/', search: `?code=demo&state=${state}demo`, hash: '' });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }));
    await finishMcpSignIn();
    expect(store.route.value).toMatchObject({ view: 'settings', section: 'mcp', tab });
    store.closeSettings();
    store.openSettings('mcp');
    expect(store.route.value.tab).toBe('clickup');
  });

  it('keeps Settings open when polling removes the underlying chat', async () => {
    store.openChat('a');
    store.openSettings('review');
    vi.stubGlobal('fetch', async () => ({ status: 200, ok: true, json: async () => [] }));
    await store.loadProjects();
    expect(store.route.value).toEqual({ view: 'settings', section: 'review', previous: { view: 'home' } });
  });

  it('keeps onboarding from redirecting a standalone editor tab', () => {
    for (const view of ['code', 'sql']) {
      store.route.value = { view };
      store.openSettings('codex');
      expect(store.route.value.view).toBe(view);
    }
  });

  it('returns to a non-chat view and does not override subsequent navigation', () => {
    store.openView('schedules');
    store.openSettings('mcp');
    store.closeSettings();
    expect(store.route.value.view).toBe('schedules');
    store.openSettings('codex');
    store.openChat('a');
    store.closeSettings();
    expect(store.route.value.id).toBe('a');
  });
});

it('finds settings by group, keywords and provider without duplicate account entries', async () => {
  // @ts-expect-error The panel modules are plain JavaScript.
  const { settingsGroups } = await import('../public/js/settings-nav.js');
  const ids = (q: string) => settingsGroups(q).flatMap((g: any) => g.items.map((s: any) => s.id));
  expect(ids('  pDf ')).toEqual(['templates']);
  expect(ids('design detector')).toEqual(['review']);
  expect(ids('Claude')).toEqual(['defaults', 'codex']);
  expect(ids('Connections')).toEqual(['codex', 'git', 'mcp']);
  expect(ids('nonexistent')).toEqual([]);
  expect(ids('')).toHaveLength(13);
});

it('finds Workspace automation and restricts bot management results to the owner', async () => {
  // @ts-expect-error The panel modules are plain JavaScript.
  const { settingsGroups } = await import('../public/js/settings-nav.js');
  const results = (query: string, owner = false) => settingsGroups(query, owner).flatMap((g: any) => g.items);
  const workspace = { id: 'mcp', tab: 'valid.workspace', title: 'Valid Workspace' };
  for (const query of [
    'Valid Workspace', 'My automation rules', 'stream ID', 'Workspace OAuth',
    'Select all projects', 'All linked projects', 'All streams', 'wildcard rules', 'Share query results', 'query sharing',
  ]) {
    expect(results(query)).toMatchObject([workspace]);
  }
  expect(results('Dalang bot')).toEqual([]);
  expect(results('bot token', true)).toMatchObject([workspace]);
  expect(results('ClickUp')).toMatchObject([{ id: 'mcp', tab: 'clickup' }]);
  expect(results('MCP')).toMatchObject([{ id: 'mcp', title: 'MCP' }]);
});

it('finds settings by task and opens the matching account and Git tabs', async () => {
  // @ts-expect-error The panel modules are plain JavaScript.
  const { settingsGroups } = await import('../public/js/settings-nav.js');
  const matches = (query: string) => settingsGroups(query).flatMap((g: any) => g.items);
  expect(matches('Claude login')).toMatchObject([{ id: 'codex', target: 'claude' }]);
  expect(matches('agent accounts')[0].target).toBeUndefined();
  expect(matches('reviewer guide')[0].id).toBe('review');
  expect(matches('notifications')[0].id).toBe('device');
  expect(matches('remember preferences')[0].id).toBe('memory');
  expect(matches('template upload')[0].id).toBe('templates');
  expect(matches('commit author')[0]).toMatchObject({ id: 'git', tab: 'identity' });
  for (const tab of ['github', 'gitlab', 'ssh']) {
    expect(matches(tab)[0]).toMatchObject({ id: 'git', tab });
  }
});

it('sends only the changed model and effort with their own backends', async () => {
  // @ts-expect-error The panel modules are plain JavaScript.
  const { defaultChanges } = await import('../public/js/settings-nav.js');
  const saved = { codex: { model: 'a', effort: '' }, claude: { model: 'b', effort: 'high' } };
  expect(defaultChanges(saved, saved)).toEqual([]);
  expect(defaultChanges(saved, { codex: { model: '', effort: '' }, claude: { model: 'b', effort: 'low' } })).toEqual([
    { backend: 'codex', field: 'model', value: '' },
    { backend: 'claude', field: 'effort', value: 'low' },
  ]);
});
