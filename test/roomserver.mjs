// The room server: bin/room.mjs, the relay a class plays through.
//
// Both halves of it, against the real thing on a real socket. The relay: who
// is told what, and what is refused. The static side: the two headers the
// page cannot be isolated without, and the redirect that turns a bare link
// into a room.
//
// Needs the ws package, an optional dependency. Without it the file skips,
// unless RATTLE_REQUIRE_ROOM is set, which CI does so that a missing package
// cannot pass for a passing test.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ok, report } from './lib.mjs';

let WebSocket;
try {
  ({ WebSocket } = await import('ws'));
} catch (e) {
  if (process.env.RATTLE_REQUIRE_ROOM) {
    console.log('FAIL ws is not installed, and RATTLE_REQUIRE_ROOM is set');
    process.exit(1);
  }
  console.log('skipped: ws is not installed (npm install)');
  process.exit(0);
}

const { startRoom, WS_PATH } = await import('../bin/room.mjs');

// a stand-in for the build: the file types the app is made of
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-room-'));
fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>rattle</title>');
fs.writeFileSync(path.join(dir, 'docs.html'), '<!doctype html><title>docs</title>');
fs.writeFileSync(path.join(dir, 'micropython.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]));
fs.writeFileSync(path.join(dir, 'micropython.mjs'), 'export {};\n');
fs.mkdirSync(path.join(dir, 'assets'));
fs.writeFileSync(path.join(dir, 'assets', 'runtime-abc123.py'), 'pass\n');
fs.writeFileSync(path.join(dir, 'assets', 'main-abc123.js'), '1;\n');
fs.writeFileSync(path.join(os.tmpdir(), 'rattle-room-outside.txt'), 'not yours');

const logged = [];
const room = await startRoom({ port: 0, bpm: 96, dir, host: '127.0.0.1', log: (l) => logged.push(l) });
const base = `http://127.0.0.1:${room.port}`;

// A client that keeps everything it is sent, so a test can wait for a message
// or assert that none came.
function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${room.port}${WS_PATH}`);
  const inbox = [];
  const waiting = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const i = waiting.findIndex((w) => w.test(msg));
    if (i === -1) inbox.push(msg);
    else waiting.splice(i, 1)[0].resolve(msg);
  });
  const c = {
    ws,
    inbox,
    open: new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }),
    closed: new Promise((resolve) => ws.once('close', resolve)),
    send: (msg) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    /** the next message matching `test`, already arrived or not */
    next(test, ms = 2000) {
      const i = inbox.findIndex(test);
      if (i !== -1) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { test, resolve };
        waiting.push(w);
        setTimeout(() => {
          const j = waiting.indexOf(w);
          if (j !== -1) { waiting.splice(j, 1); reject(new Error('timed out waiting for a message')); }
        }, ms);
      });
    },
    type: (t, ms) => c.next((m) => m.t === t, ms),
    /** round trip a ping: everything this client sent before it has been handled */
    async settle() {
      const tag = Math.random();
      c.send({ t: 'ping', c: tag });
      await c.next((m) => m.t === 'pong' && m.c === tag);
    },
  };
  return c;
}

async function join(name) {
  const c = client();
  await c.open;
  c.send({ t: 'hello', name });
  c.welcome = await c.type('welcome');
  return c;
}

// Has everything the room was sent by `senders` reached `receiver`? A ping
// from each sender is handled after their earlier messages, and one from the
// receiver is answered after those broadcasts were queued for it.
async function flushed(receiver, ...senders) {
  for (const s of senders) await s.settle();
  await receiver.settle();
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------------ joining

const before = Date.now();
const ana = await join('ana');
{
  const w = ana.welcome;
  ok(typeof w.id === 'string' && w.id.length >= 3 && w.id.length <= 8, 'welcome carries a short id', JSON.stringify(w.id));
  ok(w.bpm === 96 && w.beatsPerBar === 4, 'and the room tempo: the bpm it was started with, 4 beats to the bar');
  ok(Number.isFinite(w.epoch) && w.epoch <= before && before - w.epoch < 60000, 'and an epoch on the server clock, fixed before anyone joined');
  ok(w.epoch === room.epoch, 'the same epoch the server reports');
  ok(Array.isArray(w.peers) && sameJson(w.peers, [{ id: w.id, name: 'ana' }]), 'peers lists who is here, as {id, name}', JSON.stringify(w.peers));
  ok(sameJson(w.channels, {}) && sameJson(w.codes, {}), 'channels and codes start empty');
  const p = await ana.type('peers');
  ok(sameJson(p.peers, w.peers), 'a join is announced to everyone as peers');
}

const ben = await join('ben');
{
  ok(ben.welcome.id !== ana.welcome.id, 'a second client gets a different id');
  ok(ben.welcome.epoch === ana.welcome.epoch, 'and the same epoch: one bar line for the room');
  const p = await ana.type('peers');
  ok(sameJson(p.peers.map((x) => x.name), ['ana', 'ben']), 'the first client hears the second arrive', JSON.stringify(p.peers));
  await ben.type('peers');
}

// ------------------------------------------------------------ the clock

{
  const t0 = Date.now();
  ana.send({ t: 'ping', c: 12345.5 });
  const pong = await ana.type('pong');
  const t1 = Date.now();
  ok(pong.c === 12345.5, 'pong echoes the client stamp untouched');
  ok(Number.isFinite(pong.s) && pong.s >= t0 && pong.s <= t1, 'and adds the server clock, read while answering');
  await flushed(ben, ana);
  ok(!ben.inbox.some((m) => m.t === 'pong'), 'a pong goes to the one who asked');

  // before hello too: a client measures its offset before it has a name
  const raw = client();
  await raw.open;
  raw.send({ t: 'ping', c: 1 });
  const early = await raw.type('pong');
  ok(early.c === 1, 'ping is answered before hello');
  raw.send({ t: 'ch', name: 'sneak', value: 1 });
  raw.send({ t: 'code', text: 'play(60)' });
  await flushed(ana, raw);
  ok(!ana.inbox.length && !room.channels.has('sneak'), 'but nothing else is relayed from a client that has not said hello');
  raw.ws.close();
  await raw.closed;
}

// ------------------------------------------------------------ channels

{
  ana.send({ t: 'ch', name: 'ana_x', value: 0.7 });
  const m = await ben.type('ch');
  ok(sameJson(m, { t: 'ch', name: 'ana_x', value: 0.7, from: ana.welcome.id }), 'a channel reaches the others as {t, name, value, from}', JSON.stringify(m));

  ana.send({ t: 'ch', name: 'go', value: 1 });
  ana.send({ t: 'ch', name: 'go', value: 1 });
  ana.send({ t: 'ch', name: 'go', value: 1 });
  await flushed(ben, ana);
  const gos = ben.inbox.filter((x) => x.t === 'ch' && x.name === 'go');
  ok(gos.length === 3, 'a repeated value is forwarded every time: hit() is about arrival', `${gos.length} of 3`);
  ben.inbox.length = 0;
  ok(!ana.inbox.some((x) => x.t === 'ch'), 'the sender is not sent its own channel back');

  // A send from a program on the room's count names the beat it lands on.
  // The relay passes that on as it came, and nothing else.
  ana.send({ t: 'ch', name: 'go', value: 1, beat: 548.25, extra: 'no' });
  const stamped = await ben.type('ch');
  ok(sameJson(stamped, { t: 'ch', name: 'go', value: 1, from: ana.welcome.id, beat: 548.25 }), 'a beat on a channel is relayed, and only the beat', JSON.stringify(stamped));
  ana.send({ t: 'ch', name: 'go', value: 1, beat: 'soon' });
  const unstamped = await ben.type('ch');
  ok(!('beat' in unstamped) && unstamped.name === 'go', 'a beat that is not a number is dropped, and the reading still relayed', JSON.stringify(unstamped));
  ben.inbox.length = 0;

  const bad = [
    { t: 'ch', name: 'two words', value: 1 },
    { t: 'ch', name: '9lives', value: 1 },
    { t: 'ch', name: '', value: 1 },
    { t: 'ch', name: 'x'.repeat(33), value: 1 },
    { t: 'ch', name: 'nan', value: null },
    { t: 'ch', name: 'str', value: '0.5' },
    { t: 'ch', name: 'inf', value: 1e999 },
    { t: 'ch', name: 12, value: 1 },
    { t: 'ch', value: 1 },
    { t: 'ch', name: 'novalue' },
    { t: 'nonsense', name: 'x', value: 1 },
    'not json at all',
    '[1,2,3]',
    'null',
    '"ch"',
  ];
  for (const b of bad) ana.send(b);
  ana.ws.send(Buffer.from([1, 2, 3]));                       // a binary frame
  ana.send({ t: 'ch', name: 'x'.repeat(32), value: -3.5 });  // the longest legal name; range is the client's business
  await flushed(ben, ana);
  const got = ben.inbox.filter((x) => x.t === 'ch');
  ok(got.length === 1 && got[0].name.length === 32 && got[0].value === -3.5, `${bad.length + 1} malformed messages are dropped and the one good one after them arrives`, JSON.stringify(got.map((x) => x.name.slice(0, 12))));
  ben.inbox.length = 0;
  ok(ana.ws.readyState === 1, 'and the client that sent them is still connected');

  ben.send({ t: 'ch', name: 'ana_x', value: 0.2 });
  const back = await ana.type('ch');
  ok(back.value === 0.2 && back.from === ben.welcome.id, 'anyone may write a channel; from says who did');
}

// ------------------------------------------------------------ code

const PROGRAM = '@live_loop("a")\ndef a():\n    play(60)\n    sleep(1)\n';
{
  const t0 = Date.now();
  ana.send({ t: 'code', text: PROGRAM });
  const m = await ben.type('code');
  ok(m.from === ana.welcome.id && m.name === 'ana' && m.text === PROGRAM, 'code reaches the others with its author');
  ok(Number.isFinite(m.at) && m.at >= t0 && m.at <= Date.now(), 'stamped with the server clock');

  ana.send({ t: 'code', text: 'x'.repeat(64 * 1024 + 1) });
  ana.send({ t: 'code', text: 42 });
  ana.send({ t: 'code' });
  await flushed(ben, ana);
  ok(!ben.inbox.some((x) => x.t === 'code'), 'code over 64K, or not a string, is dropped');
  ok(room.codes[ana.welcome.id].text === PROGRAM, 'and the last good program is still the one kept');

  const big = 'y'.repeat(64 * 1024);
  ana.send({ t: 'code', text: big });
  const m2 = await ben.type('code');
  ok(m2.text.length === 64 * 1024, 'exactly 64K is accepted');
  ana.send({ t: 'code', text: PROGRAM });
  await ben.type('code');
}

// ------------------------------------------------------------ late joiner

const cat = await join('cat');
{
  const w = cat.welcome;
  ok(w.channels.ana_x === 0.2 && w.channels.go === 1 && w.channels['x'.repeat(32)] === -3.5, 'a late joiner gets the last value of every channel', JSON.stringify(Object.keys(w.channels).map((k) => k.slice(0, 8))));
  ok(!('two words' in w.channels) && !('nan' in w.channels) && !('sneak' in w.channels), 'and none of the refused ones');
  const c = w.codes[ana.welcome.id];
  ok(c && c.name === 'ana' && c.text === PROGRAM && Number.isFinite(c.at), 'and the code each person last ran, as {name, text, at}');
  ok(sameJson(w.peers.map((x) => x.name), ['ana', 'ben', 'cat']), 'and everyone who is here');
  await ana.type('peers'); await ben.type('peers'); await cat.type('peers');
}

// ------------------------------------------------------------ names

{
  const twin = await join('  Ana  ');
  ok(twin.welcome.name === 'Ana2' && twin.welcome.peers.some((p) => p.id === twin.welcome.id && p.name === 'Ana2'), 'a taken name gets a number, whatever its case', twin.welcome.name);
  const triplet = await join('ana');
  ok(triplet.welcome.name === 'ana3', 'and the next one the next number', triplet.welcome.name);
  const long = await join('n'.repeat(60));
  ok(long.welcome.name === 'n'.repeat(24), 'a name is cut to 24 characters', String(long.welcome.name.length));
  const long2 = await join('n'.repeat(60));
  ok(long2.welcome.name === 'n'.repeat(23) + '2' && long2.welcome.name.length === 24, 'and stays 24 when it needs a number too', long2.welcome.name);
  const blank = await join('   ');
  ok(blank.welcome.name === 'anon', 'no name at all is anon', blank.welcome.name);
  const none = client();
  await none.open;
  none.send({ t: 'hello' });
  ok((await none.type('welcome')).name === 'anon2', 'and a missing one the same');

  for (const c of [ana, ben, cat]) c.inbox.length = 0;
  for (const c of [twin, triplet, long, long2, blank, none]) { c.ws.close(); await c.closed; }
  await flushed(ana, ben);
  const last = ana.inbox.filter((m) => m.t === 'peers').pop();
  ok(last && sameJson(last.peers.map((x) => x.name), ['ana', 'ben', 'cat']), 'each leave is announced; the room is back to three', last && JSON.stringify(last.peers.map((x) => x.name)));
  for (const c of [ana, ben, cat]) c.inbox.length = 0;

  // a second hello renames, and a freed name can be taken again
  cat.send({ t: 'hello', name: 'Ana2' });
  const p = await ana.type('peers');
  ok(sameJson(p.peers.map((x) => x.name), ['ana', 'ben', 'Ana2']) && p.peers[2].id === cat.welcome.id, 'a second hello renames, keeping the id');
  await flushed(cat, cat);
  ok(!cat.inbox.some((m) => m.t === 'welcome'), 'without a second welcome');
  for (const c of [ana, ben, cat]) c.inbox.length = 0;
}

// ------------------------------------------------------------ leaving

{
  const id = ben.welcome.id;
  ben.send({ t: 'code', text: 'play(72)\n' });
  await ana.type('code');
  ben.ws.close();
  await ben.closed;
  const p = await ana.type('peers');
  ok(!p.peers.some((x) => x.id === id) && p.peers.length === 2, 'a leave is announced to those who remain');
  const dan = await join('dan');
  ok(dan.welcome.codes[id] && dan.welcome.codes[id].text === 'play(72)\n' && dan.welcome.codes[id].name === 'ben', 'the code of someone who left is still there for whoever joins next');
  ok(logged.some((l) => l.startsWith('+ ana')) && logged.some((l) => l.startsWith('- ben')), 'joins and leaves are logged, a line each');
  dan.ws.close();
  await dan.closed;
  await ana.type('peers'); await ana.type('peers');
}

// ------------------------------------------------------------ abuse

{
  // one frame past the size cap closes that socket and nobody else's
  const lout = await join('lout');
  await ana.type('peers');
  lout.send({ t: 'code', text: 'z'.repeat(300 * 1024) });
  await lout.closed;
  const p = await ana.type('peers');
  ok(!p.peers.some((x) => x.name === 'lout'), 'a frame over the size cap disconnects its sender');
  ok(ana.ws.readyState === 1 && cat.ws.readyState === 1, 'and only its sender');

  // the rate cap: far more than a second's worth in one burst
  ana.inbox.length = 0; cat.inbox.length = 0;
  for (let i = 0; i < 1000; i++) ana.send({ t: 'ch', name: 'flood', value: i });
  await new Promise((r) => setTimeout(r, 1100));        // into the next window, where pings are answered again
  await flushed(cat, ana);
  const n = cat.inbox.filter((m) => m.t === 'ch' && m.name === 'flood').length;
  ok(n > 0 && n <= 400, 'a flood from one client is thinned to the rate cap', `${n} of 1000 relayed`);
  cat.inbox.length = 0;
  ana.send({ t: 'ch', name: 'after', value: 1 });
  ok((await cat.type('ch')).name === 'after', 'and that client is heard again once it slows down');

  // the socket lives at one path
  const lost = new WebSocket(`ws://127.0.0.1:${room.port}/somewhere/else`);
  const refused = await new Promise((resolve) => { lost.once('open', () => resolve(false)); lost.once('error', () => resolve(true)); });
  ok(refused, 'an upgrade anywhere but /room/ws is refused');
}

// ------------------------------------------------------------ the pages

{
  const get = (p, opts = {}) => fetch(base + p, { redirect: 'manual', ...opts });
  const isolated = (r) => r.headers.get('cross-origin-opener-policy') === 'same-origin' && r.headers.get('cross-origin-embedder-policy') === 'require-corp';

  const bare = await get('/');
  ok(bare.status === 302 && bare.headers.get('location') === '/?room', 'the bare link redirects to ?room', `${bare.status} ${bare.headers.get('location')}`);
  const named = await get('/index.html');
  ok(named.status === 302 && named.headers.get('location') === '/index.html?room', 'so does /index.html');
  const withQuery = await get('/?open=05-signals');
  ok(withQuery.status === 302 && withQuery.headers.get('location') === '/?open=05-signals&room', 'a query already there is kept', String(withQuery.headers.get('location')));
  ok(isolated(bare), 'the redirect carries the isolation headers too');

  const page = await get('/?room');
  ok(page.status === 200 && (await page.text()).includes('<title>rattle</title>'), '/?room is the app');
  ok(isolated(page), 'with COOP same-origin and COEP require-corp');
  ok(page.headers.get('content-type').startsWith('text/html'), 'as text/html');
  ok(page.headers.get('cache-control') === 'no-cache', 'never served stale, so a rebuild mid-class reaches everyone');
  ok((await get('/?room=1&x=2')).status === 200 && (await get('/index.html?room')).status === 200, 'however ?room is spelt');

  const docs = await get('/docs.html');
  ok(docs.status === 200 && isolated(docs), 'other pages are served as they are, isolated, with no redirect');

  const types = [
    ['/micropython.wasm', 'application/wasm'],
    ['/micropython.mjs', 'text/javascript'],
    ['/assets/runtime-abc123.py', 'text/x-python'],
    ['/assets/main-abc123.js', 'text/javascript'],
  ];
  let right = 0;
  const wrong = [];
  for (const [p, type] of types) {
    const r = await get(p);
    if (r.status === 200 && r.headers.get('content-type').startsWith(type) && isolated(r)) right++;
    else wrong.push(`${p}: ${r.status} ${r.headers.get('content-type')}`);
  }
  ok(right === types.length, '.wasm, .mjs, .py and .js each get their content type, isolated', wrong.join('; '));
  const wasm = new Uint8Array(await (await get('/micropython.wasm')).arrayBuffer());
  ok(wasm.length === 4 && wasm[1] === 0x61, 'binary files arrive byte for byte');
  ok((await get('/assets/main-abc123.js')).headers.get('cache-control').includes('max-age'), 'hashed assets may be cached');

  const missing = await get('/nope.js');
  ok(missing.status === 404 && isolated(missing), 'a missing file is a 404, still isolated');
  const escape = await get('/..%2Frattle-room-outside.txt');
  const escape2 = await get('/%2e%2e/%2e%2e/etc/passwd');
  ok(escape.status !== 200 && escape2.status !== 200, 'nothing outside the build directory is served', `${escape.status} ${escape2.status}`);
  ok((await get('/?room', { method: 'POST' })).status === 405, 'and only GET');
  const head = await get('/micropython.wasm', { method: 'HEAD' });
  ok(head.status === 200 && head.headers.get('content-length') === '4', 'HEAD answers with the length and no body');
  ok((await get(WS_PATH)).status === 404, 'the relay path is not a page');
}

// no build directory: the relay still runs, and the page says what to do
{
  const empty = await startRoom({ port: 0, dir: path.join(dir, 'not-built'), host: '127.0.0.1' });
  const r = await fetch(`http://127.0.0.1:${empty.port}/?room`);
  ok(r.status === 503 && (await r.text()).includes('--build'), 'with nothing built, the page says to build');
  ok(empty.bpm === 120, 'and the tempo defaults to 120');
  await empty.close();
  let threw = '';
  try { await startRoom({ port: 0, bpm: 0, dir }); } catch (e) { threw = e.message; }
  ok(threw.includes('bpm'), 'a tempo of 0 is refused at start');
}

ok(room.peers().length === 2, 'the server counts the two still connected', String(room.peers().length));
await room.close();
ok(ana.ws.readyState !== 1 || (await ana.closed, true), 'closing the room closes its sockets');

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(path.join(os.tmpdir(), 'rattle-room-outside.txt'), { force: true });
report('room server check');
process.exit(process.exitCode || 0);
