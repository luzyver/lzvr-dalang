import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Dispatcher } from '../src/dispatcher.js';
import { reviewDiffDir } from '../src/reviewer.js';
import { Store } from '../src/store.js';
import { templateWorkDir } from '../src/templates.js';
import { turnsDone, until } from './helpers.js';

const FAKE_CLAUDE = [process.execPath, fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))];

function setup(env: Record<string, string> = {}, homeNames = ['a']) {
  const dir = mkdtempSync(join(tmpdir(), 'lzvr-claude-'));
  const store = new Store();
  const dispatcher = new Dispatcher(store, { homes: [], claudeHomes: homeNames.map((n) => join(dir, n)), claudeCommand: FAKE_CLAUDE, env });
  const conv = store.createConversation(store.createProject('p', dir).id, 'claude');
  return { store, dispatcher, conv };
}

describe('Dispatcher with the claude backend', () => {
  it.each(['empty', 'no-result'])('reports a clean exit without an answer as a failure (%s)', async (mode) => {
    const { store, dispatcher, conv } = setup({ FAKE_MODE: mode });
    store.enqueue(conv.id, 'hello', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.listTurns(conv.id)[0]?.status).toBe('failed');
    const events = store.eventsAfter(conv.id, 0);
    expect(events.some(e => e.type === 'turn.completed')).toBe(false);
    expect(events.find(e => e.type === 'turn.failed')?.payload).toMatch(/answer|reply/i);
    expect(store.getConversation(conv.id)?.status).toBe('failed');
  });

  it('shows a reply supplied only in the result even when usage is zero', async () => {
    const { store, dispatcher, conv } = setup({ FAKE_MODE: 'result-only' });
    store.enqueue(conv.id, 'hello', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const events = store.eventsAfter(conv.id, 0);
    expect(events.filter(e => e.type === 'item.completed').map(e => JSON.parse(e.payload).item))
      .toEqual([{ type: 'agent_message', text: 'Answer from result' }]);
    expect(store.listTurns(conv.id)[0]?.status).toBe('completed');
  });

  it('still switches accounts when a usage limit follows an early success', async () => {
    const { store, dispatcher, conv } = setup({ FAKE_MODE: 'early-limit', FAKE_LIMIT_HOMES: 'a' }, ['a', 'b']);
    store.enqueue(conv.id, 'hi', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const events = store.eventsAfter(conv.id, 0);
    expect(events.some(e => e.payload.includes('echo:hi|b'))).toBe(true);
    expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(1);
    expect(store.listTurns(conv.id)[0]?.status).toBe('completed');
  });

  it('passes the native window to Claude and keeps the session through compaction', async () => {
    const env = { FAKE_CONTEXT: JSON.stringify({ tokens: 90_000, window: 200_000 }) };
    const { store, dispatcher, conv } = setup(env);
    store.enqueue(conv.id, 'first', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.contextUsage(conv.id)).toEqual({ tokens: 90_000, window: 200_000 });
    expect(store.eventsAfter(conv.id, 0).some((e) => e.payload.includes('compact-window:100000'))).toBe(true);
    env.FAKE_CONTEXT = JSON.stringify({ tokens: 12_000, window: 200_000, compacted: true });
    store.enqueue(conv.id, 'second', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 2));
    expect(store.contextUsage(conv.id)).toEqual({ tokens: 12_000, window: 200_000 });
    expect(store.getConversation(conv.id)!.thread_id).toBe('sess-1');
    expect(store.eventsAfter(conv.id, 0).filter((e) => e.type === 'context.compacted')).toHaveLength(1);
  });

  it('sends a custom skill as its instructions, not as a prompt that starts with a slash', async () => {
    const { store, dispatcher, conv } = setup({});
    store.setCustomSkills([{ name: 'notes', description: '', content: 'Write notes.' }]);
    store.enqueue(conv.id, '/custom notes about x', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const events = store.eventsAfter(conv.id, 0);
    const echoed = events.find((e) => e.payload.includes('echo:'))!.payload;
    expect(echoed).toContain('Write notes.');
    expect(echoed).toContain('about x');
    expect(echoed).not.toContain('echo:/custom');
    expect(events.find((e) => e.type === 'user.prompt')!.payload).toContain('/custom notes about x'); // the chat shows what was typed
  });

  it('tells how to fill a mentioned template and lets Claude read its folder, in a request only', async () => {
    const { store, dispatcher, conv } = setup({});
    const file = join(tmpdir(), 'lzvr-templates', 'surat.docx');
    store.setTemplates([{ name: 'surat', description: '', file }]);
    store.enqueue(conv.id, 'buat @template:surat untuk PT A', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const echoed = () => store.eventsAfter(conv.id, 0).filter((e) => e.payload.includes('echo:')).at(-1)!.payload;
    const dir = JSON.stringify(`|--add-dir=${join(tmpdir(), 'lzvr-templates')}`).slice(1, -1);
    expect(echoed()).toContain('surat.docx');
    expect(echoed()).toContain('Convert the filled copy to PDF');
    expect(echoed()).toContain(dir);
    // The copy and the PDF are made in the chat's own folder outside the project, which Claude may write to.
    const work = JSON.stringify(`|--add-dir=${templateWorkDir(conv.id)}`).slice(1, -1);
    expect(echoed()).toContain(work);
    expect(existsSync(templateWorkDir(conv.id))).toBe(true);
    store.enqueue(conv.id, '[Reviewer] the request was: buat @template:surat untuk PT A', [], '', '', '', 'report');
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 2));
    expect(echoed()).not.toContain('Convert the filled copy to PDF');
    expect(echoed()).not.toContain(dir);
    // The turn that takes a report may still make a file for the person (an export from what a sub-agent found).
    expect(echoed()).toContain(work);
    expect(echoed()).toContain('Files for the person');
    // A custom skill may name the template: the mention is then in its instructions, not in what was typed.
    store.setCustomSkills([{ name: 'surat', description: '', content: 'Fill @template:surat from the input.' }]);
    store.enqueue(conv.id, '/custom surat untuk PT B', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 3));
    expect(echoed()).toContain('Convert the filled copy to PDF');
    expect(echoed()).toContain(dir);
  });

  it('keeps what was typed apart from a long custom skill for the reviewer', async () => {
    const { store, dispatcher, conv } = setup({});
    const content = `${'rule. '.repeat(3000)}LAST RULE`;
    store.setCustomSkills([{ name: 'notes', description: '', content }]);
    store.enqueue(conv.id, '/custom notes about x', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.getReview(conv.id)).toMatchObject({ request: '/custom notes about x', instructions: content });
  });

  it('preserves Claude environment settings when Dalang compaction is opted out', async () => {
    const env = { FAKE_CONTEXT: JSON.stringify({ tokens: 12_000 }), CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' };
    const { store, conv, dispatcher: original } = setup(env);
    const dispatcher = new Dispatcher(store, { homes: [], claudeHomes: original.claudeAccounts.homes, claudeCommand: FAKE_CLAUDE, contextCompactTokens: 0, env });
    store.enqueue(conv.id, 'task', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const payloads = store.eventsAfter(conv.id, 0).map((e) => e.payload).join('\n');
    expect(payloads).toContain('compact-window:250000');
    expect(payloads).not.toContain('When compacting context');
  });

  it('runs a turn through Claude Code and records the session', async () => {
    const { store, dispatcher, conv } = setup();
    store.enqueue(conv.id, 'hello', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.listTurns(conv.id)[0]).toMatchObject({ status: 'completed' });
    expect(store.getConversation(conv.id)!.thread_id).toBe('sess-1');
    const events = store.eventsAfter(conv.id, 0);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['thread.started', 'item.started', 'item.completed', 'turn.completed']));
    expect(events.some((e) => e.payload.includes('echo:hello|a'))).toBe(true);
  });

  it('appends the sub-agent limits to the system prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lzvr-claude-'));
    const store = new Store();
    const dispatcher = new Dispatcher(store, { homes: [], claudeHomes: [join(dir, 'a')], claudeCommand: FAKE_CLAUDE, mcpUrl: 'http://127.0.0.1:9876/mcp' });
    const conv = store.createConversation(store.createProject('p', dir).id, 'claude');
    store.enqueue(conv.id, 'hello', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.eventsAfter(conv.id, 0).some((e) => e.payload.includes('|system:Sub-agents (dalang MCP tools'))).toBe(true);
  });

  it("offers Dalang's skills: listed in the system prompt (a file, past Windows' command-line limit), their folder readable", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lzvr-claude-'));
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'charts'), { recursive: true });
    writeFileSync(join(skillsDir, 'charts', 'SKILL.md'), '---\nname: charts\ndescription: Draw charts\n---\nbody');
    const store = new Store();
    const filesDir = join(dir, 'chat-files'); // the state folder's, when Dalang runs: links outlive a restart
    const dispatcher = new Dispatcher(store, { homes: [], claudeHomes: [join(dir, 'a')], claudeCommand: FAKE_CLAUDE, skillsDir, filesDir });
    const conv = store.createConversation(store.createProject('p', dir).id, 'claude');
    store.enqueue(conv.id, 'hello', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    const texts = store.eventsAfter(conv.id, 0).map((e) => String(JSON.parse(e.payload).item?.text ?? ''));
    expect(texts.some((t) => t.includes('Check them FIRST') && t.includes('- charts (') && t.includes(`|--add-dir=${skillsDir}`))).toBe(true);
    // Files made for the person go in the chat's own folder outside the project, linked in the answer: told, and writable.
    expect(texts.some((t) => t.includes('Files for the person') && t.includes(`](${join(filesDir, conv.id)}/data.xlsx)`) && t.includes(`|--add-dir=${join(filesDir, conv.id)}`))).toBe(true);
    expect(dispatcher.filesDir(conv.id)).toBe(join(filesDir, conv.id));
    expect(existsSync(join(filesDir, conv.id))).toBe(true);
    expect(readdirSync(join(dir, 'a')).filter((f) => f.startsWith('dalang-'))).toEqual([]); // the guide file is gone after the turn
  });

  it('lets only a reviewer read its diff file, outside the folder', async () => {
    const { store, dispatcher, conv } = setup();
    const rev = store.createConversation(conv.project_id, 'claude', conv.id);
    store.setRole(rev.id, 'reviewer');
    for (const c of [conv, rev]) {
      store.enqueue(c.id, 'hi', []);
      dispatcher.kick(c.id);
      await until(() => turnsDone(store, c.id, 1));
    }
    const has = (id: string) => store.eventsAfter(id, 0).some((e) => e.payload.includes(JSON.stringify(`|--add-dir=${reviewDiffDir(id)}`).slice(1, -1)));
    expect(has(rev.id)).toBe(true);
    expect(has(conv.id)).toBe(false);
  });

  it('moves the same turn to the next Claude account at a usage limit', async () => {
    const { store, dispatcher, conv } = setup({ FAKE_LIMIT_HOMES: 'a' }, ['a', 'b']);
    store.enqueue(conv.id, 'hi', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.listTurns(conv.id)[0]).toMatchObject({ status: 'completed' });
    const types = store.eventsAfter(conv.id, 0).map((e) => e.type);
    expect(types).toContain('account.switched');
    // Blocked until the reset Claude Code reported (two hours on), not the default hour.
    const blockedUntil = dispatcher.claudeAccounts.list().find((a) => a.name === 'a')!.blockedUntil!;
    expect(blockedUntil - Date.now()).toBeGreaterThan(110 * 60_000);
    expect(blockedUntil - Date.now()).toBeLessThanOrEqual(2 * 3_600_000);
  });

  it('says so when no Claude account exists', async () => {
    const { store, dispatcher, conv } = setup({}, []);
    store.enqueue(conv.id, 'hi', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.listTurns(conv.id)[0]).toMatchObject({ status: 'failed' });
    expect(store.eventsAfter(conv.id, 0).some((e) => e.payload.includes('no Claude Code account'))).toBe(true);
  });

  it('skips a switched-off account and keeps the usage the CLI reported', async () => {
    const { store, dispatcher, conv } = setup({}, ['a', 'b']);
    expect(dispatcher.setEnabled('claude', 'a', false)).toBe(true);
    expect(dispatcher.setEnabled('claude', 'nope', false)).toBe(false);
    store.enqueue(conv.id, 'hi', []);
    dispatcher.kick(conv.id);
    await until(() => turnsDone(store, conv.id, 1));
    expect(store.eventsAfter(conv.id, 0).some((e) => e.payload.includes('echo:hi|b'))).toBe(true);
    expect(dispatcher.limitsFor('claude', 'b')?.windows).toEqual([{ label: '5h', usedPercent: 12.5, resetsAt: 2000000000 }]);
    expect(store.eventsAfter(conv.id, 0).some((e) => e.type === 'account.limits')).toBe(false); // not shown in the chat
    dispatcher.setEnabled('claude', 'a', true);
    dispatcher.loadDisabled(); // nothing saved as off any more
    expect(dispatcher.claudeAccounts.list().every((x) => x.enabled)).toBe(true);
  });
});
