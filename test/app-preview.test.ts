import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { type AddressInfo, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AppPreviews, programName, scanListeners } from '../src/app-preview.js';
import { confined, confinementProblem, findBrowser, webAddress } from '../src/preview-browser.js';
import { type Listener, PreviewProxy, route } from '../src/preview-proxy.js';
// @ts-expect-error the panel's modules have no types
import { edited, keyAction } from '../public/js/app-preview-input.js';
import { AUTH, until } from './helpers.js';
import { bearer, mkUser, setupApp } from './setup-app.js';

/** Previews exist on Linux only; the fake browser is started and ended the same way as the real one. */
const linux = process.platform === 'linux';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const FAKE_BROWSER = fileURLToPath(new URL('./fake-browser.mjs', import.meta.url));
const local = (port: number): Listener => ({ port, address: '127.0.0.1', program: 'vite', cwd: '/' });

/** An app as an agent would start it: it answers with what it was asked. */
async function startApp() {
  const server = http.createServer((req, res) => {
    const body: Buffer[] = [];
    req.on('data', (c) => body.push(c)).on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(body).toString() }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });
  return { server, port: (server.address() as AddressInfo).port };
}

/** The panel with previews on (a fake browser), one chat, and the apps "running" in its folder. */
async function setup(opts: { env?: Record<string, string>; unseenMs?: number; idleMs?: number } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'lzvr-preview-'));
  const log = join(base, 'log');
  const dir = join(base, 'previews');
  const running: Listener[] = [];
  const scanned: string[] = [];
  const previews = new AppPreviews({
    dir, cacheMs: 0, unseenMs: opts.unseenMs, idleMs: opts.idleMs, scan: async (folder) => { scanned.push(folder); return running; },
    browser: { command: () => [process.execPath, FAKE_BROWSER, log], env: opts.env },
  });
  const t = setupApp({}, { previews });
  await t.app.ready();
  cleanup.push(() => t.app.close());
  const project = (await t.app.inject({ method: 'POST', url: '/api/projects', headers: AUTH, payload: { name: 'p', path: join(t.root, 'proj') } })).json();
  const chat = async () => (await t.app.inject({ method: 'POST', url: `/api/projects/${project.id}/conversations`, headers: AUTH, payload: {} })).json().id as string;
  const conv = await chat();
  const at = (id = conv) => `/api/conversations/${id}/previews`;
  const ask = (payload: object, headers: Record<string, string> = AUTH, id = conv) => t.app.inject({ method: 'POST', url: at(id), headers, payload });
  /** Opens the socket as the panel does, and collects what it gets. */
  const show = async (payload: object = { port: 5173 }, o: { headers?: Record<string, string>; id?: string; size?: object | null } = {}) => {
    const r = await ask(payload, o.headers, o.id);
    expect(r.statusCode, r.body).toBe(200);
    const pictures: string[] = [];
    const got: any[] = [];
    const end: { code?: number; reason?: string } = {};
    const ws = await t.app.injectWS(`/api/terminals/socket?ticket=${r.json().ticket}`, {}, { onInit: (s: WebSocket) => {
      s.on('message', (d, binary) => { if (binary) pictures.push(String(d)); else got.push(JSON.parse(String(d))); });
      s.on('close', (code, reason) => { end.code = code; end.reason = String(reason); });
    } });
    cleanup.push(() => ws.terminate());
    const send = (m: object) => ws.send(JSON.stringify(m));
    if (o.size !== null) send({ t: 'size', w: 900, h: 600, d: 1, m: false, z: 'Asia/Jakarta', new: true, ...o.size });
    return { ws, send, pictures, got, end };
  };
  const commands = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: any; sessionId?: string }) : []);
  const called = (method: string) => commands().filter((c) => c.method === method).map((c) => c.params);
  const visits = () => called('Page.navigate').map((p) => p.url);
  return { ...t, previews, project, conv, chat, at, ask, show, running, scanned, commands, called, visits, dir };
}

it('is off on a machine that cannot run it', async () => {
  const t = setupApp();
  cleanup.push(() => t.app.close());
  expect((await t.app.inject({ url: '/api/me', headers: AUTH })).json()).toEqual({ name: 'owner', main: true });
  expect((await t.app.inject({ url: '/api/conversations/x/previews', headers: AUTH })).statusCode).toBe(404);
});

describe.runIf(linux)('opening an app that runs in a chat', () => {
  it('lists the apps of the chat folder', async () => {
    const s = await setup();
    s.running.push({ ...local(5173), cwd: join(realpathSync(s.root), 'proj', 'web') });
    const r = await s.app.inject({ url: s.at(), headers: AUTH });
    expect(r.json()).toEqual({ apps: [{ port: 5173, program: 'vite', folder: 'web' }] });
    expect(s.scanned).toEqual([realpathSync(join(s.root, 'proj'))]);
    expect((await s.app.inject({ url: '/api/me', headers: AUTH })).json()).toEqual({ name: 'owner', main: true, preview: true });
  });

  it('shows the page and passes on what the person does', async () => {
    const s = await setup();
    const p = await s.show({ port: 5173, path: '/e-office/?a=1#top' });
    await until(() => p.got.some((m) => m.t === 'state' && m.url.includes('e-office')) && p.pictures.length > 0);
    expect(s.visits()).toEqual(['http://localhost:5173/e-office/?a=1#top']);
    expect(p.got.findLast((m) => m.t === 'state')).toEqual({ t: 'state', url: 'http://localhost:5173/e-office/?a=1#top', title: 'Page', loading: false, back: false, forward: false, tabs: 1 });
    expect(p.pictures[0]).toMatch(/^picture \d$/);
    expect(s.called('Emulation.setDeviceMetricsOverride')).toEqual([{ width: 900, height: 600, deviceScaleFactor: 0, mobile: false }]);
    expect(s.called('Emulation.setTimezoneOverride')).toEqual([{ timezoneId: 'Asia/Jakarta' }]);
    expect(s.called('Page.screencastFrameAck')).toEqual([]); // Chromium waits until the panel has drawn it
    p.send({ t: 'seen' });
    p.send({ t: 'press', x: 10, y: 20, button: 0, held: 1, clicks: 2, mod: 8 });
    p.send({ t: 'key', down: true, key: 'a', code: 'KeyA', vk: 65, mod: 0, text: 'a' });
    p.send({ t: 'text', text: 'pick' });
    p.send({ t: 'copy' });
    await until(() => p.got.some((m) => m.t === 'copied') && p.got.some((m) => m.t === 'pick'));
    expect(s.called('Page.screencastFrameAck')).toHaveLength(1);
    expect(s.called('Input.dispatchMouseEvent')).toEqual([{ type: 'mousePressed', x: 10, y: 20, modifiers: 8, button: 'left', buttons: 1, clickCount: 2 }]);
    expect(s.called('Input.dispatchKeyEvent')[0]).toMatchObject({ type: 'keyDown', key: 'a', text: 'a', windowsVirtualKeyCode: 65 });
    expect(p.got.find((m) => m.t === 'pick')).toMatchObject({ kind: 'select', x: 5, y: 14 }); // placed from the last click
    p.send({ t: 'picked', value: 'x"); evil("' });
    await until(() => s.called('Runtime.evaluate').length > 1);
    expect(s.called('Runtime.evaluate').at(-1)).toEqual({ expression: 'dalangPicked("x\\"); evil(\\"")', contextId: 7 });
  });

  it('shows the dialogs and tabs a page opens', async () => {
    const s = await setup();
    const p = await s.show();
    await until(() => p.got.some((m) => m.t === 'state' && m.url.includes('5173')));
    p.send({ t: 'text', text: 'confirm' });
    await until(() => p.got.some((m) => m.t === 'dialog' && m.kind));
    expect(p.got.findLast((m) => m.t === 'dialog')).toEqual({ t: 'dialog', kind: 'confirm', message: 'Sure?', value: '' });
    p.send({ t: 'dialog', ok: true });
    p.send({ t: 'text', text: 'popup' });
    await until(() => p.got.at(-1)?.tabs === 2);
    expect(s.called('Page.handleJavaScriptDialog')).toEqual([{ accept: true, promptText: '' }]);
    p.send({ t: 'go', to: 'close' });
    await until(() => p.got.some((m, i) => m.tabs === 1 && p.got.slice(0, i).some((x) => x.tabs === 2)));
  });

  it('goes on passing the mouse when a tab closes in the middle of a move', async () => {
    const s = await setup();
    const p = await s.show();
    await until(() => p.pictures.length > 0);
    p.send({ t: 'text', text: 'popup' });
    await until(() => p.got.at(-1)?.tabs === 2);
    p.send({ t: 'move', x: 666, y: 1, held: 0, mod: 0 });
    p.send({ t: 'move', x: 5, y: 6, held: 0, mod: 0 });
    const moves = () => s.commands().filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => [c.sessionId, c.params.x]);
    await until(() => moves().length === 2);
    p.send({ t: 'move', x: 7, y: 8, held: 0, mod: 0 });
    await until(() => moves().length === 3);
    expect(moves()).toEqual([['s2', 666], ['s1', 5], ['s1', 7]]);
  });

  it('ignores messages it does not know', async () => {
    const s = await setup();
    const p = await s.show({ port: 5173 }, { size: null });
    for (const m of ['{', 'null', '[]', '1', '{"t":"press"}', '{"t":"seen"}']) p.ws.send(m); // before anything runs
    p.send({ t: 'size', w: 'x', h: 1e9, d: null, z: 5 });
    await until(() => p.pictures.length > 0);
    expect(s.called('Emulation.setDeviceMetricsOverride')[0]).toMatchObject({ width: 1280, height: 2400 });
    for (const m of ['{', 'null', '{}', '{"t":"touch","k":"start","points":[null,5]}', '{"t":"touch","k":"x","points":[]}', '{"t":"go","to":"url","url":"file:///etc/passwd"}', '{"t":"picked","value":1}']) p.ws.send(m);
    p.send({ t: 'text', text: 'junk' });
    p.send({ t: 'copy' });
    await until(() => p.got.some((m) => m.t === 'copied'));
    expect(p.got.find((m) => m.t === 'notice')?.text).toBe('That is not an address of a web page.');
    expect(s.visits()).toEqual(['http://localhost:5173/']);
  });

  it('refuses a path that is not one, and says when a port is unusable', async () => {
    const s = await setup();
    expect((await s.ask({ port: 5173, path: 'evil.test/' })).statusCode).toBe(400);
    expect((await s.ask({ port: 0 })).statusCode).toBe(400);
    expect((await s.ask({ port: 5173 }, AUTH, 'nope')).statusCode).toBe(404);
  });
});

describe.runIf(linux)('the browser of a preview', () => {
  it('goes on where it was when the panel reloads, and opens the page asked for in a new tab', async () => {
    const s = await setup();
    const first = await s.show();
    await until(() => first.pictures.length > 0);
    first.ws.terminate();
    const second = await s.show({ port: 5173, path: '/x' }, { size: { new: false } });
    await until(() => second.pictures.length > 0);
    expect(s.visits()).toEqual(['http://localhost:5173/']);
    const third = await s.show({ port: 5174, path: '/y' });
    await until(() => s.visits().length === 2 && second.end.code !== undefined);
    expect(second.end).toEqual({ code: 4409, reason: 'This preview was opened in another tab.' });
    expect(s.visits()[1]).toBe('http://localhost:5174/y');
    expect(third.end.code).toBeUndefined();
    expect(s.previews.size).toBe(1);
  });

  it('ends when nobody uses it', async () => {
    const s = await setup({ idleMs: 400 });
    const p = await s.show();
    await until(() => p.end.code !== undefined);
    expect(p.end).toEqual({ code: 4404, reason: 'Closed because nobody used it for a while.' });
    expect(s.previews.size).toBe(0);
  });

  it('gives the real reason when it ends while it is still starting', async () => {
    const s = await setup();
    const p = await s.show();
    await until(() => s.previews.size === 1);
    s.previews.close();
    await until(() => p.end.code !== undefined);
    expect(p.end).toEqual({ code: 4404, reason: 'Dalang is restarting. Open the preview again in a moment.' });
  });

  it('ends when nobody looks at it, and leaves nothing behind', async () => {
    const s = await setup({ unseenMs: 50 });
    const p = await s.show();
    await until(() => p.pictures.length > 0);
    expect(readdirSync(s.dir)).toHaveLength(1);
    p.ws.terminate();
    await until(() => s.previews.size === 0 && readdirSync(s.dir).length === 0);
  });

  it('says so when it stops or cannot start', async () => {
    const s = await setup();
    const p = await s.show();
    await until(() => p.pictures.length > 0);
    p.send({ t: 'text', text: 'die' });
    await until(() => p.end.code !== undefined);
    expect(p.end).toEqual({ code: 4404, reason: 'The preview browser stopped. Open the preview again.' });
    const broken = await setup({ env: { FAKE_BROWSER: 'broken' } });
    const q = await broken.show();
    await until(() => q.end.code !== undefined);
    expect(q.end).toEqual({ code: 4404, reason: 'The preview browser could not start.' });
    expect(broken.previews.size).toBe(0);
  });

  it('is one of a few: an unseen one makes room, a used one does not', async () => {
    const s = await setup();
    const open: Awaited<ReturnType<typeof s.show>>[] = [];
    for (let i = 0; i < 4; i++) open.push(await s.show({ port: 5173 }, { id: await s.chat() }));
    await until(() => open.every((p) => p.pictures.length > 0));
    const fifth = await s.show();
    await until(() => fifth.end.code !== undefined);
    expect(fifth.end.code).toBe(4429);
    open[0]!.ws.terminate();
    await new Promise((r) => setTimeout(r, 50));
    const again = await s.show();
    await until(() => again.pictures.length > 0);
    expect(s.previews.size).toBe(4);
  });

  it('ends with its chat', async () => {
    const s = await setup();
    const p = await s.show();
    await until(() => p.pictures.length > 0);
    expect((await s.app.inject({ method: 'DELETE', url: `/api/conversations/${s.conv}`, headers: AUTH })).statusCode).toBeLessThan(300);
    await until(() => p.end.code !== undefined);
    expect(p.end.reason).toBe('The chat was deleted.');
  });
});

describe.runIf(linux)('who may open a preview', () => {
  it('needs access to the project, and loses the page with it', async () => {
    const s = await setup();
    const budi = await mkUser(s, 'budi');
    const mine = await s.show();
    const theirs = await s.show({ port: 5173 }, { headers: bearer(budi.token) });
    await until(() => mine.pictures.length > 0 && theirs.pictures.length > 0);
    expect(s.previews.size).toBe(2); // each person has a browser of their own
    const ticket = (await s.ask({ port: 5173 }, bearer(budi.token))).json().ticket;
    const r = await s.app.inject({ method: 'PATCH', url: `/api/projects/${s.project.id}`, headers: AUTH, payload: { access: 'owner' } });
    expect(r.statusCode, r.body).toBe(200);
    await until(() => theirs.end.code !== undefined);
    expect(mine.end.code).toBeUndefined();
    await expect(s.app.injectWS(`/api/terminals/socket?ticket=${ticket}`)).rejects.toThrow('401');
    expect((await s.ask({ port: 5173 }, bearer(budi.token))).statusCode).toBe(404);
    expect((await s.app.inject({ url: s.at(), headers: bearer(budi.token) })).statusCode).toBe(404);
    expect((await s.app.inject({ url: s.at() })).statusCode).toBe(401);
  });

  it('takes a ticket once', async () => {
    const s = await setup();
    const url = `/api/terminals/socket?ticket=${(await s.ask({ port: 5173 })).json().ticket}`;
    (await s.app.injectWS(url)).terminate();
    await expect(s.app.injectWS(url)).rejects.toThrow();
  });
});

describe('what a preview can reach', () => {
  const apps = async () => [local(5173), { ...local(3000), address: '::1' }];
  const dns = (...addresses: string[]) => (async () => addresses.map((address) => ({ address, family: 4 }))) as any;

  it('reaches the apps of the chat and the public internet only', async () => {
    expect(await route('localhost', 5173, apps)).toEqual({ host: '127.0.0.1', port: 5173 });
    expect(await route('app.localhost', 3000, apps)).toEqual({ host: '::1', port: 3000 });
    expect(await route('example.com', 443, apps, dns('93.184.215.14'))).toEqual({ host: '93.184.215.14', port: 443 });
    // An address of this machine leads to a chat's app or nowhere, however it is written.
    for (const [host, ...ip] of [['127.0.0.1', '127.0.0.1'], ['0.0.0.0', '0.0.0.0'], ['[::1]', '::1'], ['rebind.test', '127.0.0.1'], ['mixed.test', '93.184.215.14', '127.0.0.1']] as string[][]) {
      expect(await route(host!, 5173, apps, dns(...ip)), host).toEqual({ host: '127.0.0.1', port: 5173 });
      await expect(route(host!, 9876, apps, dns(...ip)), host).rejects.toThrow('listens on port 9876');
    }
    for (const ip of ['10.1.2.3', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
      await expect(route('inside.test', 80, apps, dns(ip)), ip).rejects.toThrow('internal network');
    }
    await expect(route('nope.test', 80, apps, (async () => { throw new Error('ENOTFOUND'); }) as any)).rejects.toThrow('was not found');
  });

  it('passes requests and sockets on, and explains what it refuses', async () => {
    const app = await startApp();
    const proxy = new PreviewProxy(async () => [local(app.port)]);
    const port = await proxy.listen();
    cleanup.push(() => proxy.close());
    const ask = (path: string, opts: http.RequestOptions = {}, body?: string) => new Promise<{ status: number; body: string }>((done, fail) => {
      http.request({ host: '127.0.0.1', port, path, agent: false, ...opts }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; }).on('end', () => done({ status: res.statusCode!, body: text }));
      }).on('error', fail).end(body);
    });
    const r = await ask(`http://localhost:${app.port}/a?b=1`, { method: 'POST', headers: { host: `localhost:${app.port}`, 'proxy-connection': 'keep-alive', cookie: 'x=1' } }, 'hi');
    expect(JSON.parse(r.body)).toMatchObject({ method: 'POST', url: '/a?b=1', body: 'hi', headers: { host: `localhost:${app.port}`, cookie: 'x=1' } });
    expect(JSON.parse(r.body).headers).not.toHaveProperty('proxy-connection');
    const refused = await ask('http://localhost:1/');
    expect(refused.status).toBe(502);
    expect(refused.body).toContain('listens on port 1.');
    expect((await ask('/direct')).status).toBe(502);

    const tunnel = (to: string) => new Promise<string>((done, fail) => {
      let text = '';
      const c = connect(port, '127.0.0.1', () => c.write(`CONNECT ${to} HTTP/1.1\r\nhost: ${to}\r\n\r\n`)).on('error', fail);
      c.on('data', (d) => { if (!text) c.write('GET /ws HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n'); text += d; }).on('close', () => done(text));
    });
    expect(await tunnel(`localhost:${app.port}`)).toMatch(/^HTTP\/1.1 200 [^]*"url":"\/ws"/);
    expect(await tunnel('localhost:9')).toMatch(/^HTTP\/1.1 403 /);
  });

  it('opens only web addresses', () => {
    const from = 'http://localhost:5173/a/b';
    expect(webAddress('/x', from)).toBe('http://localhost:5173/x');
    expect(webAddress('localhost:3000/y', from)).toBe('http://localhost:3000/y');
    expect(webAddress('example.com', from)).toBe('http://example.com/');
    expect(webAddress('https://example.com/a', from)).toBe('https://example.com/a');
    for (const bad of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'chrome://version', 'data:text/html,x', 'http://']) expect(webAddress(bad, from), bad).toBeNull();
  });
});

describe('the keyboard', () => {
  const press = (key: string, more: object = {}) => ({ key, code: `Key${key}`, keyCode: 65, location: 0, repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...more }) as unknown as KeyboardEvent;
  const what = (key: string, more: object = {}, mac = false) => { const a = keyAction(press(key, more), mac) as any; return a && (a.here ?? [a.key.mod, a.key.text]); };

  it('gives the page its keys and keeps those of the tab', () => {
    expect(what('a')).toEqual([0, 'a']);
    expect(what('A', { shiftKey: true })).toEqual([8, 'A']);
    expect(what('Enter')).toEqual([0, '\r']);
    expect(what('ArrowLeft')).toEqual([0, undefined]);
    expect(what('a', { ctrlKey: true })).toEqual([2, undefined]);
    expect(what('c', { ctrlKey: true })).toBe('copy');
    expect(what('x', { ctrlKey: true })).toBe('cut');
    expect(what('v', { ctrlKey: true })).toBeNull(); // the paste comes as one
    expect(what('r', { ctrlKey: true })).toBe('reload');
    expect(what('F6')).toBe('leave');
    expect(what('F12')).toBe('browser');
    expect(what('ArrowLeft', { altKey: true })).toBe('back');
    expect(what('é', { isComposing: true })).toBeNull();
    expect(what('Unidentified', { keyCode: 229 })).toBeNull();
    // AltGr and the Mac's Option write characters; Cmd is Ctrl on the server.
    expect(what('@', { altKey: true, ctrlKey: true, getModifierState: (k: string) => k === 'AltGraph' })).toEqual([0, '@']);
    expect(what('å', { altKey: true }, true)).toEqual([0, 'å']);
    expect(what('a', { metaKey: true }, true)).toEqual([2, undefined]);
    expect(what('c', { metaKey: true }, true)).toBe('copy');
    expect(what('ArrowLeft', { altKey: true }, true)).toEqual([1, undefined]);
  });

  it('turns what a phone changes into deletes and text', () => {
    expect(edited('ab', 'abc')).toEqual({ back: 0, text: 'c' });
    expect(edited('ab teh', 'ab the ')).toEqual({ back: 2, text: 'he ' });
    expect(edited('ab', 'a')).toEqual({ back: 1, text: '' });
    expect(edited('a👍', 'a')).toEqual({ back: 1, text: '' });
  });
});

it('names the program without its arguments, which may hold a password', () => {
  expect(programName(['node', '/x/node_modules/.bin/vite', '--mode', 'dev'])).toBe('vite');
  expect(programName(['/usr/bin/python3', '-m', 'http.server', '8000'])).toBe('http.server');
  expect(programName(['node', '--enable-source-maps', '/x/dist/main'])).toBe('main');
  expect(programName(['/usr/bin/postgres', '-D', '/x'])).toBe('postgres');
  expect(programName(['next-server (v15.1.0)'])).toBe('next-server (v15.1.0)');
  expect(programName([])).toBe('');
});

describe.runIf(linux)('finding the apps of a folder', () => {
  it('sees only what listens from inside it', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lzvr-listen-')));
    const script = join(base, 'serve.cjs');
    writeFileSync(script, "const s = require('node:http').createServer((q, r) => r.end('ok')); s.listen(0, process.argv[2], () => console.log(s.address().port));");
    const start = async (cwd: string, address: string) => {
      mkdirSync(cwd, { recursive: true });
      const child: ChildProcess = spawn('sh', ['-c', `"${process.execPath}" "${script}" ${address} & wait`], { cwd, detached: true });
      cleanup.push(() => { try { process.kill(-child.pid!); } catch { /* gone */ } });
      let out = '';
      child.stdout!.on('data', (d) => { out += d; });
      await until(() => out.includes('\n'));
      return Number(out);
    };
    const mine = await start(join(base, 'proj', 'web'), '0.0.0.0');
    const root = await start(join(base, 'proj'), '127.0.0.1');
    await start(join(base, 'proj-2'), '127.0.0.1'); // a sibling whose name starts the same
    const found = await scanListeners(join(base, 'proj'));
    expect(found.sort((a, b) => a.cwd.length - b.cwd.length)).toEqual([
      { port: root, address: '127.0.0.1', program: 'serve.cjs', cwd: join(base, 'proj') },
      { port: mine, address: '127.0.0.1', program: 'serve.cjs', cwd: join(base, 'proj', 'web') },
    ]);
  });

  it('never offers Dalang itself', async () => {
    const { port } = await startApp();
    expect((await scanListeners(process.cwd())).map((l) => l.port)).not.toContain(port);
  });
});

// With the real browser and sandbox, where this machine has them (PREVIEW_TEST_LIBS: folders with libraries it lacks).
const browser = findBrowser();
const libs = process.env.PREVIEW_TEST_LIBS?.split(':') ?? [];
const problem = browser ? await confinementProblem() : 'no browser';
const starts = !problem && await new Promise<boolean>((done) => {
  spawn(browser!, ['--version'], { env: { LD_LIBRARY_PATH: libs.join(':') }, stdio: 'ignore' }).on('exit', (c) => done(c === 0)).on('error', () => done(false));
});

it.runIf(!problem)('confines what it starts', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'lzvr-confine-'));
  const outside = mkdtempSync(join(tmpdir(), 'lzvr-secret-'));
  writeFileSync(join(outside, 'key'), 'secret');
  const [open, shut] = [await startApp(), await startApp()];
  const unix = createServer((c) => c.end());
  await new Promise<void>((r) => unix.listen(join(outside, 'socket'), r));
  cleanup.push(() => unix.close());
  const code = `
import json, os, socket, sys
def works(f):
    try: f(); return True
    except OSError: return False
def reach(port): socket.create_connection(('127.0.0.1', port), 3).close()
def quick(port): socket.socket().sendto(b'x', 0x20000000, ('127.0.0.1', port))
def pair(kind):
    for s in socket.socketpair(socket.AF_UNIX, kind): s.close()
def owned():
    import fcntl
    a, b = socket.socketpair()
    fcntl.fcntl(a, fcntl.F_SETOWN, ${process.pid})
key, listening = ${JSON.stringify(join(outside, 'key'))}, ${JSON.stringify(join(outside, 'socket'))}
print(json.dumps({name: works(f) for name, f in {
  'write its folder': lambda: open(${JSON.stringify(join(profile, 'x'))}, 'w').close(),
  'reach the proxy': lambda: reach(${open.port}),
  'a socket pair': lambda: pair(socket.SOCK_STREAM),
  'reach another port': lambda: reach(${shut.port}),
  'reach it with fast open': lambda: quick(${shut.port}),
  'MPTCP': lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM, 262),
  'bind': lambda: socket.socket().bind(('127.0.0.1', 0)),
  'listen': lambda: socket.socket().listen(),
  'UDP': lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b'x', ('127.0.0.1', 9)),
  'a UNIX socket': lambda: socket.socket(socket.AF_UNIX).connect(listening),
  'a datagram pair': lambda: pair(socket.SOCK_DGRAM),
  'signal': lambda: os.kill(${process.pid}, 0),
  'signal by file': owned,
  'read a file': lambda: open(key).close(),
  'chmod a file': lambda: os.chmod(key, 0o600),
  'touch a file': lambda: os.utime(key),
  'list the project': lambda: os.listdir(${JSON.stringify(process.cwd())}),
  'read an environment': lambda: open('/proc/${process.pid}/environ').close(),
}.items()}))`;
  const run = async ([python, ...args]: string[]) => {
    const child = spawn(python!, [...args, '-I', '-c', code], { cwd: profile });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    await new Promise((r) => child.on('close', r));
    try { return JSON.parse(out) as Record<string, boolean>; } catch { throw new Error(out); }
  };
  const [free, held] = [await run(['/usr/bin/python3']), await run(confined('/usr/bin/python3').command(open.port, profile))];
  const allowed = (r: Record<string, boolean>) => Object.keys(r).filter((k) => r[k]);
  expect(allowed(held)).toEqual(['write its folder', 'reach the proxy', 'a socket pair']);
  // The same things work outside the sandbox, so it is the sandbox that refuses them. (A machine may lack the first two.)
  expect(Object.keys(free).filter((k) => !free[k] && !['MPTCP', 'reach it with fast open'].includes(k))).toEqual([]);
});

it.runIf(starts)('works with a real browser', async () => {
  const page = `<!doctype html><title>First</title><input id="i" style="position:absolute;left:10px;top:10px;width:200px;height:30px">
    <select id="s" style="position:absolute;left:10px;top:60px;width:200px;height:30px"><option>a<option>b</select>
    <script>addEventListener('change', (e) => { document.title = e.target.id + '=' + e.target.value; }); setTimeout(() => { document.title = 'Ready ' + innerWidth; });</script>`;
  const server = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(page); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  const previews = new AppPreviews({ dir: join(mkdtempSync(join(tmpdir(), 'lzvr-real-')), 'p'), browser: confined(browser!, libs), scan: async () => [local(port)] });
  const t = setupApp({}, { previews });
  await t.app.ready();
  cleanup.push(() => t.app.close());
  const project = (await t.app.inject({ method: 'POST', url: '/api/projects', headers: AUTH, payload: { name: 'p', path: join(t.root, 'proj') } })).json();
  const conv = (await t.app.inject({ method: 'POST', url: `/api/projects/${project.id}/conversations`, headers: AUTH, payload: {} })).json();
  const { ticket } = (await t.app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/previews`, headers: AUTH, payload: { port } })).json();
  const got: any[] = [];
  let picture: Buffer | undefined;
  const ws = await t.app.injectWS(`/api/terminals/socket?ticket=${ticket}`);
  const send = (m: object) => ws.send(JSON.stringify(m));
  ws.on('message', (d, binary) => { if (binary) { picture = d as Buffer; send({ t: 'seen' }); } else got.push(JSON.parse(String(d))); });
  const title = (text: string) => until(() => got.findLast((m) => m.t === 'state')?.title === text, 12_000);
  const click = (x: number, y: number) => { for (const k of ['press', 'release']) send({ t: k, x, y, button: 0, held: k === 'press' ? 1 : 0, clicks: 1, mod: 0 }); };
  send({ t: 'size', w: 640, h: 480, d: 1, m: false, new: true });
  await title('Ready 640');
  await until(() => !!picture);
  expect([...picture!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]); // a JPEG
  click(50, 25);
  send({ t: 'text', text: 'halo' });
  click(50, 75);
  await title('i=halo');
  await until(() => got.some((m) => m.t === 'pick'));
  expect(got.find((m) => m.t === 'pick')).toMatchObject({ kind: 'select', x: 10, y: 60, value: 0, options: [{ text: 'a' }, { text: 'b' }] });
  send({ t: 'picked', value: 1 });
  await title('s=b');
}, 30_000);
