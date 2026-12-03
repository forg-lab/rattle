#!/usr/bin/env node
// A room: one process that serves the built app and relays between the people
// who have it open, so a class can play together from a single link.
//
// The relay is deliberately dumb. It knows who is here, the last value of
// every named channel, the code each person last ran, and what time it is.
// Everything musical - what a channel means, where the bar falls - happens in
// the browsers (src/net), from the tempo and epoch handed out in `welcome`.

import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DIR = path.join(ROOT, 'dist-room');
export const WS_PATH = '/room/ws';

const USAGE = `usage:
  node bin/room.mjs [--build] [--tunnel] [--port 5274] [--bpm 120]

options:
  --build     build the app into dist-room/ first (needed once, and again
              after any change to the source)
  --tunnel    open a cloudflared quick tunnel and print the https link to
              hand out. Without it the links are localhost and the LAN.
  --port N    port to listen on, default 5274
  --bpm N     the room's tempo, default 120. Everyone's bar lines up on it.
  --dir PATH  serve a different build directory`;

// ---------------------------------------------------------------- limits

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;   // the micro:bit channel grammar
const MAX_CHANNEL = 32;
const MAX_NICK = 24;
const MAX_CODE = 64 * 1024;                // characters of source kept per person
const MAX_FRAME = 256 * 1024;              // bytes; a 64K program, JSON-escaped, fits
const MAX_RATE = 200;                      // messages a second from one client
const MAX_CHANNELS = 2000;                 // distinct names remembered for the snapshot
const HEARTBEAT_MS = 25000;                // under a proxy's idle timeout

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.py': 'text/x-python; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------- static

// SharedArrayBuffer needs the page cross-origin isolated, and every response
// has to say so - a worker script without the embedder policy will not load
// into an isolated page.
function isolate(res) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function plain(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text + '\n');
}

function serveStatic(dir, req, res) {
  isolate(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, 'method not allowed');

  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://room');
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    return plain(res, 400, 'bad request');
  }
  if (pathname.includes('\0')) return plain(res, 400, 'bad request');

  // The bare link is the one that gets handed out, and it has to turn the
  // room on: the app only loads its network code when ?room is in the address.
  const isApp = pathname === '/' || pathname === '/index.html';
  if (isApp && !url.searchParams.has('room')) {
    const location = pathname + (url.search ? url.search + '&room' : '?room');
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (!dir || !fs.existsSync(path.join(dir, 'index.html'))) {
    return plain(res, 503, 'the app has not been built for the room yet: node bin/room.mjs --build');
  }

  let file = path.join(dir, pathname);
  if (file !== dir && !file.startsWith(dir + path.sep)) return plain(res, 403, 'forbidden');
  let stat;
  try {
    stat = fs.statSync(file);
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = fs.statSync(file);
    }
  } catch (e) {
    return plain(res, 404, 'not found');
  }

  const ext = path.extname(file).toLowerCase();
  // Hashed bundles and the drum recordings never change under a name; the
  // rest (the page, the worker's runtime) must be fresh after a rebuild.
  const fixed = pathname.startsWith('/assets/') || pathname.startsWith('/samples/');
  res.writeHead(200, {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': fixed ? 'public, max-age=3600' : 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// ---------------------------------------------------------------- the room

/**
 * Start a room. Resolves once it is listening.
 *
 *   const room = await startRoom({ port: 0, bpm: 120, dir });
 *   room.port, room.epoch, room.peers(), await room.close()
 *
 * `dir` is the built app; with none, only the relay answers. `log` gets one
 * line per join and leave.
 */
export async function startRoom({ port = 5274, bpm = 120, dir = DEFAULT_DIR, host, log = () => {} } = {}) {
  let WebSocketServer;
  try {
    ({ WebSocketServer } = await import('ws'));
  } catch (e) {
    throw new Error('the ws package is not installed (npm install)');
  }
  if (!(bpm > 0) || !Number.isFinite(bpm)) throw new Error('bpm must be a positive number');
  const root = dir ? path.resolve(dir) : null;

  const epoch = Date.now();        // bar 0 starts here, on this machine's clock
  const clients = new Map();       // ws -> { id, name, joined, n, windowAt }
  const channels = new Map();      // name -> last value
  const codes = {};                // id -> { name, text, at }; outlives its author
  const ids = new Set();

  const newId = () => {
    for (;;) {
      const id = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      if (!ids.has(id)) { ids.add(id); return id; }
    }
  };
  const peers = () => [...clients.values()].filter((c) => c.joined).map((c) => ({ id: c.id, name: c.name }));

  function uniqueName(raw, self) {
    let base = (typeof raw === 'string' ? raw : '').replace(/\s+/g, ' ').trim().slice(0, MAX_NICK).trim();
    if (!base) base = 'anon';
    const taken = new Set();
    for (const c of clients.values()) if (c !== self && c.joined) taken.add(c.name.toLowerCase());
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; ; n++) {
      const suffix = String(n);
      const name = base.slice(0, MAX_NICK - suffix.length) + suffix;
      if (!taken.has(name.toLowerCase())) return name;
    }
  }

  function send(ws, msg) {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(msg)); } catch (e) { /* a closing socket */ }
  }
  function broadcast(msg, except) {
    const text = JSON.stringify(msg);
    for (const [ws, c] of clients) {
      if (ws === except || !c.joined || ws.readyState !== 1) continue;
      try { ws.send(text); } catch (e) { /* a closing socket */ }
    }
  }

  function handle(ws, me, raw, isBinary) {
    if (isBinary) return;
    const now = Date.now();
    if (now - me.windowAt >= 1000) { me.windowAt = now; me.n = 0; }
    if (++me.n > MAX_RATE) return;

    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch (e) { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    switch (msg.t) {
      case 'ping':
        // before anything else is checked: the reply is only as good as it is prompt
        send(ws, { t: 'pong', c: msg.c, s: Date.now() });
        return;

      case 'hello': {
        const first = !me.joined;
        const name = uniqueName(msg.name, me);
        if (!first && name === me.name) return;
        me.name = name;
        me.joined = true;
        if (codes[me.id]) codes[me.id].name = name;
        if (first) {
          send(ws, {
            t: 'welcome', id: me.id, name, bpm, beatsPerBar: 4, epoch,
            peers: peers(), channels: Object.fromEntries(channels), codes,
          });
          log(`+ ${name} (${me.id})  ${peers().length} here`);
        } else {
          log(`~ ${me.id} is now ${name}`);
        }
        broadcast({ t: 'peers', peers: peers() });
        return;
      }

      case 'ch': {
        if (!me.joined) return;
        const { name, value } = msg;
        if (typeof name !== 'string' || name.length > MAX_CHANNEL || !NAME.test(name)) return;
        if (typeof value !== 'number' || !Number.isFinite(value)) return;
        if (channels.has(name) || channels.size < MAX_CHANNELS) channels.set(name, value);
        // every message goes out, repeats included: hit() is about arrival
        const relay = { t: 'ch', name, value, from: me.id };
        // the room beat it takes effect on, if the sender is on the room's
        // count: every client holds it until then, so it lands together
        if (typeof msg.beat === 'number' && Number.isFinite(msg.beat)) relay.beat = msg.beat;
        broadcast(relay, ws);
        return;
      }

      case 'code': {
        if (!me.joined) return;
        if (typeof msg.text !== 'string' || msg.text.length > MAX_CODE) return;
        const at = Date.now();
        codes[me.id] = { name: me.name, text: msg.text, at };
        broadcast({ t: 'code', from: me.id, name: me.name, text: msg.text, at }, ws);
        return;
      }

      default:
    }
  }

  const server = http.createServer((req, res) => {
    try {
      serveStatic(root, req, res);
    } catch (e) {
      try { plain(res, 500, 'server error'); } catch (e2) { res.destroy(); }
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://room').pathname; } catch (e) { /* falls through to destroy */ }
    if (pathname !== WS_PATH) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    const me = { id: newId(), name: '', joined: false, n: 0, windowAt: Date.now(), alive: true };
    clients.set(ws, me);
    ws.on('pong', () => { me.alive = true; });
    ws.on('message', (raw, isBinary) => {
      try { handle(ws, me, raw, isBinary); } catch (e) { /* one bad message is not the room's problem */ }
    });
    // an oversized frame lands here; ws closes that socket and nothing else
    ws.on('error', () => {});
    ws.on('close', () => {
      clients.delete(ws);
      if (!me.joined) return;
      log(`- ${me.name} (${me.id})  ${peers().length} here`);
      broadcast({ t: 'peers', peers: peers() });
    });
  });

  // A laptop that sleeps or walks out of wifi range never says goodbye.
  const heartbeat = setInterval(() => {
    for (const [ws, c] of clients) {
      if (!c.alive) { ws.terminate(); continue; }
      c.alive = false;
      try { ws.ping(); } catch (e) { /* closing */ }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });

  return {
    server,
    port: server.address().port,
    bpm,
    epoch,
    peers,
    channels,
    codes,
    close() {
      clearInterval(heartbeat);
      for (const ws of clients.keys()) ws.terminate();
      wss.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------- command

// The normal build is for GitHub Pages and lives under /rattle/. The room
// serves from the root of whatever host the tunnel hands out, so it gets its
// own build with its own base, in its own directory.
export function build(dir = DEFAULT_DIR) {
  const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(vite)) throw new Error('vite is not installed (npm install)');
  const r = spawnSync(process.execPath, [vite, 'build', '--base=/', '--outDir', dir, '--emptyOutDir'], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) throw new Error('the build failed');
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function banner(lines) {
  const width = Math.max(...lines.map((l) => l.length));
  const bar = '═'.repeat(width + 4);
  console.log('\n╔' + bar + '╗');
  for (const l of lines) console.log('║  ' + l.padEnd(width) + '  ║');
  console.log('╚' + bar + '╝\n');
}

const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

function openTunnel(port) {
  const local = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'].find((p) => fs.existsSync(p));
  // http2 rather than the default quic: campus networks often drop UDP, and a
  // tunnel that never connects looks exactly like one that is slow to
  const child = spawn(local || 'cloudflared', ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://localhost:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const url = new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error('cloudflared gave no link within 45s:\n' + seen.slice(-1500))), 45000);
    const read = (chunk) => {
      seen += chunk;
      const m = TUNNEL_URL.exec(seen);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? 'cloudflared is not installed (brew install cloudflared)' : e.message));
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`cloudflared exited (${code}):\n` + seen.slice(-1500))); });
  });
  return { child, url };
}

async function main(argv) {
  const opts = { port: 5274, bpm: 120, tunnel: false, build: false, dir: DEFAULT_DIR };
  const fail = (msg) => { process.stderr.write('room: ' + msg + '\n\n' + USAGE + '\n'); process.exit(2); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); return; }
    else if (a === '--tunnel') opts.tunnel = true;
    else if (a === '--build') opts.build = true;
    else if (a === '--port' || a === '--bpm') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) fail(`${a} needs a positive number`);
      opts[a.slice(2)] = n;
    } else if (a === '--dir') {
      if (!argv[i + 1]) fail('--dir needs a path');
      opts.dir = path.resolve(argv[++i]);
    } else fail(`unknown option ${a}`);
  }

  if (opts.build) build(opts.dir);
  if (!fs.existsSync(path.join(opts.dir, 'index.html'))) {
    fail(`nothing built in ${path.relative(process.cwd(), opts.dir) || '.'} - run with --build`);
  }

  const stamp = () => new Date().toTimeString().slice(0, 8);
  let room;
  try {
    room = await startRoom({ port: opts.port, bpm: opts.bpm, dir: opts.dir, log: (line) => console.log(stamp(), line) });
  } catch (e) {
    process.stderr.write('room: ' + (e.code === 'EADDRINUSE' ? `port ${opts.port} is in use (--port N for another)` : e.message) + '\n');
    process.exit(1);
  }

  let tunnel = null;
  const stop = () => {
    // by pid, and only our own child
    if (tunnel && tunnel.child.exitCode === null) { try { process.kill(tunnel.child.pid); } catch (e) { /* already gone */ } }
  };
  process.on('exit', stop);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stop(); process.exit(0); });

  console.log(`room: ${opts.bpm} bpm, 4 beats to the bar`);
  console.log(`  this machine   http://localhost:${room.port}/?room`);
  for (const ip of lanAddresses()) console.log(`  same network   http://${ip}:${room.port}/?room`);

  if (opts.tunnel) {
    console.log('  opening a tunnel…');
    tunnel = openTunnel(room.port);
    try {
      const url = await tunnel.url;
      banner(['Hand this out:', '', url, '', 'Ctrl+C here ends the room for everyone.']);
      tunnel.child.on('exit', (code) => console.log(stamp(), `! the tunnel closed (${code}) - the link above no longer works; restart to get a new one`));
    } catch (e) {
      process.stderr.write('room: no tunnel - ' + e.message + '\n      the local links above still work.\n');
    }
  } else {
    console.log('  (the same-network link is plain http, so browsers there run without the shared-memory clock; --tunnel gives an https link)');
  }
}

const invoked = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) main(process.argv.slice(2)).catch((e) => { process.stderr.write('room: ' + e.message + '\n'); process.exit(1); });
