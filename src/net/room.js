// A room: everyone at the same address with ?room in it.
//
// Unlisted, like the suggestions: main.js loads this file only when the
// address asks for it, and nothing of it is in index.html.
//
// Three things travel. Channels: send("x", 0.7) on one machine is mb("x") and
// hit("x") on all the others, down the same pipe a micro:bit reading takes.
// The clock: each page works out how far its own clock is from the server's,
// so that music started from silence starts on the same bar line everywhere
// (sync.js). And the code each player last ran, to read or to take.
//
// The server (bin/room.mjs) is a relay with a clock. It decides nothing.

import { wallMs } from '../clock.js';
import { getPref, setPref } from '../prefs.js';
import { pingSample, bestSample, gridOf, downbeat as placeDownbeat, isChannel } from './sync.js';
import { mountPanel } from './panel.js';

const BURST = 8;             // pings on connecting
const BURST_GAP = 120;       // ms between them
const KEEP_GAP = 8000;       // then one every so often, to follow drift
const WINDOW = 90000;        // samples older than this are not believed
const MAX_CODE = 64 * 1024;
const RETRY = [500, 1000, 2000, 4000, 8000];

export function mount({ view, aside, engine, say, toWorker }) {
  const state = {
    status: 'connecting',     // connecting | open | closed
    id: null,
    name: getPref('roomName') || '',
    named: !!getPref('roomName'),
    grid: null,
    peers: [],                // [{id, name}], ourselves included
    codes: new Map(),         // id -> {name, text, at}
    channels: new Map(),      // name -> {value, from, n}
    clock: null,              // the ping sample in use: {offset, rtt, at}
    late: 0,                  // readings that arrived after their beat
    retryAt: 0,
  };
  // someone who has not said who they are still needs telling apart
  if (!state.name) state.name = 'player' + Math.floor(10 + Math.random() * 90);

  const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/room/ws';
  let ws = null;
  let attempt = 0;
  let samples = [];
  let pingTimer = null;
  let retryTimer = null;
  let lastCode = null;        // what we last ran, to say again after a reconnect
  let lostSaid = false;

  const panel = mountPanel({
    aside, state,
    onName: rename,
    onTake: take,
    serverNow: () => (state.clock ? wallMs() + state.clock.offset : null),
  });

  // ------------------------------------------------------------ the socket

  const out = (msg) => {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; }
    return false;
  };

  function connect() {
    clearTimeout(retryTimer);
    state.status = 'connecting';
    panel.draw();
    let sock;
    try {
      sock = new WebSocket(url);
    } catch (e) {
      retry();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      out({ t: 'hello', name: state.name });
      samples = [];
      pings(BURST);
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      let m;
      try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m && typeof m === 'object') receive(m);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      clearTimeout(pingTimer);
      if (state.status === 'open' && !lostSaid) {
        lostSaid = true;
        say('room: lost the connection - trying again. The music carries on, and channels hold their last value.', 'warn');
      }
      retry();
    };
    sock.onerror = () => { /* onclose follows, and does the work */ };
  }

  function retry() {
    state.status = 'closed';
    const ms = RETRY[Math.min(attempt, RETRY.length - 1)] * (0.75 + Math.random() * 0.5);
    attempt += 1;
    state.retryAt = performance.now() + ms;
    panel.draw();
    retryTimer = setTimeout(connect, ms);
  }

  // ------------------------------------------------------------- the clock

  function pings(n) {
    clearTimeout(pingTimer);
    if (!out({ t: 'ping', c: wallMs() })) return;
    pingTimer = setTimeout(() => pings(n - 1), n > 1 ? BURST_GAP : KEEP_GAP);
  }

  function pong(m) {
    const r = wallMs();
    if (typeof m.c !== 'number' || typeof m.s !== 'number') return;
    samples.push(pingSample(m.c, m.s, r));
    samples = samples.filter((x) => r - x.at <= WINDOW).slice(-64);
    state.clock = bestSample(samples, r, WINDOW);
    panel.draw();
  }

  // ---------------------------------------------------------------- inbound

  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

  function setPeers(list) {
    state.peers = (Array.isArray(list) ? list : [])
      .filter((p) => p && typeof p.id === 'string')
      .map((p) => ({ id: p.id, name: text(p.name, 32) || '?' }));
    const here = new Set(state.peers.map((p) => p.id));
    for (const id of [...state.codes.keys()]) if (!here.has(id)) state.codes.delete(id);
  }

  function setCode(id, c) {
    if (typeof id !== 'string' || !c || typeof c.text !== 'string') return;
    state.codes.set(id, { name: text(c.name, 32) || '?', text: c.text.slice(0, MAX_CODE), at: Number(c.at) || 0 });
  }

  // A channel value from the room goes where a board's reading goes. With a
  // beat on it, the runtime holds it until this machine reaches that beat.
  function channel(name, value, from, beat) {
    if (!isChannel(name, value)) return;
    const had = state.channels.get(name);
    state.channels.set(name, { value, from, n: (had ? had.n : 0) + 1 });
    const msg = { type: 'mb', name, value };
    if (typeof beat === 'number' && Number.isFinite(beat)) msg.beat = beat;
    toWorker(msg);
    panel.drawChannels();
  }

  // The welcome carries every channel's last value. Those are values to hold,
  // not things that just happened: mb() should read them, and hit() should
  // not fire for a trigger sent before we joined, or before a reconnect.
  function held(name, value) {
    if (!isChannel(name, value)) return;
    const had = state.channels.get(name);
    if (had && had.value === value) return;
    state.channels.set(name, { value, from: '', n: had ? had.n : 0 });
    toWorker({ type: 'mb', name, value, quiet: true });
    panel.drawChannels();
  }

  function receive(m) {
    if (m.t === 'pong') { pong(m); return; }
    if (m.t === 'ch') { channel(m.name, m.value, text(m.from, 64), m.beat); return; }
    if (m.t === 'peers') {
      const before = new Map(state.peers.map((p) => [p.id, p.name]));
      setPeers(m.peers);
      if (state.status === 'open') {
        for (const p of state.peers) if (!before.has(p.id) && p.id !== state.id) say('room: ' + p.name + ' joined');
        const now = new Set(state.peers.map((p) => p.id));
        for (const [id, name] of before) if (!now.has(id) && id !== state.id) say('room: ' + name + ' left');
      }
      panel.draw();
      return;
    }
    if (m.t === 'code') {
      setCode(m.from, m);
      panel.draw();
      return;
    }
    if (m.t !== 'welcome') return;

    state.id = text(m.id, 64);
    state.grid = gridOf(m);
    setPeers(m.peers);
    // the server may have changed the name to keep it unique
    const me = state.peers.find((p) => p.id === state.id);
    if (me) state.name = me.name;
    state.codes.clear();
    if (m.codes && typeof m.codes === 'object') {
      for (const id of Object.keys(m.codes)) setCode(id, m.codes[id]);
    }
    if (m.channels && typeof m.channels === 'object') {
      for (const name of Object.keys(m.channels)) held(name, m.channels[name]);
    }
    if (state.grid) toWorker({ type: 'room', bpm: state.grid.bpm });
    const others = state.peers.filter((p) => p.id !== state.id).length;
    say('room: ' + (attempt || lostSaid ? 'back in' : 'in') + ' as ' + state.name +
        (state.grid ? ' · ' + state.grid.bpm + ' bpm' : '') +
        ' · ' + (others ? others + ' other' + (others > 1 ? 's' : '') + ' here' : 'nobody else here yet'), 'ok');
    if (!state.grid) say('room: the server sent no tempo, so there is no shared downbeat', 'warn');
    state.status = 'open';
    attempt = 0;
    lostSaid = false;
    if (lastCode !== null) out({ t: 'code', text: lastCode });
    panel.draw();
  }

  // ---------------------------------------------------------------- actions

  // A new name is a new hello, and the protocol has one hello per connection.
  function rename(name) {
    name = name.trim().slice(0, 32);
    if (!name) return;
    setPref('roomName', name);
    state.named = true;
    if (name === state.name && state.status === 'open') { panel.draw(); return; }
    state.name = name;
    attempt = 0;
    if (ws) { const old = ws; ws = null; clearTimeout(pingTimer); old.close(); }
    connect();
  }

  // Someone else's code, into the editor as one ordinary edit: undo brings
  // back what was there. It is not run - that is for whoever took it to do.
  function take(id) {
    const c = state.codes.get(id);
    if (!c) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: c.text },
      selection: { anchor: 0 },
      userEvent: 'input.room',
      scrollIntoView: true,
    });
    view.focus();
    say('room: this is what ' + c.name + ' last ran - undo brings yours back, Run plays it', 'ok');
  }

  // ------------------------------------------------- what main.js calls

  // To put a note on a wall-clock time, the audio clock has to be matched to
  // the wall clock, and that match is only worth anything once it has settled.
  // A context that has just been resumed says "running" and ticks once, then
  // stalls while the sound card starts - 30ms on a good day, over a second in
  // a tab that was in the background. So the two clocks are compared every
  // few milliseconds, always, and the match counts as settled when a window
  // of those comparisons agree.
  //
  // The audio clock also only moves when the sound card asks for a block, so
  // any one reading is up to a block stale. The freshest reading in the
  // window is the one that had just been updated: the largest difference.
  const WATCH = 20;            // ms between comparisons
  const SPAN = 240;            // the window that has to agree
  const AGREE = 15;            // ...to within this many ms
  let watch = [];              // [{at, d}]: d = audio clock - performance.now(), in ms
  const ctx = engine.ctx;
  ctx.addEventListener('statechange', () => { watch = []; });
  setInterval(() => {
    const at = performance.now();
    if (ctx.state !== 'running') { watch = []; return; }
    watch.push({ at, d: ctx.currentTime * 1000 - at });
    while (watch.length && at - watch[0].at > SPAN) watch.shift();
  }, WATCH);

  // -> the settled difference in ms, or null if it has not settled
  function settled() {
    const at = performance.now();
    if (ctx.state !== 'running' || watch.length < 6) return null;
    if (at - watch[watch.length - 1].at > 4 * WATCH || watch[watch.length - 1].at - watch[0].at < SPAN * 0.6) return null;
    let lo = Infinity;
    let hi = -Infinity;
    let recent = -Infinity;       // the freshest reading in the newer half
    for (const w of watch) {
      if (w.d < lo) lo = w.d;
      if (w.d > hi) hi = w.d;
      if (at - w.at <= SPAN / 2 && w.d > recent) recent = w.d;
    }
    // The whole window has to agree, but the answer comes from its newer
    // half: the tail of a start-up stall can sit inside the tolerance at the
    // old end of the window, and it is the wrong end to believe.
    return hi - lo <= AGREE && recent > -Infinity ? recent : null;
  }

  // A browser will not start audio before the page has been touched. The
  // first touch of any kind starts it, so that by the first Run the clocks
  // have usually long since settled and nobody waits.
  const wake = () => { ctx.resume(); };
  addEventListener('pointerdown', wake, { capture: true, once: true });
  addEventListener('keydown', wake, { capture: true, once: true });

  // main.js asks before a Run: true means "not yet - I will call you back".
  let holding = false;
  let gaveUp = false;
  function hold(again) {
    if (!state.clock || !state.grid || state.status !== 'open') return false;
    if (settled() !== null) return false;
    if (gaveUp) { gaveUp = false; return false; }
    if (holding) return true;
    holding = true;
    const began = performance.now();
    const look = () => {
      const ok = settled() !== null;
      // Two seconds without a steady audio clock is a browser refusing to
      // play, or a tab nobody is looking at: run anyway, off the grid.
      if (ok || performance.now() - began > 2000) {
        holding = false;
        gaveUp = !ok;
        again();
        return;
      }
      setTimeout(look, WATCH);
    };
    look();
    return true;
  }

  // Where the room's next bar line falls on this page's audio clock.
  function downbeat() {
    if (!state.clock || !state.grid || state.status !== 'open') return null;
    const d = settled();
    if (d === null) return null;
    return placeDownbeat({
      serverNow: wallMs() + state.clock.offset,
      audioNow: (performance.now() + d) / 1000 - engine.t0,
      latency: engine.latency(),
      grid: state.grid,
    });
  }

  // send() in the program. beat is the room beat it lands on, when the
  // program is on the room's count; everyone holds it until then.
  function send(name, value, beat) {
    if (!isChannel(name, value)) return;
    const had = state.channels.get(name);
    state.channels.set(name, { value, from: state.id, n: (had ? had.n : 0) + 1 });
    panel.drawChannels();
    const msg = { t: 'ch', name, value };
    if (typeof beat === 'number' && Number.isFinite(beat)) msg.beat = beat;
    out(msg);
  }

  // The worker: a reading turned up after the beat it was for had already
  // been computed here. It is heard on the next pass instead.
  function late() {
    state.late += 1;
    panel.draw();
  }

  // A Run that worked: what everyone else can now read.
  function ran(code) {
    if (typeof code !== 'string' || code.length > MAX_CODE) return;
    lastCode = code;
    out({ t: 'code', text: code });
  }

  connect();

  return {
    state, send, ran, downbeat, hold, late,
    // for the browser tests
    serverNow: () => (state.clock ? wallMs() + state.clock.offset : null),
  };
}
