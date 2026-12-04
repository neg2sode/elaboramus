/* Elaboramus peers: the sync protocol for one open page, over any transport
   (WebRTC data channels in milestone 6, an in-memory pipe in tests).

   A transport is { send(obj), buffered() -> bytes queued, close() }.
   session.connect(transport) returns { receive(obj), closed() } for the
   transport's owner to call when a message arrives or the link drops.

   Messages (docs/sync-and-storage.md): hello, peers, name, sheet, begin, pts,
   end, cancel, erase, restore, move, recolor, full. Every message is JSON with a
   `type` and the `page` id, and is safe to apply twice and in any order.
   Anything over 16 KB goes as fragments. Plain JavaScript with no DOM, so
   Node runs the same code in tests. */
(function (root) {
  'use strict';
  const M = root.Elab && root.Elab.model ? root.Elab.model : require('./model.js');

  const VERSION = 1;
  const MAX_MSG = 16000;            // characters per message on the wire
  const SLICE = 150;                // strokes per sheet message
  const HIGH_WATER = 1 << 20;       // 1 MB queued: combine live points instead of queueing
  const MAX_PEERS = 3;              // 4 devices per page

  let fragSeq = 0;

  function createSession(opt) {
    const { page, client } = opt;
    let name = opt.name || '';
    const sheet = opt.sheet, clock = opt.clock;
    const onChange = opt.onChange || (() => {});
    const onLive = opt.onLive || (() => {});
    const onPeers = opt.onPeers || (() => {});
    let hub = !!opt.hub;
    const links = new Set();
    const liveOut = new Set();      // ids of our strokes in progress (their put becomes `end`)

    // ---------- sending ----------
    function sendRaw(link, msg) {
      if (link.dead) return;
      const s = JSON.stringify(msg);
      try {
        if (s.length <= MAX_MSG) { link.t.send(msg); return; }
        const id = link.self + '.' + (++fragSeq), n = Math.ceil(s.length / (MAX_MSG - 200));
        for (let i = 0; i < n; i++) {
          link.t.send({ type: 'frag', page, id, i, n, s: s.slice(i * (MAX_MSG - 200), (i + 1) * (MAX_MSG - 200)) });
        }
      } catch (e) { /* a closing channel: the next connection merges */ }
    }
    const ready = l => l.client && !l.dead && !l.refused;
    function broadcast(msg, except) {
      for (const l of links) if (ready(l) && l !== except) sendRaw(l, msg);
    }

    // Live points: combined per stroke while a link is backed up.
    function sendPoints(link, msg) {
      const p = link.pending.get(msg.id);
      if (p || link.t.buffered() > HIGH_WATER) {
        if (p) p.push(...msg.p); else link.pending.set(msg.id, msg.p.slice());
        if (!link.drainT) link.drainT = setTimeout(() => drain(link), 50);
        return;
      }
      sendRaw(link, msg);
    }
    function drain(link) {
      link.drainT = 0;
      if (link.dead) return;
      if (link.t.buffered() > HIGH_WATER) { link.drainT = setTimeout(() => drain(link), 50); return; }
      for (const [id, p] of link.pending) sendRaw(link, { type: 'pts', page, id, p });
      link.pending.clear();
    }
    // An `end`, `cancel` or change must not overtake points still held back.
    function flushPoints(link, id) {
      const p = link.pending.get(id);
      if (!p) return;
      link.pending.delete(id);
      sendRaw(link, { type: 'pts', page, id, p });
    }

    function sendSheet(link) {
      const strokes = [...sheet.strokes.values()].map(M.clean).sort(M.order);
      const gone = [...sheet.gone.entries()];
      if (!strokes.length) { sendRaw(link, { type: 'sheet', page, strokes: [], gone, last: true }); return; }
      for (let i = 0; i < strokes.length; i += SLICE) {
        sendRaw(link, { type: 'sheet', page, strokes: strokes.slice(i, i + SLICE), gone: i ? [] : gone, last: i + SLICE >= strokes.length });
      }
    }

    function peerList() {
      const out = [];
      for (const l of links) if (ready(l)) out.push({ client: l.client, name: l.name });
      return out;
    }
    function announcePeers() {
      const clients = peerList().map(p => p.client);
      broadcast({ type: 'peers', page, clients });
      onPeers(peerList());
    }

    // ---------- local changes ----------
    // A change from the model ({ops}): puts become `end` (a stroke we just
    // drew) or `restore` (anything else: undo, paste, move, recolor), grouped
    // by t; tombstones become `erase`.
    function local(ch) {
      const puts = new Map(), erases = new Map();
      for (const op of ch.ops) {
        if (op.k === 'put') {
          const s = M.clean(op.s);
          if (liveOut.has(s.id)) {
            liveOut.delete(s.id);
            for (const l of links) if (ready(l)) flushPoints(l, s.id);
            broadcast({ type: 'end', page, id: s.id, t: s.t, c: s.c, w: s.w, p: s.p });
            continue;
          }
          if (!puts.has(s.t)) puts.set(s.t, []);
          puts.get(s.t).push(s);
        } else if (op.k === 'tomb') {
          if (!erases.has(op.t)) erases.set(op.t, []);
          erases.get(op.t).push(op.id);
        }
      }
      for (const [t, strokes] of puts) broadcast({ type: 'restore', page, strokes, t });
      for (const [t, ids] of erases) broadcast({ type: 'erase', page, ids, t });
    }

    // begin / pts / cancel for our stroke in progress.
    function live(msg) {
      msg = { ...msg, page };
      if (msg.type === 'begin') liveOut.add(msg.id);
      if (msg.type === 'cancel') liveOut.delete(msg.id);
      for (const l of links) {
        if (!ready(l)) continue;
        if (msg.type === 'pts') sendPoints(l, msg);
        else { if (msg.type === 'cancel') l.pending.delete(msg.id); sendRaw(l, msg); }
      }
    }

    // ---------- receiving ----------
    function applyChange(msg) {
      const ch = M.change();
      if (msg.type === 'erase') {
        if (!Array.isArray(msg.ids) || !Number.isInteger(msg.t)) return;
        M.erase(sheet, msg.ids.filter(id => typeof id === 'string'), msg.t, ch);
        clock.see(msg.t);
      } else if (msg.type === 'end') {
        const s = { id: msg.id, t: msg.t, c: msg.c, w: msg.w, p: msg.p };
        if (!valid(s)) return;
        M.put(sheet, s, ch);
        clock.see(s.t);
      } else {
        if (!Array.isArray(msg.strokes)) return;
        for (const raw of msg.strokes) {
          const s = M.clean(raw);
          if (!valid(s)) continue;
          M.put(sheet, s, ch);
          clock.see(s.t);
        }
      }
      if (ch.ops.length) onChange(ch);
    }
    const valid = s => typeof s.id === 'string' && Number.isInteger(s.t) && s.t > 0 && typeof s.c === 'string' &&
      typeof s.w === 'number' && Array.isArray(s.p) && s.p.length >= 3 && s.p.length % 3 === 0;

    function receive(link, msg) {
      if (!msg || typeof msg !== 'object' || link.dead) return;
      if (msg.page !== page) return;
      if (msg.type === 'frag') {
        if (typeof msg.id !== 'string' || !Number.isInteger(msg.n) || msg.n > 10000) return;
        let f = link.frags.get(msg.id);
        if (!f) { f = { n: msg.n, parts: new Array(msg.n), got: 0 }; link.frags.set(msg.id, f); }
        if (f.parts[msg.i] === undefined) { f.parts[msg.i] = String(msg.s); f.got++; }
        if (f.got < f.n) return;
        link.frags.delete(msg.id);
        let whole;
        try { whole = JSON.parse(f.parts.join('')); } catch (e) { return; }
        receive(link, whole);
        return;
      }

      if (msg.type === 'hello') {
        if (msg.v !== VERSION || typeof msg.client !== 'string') { close(link); return; }
        const others = [...links].filter(l => ready(l) && l !== link);
        if (others.some(l => l.client === msg.client)) { close(link); return; }   // already linked to that device
        if (others.length >= MAX_PEERS) {
          // Let `full` reach them before the link goes.
          sendRaw(link, { type: 'full', page });
          link.refused = true;
          setTimeout(() => close(link), 500);
          return;
        }
        if (link.client) return;     // a repeated hello
        // Say hello again once, in case ours went out before they were listening.
        sendRaw(link, hello());
        link.client = msg.client;
        if (typeof msg.title === 'string' && msg.title.trim() && opt.onTitle) opt.onTitle(msg.title.trim().slice(0, 200));
        // The page's relay secret, so a device paired by QR can reconnect through the relay later.
        if (typeof msg.secret === 'string' && /^[\w-]{16,64}$/.test(msg.secret) && opt.onSecret) opt.onSecret(msg.secret);
        link.name = typeof msg.name === 'string' ? msg.name.slice(0, 40) : '';
        sendSheet(link);
        announcePeers();
        for (const m of link.early.splice(0)) receive(link, m);
        return;
      }
      if (link.refused) return;
      // Ordered channels put hello first; any other transport may not.
      if (!link.client) { if (link.early.length < 1000) link.early.push(msg); return; }

      if (msg.type === 'peers') {
        link.peers = Array.isArray(msg.clients) ? msg.clients.filter(c => typeof c === 'string') : [];
        onPeers(peerList());
        return;
      }
      if (msg.type === 'full') { opt.onFull && opt.onFull(); close(link); return; }
      if (msg.type === 'name') {
        if (typeof msg.name === 'string') { link.name = msg.name.slice(0, 40); onPeers(peerList()); }
        return;
      }

      if (msg.type === 'sheet') {
        const ch = M.change();
        const strokes = Array.isArray(msg.strokes) ? msg.strokes.map(M.clean).filter(valid) : [];
        const gone = Array.isArray(msg.gone) ? msg.gone.filter(g => Array.isArray(g) && typeof g[0] === 'string' && Number.isInteger(g[1])) : [];
        M.merge(sheet, strokes, gone, ch);
        clock.see(Math.max(0, ...strokes.map(s => s.t), ...gone.map(g => g[1])));
        if (ch.ops.length) onChange(ch);
        if (hub) broadcast(msg, link);
        return;
      }

      if (msg.type === 'begin' || msg.type === 'pts' || msg.type === 'cancel') {
        if (typeof msg.id !== 'string') return;
        onLive({ type: msg.type, id: msg.id, c: msg.c, w: msg.w, p: Array.isArray(msg.p) ? msg.p : [], from: link.client, name: link.name });
        if (hub) broadcast(msg, link);
        return;
      }
      if (msg.type === 'end') onLive({ type: 'end', id: msg.id, from: link.client, name: link.name });
      if (msg.type === 'end' || msg.type === 'erase' || msg.type === 'restore' || msg.type === 'move' || msg.type === 'recolor') {
        applyChange(msg);
        if (hub) broadcast(msg, link);
      }
    }

    function close(link) {
      if (link.dead) return;
      link.dead = true;
      clearTimeout(link.drainT);
      links.delete(link);
      try { link.t.close(); } catch (e) {}
      if (link.client) onLive({ type: 'gone', from: link.client });
      announcePeers();
    }

    // hello: version, this device, its name tag, and the page's name.
    const hello = () => ({ type: 'hello', page, v: VERSION, client, name, title: opt.title ? opt.title() : undefined,
      secret: opt.secret ? opt.secret() : undefined });

    // ---------- links ----------
    function connect(transport) {
      const link = { t: transport, self: client, client: null, name: '', peers: [], dead: false, pending: new Map(), drainT: 0, frags: new Map(), early: [], refused: false };
      links.add(link);
      sendRaw(link, hello());
      return {
        receive: msg => receive(link, msg),
        closed: () => close(link),
        get client() { return link.client; },
      };
    }

    return {
      connect, local, live, client,
      peers: peerList,
      setHub(on) { hub = !!on; },
      setName(n) { name = n; broadcast({ type: 'name', page, name }); },
      // Close the link to one device (it says the link is gone on its side).
      drop(c) { for (const l of [...links]) if (l.client === c) close(l); },
      close() { for (const l of [...links]) close(l); },
    };
  }

  // ---------- test transport: an in-memory pipe ----------
  // makePipe(opts) -> { a, b, cut() }: a and b are transports; attach each to a
  // session with pipe.attach(session, side). Delivery is asynchronous; opts can
  // delay, reorder and duplicate messages, and report a backed-up buffer.
  function makePipe(opts = {}) {
    const ends = { a: null, b: null };
    const stats = { sent: [], inFlight: 0 };
    let cut = false;
    const rand = opts.rand || Math.random;
    const transport = from => ({
      send(obj) {
        if (cut) return;
        const s = JSON.stringify(obj);
        stats.sent.push({ from, size: s.length, type: obj.type });
        const to = from === 'a' ? 'b' : 'a';
        const copies = opts.duplicate && rand() < opts.duplicate ? 2 : 1;
        for (let k = 0; k < copies; k++) {
          stats.inFlight++;
          const delay = opts.reorder ? Math.floor(rand() * opts.reorder) : 0;
          setTimeout(() => { stats.inFlight--; if (!cut && ends[to]) ends[to].receive(JSON.parse(s)); }, delay);
        }
      },
      buffered: () => (opts.buffered ? opts.buffered(from) : 0),
      close() { if (!cut) pipe.cut(); },
    });
    const pipe = {
      stats,
      attach(session, side) { ends[side] = session.connect(transport(side)); return ends[side]; },
      cut() {
        if (cut) return;
        cut = true;
        for (const side of ['a', 'b']) if (ends[side]) ends[side].closed();
      },
    };
    return pipe;
  }

  // ---------- WebRTC (browser only) ----------
  // One public STUN server, one ordered and reliable data channel named
  // `elaboramus`. No TURN: devices must reach each other on the network.
  const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

  // Wait until ICE gathering is complete (at most 3 s), so the description
  // carries every candidate and no further signalling is needed.
  function gathered(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(res => {
      const t = setTimeout(done, 3000);
      function done() { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); res(); }
      function check() { if (pc.iceGatheringState === 'complete') done(); }
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  // Keep only what a data channel needs, so the QR code stays small: no TCP
  // candidates, no media extras.
  function trimSdp(sdp) {
    return sdp.split(/\r?\n/).filter(l => l && !/^a=candidate:.* tcp /i.test(l) &&
      !/^a=(extmap-allow-mixed|msid-semantic|ice-options)/.test(l)).join('\r\n') + '\r\n';
  }

  // The device that shows the first code: an offer with a data channel.
  async function rtcOffer() {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const dc = pc.createDataChannel('elaboramus', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    return { pc, dc, sdp: trimSdp(pc.localDescription.sdp) };
  }
  // The device that scanned it: an answer; the channel arrives when connected.
  async function rtcAnswer(offerSdp) {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const channel = new Promise(res => { pc.ondatachannel = e => res(e.channel); });
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    return { pc, channel, sdp: trimSdp(pc.localDescription.sdp) };
  }
  async function rtcFinish(pc, answerSdp) {
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  // Resolves once the channel is open (rejects after `ms`, or if the
  // connection fails); then hands it to `connect` as a transport.
  // A link is down when the channel closes or the connection fails;
  // `disconnected` gets 5 s to recover first.
  function rtcAttach(pc, dc, connect, ms = 20000) {
    return new Promise((resolve, reject) => {
      let handle = null, settled = false, graceT = 0;
      const fail = why => { if (settled) return; settled = true; clearTimeout(timer); try { pc.close(); } catch (e) {} reject(new Error(why)); };
      const timer = setTimeout(() => fail('timeout'), ms);
      const down = () => {
        clearTimeout(graceT);
        if (!settled) { fail('failed'); return; }
        if (handle) { const h = handle; handle = null; h.closed(); }
        try { pc.close(); } catch (e) {}
      };
      pc.addEventListener('connectionstatechange', () => {
        const st = pc.connectionState;
        if (st === 'failed' || st === 'closed') down();
        else if (st === 'disconnected') { clearTimeout(graceT); graceT = setTimeout(() => { if (pc.connectionState !== 'connected') down(); }, 5000); }
        else if (st === 'connected') clearTimeout(graceT);
      });
      const open = () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        handle = connect({
          send: obj => { if (dc.readyState === 'open') dc.send(JSON.stringify(obj)); },
          buffered: () => dc.bufferedAmount,
          close: () => { try { dc.close(); } catch (e) {} try { pc.close(); } catch (e) {} },
        });
        if (!handle) { fail('no page'); return; }
        dc.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } if (handle) handle.receive(m); };
        dc.onclose = down;
        resolve(handle);
      };
      if (dc.readyState === 'open') open(); else dc.addEventListener('open', open);
    });
  }

  const P = { createSession, makePipe, MAX_MSG, HIGH_WATER, rtcOffer, rtcAnswer, rtcFinish, rtcAttach, trimSdp };
  root.Elab = root.Elab || {};
  root.Elab.peers = P;
  if (typeof module === 'object' && module.exports) module.exports = P;
})(typeof window !== 'undefined' ? window : globalThis);
