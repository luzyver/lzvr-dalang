import { describe, expect, it } from 'vitest';
// @ts-expect-error The panel modules are plain JavaScript.
import { ThreadModel, groupTurns } from '../public/js/stream.js';
import { compactPayload } from '../src/event-view.js';

const event = (id: number, data: Record<string, unknown>) => ({ id, type: 'turn.selection', data });

describe('agent responses', () => {
  it('groups steps and intermediate messages without crossing prompts or losing search targets', () => {
    const thread = new ThreadModel();
    thread.apply([
      event(1, { current: { backend: 'codex' } }),
      { id: 2, type: 'user.prompt', timestamp: 1000, data: { text: 'first' } },
      { id: 3, type: 'item.completed', timestamp: 1500, data: { item: { type: 'agent_message', text: 'checking' } } },
      { id: 4, type: 'item.started', timestamp: 2000, data: { item: { type: 'command_execution', id: 'cmd' } } },
      { id: 5, type: 'item.completed', timestamp: 5000, data: { item: { type: 'command_execution', id: 'cmd', exit_code: 1 } } },
      { id: 6, type: 'item.completed', timestamp: 6000, data: { item: { type: 'agent_message', text: 'result' } } },
      { id: 7, type: 'turn.completed', timestamp: 6100, data: {} },
      event(8, { current: { backend: 'claude' } }),
      { id: 9, type: 'user.prompt', data: { text: 'second' } },
      { id: 10, type: 'turn.failed', data: { message: 'failed' } },
    ]);
    const turns = groupTurns(thread.blocks);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ prompt: { backend: 'codex' }, answer: { eventId: 6 },
      history: [{ eventId: 3 }, { kind: 'command', elapsed: 3000, exit: 1 }] });
    expect(turns[1]).toMatchObject({ prompt: { backend: 'claude' }, history: [], notes: [{ tone: 'err' }] });
  });

  it('refreshes the live plan on the panel only and clears it after the turn', () => {
    const thread = new ThreadModel();
    const data = { item: { type: 'todo_list', items: [{ text: 'test', completed: true }] } };
    const payload = JSON.stringify(data);
    expect(compactPayload('item.updated', payload)).toBeNull();
    expect(compactPayload('item.updated', payload, 'history')).toBe(payload);
    expect(compactPayload('item.updated', '{"item":{"type":"command_execution"}}', 'stream')).toBeNull();
    thread.apply([{ id: 1, type: 'item.updated', data }]);
    expect(thread.plan).toEqual(data.item.items);
    thread.apply([{ id: 2, type: 'turn.status', data: {} }]);
    expect(thread.plan).toEqual([]);
  });

  it('limits live output to the current command, without adding log snapshots to history', () => {
    const thread = new ThreadModel();
    const item = { id: 'one', type: 'command_execution', command: 'npm test' };
    const payload = JSON.stringify({ item: { ...item, aggregated_output: 'x'.repeat(5000) + 'end' } });
    expect(compactPayload('item.updated', payload, 'history')).toBeNull();
    const update = JSON.parse(compactPayload('item.updated', payload, 'stream')!);
    expect(update.item.aggregated_output).toHaveLength(1000);
    thread.apply([
      { id: 1, type: 'item.started', data: { item } },
      { id: 2, type: 'item.started', data: { item: { ...item, id: 'two', command: 'pwd' } } },
      { id: 3, type: 'item.updated', data: update },
    ]);
    expect(thread.live.detail).toBe('pwd');
    expect(thread.live.output).toBeUndefined();
    thread.apply([{ id: 4, type: 'item.completed', data: { item: { ...item, id: 'two', exit_code: 0 } } }]);
    expect(thread.live.output).toMatch(/end$/);
    thread.apply([{ id: 5, type: 'item.completed', data: { item } }]);
    expect(thread.live).toBeNull();
    expect(thread.blocks[0].items).toHaveLength(2);
  });
});

describe('selection changes in the chat thread', () => {
  it('shows native compaction as a continuation note and ignores context telemetry as a chat message', () => {
    const thread = new ThreadModel();
    thread.apply([{ id: 1, type: 'context.compacting', data: {} }]);
    expect(thread.live.label).toBe('Compacting context');
    thread.apply([{ id: 2, type: 'context.compacted', data: {} }, { id: 3, type: 'context.usage', data: { tokens: 12000 } }]);
    expect(thread.live).toBeNull();
    expect(thread.blocks).toMatchObject([{ type: 'note', text: 'Context compacted; continuing in the same session. Full history remains available.' }]);
  });

  it('shows the server-computed turn count instead of the cumulative session count on paged history', () => {
    const thread = new ThreadModel();
    const turnUsage = { input_tokens: 186561, output_tokens: 102, cached_input_tokens: 160256 };
    thread.apply([
      { id: 20, type: 'item.completed', data: { item: { type: 'agent_message', text: 'answer' } } },
      { id: 21, type: 'turn.completed', data: { usage: { input_tokens: 7871037, output_tokens: 37019 }, turn_usage: turnUsage } },
    ]);
    expect(thread.blocks[0].usage).toEqual(turnUsage);
  });

  it('shows both changes before the prompt without needing earlier history pages', () => {
    const thread = new ThreadModel();
    thread.apply([
      event(20, { previous: { backend: 'codex', model: 'gpt-small' }, current: { backend: 'claude', model: 'sonnet' } }),
      { id: 21, type: 'user.prompt', data: { text: 'Continue' } },
    ]);
    expect(thread.blocks).toMatchObject([
      { type: 'note', text: 'Agent changed: Codex → Claude Code · Model changed: gpt-small → sonnet', tone: 'dim' },
      { type: 'user', text: 'Continue' },
    ]);
  });

  it('keeps first and unchanged turns quiet and labels CLI defaults clearly', () => {
    const thread = new ThreadModel();
    thread.apply([
      event(1, { current: { backend: 'codex', model: '' } }),
      event(2, { previous: { backend: 'codex', model: '' }, current: { backend: 'codex', model: '' } }),
      event(3, { previous: { backend: 'codex', model: 'gpt-big' }, current: { backend: 'codex', model: '' } }),
      event(4, { previous: { backend: 'codex', model: '' }, current: { backend: 'claude', model: '' } }),
    ]);
    expect(thread.blocks).toMatchObject([
      { type: 'note', text: 'Model changed: gpt-big → Codex default' },
      { type: 'note', text: 'Agent changed: Codex → Claude Code' },
    ]);
  });

  it('shows a Codex MCP tool call with its server, tool, arguments and result', () => {
    const thread = new ThreadModel();
    const item = { id: 'm', type: 'mcp_tool_call', server: 'dalang', tool: 'db_query', arguments: { sql: 'select 1' }, result: { content: [{ type: 'text', text: 'one row' }] }, status: 'completed' };
    thread.apply([
      { id: 1, type: 'item.started', data: { item: { ...item, result: null, status: 'in_progress' } } },
    ]);
    expect(thread.live).toEqual({ label: 'Calling', detail: 'dalang · db_query' });
    thread.apply([
      { id: 2, type: 'item.completed', data: { item } },
      { id: 3, type: 'item.completed', data: { item: { ...item, result: null, error: { message: 'no such table' }, status: 'failed' } } },
      { id: 4, type: 'item.completed', data: { item: { type: 'web_search', query: 'codex hooks' } } },
    ]);
    expect(thread.blocks[0].items).toMatchObject([
      { kind: 'tool', tool: 'dalang · db_query', text: '{"sql":"select 1"}', failed: false, body: expect.stringMatching(/"sql": "select 1"[^]*one row/) },
      { kind: 'tool', failed: true, body: expect.stringContaining('Error: no such table') },
      { kind: 'tool', tool: 'Web search', text: 'codex hooks' },
    ]);
  });

  it('keeps the server, tool and arguments of a long MCP tool call the server cut', () => {
    const item = { id: 'm', type: 'mcp_tool_call', server: 'dalang', tool: 'db_query', arguments: { sql: 'select 1' }, result: { content: [{ type: 'text', text: 'r'.repeat(10_000) }] } };
    const cut = JSON.parse(compactPayload('item.completed', JSON.stringify({ type: 'item.completed', item }))!);
    expect(cut.item).toMatchObject({ server: 'dalang', tool: 'db_query', arguments: '{"sql":"select 1"}', cut: true });
    expect(cut.item.result).toBeUndefined();
    const thread = new ThreadModel();
    thread.apply([{ id: 1, type: 'item.completed', data: cut }]);
    expect(thread.blocks[0].items[0]).toMatchObject({ tool: 'dalang · db_query', text: '{"sql":"select 1"}', cut: true, body: '' });
  });

  it('keeps the query of a long web search and the items of a long plan the server cut', () => {
    const compact = (item: Record<string, unknown>) => JSON.parse(compactPayload('item.completed', JSON.stringify({ type: 'item.completed', item }))!);
    const items = Array.from({ length: 200 }, (_, i) => ({ text: `step ${i} ${'x'.repeat(40)}`, completed: i < 3 }));
    const thread = new ThreadModel();
    thread.apply([
      { id: 1, type: 'item.completed', data: compact({ id: 'w', type: 'web_search', query: 'q'.repeat(10_000) }) },
      { id: 2, type: 'item.completed', data: compact({ id: 't', type: 'todo_list', items }) },
    ]);
    const [search, plan] = thread.blocks[0].items;
    expect(search).toMatchObject({ tool: 'Web search' });
    expect(search.text).toHaveLength(2001);
    expect(plan).toMatchObject({ tool: 'Plan', text: '3/200 done' });
    expect(plan.body.split('\n')).toHaveLength(200);
  });

  it('leaves out the notice Codex gives about bypassed hook trust', () => {
    const thread = new ThreadModel();
    thread.apply([
      { id: 1, type: 'item.completed', data: { item: { type: 'error', message: '`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.' } } },
      { id: 2, type: 'item.completed', data: { item: { type: 'error', message: 'real failure' } } },
    ]);
    expect(thread.blocks).toMatchObject([{ type: 'note', text: 'real failure', tone: 'err' }]);
    expect(thread.blocks).toHaveLength(1);
  });
});
