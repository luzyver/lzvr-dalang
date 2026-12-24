import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import { availableParallelism, cpus, freemem, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Dispatcher } from './dispatcher.js';
import type { Store } from './store.js';
import type { Terminals } from './terminals.js';
import { canOpen } from './util.js';

const APP_DIR = fileURLToPath(new URL('../', import.meta.url));
const SHA = /^[0-9a-f]{40}$/;

export interface Build { version: string; commit: string | null; commitUrl: string | null }

/**
 * What is running: the version in package.json and the commit. The Docker image has the commit in `build-commit` (the
 * Dockerfile writes it); elsewhere it is the checkout's HEAD. Read once at start: a later pull does not change what runs.
 */
export function readBuild(dir = APP_DIR): Build {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string; repository?: { url?: string } };
  let commit = '';
  try { commit = readFileSync(join(dir, 'build-commit'), 'utf8').trim(); } catch {
    try {
      // The checkout itself, not a repository the folder happens to be inside of.
      const [prefix, head] = execFileSync('git', ['rev-parse', '--show-prefix', 'HEAD'],
        { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
      if (!prefix) commit = head?.trim() ?? '';
    } catch { /* no git, or not a checkout */ }
  }
  const known = SHA.test(commit) ? commit : null;
  const repo = /^(?:git\+)?(https:\/\/.+?)(?:\.git)?$/.exec(pkg.repository?.url ?? '')?.[1];
  return { version: pkg.version ?? '', commit: known, commitUrl: known && repo ? `${repo}/commit/${known}` : null };
}

/** The folder of this process's cgroup (v2), or null without one of its own: then its numbers would be the whole machine's. */
async function ownCgroup(root = '/sys/fs/cgroup'): Promise<string | null> {
  try {
    const path = /^0::(\/.*)$/m.exec(await readFile('/proc/self/cgroup', 'utf8'))?.[1];
    if (!path) return null;
    const dir = join(root, path);
    await stat(join(dir, 'cgroup.type')); // the root cgroup has none
    return dir;
  } catch { return null; }
}

const field = (text: string, name: string): number | null => {
  const m = new RegExp(`^${name} (\\d+)$`, 'm').exec(text);
  return m ? Number(m[1]) : null;
};

const cgroupCpu = async (dir: string | null) =>
  (dir ? field(await readFile(join(dir, 'cpu.stat'), 'utf8').catch(() => ''), 'usage_usec') : null);

/** Memory as `docker stats` counts it: without the file cache the kernel can drop at any time. */
async function cgroupMemory(dir: string | null): Promise<number | null> {
  if (!dir) return null;
  try {
    const [current, details] = await Promise.all(['memory.current', 'memory.stat'].map((f) => readFile(join(dir, f), 'utf8')));
    return Math.max(0, Number(current) - (field(details!, 'inactive_file') ?? 0));
  } catch { return null; }
}

const machineCpu = () => cpus().reduce((sum, { times }) => {
  const total = times.user + times.nice + times.sys + times.idle + times.irq;
  return { total: sum.total + total, idle: sum.idle + times.idle };
}, { total: 0, idle: 0 });

export interface Machine {
  cores: number;
  /** Load averages over 1, 5 and 15 minutes; null on Windows, which has none. */
  load: number[] | null;
  /** CPU in use on the whole machine, in percent. */
  cpuPercent: number | null;
  memory: { total: number; free: number };
  /** What Dalang and the agents it started use (its container or service): cores and bytes. Null where that is unknown. */
  own: { cores: number | null; memory: number | null } | null;
  disks: { holds: string[]; total: number; free: number }[];
}

/** Measure the machine. CPU use is taken over `sampleMs`, so this takes that long. */
export async function readMachine(folders: Record<string, string>, sampleMs = 500): Promise<Machine> {
  const cgroup = await ownCgroup();
  const before = { at: performance.now(), own: await cgroupCpu(cgroup), all: machineCpu() };
  await new Promise((r) => setTimeout(r, sampleMs));
  const after = { at: performance.now(), own: await cgroupCpu(cgroup), all: machineCpu() };
  const total = after.all.total - before.all.total;

  // Folders on the same filesystem share one entry.
  const disks = new Map<number, Machine['disks'][number]>();
  for (const [name, path] of Object.entries(folders)) {
    try {
      const [{ dev }, fs] = await Promise.all([stat(path), statfs(path)]);
      const seen = disks.get(dev);
      if (seen) seen.holds.push(name);
      else disks.set(dev, { holds: [name], total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize });
    } catch { /* not there: nothing to say about it */ }
  }
  return {
    cores: availableParallelism(),
    load: process.platform === 'win32' ? null : loadavg(),
    cpuPercent: total > 0 ? Math.round(100 * (1 - (after.all.idle - before.all.idle) / total)) : null,
    memory: { total: totalmem(), free: freemem() },
    own: !cgroup ? null : {
      cores: before.own === null || after.own === null ? null
        : Math.max(0, (after.own - before.own) / 1000 / (after.at - before.at)),
      memory: await cgroupMemory(cgroup),
    },
    disks: [...disks.values()],
  };
}

export function systemRoutes(app: FastifyInstance, { cfg, store, dispatcher, terminals }: {
  cfg: Config; store: Store; dispatcher: Dispatcher; terminals: Terminals;
}): void {
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  const build = readBuild();
  // Everyone looking at the page at the same moment shares one measurement.
  let measuring: Promise<Machine> | null = null;
  const machine = () => measuring ??= readMachine({ 'Dalang data': cfg.stateDir, Projects: cfg.workspaceRoot })
    .finally(() => { measuring = null; });

  // For health checks (Docker, uptime monitors): no sign-in, so it says nothing but whether the server can work.
  app.get('/health', (_req, reply) => {
    reply.header('cache-control', 'no-store');
    try { store.ping(); } catch { return reply.code(503).send({ status: 'error' }); }
    return { status: 'ok' };
  });

  // Every signed-in user may see it. Chats in projects they cannot open are only counted, and so are terminals.
  app.get('/api/system', async (req) => {
    const measured = await machine();
    const projects = new Map(store.listProjects().filter((p) => canOpen(req.user!, p)).map((p) => [p.id, p.name]));
    const ids = dispatcher.runningIds();
    const chats = ids.flatMap((id) => {
      const conv = store.getConversation(id);
      if (!conv || !projects.has(conv.project_id)) return [];
      return [{ id, title: conv.title ?? null, project: projects.get(conv.project_id)!, startedAt: store.runningSince(id) }];
    });
    return {
      build, startedAt, node: process.version, machine: measured,
      turns: { running: ids.length, queued: store.queueSize(), chats, stopping: dispatcher.isStopping(), drainMs: cfg.drainMs },
      terminals: terminals.liveCount(),
    };
  });
}
