// App previews: a web app that runs in a chat's folder (a dev server an agent or a terminal started) opened from the
// panel. A browser on this machine opens it (preview-browser.ts) and the panel shows its page and passes on the mouse and
// keyboard, over the WebSocket the terminals use. So the app needs no port, address or proxy rule of its own, and
// nothing it runs shares the panel's origin, where the sign-in is.
import { realpathSync, rmSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { type BrowserCommand, confined, confinementProblem, findBrowser, PreviewBrowser, type Screen } from './preview-browser.js';
import type { Listener } from './preview-proxy.js';
import type { Store } from './store.js';
import type { ChatAccess } from './terminals.js';

const inside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
};

const INTERPRETER = /^(?:node|nodejs|bun|deno|python[\d.]*|ruby|tsx)$/;

/** What to call a process: its program or script, never its other arguments (they may hold a password). */
export function programName(argv: string[]): string {
  const name = basename(argv[0] ?? '');
  if (!INTERPRETER.test(name)) return name;
  const script = argv.slice(1).find((a) => a && !a.startsWith('-'));
  return script ? basename(script) : name;
}

/** An address of /proc/net/tcp or tcp6 (hex, each 32-bit word in the machine's little-endian order) to connect to. */
function reachable(hex: string): string {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) => (word.match(/../g) ?? []).reverse());
  const v4 = (b: string[]) => b.map((x) => parseInt(x, 16)).join('.');
  const mapped = bytes.length === 16 && /^0{20}f{4}$/i.test(bytes.slice(0, 12).join(''));
  if (bytes.length === 4 || mapped) {
    const address = v4(bytes.slice(-4));
    return address === '0.0.0.0' ? '127.0.0.1' : address;
  }
  if (bytes.every((b) => b === '00')) return '::1';
  return (bytes.join('').match(/.{4}/g) ?? []).join(':').toLowerCase();
}

/**
 * The programs listening on a port that were started from inside `folder` (Linux). That is what makes a port one of
 * the chat's apps: Dalang itself, its database tunnels and the apps of other projects run from elsewhere. Dalang and
 * what it runs directly are left out also when they do share the folder (Dalang developed in Dalang).
 */
export async function scanListeners(folder: string): Promise<Listener[]> {
  const sockets = new Map<string, { port: number; address: string }>();
  for (const table of ['tcp6', 'tcp']) {
    const text = await readFile(`/proc/self/net/${table}`, 'utf8').catch(() => '');
    for (const line of text.split('\n').slice(1)) {
      const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
      const [address, port] = (local ?? '').split(':');
      if (state === '0A' && inode && address && port) sockets.set(inode, { port: parseInt(port, 16), address: reachable(address) });
    }
  }
  const found = new Map<number, Listener>();
  const pids = (await readdir('/proc').catch(() => [])).filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid);
  await Promise.all(pids.map(async (pid) => {
    // A process that ends meanwhile, or that belongs to another account, is not readable: it is not offered.
    try {
      const cwd = await readlink(`/proc/${pid}/cwd`);
      if (!inside(folder, cwd)) return;
      const parent = Number((await readFile(`/proc/${pid}/stat`, 'utf8')).split(')').at(-1)!.trim().split(' ')[1]);
      if (parent === process.pid && process.pid !== 1) return; // as pid 1 it also adopts every background process
      const fds = await readdir(`/proc/${pid}/fd`);
      const links = await Promise.all(fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')));
      const own = links.flatMap((l) => sockets.get(/^socket:\[(\d+)\]$/.exec(l)?.[1] ?? '') ?? []);
      if (!own.length) return;
      const program = programName((await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean));
      for (const s of own) {
        const known = found.get(s.port);
        if (!known || (known.address.includes(':') && !s.address.includes(':'))) found.set(s.port, { ...s, program, cwd });
      }
    } catch { /* see above */ }
  }));
  return [...found.values()].sort((a, b) => a.port - b.port);
}

const MAX_BROWSERS = 4;
const UNSEEN_MS = 5 * 60_000;
const IDLE_MS = 30 * 60_000;

/** What a preview shows: an app of a chat, for one panel user. */
export interface Target { convId: string; user: string; folder: string; port: number; path: string }
interface Open { target: Target; browser: PreviewBrowser; ready: Promise<void>; socket?: WebSocket; since: number; timer?: NodeJS.Timeout }

/** The browsers of the open previews: one per chat and user, a few in all, closed when nobody uses them. */
export class AppPreviews {
  private readonly open = new Map<string, Open>();
  private readonly scans = new Map<string, { at: number; apps: Promise<Listener[]> }>();

  /** `dir`: where the browsers keep their profiles while they run; what an earlier run left there is removed. */
  constructor(private readonly opts: { browser: BrowserCommand; dir: string; scan?: typeof scanListeners; cacheMs?: number; unseenMs?: number; idleMs?: number }) {
    rmSync(opts.dir, { recursive: true, force: true });
  }

  /** The previews of this machine, or why it can have none. */
  static async detect(dir: string): Promise<AppPreviews | string> {
    const browser = findBrowser();
    if (!browser) return 'no headless Chromium (Debian package chromium-headless-shell)';
    return (await confinementProblem()) ?? new AppPreviews({ browser: confined(browser), dir });
  }

  /** The apps started from `folder`. Asked for every request of a page, so an answer is kept for a moment. */
  apps(folder: string, fresh = false): Promise<Listener[]> {
    const now = Date.now();
    const known = this.scans.get(folder);
    if (known && !fresh && now - known.at < (this.opts.cacheMs ?? 2000)) return known.apps;
    for (const [k, v] of this.scans) if (now - v.at > 60_000) this.scans.delete(k);
    const apps = (this.opts.scan ?? scanListeners)(folder);
    this.scans.set(folder, { at: now, apps });
    apps.catch(() => this.scans.delete(folder));
    return apps;
  }

  /**
   * Shows `target` on a panel's socket. The browser starts with the panel's first message, which tells the size, and
   * goes on when the panel reloads. `new` in that message opens the target's page; without it a browser that still runs stays where it is.
   */
  attach(socket: WebSocket, target: Target): void {
    const key = JSON.stringify([target.convId, target.user]);
    const screen: Screen = {
      frame: (jpeg) => { if (socket.readyState === socket.OPEN) socket.send(jpeg); },
      tell: (m) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m)); },
      end: (reason) => socket.close(4404, reason),
    };
    const alive = setInterval(() => socket.ping(), 25_000); // a proxy in between drops a quiet connection
    let entry: Open | undefined;
    socket.on('close', () => {
      clearInterval(alive);
      if (entry?.socket !== socket) return;
      entry.socket = undefined;
      entry.since = Date.now();
      entry.browser.detach(screen);
      this.arm(entry);
    });
    socket.on('message', (raw, binary) => {
      if (binary || socket.readyState !== socket.OPEN) return;
      let m: Record<string, unknown>;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (entry) {
        if (entry.socket !== socket) return;
        if (m.t !== 'seen') this.arm(entry); // a page that changes by itself is not somebody using it
        entry.browser.input(m);
      } else if (m.t === 'size') {
        const running = this.open.has(key);
        entry = this.start(key, target, m);
        if (!entry) { socket.close(4429, 'Too many previews are open on this server. Close one, then try again.'); return; }
        const e = entry;
        e.socket?.close(4409, 'This preview was opened in another tab.');
        e.socket = socket;
        this.arm(e);
        e.ready.then(() => {
          if (e.socket !== socket) return;
          e.browser.input(m);
          e.browser.attach(screen);
          if (running && m.new === true) e.browser.open(address(target));
        }, () => socket.close(4404, e.browser.ended));
      }
    });
  }

  private start(key: string, target: Target, first: Record<string, unknown>): Open | undefined {
    const known = this.open.get(key);
    if (known) return known;
    if (this.open.size >= MAX_BROWSERS) {
      const unseen = [...this.open.values()].filter((o) => !o.socket).sort((a, b) => a.since - b.since)[0];
      if (!unseen) return undefined;
      unseen.browser.close('closed');
    }
    const browser = new PreviewBrowser({
      browser: this.opts.browser, dir: this.opts.dir, apps: () => this.apps(target.folder),
      onClose: () => { clearTimeout(entry.timer); if (this.open.get(key) === entry) this.open.delete(key); },
    });
    const entry: Open = { target, browser, ready: Promise.resolve(), since: Date.now() };
    this.open.set(key, entry);
    entry.ready = browser.start(first).then(() => browser.open(address(target)));
    entry.ready.catch(() => browser.close('The preview browser could not start.'));
    return entry;
  }

  private arm(o: Open): void {
    clearTimeout(o.timer);
    const [ms, reason] = o.socket ? [this.opts.idleMs ?? IDLE_MS, 'Closed because nobody used it for a while.'] : [this.opts.unseenMs ?? UNSEEN_MS, 'closed'];
    o.timer = setTimeout(() => o.browser.close(reason), ms).unref();
  }

  /** How many browsers run. */
  get size(): number { return this.open.size; }

  closeConv(convId: string): void {
    for (const o of [...this.open.values()]) if (o.target.convId === convId) o.browser.close('The chat was deleted.');
  }

  close(): void { for (const o of [...this.open.values()]) o.browser.close('Dalang is restarting. Open the preview again in a moment.'); }
}

const address = (t: Target) => `http://localhost:${t.port}${t.path}`;

/** What an agent is told, so that the person can open what it starts. */
export function previewGuide(folder: string): string {
  return `App previews: the person's browser is not on this machine, but the chat can open a web app that runs here. When they
want to see or try one, start it from a folder inside ${folder} in the background, so that it keeps running after your
turn, check that it answers, and give its address in your answer as a plain link such as http://localhost:5173/ (not in
backticks): the chat turns it into a link that opens the app for them.`;
}

/** The panel's side: which apps run in a chat's folder, and the ticket for the socket that shows one. */
export function previewRoutes(app: FastifyInstance, deps: {
  store: Store; previews: AppPreviews; chatAccess(req: FastifyRequest, convId: string): ChatAccess;
  socketTicket(access: ChatAccess, show: (socket: WebSocket) => void): string;
}): void {
  const { store, previews } = deps;
  app.addHook('onClose', async () => previews.close());
  const folderOf = (convId: string): string | null => {
    const conv = store.getConversation(convId);
    const folder = conv && (conv.worktree ?? store.getProject(conv.project_id)?.path);
    try { return folder ? realpathSync(folder) : null; } catch { return null; }
  };

  app.get<{ Params: { id: string } }>('/api/conversations/:id/previews', async (req, reply) => {
    const folder = folderOf(req.params.id);
    if (!folder) return reply.code(404).send({ error: 'not found' });
    return { apps: (await previews.apps(folder, true)).map((a) => ({ port: a.port, program: a.program, folder: relative(folder, a.cwd) || '.' })) };
  });

  app.post<{ Params: { id: string }; Body: { port: number; path?: string } }>('/api/conversations/:id/previews', {
    schema: { body: { type: 'object', required: ['port'], additionalProperties: false,
      properties: { port: { type: 'integer', minimum: 1, maximum: 65535 }, path: { type: 'string', maxLength: 2000 } } } },
  }, async (req, reply) => {
    const folder = folderOf(req.params.id);
    if (!folder) return reply.code(404).send({ error: 'not found' });
    const { port, path = '/' } = req.body;
    if (!path.startsWith('/')) return reply.code(400).send({ error: 'the path must start with /' });
    // Not checked against the running apps: one that is still starting shows as not available, with a reload button.
    const target: Target = { convId: req.params.id, user: req.user!.id ?? '', folder, port, path };
    return { ticket: deps.socketTicket(deps.chatAccess(req, req.params.id), (socket) => previews.attach(socket, target)) };
  });
}
