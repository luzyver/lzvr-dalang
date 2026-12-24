// Settings → System status: which build runs, what a restart would interrupt, and how busy the machine is.
import { Skeleton } from './loading.js';
import { useEffect, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api, Unauthorized } from './api.js';
import { Icon } from './ui.js';
import { openChat } from './store.js';
import { bytes, dateTime, duration, plural, toDate } from './format.js';

const POLL_MS = 10_000;
const since = (at) => duration(Math.max(0, Date.now() - toDate(at).getTime())).replace(/\.\ds$/, 's');

/** What a restart (every deploy is one) would do right now. */
export function restartAdvice({ running, queued, stopping, drainMs }, terminals) {
  const waiting = queued ? ` ${plural(queued, 'prompt')} waiting in the queue.` : '';
  // Unlike chats, terminals die with the server: no wait of their own, and nothing brings them back.
  const closes = terminals ? ` ${plural(terminals, 'open terminal')} will be closed, and what runs there is not resumed.` : '';
  if (stopping) return { icon: 'refresh-cw', tone: 'warn', title: 'Dalang is restarting',
    text: (running ? `Waiting for ${plural(running, 'running chat')} to finish. New prompts stay in the queue.` : 'New prompts stay in the queue until it is back.') + closes };
  if (running) {
    const wait = drainMs ? `gives running chats up to ${plural(Math.round(drainMs / 6000) / 10, 'minute')} to finish, then resumes the rest afterwards.` : 'cuts running chats off and resumes them afterwards.';
    return { icon: 'clock', tone: 'warn', title: `${plural(running, 'chat')} running`, text: `A restart or deploy ${wait}${closes}${waiting}` };
  }
  if (terminals) return { icon: 'terminal', tone: 'warn', title: `${plural(terminals, 'terminal')} open`, text: `No chats are running, but a restart or deploy still interrupts work.${closes}${waiting}` };
  return { icon: 'circle-check', tone: 'ok', title: 'No chats or terminals are running', text: `A restart or deploy interrupts nothing now.${waiting}` };
}

/** The bars: how much of each resource is in use, in percent (null: this machine does not say; load can pass 100). */
export function machineRows({ cores, load, cpuPercent, memory, own, disks }) {
  const part = (used, total) => (total > 0 ? Math.max(0, Math.round((used / total) * 100)) : null);
  return [
    { label: 'CPU', percent: cpuPercent, text: plural(cores, 'core') },
    load && { label: 'Load', percent: part(load[0], cores), text: `${load.map((n) => n.toFixed(1)).join(' · ')} over 1, 5 and 15 min` },
    { label: 'Memory', percent: part(memory.total - memory.free, memory.total), text: `${bytes(memory.free)} free of ${bytes(memory.total)}` },
    ...disks.map((d) => ({ label: 'Disk', percent: part(d.total - d.free, d.total), text: `${bytes(d.free)} free of ${bytes(d.total)} (${d.holds.join(', ')})` })),
    own && own.cores !== null && { label: 'Dalang CPU', percent: part(own.cores, cores), text: `${own.cores.toFixed(1)} of ${plural(cores, 'core')}, agents included` },
    own && own.memory !== null && { label: 'Dalang memory', percent: part(own.memory, memory.total), text: `${bytes(own.memory)}, agents included` },
  ].filter(Boolean);
}

export function SystemStatus() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let timer = 0;
    let gone = false;
    const load = async () => {
      clearTimeout(timer);
      if (document.hidden) return; // picked up again when the tab is shown
      try {
        const next = await api('/api/system');
        if (gone) return;
        setData(next);
        setError('');
      } catch (e) {
        if (gone || e instanceof Unauthorized) return;
        setError(e.message);
      }
      clearTimeout(timer);
      timer = setTimeout(load, POLL_MS);
    };
    load();
    document.addEventListener('visibilitychange', load);
    return () => { gone = true; clearTimeout(timer); document.removeEventListener('visibilitychange', load); };
  }, []);

  const intro = html`<p class="dim">See which version runs, what a restart would interrupt and how busy the server is. Updates every 10 seconds.</p>`;
  const failed = error && html`<div class="form-error" role="alert">${data ? 'Not up to date: ' : ''}${error}. Trying again every 10 seconds.</div>`;
  if (!data) return html`${intro}${failed || html`<${Skeleton} kind="form" rows=${4} label="Loading system status" />`}`;

  const { build, turns, machine } = data;
  const advice = restartAdvice(turns, data.terminals);
  const hidden = turns.running - turns.chats.length;
  const overloaded = machine.load && machine.load[0] > machine.cores;
  return html`${intro}${failed}
    <section class="form-card">
      <div class=${`sys-advice ${advice.tone}`}><${Icon} name=${advice.icon} />
        <div><h2>${advice.title}</h2><p class="dim">${advice.text}</p></div></div>
      ${turns.running > 0 && html`<ul class="sys-chats">
        ${turns.chats.map((c) => html`<li key=${c.id}><button onClick=${() => openChat(c.id)}>
          <span><strong>${c.title || 'New chat'}</strong><span class="dim small">${c.project}</span></span>
          ${c.startedAt && html`<span class="dim small">${since(c.startedAt)}</span>`}
        </button></li>`)}
        ${hidden > 0 && html`<li class="dim small">${turns.chats.length ? `and ${hidden} more` : plural(hidden, 'chat')} in projects you cannot open</li>`}
      </ul>`}
    </section>
    <section class="form-card">
      <h2>Version</h2>
      <dl class="sys-facts">
        <div><dt>Commit</dt><dd class="mono">${!build.commit ? 'Unknown'
          : build.commitUrl ? html`<a href=${build.commitUrl} target="_blank" rel="noopener noreferrer" title=${build.commit}>${build.commit.slice(0, 7)}</a>`
          : html`<span title=${build.commit}>${build.commit.slice(0, 7)}</span>`}</dd></div>
        <div><dt>Started</dt><dd>${dateTime(data.startedAt)}<span class="dim small"> ${since(data.startedAt)} ago</span></dd></div>
        <div><dt>Dalang</dt><dd>${build.version}</dd></div>
        <div><dt>Node.js</dt><dd>${data.node.replace(/^v/, '')}</dd></div>
      </dl>
    </section>
    <section class="form-card">
      <h2>Server</h2>
      ${overloaded && html`<p class="dim">More work is waiting than the ${plural(machine.cores, 'core')} can handle, so chats and the panel may be slow.
        ${machine.own && machine.own.cores !== null && ' Compare CPU with Dalang CPU to see whether the load comes from Dalang.'}</p>`}
      <div class="meters">${machineRows(machine).map((r) => html`<div class="meter-row sys-meter" key=${r.label + r.text.replace(/^.*\(/, '')}>
        <span class="meter-label">${r.label}</span>
        <div class="meter"><span class=${cx(r.percent >= 90 ? 'hot' : r.percent >= 75 && 'warm')} style=${{ width: `${Math.min(100, r.percent ?? 0)}%` }}></span></div>
        <span class="meter-pct">${r.percent === null ? '?' : `${r.percent}%`}</span>
        <span class="dim small">${r.text}</span>
      </div>`)}</div>
    </section>`;
}
