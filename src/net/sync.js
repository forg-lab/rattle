// The arithmetic of a shared downbeat. Pure: no sockets, no audio, no clock
// of its own, so it runs under the test suite (test/room.mjs) as it runs here.
//
// Two questions. How far is this machine's clock from the server's? And given
// that, where on this page's audio clock does the room's next bar line fall?
//
// All wall-clock times are milliseconds; audio times are seconds.

// One ping. c is this machine's clock when the ping left, r when the pong
// came back, s the server's clock when it answered. If the two legs took the
// same time the server read s halfway between, and the difference from our
// halfway point is the offset. The legs are never quite equal, and the error
// is at most half the round trip - which is why the quickest ping is the one
// to believe.
export function pingSample(c, s, r) {
  return { offset: s - (c + r) / 2, rtt: r - c, at: r };
}

// The sample to believe: the shortest round trip among the recent ones.
// "Recent" because the two clocks drift, so an old sample, however quick, is
// an answer to a question about some time ago.
export function bestSample(samples, now = Infinity, windowMs = Infinity) {
  let best = null;
  for (const x of samples) {
    if (!(x.rtt >= 0) || !Number.isFinite(x.offset)) continue;
    if (now - x.at > windowMs) continue;
    if (!best || x.rtt < best.rtt) best = x;
  }
  return best;
}

// The room's grid, from the server's welcome. Null if it makes no sense.
export function gridOf({ bpm, beatsPerBar, epoch } = {}) {
  bpm = Number(bpm);
  beatsPerBar = Number(beatsPerBar) || 4;
  epoch = Number(epoch) || 0;
  if (!(bpm > 0 && bpm < 1000) || !(beatsPerBar > 0)) return null;
  return { bpm, beatsPerBar, epoch, barMs: (beatsPerBar * 60000) / bpm };
}

// Bar numbers wrap here. They are only there so beat counts agree across the
// room, and a count in the billions (an epoch of 1970, say) would cost the
// runtime the float precision its beat grid relies on. 2^20 bars is 24 days
// of 4/4 at 120.
const BAR_WRAP = 1 << 20;

// The first bar line at least leadMs after serverNow.
//   -> { at: server ms, bar: its number, counted from the epoch }
export function nextBar(serverNow, grid, leadMs = 0) {
  const n = Math.ceil((serverNow + leadMs - grid.epoch) / grid.barMs - 1e-9);
  return { at: grid.epoch + n * grid.barMs, bar: ((n % BAR_WRAP) + BAR_WRAP) % BAR_WRAP };
}

// Where music that starts now should start.
//
//   serverNow  the server's clock, as best we know it, at this instant
//   audioNow   the page's audio clock (engine.now()) at the same instant
//   latency    seconds between the audio clock and the loudspeaker
//   minLead    seconds the scheduler needs between now and the first note
//
// A note scheduled at audio time T is HEARD at T + latency, so to hear the
// bar line at the right moment it is scheduled that much early. That is the
// one place output latency enters: two laptops with different sound cards
// agree at the speaker, not in the scheduler.
//
//   -> { at: audio seconds, beat: the room's beat number there, waitMs }
export function downbeat({ serverNow, audioNow, latency = 0, grid, minLead = 0.12 }) {
  if (!(latency >= 0) || !Number.isFinite(latency)) latency = 0;
  const bar = nextBar(serverNow, grid, (minLead + latency) * 1000);
  const waitMs = bar.at - serverNow;
  return {
    at: audioNow + waitMs / 1000 - latency,
    beat: bar.bar * grid.beatsPerBar,
    waitMs,
  };
}

// What a channel message must look like to be let in. The name ends up inside
// a line of Python in the worker, so this is not only tidiness.
export const CHANNEL = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
export const isChannel = (name, value) =>
  typeof name === 'string' && CHANNEL.test(name) && typeof value === 'number' && Number.isFinite(value);
