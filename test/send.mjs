// send(): what the runtime puts on the wire, what this page's own loops read
// back through mb() and hit(), and delay=.
//
// The other end of it, the line written to a connected micro:bit, is in
// test/microbit.mjs.

import { micropython, load, ok, report } from './lib.mjs';

const { mp, runtime } = await micropython();

// Run a program as the worker would. opts.before is Python run first (a
// board reading, say).
function run(prog, { until = 4, from = 0, before = '' } = {}) {
  mp.runPython(runtime);
  mp.runPython('_reset()');
  mp.runPython('_MB.clear(); _MB_SEQ.clear(); _MB_AT.clear()');
  if (before) mp.runPython(before);
  mp.runPython('_prime(' + from + ')');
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
    if (f[0] === 'L') { rec.push({ log: l.slice(2) }); continue; }
    if (f[0] !== 'e') continue;
    const kv = {};
    if (f[5]) for (const s of f[5].split(',')) { const i = s.indexOf('='); kv[s.slice(0, i)] = s.slice(i + 1); }
    rec.push({ t: +parseFloat(f[1]).toFixed(6), kind: f[2], a: +f[3], b: +f[4], kv });
  }
  return rec;
}
const errs = (r) => r.filter((e) => e.err).map((e) => e.err).join('; ');
const times = (r, kind) => r.filter((e) => e.kind === kind).map((e) => e.t);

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
ok(s.every((e) => !('in' in e.kv) && !('beat' in e.kv)), 'send: with no delay there is nothing on the wire but name and value', JSON.stringify(s.map((e) => e.kv)));

// -------------------------------------------------------------------- delay=
// delay is later, in this thread's beats.
const DELAYED = (d, bpm = 60) => `use_bpm(${bpm})
@live_loop("me")
def me():
    if every(4):
        send("go", delay=${d})
    if hit("go"):
        sample("cowbell")
    sleep(0.25)
`;
r = run(DELAYED('2', 120), { until: 4 });
ok(!errs(r) && times(r, 'sample').slice(0, 2).join() === '1,3', 'delay=2 is two of this thread\'s beats later', errs(r) + times(r, 'sample').join());
s = r.filter((e) => e.kind === 'send');
ok(s.length > 0 && s.every((e) => parseFloat(e.kv.in) === 1), 'delay: `in` says how many seconds that is, for a micro:bit to wait', JSON.stringify(s.map((e) => e.kv)));
ok(s.every((e) => e.kv.name === 'go' && parseFloat(e.kv.value) === 1), 'delay: name and value are as ever');
r = run(DELAYED('0.5'), { until: 6 });
ok(!errs(r) && times(r, 'sample').slice(0, 2).join() === '0.5,4.5', 'delay: a fraction of a beat', errs(r) + times(r, 'sample').join());
r = run(DELAYED('sine(4, 3, 3)'), { until: 5 });
ok(!errs(r) && times(r, 'sample')[0] === 3, 'delay: a signal is read like any value', errs(r) + times(r, 'sample').join());
for (const none of ['0', 'None']) {
  r = run(DELAYED(none), { until: 5 });
  ok(!errs(r) && times(r, 'sample').slice(0, 2).join() === '0,4', `delay=${none} is at once`, errs(r) + times(r, 'sample').join());
  ok(!r.some((e) => e.warn), `delay=${none}: is not a mistake, and nothing is said`);
  ok(r.filter((e) => e.kind === 'send').every((e) => !('in' in e.kv)), `delay=${none}: and there is no wait on the wire`);
}

// once per send, however many passes go by before and after it lands
r = run(DELAYED('3.75'), { until: 9 });
ok(times(r, 'sample').join() === '3.75,7.75', 'delay: hit() fires once per send, on the beat it was sent for', times(r, 'sample').join());

// a delay that is not a number of beats from now: sent now, and said once
for (const bad of ['-1', 'float("nan")', 'float("inf")', '"soon"']) {
  r = run(DELAYED(bad), { until: 9 });
  ok(!errs(r) && times(r, 'sample').slice(0, 2).join() === '0,4', `delay=${bad}: is sent at once`, errs(r) + times(r, 'sample').join());
  const w = r.filter((e) => e.warn);
  ok(w.length === 1 && /delay/.test(w[0].warn), `delay=${bad}: and says so once, not every send`, JSON.stringify(w));
}

// a value as well as a trigger: mb() changes on the beat, and a loop that
// is not the sender reads it on the same one
r = run(`@live_loop("tx")
def tx():
    send("x", seq([0.25, 0.5, 0.75, 1], 1), delay=1)
    log(beat(), mb("x"))
    sleep(1)

@live_loop("rx", sync="tx")
def rx():
    play(mb("x", 60, 72))
    sleep(1)
`, { until: 5 });
const logs = r.filter((e) => e.log).map((e) => e.log.split(' ').map(Number).join(' '));
ok(!errs(r) && logs.slice(0, 5).join(' / ') === '0 0 / 1 0.25 / 2 0.5 / 3 0.75 / 4 1', 'delay: mb() reads each value a beat after it was sent', errs(r) + logs.join(' / '));
const heard = r.filter((e) => e.kind === 'synth').map((e) => +e.kv.note);
ok(heard.slice(0, 5).join() === '60,63,66,69,72', 'delay: and so does another loop', heard.join());

// A loop that starts later has seen what came before it: a trigger from the
// last Run, or a button pressed before this one, is not news to a new loop.
const LISTEN = `@live_loop("bell")
def bell():
    if hit("go"):
        sample("cowbell")
    play(mb("x", 60, 72))
    sleep(0.25)
`;
r = run(LISTEN, { until: 2, before: '_set_mb("go", 1)' });
ok(!errs(r) && times(r, 'sample').length === 0, 'a reading from before a loop started does not fire its first pass', errs(r) + times(r, 'sample').join());

// Stop: what was on its way has arrived. The value is kept, and nothing is
// left to ring on the next Run.
r = run('send("x", 0.75, delay=8)\nsend("go", delay=8)\nsleep(1)\n', { until: 1 });
mp.runPython('_reset()');
mp.runPython('_OK = (not _MB_DUE and _MB.get("x") == 0.75)');
ok(mp.globals.get('_OK'), 'stop: a send still on its way is kept as a value');
mp.runPython('_prime(2)');
load(mp, LISTEN);
mp.runPython('_run_main(__main__,2)');
mp.runPython('_flush()');
let again = mp.globals.get('_OUT') || '';
for (let t = 2; t < 4; t += 0.25) { mp.runPython(`_poll(${t}, ${t + 0.25})`); again += '\n' + (mp.globals.get('_OUT') || ''); }
ok(!/name=cowbell/.test(again) && /note=69/.test(again), '...and does not ring on the next Run, which reads the value', again.split('\n').filter((l) => /cowbell|synth/.test(l)).slice(0, 3).join(' / '));

// nothing piles up: sends are folded away once every thread is past them
r = run(DELAYED('1'), { until: 30 });
mp.runPython('_N = len(_MB_DUE)');
ok(mp.globals.get('_N') <= 2, 'the list of sends on their way stays short', String(mp.globals.get('_N')));

report('send');
