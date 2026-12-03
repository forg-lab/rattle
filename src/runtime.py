# rattle runtime: logical-time scheduler + the live-coding DSL.
#
# Every thread (the script itself, and each live_loop) is a generator. Yielding
# a number means "advance my logical clock by that many beats". Nothing here
# ever touches real time: the worker steps threads forward until they pass a
# horizon, and the audio side turns the resulting timestamps into sound.

import sys
import io
import math

_EV = []          # (logical_seconds, kind, loc, params)
_LOG = []
_TASKS = {}
_ORDER = []
_CUR = None
_NOW = 0.0
# Where beat 0 is, in seconds: the moment the first loop started on an empty
# stage. Beats are counted from here, so every(4) means "every four beats since
# the music started", not since the audio clock happened to read zero.
_ORIGIN = 0.0
_RUN = 0        # bumped each Run, so the UI can discard records from the last one

MAIN = '__main__'

# The program is compiled under this filename (PROGRAM_FILE in transform.js),
# so a traceback tells its frames from the runtime's. _LINE_OFF is how many
# lines the transform put above the user's first one.
_PROG = '<program>'
_LINE_OFF = 0


# The program's own namespace: a copy of this module's, made on the first Run
# and dropped on Stop. A program that defines its own beat() or play() then
# shadows them for itself only, not for the runtime or the next program.
_USER = None


def _load(src, line_off):
    global _LINE_OFF, _USER
    _LINE_OFF = line_off
    if _USER is None:
        _USER = dict(globals())
    exec(compile(src, _PROG, 'exec'), _USER)
    globals()['__main__'] = _USER['__main__']


class Task:
    def __init__(self, name, fn, t):
        self.name = name
        self.fn = fn
        self.gen = None
        self.t = t
        self.dead = False
        self.bpm = _ROOM_BPM
        self.synth = 'saw'
        self.seed = 1
        self.line = -1      # where the live_loop was declared; -1 if unknown
        # The loop this one is synced to, until that loop starts its next pass
        # and lets this one go. None for a loop that is free to run.
        self.wait = None
        self.lag = 0.0      # seconds after that pass to start: live_loop's delay
        # This thread's position in its own beats, counted as it sleeps rather
        # than derived from seconds, so a tempo change keeps its place in the
        # bar. None for the main thread, which falls back to seconds.
        self.beats = None
        self.pass_t = 0.0   # where the current pass began, to catch one that never sleeps
        # Reading counts as of this task's last sleep. What makes hit()
        # idempotent: asking twice in one pass gives the same answer, because
        # the mark only moves when the thread does.
        #
        # A new thread starts having seen everything that came before it
        # began. Otherwise its first pass answers hit() for a button pressed,
        # or a trigger sent across a room, at any time since the page loaded.
        self.mb_seen = _seqs_at(t - 2 * _EPS)
        self.last = None    # when this thread last ran: what a late reading is late for


# In a room (src/net) the tempo a program starts at is the room's, and beats
# are counted from the room's epoch rather than from this Run, so every(8) and
# seq() agree between machines as well as between loops. Outside a room these
# stay as they are: 60 bpm, and beat 0 where the first loop starts.
_ROOM_BPM = 60.0
_BEAT0 = None     # the room's beat number at _BEAT_T; None outside a room
_BEAT_T = 0.0


def _set_room_bpm(bpm):
    global _ROOM_BPM
    bpm = float(bpm)
    if 0 < bpm < _INF:
        _ROOM_BPM = bpm


def _prime(now, beat0=None):
    # beat0 comes with a Run that starts from silence in a room: `now` is then
    # the next shared bar line, a little in the future, and beat0 its number.
    # A hot swap primes with the time alone and leaves the count as it is.
    global _NOW, _BEAT0, _BEAT_T, _ORIGIN
    _NOW = now
    if beat0 is not None:
        _BEAT0 = float(beat0)
        _BEAT_T = now
        _ORIGIN = now - _BEAT0 * 60.0 / _ROOM_BPM


def _reset():
    global _CUR, _EV, _ORIGIN, _USER, _BEAT0
    _ORIGIN = 0.0
    _BEAT0 = None
    _settle(True)       # what was on its way has arrived: values outlive a Stop
    _USER = None
    _SLIDERS.clear()
    _SLIDER_AUTO.clear()
    _TASKS.clear()
    del _ORDER[:]
    del _EV[:]
    _CUR = None


# ---------------------------------------------------------------- scheduler

def _frontier():
    f = _NOW
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead and tk.t > f:
            f = tk.t
    return f


def _spawn(nm, fn, sync, delay, line=-1):
    global _ORIGIN
    if not isinstance(nm, str):
        raise TypeError("live_loop() name must be a string, like live_loop('drums')")
    tk = _TASKS.get(nm)
    if tk is not None and not tk.dead:
        tk.fn = fn                      # hot swap; current iteration finishes
        tk.line = line
        if _CUR is not None:            # so editing a top-level use_bpm and
            tk.bpm = _CUR.bpm           # re-running actually retunes the loop
            tk.synth = _CUR.synth
        return
    spb = 60.0 / (_CUR.bpm if _CUR is not None else 60.0)
    st = _TASKS.get(sync) if sync is not None else None
    if st is not None and not st.dead:
        # Parked until sync begins its next pass, which is where its phase
        # is. Its next event would only be in phase for a loop that plays
        # once per pass; a drum pattern's next hit may be mid-bar.
        t0 = st.t
    elif sync is not None:
        t0 = _frontier()
        b0 = _beats_at(t0)[0]
    elif _frontier() <= _NOW + 1e-6:
        # nothing else is playing, so there is no phase to respect: start now
        # rather than making the user wait out a beat of silence, and count
        # beats from here
        t0 = _NOW
        if _BEAT0 is None:
            _ORIGIN = t0
            b0 = 0.0
        else:
            # in a room: the room's count, carried on at the room's tempo
            b0 = _BEAT0 + (t0 - _BEAT_T) * (_ROOM_BPM / 60.0)
            _ORIGIN = t0 - b0 * spb
    else:
        # start on the next beat past everything already scheduled, so a new
        # loop never emits into the past and lands in phase - the next beat
        # as the loops already playing count it
        f = _frontier()
        bf, ref_bpm = _beats_at(f)
        b0 = math.floor(bf + 1e-6) + 1.0
        t0 = f + (b0 - bf) * 60.0 / ref_bpm
    tk = Task(nm, fn, t0 + delay * spb)
    tk.line = line
    if not (st is not None and not st.dead):
        tk.beats = b0 + delay
    if st is not None and not st.dead:
        tk.wait = sync
        tk.lag = delay * spb
    # derived from the spawning thread, so seeding at the top level makes the
    # whole piece reproducible, while the name keeps siblings independent
    tk.seed = _mix(nm, _CUR.seed if _CUR is not None else _BASE_SEED)
    if _CUR is not None:
        tk.bpm = _CUR.bpm
        tk.synth = _CUR.synth
    _TASKS[nm] = tk
    _ORDER.append(nm)


def _beats_at(t):
    # Beats at time t, as a loop already playing counts them, and the tempo
    # it counts at. With none playing, beats since the origin at this tempo.
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead and tk.wait is None and tk.beats is not None:
            return tk.beats + (t - tk.t) * (tk.bpm / 60.0), tk.bpm
    bpm = _CUR.bpm if _CUR is not None else 60.0
    return (t - _ORIGIN) * (bpm / 60.0), bpm


def _exc(e):
    # The user's line behind the traceback: the innermost frame that is in
    # the program, minus what the transform prepended. A frame in runtime.py
    # (a bad argument to play(), say) must blame the call, not the runtime.
    ln = -1
    try:
        buf = io.StringIO()
        sys.print_exception(e, buf)
        tag = 'File "' + _PROG + '", line '
        for part in buf.getvalue().split('\n'):
            i = part.find(tag)
            if i < 0:
                continue
            j = i + len(tag)
            k = j
            while k < len(part) and '0' <= part[k] <= '9':
                k += 1
            if k > j:
                ln = max(1, int(part[j:k]) - _LINE_OFF)
    except Exception:
        pass
    return ln, type(e).__name__ + ': ' + str(e)


def _fail(task, e):
    task.dead = True
    _release(task, max(task.t, _NOW))
    ln, msg = _exc(e)
    _LOG.append('X|' + task.name + '|' + str(ln) + '|' + msg)


def _die(task, msg, line=None):
    # For a failure with no traceback to read: blame the loop's own line.
    task.dead = True
    _release(task, max(task.t, _NOW))
    _LOG.append('X|' + task.name + '|' + str(task.line if line is None else line) + '|' + msg)


def _fmt(x):
    return str(int(x)) if x == int(x) else str(x)


def _step(task, horizon):
    global _CUR
    guard = 0
    stall = 0
    last = task.t
    while task.t < horizon and not task.dead and task.wait is None:
        # A loop that never sleeps would spin forever. Detect it by lack of
        # progress on the logical clock rather than by raw iteration count, so
        # a legitimately fast loop is never falsely accused.
        if task.t > last:
            last = task.t
            stall = 0
        else:
            stall += 1
            if stall > 64:
                _die(task, 'loop body never calls sleep() - it would run forever')
                return
        guard += 1
        if guard > 20000:
            _die(task, 'scheduler bailed out')
            return
        _CUR = task
        if task.gen is None:
            _release(task)
            try:
                r = task.fn()
            except Exception as e:
                _fail(task, e)
                return
            if hasattr(r, 'send'):
                task.gen = r
                task.pass_t = task.t
            else:
                if task.name == MAIN:
                    task.dead = True
                    return
                # Stop at once: going round again would play the same notes
                # at the same instant, dozens at a time, before it was caught.
                _die(task, 'loop body never calls sleep() - it would run forever')
                return
        try:
            d = next(task.gen)
        except StopIteration:
            task.gen = None
            if task.name == MAIN:
                task.dead = True
            elif task.t == task.pass_t:
                # sleeps on some paths but not this one, e.g. under an if
                _die(task, "this pass didn't sleep - every way through a live_loop needs a sleep()")
                return
            continue
        except Exception as e:
            _fail(task, e)
            return
        if d is None:
            d = 0.0
        try:
            d = float(d)
        except (TypeError, ValueError):
            _bad_sleep(task, 'sleep() needs a number of beats, not ' + repr(d))
            return
        if d != d or d in (_INF, -_INF):
            # nan would park the loop forever with no word, and so would inf
            _bad_sleep(task, 'sleep(%s): needs a number of beats it can finish' % d)
            return
        if d < 0:
            _bad_sleep(task, 'sleep(%s): can\'t sleep a negative number of beats' % _fmt(d))
            return
        task.mb_seen = _seqs_at(task.t)
        task.last = task.t
        task.t += d * (60.0 / task.bpm)
        if task.beats is not None:
            task.beats += d


_INF = float('inf')


def _bad_sleep(task, msg):
    # Raised inside the loop, at the yield the sleep() became, so the
    # traceback - and the red line - lands on the sleep itself rather than
    # on the live_loop it belongs to.
    line = None
    try:
        task.gen.throw(ValueError(msg))
    except Exception as e:
        line = _exc(e)[0]
    _die(task, msg, line if line is not None and line >= 1 else None)


def _release(task, t=None):
    # A new pass of task is starting at task.t: whatever was synced to it
    # starts there too, delayed by its own delay if it asked for one. Also
    # called when task dies, so nothing waits forever on a loop that is gone.
    global _RELEASED
    for nm in _ORDER:
        w = _TASKS.get(nm)
        if w is not None and w.wait == task.name:
            w.wait = None
            tb = task.beats if task.beats is not None else _beats_at(task.t)[0]
            if t is not None:
                tb += (t - task.t) * (task.bpm / 60.0)
            w.beats = tb + w.lag * (w.bpm / 60.0)
            w.t = (task.t if t is None else t) + w.lag
            _RELEASED = True


_RELEASED = False


def _run_until(now, horizon):
    global _NOW, _CUR, _RELEASED
    _NOW = now
    _settle()
    # A loop released by one later in the order gets its turn in the same
    # pass, rather than a poll late.
    _RELEASED = True
    while _RELEASED:
        _RELEASED = False
        for nm in list(_ORDER):
            tk = _TASKS.get(nm)
            if tk is None or tk.dead:
                continue
            _step(tk, horizon)
    _CUR = None


def _run_main(fn, run_id=0):
    global _CUR, _RUN
    _RUN = run_id
    _WARNED.clear()     # a fresh Run says each warning once more
    # Drop remembered values so the literals in the freshly-run source win.
    _SLIDERS.clear()
    old = _TASKS.get(MAIN)
    if old is not None:
        old.dead = True
    tk = Task(MAIN, fn, _NOW)
    tk.seed = _mix(MAIN, _BASE_SEED)
    _TASKS[MAIN] = tk
    if MAIN not in _ORDER:
        _ORDER.append(MAIN)
    # step it once immediately so live_loop decorators register right away
    _step(tk, _NOW + 0.0001)
    _CUR = None


def _alive():
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead:
            return 1
    return 0


# MicroPython's runPython does not return values to JS, so results are stashed
# in globals and read back with mp.globals.get().
_OUT = ''
_AHEAD = 0.0
_ALIVE = 0
_LOOPS = ''


def _names():
    out = []
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead and nm != MAIN:
            out.append(nm)
    return ', '.join(out)


def _headroom(now):
    # How far the LEAST advanced thread has got past the audio clock. The
    # frontier is useless here: one loop sleeping 4 beats sits seconds ahead
    # while another is about to underrun. The minimum is the number that says
    # whether we are keeping up.
    h = None
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead and tk.wait is None:
            if h is None or tk.t < h:
                h = tk.t
    return 0.0 if h is None else h - now


def _poll(now, horizon):
    global _OUT, _AHEAD, _ALIVE, _LOOPS
    _run_until(now, horizon)
    _OUT = _drain()
    _AHEAD = _headroom(now)
    _ALIVE = _alive()
    _LOOPS = _names()


def _flush():
    global _OUT, _LOOPS
    _OUT = _drain()
    _LOOPS = _names()


def _drain():
    out = []
    for ev in _EV:
        t, kind, loc, p = ev
        a = -1
        b = -1
        if loc is not None:
            a = loc[0]
            b = loc[1]
        parts = []
        for k in p:
            # Sanitise the RENDERED value, not just str instances: a tuple or
            # list would otherwise carry a comma through and shred the k=v
            # parser on the other side.
            v = str(p[k]).replace(',', '').replace('=', '').replace('|', '')
            parts.append(k + '=' + v)
        out.append('e|%f|%s|%d|%d|%s' % (t, kind, a, b, ','.join(parts)))
    del _EV[:]
    for l in _LOG:
        out.append(l)
    del _LOG[:]
    return '\n'.join(out)


# ---------------------------------------------------------------------- DSL

def live_loop(name=None, sync=None, delay=0.0, _line=-1):
    if callable(name):
        fn = name
        _spawn(fn.__name__, fn, None, 0.0, _line)
        return fn

    def deco(fn):
        _spawn(name if name else fn.__name__, fn, sync, delay, _line)
        return fn
    return deco


_NOTE_BASE = {'c': 0, 'd': 2, 'e': 4, 'f': 5, 'g': 7, 'a': 9, 'b': 11}


def note(s):
    if isinstance(s, (int, float)):
        return s
    bad = ValueError("not a note: %r (try 'c4', 'fs3' or 'eb5', or a midi number)" % (s,))
    if not isinstance(s, str):
        raise bad
    s = s.strip().lower()
    if not s or s[0] not in _NOTE_BASE:
        raise bad
    v = _NOTE_BASE[s[0]]
    i = 1
    while i < len(s) and s[i] in 'sb#f':
        v += 1 if s[i] in 's#' else -1
        i += 1
    try:
        octv = int(s[i:]) if i < len(s) else 4
    except ValueError:
        raise bad
    return v + (octv + 1) * 12


_SCALES = {
    'major': [0, 2, 4, 5, 7, 9, 11],
    'minor': [0, 2, 3, 5, 7, 8, 10],
    'major_pentatonic': [0, 2, 4, 7, 9],
    'minor_pentatonic': [0, 3, 5, 7, 10],
    'dorian': [0, 2, 3, 5, 7, 9, 10],
    'phrygian': [0, 1, 3, 5, 7, 8, 10],
    'mixolydian': [0, 2, 4, 5, 7, 9, 10],
    'blues': [0, 3, 5, 6, 7, 10],
    'chromatic': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
}

_CHORDS = {
    'major': [0, 4, 7], 'minor': [0, 3, 7], 'major7': [0, 4, 7, 11],
    'minor7': [0, 3, 7, 10], 'dom7': [0, 4, 7, 10], 'dim': [0, 3, 6],
    'aug': [0, 4, 8], 'sus2': [0, 2, 7], 'sus4': [0, 5, 7],
}


class Ring:
    def __init__(self, xs):
        self.xs = list(xs)

    def __getitem__(self, i):
        return self.xs[i % len(self.xs)]

    def __len__(self):
        return len(self.xs)

    def __iter__(self):
        return iter(self.xs)


def ring(xs):
    return Ring(xs)


def scale(root, name='major', num_octaves=1):
    r = note(root)
    iv = _SCALES[name]
    out = []
    for o in range(num_octaves):
        for x in iv:
            out.append(r + x + 12 * o)
    out.append(r + 12 * num_octaves)
    return Ring(out)


def chord(root, name='major'):
    r = note(root)
    return Ring([r + x for x in _CHORDS[name]])


# Randomness is per thread. A shared stream would mean one loop's draws
# perturbed another's, so what a live_loop played would depend on how many
# times its neighbours happened to roll in between — and use_random_seed in one
# loop would silently reseed every other. Each thread gets its own stream,
# derived from its name so it is reproducible but decorrelated from its
# siblings.
_BASE_SEED = 20260904
_ORPHAN = _BASE_SEED


def _mix(name, seed):
    h = (seed ^ 2166136261) & 0xFFFFFFFF
    for c in name:
        h = ((h ^ ord(c)) * 16777619) & 0xFFFFFFFF
    return h or 1


def _advance(x):
    # xorshift32: an LCG's low bits cluster badly at the small sample counts a
    # bar of music actually draws
    x = (x ^ (x << 13)) & 0xFFFFFFFF
    x = x ^ (x >> 17)
    x = (x ^ (x << 5)) & 0xFFFFFFFF
    return x or 1


def _rnd():
    global _ORPHAN
    if _CUR is None:
        _ORPHAN = _advance(_ORPHAN)
        return _ORPHAN / 4294967296.0
    _CUR.seed = _advance(_CUR.seed)
    return _CUR.seed / 4294967296.0


def _scramble(s):
    # xorshift starts slowly from a small state: seed 3 drew 0.0002 then 0.047,
    # so every small seed began with choose() picking the first item, seeds 0
    # and 1 were the same stream, and nearby seeds sounded alike. Hash the
    # seed (murmur3's finaliser) so every seed starts somewhere unrelated.
    x = (s + 0x9E3779B9) & 0xFFFFFFFF
    x = ((x ^ (x >> 16)) * 0x85EBCA6B) & 0xFFFFFFFF
    x = ((x ^ (x >> 13)) * 0xC2B2AE35) & 0xFFFFFFFF
    return (x ^ (x >> 16)) or 1


def use_random_seed(s):
    """Reseed this thread only. Other live_loops are unaffected."""
    _CUR.seed = _scramble(int(s) & 0xFFFFFFFF)


def rrand(lo=0.0, hi=1.0):
    return lo + (hi - lo) * _rnd()


def rrand_i(lo, hi):
    # Ends rounded and put in order, and floored rather than int()'d: int()
    # truncates toward zero, so a negative low end almost never came up and
    # rrand_i(-1, -1) gave 0.
    lo = int(round(lo))
    hi = int(round(hi))
    if lo > hi:
        lo, hi = hi, lo
    return lo + int(math.floor((hi - lo + 1) * _rnd()))


def one_in(n):
    # one_in(0) is never, not a divide-by-zero in the middle of a set
    return n > 0 and _rnd() < (1.0 / n)


# ------------------------------------------------------------- micro:bit
#
# A board is a slider that moves itself. Readings arrive from the main thread
# exactly as a slider drag does, and are read here at emit time, so they cross
# into logical time by the same route and need no new machinery.
#
# A channel carries 0..1, like every signal in the language: mb(name, lo, hi)
# maps it the way sine(4, lo, hi) maps a sweep. Scale on the board.
#
# Deliberately NOT cleared by _reset(): the values belong to the hardware, not
# to the program, so stopping and re-running keeps the controller live.
_MB = {}
_MB_SEQ = {}

# Readings that take effect at a time rather than at once: [at, name, value],
# `at` in this machine's logical seconds. A room stamps every send() with the
# beat it lands on (see send), and each machine holds it here until its own
# threads reach that beat - which is what puts a trigger on the same beat for
# everyone, however far ahead of the sound each of them is computing.
#
# Nothing is applied by a timer. mb() and hit() ask "as of this thread's
# time", so two loops a lookahead apart each see a reading arrive at the same
# musical moment. _settle() folds a reading into _MB once every thread is past
# it, purely so this list stays short.
_MB_DUE = []
_MB_AT = {}       # name -> the `at` of the value now in _MB, if it came from here
_LATE = 0         # readings that arrived after their beat had been computed
_EPS = 1e-6


def _set_mb(name, value, quiet=False):
    # quiet: a value to hold, not an event - what a room hands a newcomer.
    # It sets what mb() reads and leaves hit() alone.
    _MB[name] = float(value)
    if not quiet:
        _MB_SEQ[name] = _MB_SEQ.get(name, 0) + 1


def _value_at(name, t):
    v = _MB.get(name, 0.0)
    best = _MB_AT.get(name)
    for d in _MB_DUE:
        if d[1] == name and d[0] <= t + _EPS and (best is None or d[0] >= best):
            best = d[0]
            v = d[2]
    return v


def _seqs_at(t):
    seqs = dict(_MB_SEQ)
    for d in _MB_DUE:
        if d[0] <= t + _EPS:
            seqs[d[1]] = seqs.get(d[1], 0) + 1
    return seqs


def _seq_at(name, t):
    n = _MB_SEQ.get(name, 0)
    for d in _MB_DUE:
        if d[1] == name and d[0] <= t + _EPS:
            n += 1
    return n


def _settle(everything=False):
    if not _MB_DUE:
        return
    # the earliest time any thread will next read at; with no thread left to
    # read, there is nothing to wait for
    floor = None
    if not everything:
        for nm in _ORDER:
            tk = _TASKS.get(nm)
            if tk is not None and not tk.dead and tk.wait is None:
                if floor is None or tk.t < floor:
                    floor = tk.t
    keep = []
    _MB_DUE.sort(key=lambda d: d[0])
    for d in _MB_DUE:
        if floor is not None and d[0] > floor + _EPS:
            keep.append(d)
            continue
        at, name, value = d
        # a late one must not put an older value back over a newer
        if _MB_AT.get(name) is None or at >= _MB_AT[name]:
            _MB[name] = value
            _MB_AT[name] = at
        _MB_SEQ[name] = _MB_SEQ.get(name, 0) + 1
    _MB_DUE[:] = keep


def _room_beat(t):
    return _BEAT0 + (t - _BEAT_T) * (_ROOM_BPM / 60.0)


def _lead():
    # How far ahead a send() lands, in room beats: the fewest whole beats that
    # give at least 0.4s. Everyone is computing a quarter of a second ahead of
    # what they hear, so a message has to be for a beat nobody has reached
    # yet, with room left over for the network.
    n = int(math.ceil(0.4 * _ROOM_BPM / 60.0 - 1e-9))
    return n if n > 1 else 1


def _recv_mb(name, value, beat):
    """A reading from the room, for a room beat. Sets _LATE to 1 if that beat
    has already been computed here, in which case it is heard on the next pass
    instead - as late as it is, and no later."""
    global _LATE
    _LATE = 0
    if _BEAT0 is None or beat is None:
        _set_mb(name, value)        # not on the room's count: nothing to wait for
        return
    at = _BEAT_T + (float(beat) - _BEAT0) * 60.0 / _ROOM_BPM
    if at > _NOW + 5.0:
        # Seconds ahead of anything we could be about to play: the sender is
        # counting from somewhere else (a server restarted under one of us,
        # say). Better now than whenever that turns out to be.
        _LATE = 1
        at = _NOW
    for nm in _ORDER:
        tk = _TASKS.get(nm)
        if tk is not None and not tk.dead and tk.last is not None and tk.last >= at - _EPS:
            _LATE = 1
            break
    _MB_DUE.append([at, name, float(value)])


def mb(name, lo=None, hi=None):
    """The board's latest reading for a channel, 0..1, optionally mapped.

    mb("tilt_x") is the raw 0..1. mb("tilt_x", 50, 110) maps it, the same way
    sine(4, 50, 110) does. A channel nothing has sent yet reads 0, which is lo
    once mapped - silence rather than a crash when a board is unplugged.
    """
    v = _value_at(name, _CUR.t) if (_MB_DUE and _CUR is not None) else _MB.get(name, 0.0)
    if lo is None and hi is None:
        return v
    if lo is None:
        lo = 0.0
    if hi is None:
        hi = 1.0
    if v < 0.0:
        v = 0.0
    elif v > 1.0:
        v = 1.0
    return lo + (hi - lo) * v


def hit(name):
    """True when a new non-zero reading arrived since this thread's last sleep.

    For the things that happen rather than the things that vary: a button, a
    shake, a touched pin. Non-zero because a board that reports a button every
    tick sends a stream of zeros between presses, and only the presses are
    events.

    It is a question about the beat, like every(), not a counter: asking twice
    in one pass gives the same answer both times.
    """
    if _CUR is None:
        return False
    if not _MB_DUE:
        if not _MB.get(name, 0.0):
            return False
        return _MB_SEQ.get(name, 0) != _CUR.mb_seen.get(name, 0)
    if not _value_at(name, _CUR.t):
        return False
    return _seq_at(name, _CUR.t) != _CUR.mb_seen.get(name, 0)


# ------------------------------------------------------------------ room
#
# send() is the other half of mb() and hit(): it publishes a channel, for
# everyone in the room to read as if it came from a board.
#
# On the room's count (a Run that started on the room's bar line), a send is
# for a beat: this one plus a delay, _lead() unless the program says. It is
# held here until this machine's threads reach that beat, and it goes out on
# the network at once, carrying the beat, for every other machine to do the
# same. So the sender hears it when everyone does - one beat later at 120,
# and on the same beat.
#
# delay=0 is allowed, and is the experiment: the sender hears it on the beat
# it was sent, and everyone else as soon as it reaches them, which is after
# that beat. That gap is the network, made audible.
#
# Off the count - no room, or a room whose downbeat this Run did not get -
# there is no beat to name: the value is read here at once, or `delay` of
# this thread's beats later if one was given.

def _chan_ok(name):
    if not name or len(name) > 32 or '0' <= name[0] <= '9':
        return False
    for c in name:
        if not ('a' <= c <= 'z' or 'A' <= c <= 'Z' or '0' <= c <= '9' or c == '_'):
            return False
    return True


def send(name, value=1, delay=None, _loc=None):
    """Publish a channel to the room: send("ana_x", 0.7), or send("go").

    Channels carry 0..1, like a board's. A bare send("go") is worth 1, which
    is what hit("go") listens for. delay is how many beats from now it takes
    effect, for everyone; left out, a room gives it a beat or so of notice.
    """
    name = _val(name)
    if not isinstance(name, str) or not _chan_ok(name):
        raise ValueError('send() needs a channel name made of letters, digits and _, '
                         'like send("ana_x", 0.5) - got %s' % repr(name))
    v = _val(value)
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise ValueError('send("%s", ...) needs a number from 0 to 1, not %s' % (name, repr(v)))
    if v != v or v in (_INF, -_INF):
        raise ValueError('send("%s", %s): needs a number from 0 to 1' % (name, v))
    if (v < 0.0 or v > 1.0) and ('send', name) not in _WARNED:
        _WARNED.add(('send', name))
        _LOG.append('W|send("%s", %s): channels carry 0..1, so mb("%s", lo, hi) will clamp it - scale it before sending'
                    % (name, _fmt(v), name))
    d = _val(delay)
    if d is not None:
        try:
            d = float(d)
        except (TypeError, ValueError):
            d = -1.0
        if not (0.0 <= d < _INF):
            # not an error: the message still matters more than when it lands
            if ('send-delay', name) not in _WARNED:
                _WARNED.add(('send-delay', name))
                _LOG.append('W|send("%s", delay=%s): delay is a number of beats, 0 or more - using the usual one'
                            % (name, delay if isinstance(delay, str) else _val(delay)))
            d = None
    # `in` is how many seconds after this call the value takes effect: what a
    # listener with no beat count of its own - a micro:bit on the end of a
    # cable - waits before acting on it.
    if _BEAT0 is None:
        if d:
            wait = d * 60.0 / _CUR.bpm
            _MB_DUE.append([_CUR.t + wait, name, v])
            _emit('send', {'name': name, 'value': v, 'in': '%.4f' % wait}, _loc)
        else:
            _set_mb(name, v)
            _emit('send', {'name': name, 'value': v}, _loc)
        return
    lead = _lead() if d is None else d
    wait = lead * 60.0 / _ROOM_BPM
    _MB_DUE.append([_CUR.t + wait, name, v])
    # fixed-point, so the beat reads the same on every machine
    _emit('send', {'name': name, 'value': v, 'beat': '%.6f' % (_room_beat(_CUR.t) + lead),
                   'in': '%.4f' % wait}, _loc)


def beat():
    """This thread's position, in beats, since the run started.

    The clock every other timing question is asked of. every() is written in
    terms of it, and so is anything it does not cover: beat() % 8 < 1 is the
    first beat of each bar of 8.
    """
    return _beats()


def every(n, offset=0.0):
    """True when this beat lands on the n-beat grid. offset shifts the grid.

    The functional answer to "sometimes": no counter to advance, no state to
    get out of step after a hot swap. Two loops asking every(8) agree, because
    both are asking about the beat rather than about how many times they have
    each been round.

    It tests the grid, so n wants to be a multiple of the loop's own sleep -
    every(4) in a loop that sleeps 0.25 fires once every sixteen passes. A
    loop on a grid that never reaches a multiple of n never fires, which is
    the honest answer to a question that has none.
    """
    n = _val(n)
    if not n or n <= 0:
        return False
    b = _beats() - _val(offset)
    # The beat clock accumulates through seconds, so it drifts from the ideal
    # grid: measured under 1e-8 beats over 20000 sleeps, which this clears a
    # hundredfold while staying far below any offset worth writing.
    return abs(b - n * round(b / n)) < 1e-6


def choose(seq):
    if isinstance(seq, Ring):
        seq = seq.xs
    elif not isinstance(seq, (list, tuple, str, range)):
        # a set, a dict's keys, a generator: anything you can loop over
        try:
            seq = list(seq)
        except TypeError:
            raise TypeError('choose() picks from a list, like choose([60, 64, 67]) - got %s'
                            % type(seq).__name__)
    if not len(seq):
        raise IndexError('choose() was given nothing to pick from')
    return seq[int(_rnd() * len(seq))]


# ---------------------------------------------------------------- signals
#
# A parameter may be a number or a function of time, where time is this
# thread's logical position in beats. Nothing here holds state: the same beat
# always yields the same value, so a sweep survives a hot swap with its phase
# intact and never drifts from the grid.


def _beats():
    b = _CUR.beats
    if b is None:
        b = (_CUR.t - _ORIGIN) * (_CUR.bpm / 60.0)
    # A sum of float sleeps lands a hair off the grid - 2.0000000000000004 -
    # and beat() % 4 == 2 should still mean what it says. Snap to a fine
    # grid when within float noise of it.
    r = round(b * 960) / 960
    return r if abs(b - r) < 1e-6 else b


def _val(x):
    return x(_beats()) if callable(x) else x


def _at(x, t):
    return x(t) if callable(x) else x


class Signal:
    """A function of beat-time that composes like a number.

    sine(4, 0, 1) + 0.5 has to work: a signal is a value that happens to vary,
    and arithmetic is how you say where it sits and how far it reaches. Every
    operator returns another Signal, so they chain, and the reflected forms
    mean a plain number can come first - 60 + saw(8, 0, 12) is a rising line
    from note 60.
    """

    def __init__(self, fn, lo=None, hi=None):
        self.fn = fn
        # The range this signal was declared over, where it is knowable. A
        # slider given a signal and no range of its own uses this, so
        # slider(sine(8, -1, 1)) shows the whole sweep rather than clipping at
        # a default 0..1. Arithmetic drops it: nothing sensible to claim.
        self.lo = lo
        self.hi = hi

    def __call__(self, t):
        return self.fn(t)

    def __add__(self, o):
        return Signal(lambda t: self.fn(t) + _at(o, t))

    def __radd__(self, o):
        return Signal(lambda t: _at(o, t) + self.fn(t))

    def __sub__(self, o):
        return Signal(lambda t: self.fn(t) - _at(o, t))

    def __rsub__(self, o):
        return Signal(lambda t: _at(o, t) - self.fn(t))

    def __mul__(self, o):
        return Signal(lambda t: self.fn(t) * _at(o, t))

    def __rmul__(self, o):
        return Signal(lambda t: _at(o, t) * self.fn(t))

    def __truediv__(self, o):
        return Signal(lambda t: self.fn(t) / _at(o, t))

    def __rtruediv__(self, o):
        return Signal(lambda t: _at(o, t) / self.fn(t))

    def __mod__(self, o):
        return Signal(lambda t: self.fn(t) % _at(o, t))

    def __pow__(self, o):
        return Signal(lambda t: self.fn(t) ** _at(o, t))

    def __neg__(self):
        return Signal(lambda t: -self.fn(t))

    # Comparison gives a signal of 0 or 1, so it composes like any other -
    # amp=(sine(8) > 0.9) * 0.3 is a gate. __bool__ then reads it at the
    # current beat, which is what makes `if sine(8) > 0.9:` mean anything.
    def __lt__(self, o):
        return Signal(lambda t: 1.0 if self.fn(t) < _at(o, t) else 0.0, 0, 1)

    def __le__(self, o):
        return Signal(lambda t: 1.0 if self.fn(t) <= _at(o, t) else 0.0, 0, 1)

    def __gt__(self, o):
        return Signal(lambda t: 1.0 if self.fn(t) > _at(o, t) else 0.0, 0, 1)

    def __ge__(self, o):
        return Signal(lambda t: 1.0 if self.fn(t) >= _at(o, t) else 0.0, 0, 1)

    # Without this a signal in an `if` is just a truthy object, so
    # `if sine(8):` silently ran every time. Equality is deliberately left
    # alone: exact float equality on a continuous sweep is never what anyone
    # means, and defining it would drag `is`-style checks through here too.
    def __bool__(self):
        return bool(self.fn(_beats()))

    def __abs__(self):
        return Signal(lambda t: abs(self.fn(t)))


def saw(period=4.0, lo=0.0, hi=1.0):
    return Signal(lambda t: lo + (hi - lo) * ((t % period) / period), lo, hi)


def isaw(period=4.0, lo=0.0, hi=1.0):
    return Signal(lambda t: hi - (hi - lo) * ((t % period) / period), lo, hi)


def sine(period=4.0, lo=0.0, hi=1.0, phase=0.0):
    def f(t):
        a = (t / period + phase) * 2.0 * math.pi
        return lo + (hi - lo) * (0.5 + 0.5 * math.sin(a))
    return Signal(f, lo, hi)


def tri(period=4.0, lo=0.0, hi=1.0):
    def f(t):
        ph = (t % period) / period
        return lo + (hi - lo) * (2.0 * ph if ph < 0.5 else 2.0 * (1.0 - ph))
    return Signal(f, lo, hi)


def square(period=4.0, lo=0.0, hi=1.0, width=0.5):
    return Signal(lambda t: hi if ((t % period) / period) < width else lo, lo, hi)


def seq(values, step=1.0):
    xs = values.xs if isinstance(values, Ring) else list(values)
    nums = [x for x in xs if isinstance(x, (int, float))]
    lo = min(nums) if nums else None
    hi = max(nums) if nums else None
    # The beat clock is a sum of float sleeps, so it can land a hair short of
    # a step boundary; the same tolerance every() uses keeps that on its step.
    return Signal(lambda t: xs[int(math.floor(t / step + 1e-6)) % len(xs)], lo, hi)


def hold(value):
    if isinstance(value, (int, float)):
        return Signal(lambda t: value, value, value)
    return Signal(lambda t: value)


def lift(fn, *sources):
    # combine signals or constants with an ordinary function. Arithmetic no
    # longer needs this - it is for anything the operators do not cover.
    return Signal(lambda t: fn(*[_at(s, t) for s in sources]))


def use_synth(name):
    _CUR.synth = name


def use_bpm(b):
    bpm = float(b)
    if not (0 < bpm < _INF):
        # 0 divided by zero deep in the scheduler and stopped every loop;
        # a negative tempo ran time backwards
        raise ValueError('use_bpm() needs a tempo above 0, like use_bpm(120) - got %s' % b)
    _CUR.bpm = bpm


def log(*args):
    _LOG.append('L|' + ' '.join([str(a) for a in args]))


def _emit(kind, params, loc):
    out = {}
    for k in params:
        out[k] = _val(params[k])
    _EV.append((_CUR.t, kind, loc, out))


# Envelope times are in BEATS, like sleep() and a shape's life. Converted here,
# where this thread's tempo is known, so the audio engine never needs to hear
# about bpm - the same arrangement _shape() uses for life.
#
# attack and release are always sent, defaults included, or the engine's own
# fallbacks would be the one part of the envelope that ignored the tempo.
# decay and sustain default to 0, and 0 beats is 0 seconds either way.
def _envelope(kw):
    spb = _spb()
    kw['attack'] = _val(kw['attack']) * spb if 'attack' in kw else 0.01 * spb
    kw['release'] = _val(kw['release']) * spb if 'release' in kw else 0.5 * spb
    for k in ('decay', 'sustain'):
        if k in kw:
            kw[k] = _val(kw[k]) * spb


def play(n=60, _loc=None, **kw):
    n = _val(n)
    if n is None:
        return
    if isinstance(n, Ring):
        n = n.xs
    if isinstance(n, (list, tuple)):
        for x in n:
            play(x, _loc=_loc, **kw)
        return
    if isinstance(n, str):
        n = note(n)
    kw['note'] = n
    if 'synth' not in kw:
        kw['synth'] = _CUR.synth
    _known(kw['synth'], _SYNTH_NAMES, 'synth')
    _envelope(kw)
    _emit('synth', kw, _loc)


def sample(name='bd', _loc=None, **kw):
    name = _val(name)
    if not _known(name, _SAMPLE_NAMES, 'sample'):
        return      # silence, and a word in the log, rather than a stray click
    kw['name'] = name
    _emit('sample', kw, _loc)


# The names the audio engine knows, set by the worker from dsl.js so there is
# one list. None until then, which checks nothing.
_SAMPLE_NAMES = None
_SYNTH_NAMES = None
_WARNED = set()


def _set_names(samples, synths):
    global _SAMPLE_NAMES, _SYNTH_NAMES
    _SAMPLE_NAMES = samples
    _SYNTH_NAMES = synths


def _distance(a, b):
    # edit distance, for "did you mean"
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        cur = [i] + [0] * len(b)
        for j in range(1, len(b) + 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] != b[j - 1]))
        prev = cur
    return prev[len(b)]


def _known(name, names, what):
    # A misspelt name is a warning, not an error: an error would stop the loop
    # mid-performance over one drum. Said once per name per Run.
    if names is None or name in names:
        return True
    if (what, name) not in _WARNED:
        _WARNED.add((what, name))
        s = str(name).lower()
        near = [n for n in names if _distance(s, n) <= max(1, len(n) // 3) or (len(s) > 2 and (s in n or n in s))]
        other = _SYNTH_NAMES if what == 'sample' else _SAMPLE_NAMES
        if other is not None and name in other:
            # right name, wrong call
            hint = ('there is a synth by that name: play(60, synth="%s")' if what == 'sample'
                    else 'there is a sample by that name: sample("%s")') % name
        elif near:
            hint = 'did you mean ' + ' or '.join(['"%s"' % n for n in near[:3]]) + '?'
        else:
            hint = 'try ' + ', '.join(names[:6]) + ' ...'
        what_does = 'plays nothing' if what == 'sample' else 'plays as "saw"'
        _LOG.append('W|no %s called "%s" (it %s) - %s' % (what, name, what_does, hint))
    return False


# ---------------------------------------------------------------- visuals
#
# A shape is a note. circle() emits a timestamped event exactly as play()
# does, and the renderer spawns a shape with a lifetime envelope exactly as
# the synth spawns a voice with an ADSR. One event becomes sixty frames, so
# nothing here has to run per frame - which it could not, since this thread
# is a quarter second ahead of what you are hearing.
#
# Coordinates are -1..1 from the centre with y UP, matching the range a
# signal already produces: x=sine(4, -1, 1) sweeps the full width.


def _spb():
    return 60.0 / (_CUR.bpm if _CUR is not None else 60.0)


def _shape(name, kw, loc):
    kw['shape'] = name
    if 'grow' in kw:
        raise TypeError('grow= is now vr=, and adds rather than multiplies: '
                        'the old grow=g on radius r is vr=r*(g-1)')
    # life is in BEATS, like sleep(). Converted here, where this thread's
    # tempo is known, so the renderer never needs to hear about bpm.
    kw['life'] = _val(kw['life']) * _spb() if 'life' in kw else _spb()
    _emit('viz', kw, loc)


def _radii(kw, r, rx, ry, vr=None):
    # r is the shorthand that sets both radii, exactly as it always has; rx and
    # ry override it one axis at a time. Same shape of idea as rect's w and h.
    kw['rx'] = r if rx is None else rx
    kw['ry'] = r if ry is None else ry
    if 'vr' in kw:
        v = kw.pop('vr')
        kw.setdefault('vrx', v)
        kw.setdefault('vry', v)


def circle(x=0.0, y=0.0, r=0.15, rx=None, ry=None, _loc=None, **kw):
    kw['x'] = x
    kw['y'] = y
    _radii(kw, r, rx, ry)
    _shape('circle', kw, _loc)


def rect(x=0.0, y=0.0, w=0.3, h=0.3, _loc=None, **kw):
    # A rectangle has width and height, not a radius. It grows with vw and vh,
    # the same way a circle grows with vr: every geometry parameter has a
    # matching v.
    kw['x'] = x
    kw['y'] = y
    kw['w'] = w
    kw['h'] = h
    _shape('rect', kw, _loc)


def poly(n=3, x=0.0, y=0.0, r=0.15, rx=None, ry=None, _loc=None, **kw):
    kw['n'] = n
    kw['x'] = x
    kw['y'] = y
    _radii(kw, r, rx, ry)
    _shape('poly', kw, _loc)


def line(x=0.0, y=0.0, x2=0.0, y2=0.0, _loc=None, **kw):
    kw['x'] = x
    kw['y'] = y
    kw['x2'] = x2
    kw['y2'] = y2
    _shape('line', kw, _loc)


def arc(x=0.0, y=0.0, r=0.2, a0=0.0, a1=0.5, rx=None, ry=None, _loc=None, **kw):
    kw['x'] = x
    kw['y'] = y
    kw['a0'] = a0
    kw['a1'] = a1
    _radii(kw, r, rx, ry)
    _shape('arc', kw, _loc)


# Frame state. These persist until changed, and land on the beat they were
# written on rather than smoothing across it - blurring the downbeat is the
# one thing a visual should not do.

def bg(hue=0.62, sat=0.35, val=0.06, _loc=None):
    _emit('vizstate', {'hue': hue, 'sat': sat, 'val': val}, _loc)


def trails(amount=0.9, _loc=None):
    # 1 is no fade at all: everything drawn stays until trails drops again
    a = _val(amount)
    _emit('vizstate', {'trails': min(1.0, max(0.0, a))}, _loc)


def glow(on=1, _loc=None):
    _emit('vizstate', {'glow': 1 if _val(on) else 0}, _loc)


def mirror(n=1, flip=1, _loc=None):
    # cost per frame is shapes x segments, hence the ceiling
    _emit('vizstate', {'mirror': min(12, max(1, int(_val(n)))),
                       'flip': 1 if _val(flip) else 0}, _loc)


# A slider's identity is where it is written. Values live here; the source keeps
# the literal, which is what makes a dragged value survive a re-run.
_SLIDERS = {}


_SLIDER_AUTO = {}


def slider(value=0.5, lo=None, hi=None, step=None, label=None, _loc=None):
    """A number you can grab. Hand it a function of time instead of a literal
    and it drives itself, overriding the hand value and moving to match."""
    key = ('%d:%d' % (_loc[0], _loc[1])) if _loc else 'anon'
    auto = callable(value)

    # A signal knows the range it sweeps, so an automated slider does not need
    # to be told one twice. Falls back to 0..1 for a bare number, or for a
    # composed signal that can no longer say.
    if lo is None:
        lo = getattr(value, 'lo', None) if auto else None
        if lo is None:
            lo = 0.0
    if hi is None:
        hi = getattr(value, 'hi', None) if auto else None
        if hi is None:
            hi = 1.0

    if key not in _SLIDERS:
        cur = float(_val(value))
        _SLIDERS[key] = cur
        _SLIDER_AUTO[key] = auto
        if step is None:
            lof = float(lo)
            hif = float(hi)
            # A range written in whole numbers (midi notes, bpm, cutoff) wants
            # whole-number steps; a 0..1 range wants fine ones.
            if lof == int(lof) and hif == int(hif) and (hif - lof) >= 10:
                step = 1
            else:
                step = (hif - lof) / 100.0
        _LOG.append('S|%s|%s|%s|%s|%s|%s|%d|%d' % (
            key, str(lo), str(hi), str(step), str(cur), label or '',
            1 if auto else 0, _RUN))
        return cur

    if auto:
        cur = float(value(_beats()))
        if abs(cur - _SLIDERS[key]) > 1e-9:
            _SLIDERS[key] = cur
            # timestamped so the thumb moves in step with what is heard, not
            # a lookahead window early
            _LOG.append('V|%s|%f|%f|%d' % (key, cur, _CUR.t, _RUN))
        return cur

    return _SLIDERS[key]


def _set_slider(key, v):
    _SLIDERS[key] = float(v)
