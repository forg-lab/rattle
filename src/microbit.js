// micro:bit over Web Serial.
//
// The board sends one reading per line:
//
//     name,value
//
// and nothing else. Students write the board program themselves, so the parser
// forgives everything it safely can - whitespace, blank lines, CRLF, a bare
// `name` meaning 1 - and reports what it cannot, by line, rather than dropping
// it in silence. A protocol you can get subtly wrong without being told is not
// one you can teach from.
//
// Values carry 0..1, matching every signal in the language. A channel that
// arrives outside that range is passed through but said out loud once, because
// the usual cause is forgetting to scale on the board, and the symptom - a
// parameter pinned at its maximum - looks nothing like the cause.

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The same lines can travel over Bluetooth instead of the cable, for a board
// on a battery pack. MicroPython on the micro:bit cannot do that, so such a
// board runs a MakeCode program (microbit/bluetooth/) which speaks the
// micro:bit's Bluetooth UART service: text in pieces of at most 20 bytes.
const UART_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_CHUNK = 20;
// A Bluetooth link carries far less than a cable. Lines waiting to go beyond
// this many are dropped, not queued: a flash a second late is worse than none.
const BLE_BACKLOG = 12;

/**
 * One line from the board -> {name, value} or {error}.
 * Pure, so it can be tested without hardware.
 */
export function parseLine(raw) {
  const line = raw.replace(/[\r\n]+$/, '').trim();
  if (!line || line.startsWith('#')) return null;      // blank or comment

  const comma = line.indexOf(',');
  const name = (comma === -1 ? line : line.slice(0, comma)).trim();
  // A bare `name` is a trigger worth 1: print("clap") is the obvious thing to
  // write, and refusing it would teach nothing.
  const rest = comma === -1 ? '1' : line.slice(comma + 1).trim();

  if (!NAME.test(name)) {
    return { error: `"${name.slice(0, 20)}" is not a channel name (letters, digits, _ ; no spaces)` };
  }
  if (rest === '') return { name, value: 1 };
  if (rest === 'True' || rest === 'true') return { name, value: 1 };
  if (rest === 'False' || rest === 'false') return { name, value: 0 };

  const value = Number(rest);
  if (!Number.isFinite(value)) {
    return { error: `${name} sent "${rest.slice(0, 20)}", which is not a number` };
  }
  return { name, value };
}

/**
 * {name, value} -> the line the board reads, the same `name,value` it sends.
 * Pure, so it can be tested without hardware. null for anything that should
 * not go down the cable: the board's MicroPython treats a stray control byte
 * (Ctrl-C is 0x03) as a keyboard interrupt, so only a checked name and a
 * finite number ever leave.
 */
export function formatLine(name, value) {
  if (typeof name !== 'string' || !NAME.test(name) || name.length > 32) return null;
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  // four places is finer than anything a board can show, and keeps 1/3 short
  return name + ',' + String(Math.round(v * 10000) / 10000) + '\n';
}

export class MicroBit {
  /**
   * @param onReading (name, value) - called for every accepted reading
   * @param onLog     (text, kind)  - 'ok' | 'warn' | 'err'
   */
  constructor(onReading, onLog) {
    this.onReading = onReading;
    this.onLog = onLog || (() => {});
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.ble = null;             // { device, out } when the link is Bluetooth
    this.via = null;             // 'usb' | 'bluetooth' while connected
    this.connected = false;
    this.channels = new Map();   // name -> last value, for the UI
    this.onClosed = () => {};    // set by the UI, so a lost board updates it
    this.#reset();
  }

  #reset() {
    this.buf = '';
    this.warned = new Set();     // channels already told off, once each
    this.badLines = 0;
    this.lastBadAt = 0;
    // Echo the first handful of lines verbatim. "It does nothing" is nearly
    // always answered by seeing the actual bytes, and the alternative - a
    // toggle nobody finds - answers it for no one.
    this.echo = 6;
    this.echoOut = 3;            // ...and the first few going the other way
    this.sendFailed = false;
    this.bleQueue = Promise.resolve();
    this.blePending = 0;
    this.bleDropped = false;
    this.silenceTimer = null;
  }

  static get available() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  static get bluetoothAvailable() {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  /**
   * Connect over Bluetooth to a board running the MakeCode program in
   * microbit/bluetooth/. Must be called from a click: the browser will not
   * show its device picker otherwise.
   */
  async connectBluetooth() {
    if (!MicroBit.bluetoothAvailable) {
      this.onLog('this browser has no Web Bluetooth - use Chrome or Edge', 'err');
      return false;
    }
    let device = null;
    try {
      device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'BBC micro:bit' }],
        optionalServices: [UART_SERVICE],
      });
      const server = await device.gatt.connect();
      let service;
      try {
        service = await server.getPrimaryService(UART_SERVICE);
      } catch (_) {
        throw new Error('this board is not running the rattle Bluetooth program. A board ' +
                        'flashed with controller.py cannot use Bluetooth: see microbit/README.md');
      }
      // Told apart by what they can do, not by name: published examples
      // disagree about which of the two is "TX".
      const chars = await service.getCharacteristics();
      const inn = chars.find((c) => c.properties.notify || c.properties.indicate);
      const out = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (!inn || !out) throw new Error('the board offered no way to read or write text');
      const decoder = new TextDecoder();
      inn.addEventListener('characteristicvaluechanged', (e) => {
        this.#feed(decoder.decode(e.target.value, { stream: true }));
      });
      await inn.startNotifications();
      device.addEventListener('gattserverdisconnected', () => this.#bleLost());
      this.#reset();
      this.ble = { device, out };
    } catch (e) {
      // Cancelling the picker is a choice, not a fault.
      if (e && e.name === 'NotFoundError') return false;
      this.onLog('could not connect over Bluetooth: ' + ((e && e.message) || e), 'err');
      try { if (device && device.gatt.connected) device.gatt.disconnect(); } catch (_) { /* gone */ }
      return false;
    }
    this.connected = true;
    this.via = 'bluetooth';
    this.onLog('micro:bit connected over Bluetooth · listening', 'ok');
    this.silenceTimer = setTimeout(() => {
      if (this.connected && this.channels.size === 0) {
        this.onLog('micro:bit: connected over Bluetooth, but the board has sent nothing. ' +
                   'Tilt it: it only sends a reading when the reading changes.', 'warn');
      }
    }, 4000);
    return true;
  }

  #bleLost() {
    if (!this.connected || this.via !== 'bluetooth') return;
    this.connected = false;
    this.via = null;
    this.ble = null;
    clearTimeout(this.silenceTimer);
    this.onLog('micro:bit: the Bluetooth link dropped', 'warn');
    this.onClosed();
  }

  // A line, in pieces the link can carry, one write at a time: a second write
  // started before the first finishes is refused by the browser.
  #bleSend(line) {
    if (this.blePending >= BLE_BACKLOG) {
      if (!this.bleDropped) {
        this.bleDropped = true;
        this.onLog('micro:bit: sending faster than Bluetooth can carry, so some sends are ' +
                   'being dropped - send less often', 'warn');
      }
      return false;
    }
    const bytes = new TextEncoder().encode(line);
    const { out } = this.ble;
    this.blePending++;
    this.bleQueue = this.bleQueue.then(async () => {
      try {
        for (let i = 0; i < bytes.length; i += BLE_CHUNK) {
          const piece = bytes.slice(i, i + BLE_CHUNK);
          if (out.properties.writeWithoutResponse && out.writeValueWithoutResponse) {
            await out.writeValueWithoutResponse(piece);
          } else if (out.writeValueWithResponse) {
            await out.writeValueWithResponse(piece);
          } else {
            await out.writeValue(piece);
          }
        }
      } catch (e) {
        this.#sendError(e);
      } finally {
        this.blePending--;
      }
    });
    return true;
  }

  async connect() {
    if (!MicroBit.available) {
      this.onLog('this browser has no Web Serial - use Chrome or Edge', 'err');
      return false;
    }
    try {
      // Filtered to the micro:bit's DAPLink so the picker shows one obvious
      // entry rather than every serial device on the machine.
      this.port = await navigator.serial.requestPort({
        filters: [{ usbVendorId: 0x0d28, usbProductId: 0x0204 }],
      });
      await this.port.open({ baudRate: 115200 });
      // Some CDC firmware sends nothing until the host raises DTR. Harmless
      // where it is not needed, and the difference between working and a
      // completely silent port where it is.
      try {
        await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
      } catch (_) { /* not every platform implements it; not fatal */ }
    } catch (e) {
      // Cancelling the picker is a choice, not a fault.
      if (e && e.name === 'NotFoundError') return false;
      this.onLog('could not open the micro:bit: ' + (e.message || e), 'err');
      this.port = null;
      return false;
    }
    this.#reset();
    this.connected = true;
    this.via = 'usb';
    this.onLog('micro:bit connected · listening', 'ok');
    // A port that opens but never speaks is the commonest failure, and looks
    // exactly like a working one until you notice nothing changes.
    this.silenceTimer = setTimeout(() => {
      if (this.connected && this.channels.size === 0) {
        this.onLog('micro:bit: connected, but the board has sent nothing. Is ' +
                   'controller.py flashed and running? Press the reset button ' +
                   'on the back.', 'warn');
      }
    }, 2500);
    this.#read();
    return true;
  }

  async disconnect() {
    this.connected = false;
    this.via = null;
    clearTimeout(this.silenceTimer);
    if (this.ble) {
      const { device } = this.ble;
      this.ble = null;
      try { if (device.gatt.connected) device.gatt.disconnect(); } catch (_) { /* already gone */ }
    }
    try { if (this.reader) await this.reader.cancel(); } catch (_) { /* already gone */ }
    // a port will not close while its writable is locked
    try { if (this.writer) this.writer.releaseLock(); } catch (_) { /* already gone */ }
    try { if (this.port) await this.port.close(); } catch (_) { /* already gone */ }
    this.writer = null;
    this.reader = null;
    this.port = null;
    this.channels.clear();
    this.onLog('micro:bit disconnected', 'warn');
  }

  async #read() {
    const decoder = new TextDecoder();
    try {
      this.reader = this.port.readable.getReader();
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.#feed(decoder.decode(value, { stream: true }));
      }
    } catch (e) {
      if (this.connected) this.onLog('micro:bit read stopped: ' + (e.message || e), 'err');
    } finally {
      try { this.reader && this.reader.releaseLock(); } catch (_) { /* fine */ }
      if (this.connected) {
        // Unplugged mid-run. Say so; the program keeps playing on last values.
        this.connected = false;
        this.via = null;
        try { this.writer && this.writer.releaseLock(); } catch (_) { /* fine */ }
        this.writer = null;
        this.port = null;
        clearTimeout(this.silenceTimer);
        this.onLog('micro:bit unplugged', 'warn');
        this.onClosed();
      }
    }
  }

  /**
   * One message to the board, as a `name,value` line: what send() in a
   * program becomes. The board reads it with heard() in controller.py.
   * Returns whether it went. Never throws: a board that has gone away is said
   * once, and the music carries on.
   */
  send(name, value) {
    if (!this.connected) return false;
    const line = formatLine(name, value);
    if (line === null) return false;
    if (this.ble) {
      if (!this.#bleSend(line)) return false;
      this.#echoSent(line);
      return true;
    }
    if (!this.port || !this.port.writable) return false;
    try {
      if (!this.writer) this.writer = this.port.writable.getWriter();
      // not awaited: writes queue in order, and nothing here waits on the board
      this.writer.write(new TextEncoder().encode(line)).catch((e) => this.#sendError(e));
    } catch (e) {
      this.#sendError(e);
      return false;
    }
    this.#echoSent(line);
    return true;
  }

  #echoSent(line) {
    if (this.echoOut <= 0) return;
    this.echoOut--;
    this.onLog('sent to micro:bit: ' + JSON.stringify(line.trim()), '');
    if (this.echoOut === 0) this.onLog('micro:bit: ...sending quietly from here', '');
  }

  #sendError(e) {
    if (this.sendFailed) return;
    this.sendFailed = true;
    this.onLog('could not send to the micro:bit: ' + ((e && e.message) || e), 'err');
  }

  /** Split a chunk into lines and hand each to the parser. Exposed for tests. */
  feed(text) { this.#feed(text); }

  #feed(text) {
    this.buf += text;
    // A board that never prints a newline would otherwise grow this forever.
    if (this.buf.length > 4096) this.buf = this.buf.slice(-1024);

    const lines = this.buf.split('\n');
    this.buf = lines.pop();
    for (const line of lines) {
      if (this.echo > 0) {
        this.echo--;
        this.onLog('micro:bit sent: ' + JSON.stringify(line), '');
        if (this.echo === 0) this.onLog('micro:bit: ...listening quietly from here', '');
      }
      const r = parseLine(line);
      if (!r) continue;
      if (r.error) { this.#complain(r.error); continue; }

      if ((r.value < 0 || r.value > 1) && !this.warned.has(r.name)) {
        this.warned.add(r.name);
        this.onLog(
          `micro:bit: "${r.name}" sent ${r.value} - channels carry 0..1, ` +
          `so scale on the board (temperature() / 50, and so on)`, 'warn');
      }
      this.channels.set(r.name, r.value);
      this.onReading(r.name, r.value);
    }
  }

  // A board printing garbage would otherwise fill the log faster than anyone
  // could read it, so say it at most once a second and count the rest.
  #complain(text) {
    this.badLines++;
    const now = Date.now();
    if (now - this.lastBadAt < 1000) return;
    this.lastBadAt = now;
    const extra = this.badLines > 1 ? ` (${this.badLines} bad lines so far)` : '';
    this.onLog('micro:bit: ' + text + extra, 'warn');
  }
}
