/* Elaboramus mesh: everyone on a page linked to everyone, through the page's
   relay channel (docs/sync-and-storage.md, Pairing and reconnecting).

   Every device with a shared page open listens on the page's channel (named
   and encrypted from the page's secret) and says `hi` when it arrives, wakes
   up, comes back online or loses a link. Two devices that hear each other
   and aren't linked connect: the one with the smaller client id makes the
   WebRTC offer, the other answers, both through the channel. A `hi` lists
   who the sender is linked to, so a device still holding a link the other
   side has lost drops it and connects again. At most 4 devices: a fifth
   hears a full group and stops.

   Relay messages (sealed with the page key):
     hi      from, peers, at, n         here (also: still here, who's around?)
     offer   from, to, id, sdp, at, n   a WebRTC offer for one device
     answer  from, to, id, sdp, at, n   its answer
     bye     from, at, n                left the page or the session: don't retry

   The core below has no DOM and takes the relay and WebRTC as functions, so
   Node tests it with a fake relay and in-memory links. */
(function (root) {
  'use strict';
  const MAX_LINKS = 3;                                  // 4 devices per page
  const TIMING = {
    backoff: [1000, 2000, 4000, 8000, 16000, 30000],    // retries after a link drops
    hiGap: 1500,                                        // at most one reply `hi` this often
    handshake: 25000,                                   // give up on an offer or answer
    young: 10000,                                       // a link this new is never called stale
    maxAge: 120000,                                     // ignore relay messages older than this
  };

  let nonceN = 0;
  const nonce = () => Date.now().toString(36) + '.' + (nonceN++).toString(36) + Math.random().toString(36).slice(2, 7);

  // o: { client, session (peers, connect, drop), rtc { offer(), answer(sdp, connect) },
  //      publish(obj), onFull(), timing, now() }
  //   rtc.offer() -> Promise<{ sdp, finish(answerSdp, connect) -> Promise, close() }>
  //   rtc.answer(sdp, connect) -> Promise<{ sdp, done: Promise, close() }>
  function createMesh(o) {
    const T = Object.assign({}, TIMING, o.timing);
    const now = o.now || (() => Date.now());
    const { client, session, rtc } = o;
    const known = new Set();          // devices linked during this visit: reconnect to them
    const since = new Map();          // client -> when its link appeared
    const out = new Map();            // client -> our offer in progress
    const inc = new Map();            // client -> our answer in progress
    const seenN = new Set();
    let tries = 0, retryT = 0, hiT = 0, lastHi = -Infinity, stopped = false, fullSaid = false;

    const linked = () => new Set(session.peers().map(p => p.client));
    function publish(m) {
      if (stopped) return;
      try { Promise.resolve(o.publish(Object.assign({ from: client, at: Date.now(), n: nonce() }, m))).catch(() => {}); } catch (e) {}
    }
    function hi() {
      if (stopped) return;
      lastHi = now();
      publish({ k: 'hi', peers: [...linked()] });
    }
    // A reply hi, so a newcomer learns who is here; several requests share one.
    function hiSoon() {
      if (hiT || stopped) return;
      hiT = setTimeout(() => { hiT = 0; hi(); }, Math.max(0, lastHi + T.hiGap - now()));
    }

    // Retry while someone we were linked to is missing: 1 s, 2 s, … 30 s, then
    // wait for them to say hi (they do when they wake up or come back online).
    function schedule() {
      if (stopped) return;
      const L = linked();
      const missing = [...known].some(c => !L.has(c));
      if (!missing) { tries = 0; clearTimeout(retryT); retryT = 0; return; }
      if (retryT || tries >= T.backoff.length) return;
      retryT = setTimeout(() => { retryT = 0; tries++; hi(); schedule(); }, T.backoff[tries]);
    }

    function peersChanged() {
      if (stopped) return;
      const L = linked();
      for (const c of L) if (!since.has(c)) { since.set(c, now()); known.add(c); tries = 0; }
      for (const c of [...since.keys()]) if (!L.has(c)) since.delete(c);
      schedule();
    }

    function settle(map, c, e) {
      if (map.get(c) !== e) return false;
      clearTimeout(e.timer);
      map.delete(c);
      return true;
    }
    function giveUp(map, c, e) {
      if (!settle(map, c, e)) return;
      if (e.h) { try { e.h.close(); } catch (err) {} }
      schedule();
    }
    const handshake = (map, c, e) => { e.timer = setTimeout(() => giveUp(map, c, e), T.handshake); map.set(c, e); };

    function offerTo(c) {
      const e = { id: nonce(), h: null };
      handshake(out, c, e);
      Promise.resolve().then(() => rtc.offer()).then(h => {
        if (out.get(c) !== e || stopped) { h.close(); return; }
        e.h = h;
        publish({ k: 'offer', to: c, id: e.id, sdp: h.sdp });
      }).catch(() => giveUp(out, c, e));
    }

    function onHi(m) {
      const c = m.from, theirs = Array.isArray(m.peers) ? m.peers : [];
      if (linked().has(c)) {
        // They don't list us: they lost the link, and ours is a leftover.
        if (theirs.includes(client) || now() - (since.get(c) || 0) < T.young) return;
        session.drop(c);
      }
      const L = linked();
      if (!L.size && !out.size && !inc.size && theirs.length >= MAX_LINKS && !theirs.includes(client)) { full(); return; }
      if (out.has(c) || inc.has(c)) return;
      if (L.size >= MAX_LINKS) { hiSoon(); return; }      // they'll see we're full
      if (client < c) offerTo(c); else hiSoon();          // the smaller id offers
    }

    function onOffer(m) {
      const c = m.from;
      if (typeof m.sdp !== 'string' || typeof m.id !== 'string') return;
      if (out.has(c)) {
        if (client < c) return;                           // both offered: the smaller id's offer wins
        giveUp(out, c, out.get(c));
      }
      if (inc.has(c)) {
        if (inc.get(c).id === m.id) return;
        giveUp(inc, c, inc.get(c));
      }
      if (linked().has(c)) session.drop(c);              // they started over: our link to them is gone
      const e = { id: m.id, h: null };
      handshake(inc, c, e);
      Promise.resolve().then(() => rtc.answer(m.sdp, session.connect)).then(h => {
        if (inc.get(c) !== e || stopped) { h.close(); return null; }
        e.h = h;
        publish({ k: 'answer', to: c, id: m.id, sdp: h.sdp });
        return h.done.then(() => settle(inc, c, e));
      }).catch(() => giveUp(inc, c, e));
    }

    function onAnswer(m) {
      const c = m.from, e = out.get(c);
      if (!e || !e.h || e.answered || m.id !== e.id || typeof m.sdp !== 'string') return;
      e.answered = true;
      e.h.finish(m.sdp, session.connect).then(() => settle(out, c, e)).catch(() => giveUp(out, c, e));
    }

    function full() {
      if (fullSaid) return;
      fullSaid = true;
      stop(false);
      if (o.onFull) o.onFull();
    }

    function receive(m) {
      if (stopped || !m || typeof m !== 'object' || typeof m.from !== 'string' || m.from === client) return;
      if (typeof m.n === 'string') {
        if (seenN.has(m.n)) return;                      // the relay replays after a reconnect
        seenN.add(m.n);
        if (seenN.size > 500) seenN.delete(seenN.values().next().value);
      }
      if (typeof m.at !== 'number' || Date.now() - m.at > T.maxAge) return;
      if (m.k === 'hi') onHi(m);
      else if (m.k === 'bye') known.delete(m.from);
      else if (m.to !== client) return;
      else if (m.k === 'offer') onOffer(m);
      else if (m.k === 'answer') onAnswer(m);
    }

    // Arrived, woke up, came back online: say hi now and retry from 1 s.
    function kick() {
      if (stopped) return;
      tries = 0; clearTimeout(retryT); retryT = 0;
      hi();
      schedule();
    }

    function stop(bye) {
      if (stopped) return;
      if (bye) publish({ k: 'bye' });
      stopped = true;
      clearTimeout(retryT); clearTimeout(hiT);
      for (const map of [out, inc]) {
        for (const e of map.values()) { clearTimeout(e.timer); if (e.h) { try { e.h.close(); } catch (err) {} } }
        map.clear();
      }
    }

    return { receive, peersChanged, kick, stop, start: kick, busy: () => out.size + inc.size > 0 };
  }

  const core = { createMesh, MAX_LINKS, TIMING };
  root.Elab = root.Elab || {};
  root.Elab.mesh = core;
  if (typeof module === 'object' && module.exports) { module.exports = core; return; }

  // ---------- browser: the page's relay channel, WebRTC, wake lock ----------
  const R = Elab.peers, L = Elab.relay;
  let run = null;          // { page, secret, mesh, ch, abort, release }
  let gen = 0;

  // WebRTC through the compact pairing code (pair-qr.js), so an offer or an
  // answer is a few hundred digits: well under the relay's 4 KB message limit.
  const rtcFor = page => ({
    async offer() {
      const o = await R.rtcOffer();
      let sdp;
      try { sdp = await Elab.pair.encode('o', { p: page, s: o.sdp }); } catch (e) { o.pc.close(); throw e; }
      return {
        sdp,
        async finish(code, connect) {
          const d = await Elab.pair.decode(code);
          if (d.kind !== 'a' || d.obj.p !== page) throw new Error('kind');
          await R.rtcFinish(o.pc, d.obj.s);
          return R.rtcAttach(o.pc, o.dc, connect);
        },
        close() { try { o.pc.close(); } catch (e) {} },
      };
    },
    async answer(code, connect) {
      const d = await Elab.pair.decode(code);
      if (d.kind !== 'o' || d.obj.p !== page) throw new Error('kind');
      const a = await R.rtcAnswer(d.obj.s);
      return {
        sdp: await Elab.pair.encode('a', { p: page, s: a.sdp }),
        done: a.channel.then(dc => R.rtcAttach(a.pc, dc, connect)),
        close() { try { a.pc.close(); } catch (e) {} },
      };
    },
  });

  // Join the page's channel. One tab per device does this (a Web Lock per
  // page); the device's other tabs pass their changes on through it.
  function start(page, secret, session, hooks) {
    if (run && run.page === page && run.secret === secret) return;
    stop(false);
    const g = ++gen;
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    run = { page, secret, session, hooks: hooks || {}, mesh: null, ch: null, abort, release: null };
    const go = () => (g === gen ? open(g) : null);
    if (navigator.locks && abort) {
      navigator.locks.request('elaboramus-mesh:' + page, { signal: abort.signal }, () => {
        if (g !== gen) return null;
        go();
        return new Promise(res => { if (run && g === gen) run.release = res; else res(); });
      }).catch(() => {});
    } else go();
  }

  async function open(g) {
    const r = run;
    if (!r || r.ch || r.opening) return;
    r.opening = true;
    try {
      const { channel, key } = await L.derivePage(r.secret);
      if (g !== gen) return;
      const ch = await L.open(channel, async text => {
        const m = await L.unseal(key, text);
        if (m && run === r && r.mesh) r.mesh.receive(m);
      }, 0);
      if (g !== gen) { ch.close(); return; }
      r.ch = ch;
      r.mesh = createMesh({
        client: r.session.client, session: r.session, rtc: rtcFor(r.page),
        publish: async m => ch.publish(await L.seal(key, m)),
        onFull: () => r.hooks.onFull && r.hooks.onFull(),
      });
      r.mesh.peersChanged();
      r.mesh.start();
      if (r.hooks.onOpen) r.hooks.onOpen();
    } catch (e) {
      // The relay can't be reached: try again when the device is back online or in front.
      console.warn('Elaboramus: relay', e);
    } finally { r.opening = false; }
  }

  function stop(bye) {
    gen++;
    if (!run) return;
    const r = run;
    run = null;
    if (r.mesh) r.mesh.stop(bye);
    // Let the bye leave before the channel closes.
    if (r.ch) setTimeout(() => r.ch.close(), bye ? 1500 : 0);
    if (r.abort) r.abort.abort();
    if (r.release) r.release();
    wake(false);
  }

  function kick() {
    if (!run) return;
    if (!run.ch) open(gen); else if (run.mesh) run.mesh.kick();
  }

  // Keep the screen on while anyone else is connected, so an idle iPad
  // doesn't lock and drop out.
  let lock = null, wantLock = false;
  async function wake(on) {
    wantLock = on;
    if (!on) { if (lock) { const l = lock; lock = null; l.release().catch(() => {}); } return; }
    if (lock || !navigator.wakeLock || document.visibilityState !== 'visible') return;
    try {
      const l = await navigator.wakeLock.request('screen');
      if (!wantLock) { l.release().catch(() => {}); return; }
      lock = l;
      l.addEventListener('release', () => { if (lock === l) lock = null; });
    } catch (e) {}
  }

  function peersChanged(n) {
    if (run && run.mesh) run.mesh.peersChanged();
    wake(n > 0);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (wantLock) wake(true);
    kick();
  });
  addEventListener('online', kick);
  addEventListener('pageshow', e => { if (e.persisted) kick(); });

  Object.assign(core, { start, stop, kick, peersChanged, onRelay: () => !!(run && run.mesh) });
})(typeof window !== 'undefined' ? window : globalThis);
