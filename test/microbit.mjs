// The micro:bit channel: the line parser, and what mb()/hit() mean.
//
// Students write the board program themselves, so the parser has to forgive
// what it safely can and name what it cannot. Both halves are tested without
// hardware - the parser is pure, and readings are injected into the real
// scheduler exactly where the main thread injects them.

import { transform } from '../src/transform.js';
import { parseLine, formatLine, MicroBit } from '../src/microbit.js';
import { micropython, ok, report } from './lib.mjs';

const { mp, runtime } = await micropython();

// ------------------------------------------------------------- the parser
const p = (line) => JSON.stringify(parseLine(line));

ok(p('tilt_x,0.5') === '{"name":"tilt_x","value":0.5}', 'name,value is a reading');
ok(p('x, -0.25 ') === '{"name":"x","value":-0.25}', 'whitespace around the value is fine');
ok(p('tilt_x,0.5\r') === '{"name":"tilt_x","value":0.5}', 'a CRLF board is fine');
ok(p('clap') === '{"name":"clap","value":1}', 'a bare name is a trigger worth 1');
ok(p('a,True') === '{"name":"a","value":1}', "MicroPython's True survives");
ok(p('b,false') === '{"name":"b","value":0}', 'and false');
ok(p('w,1e-3') === '{"name":"w","value":0.001}', 'exponent notation is a number');
ok(parseLine('') === null && parseLine('   ') === null, 'blank lines are ignored');
ok(parseLine('# my board') === null, 'a comment line is ignored');

// what it must NOT swallow, since the student has to be told
ok(/not a channel name/.test(p('bad name,1')), 'a name with a space is reported, not dropped');
ok(/not a number/.test(p('y,abc')), 'a value that is not a number is reported');
ok(/y/.test(p('y,abc')), 'and the report names the channel', p('y,abc'));

// -------------------------------------------------------- the reading stream
// Every line is a reading, including one whose value repeats. hit() counts
// arrivals, so collapsing repeats made a button work exactly once and then
// never again - the bug that made the first build look like it did nothing.
const seen = [];
const board = new MicroBit((name, value) => seen.push(`${name}=${value}`), () => {});
board.connected = true;
board.feed('tilt_x, 0.1\na,1\n');
board.feed('a,1\n');
board.feed('a,1\n');
ok(seen.filter(x => x === 'a=1').length === 3,
   'three identical presses are three readings, not one',
   seen.join(' '));

// lines split across chunks, as a real serial read delivers them
const split = [];
const b2 = new MicroBit((name, value) => split.push(`${name}=${value}`), () => {});
b2.connected = true;
b2.feed('til');
b2.feed('t_x, 0.2\nlig');
b2.feed('ht, 0.9\n');
ok(split.join() === 'tilt_x=0.2,light=0.9',
   'a reading split across chunks is reassembled', split.join(' '));

// a board that never sends a newline must not grow the buffer forever
const b3 = new MicroBit(() => {}, () => {});
b3.connected = true;
for (let i = 0; i < 50; i++) b3.feed('x'.repeat(500));
ok(b3.buf.length <= 4096, 'a board with no newlines cannot grow the buffer without bound',
   `buffer ${b3.buf.length} bytes after 25kB of silence`);

// ------------------------------------------------------- the other direction
// send() in a program becomes a line down the cable, in the board's own format.
ok(formatLine('flash', 1) === 'flash,1\n', 'a send is a name,value line', JSON.stringify(formatLine('flash', 1)));
ok(formatLine('glow', 1 / 3) === 'glow,0.3333\n', 'a long fraction is cut to four places', JSON.stringify(formatLine('glow', 1 / 3)));
ok(parseLine(formatLine('glow', 0.25)).value === 0.25, 'what goes out reads back as what was sent');
for (const [name, value, what] of [['bad name', 1, 'a name with a space'], ['a\x03', 1, 'a control byte'],
  ['x\ny', 1, 'a newline in a name'], ['x', NaN, 'nan'], ['x', Infinity, 'infinity'], [7, 1, 'a name that is not text']]) {
  ok(formatLine(name, value) === null, `${what} never reaches the cable`);
}

// a stand-in for the Web Serial port: collects what is written to it
function fakePort() {
  const wrote = [];
  let locked = false;
  return {
    wrote,
    get locked() { return locked; },
    writable: {
      getWriter() {
        locked = true;
        return {
          write: (bytes) => { wrote.push(new TextDecoder().decode(bytes)); return Promise.resolve(); },
          releaseLock: () => { locked = false; },
        };
      },
    },
    close: () => (locked ? Promise.reject(new Error('locked')) : Promise.resolve()),
  };
}
const outLog = [];
const tx = new MicroBit(() => {}, (text) => outLog.push(text));
ok(tx.send('flash', 1) === false, 'a send with no board connected goes nowhere, quietly');
tx.port = fakePort();
tx.connected = true;
const txPort = tx.port;
ok(tx.send('flash', 1) && tx.send('glow', 0.5), 'a send to a connected board goes');
ok(txPort.wrote.join('') === 'flash,1\nglow,0.5\n', 'in order, one line each', JSON.stringify(txPort.wrote));
ok(tx.send('bad name', 1) === false && txPort.wrote.length === 2, 'a bad name is not written');
for (let i = 0; i < 10; i++) tx.send('flash', 1);
ok(outLog.filter((t) => /^sent to micro:bit/.test(t)).length === 3, 'the first three sends are echoed to the log, then it goes quiet', outLog.join(' | '));
await tx.disconnect();
ok(!txPort.locked, 'disconnecting lets go of the port, so it can close');

// a port whose write fails is said once, and never throws into the music
const failLog = [];
const bad = new MicroBit(() => {}, (text, kind) => failLog.push(kind + ':' + text));
bad.port = { writable: { getWriter() { throw new Error('gone'); } } };
bad.connected = true;
bad.send('flash', 1); bad.send('flash', 1);
ok(failLog.filter((t) => /^err:could not send/.test(t)).length === 1, 'a failed send is reported once', failLog.join(' | '));

// ------------------------------------------------------------- over Bluetooth
// The same lines over the micro:bit's Bluetooth UART service, in pieces of at
// most 20 bytes, one write at a time. A stand-in for navigator.bluetooth.
function fakeBluetooth({ service = true, cancel = false, slow = 0 } = {}) {
  const wrote = [];
  let busy = false;
  let overlapped = false;
  const listeners = {};
  const inn = {
    properties: { notify: false, indicate: true, write: false, writeWithoutResponse: false },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    startNotifications: async () => {},
  };
  const out = {
    properties: { notify: false, indicate: false, write: true, writeWithoutResponse: false },
    writeValueWithResponse: async (bytes) => {
      if (busy) overlapped = true;
      busy = true;
      if (slow) await new Promise((r) => setTimeout(r, slow));
      wrote.push(new TextDecoder().decode(bytes));
      busy = false;
    },
  };
  const device = {
    gatt: {
      connected: false,
      connect: async () => {
        device.gatt.connected = true;
        return { getPrimaryService: async () => { if (!service) throw new Error('no such service'); return { getCharacteristics: async () => [out, inn] }; } };
      },
      disconnect: () => { device.gatt.connected = false; },
    },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const api = {
    requestDevice: async (opts) => {
      api.asked = opts;
      if (cancel) { const e = new Error('cancelled'); e.name = 'NotFoundError'; throw e; }
      return device;
    },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', { value: api, configurable: true });
  return {
    wrote, device, api,
    get overlapped() { return overlapped; },
    say: (text) => listeners.characteristicvaluechanged({ target: { value: new TextEncoder().encode(text) } }),
    drop: () => listeners.gattserverdisconnected(),
  };
}
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
if (typeof globalThis.navigator === 'undefined') globalThis.navigator = {};

{
  const heardBle = [];
  const logBle = [];
  let closed = 0;
  const fb = fakeBluetooth({ slow: 2 });
  const bt = new MicroBit((name, value) => heardBle.push(`${name}=${value}`), (text, kind) => logBle.push(kind + ':' + text));
  bt.onClosed = () => { closed++; };
  ok(await bt.connectBluetooth() === true && bt.connected && bt.via === 'bluetooth', 'bluetooth: connects', logBle.join(' | '));
  ok(fb.api.asked.optionalServices[0] === '6e400001-b5a3-f393-e0a9-e50e24dcca9e' && /micro:bit/.test(fb.api.asked.filters[0].namePrefix),
     'bluetooth: asks for a micro:bit and its UART service', JSON.stringify(fb.api.asked));
  fb.say('tilt_x,0.2');
  fb.say('5\r\na,1\r\n');
  ok(heardBle.join() === 'tilt_x=0.25,a=1', 'bluetooth: a line split across packets is reassembled', heardBle.join(' '));
  ok(bt.send('flash', 1) && bt.send('a_very_long_channel_name_here', 0.3333), 'bluetooth: a send goes');
  await settle(60);
  ok(fb.wrote.join('') === 'flash,1\na_very_long_channel_name_here,0.3333\n', 'bluetooth: arrives whole and in order', JSON.stringify(fb.wrote));
  ok(fb.wrote.every((w) => new TextEncoder().encode(w).length <= 20) && fb.wrote.length === 3, 'bluetooth: in pieces of at most 20 bytes', JSON.stringify(fb.wrote));
  ok(!fb.overlapped, 'bluetooth: one write at a time');
  let went = 0;
  for (let i = 0; i < 40; i++) if (bt.send('flash', 1)) went++;
  ok(went === 12 && logBle.filter((t) => /^warn:.*dropped/.test(t)).length === 1, 'bluetooth: a flood is thinned, and said once', went + ' | ' + logBle.join(' | '));
  await settle(120);
  ok(bt.send('flash', 1), 'bluetooth: ...and sends go again once the backlog clears');
  fb.drop();
  ok(!bt.connected && closed === 1 && bt.send('flash', 1) === false, 'bluetooth: a dropped link is noticed, and sends stop');
}
{
  const fb = fakeBluetooth();
  const bt = new MicroBit(() => {}, () => {});
  await bt.connectBluetooth();
  await bt.disconnect();
  ok(!bt.connected && !fb.device.gatt.connected && bt.via === null, 'bluetooth: disconnecting lets go of the board');
}
{
  const said = [];
  fakeBluetooth({ service: false });
  const bt = new MicroBit(() => {}, (text, kind) => said.push(kind + ':' + text));
  ok(await bt.connectBluetooth() === false && !bt.connected && said.some((t) => /^err:.*controller\.py cannot use Bluetooth/.test(t)),
     'bluetooth: a board without the program is refused, and the log says why', said.join(' | '));
}
{
  const said = [];
  fakeBluetooth({ cancel: true });
  const bt = new MicroBit(() => {}, (text, kind) => said.push(kind + ':' + text));
  ok(await bt.connectBluetooth() === false && said.length === 0, 'bluetooth: cancelling the picker is not an error', said.join(' | '));
}

// ------------------------------------------------- what mb() and hit() mean
function session(prog, script, beats = 8) {
  mp.runPython(runtime); mp.runPython('_reset()'); mp.runPython('_prime(0)');
  mp.runPython(transform(prog).code);
  mp.runPython('_run_main(__main__,1)'); mp.runPython('_flush()');
  let all = mp.globals.get('_OUT') || '';
  for (let t = 0; t < beats; t += 0.25) {
    for (const [at, name, value] of script) {
      if (Math.abs(at - t) < 1e-9) mp.runPython(`_set_mb(${JSON.stringify(name)},${value})`);
    }
    mp.runPython(`_poll(${t},${t + 0.25})`);
    all += '\n' + (mp.globals.get('_OUT') || '');
  }
  const ev = [];
  for (const l of all.split('\n')) {
    const f = l.split('|');
    if (f[0] === 'X') { ev.push({ err: f[3] }); continue; }
    if (f[0] !== 'e') continue;
    const kv = Object.fromEntries((f[5] || '').split(',').map(x => {
      const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)];
    }));
    ev.push({ t: +(+f[1]).toFixed(4), name: kv.name, cutoff: kv.cutoff });
  }
  return ev;
}
const clean = (r) => { const e = r.find(x => x.err); return e ? 'THREW: ' + e.err : null; };

let r = session(`@live_loop("a")\ndef a():\n    play(48, cutoff=mb("tilt", 50, 110))\n    sleep(1)\n`,
                [[0, 'tilt', 0], [2, 'tilt', 0.5], [4, 'tilt', 1]]);
const cuts = [...new Set(r.filter(x => !x.err).map(x => +x.cutoff))];
ok(!clean(r) && cuts.join() === '50,80,110',
   'mb(name, lo, hi) maps 0..1 the way sine(4, lo, hi) does', cuts.join(' '));

r = session(`@live_loop("a")\ndef a():\n    play(48, cutoff=mb("nothing", 50, 110))\n    sleep(1)\n`, []);
ok(!clean(r) && +r.find(x => !x.err).cutoff === 50,
   'a channel nothing has sent reads lo, so an unplugged board is silence not a crash');

r = session(`@live_loop("a")\ndef a():\n    play(48, cutoff=mb("t", 50, 110))\n    sleep(1)\n`, [[0, 't', 23]]);
ok(+r.find(x => !x.err).cutoff === 110,
   'a value outside 0..1 clamps rather than flying off the end');

r = session(`@live_loop("a")\ndef a():\n    if hit("btn"):\n        sample("clap")\n    sleep(0.25)\n`,
            [[1, 'btn', 1], [3, 'btn', 1], [3.25, 'btn', 0]]);
ok(!clean(r) && r.filter(x => !x.err).map(x => x.t).join() === '1,3',
   'hit() fires once per arrival', r.filter(x => !x.err).map(x => x.t).join(' '));

// The property that makes it a question rather than a counter. tick() was
// rejected for exactly this: asking twice must not change the answer.
r = session(`@live_loop("a")
def a():
    if hit("btn"):
        sample("clap")
    if hit("btn"):
        sample("bd")
    sleep(0.25)
`, [[1, 'btn', 1]]);
ok(r.filter(x => !x.err).map(x => x.name).join() === 'clap,bd',
   'hit() is idempotent: asking twice in one pass answers the same twice',
   r.filter(x => !x.err).map(x => x.name).join(' ') || '(nothing fired)');

r = session(`@live_loop("a")\ndef a():\n    if hit("btn"):\n        sample("clap")\n    sleep(0.25)\n`,
            [[0, 'btn', 0], [0.25, 'btn', 0], [0.5, 'btn', 0], [0.75, 'btn', 1], [1, 'btn', 0]]);
ok(r.filter(x => !x.err).length === 1,
   'zeros between presses are not hits, so a board reporting every tick still works',
   String(r.filter(x => !x.err).length) + ' hit(s) from 5 readings');

report('micro:bit check');
