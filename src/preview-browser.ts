// The browser of an app preview: headless Chromium on this machine, driven over a pipe (the Chrome DevTools Protocol, no
// port), its page sent to the panel as pictures and the person's mouse and keyboard sent back. It runs confined
// (scripts/preview/confine.py): what a page does stays away from Dalang and from the projects.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { type Listener, PreviewProxy } from './preview-proxy.js';

const SCRIPTS = fileURLToPath(new URL('../scripts/preview/', import.meta.url));
const PYTHON = '/usr/bin/python3';
/** What a browser reads besides its own folder: libraries, fonts and their settings. */
const READABLE = ['/usr', '/lib', '/lib64', '/bin', '/etc/fonts', '/etc/ld.so.cache', '/etc/localtime', '/var/cache/fontconfig', '/sys/devices/system/cpu'];

/** How to start the browser: the command, given the proxy's port and the profile folder, before Chromium's own arguments. */
export interface BrowserCommand { command(port: number, profile: string): string[]; env?: Record<string, string> }

/** The headless Chromium to use: Debian's package, else the newest one Playwright downloaded for this account. */
export function findBrowser(home = homedir(), system = '/usr/lib/chromium/chromium-headless-shell'): string | null {
  if (existsSync(system)) return system;
  const cache = join(home, '.cache/ms-playwright');
  let names: string[] = [];
  try { names = readdirSync(cache); } catch { /* none */ }
  const build = (n: string) => Number(/^chromium_headless_shell-(\d+)$/.exec(n)?.[1] ?? 0);
  for (const name of names.filter(build).sort((a, b) => build(b) - build(a))) {
    for (const file of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
      if (existsSync(join(cache, name, file))) return join(cache, name, file);
    }
  }
  return null;
}

/** `browser` started confined. `libraries`: folders with shared libraries it needs that the system does not have. */
export function confined(browser: string, libraries: string[] = []): BrowserCommand {
  return {
    command: (port, profile) => [PYTHON, '-I', join(SCRIPTS, 'confine.py'), String(port), profile, [...READABLE, dirname(browser), ...libraries].join(':'), browser],
    ...(libraries.length && { env: { LD_LIBRARY_PATH: libraries.join(':') } }),
  };
}

/** Why this machine cannot confine a browser, or null when it can. Without that there are no previews. */
export async function confinementProblem(): Promise<string | null> {
  if (process.platform !== 'linux') return 'app previews need Linux';
  return new Promise((done) => {
    const probe = spawn(PYTHON, ['-I', join(SCRIPTS, 'confine.py'), '--probe'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    let text = '';
    probe.stderr.on('data', (d) => { text += d; });
    probe.on('error', () => done(`app previews need ${PYTHON}`));
    probe.on('close', (code) => done(code === 0 ? null : text.trim().split('\n').at(-1) || 'the sandbox for app previews does not work here'));
  });
}

/** Where a preview is shown (a panel's socket). */
export interface Screen { frame(jpeg: Buffer): void; tell(message: object): void; end(reason: string): void }

type Params = Record<string, unknown>;
type Message = Record<string, unknown>;
interface Dialog { kind: string; message: string; value: string }
interface Page { target: string; session: string; url: string; title: string; loading: boolean; dialog?: Dialog; fits?: string }

const num = (v: unknown, min: number, max: number, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : fallback);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const KEEP_PAGES = 8;
const WORLD = 'dalang';
const BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];
const COPY = `(() => { const el = document.activeElement;
  if (el && /^(?:INPUT|TEXTAREA)$/.test(el.tagName) && el.type !== 'password' && typeof el.selectionStart === 'number') return el.value.slice(el.selectionStart, el.selectionEnd);
  return String(getSelection()); })()`;

let pageScript: string | undefined;

/** One browser with its proxy. The page shown is the last one opened; closing it goes back to the one before. */
export class PreviewBrowser {
  private readonly proxy: PreviewProxy;
  private proc?: ChildProcess;
  private profile = '';
  private pipe?: Writable;
  private closed = false;
  /** Why it ended, for the person who waits for it; empty while it runs. */
  ended = '';
  private errors = '';
  private count = 0;
  private readonly waiting = new Map<number, { session?: string; done(v: Params): void; fail(e: Error): void }>();
  private readonly pages: Page[] = [];
  private screen?: Screen;
  private size = { w: 1280, h: 800, mobile: false };
  private zone = '';
  private ratio = 1;
  /** Pictures sent that the panel has not drawn yet; Chromium holds the next ones back until they are acknowledged. */
  private unseen: { session: string; id: unknown }[] = [];
  private mouse = { x: 0, y: 0 };
  /** Moves are sent one at a time; while one is on its way only the latest position is kept. */
  private moving = false;
  private nextMove?: Params;
  private picking?: { session: string; context: unknown };
  private firstPage?: () => void;

  constructor(private readonly opts: { browser: BrowserCommand; dir: string; apps: () => Promise<Listener[]>; onClose: () => void }) {
    this.proxy = new PreviewProxy(opts.apps);
  }

  private get page(): Page | undefined { return this.pages.at(-1); }

  /** Starts the browser. `first` is what the panel said about its size; the sharpness cannot change afterwards. */
  async start(first: Message): Promise<void> {
    this.ratio = num(first.d, 1, 2, 1) > 1 ? 2 : 1;
    this.resize(first);
    pageScript ??= readFileSync(join(SCRIPTS, 'page.js'), 'utf8');
    const port = await this.proxy.listen();
    if (this.closed) { this.proxy.close(); throw new Error('closed'); }
    mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
    this.profile = mkdtempSync(join(this.opts.dir, 'p-'));
    const { command, env } = this.opts.browser;
    const [file, ...args] = [...command(port, this.profile),
      '--remote-debugging-pipe', `--user-data-dir=${this.profile}`, `--proxy-server=http://127.0.0.1:${port}`, '--proxy-bypass-list=<-loopback>',
      '--no-sandbox', '--no-zygote', '--disable-dev-shm-usage', '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', `--force-device-scale-factor=${this.ratio}`, '--renderer-process-limit=4',
      '--disk-cache-size=100000000', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
      '--disable-breakpad', '--disable-sync', '--password-store=basic', '--mute-audio', 'about:blank'];
    // A group of its own, so that all of its processes can be ended together. None of Dalang's environment.
    let started = false;
    const proc = this.proc = spawn(file!, args, {
      cwd: this.profile, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', HOME: this.profile, TMPDIR: this.profile, LANG: 'C.UTF-8', ...env },
    });
    proc.stderr!.on('data', (d) => { this.errors = (this.errors + d).slice(-2000); });
    proc.on('error', (e) => { this.errors += e.message; this.close('The preview browser could not start.'); });
    proc.on('exit', () => this.close(started ? 'The preview browser stopped. Open the preview again.' : 'The preview browser could not start.'));
    this.pipe = proc.stdio[3] as Writable;
    this.pipe.on('error', () => {});
    this.read(proc.stdio[4] as Readable);
    const shown = new Promise<void>((done) => { this.firstPage = done; });
    const late = setTimeout(() => this.close('The preview browser took too long to start.'), 30_000);
    try {
      await Promise.all([
        this.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }),
        this.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] }),
        this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] }),
      ]);
      await Promise.race([shown, new Promise((_, fail) => { proc.once('exit', () => fail(new Error('exited'))); })]);
      started = true;
    } catch (e) {
      console.warn(`app preview: the browser did not start: ${this.errors.trim() || (e as Error).message}`);
      throw e;
    } finally { clearTimeout(late); }
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.ended = reason;
    this.screen?.end(reason);
    this.screen = undefined;
    for (const w of this.waiting.values()) w.fail(new Error('the browser is closed'));
    this.waiting.clear();
    this.proxy.close();
    const { proc, profile } = this;
    const clean = () => { if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); };
    if (proc?.pid) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
      if (proc.exitCode === null && proc.signalCode === null) proc.once('exit', () => { try { clean(); } catch { /* removed at the next start */ } });
      else clean();
    } else clean();
    this.opts.onClose();
  }

  private read(from: Readable): void {
    let parts: Buffer[] = [];
    from.on('error', () => {});
    from.on('data', (chunk: Buffer) => {
      for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0)) {
        const text = Buffer.concat([...parts, chunk.subarray(0, end)]).toString();
        parts = [];
        chunk = chunk.subarray(end + 1);
        const m = JSON.parse(text) as { id?: number; result?: Params; error?: { message: string }; method?: string; params?: Params; sessionId?: string };
        const w = m.id === undefined ? undefined : this.waiting.get(m.id);
        if (m.id !== undefined) this.waiting.delete(m.id);
        if (w) { if (m.error) w.fail(new Error(m.error.message)); else w.done(m.result ?? {}); }
        else if (m.method && !this.closed) this.event(m.method, m.params ?? {}, m.sessionId);
      }
      if (chunk.length) parts.push(chunk);
    });
  }

  private send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    if (this.closed) return Promise.reject(new Error('the browser is closed'));
    const id = ++this.count;
    return new Promise((done, fail) => {
      this.waiting.set(id, { session: sessionId, done, fail });
      this.pipe!.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  /** Chromium leaves commands to a page that ended unanswered. */
  private unanswered(session: string): void {
    for (const [id, w] of this.waiting) if (w.session === session) { this.waiting.delete(id); w.fail(new Error('the page is gone')); }
  }

  /** A command to the page shown whose answer does not matter: the page may be gone by now. */
  private toPage(method: string, params: Params = {}, session = this.page?.session): void {
    if (session) this.send(method, params, session).catch(() => {});
  }

  private event(method: string, p: Params, session?: string): void {
    if (method === 'Target.attachedToTarget') {
      this.opened(p.sessionId as string, p.targetInfo as { targetId: string; url: string; title: string });
      return;
    }
    if (method === 'Target.detachedFromTarget') { this.gone(p.sessionId as string); return; }
    if (method === 'Target.targetInfoChanged') {
      const info = p.targetInfo as { targetId: string; url: string; title: string };
      const page = this.pages.find((x) => x.target === info.targetId);
      if (page && page.url !== info.url) { page.url = info.url; page.title = info.title; this.state(); }
      return;
    }
    if (method === 'Browser.downloadWillBegin') { this.notice('Downloads do not work in a preview.'); return; }
    const page = this.pages.find((x) => x.session === session);
    if (!page) return;
    switch (method) {
      case 'Page.screencastFrame':
        if (page !== this.page || !this.screen) { this.toPage('Page.screencastFrameAck', { sessionId: p.sessionId }, page.session); break; }
        this.unseen.push({ session: page.session, id: p.sessionId });
        this.screen.frame(Buffer.from(p.data as string, 'base64'));
        break;
      case 'Page.frameStartedLoading': case 'Page.frameStoppedLoading':
        if (p.frameId !== page.target) break; // the id of a page's main frame is the page's own
        page.loading = method === 'Page.frameStartedLoading';
        this.state();
        break;
      case 'Page.javascriptDialogOpening':
        page.dialog = {
          kind: str(p.type, 20), value: str(p.defaultPrompt, 2000),
          message: p.type === 'beforeunload' ? 'Leave this page? Changes you made may not be saved.' : str(p.message, 5000),
        };
        if (page === this.page) this.screen?.tell({ t: 'dialog', ...page.dialog });
        break;
      case 'Page.javascriptDialogClosed':
        page.dialog = undefined;
        if (page === this.page) this.screen?.tell({ t: 'dialog' });
        break;
      case 'Page.fileChooserOpened': this.notice('File uploads do not work in a preview.'); break;
      case 'Inspector.targetCrashed': this.unanswered(page.session); this.notice('The page crashed. Reload it to try again.'); break;
      case 'Runtime.bindingCalled': this.fromPage(page, p); break;
    }
  }

  private notice(text: string): void { this.screen?.tell({ t: 'notice', text }); }

  private opened(session: string, info: { targetId: string; url: string; title: string }): void {
    if (this.pages.length >= KEEP_PAGES) {
      this.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
      this.notice('The page opened too many tabs.');
      return;
    }
    if (this.page) this.toPage('Page.stopScreencast');
    const page: Page = { target: info.targetId, session, url: info.url, title: info.title, loading: false };
    this.pages.push(page);
    for (const [method, params] of [
      ['Page.enable'], ['Runtime.enable'], ['Inspector.enable'],
      ['Runtime.addBinding', { name: 'dalangPreview', executionContextName: WORLD }],
      ['Page.addScriptToEvaluateOnNewDocument', { source: pageScript, worldName: WORLD, runImmediately: true }],
      ['Page.setInterceptFileChooserDialog', { enabled: true }],
      ...(this.zone ? [['Emulation.setTimezoneOverride', { timezoneId: this.zone }]] : []),
    ] as [string, Params?][]) this.toPage(method, params, session);
    this.show();
    this.toPage('Runtime.runIfWaitingForDebugger', {}, session);
    this.firstPage?.();
    this.firstPage = undefined;
  }

  private gone(session: string): void {
    this.unanswered(session);
    const i = this.pages.findIndex((p) => p.session === session);
    if (i < 0) return;
    const shown = this.pages[i] === this.page;
    this.pages.splice(i, 1);
    if (!this.pages.length) this.close('The page was closed.');
    else if (shown) this.show();
    else this.state();
  }

  /** Sends the current page to the screen, from a full picture on, at the screen's size. */
  private show(): void {
    if (!this.page) return;
    const { w, h, mobile } = this.size;
    this.unseen = [];
    this.picking = undefined;
    const fits = `${w}x${h} ${mobile}`;
    if (this.page.fits !== fits) { // saying it again takes the touch screen away for a moment
      this.page.fits = fits;
      this.toPage('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 0, mobile });
      this.toPage('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
    }
    this.toPage('Page.stopScreencast');
    if (!this.screen) return;
    this.toPage('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: Math.min(w * this.ratio, 3200), maxHeight: Math.min(h * this.ratio, 2400) });
    this.state();
    this.screen.tell({ t: 'dialog', ...this.page.dialog });
  }

  private state(): void {
    const { page, screen } = this;
    if (!page || !screen) return;
    const tell = (back: boolean, forward: boolean) => {
      if (page === this.page && screen === this.screen) screen.tell({ t: 'state', url: page.url, title: page.title, loading: page.loading, back, forward, tabs: this.pages.length });
    };
    this.send('Page.getNavigationHistory', {}, page.session).then((r) => {
      const entries = r.entries as { url: string }[];
      const at = r.currentIndex as number;
      tell(at > 0 && entries[at - 1]!.url !== 'about:blank', at < entries.length - 1);
    }, () => tell(false, false));
  }

  attach(screen: Screen): void {
    this.screen = screen;
    this.show();
  }

  detach(screen: Screen): void {
    if (this.screen !== screen) return;
    this.screen = undefined;
    this.toPage('Page.stopScreencast');
  }

  open(url: string): void { this.toPage('Page.navigate', { url }); }

  private resize(m: Message): void {
    this.size = { w: Math.round(num(m.w, 200, 3840, 1280)), h: Math.round(num(m.h, 200, 2400, 800)), mobile: m.m === true };
    this.zone = str(m.z, 60);
  }

  /** What the panel sends: a key, a click, a new size. Anything unexpected is ignored. */
  input(m: Message): void {
    const at = () => ({ x: num(m.x, -100, 5000), y: num(m.y, -100, 5000), modifiers: num(m.mod, 0, 15) });
    switch (m.t) {
      case 'seen': {
        const f = this.unseen.shift();
        if (f) this.toPage('Page.screencastFrameAck', { sessionId: f.id }, f.session);
        break;
      }
      case 'size': this.resize(m); this.show(); break;
      case 'move': this.move({ type: 'mouseMoved', ...at(), buttons: num(m.held, 0, 31), button: m.held ? 'left' : 'none' }); break;
      case 'press': case 'release': {
        this.nextMove = undefined;
        const { x, y } = this.mouse = at();
        this.toPage('Input.dispatchMouseEvent', {
          type: m.t === 'press' ? 'mousePressed' : 'mouseReleased', ...at(), x, y,
          button: BUTTONS[num(m.button, 0, 4)] ?? 'left', buttons: num(m.held, 0, 31), clickCount: num(m.clicks, 0, 3, 1),
        });
        break;
      }
      case 'wheel': this.toPage('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at(), deltaX: num(m.dx, -5000, 5000), deltaY: num(m.dy, -5000, 5000) }); break;
      case 'touch': {
        const type = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' }[str(m.k, 10)];
        if (!type || !Array.isArray(m.points)) break;
        const points = (m.points as Message[]).slice(0, 5).map((p) => ({ x: num(p?.x, -100, 5000), y: num(p?.y, -100, 5000), id: num(p?.id, 0, 1e9) }));
        if (points[0]) this.mouse = points[0];
        this.toPage('Input.dispatchTouchEvent', { type, touchPoints: points });
        break;
      }
      case 'key': {
        const text = str(m.text, 2);
        this.toPage('Input.dispatchKeyEvent', {
          type: m.down !== true ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown', key: str(m.key, 40), code: str(m.code, 40), location: num(m.loc, 0, 3),
          modifiers: num(m.mod, 0, 15), windowsVirtualKeyCode: num(m.vk, 0, 255), autoRepeat: m.again === true, ...(m.down === true && text && { text }),
        });
        break;
      }
      case 'text': this.toPage('Input.insertText', { text: str(m.text, 500_000) }); break;
      case 'copy': void this.copy(); break;
      case 'dialog': this.toPage('Page.handleJavaScriptDialog', { accept: m.ok === true, promptText: str(m.value, 5000) }); break;
      case 'picked': {
        const { picking } = this;
        if (!picking || (typeof m.value !== 'string' && typeof m.value !== 'number')) break;
        this.toPage('Runtime.evaluate', { expression: `dalangPicked(${JSON.stringify(m.value)})`, contextId: picking.context }, picking.session);
        break;
      }
      case 'go': void this.go(m); break;
    }
  }

  private move(params?: Params): void {
    this.nextMove = params;
    if (this.moving || !params || !this.page) return;
    this.moving = true;
    this.nextMove = undefined;
    const next = () => { this.moving = false; this.move(this.nextMove); };
    this.send('Input.dispatchMouseEvent', params, this.page.session).then(next, next);
  }

  private async copy(): Promise<void> {
    const { page, screen } = this;
    if (!page || !screen) return;
    const r = await this.send('Runtime.evaluate', { expression: COPY, returnByValue: true }, page.session).catch(() => null);
    screen.tell({ t: 'copied', text: str((r?.result as { value?: unknown } | undefined)?.value, 500_000) });
  }

  private async go(m: Message): Promise<void> {
    const { page } = this;
    if (!page) return;
    if (m.to === 'reload') this.toPage('Page.reload');
    else if (m.to === 'close') { if (this.pages.length > 1) this.send('Target.closeTarget', { targetId: page.target }).catch(() => {}); }
    else if (m.to === 'back' || m.to === 'forward') {
      const r = await this.send('Page.getNavigationHistory', {}, page.session).catch(() => null);
      const entry = r && (r.entries as { id: number; url: string }[])[(r.currentIndex as number) + (m.to === 'back' ? -1 : 1)];
      if (entry && entry.url !== 'about:blank') this.toPage('Page.navigateToHistoryEntry', { entryId: entry.id }, page.session);
    } else if (m.to === 'url') {
      const url = webAddress(str(m.url, 4000), page.url);
      if (url) this.toPage('Page.navigate', { url });
      else this.notice('That is not an address of a web page.');
    }
  }

  /** What scripts/preview/page.js reports. */
  private fromPage(page: Page, p: Params): void {
    let m: Message;
    try { m = JSON.parse(p.payload as string); } catch { return; }
    if (m.t === 'title') { page.title = str(m.title, 300); this.state(); return; }
    if (page !== this.page) return;
    if (m.t === 'pick') {
      this.picking = { session: page.session, context: p.executionContextId };
      const { near, x, y, ...rest } = m as { near: boolean; x: number; y: number };
      this.screen?.tell({ ...rest, x: x + (near ? this.mouse.x : 0), y: y + (near ? this.mouse.y : 0) });
    } else if (m.t === 'cursor' || m.t === 'typing') this.screen?.tell(m);
  }
}

/** What a person typed as an address, read from the page they are on; null for anything but http and https. */
export function webAddress(text: string, from: string): string | null {
  const typed = text.trim();
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:[/?#]|$)/i.test(typed) ? `http://${typed}` : typed;
  if (!full || !URL.canParse(full, from)) return null;
  const url = new URL(full, from);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
}
