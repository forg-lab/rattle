// The room: send(), the room's tempo and beat count, and the arithmetic that
// puts a Run on a shared bar line.
//
// The network itself is test/roomserver.mjs. This is everything either side
// of it: what the runtime puts on the wire, what it does with a start time
// handed to it, and src/net/sync.js, which is pure.

import { transform } from '../src/transform.js';
import { pingSample, bestSample, gridOf, nextBar, downbeat, isChannel } from '../src/net/sync.js';
import { micropython, load, ok, report } from './lib.mjs';

const { mp, runtime } = await micropython();

// Run a program as the worker would. opts.prime is what _prime is called
// with; opts.before is Python run first (a board reading, the room's tempo).
function run(prog, { until = 4, from = 0, prime = String(from), before = '' } = {}) {
  mp.runPython(runtime);
  mp.runPython('_reset()');
  if (before) mp.runPython(before);
  mp.runPython('_prime(' + prime + ')');
  load(mp, prog);
  mp.runPython('_run_main(__main__,1)');
  mp.runPython('_flush()');
  const lines = [];
  let o = mp.globals.get('_OUT'); if (o) lines.push(o);
  for (let t = from; t < until; t += 0.25) {
    mp.runPython(`_poll(${t}, ${t + 0.25})`);
    o = mp.globals.get('_OUT'); if (o) lines.push(o);
  }
  const rec = [];
  for (const l of lines.join('\n').split('\n')) {
    if (!l) continue;
    const f = l.split('|');
    if (f[0] === 'X') { rec.push({ err: f[3], line: +f[2] }); continue; }
    if (f[0] === 'W') { rec.push({ warn: l.slice(2) }); continue; }
    if (f[0] === 'L') { rec.push({ log: String(parseFloat(l.slice(2))) }); continue; }
    if (f[0] !== 'e') continue;
    const kv = {};
    if (f[5]) for (const s of f[5].split(',')) { const i = s.indexOf('='); kv[s.slice(0, i)] = s.slice(i + 1); }
    rec.push({ t: +parseFloat(f[1]).toFixed(6), kind: f[2], a: +f[3], b: +f[4], kv });
  }
  return rec;
}
const errs = (r) => r.filter((e) => e.err).map((e) => e.err).join('; ');

// ------------------------------------------------------------------- send()
let r = run(`@live_loop("a")
def a():
    send("ana_x", 0.25)
    send("go")
    sample("bd")
    sleep(1)
`);
ok(!errs(r), 'send: no thread died', errs(r));
let s = r.filter((e) => e.kind === 'send');
ok(s.length === 8, 'send: one event a call', String(s.length));
ok(s[0].kv.name === 'ana_x' && parseFloat(s[0].kv.value) === 0.25, 'send: name and value on the wire', JSON.stringify(s[0].kv));
ok(s[1].kv.name === 'go' && parseFloat(s[1].kv.value) === 1, 'send: a bare send is worth 1', JSON.stringify(s[1].kv));
const bd = r.find((e) => e.kind === 'sample');
ok(s[0].t === bd.t, 'send: carries the timestamp of the note beside it', `${s[0].t} vs ${bd.t}`);
ok(s[0].a >= 0 && s[0].b > s[0].a, 'send: carries its source range, so it flashes');

// the sender's own loops read it, on the beat it was sent
r = run(`@live_loop("tx")
def tx():
    send("x", seq([0, 0.5, 1], 1))
    if every(2):
        send("go")
    sleep(1)

@live_loop("rx", sync="tx")
def rx():
    play(mb("x", 60, 72))
    if hit("go"):
        sample("clap")
    sleep(1)
`, { until: 6 });
ok(!errs(r), 'loopback: no thread died', errs(r));
const notes = r.filter((e) => e.kind === 'synth').map((e) => +e.kv.note);
ok(notes.slice(0, 4).join() === '60,66,72,60', 'loopback: mb() reads what send() sent, mapped', notes.join());
const claps = r.filter((e) => e.kind === 'sample').map((e) => e.t);
ok(claps.join() === '0,2,4', 'loopback: hit() fires once per send, on its beat', claps.join());

// a signal and a bool are values like any other
r = run(`send("s", sine(4, 0, 1))
send("b", True)
sleep(1)
`);
s = r.filter((e) => e.kind === 'send');
ok(!errs(r) && parseFloat(s[0].kv.value) === 0.5 && parseFloat(s[1].kv.value) === 1, 'send: takes a signal, and True', errs(r) + JSON.stringify(s.map((e) => e.kv)));

// out of range: sent as it is, and said once - the micro:bit's convention
r = run(`@live_loop("a")
def a():
    send("big", 40)
    sleep(1)
`);
const warns = r.filter((e) => e.warn);
ok(warns.length === 1 && /0\.\.1/.test(warns[0].warn), 'send: a value outside 0..1 is said once', JSON.stringify(warns));
ok(r.filter((e) => e.kind === 'send').every((e) => parseFloat(e.kv.value) === 40), 'send: ...and still sent, unclamped');

// a name that could not be a channel is the program's error, on its line
for (const [bad, what] of [['"two words"', 'a space'], ['"9lives"', 'a leading digit'], ['42', 'a number'], ['"x" * 40', 'too long'], ['"a|b"', 'a separator']]) {
  r = run(`sample("bd")\nsend(${bad}, 1)\nsleep(1)\n`);
  const e = r.find((x) => x.err);
  ok(e && /channel name/.test(e.err) && e.line === 2, `send: ${what} is not a channel name`, JSON.stringify(e));
  ok(!r.some((x) => x.kind === 'send'), `send: ...and nothing is sent`);
}
r = run('send("x", "loud")\nsleep(1)\n');
ok(r.some((e) => e.err && /number from 0 to 1/.test(e.err)), 'send: a value that is not a number says so', errs(r));
r = run('send("x", float("nan"))\nsleep(1)\n');
ok(r.some((e) => e.err) && !r.some((e) => e.kind === 'send'), 'send: nan never reaches the wire', errs(r));

// ------------------------------------------------- the room's tempo and beat
const TICK = `@live_loop("t")
def t():
    log(beat())
    sample("hat")
    sleep(1)
`;
r = run(TICK, { until: 2 });
let ts = r.filter((e) => e.kind === 'sample').map((e) => e.t);
ok(ts.slice(0, 2).join() === '0,1', 'no room: 60 bpm, as ever', ts.join());

r = run(TICK, { until: 2, before: '_set_room_bpm(120)' });
ts = r.filter((e) => e.kind === 'sample').map((e) => e.t);
ok(ts.slice(0, 3).join() === '0,0.5,1', 'room: the room\'s tempo is the one a program starts at', ts.join());
ok(r.filter((e) => e.log).slice(0, 2).map((e) => e.log).join() === '0,1', 'room tempo alone leaves the beat count alone');

r = run('use_bpm(90)\n' + TICK, { until: 2, before: '_set_room_bpm(120)' });
ts = r.filter((e) => e.kind === 'sample').map((e) => e.t);
ok(Math.abs(ts[1] - 60 / 90) < 1e-6, 'room: use_bpm still wins', ts.join());
mp.runPython(runtime);            // a fresh runtime forgets the room
r = run(TICK, { until: 2 });
ok(r.filter((e) => e.kind === 'sample')[1].t === 1, 'a runtime that never heard of a room is at 60');

// A Run from silence in a room: primed with the bar line, a little ahead, and
// the room's beat number there. Nothing sounds before it; the loop's first
// beat is on it; and it counts the room's beats, not its own.
r = run(TICK, { from: 10.3, until: 14, prime: '11.5, 48352', before: '_set_room_bpm(120)' });
ts = r.filter((e) => e.kind === 'sample').map((e) => e.t);
ok(!errs(r) && ts[0] === 11.5, 'downbeat: the first note is on the bar line it was given', errs(r) + ts.join());
ok(ts[1] === 12 && ts[2] === 12.5, 'downbeat: and the beat goes on from there at the room tempo', ts.join());
let beats = r.filter((e) => e.log).map((e) => e.log);
ok(beats.slice(0, 3).join() === '48352,48353,48354', 'downbeat: beat() is the room\'s count', beats.slice(0, 3).join());

// so two machines that started bars apart agree on every(8) and seq()
const SHARED = `@live_loop("t")
def t():
    if every(8):
        sample("crash")
    play(seq([60, 62, 64, 65], 4))
    sleep(1)
`;
const A = run(SHARED, { from: 0, until: 12, prime: '0, 160', before: '_set_room_bpm(120)' });
const B = run(SHARED, { from: 0, until: 12, prime: '2, 164', before: '_set_room_bpm(120)' });
const at = (rec, kind) => rec.filter((e) => e.kind === kind && e.t >= 2).map((e) => e.t + ':' + (e.kv.note || '')).join(' ');
ok(at(A, 'sample') === at(B, 'sample') && at(A, 'sample') !== '', 'room beat: every(8) lands together on machines that started a bar apart', at(A, 'sample') + ' | ' + at(B, 'sample'));
ok(at(A, 'synth') === at(B, 'synth'), 'room beat: seq() is on the same step for both');

// the main thread counts the room's beats as well
r = run('log(beat())\nsleep(2)\nlog(beat())\n', { from: 3, until: 6, prime: '4, 1000', before: '_set_room_bpm(120)' });
beats = r.filter((e) => e.log).map((e) => e.log);
ok(beats.join() === '1000,1002', 'room beat: top-level code counts them too', beats.join());

// A hot swap primes with the time alone: nothing moves, the count carries on.
mp.runPython(runtime);
mp.runPython('_reset()');
mp.runPython('_set_room_bpm(120)');
mp.runPython('_prime(1.0, 400)');
load(mp, TICK);
mp.runPython('_run_main(__main__,1)');
let out = [];
const drain = () => { const o = mp.globals.get('_OUT'); if (o) out.push(...o.split('\n')); };
mp.runPython('_flush()'); drain();
for (let t = 0.5; t < 2.2; t += 0.25) { mp.runPython(`_poll(${t}, ${t + 0.25})`); drain(); }
mp.runPython('_prime(2.2)');                       // the second Run, mid-bar
load(mp, TICK);
mp.runPython('_run_main(__main__,2)');
mp.runPython('_flush()'); drain();
for (let t = 2.2; t < 4; t += 0.25) { mp.runPython(`_poll(${t}, ${t + 0.25})`); drain(); }
ts = out.filter((l) => l.startsWith('e|') && l.includes('|sample|')).map((l) => +parseFloat(l.split('|')[1]).toFixed(6));
ok(ts.join() === '1,1.5,2,2.5,3,3.5,4', 'hot swap: the grid does not move', ts.join());
beats = out.filter((l) => l.startsWith('L|')).map((l) => String(parseFloat(l.slice(2))));
ok(beats.slice(0, 5).join() === '400,401,402,403,404', 'hot swap: nor does the count', beats.join());

// Stop forgets the count; the room's tempo is the room's and stays.
mp.runPython('_reset()');
r = (() => {
  mp.runPython('_prime(0)');
  load(mp, TICK);
  mp.runPython('_run_main(__main__,3)');
  mp.runPython('_flush()');
  const o = [mp.globals.get('_OUT')];
  mp.runPython('_poll(0, 0.6)'); o.push(mp.globals.get('_OUT'));
  return o.join('\n').split('\n');
})();
ok(r.filter((l) => l.startsWith('L|')).map((l) => String(parseFloat(l.slice(2)))).join() === '0,1', 'after Stop, a Run with no bar line counts from 0 again', r.join(' / '));

// ------------------------------------------- a send is for a beat, in a room
//
// On the room's count, send() names the room beat it lands on: this one plus
// a lead. The sender hears it then, not now, and so does everyone else.
const fields = (l) => { const kv = {}; for (const x of l.split('|')[5].split(',')) { const i = x.indexOf('='); kv[x.slice(0, i)] = x.slice(i + 1); } return kv; };

// A session with a hand on it: prime, load, and poll in the browser's steps,
// running `at[time]` (Python, as the worker would) when the clock gets there.
function live(prog, { bpm = 120, prime = '0, 400', from = 0, until = 6, at = {}, dt = 1 / 60 } = {}) {
  mp.runPython(runtime);
  mp.runPython('_reset()');
  mp.runPython('_MB.clear(); _MB_SEQ.clear(); _MB_AT.clear()');
  mp.runPython(`_set_room_bpm(${bpm})`);
  if (at.before) mp.runPython(at.before);
  mp.runPython(`_prime(${prime})`);
  load(mp, prog);
  mp.runPython('_run_main(__main__,1)');
  mp.runPython('_flush()');
  const lines = [];
  const late = [];
  const drain = () => { const o = mp.globals.get('_OUT'); if (o) lines.push(...o.split('\n')); };
  drain();
  const todo = Object.keys(at).filter((k) => k !== 'before').map(Number).sort((x, y) => x - y);
  for (let t = from; t < until; t += dt) {
    while (todo.length && todo[0] <= t + 1e-9) {
      mp.runPython(at[todo.shift()]);
      late.push(mp.globals.get('_LATE'));
    }
    mp.runPython(`_poll(${t}, ${t + 0.25})`);
    drain();
  }
  const ev = (kind, name) => lines.filter((l) => l.startsWith('e|') && l.split('|')[2] === kind && (!name || l.includes('name=' + name)))
    .map((l) => ({ t: +parseFloat(l.split('|')[1]).toFixed(6), kv: fields(l) }));
  return { ev, late, logs: lines.filter((l) => l.startsWith('L|')).map((l) => l.slice(2)), warns: lines.filter((l) => l.startsWith('W|')).map((l) => l.slice(2)), errs: lines.filter((l) => l.startsWith('X|')) };
}

const BELL = `@live_loop("me")
def me():
    if every(4):
        send("go")
    sleep(0.5)

@live_loop("bell", sync="me")
def bell():
    if hit("go"):
        sample("cowbell")
    sleep(0.25)
`;
let L = live(BELL);                                  // 120 bpm: a beat is 0.5s
let sent = L.ev('send');
ok(!L.errs.length && sent.length >= 2, 'stamp: sends in a room', L.errs.join());
ok(sent[0].t === 0 && parseFloat(sent[0].kv.beat) === 401, 'stamp: a send on beat 400 is for beat 401', JSON.stringify(sent[0]));
ok(sent[1].t === 2 && parseFloat(sent[1].kv.beat) === 405, 'stamp: and the next, four beats on, for 405', JSON.stringify(sent[1]));
ok(/^\d+\.\d{6}$/.test(sent[0].kv.beat), 'stamp: fixed-point on the wire, so every machine reads the same beat', sent[0].kv.beat);
ok(parseFloat(sent[0].kv.in) === 0.5, 'stamp: and says how long that is, for a listener with no beat count', JSON.stringify(sent[0].kv));
let bells = L.ev('sample', 'cowbell').map((e) => e.t);
ok(bells.slice(0, 2).join() === '0.5,2.5', 'stamp: the sender hears its own send on that beat, not at once', bells.join());

// the lead is the fewest whole beats that make 0.4s
for (const [bpm, lead] of [[60, 1], [90, 1], [120, 1], [150, 1], [151, 2], [180, 2], [240, 2], [300, 2], [320, 3]]) {
  L = live('send("x", 0.5)\nsleep(1)\n', { bpm, prime: '0, 100', until: 0.5 });
  const b = parseFloat(L.ev('send')[0].kv.beat) - 100;
  ok(b === lead && lead * 60 / bpm >= 0.4 - 1e-9 && (lead === 1 || (lead - 1) * 60 / bpm < 0.4), `stamp: at ${bpm} bpm the lead is ${lead} beat${lead > 1 ? 's' : ''}`, String(b));
}

// delay= says how many beats instead. Fractions count; it is added to the
// beat the send is on, wherever in the bar that is.
L = live(`sleep(1.25)
send("a", 0.5, delay=2)
send("b", 0.5, delay=0.5)
send("c", 0.5, delay=0)
send("d", 0.5, delay=None)
send("e", 0.5, delay=sine(4, 3, 3))
sleep(1)
`, { prime: '0, 0', until: 2 });
const stamp = Object.fromEntries(L.ev('send').map((e) => [e.kv.name, parseFloat(e.kv.beat)]));
ok(!L.errs.length && stamp.a === 3.25, 'delay: a send at beat 1.25 with delay=2 is for 3.25', L.errs.join() + JSON.stringify(stamp));
ok(stamp.b === 1.75 && stamp.c === 1.25, 'delay: a fraction, and none at all', JSON.stringify(stamp));
ok(stamp.d === 2.25 && stamp.e === 4.25, 'delay: None is the usual lead, and a signal is read like any value', JSON.stringify(stamp));

// the sender hears it when it says: delay=2 two beats on, delay=0 on the beat
const DELAYED = (d) => `@live_loop("me")
def me():
    if every(4):
        send("go", delay=${d})
    if hit("go"):
        sample("cowbell")
    sleep(0.25)
`;
for (const [d, first] of [['2', 1], ['0.5', 0.25], ['0', 0], ['3.75', 1.875]]) {
  L = live(DELAYED(d), { until: 5 });
  bells = L.ev('sample', 'cowbell').map((e) => e.t);
  ok(!L.errs.length && bells[0] === first && bells[1] === first + 2 && bells.length <= 3, `delay=${d}: the sender's own hit() is ${d} beats after the send, once per send`, L.errs.join() + bells.join());
}

// a delay that is not a number of beats from now: the usual one, said once
for (const bad of ['-1', 'float("nan")', 'float("inf")', '"soon"']) {
  L = live(DELAYED(bad), { until: 5 });
  bells = L.ev('sample', 'cowbell').map((e) => e.t);
  ok(!L.errs.length && bells[0] === 0.5 && parseFloat(L.ev('send')[0].kv.beat) === 401, `delay=${bad}: falls back to the usual lead`, L.errs.join() + bells.join());
  ok(L.warns.length === 1 && /delay/.test(L.warns[0]), `delay=${bad}: and says so once, not every send`, JSON.stringify(L.warns));
}
L = live(DELAYED('0'), { until: 5 });
ok(L.warns.length === 0, 'delay=0: is not a mistake, and nothing is said');

// Off the count, delay still means later: this thread's beats, nobody else's.
r = run(`use_bpm(120)
@live_loop("me")
def me():
    if every(4):
        send("go", delay=2)
    if hit("go"):
        sample("cowbell")
    sleep(0.25)
`, { until: 4 });
ok(!errs(r) && r.filter((e) => e.kind === 'sample').map((e) => e.t).slice(0, 2).join() === '1,3', 'no count: delay=2 is two of this thread\'s beats later', errs(r) + r.filter((e) => e.kind === 'sample').map((e) => e.t).join());
ok(r.filter((e) => e.kind === 'send').every((e) => !('beat' in e.kv)), 'no count: and still no beat on the wire');
r = run(`@live_loop("me")
def me():
    if every(4):
        send("go", delay=0)
    if hit("go"):
        sample("cowbell")
    sleep(0.25)
`, { until: 5 });
ok(r.filter((e) => e.kind === 'sample').map((e) => e.t).slice(0, 2).join() === '0,4', 'no count: delay=0 is at once', r.filter((e) => e.kind === 'sample').map((e) => e.t).join());

// The beat is the ROOM's beat, whatever tempo the sending thread is at.
L = live('use_bpm(90)\nsleep(3)\nsend("x", 0.5)\nsleep(1)\n', { prime: '0, 100', until: 3 });
ok(Math.abs(parseFloat(L.ev('send')[0].kv.beat) - (100 + 2 / 0.5 + 1)) < 1e-5, 'stamp: counted in room beats, not the thread\'s own', JSON.stringify(L.ev('send')[0]));

// a value as well as a trigger: mb() changes on the beat, for the sender too
L = live(`@live_loop("tx")
def tx():
    send("x", seq([0.25, 0.5, 0.75, 1], 1))
    log(beat(), mb("x"))
    sleep(1)
`, { until: 2.6 });
ok(L.logs.slice(0, 5).map((l) => l.replace(/\.0\b/g, '')).join(' / ') === '400 0 / 401 0.25 / 402 0.5 / 403 0.75 / 404 1', 'stamp: mb() reads each value a beat after it was sent', L.logs.join(' / '));

// Off the room's count nothing is stamped, and the value is read at once.
r = run(BELL.replace('every(4)', 'every(4)'), { until: 5, before: '_set_room_bpm(120)' });
ok(r.filter((e) => e.kind === 'send').every((e) => !('beat' in e.kv)), 'no count: a send carries no beat');
ok(r.filter((e) => e.kind === 'sample').map((e) => e.t).slice(0, 2).join() === '0,2', 'no count: and is heard here at once, as before', r.filter((e) => e.kind === 'sample').map((e) => e.t).join());

// ------------------------------------------- a reading from the room, for a beat
const LISTEN = `@live_loop("bell")
def bell():
    if hit("go"):
        sample("cowbell")
    play(mb("x", 60, 72))
    sleep(0.25)

@live_loop("slow")
def slow():
    if hit("go"):
        sample("crash")
    sleep(4)
`;
// Arrives 0.9s in (its sender computed it a quarter second before beat 402
// sounded), for beat 403 = 1.5s. By then "bell" has computed up to ~1.15s.
L = live(LISTEN, { at: { 0.9: '_recv_mb("go", 1, 403)' } });
ok(!L.errs.length && L.late.join() === '0', 'receive: in time is not late', L.errs.join() + L.late.join());
ok(L.ev('sample', 'cowbell').map((e) => e.t).join() === '1.5', 'receive: hit() fires on the beat it was sent for, once', L.ev('sample', 'cowbell').map((e) => e.t).join());
ok(L.ev('sample', 'crash').map((e) => e.t).join() === '2', 'receive: a loop not on that beat hears it on its next pass, once', L.ev('sample', 'crash').map((e) => e.t).join());

// the same reading, arriving at any moment before its beat, lands the same
const lands = [];
for (const when of [0.0, 0.31, 0.77, 1.0, 1.2]) {
  L = live(LISTEN, { at: { [when]: '_recv_mb("go", 1, 403)' } });
  lands.push(L.ev('sample', 'cowbell').map((e) => e.t).join() + (L.late[0] ? ' late' : ''));
}
ok(lands.every((x) => x === '1.5'), 'receive: whenever it arrives before its beat, it lands on it', lands.join(' | '));

// two machines sent "go" for the same beat (both run the demo): one bell
L = live(LISTEN, { at: { 0.9: '_recv_mb("go", 1, 403)', 0.95: '_recv_mb("go", 1, 403)' } });
ok(L.ev('sample', 'cowbell').length === 1, 'receive: two sends for one beat are one hit', String(L.ev('sample', 'cowbell').length));
// ...and a local send landing on a remote one is the same case
L = live(BELL, { at: { 0.2: '_recv_mb("go", 1, 401)' } });
bells = L.ev('sample', 'cowbell').map((e) => e.t);
ok(bells.slice(0, 2).join() === '0.5,2.5', 'receive: your own send and somebody else\'s for the same beat ring once', bells.join());

// a value changes on its beat, for a loop already a lookahead past the arrival
L = live(LISTEN, { at: { 0.9: '_recv_mb("x", 1, 403)' } });
let pitch = L.ev('synth').filter((e) => e.t >= 0.75 && e.t <= 2).map((e) => e.t + ':' + parseFloat(e.kv.note));
ok(pitch.length === 11 && pitch.every((x) => x.endsWith(parseFloat(x) < 1.5 ? ':60' : ':72')), 'receive: mb() changes on the beat, not on arrival', pitch.join(' '));

// Late: the beat it was for has been computed already. It is said so, and
// heard on the next pass - once, and not lost.
L = live(LISTEN, { at: { 1.4: '_recv_mb("go", 1, 403)' } });     // for 1.5s; "bell" is at ~1.65 by now
ok(L.late.join() === '1', 'late: an arrival after its beat was computed is counted', L.late.join());
bells = L.ev('sample', 'cowbell').map((e) => e.t);
ok(bells.length === 1 && bells[0] > 1.5 && bells[0] <= 2, 'late: and still heard, once, on the next pass', bells.join());
L = live(LISTEN, { at: { 3: '_recv_mb("go", 1, 403)' } });       // seconds late
ok(L.late.join() === '1' && L.ev('sample', 'cowbell').length === 1 && L.ev('sample', 'cowbell')[0].t <= 3.5, 'late: by seconds is the same', JSON.stringify(L.ev('sample', 'cowbell')));
// a late older value must not undo a newer one
L = live(LISTEN, { at: { 0.9: '_recv_mb("x", 1, 403)', 2.5: '_recv_mb("x", 0, 402)' }, until: 4 });
pitch = L.ev('synth').filter((e) => e.t >= 3).map((e) => parseFloat(e.kv.note));
ok(L.late.join() === '0,1' && pitch.length > 0 && pitch.every((n) => n === 72), 'late: a late older value does not replace a newer one', L.late.join() + ' ' + pitch.join());

// The room's side of delay=0: it is for a beat that has already been
// computed everywhere else by the time it arrives. Late, counted, heard on
// the next pass - which is the latency the class is listening for.
L = live(LISTEN, { at: { 1.27: '_recv_mb("go", 1, 402)' } });       // sent on beat 402 = 1.0s, delay=0
ok(L.late.join() === '1', 'delay=0 from the room: counted late', L.late.join());
bells = L.ev('sample', 'cowbell').map((e) => e.t);
ok(bells.length === 1 && bells[0] > 1.27 + 0.25 - 0.13 && bells[0] <= 1.27 + 0.25 + 0.13, 'delay=0 from the room: heard on the first pass not yet computed, and no later', bells.join());

// A beat far in the future is a sender counting from somewhere else (a
// server restarted under one of us). It is not kept waiting for.
L = live(LISTEN, { at: { 1: '_recv_mb("go", 1, 99999)' }, until: 3 });
ok(L.late.join() === '1' && L.ev('sample', 'cowbell').length === 1 && L.ev('sample', 'cowbell')[0].t < 2, 'receive: a beat seconds away is heard now, and counted', JSON.stringify(L.ev('sample', 'cowbell')));

// Off the count, a reading with a beat on it is just a reading.
mp.runPython(runtime);
mp.runPython('_reset()');
mp.runPython('_recv_mb("go", 1, 403)');
mp.runPython('_OK = (_LATE == 0 and _MB.get("go") == 1.0 and _MB_SEQ.get("go") == 1 and not _MB_DUE)');
ok(mp.globals.get('_OK'), 'no count: a stamped reading is applied at once');

// What a newcomer is handed: values to hold. mb() reads them; hit() does not
// fire for a trigger that was sent before they came.
L = live(LISTEN, { at: { before: '_set_mb("go", 1, True)\n_set_mb("x", 0.5, True)' }, until: 2 });
ok(L.ev('sample', 'cowbell').length === 0 && L.ev('sample', 'crash').length === 0, 'snapshot: a held trigger does not fire hit() on the first Run', String(L.ev('sample').length));
ok(L.ev('synth').every((e) => parseFloat(e.kv.note) === 66), 'snapshot: but mb() reads the held value', L.ev('synth').map((e) => e.kv.note).slice(0, 3).join());
L = live(LISTEN, { at: { before: '_set_mb("go", 1, True)', 0.9: '_recv_mb("go", 1, 403)' }, until: 3 });
ok(L.ev('sample', 'cowbell').map((e) => e.t).join() === '1.5', 'snapshot: and the next real one still fires', L.ev('sample', 'cowbell').map((e) => e.t).join());
// Nor does anything that happened before the loop began: a trigger from the
// last Run, or a button pressed before this one, is not news to a new loop.
L = live(LISTEN, { at: { before: '_set_mb("go", 1)' }, until: 2 });
ok(L.ev('sample', 'cowbell').length === 0 && L.ev('sample', 'crash').length === 0, 'a reading from before a loop started does not fire its first pass', String(L.ev('sample').length));
L = live(LISTEN, { at: { 0.3: '_recv_mb("go", 1, 402)' }, until: 0.7 });           // on its way at Stop...
mp.runPython('_reset()');
mp.runPython('_prime(2, 404)');
load(mp, LISTEN);
mp.runPython('_run_main(__main__,2)');
mp.runPython('_flush()');
let again = mp.globals.get('_OUT') || '';
for (let t = 1.5; t < 3; t += 1 / 60) { mp.runPython(`_poll(${t}, ${t + 0.25})`); again += '\n' + (mp.globals.get('_OUT') || ''); }
ok(!/name=cowbell|name=crash/.test(again) && /\|synth\|/.test(again), '...and a trigger still on its way at Stop does not ring on the next Run', again.split('\n').filter((l) => /cowbell|crash/.test(l)).join());
// a board's reading is an event, as it always was
L = live(LISTEN, { at: { 1: '_set_mb("go", 1)' }, until: 3 });
ok(L.ev('sample', 'cowbell').length === 1, 'a reading with no beat (a board) fires as before', String(L.ev('sample', 'cowbell').length));

// Stop: what was on its way has arrived. The value is kept; nothing is left
// waiting for a beat that the next Run will count differently.
L = live(LISTEN, { at: { 0.3: '_recv_mb("x", 0.75, 420)' }, until: 0.6 });
mp.runPython('_reset()');
mp.runPython('_OK = (not _MB_DUE and _MB.get("x") == 0.75)');
ok(mp.globals.get('_OK'), 'stop: a reading still on its way is kept as a value');

// nothing piles up: readings are folded away once every thread is past them
L = live(BELL, { until: 30 });
mp.runPython('_N = len(_MB_DUE)');
ok(mp.globals.get('_N') <= 2, 'the list of readings on their way stays short', String(mp.globals.get('_N')));

// -------------------------------------------------------------- the clock
// The server is 5000ms ahead; the ping took 30ms out and 10ms back.
let p = pingSample(1000, 1000 + 30 + 5000, 1040);
ok(p.rtt === 40 && Math.abs(p.offset - 5010) < 1e-9, 'ping: offset is out by half the asymmetry, no more', JSON.stringify(p));
ok(Math.abs(p.offset - 5000) <= p.rtt / 2, 'ping: the error is within half the round trip');
p = pingSample(1000, 6020, 1040);
ok(p.offset === 5000, 'ping: equal legs give the offset exactly');

const samples = [
  { offset: 5031, rtt: 90, at: 100 },
  { offset: 5002, rtt: 8, at: 200 },
  { offset: 4990, rtt: 30, at: 300 },
];
ok(bestSample(samples).offset === 5002, 'best sample: the shortest round trip');
ok(bestSample(samples, 100000, 99750).offset === 4990, 'best sample: but not one too old to believe');
ok(bestSample([]) === null && bestSample([{ offset: NaN, rtt: 1, at: 0 }]) === null, 'best sample: none is none');

// ---------------------------------------------------------------- the grid
const g = gridOf({ bpm: 120, beatsPerBar: 4, epoch: 1000 });
ok(g.barMs === 2000, 'grid: a bar of 4 at 120 is two seconds');
ok(gridOf({ bpm: 0 }) === null && gridOf({}) === null && gridOf({ bpm: 'x' }) === null, 'grid: nonsense is no grid');
ok(gridOf({ bpm: 90 }).beatsPerBar === 4, 'grid: 4 beats to the bar unless told');

let b = nextBar(1000, g);
ok(b.at === 1000 && b.bar === 0, 'next bar: exactly on a line is that line');
b = nextBar(1001, g);
ok(b.at === 3000 && b.bar === 1, 'next bar: a moment past it is the next');
b = nextBar(2900, g, 150);
ok(b.at === 5000 && b.bar === 2, 'next bar: a line too close to make is skipped', JSON.stringify(b));
b = nextBar(2800, g, 150);
ok(b.at === 3000, 'next bar: one that can just be made is kept');
b = nextBar(500, g);
ok(b.at === 1000 && b.bar === 0, 'next bar: before the epoch, the epoch');
b = nextBar(1.7e12, gridOf({ bpm: 120, epoch: 0 }));
ok(b.bar < (1 << 20) && b.at >= 1.7e12 && b.at - 1.7e12 < 2000, 'next bar: an ancient epoch still gives a small bar number', JSON.stringify(b));
// a tempo whose bar is not a whole number of ms must not lose lines to rounding
const g7 = gridOf({ bpm: 70, beatsPerBar: 4, epoch: 0 });
let lost = 0;
for (let n = 1; n < 5000; n++) if (nextBar(n * g7.barMs, g7).bar !== n) lost++;
ok(lost === 0, 'next bar: a line asked about at its own time is itself, at any tempo', String(lost));

// Two machines: clocks 7s apart, audio clocks unrelated, different sound
// cards. Each asks where the downbeat is; both must HEAR the same server time.
const heardAt = (m, serverNow) => {
  const d = downbeat({ serverNow, audioNow: m.audioNow, latency: m.latency, grid: g });
  // audio time d.at is heard latency later, and audio time advances with the wall
  return { server: serverNow + (d.at + m.latency - m.audioNow) * 1000, d };
};
const m1 = heardAt({ audioNow: 12.5, latency: 0.004 }, 51234);
const m2 = heardAt({ audioNow: 300.25, latency: 0.085 }, 51234);
ok(Math.abs(m1.server - m2.server) < 1e-6, 'downbeat: two machines hear the same instant', `${m1.server} ${m2.server}`);
ok((m1.server - g.epoch) % g.barMs < 1e-6, 'downbeat: and it is a bar line');
ok(m1.d.beat === m2.d.beat && m1.d.beat % 4 === 0, 'downbeat: with the same beat number, a multiple of the bar');
ok(Math.abs((m1.d.at - 12.5) - (m2.d.at - 300.25) - (0.085 - 0.004)) < 1e-9, 'downbeat: the slower sound card schedules that much earlier');

// pressed at different moments within the bar, or a bar apart
const early = heardAt({ audioNow: 5, latency: 0.01 }, 51234);
const late = heardAt({ audioNow: 5.7, latency: 0.01 }, 51934);
ok(early.server === late.server, 'downbeat: two presses in the same bar start on the same line');
const next = heardAt({ audioNow: 9, latency: 0.01 }, 53234);
ok(next.server - early.server === g.barMs && next.d.beat - early.d.beat === 4, 'downbeat: a bar later is the next line, four beats on');

// never asks the scheduler for less notice than it needs
let tight = 0;
for (let ms = 0; ms < 4000; ms += 7) {
  const d = downbeat({ serverNow: 1000 + ms, audioNow: 1, latency: 0.06, grid: g, minLead: 0.12 });
  if (d.at - 1 < 0.12 - 1e-9 || d.at - 1 > 0.12 + g.barMs / 1000 + 1e-9) tight++;
}
ok(tight === 0, 'downbeat: always at least the lead away, and never more than a bar beyond it', String(tight));
const odd = downbeat({ serverNow: 5000, audioNow: 1, latency: NaN, grid: g });
ok(Number.isFinite(odd.at), 'downbeat: a latency the browser will not report counts as none');

// ----------------------------------------------------- what is let in
ok(isChannel('ana_x', 0.5) && isChannel('_a9', 0), 'channel: ordinary names pass');
ok(!isChannel('a b', 1) && !isChannel('9a', 1) && !isChannel('x'.repeat(33), 1) && !isChannel('a")+_x(', 1), 'channel: anything else does not');
ok(!isChannel('a', NaN) && !isChannel('a', '1') && !isChannel('a', Infinity) && !isChannel(7, 1), 'channel: nor does a value that is not a finite number');

report('room');
