import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
vi.stubGlobal('innerWidth', 1440);
vi.stubGlobal('history', { replaceState() {} });
vi.stubGlobal('location', { pathname: '/', search: '' });

let store: any;
let inbox: any;
const today = new Date(2026, 11, 18, 0, 30);
const at = (day: number) => new Date(2026, 11, day, 23, 40).toISOString();
beforeAll(async () => {
  store = await import('../public/js/store.js' as string);
  inbox = await import('../public/js/inbox.js' as string);
});
beforeEach(() => {
  storage.clear();
  vi.stubGlobal('innerWidth', 1440);
  store.me.value = { id: 'rani', name: 'Rani' };
  store.projects.value = [{ id: 'a' }, { id: 'b' }];
  store.now.value = +today;
  store.convs.value = new Map([
    ['a', [{ id: 'recent', title: 'New code', last_at: today.toISOString() }, { id: 'old', last_at: at(14) },
      { id: 'yesterday', last_at: at(17) }, { id: 'early', last_at: at(12), status: 'running' }]],
    ['b', [{ id: 'agent', parent: 'recent', last_at: at(17) }, { id: 'other', last_at: at(17) }]],
  ]);
  store.openChat('agent');
});

describe('Project rail', () => {
  it('reveals a chat picked from the mobile workspace while keeping a desktop workspace docked', () => {
    store.ui.inspectorOpen.value = true;
    store.openChat('recent');
    expect(store.ui.inspectorOpen.value).toBe(true);
    vi.stubGlobal('innerWidth', 390);
    store.openChat('agent');
    expect(store.ui.inspectorOpen.value).toBe(false);
  });

  it('groups mobile shortcuts once and orders recent conversations by activity across projects', () => {
    store.pins.value = new Set(['old', 'other']);
    const { pinned, recent } = inbox.mobileInbox(null, 'all');
    const ids = (rows: any[]) => rows.map(row => row.conv.id);
    expect(ids(pinned)).toEqual(['other', 'old']);
    expect(ids(recent)).toEqual(['recent', 'yesterday', 'early']);
    expect(ids(inbox.mobileInbox('b', 'all').pinned)).toEqual(['other']);
    expect(ids(inbox.mobileInbox('a', 'running').recent)).toEqual(['early']);
  });

  it('counts agent approvals under the parent project and filters the mobile list and badges together', () => {
    store.seen.value = null;
    store.sshApprovals.value = [{ conv: 'agent' }];
    try {
      const a = inbox.mobileInbox('a', 'attention');
      expect(a.recent.map((x: any) => [x.conv.id, x.why])).toEqual([['recent', 'approval']]);
      expect([a.attention, a.running]).toEqual([1, 1]);
      expect(inbox.mobileInbox('b', 'all')).toMatchObject({ attention: 0, running: 0 });
    } finally { store.sshApprovals.value = []; }
  });

  it('shows recent chats across projects and keeps agent chats reachable through explicit searches', () => {
    store.projects.value = [{ id: 'a', name: 'Store' }, { id: 'b', name: 'Web' }];
    const ids = (terms: string[]) => inbox.paletteChats(terms, 3).map((item: any) => item.conv.id);
    expect(ids([])).toEqual(['recent', 'yesterday', 'other']);
    expect(ids(['web', 'new'])).toEqual(['agent', 'other']);
    expect(ids(['code', 'store'])).toEqual(['recent']);
  });

  it('uses letters for every project, including multi-word and short names', async () => {
    const { projectInitials } = await import('../public/js/format.js' as string);
    expect(['Dalang', 'Shop API', 'tv', 'X', '  my-app  ', 'École', '東京'].map(projectInitials))
      .toEqual(['DA', 'SA', 'TV', 'X', 'MA', 'ÉC', '東京']);
  });

  it('moves a project both ways without changing the current chat, selection or server list', () => {
    store.projects.value = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const ids = () => store.railProjects.value.map((p: any) => p.id);
    store.moveProject('a', 'c');
    expect(ids()).toEqual(['b', 'c', 'a']);
    expect(store.route.value.id).toBe('agent');
    expect(inbox.railProject.value.id).toBe('a');
    expect(store.projects.value.map((p: any) => p.id)).toEqual(['a', 'b', 'c']);
    store.moveProject('c', 'b');
    store.moveProject('gone', 'a');
    store.moveProject('b', 'gone');
    expect(ids()).toEqual(['c', 'b', 'a']);
  });

  it('keeps order per account across refreshes, skipping removed projects and appending new ones', () => {
    store.projects.value = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    store.moveProject('b', 'a');
    store.me.value = { id: 'another' };
    const ids = () => store.railProjects.value.map((p: any) => p.id);
    expect(ids()).toEqual(['a', 'b', 'c']);
    store.me.value = { id: 'rani' };
    store.projects.value = [{ id: 'new' }, { id: 'a' }, { id: 'b', name: 'Renamed' }];
    expect(ids()).toEqual(['b', 'a', 'new']);
    expect(store.railProjects.value[0].name).toBe('Renamed');
  });

  it('filters archived conversations by project or title, in rail order and newest first within a project', () => {
    store.projects.value = [{ id: 'a', name: 'Shop API' }, { id: 'b', name: 'Mobile' }];
    store.convs.value = new Map([
      ['a', [{ id: 'old', last_at: at(12) }, { id: 'api', title: 'Search products', last_at: at(13) },
        { id: 'active', title: 'Search reviews', last_at: today.toISOString() }]],
      ['b', [{ id: 'mobile', title: 'Search filters', last_at: at(15) }, { id: 'sub', parent: 'api', last_at: at(14) }]],
    ]);
    const groups = (q = '') => inbox.archiveGroups(q).map(({ project, rows }: any) => [project.id, rows.map((x: any) => x.conv.id)]);
    expect(groups()).toEqual([['a', ['api', 'old']], ['b', ['mobile']]]);
    expect(groups('  SHOP ')).toEqual([['a', ['api', 'old']]]);
    expect(groups('search')).toEqual([['a', ['api']], ['b', ['mobile']]]);
    expect(groups('new chat')).toEqual([['a', ['old']]]);
    expect(groups('reviews')).toEqual([]);
    expect(inbox.archiveGroups('products')[0].rows[0].agents).toMatchObject([{ id: 'sub' }]);
    store.moveProject('b', 'a');
    expect(groups().map((group: any) => group[0])).toEqual(['b', 'a']);
  });

  it.each([
    [901, 450, 450],
    [1024, 200, 320],
    [1079, 1300, 1079],
    [1280, 700, 700],
    [1281, 700, 521],
  ])('bounds inspector resizing at a viewport of %i px and a requested width of %i px', (viewport, requested, expected) => {
    vi.stubGlobal('innerWidth', viewport);
    store.setInspectorWidth(requested);
    expect(store.ui.inspectorWidth.value).toBe(expected);
    expect(storage.get('dalang-inspector-width')).toBe(String(expected));
  });

  it('follows the parent project but allows browsing without leaving the open agent', () => {
    expect(inbox.railProject.value.id).toBe('a');
    store.selectProject('b');
    expect(store.route.value.id).toBe('agent');
    expect(inbox.railProject.value.id).toBe('b');
    store.openChat('recent');
    expect(inbox.railProject.value.id).toBe('a');
    store.projects.value = [{ id: 'b' }];
    expect(inbox.railProject.value.id).toBe('b');
    store.projects.value = [];
    expect(inbox.railProject.value).toBeUndefined();
  });

  it('uses local days and includes pinned archive shortcuts without changing archive policy', () => {
    store.togglePin('recent');
    store.togglePin('old');
    const groups = (q = '') => inbox.projectGroups('a', q).map(([name, rows]: [string, any[]]) => [name, rows.map(x => x.conv.id)]);
    expect(groups()).toEqual([['Pinned', ['recent', 'old']], ['Yesterday', ['yesterday']], ['Earlier', ['early']]]);
    expect(inbox.chatLists.value.archived.map((x: any) => x.conv.id)).toEqual(['old']);
    expect(groups('  CODE ')).toEqual([['Pinned', ['recent']]]);
    expect(groups('missing')).toEqual([]);
    store.togglePin('recent');
    expect(groups()[1]).toEqual(['Today', ['recent']]);
    store.me.value = { id: 'another' };
    expect(store.pins.value.size).toBe(0);
    store.me.value = { id: 'rani' };
    expect([...store.pins.value]).toEqual(['old']);
  });

  it('opens workspace sections together and reveals shortcuts even on repeated requests', () => {
    store.toggleInspector(true, 'changes');
    store.toggleSection('agents', true);
    store.toggleSection('changes', false);
    expect(store.ui.sections.value.has('agents')).toBe(true);
    expect(store.ui.sections.value.has('changes')).toBe(false);
    store.toggleInspector(true, 'changes');
    store.toggleInspector(true, 'schedules');
    expect([...store.ui.sections.value]).toEqual(expect.arrayContaining(['changes', 'agents', 'schedules']));
    store.ui.review.value = 'diff';
    store.toggleInspector(true, 'agents');
    expect(store.ui.review.value).toBeNull();
    store.ui.review.value = 'diff';
    store.openChat('other');
    expect(store.ui.review.value).toBeNull();
  });

  it('keeps the project being browsed and the review when returning from Settings', () => {
    store.selectProject('b');
    store.ui.review.value = 'diff';
    store.openSettings();
    store.closeSettings();
    expect(store.route.value.id).toBe('agent');
    expect(inbox.railProject.value.id).toBe('b');
    expect(store.ui.review.value).toBe('diff');
  });
});
