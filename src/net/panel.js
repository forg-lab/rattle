// The room panel, at the foot of the log pane: whether we are connected and
// how well the clocks agree, who is here, what the room's channels are doing,
// and what each player last ran.
//
// Everything a peer can influence - names, channel names, code - is written
// with textContent. None of it goes near innerHTML.

import './panel.css';

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function ago(ms) {
  if (!(ms >= 0)) return '';
  const s = Math.round(ms / 1000);
  if (s < 10) return 'just now';
  if (s < 90) return s + 's ago';
  return Math.round(s / 60) + 'm ago';
}

export function mountPanel({ aside, state, onName, onTake, serverNow }) {
  const panel = el('div');
  panel.id = 'room-panel';

  const head = el('div', 'rm-head');
  const title = el('span', '', 'room');
  const status = el('span', 'rm-status');
  head.append(title, status);

  const me = el('form', 'rm-me');
  const nameIn = el('input', 'rm-name');
  nameIn.type = 'text';
  nameIn.maxLength = 32;
  nameIn.spellcheck = false;
  nameIn.autocomplete = 'off';
  nameIn.placeholder = 'your name';
  nameIn.setAttribute('aria-label', 'your name in the room');
  const nameBtn = el('button', 'rm-btn', 'join');
  nameBtn.type = 'submit';
  me.append(nameIn, nameBtn);
  me.onsubmit = (e) => {
    e.preventDefault();
    if (nameIn.value.trim()) { onName(nameIn.value); nameIn.blur(); }
  };

  const peers = el('div', 'rm-peers');
  const chHead = el('div', 'rm-sub', 'channels');
  const channels = el('div', 'rm-channels');
  panel.append(head, me, peers, chHead, channels);
  aside.insertBefore(panel, document.getElementById('mb-panel'));

  let open = null;          // id of the peer whose code is unfolded

  function drawStatus() {
    panel.dataset.status = state.status;
    if (state.status === 'open') {
      const c = state.clock;
      if (c) {
        const off = Math.round(c.offset);
        status.textContent = 'clock ' + (off < 0 ? '\u2212' : '+') + Math.abs(off) + 'ms \u00b1' + Math.max(1, Math.ceil(c.rtt / 2)) + 'ms'
          + (state.late ? ' \u00b7 ' + state.late + ' late' : '');
      } else {
        status.textContent = 'measuring the clock\u2026';
      }
      status.title = 'How far this machine\u2019s clock is from the server\u2019s, and how well that is known: '
        + 'to within half the time a message takes there and back'
        + (c ? ' (' + c.rtt.toFixed(1) + 'ms).' : '.')
        + (state.late ? ' ' + state.late + ' message' + (state.late > 1 ? 's' : '') + ' from the room arrived after the beat '
          + 'they were for, and were heard on the next pass instead: the network is slower than the beat of notice a send() gives.' : '');
    } else if (state.status === 'connecting') {
      status.textContent = 'connecting…';
    } else {
      status.textContent = 'not connected · retrying';
    }
    title.textContent = state.grid ? 'room · ' + state.grid.bpm + ' bpm' : 'room';
  }

  function drawPeers() {
    peers.textContent = '';
    const now = serverNow();
    const others = state.peers.filter((p) => p.id !== state.id);
    if (state.status === 'open' && !others.length) {
      peers.append(el('div', 'rm-empty', 'nobody else here yet'));
    }
    for (const p of others) {
      const code = state.codes.get(p.id);
      const row = el('div', 'rm-peer');
      row.append(el('span', 'rm-who', p.name));
      if (code) {
        row.append(el('span', 'rm-when', now ? 'ran ' + ago(now - code.at) : 'ran'));
        const look = el('button', 'rm-btn', open === p.id ? 'hide' : 'look');
        look.type = 'button';
        look.title = 'read what ' + p.name + ' last ran';
        look.onclick = () => { open = open === p.id ? null : p.id; drawPeers(); };
        const take = el('button', 'rm-btn', 'take');
        take.type = 'button';
        take.title = 'put it in your editor (undo brings yours back; it does not run until you run it)';
        take.onclick = () => onTake(p.id);
        row.append(look, take);
      } else {
        row.append(el('span', 'rm-when', 'has not run anything'));
      }
      peers.append(row);
      if (code && open === p.id) peers.append(el('pre', 'rm-code', code.text));
    }
  }

  function draw() {
    drawStatus();
    // leave the box alone while it is being typed in
    if (document.activeElement !== nameIn) nameIn.value = state.named ? state.name : '';
    nameBtn.textContent = state.named ? 'rename' : 'join';
    me.classList.toggle('rm-ask', !state.named);
    drawPeers();
    drawChannels(true);
  }

  // Throttled like the micro:bit monitor, trailing edge included: a channel
  // sent every sixteenth by eight people is a lot of DOM for something the
  // eye reads at ten a second.
  let drawnAt = 0;
  let pending = null;
  function drawChannels(force) {
    const t = performance.now();
    if (!force && t - drawnAt < 100) {
      if (!pending) pending = setTimeout(() => { pending = null; drawChannels(true); }, 110);
      return;
    }
    drawnAt = t;
    const rows = [...state.channels.entries()];
    chHead.hidden = channels.hidden = !rows.length;
    const names = new Map(state.peers.map((p) => [p.id, p.name]));
    // rebuild only when the set of channels changes, so the bars can ease
    if (channels.childElementCount !== rows.length) {
      channels.textContent = '';
      for (let i = 0; i < rows.length; i++) {
        const row = el('div', 'rm-ch');
        const bar = el('span', 'rm-bar');
        bar.append(el('i'));
        row.append(el('span', 'rm-chname'), bar, el('span', 'rm-val'), el('span', 'rm-from'));
        channels.append(row);
      }
    }
    rows.forEach(([name, c], i) => {
      const row = channels.children[i];
      row.children[0].textContent = name;
      row.children[1].firstChild.style.width = Math.max(0, Math.min(1, c.value)) * 100 + '%';
      row.children[2].textContent = c.value.toFixed(2);
      row.children[3].textContent = c.from === state.id ? 'you' : (names.get(c.from) || '');
    });
  }

  // "ran 40s ago" should not sit there saying 40s
  setInterval(() => { if (state.codes.size) drawPeers(); }, 15000);

  draw();
  return { draw, drawChannels };
}
