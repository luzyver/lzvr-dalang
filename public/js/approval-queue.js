import { toDate } from './format.js';

export const sources = {
  chat: { label: 'Chat', icon: 'message-square' },
  db: { label: 'Database', icon: 'database' },
  ssh: { label: 'SSH', icon: 'terminal' },
  workspace: { label: 'Valid Workspace', icon: 'shield-check' },
  clickup: { label: 'ClickUp', icon: 'circle-check' },
};

function describe(source, a, chatName) {
  switch (source) {
    case 'chat':
      return ['Send a message', chatName(a.to_conv), a.prompt];
    case 'db':
      return ['Write to database', [a.conn, a.database].filter(Boolean).join(' / '), a.sql];
    case 'ssh':
      return ['Run a command', a.host, a.command];
    case 'workspace':
      if (a.inbound) return ['Start a chat', a.project, a.prompt];
      if (a.tool === 'post_message') return ['Send a message', a.args.stream_id != null ? 'Stream ' + a.args.stream_id : 'Post message', a.args.body_md ?? a.args.message];
      return ['Change workspace', a.tool.replaceAll('_', ' '), a.who];
    case 'clickup':
      return a.action ? ['Change ClickUp', a.action.title, a.action.message || a.who]
        : ['Send a message', a.dest.to_user?.name || a.dest.channel, a.content];
  }
}

// Each provider owns its IDs. Inbound Workspace runs have a separate decision endpoint.
export function approvalQueue(groups, chatName) {
  return Object.entries(groups).flatMap(([source, items]) => items.map(a => {
    const [title, target, preview] = describe(source, a, chatName);
    const origin = a.from_conv || a.conv;
    return {
      key: `${a.inbound ? 'inbound' : source}:${a.id}`, source, a, title, target, preview,
      origin: origin && chatName(origin), time: toDate(a.at ?? a.created_at)?.getTime(),
      warning: !!(a.unsafe?.length || a.dangerous?.length || a.sudo || a.status === 'unknown'),
    };
  })).sort((left, right) => (right.time ?? 0) - (left.time ?? 0));
}

export function matchesApproval(row, source, query) {
  if (source && row.source !== source) return false;
  const term = query.trim().toLowerCase();
  return !term || [sources[row.source].label, row.title, row.target, row.preview, row.origin, row.a.who]
    .some(value => value?.toLowerCase().includes(term));
}
