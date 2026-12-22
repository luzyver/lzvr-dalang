// The only way out for the browser of an app preview (preview-browser.ts): it can connect to nothing but this proxy,
// which lets it reach the apps of its chat on this machine and the public internet, never Dalang, a database or another
// host of the internal network.
import { lookup } from 'node:dns/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { type AddressInfo, BlockList, connect, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';

/** A program listening on a TCP port of this machine. */
export interface Listener {
  port: number;
  /** Where to reach it from here: the address it listens on, or loopback when it listens on all of them. */
  address: string;
  program: string;
  cwd: string;
}

const LOCAL = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['0.0.0.0', 32]] as const) LOCAL.addSubnet(net, bits, 'ipv4');
for (const address of ['::', '::1']) LOCAL.addAddress(address, 'ipv6');

/** Not on the public internet (RFC 6890), or a v6 form that hides a v4 address. Two lists: in one, the rule for ::ffff:0:0/96 matches every v4 address. */
const INTERNAL = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) INTERNAL.ipv4.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) INTERNAL.ipv6.addSubnet(net, bits, 'ipv6');

const family = (address: string) => (isIPv6(address) ? 'ipv6' : 'ipv4');
const isLocal = (address: string) => LOCAL.check(address, family(address))
  || Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === address));

export class Refused extends Error {}

/** Where a request for `host` goes: a chat's own app when the name leads to this machine, else a public address. */
export async function route(host: string, port: number, apps: () => Promise<Listener[]>, resolve = lookup): Promise<{ host: string; port: number }> {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  const localhost = /(?:^|\.)localhost\.?$/.test(name);
  const addresses = localhost ? [] : (await resolve(name, { all: true }).catch(() => { throw new Refused(`${name} was not found.`); })).map((a) => a.address);
  if (localhost || addresses.some(isLocal)) {
    const app = (await apps()).find((a) => a.port === port);
    if (!app) throw new Refused(`Nothing started from this chat's folder listens on port ${port}. Start it, then reload this page.`);
    return { host: app.address, port };
  }
  const open = addresses.find((a) => !INTERNAL[family(a)].check(a, family(a)));
  if (!open) throw new Refused(`${name} is on an internal network, which a preview cannot open.`);
  return { host: open, port };
}

/** Headers about one connection, not about the message (RFC 9110 7.6.1). */
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const forwarded = (headers: IncomingHttpHeaders): OutgoingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([k, v]) => v !== undefined && !HOP.has(k)));

const escaped = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function failed(res: ServerResponse, text: string): void {
  if (res.headersSent || res.destroyed) { res.destroy(); return; }
  res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not available</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:18vh auto;padding:0 1.5rem}h1{font-size:1.35rem}</style>
<h1>This page is not available</h1><p>${escaped(text)}</p></html>`);
}

const reason = (e: unknown, host: string) => (e instanceof Refused ? e.message : `${host} did not answer. Reload the page to try again.`);

export class PreviewProxy {
  private readonly open = new Set<Duplex>();
  private readonly server = http.createServer((req, res) => void this.request(req, res));

  constructor(private readonly apps: () => Promise<Listener[]>) {
    this.server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.tunnel(req, socket, head));
  }

  /** Starts it on a free loopback port, which it returns. */
  listen(): Promise<number> {
    return new Promise((done, fail) => {
      this.server.once('error', fail).listen(0, '127.0.0.1', () => done((this.server.address() as AddressInfo).port));
    });
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    for (const s of this.open) s.destroy();
  }

  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let host = 'The site';
    try {
      const url = new URL(req.url ?? '');
      if (url.protocol !== 'http:') throw new Refused('Only web addresses can be opened.');
      host = url.host;
      const to = await route(url.hostname, Number(url.port) || 80, this.apps);
      if (res.destroyed) return;
      const headers = forwarded(req.headers);
      if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
      const up = http.request({ ...to, method: req.method, path: url.pathname + url.search, headers, agent: false });
      res.on('close', () => up.destroy());
      up.on('error', (e) => failed(res, reason(e, host)));
      up.on('response', (from) => {
        try { res.writeHead(from.statusCode ?? 502, forwarded(from.headers)); } catch { up.destroy(new Error('unusable headers')); return; }
        from.on('error', () => res.destroy());
        from.pipe(res);
      });
      req.pipe(up);
    } catch (e) {
      failed(res, e instanceof TypeError ? 'This address is not valid.' : reason(e, host));
    }
  }

  /** HTTPS and WebSockets: the bytes pass as they are. */
  private async tunnel(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.open.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => this.open.delete(socket));
    try {
      const url = new URL(`http://${req.url}`);
      const to = await route(url.hostname, Number(url.port) || 80, this.apps);
      if (socket.destroyed) return;
      const up = connect(to);
      up.on('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(socket).pipe(up);
      });
      up.on('error', () => socket.destroy()).on('close', () => socket.destroy());
      socket.on('close', () => up.destroy());
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    }
  }
}
