// The board program, microbit/controller.py, and its radio relay.
//
// controller.py imports `microbit` and `radio`, which exist only on the board.
// So the REAL file is run by the host's python3 against stand-ins for those
// two modules: bytes are fed to its uart, packets are put on its air, and what
// it prints and what it transmits are collected pass by pass. sleep() is the
// clock - each call ends a pass, and the last one stops the loop by raising.
//
// It is a model of the radio, not the radio: no test here says a packet
// crosses a real room. What it does pin down is the logic that has to be right
// before one can - what is passed on, what is dropped, and what counts as a
// repeat.
//
// CI's main job installs nothing, so with no python3 this file says so and
// passes.

import { spawnSync } from 'node:child_process';
import { ROOT, ok, report } from './lib.mjs';

const HARNESS = String.raw`
import json, sys, types

job = json.loads(sys.stdin.read())
passes = job["passes"]
uart_in = {int(k): v for k, v in job.get("uart", {}).items()}
air_in = {int(k): v for k, v in job.get("air", {}).items()}
coins = job.get("coin", [1])

state = {"pass": 0, "coin": 0}
cable = [[] for _ in range(passes)]     # what the board printed, per pass
sent = [[] for _ in range(passes)]      # what it transmitted, per pass
config = {}
waiting_uart = [uart_in.get(0, "").encode("latin-1")]
waiting_air = [p.encode("latin-1") for p in air_in.get(0, [])]


class Stop(Exception):
    pass


def sleep(ms):
    state["pass"] += 1
    if state["pass"] >= passes:
        raise Stop()
    n = state["pass"]
    waiting_uart[0] += uart_in.get(n, "").encode("latin-1")
    waiting_air.extend(p.encode("latin-1") for p in air_in.get(n, []))


class Uart:
    def any(self):
        return len(waiting_uart[0]) > 0

    def read(self):
        data, waiting_uart[0] = waiting_uart[0], b""
        return data


class Display:
    shown = 0

    def read_light_level(self):
        return 20

    def show(self, image):
        Display.shown += 1


class Accelerometer:
    def get_x(self):
        return 0

    def get_y(self):
        return 0

    def was_gesture(self, name):
        return False


class Button:
    def was_pressed(self):
        return False


class Logo:
    def is_touched(self):
        return False


mb = types.ModuleType("microbit")
mb.uart = Uart()
mb.display = Display()
mb.accelerometer = Accelerometer()
mb.button_a = Button()
mb.button_b = Button()
mb.pin_logo = Logo()
mb.Image = lambda text: text
mb.sleep = sleep

radio = types.ModuleType("radio")
radio.is_on = False


def radio_config(**kw):
    config.update(kw)


def radio_on():
    radio.is_on = True


def send_bytes(packet):
    assert radio.is_on, "sent with the radio off"
    assert isinstance(packet, bytes), "send_bytes wants bytes"
    assert len(packet) <= config.get("length", 32), "packet longer than the configured length"
    sent[state["pass"]].append(packet.decode("latin-1"))


def receive_bytes():
    # the real queue holds only so many packets; the rest never arrive
    return waiting_air.pop(0) if waiting_air else None


radio.config = radio_config
radio.on = radio_on
radio.send_bytes = send_bytes
radio.receive_bytes = receive_bytes

rnd = types.ModuleType("random")


def randrange(a, b=None):
    if b is not None or a > 2:
        return job.get("id", 111)           # the board choosing its own number
    state["coin"] += 1
    return coins[(state["coin"] - 1) % len(coins)]


rnd.randrange = randrange

sys.modules["microbit"] = mb
sys.modules["radio"] = radio
sys.modules["random"] = rnd


def fake_print(*args):
    cable[state["pass"]].append(" ".join(str(a) for a in args))


scope = {"print": fake_print, "__name__": "__main__"}
error = None
try:
    exec(compile(open(job["file"]).read(), "controller.py", "exec"), scope)
except Stop:
    pass
except Exception as e:
    error = type(e).__name__ + ": " + str(e)

sys.stdout.write(json.dumps({
    "cable": cable, "sent": sent, "config": config, "on": radio.is_on,
    "error": error, "level": scope.get("level"), "known": len(scope.get("_last", {})),
    "me": scope.get("ME"),
}))
`;

const probe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0 || probe.stdout.trim() !== '3') {
  console.log('skipped: no python3 here, so controller.py was not run');
  process.exit(0);
}

/** Run controller.py for some passes; see HARNESS for what a job can say. */
function board(job) {
  const r = spawnSync('python3', ['-I', '-c', HARNESS], {
    input: JSON.stringify({ passes: 10, file: ROOT + 'microbit/controller.py', ...job }),
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error('the harness failed: ' + r.stderr);
  const out = JSON.parse(r.stdout);
  // the sensor readings are every pass and not what any test here is about
  out.said = out.cable.map((lines) => lines.filter((l) => !/^(tilt_x|tilt_y|light),/.test(l)));
  out.allSaid = out.said.flat();
  out.allSent = out.sent.flat();
  return out;
}
const count = (list, item) => list.filter((x) => x === item).length;
const fields = (packet) => packet.split(',');

// ------------------------------------------------------------ a quiet board
{
  const b = board({});
  ok(b.error === null, 'controller.py runs with the radio on', b.error || '');
  ok(b.on && b.config.group !== undefined, 'the radio is on, and configured with a group', JSON.stringify(b.config));
  ok(b.config.group >= 0 && b.config.group <= 255, 'the group is one the radio accepts');
  ok(b.config.length >= 48 && b.config.length <= 251, 'the packet length fits a full name and value');
  ok(b.allSent.length === 0, 'nothing is transmitted when rattle sends nothing',
    'so the sensor readings stay on the cable');
  ok(b.allSaid.length === 0, 'and nothing odd goes up the cable');
  ok(b.cable.every((lines) => lines.length === 3), 'the three readings are still printed every pass');
}

// ------------------------------------------- rattle -> cable -> the room
{
  const b = board({ id: 42, uart: { 1: 'ana_go,1\n' } });
  ok(b.sent[1].length === 1, 'a line from rattle is broadcast on the pass it arrives', JSON.stringify(b.sent));
  const f = fields(b.allSent[0] || '');
  ok(f.length === 4 && f[0] === '42' && f[2] === 'ana_go' && Number(f[3]) === 1,
    'as sender,number,name,value', b.allSent[0]);
  ok(b.allSent.length === 3 && new Set(b.allSent).size === 1, 'three identical copies in all', JSON.stringify(b.sent));
  ok(b.sent.filter((s) => s.length).length === 3, 'spread over three passes, not all at once');
  ok(b.allSaid.length === 0, 'and it is not echoed back up the cable');

  const v = board({ uart: { 1: 'ana_level,0.3333\n' } });
  ok(Math.abs(Number(fields(v.allSent[0] || '')[3]) - 0.3333) < 1e-4, 'a value travels with the name', v.allSent[0]);
}
{
  // The coin: 0 means "not this pass". Repeats wait, but all still go.
  const b = board({ passes: 12, coin: [0, 0, 1], uart: { 1: 'ana_go,1\n' } });
  ok(b.sent[1].length === 1 && b.sent[2].length === 0 && b.sent[3].length === 0 && b.sent[4].length === 1,
    'the first copy never waits; the repeats wait on a coin', JSON.stringify(b.sent));
  ok(b.allSent.length === 3, 'and every copy is still sent');
}
{
  const b = board({ uart: { 1: 'ana_a,1\nana_b,1\n', 2: 'ana_c,1\n' } });
  const numbers = [...new Set(b.allSent.map((p) => fields(p)[1]))];
  ok(numbers.length === 3, 'each new message gets its own number', numbers.join(' '));
  ok(count(b.allSent.map((p) => fields(p)[2]), 'ana_c') === 3, 'and its own three copies');
}
{
  const b = board({ uart: { 1: 'flash,1\n', 3: 'glow,0.5\n' } });
  ok(b.allSent.length === 0, "flash and glow are this board's own lights, and stay here", JSON.stringify(b.allSent));
  ok(b.level === 4 || b.level === 5, 'they still drive the LEDs', 'level ' + b.level);
}
{
  const long = 'n'.repeat(33);
  const b = board({ uart: { 1: 'bad name,1\n', 2: long + ',1\n', 3: '9lives,1\n', 4: 'café,1\n', 5: ',1\n' } });
  ok(b.error === null && b.allSent.length === 0, 'a name rattle would refuse is not broadcast',
    b.error || JSON.stringify(b.allSent));
  const edge = board({ uart: { 1: 'n'.repeat(32) + ',0.3333\n' } });
  ok(edge.allSent.length === 3 && edge.allSent[0].length <= edge.config.length,
    'a 32-letter name still fits in a packet');
}
{
  // Twenty sends in one pass: more than can be part-way through their repeats.
  let burst = '';
  for (let i = 0; i < 20; i++) burst += 'ana_' + i + ',1\n';
  const b = board({ passes: 30, uart: { 1: burst.slice(0, 60), 2: burst.slice(60, 120), 3: burst.slice(120) } });
  ok(b.error === null && Math.max(...b.sent.map((s) => s.length)) <= 2 * b.config.queue,
    'a flood from a program is capped, not queued without limit', 'most in a pass: ' + Math.max(...b.sent.map((s) => s.length)));
  ok(b.sent.slice(12).flat().length === 0, 'and the board goes quiet again afterwards');
}

// ------------------------------------------- the room -> cable -> rattle
{
  const p = '77,5,ben_go,1.0';
  const b = board({ air: { 1: [p], 2: [p], 4: [p] } });
  ok(count(b.said[1], 'ben_go,1.0') >= 1, 'a message from another board goes up the cable', JSON.stringify(b.said[1]));
  ok(b.said.slice(2).flat().length === 0, 'and its repeats, in later passes, do not', JSON.stringify(b.said));
  ok(b.allSent.length === 0, 'a message from the room is never broadcast again');
  ok(b.level === 0, "and does not touch this board's lights");
  // within one pass the cable copies are deliberate: hit() counts them once
  ok(new Set(b.said[1]).size === 1, 'the copies printed in that one pass are identical');

  const same = board({ air: { 1: [p, p, p] } });
  ok(same.said[1].length === b.said[1].length, 'three repeats in one pass print no more than one does');
}
{
  const b = board({ air: { 1: ['77,5,ben_go,1.0'], 3: ['77,6,ben_go,1.0'], 5: ['77,7,ben_stop,0.25'] } });
  ok(b.said[1].length > 0 && b.said[3].length > 0, 'two different messages from one sender both arrive',
    'even with the same name');
  ok(b.said[5].includes('ben_stop,0.25'), 'and a third, with its value');
}
{
  // Repeats of two messages interleave on the air, exactly as shout_again()
  // sends them: an old number arriving after a newer one is still a repeat.
  const b = board({ air: { 1: ['77,5,ben_a,1.0'], 2: ['77,5,ben_a,1.0', '77,6,ben_b,1.0'], 3: ['77,5,ben_a,1.0', '77,6,ben_b,1.0'], 4: ['77,6,ben_b,1.0'] } });
  ok(b.said[1].length > 0 && b.said[2].length > 0 && b.said[2].every((l) => l === 'ben_b,1.0'),
    'interleaved repeats: each message once', JSON.stringify(b.said));
  ok(b.said[3].length === 0 && b.said[4].length === 0, 'and nothing twice');
}
{
  const b = board({ air: { 1: ['77,255,ben_go,1.0'], 2: ['77,255,ben_go,1.0', '77,0,ben_go,1.0'], 3: ['77,255,ben_go,1.0', '77,0,ben_go,1.0'] } });
  ok(b.said[1].length > 0 && b.said[2].length > 0 && b.said[3].length === 0,
    'the number wraps from 255 to 0 without losing or doubling a message', JSON.stringify(b.said));
}
{
  const b = board({ air: { 1: ['77,5,go,1.0', '78,5,go,1.0'] } });
  ok(b.said[1].length === 2 * board({ air: { 1: ['77,5,go,1.0'] } }).said[1].length,
    'the same number from two different boards is two messages');
}
{
  // A board that restarts picks a new id, so its numbering starting over is
  // not mistaken for a repeat. And a sender that jumps far ahead is new too.
  const b = board({ air: { 1: ['77,200,ben_go,1.0'], 3: ['77,90,ben_go,1.0'] } });
  ok(b.said[3].length > 0, 'a number from far away is a new message, not an old one');
}
{
  const b = board({ id: 42, air: { 1: ['42,9,ana_go,1.0'] } });
  ok(b.allSaid.length === 0 && b.allSent.length === 0, 'a board ignores a packet signed with its own id');
}
{
  const bad = [
    '', 'hello', 'ben_go,1', '77,5,ben_go', '77,5,ben_go,1.0,extra', 'x,5,ben_go,1.0', '77,x,ben_go,1.0',
    '77,5,ben go,1.0', '77,5,,1.0', '77,5,9go,1.0', '77,5,' + 'n'.repeat(33) + ',1', '77,5,ben_go,loud',
    '77,5,ben_go,nan', '77,5,ben_go,inf', '77,-1,ben_go,1.0', '77,256,ben_go,1.0', '77,5,ben\ngo,1.0',
    '\u0001\u0000\u0001hello', 'ÿþýü', '77,5,ben_go,1.0\n# x',
  ];
  let wrong = '';
  for (const packet of bad) {
    const b = board({ passes: 4, air: { 1: [packet] } });
    if (b.error !== null || b.allSaid.length || b.allSent.length) wrong += JSON.stringify(packet) + ' ';
  }
  ok(wrong === '', bad.length + ' malformed packets are dropped quietly', wrong);
  const after = board({ air: { 1: ['junk', '77,5,ben_go,1.0'] } });
  ok(after.said[1].length > 0, 'and a good packet behind a bad one still arrives');
}
{
  // More senders than the table holds: it must not grow without limit.
  const air = {};
  for (let i = 0; i < 130; i++) air[1 + (i >> 2)] = (air[1 + (i >> 2)] || []).concat([(1000 + i) + ',1,x_go,1.0']);
  const b = board({ passes: 40, air });
  ok(b.error === null && b.known <= 40, 'the table of senders is bounded', b.known + ' remembered of 130');
  ok(count(b.allSaid, 'x_go,1.0') === 130 * 3, 'and every one of them still got through');
}

// ------------------------------------------------ two boards, end to end
//
// What one simulated board transmits is put on the other's air, pass for pass,
// through a channel that loses packets. Still a model: it shows the two halves
// agree on the packet, which no single-board test can.
{
  const a = board({ id: 1, passes: 14, uart: { 1: 'ana_go,1\n', 2: 'ana_level,0.5\n', 6: 'ana_go,1\n' } });
  for (const [what, lose] of [['nothing', () => false], ['the first copy of each', (i) => i === 0],
    ['all but the last copy', (i) => i < 2]]) {
    const seen = new Map();
    const air = {};
    a.sent.forEach((packets, n) => {
      const kept = packets.filter((p) => {
        const i = seen.get(p) || 0;
        seen.set(p, i + 1);
        return !lose(i);
      });
      if (kept.length) air[n] = kept;
    });
    const b = board({ id: 2, passes: 14, air });
    const lines = b.said.map((s) => [...new Set(s)]).flat();
    ok(count(lines, 'ana_go,1.0') === 2 && count(lines, 'ana_level,0.5') === 1 && lines.length === 3,
      'board to board, losing ' + what + ': three messages sent, three arrive', JSON.stringify(lines));
    ok(b.allSent.length === 0, '  and the listener stays silent');
  }
}

report();
