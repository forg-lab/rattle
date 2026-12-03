import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Prec, ChangeSet, Compartment } from '@codemirror/state';
import { Decoration, keymap } from '@codemirror/view';
import { python } from '@codemirror/lang-python';
import { indentUnit } from '@codemirror/language';
import { indentMore, indentLess } from '@codemirror/commands';
import {
  autocompletion, acceptCompletion, closeCompletion,
  startCompletion, moveCompletionSelection,
} from '@codemirror/autocomplete';
import { oneDark } from '@codemirror/theme-one-dark';
import { rattleCompletions } from './complete.js';
import { sliderField, setSliders, sliderValues, configureSliders, applySliderValue } from './slider.js';
import { MicroBit } from './microbit.js';
import {
  setSites, siteField, errField, siteMark, flashIn, clearFlashesIn, markErrorIn,
} from './marks.js';
import { Engine } from './audio.js';
import { clockPublisher, LATE } from './clock.js';
import { Visuals } from './visuals.js';
import { dslHover } from './hover.js';
import { getPref, setPref } from './prefs.js';
import { savedLesson, saveLesson, forgetLesson, openLesson, lastLesson } from './lessons.js';
import './style.css';

const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

// Demos double as the docs; the first one is what loads on a cold start.
const demoModules = import.meta.glob('../demos/*.py', { query: '?raw', import: 'default', eager: true });

const DEMOS = Object.keys(demoModules).sort().map((path) => {
  const file = path.split('/').pop().replace(/\.py$/, '');
  return {
    file,
    label: file.replace(/^\d+[-_]?/, '').replace(/[-_]/g, ' '),
    code: demoModules[path],
  };
});

// The tutorial: numbered lessons, meant to be worked through in order, so
// they keep their numbers in the menu ("3 for loops"), and each one keeps the
// student's edits (lessons.js).
const lessonModules = import.meta.glob('../tutorial/*.py', { query: '?raw', import: 'default', eager: true });
// The visuals tutorial is a page of its own (visuals-tutorial.html). What is
// here is its last part, the piece, which wants the whole editor; it switches
// the canvas on as it loads.
const vizLessonModules = import.meta.glob('../tutorial/visuals/*.py', { query: '?raw', import: 'default', eager: true });

const lessonsFrom = (modules, dir, viz) => Object.keys(modules).sort().map((path) => {
  const file = path.split('/').pop().replace(/\.py$/, '');
  return {
    file: dir + file,
    label: file.replace(/^0*(\d+)[-_]?/, '$1 ').replace(/[-_]/g, ' '),
    code: modules[path],
    lesson: true,
    viz,
  };
});
const LESSONS = lessonsFrom(lessonModules, 'tutorial/', false);
const VIZ_LESSONS = lessonsFrom(vizLessonModules, 'tutorial/visuals/', true);

// A file of the student's own: empty, first in the menu, and kept like a
// lesson. Everything else in the menu is somebody else's code, which left
// students unsure where their own was meant to go.
const BLANK = { file: 'blank', label: 'blank file', code: '', lesson: true, blank: true };

const findPiece = (file) => [BLANK, ...LESSONS, ...VIZ_LESSONS, ...DEMOS].find((x) => x.file === file);

// ?open=<file> asks for a piece by name: how the visuals tutorial page hands
// over to the editor. Taken off the address once read, so a later reload
// comes back to wherever the student has got to since.
const asked = findPiece(new URLSearchParams(location.search).get('open'));
if (asked) {
  openLesson(asked.lesson ? asked.file : null);
  // only `open` comes off: ?room and ?suggest are read further down, and are
  // part of where the student is
  const rest = new URLSearchParams(location.search);
  rest.delete('open');
  // a flag with no value is written back as it came, ?room rather than ?room=
  const query = rest.toString().replace(/=(?=&|$)/g, '');
  history.replaceState(null, '', location.pathname + (query ? '?' + query : '') + location.hash);
}

// A student who reloads mid-tutorial comes back to their lesson.
let current = asked || findPiece(lastLesson()) || DEMOS[0] || null;
const DEFAULT = current ? (current.lesson && savedLesson(current.file)) || current.code : '# no demos found\n';

// ---------------------------------------------------------------- highlight

// Events carry offsets into the source as it was when Run was pressed. Keep the
// edits made since, so a highlight still lands on the right characters when you
// have been typing while the music plays.
let sinceRun = null;

// ------------------------------------------------------------------ editor

// Reconfigurable at runtime, so flipping the hover preference is a one-line
// dispatch rather than a rebuild of the editor. Must be declared before the
// EditorView that references it.
const hoverConf = new Compartment();

// Whether Enter or Tab takes a completion. One or the other, never both: the
// key that does not accept keeps its ordinary job, so Enter still makes a
// newline and Tab still indents.
const acceptConf = new Compartment();

const acceptKeymap = (useTab) => Prec.highest(keymap.of(
  useTab
    ? [{
        key: 'Tab',
        preventDefault: true,
        run: (v) => acceptCompletion(v) || indentMore(v),
        shift: indentLess,
      }]
    : [
        // acceptCompletion returns false with no popup open, so this falls
        // through to the ordinary newline
        { key: 'Enter', run: acceptCompletion },
        { key: 'Tab', preventDefault: true, run: indentMore, shift: indentLess },
      ],
));

const view = new EditorView({
  parent: document.getElementById('editor'),
  state: EditorState.create({
    doc: DEFAULT,
    extensions: [
      basicSetup,
      python(),
      indentUnit.of('    '),   // PEP 8, and Tab was giving 2
      oneDark,
      siteField,
      errField,
      sliderField,
      hoverConf.of(getPref('hovers') ? dslHover : []),
      acceptConf.of(acceptKeymap(getPref('tabAccepts'))),
      // defaultKeymap:false because it binds Enter to acceptCompletion, which
      // steals every newline you type while the popup is open. Tab accepts
      // instead; Enter always means Enter.
      autocompletion({
        override: [rattleCompletions],
        activateOnTyping: true,
        defaultKeymap: false,
      }),
      // Prec.highest so these beat basicSetup's own bindings.
      Prec.highest(keymap.of([
        { key: 'Mod-Enter', preventDefault: true, run: () => (run(), true) },
        { key: 'Mod-.', preventDefault: true, run: () => (stop(), true) },
        { key: 'Mod-Shift-v', preventDefault: true, run: () => (setViz(!vizOn), true) },
        { key: 'Mod-Shift-l', preventDefault: true, run: () => (setLogMin(!logIsMin()), true) },
        { key: 'Mod-\\', preventDefault: true, run: () => (toggleCodeFade(), true) },
        // CodeMirror leaves Tab unbound on purpose (it moves focus, for
        // keyboard accessibility). In a Python editor that makes indentation
        // impossible, so take it over — and let Escape hand focus back.
        { key: 'Ctrl-Space', run: startCompletion },
        {
          key: 'Escape',
          run: (v) => {
            // an editor faded to nothing is disorienting; always leave a way back
            if (Number(codeOpacity.value) === 0) {
              codeOpacity.value = String(fadeMemory || 100);
              applyCodeOpacity();
              return true;
            }
            return closeCompletion(v);
          },
        },
        { key: 'ArrowDown', run: moveCompletionSelection(true) },
        { key: 'ArrowUp', run: moveCompletionSelection(false) },
        { key: 'PageDown', run: moveCompletionSelection(true, 'page') },
        { key: 'PageUp', run: moveCompletionSelection(false, 'page') },
      ])),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && sinceRun) sinceRun = sinceRun.compose(u.changes);
      }),
      EditorView.theme({ '&': { height: '100%' }, '.cm-scroller': { fontFamily: 'var(--mono)' } }),
    ],
  }),
});

// ------------------------------------------------------------------- audio

const engine = new Engine();
const visuals = new Visuals(document.getElementById('viz'));

// Visuals stay off until asked for: with the class absent the app renders
// exactly as it did before this feature existed.
let vizOn = false;

function setViz(on) {
  vizOn = on;
  document.body.classList.toggle('viz-on', on);
  if (!on) {
    visuals.panic();
    // never leave the code faded with nothing behind it to look at
    codeOpacity.value = 100;
    applyCodeOpacity();
  }
}

// Cmd+\ slams the code out of the way and back. The slider is the mechanism;
// this is just the gesture you want mid-performance, when hunting for a
// slider is not an option.
let fadeMemory = 100;

function toggleCodeFade() {
  if (!vizOn) setViz(true);
  const now = Number(codeOpacity.value);
  if (now > 0) {
    fadeMemory = now;
    codeOpacity.value = '0';
  } else {
    codeOpacity.value = String(fadeMemory || 100);
  }
  applyCodeOpacity();
}
const logEl = document.getElementById('log');
const statusEl = document.getElementById('status');
const clockEl = document.getElementById('clock');
const aheadEl = document.getElementById('ahead');

function say(text, cls = '') {
  const d = document.createElement('div');
  d.className = 'line ' + cls;
  d.textContent = text;
  logEl.append(d);
  while (logEl.childElementCount > 300) logEl.firstElementChild.remove();
  logEl.scrollTop = logEl.scrollHeight;
  // an error arriving behind a shut pane would otherwise vanish silently
  if (document.body.classList.contains('log-min') && cls === 'err') {
    aside.classList.add('has-unread');
  }
}

// Lines that loops have failed on since the last good Run, oldest first.
const errLines = [];

function markError(line, keep = false) {
  if (!keep) errLines.length = 0;
  if (line >= 1 && !errLines.includes(line)) errLines.push(line);
  markErrorIn(view, line, keep);
  statusEl.textContent =
    errLines.length > 1 ? 'errors on lines ' + errLines.join(', ')
    : errLines.length ? 'error on line ' + errLines[0]
    : 'error';
  statusEl.className = 'status err';
}

const clearError = () => {
  errLines.length = 0;
  markErrorIn(view, -1);
};

// ------------------------------------------------------------------ sliders

const sliderSpecs = new Map();   // key ("a:b" in run-time offsets) -> spec

// Set while a slider is being dragged, so its widget is not rebuilt under it.
let sliderBusy = false;


function setSliderBusy(busy) {
  sliderBusy = busy;
}

const mapPos = (p, assoc) => (sinceRun ? sinceRun.mapPos(p, assoc) : p);

function pushSliders() {
  if (sliderBusy) return;
  const len = view.state.doc.length;
  const specs = [];
  for (const sp of sliderSpecs.values()) {
    const pos = mapPos(sp.end, 1);
    specs.push({ ...sp, pos: pos <= len ? pos : -1 });
  }
  view.dispatch({ effects: setSliders.of(specs) });
}

function clearSliders() {
  sliderSpecs.clear();
  sliderValues.clear();
  view.dispatch({ effects: setSliders.of([]) });
}

// Replace the first argument of the slider(...) call with the released value,
// so the source carries the tweak into the next run.
function commitSlider(key, value, formatted) {
  const sp = sliderSpecs.get(key);
  if (!sp) return;
  // An automated slider's first argument is the signal driving it. Writing a
  // number there would delete the automation.
  if (sp.auto) return;
  const from = mapPos(sp.start, -1);
  const to = mapPos(sp.end, 1);
  if (from < 0 || to > view.state.doc.length || to <= from) return;

  const text = view.state.doc.sliceString(from, to);
  const open = text.indexOf('(');
  if (open < 0) return;
  let depth = 0;
  let argEnd = -1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) { argEnd = i; break; }
    } else if (c === ',' && depth === 1) { argEnd = i; break; }
  }
  if (argEnd < 0) return;
  view.dispatch({
    changes: { from: from + open + 1, to: from + argEnd, insert: formatted },
  });
  pushSliders();
}

configureSliders({
  onDrag: (key, value) => worker.postMessage({ type: 'slider', key, value }),
  onCommit: commitSlider,
  onBusy: setSliderBusy,
});

// ------------------------------------------------------------------ worker

const isolated = typeof SharedArrayBuffer !== 'undefined' && self.crossOriginIsolated;
const sab = isolated ? new SharedArrayBuffer(32) : new ArrayBuffer(32);
const i32 = new Int32Array(sab, 0, 4);
const f64 = new Float64Array(sab, 16, 2);

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.postMessage({ type: 'init', sab, shared: isolated });

const publishClock = clockPublisher(engine, worker, isolated, i32, f64);

let ready = false;
// The worker drops what reaches it before MicroPython is up, and a room can
// connect sooner than that, so what it sends waits here.
const beforeReady = [];
const toWorker = (msg) => { if (ready) worker.postMessage(msg); else beforeReady.push(msg); };

worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'ready') {
    ready = true;
    for (const msg of beforeReady.splice(0)) worker.postMessage(msg);
    statusEl.textContent = isolated ? 'ready · atomics clock' : 'ready · fallback clock';
    statusEl.className = 'status ok';
    say('MicroPython ready.' + (isolated ? '' : ' Not cross-origin isolated - using the message-passed clock.'), isolated ? '' : 'warn');
    // after MicroPython, so the samples never hold up the first Run
    engine.loadSamples(import.meta.env.BASE_URL).then((failed) => {
      if (failed.length) say("couldn't load the samples " + failed.join(', ') + ' - they will stay silent', 'warn');
    });
  } else if (m.type === 'events') {
    consume(m.data);
  } else if (m.type === 'tick') {
    aheadEl.textContent = 'headroom ' + Math.round(m.ahead * 1000) + 'ms';
  } else if (m.type === 'late') {
    if (room) room.late(m.name);
  } else if (m.type === 'print') {
    say(m.text.replace(/\n$/, ''));
  } else if (m.type === 'ok') {
    clearError();
    const loops = m.loops ? ' · loops: ' + m.loops : '';
    say((hasRun ? '✓ code updated' : '▶ started') + loops, 'ok');
    hasRun = true;
    statusEl.textContent = 'running';
    statusEl.className = 'status ok';
    // In a room, music that starts from silence starts on the room's next
    // bar line, which can be most of a bar away.
    if (m.wait > 0.05) {
      const waiting = 'waiting for the downbeat';
      statusEl.textContent = waiting;
      setTimeout(() => {
        if (statusEl.textContent === waiting) statusEl.textContent = 'running';
      }, m.wait * 1000);
    }
    if (room) room.ran(lastRun);
  } else if (m.type === 'error') {
    say(m.text + (m.line >= 1 ? ' — line ' + m.line : ''), 'err');
    markError(m.line);
  }
};

// -------------------------------------------------------------- event sink

const hq = [];              // pending flashes, sorted by sounding time
const vq = [];              // pending automated-slider moves
const gq = [];              // pending shapes and frame-state, sorted the same way
const siteIndex = new Map();  // "a:b" -> id
const siteRanges = [];        // { a, b, id } in run-time offsets
const flashTimers = new Map();
let sitesDirty = false;

function pushSites() {
  const len = view.state.doc.length;
  const marks = [];
  for (const s of siteRanges) {
    const a = Math.max(0, Math.min(mapPos(s.a, -1), len));
    const b = Math.max(0, Math.min(mapPos(s.b, 1), len));
    if (b > a) marks.push(siteMark(s.id).range(a, b));
  }
  view.dispatch({ effects: setSites.of(Decoration.set(marks, true)) });
  sitesDirty = false;
}

const flash = (id) => flashIn(view, id, flashTimers);
const clearFlashes = () => clearFlashesIn(view, flashTimers);

let loadingSaid = false;   // said once a page, not once a note

function consume(data) {
  let newSliders = false;
  for (const line of data.split('\n')) {
    if (!line) continue;
    const f = line.split('|');
    if (f[0] === 'L') { say(line.slice(2)); continue; }
    if (f[0] === 'W') { say(line.slice(2), 'warn'); continue; }
    if (f[0] === 'S') {
      const [, key, lo, hi, step, value, label, auto, rid] = f;
      if (Number(rid) !== runId) continue;   // left over from the previous Run
      const [start, end] = key.split(':').map(Number);
      sliderSpecs.set(key, {
        key, start, end, label, auto: auto === '1',
        lo: Number(lo), hi: Number(hi), step: Number(step), value: Number(value),
      });
      newSliders = true;
      continue;
    }
    if (f[0] === 'V') {
      if (Number(f[4]) !== runId) continue;
      // an automated slider moved; land it when the note is heard, not when
      // the scheduler computed it a lookahead window ago
      vq.push({ at: engine.t0 + parseFloat(f[3]), key: f[1], value: parseFloat(f[2]) });
      continue;
    }
    if (f[0] === 'X') {
      // already a line in what the user typed: the runtime maps it (see _exc)
      const ln = parseInt(f[2], 10);
      say(f[1] + ': ' + f[3] + (ln >= 1 ? ' — line ' + ln : ''), 'err');
      markError(ln, true);
      continue;
    }
    if (f[0] !== 'e') continue;

    const t = parseFloat(f[1]);
    const kind = f[2];
    const a = parseInt(f[3], 10);
    const b = parseInt(f[4], 10);
    const p = {};
    if (f[5]) {
      for (const kv of f[5].split(',')) {
        const i = kv.indexOf('=');
        if (i > 0) p[kv.slice(0, i)] = kv.slice(i + 1);
      }
    }

    // A note more than a moment late is dropped, not played now: a clock
    // that stalled and caught up would otherwise sound everything it missed
    // at once.
    const late = engine.ctx.currentTime - (engine.t0 + t);
    if (late > LATE && (kind === 'synth' || kind === 'sample')) continue;
    const when = Math.max(engine.t0 + t, engine.ctx.currentTime + 0.005);
    try {
      // Explicit, not an else: a bare fallthrough sends every unknown kind to
      // the sampler, so a drawing call would try to play as a drum.
      if (kind === 'synth') engine.playSynth(when, p);
      else if (kind === 'sample') {
        if (engine.playSample(when, p) === 'loading' && !loadingSaid) {
          loadingSaid = true;
          say('the recorded samples are still loading - "' + p.name + '" will play once they arrive', 'warn');
        }
      }
      else if (kind === 'send') sendOut(when, p);
      else if (kind === 'viz') gq.push({ at: when, draw: p });
      else if (kind === 'vizstate') gq.push({ at: when, state: p });
      // anything else is a runtime we do not know about: drop it, never guess
    } catch (e) {
      say('audio: ' + e.message, 'err');
    }
    if (a >= 0) {
      const key = a + ':' + b;
      let id = siteIndex.get(key);
      if (id === undefined) {
        id = siteIndex.size;
        siteIndex.set(key, id);
        siteRanges.push({ a, b, id });
        sitesDirty = true;
      }
      hq.push({ at: when, id });
    }
  }
  hq.sort((x, y) => x.at - y.at);
  vq.sort((x, y) => x.at - y.at);
  gq.sort((x, y) => x.at - y.at);
  if (newSliders) pushSliders();
  // Only ever dispatched when a call site is seen for the first time, and never
  // while a slider is being dragged.
  if (sitesDirty && !sliderBusy) pushSites();
}

// send(). On the room's count it carries the beat it lands on, a beat or so
// ahead, and leaves at once: every machine, this one included, holds it until
// its own threads reach that beat, so the sooner it is on the wire the better.
// Off the count there is no beat to name; the runtime has already given the
// value to this page's loops, and the room gets it when it is heard.
//
// It also goes to this machine's micro:bit, if one is connected: the board is
// one more listener, and needs no room.
let room = null;            // src/net, when the address has ?room
let soloSaid = false;

function sendOut(when, p) {
  const value = parseFloat(p.value);
  // A connected board gets it too, as a line down the cable, written when the
  // send takes effect and is heard: `in` is how long after the call that is.
  if (microbit.connected) {
    const wait = parseFloat(p.in);
    const at = when + (Number.isFinite(wait) ? wait : 0) + engine.latency();
    setTimeout(() => microbit.send(p.name, value),
               Math.max(0, (at - engine.ctx.currentTime) * 1000));
  }
  if (!room) {
    if (!soloSaid && !microbit.connected) {
      soloSaid = true;
      say('send(): no room and no micro:bit connected, so only this page hears it', 'warn');
    }
    return;
  }
  const beat = parseFloat(p.beat);
  if (Number.isFinite(beat)) { room.send(p.name, value, beat); return; }
  const ms = (when + engine.latency() - engine.ctx.currentTime) * 1000;
  setTimeout(() => { if (room) room.send(p.name, value); }, Math.max(0, ms));
}

// -------------------------------------------- clock + highlight render loop

// Reported once per distinct message: a throw here would otherwise spam the
// log sixty times a second.
let lastFrameError = '';

function frame() {
  try {
    frameBody();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg !== lastFrameError) {
      lastFrameError = msg;
      say('visuals: ' + msg, 'err');
    }
  }
  // ALWAYS reschedule. This loop also publishes the audio clock the worker
  // parks on, so letting an exception escape would stop the music, not just
  // the picture.
  requestAnimationFrame(frame);
}

function frameBody() {
  const ct = engine.ctx.currentTime;
  const rel = publishClock();

  clockEl.textContent = (rel > 0 ? rel : 0).toFixed(2) + 's';

  // Fire the flash when the note is AUDIBLE, not when it is rendered.
  const audible = ct - engine.latency();
  // Back from a hidden tab, the queues hold everything that sounded meanwhile;
  // flashing or drawing it all in one frame is the visual version of the
  // pile-up consume() guards against. Slider moves and state still land.
  const stale = audible - LATE;
  while (hq.length && hq[0].at <= audible + 0.01) {
    const h = hq.shift();
    if (h.at >= stale) flash(h.id);
  }
  while (vq.length && vq[0].at <= audible + 0.01) {
    const v = vq.shift();
    applySliderValue(view.dom, v.key, v.value);
  }
  // Drain before drawing, so a bg() and the circle() on the same beat land in
  // the same frame. Same `audible` as the flash above and the note itself.
  while (gq.length && gq[0].at <= audible + 0.01) {
    const g = gq.shift();
    if (g.draw) { if (g.at >= stale) visuals.spawn(g.at, g.draw); }
    else visuals.setState(g.state);
  }
  if (vizOn) visuals.tick(audible);
}

requestAnimationFrame(frame);

// ----------------------------------------------------------------- actions

let started = false;
let hasRun = false;
let runId = 0;
let lastRun = '';

function run() {
  keepLesson();
  if (!ready) { say('still booting MicroPython…', 'warn'); return; }
  if (!started) { engine.start(); started = true; }
  engine.ctx.resume();
  // A room places the start against the wall clock, which needs the audio
  // clock to be moving first; on the very first Run it is not yet. hold()
  // calls run again once it is.
  if (room && room.hold(run)) return;
  // start() moves t0, so the shared clock is stale until the next frame.
  // Publish it now or the worker primes against the old origin and schedules
  // the whole program into a future the audio clock never reaches.
  publishClock();
  clearSliders();
  clearFlashes();
  siteIndex.clear();
  siteRanges.length = 0;
  hq.length = 0;
  vq.length = 0;
  view.dispatch({ effects: setSites.of(Decoration.none) });
  sinceRun = ChangeSet.empty(view.state.doc.length);
  runId += 1;
  lastRun = view.state.doc.toString();
  // where the room's next bar line falls on this page's clock, or null
  const start = room ? room.downbeat() : null;
  worker.postMessage({ type: 'run', code: lastRun, runId, start });
}

function stop() {
  worker.postMessage({ type: 'stop' });
  engine.panic();
  hq.length = 0;
  vq.length = 0;
  gq.length = 0;
  visuals.panic();
  clearFlashes();
  statusEl.textContent = 'stopped';
  statusEl.className = 'status';
}

document.getElementById('run').onclick = run;
document.getElementById('stop').onclick = stop;

// The editor's own keymap only fires while the editor has focus, and the header
// has enough controls now that clicking any of them silently disables the one
// shortcut that matters. These are app-level commands, so bind them app-level.
// defaultPrevented means CodeMirror already handled it - do not run it twice.
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || !(e.metaKey || e.ctrlKey)) return;
  const k = e.key.toLowerCase();
  if (e.key === 'Enter') { e.preventDefault(); run(); }
  else if (e.key === '.') { e.preventDefault(); stop(); }
  else if (e.shiftKey && k === 'v') { e.preventDefault(); setViz(!vizOn); }
  else if (e.shiftKey && k === 'l') { e.preventDefault(); setLogMin(!logIsMin()); }
  else if (e.key === '\\') { e.preventDefault(); toggleCodeFade(); }
});

// land ready to type and run, rather than one unexplained click away from it
view.focus();

const aside = document.querySelector('aside');
const logBtn = document.getElementById('log-toggle');

function setLogMin(min) {
  document.body.classList.toggle('log-min', min);
  logBtn.title = (min ? 'show' : 'minimise') + ' the log (\u2318\u21e7L)';
  if (!min) aside.classList.remove('has-unread');
  prefLogMin.checked = min;
  setPref('logMin', min);
}

const logIsMin = () => document.body.classList.contains('log-min');
logBtn.onclick = () => { setLogMin(!logIsMin()); view.focus(); };

// ---------------------------------------------------------------- settings

const navToggle = document.getElementById('nav-toggle');
const tools = document.getElementById('tools');

const navIsOpen = () => document.body.classList.contains('nav-open');

function openNav(open) {
  document.body.classList.toggle('nav-open', open);
  navToggle.setAttribute('aria-expanded', String(open));
}

navToggle.onclick = (e) => {
  e.stopPropagation();
  openNav(!navIsOpen());
};

document.addEventListener('click', (e) => {
  if (navIsOpen() && !tools.contains(e.target)) openNav(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && navIsOpen()) openNav(false);
});

const settingsBtn = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings');
const prefLineNumbers = document.getElementById('pref-linenumbers');
const prefHovers = document.getElementById('pref-hovers');
const prefTabAccepts = document.getElementById('pref-tabaccepts');
const prefLogMin = document.getElementById('pref-logmin');

function setLineNumbers(on) {
  document.body.classList.toggle('no-gutter', !on);
  prefLineNumbers.checked = on;
  setPref('lineNumbers', on);
}

function setHovers(on) {
  view.dispatch({ effects: hoverConf.reconfigure(on ? dslHover : []) });
  prefHovers.checked = on;
  setPref('hovers', on);
}

function setTabAccepts(on) {
  view.dispatch({ effects: acceptConf.reconfigure(acceptKeymap(on)) });
  prefTabAccepts.checked = on;
  setPref('tabAccepts', on);
}

function openSettings(open) {
  settingsPanel.hidden = !open;
  settingsBtn.setAttribute('aria-expanded', String(open));
}

settingsBtn.onclick = (e) => {
  e.stopPropagation();
  openSettings(settingsPanel.hidden);
};
prefLineNumbers.onchange = () => setLineNumbers(prefLineNumbers.checked);
prefHovers.onchange = () => setHovers(prefHovers.checked);
prefTabAccepts.onchange = () => setTabAccepts(prefTabAccepts.checked);
prefLogMin.onchange = () => setLogMin(prefLogMin.checked);

// click away or Escape to dismiss
document.addEventListener('click', (e) => {
  if (!settingsPanel.hidden && !settingsPanel.contains(e.target)) openSettings(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !settingsPanel.hidden) openSettings(false);
});

// apply what was saved last time
setHovers(getPref('hovers'));
setTabAccepts(getPref('tabAccepts'));
setLineNumbers(getPref('lineNumbers'));
setLogMin(getPref('logMin'));

// ---------------------------------------------------------------- micro:bit
//
// Readings go down the same pipe as a slider drag.
//
// EVERY reading is forwarded, deliberately. Skipping ones whose value repeats
// looks like a cheap saving, but hit() counts arrivals - so a button sending
// a,1 on each press would have worked exactly once and then never again.
const mbBtn = document.getElementById('mb-toggle');
const mbPanel = document.getElementById('mb-panel');
const mbRows = document.getElementById('mb-rows');
const mbCount = new Map();     // channel -> readings seen, for the monitor

const microbit = new MicroBit(
  (name, value) => {
    mbCount.set(name, (mbCount.get(name) || 0) + 1);
    worker.postMessage({ type: 'mb', name, value });
    drawMbPanel();
  },
  (text, kind) => say(text, kind),
);

// Dev only, and compiled out of the build: lets the browser tests drive the
// parser and the monitor end to end without a board on the desk.
if (import.meta.env.DEV) window.__microbit = microbit;

// The monitor: what the board is actually sending, right now.
//
// Driven by the readings themselves rather than by a timer, so there is no
// second piece of state that can be running when nothing is arriving or
// stopped when something is. Throttled, because 50Hz across several channels
// is a lot of DOM for something the eye reads at ten.
let mbDrawnAt = 0;
let mbPending = null;

function drawMbPanel(force) {
  if (!microbit.connected) return;
  const now = performance.now();
  if (!force && now - mbDrawnAt < 100) {
    // Trailing edge. Without it the readings inside the last window are never
    // drawn, so the panel settles showing a value and a count that are both
    // slightly out of date - which reads exactly like it is not working.
    if (!mbPending) {
      mbPending = setTimeout(() => { mbPending = null; drawMbPanel(true); }, 110);
    }
    return;
  }
  mbDrawnAt = now;
  const rows = [...microbit.channels.entries()];
  if (!rows.length) {
    mbRows.innerHTML = '<div class="mb-row mb-empty">waiting for the board…</div>';
    return;
  }
  mbRows.innerHTML = rows.map(([name, v]) => {
    const pct = Math.max(0, Math.min(1, v)) * 100;
    return `<div class="mb-row"><span class="mb-name"></span>` +
           `<span class="mb-bar"><i style="width:${pct}%"></i></span>` +
           `<span class="mb-val"></span><span class="mb-n"></span></div>`;
  }).join('');
  // textContent rather than interpolation: a channel name is whatever the
  // board chose to print, and it is not going anywhere near innerHTML.
  [...mbRows.querySelectorAll('.mb-row')].forEach((row, i) => {
    const [name, v] = rows[i];
    row.querySelector('.mb-name').textContent = name;
    row.querySelector('.mb-val').textContent = v.toFixed(2);
    row.querySelector('.mb-n').textContent = '×' + (mbCount.get(name) || 0);
  });
}

function setMbUi(on) {
  mbBtn.classList.toggle('on', on);
  mbBtn.textContent = on ? 'micro:bit ·' : 'micro:bit';
  mbPanel.hidden = !on;
  if (on) drawMbPanel(true);
}

if (MicroBit.available) {
  mbBtn.hidden = false;
  mbBtn.onclick = async () => {
    if (microbit.connected) {
      await microbit.disconnect();
    } else {
      mbCount.clear();
      await microbit.connect();
    }
    setMbUi(microbit.connected);
    view.focus();
  };
  // The read loop can end on its own - unplugged, or the board reset - and the
  // button must not go on claiming a connection that is gone.
  microbit.onClosed = () => setMbUi(false);
}

const vizBtn = document.getElementById('viz-toggle');
const codeOpacity = document.getElementById('code-opacity');

function applyCodeOpacity() {
  document.documentElement.style.setProperty('--code-opacity', String(codeOpacity.value / 100));
}

vizBtn.onclick = () => { setViz(!vizOn); view.focus(); };
codeOpacity.oninput = applyCodeOpacity;
// Hand the keyboard back after a drag. Only on pointerup, so arrow keys still
// work if you are driving the slider from the keyboard.
codeOpacity.addEventListener('pointerup', () => view.focus());
applyCodeOpacity();

const demoSel = document.getElementById('demo');
const RESET = '__reset';
const VIZ_PAGE = '__visuals_tutorial';
function menuGroup(label, pieces) {
  const g = document.createElement('optgroup');
  g.label = label;
  for (const d of pieces) {
    const o = document.createElement('option');
    o.value = d.file;
    o.textContent = d.label;
    g.append(o);
  }
  demoSel.append(g);
  return g;
}
menuGroup('your own work', [BLANK]);
for (const [label, pieces] of [['tutorial', LESSONS], ['visuals tutorial', VIZ_LESSONS]]) {
  if (!pieces.length) continue;
  const g = menuGroup(label, pieces);
  if (pieces === VIZ_LESSONS) {
    // lessons 1 to 6 are on their own page; this entry is the way there
    const link = document.createElement('option');
    link.value = VIZ_PAGE;
    link.textContent = 'lessons 1 to 6 \u2197';
    g.prepend(link);
  }
  const o = document.createElement('option');
  o.value = RESET;
  o.textContent = '\u21BA reset this lesson';
  g.append(o);
}
// The demos, by what they are about, in the order worth meeting them. The
// files keep their numbers (links and saved places name them); only the menu
// is regrouped. A demo nobody has filed yet lands in "more demos", so adding a
// file never makes it vanish.
const DEMO_GROUPS = [
  ['demos: first steps', ['00-welcome', '01-hello', '02-live-loops']],
  ['demos: sound', ['03-scales-and-chords', '08-synths-and-effects', '05-signals', '06-sliders']],
  ['demos: patterns', ['04-randomness', '07-polyrhythm', '09-python-loops', '15-fibonacci', '16-markov',
    '17-cellular-automaton']],
  ['demos: visuals', ['10-visuals', '11-orbits', '12-particles', '13-strobe', '18-cellular-automaton-visuals',
    '19-follow-the-note']],
  ['demos: micro:bit and rooms', ['14-microbit', '21-microbit-lights', '20-room']],
];
{
  const filed = new Set();
  for (const [label, files] of DEMO_GROUPS) {
    const pieces = files.map((f) => DEMOS.find((d) => d.file === f)).filter(Boolean);
    for (const d of pieces) filed.add(d);
    if (pieces.length) menuGroup(label, pieces);
  }
  const rest = DEMOS.filter((d) => !filed.has(d));
  if (rest.length) menuGroup('more demos', rest);
}
if (current) demoSel.value = current.file;
// a reload in the middle of a visuals lesson comes back with the canvas on
if (current && current.viz) setViz(true);

// Save the open lesson's text: on Run, before leaving it, every few seconds,
// and when the page goes away.
function keepLesson() {
  if (current && current.lesson) saveLesson(current.file, view.state.doc.toString(), current.code);
}
setInterval(keepLesson, 5000);
addEventListener('pagehide', keepLesson);

function load(piece, text) {
  // Stop first. A live_loop the buffer no longer mentions keeps playing — that
  // is the right call while performing, but picking a demo means replacing the
  // piece, not layering it on the last one.
  stop();
  openNav(false);
  current = piece;
  if (piece.viz && !vizOn) setViz(true);
  openLesson(piece.lesson ? piece.file : null);
  demoSel.value = piece.file;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  logEl.innerHTML = '';
  // an empty file has nothing to run yet
  if (text.trim()) run();
  if (piece.blank) say('this file is yours - what you write here is saved in this browser', 'ok');
  view.focus();
}

demoSel.onchange = () => {
  if (demoSel.value === VIZ_PAGE) {
    keepLesson();
    if (current) demoSel.value = current.file;
    location.href = './visuals-tutorial.html';
    return;
  }
  if (demoSel.value === RESET) {
    if (!current) return;
    if (current.blank) {
      // there is no original to go back to, and emptying it would be a loss
      demoSel.value = current.file;
      say('the blank file is your own work, so it is not reset - select all and delete to empty it', 'warn');
      return;
    }
    forgetLesson(current.file);
    load(current, current.code);
    say('back to the original ' + (current.lesson ? 'lesson' : 'demo'), 'ok');
    return;
  }
  const d = findPiece(demoSel.value);
  if (!d) return;
  keepLesson();
  const saved = d.lesson ? savedLesson(d.file) : null;
  load(d, saved || d.code);
  if (saved && !d.blank) say('your edits to this lesson are back - "reset this lesson" in the menu starts it over', 'ok');
};

if (import.meta.env.DEV) window.__rattle = { view, engine, visuals, run, stop, worker, setViz };

// Experimental: suggested edits (src/suggest). Unlisted: it appears only when
// the address has ?suggest in it, and none of its code is fetched otherwise.
if (new URLSearchParams(location.search).has('suggest')) {
  import('./suggest/panel.js').then((m) => {
    // the panel lives in the log pane, so asking for it opens the pane
    if (logIsMin()) setLogMin(false);
    m.mount({ view, run, aside });
  });
}

// A room (src/net): channels shared with everyone at the same address, and a
// shared downbeat. Like the suggestions it is only there when the address
// asks for it - ?room - and none of its code is fetched otherwise.
if (new URLSearchParams(location.search).has('room')) {
  import('./net/room.js').then((m) => {
    if (logIsMin()) setLogMin(false);
    room = m.mount({ view, aside, engine, say, toWorker });
    if (import.meta.env.DEV) window.__rattle.room = room;
  });
}

// CodeMirror's Mod- prefix already resolves to Ctrl off macOS; the labels did not.
document.getElementById('kbd-run').textContent = isMac ? '\u2318\u23CE' : 'Ctrl+\u23CE';
document.getElementById('kbd-stop').textContent = isMac ? '\u2318.' : 'Ctrl+.';
