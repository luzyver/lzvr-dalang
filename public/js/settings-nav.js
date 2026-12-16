// The account shortcuts keep their backend IDs but share one entry in the navigation.
const groups = [
  ['Personal', [
    ['appearance', 'Appearance', 'palette', 'theme light dark system color accent palette iris jade blencong'],
    ['device', 'This device', 'monitor', 'push notifications sign out session'],
  ]],
  ['Agents', [
    ['defaults', 'Model & effort', 'sliders-horizontal', 'defaults codex claude code reasoning'],
    ['subagents', 'Sub-agents', 'bot', 'subagents delegation limits approval levels'],
    ['review', 'Review & checks', 'shield-check', 'reviewer design detector impeccable automatic'],
    ['permissions', 'Commits & pushes', 'git-commit-horizontal', 'git permissions'],
  ]],
  ['Workspace', [
    ['memory', 'Project memory', 'brain', 'facts preferences'],
    ['skills', 'Custom skills', 'sparkles', 'instructions'],
    ['templates', 'PDF templates', 'file', 'docx word'],
    ['users', 'Users', 'users', 'email token people'],
  ]],
  ['Connections', [
    ['codex', 'Agent accounts', 'key-round', 'codex claude code login sign in'],
    ['git', 'Git & forges', 'git-branch', 'github gitlab identity ssh keys'],
    ['mcp', 'MCP', 'wrench', 'servers'],
  ]],
].map(([name, rows]) => ({
  name,
  items: rows.map(([id, title, icon, keywords]) => ({ id, title, icon, group: name, search: `${name} ${title} ${keywords}`.toLowerCase() })),
}));

export function settingsGroups(query = '', owner = false) {
  const words = query.toLowerCase().trim().split(/\s+/);
  const matches = (text) => words.every((word) => text.includes(word));
  // Keep one MCP entry until a provider-specific search can open its tab directly.
  const workspace = 'valid workspace oauth my automation rules streams id run dalang from workspace ' +
    'select all linked projects wildcard share query results sharing' +
    (owner ? ' dalang bot token' : '');
  return groups.map(({ name, items }) => ({
    name, items: items.flatMap((item) => {
      if (matches(item.search)) return [item];
      if (item.id !== 'mcp') return [];
      if (matches(item.search + ' clickup')) return [{ ...item, title: 'ClickUp', tab: 'clickup' }];
      if (matches(item.search + ' ' + workspace)) return [{ ...item, title: 'Valid Workspace', tab: 'valid.workspace' }];
      return [];
    }),
  })).filter((group) => group.items.length);
}

/** Each field has its own API. Never write an untouched default from a stale form. */
export function defaultChanges(saved, draft) {
  const changes = [];
  for (const backend of ['codex', 'claude']) {
    for (const field of ['model', 'effort']) {
      const value = draft[backend][field];
      if (value !== saved[backend][field]) changes.push({ backend, field, value });
    }
  }
  return changes;
}
