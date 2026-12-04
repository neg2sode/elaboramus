'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/model.js');
const { createSession, makePipe } = require('../js/peers.js');
const { createMesh } = require('../js/mesh.js');

const PAGE = 'k3j4h5g6f7';
const TIMING = { backoff: [20, 40, 80, 160], hiGap: 10, handshake: 1500, young: 40, maxAge: 60000 };
const wait = ms => new Promise(res => setTimeout(res, ms));

function rng(seed) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }

// The relay: every listener gets every message (its own too), after a random
// delay, so messages can overtake each other.
function relay(r) {
  const subs = new Set();
  const bus = {
    sent: [],
    join(fn) { subs.add(fn); return () => subs.delete(fn); },
    publish(m) {
      const s = JSON.stringify(m);
      bus.sent.push(m);
      for (const fn of [...subs]) setTimeout(() => { if (subs.has(fn)) fn(JSON.parse(s)); }, Math.floor(r() * 15));
    },
  };
  return bus;
}

// WebRTC stand-in: an offer is a pipe waiting for its other end.
function rtc() {
  const reg = new Map();
  let n = 0;
  return {
    pipes: reg,
    offer: async () => {
      const id = 'o' + (++n), pipe = makePipe();
      reg.set(id, pipe);
      return {
        sdp: id,
        finish: async (answer, connect) => { if (answer !== 'a' + id) throw new Error('wrong answer'); pipe.attach({ connect }, 'a'); },
        close: () => pipe.cut(),
      };
    },
    answer: async (sdp, connect) => {
      const pipe = reg.get(sdp);
      if (!pipe) throw new Error('no offer');
      const h = pipe.attach({ connect }, 'b');
      return { sdp: 'a' + sdp, done: Promise.resolve(h), close: () => pipe.cut() };
    },
  };
}

function device(client, bus, net) {
  const sheet = M.sheet(), clock = M.clock(0);
  const d = { client, sheet, full: false };
  d.session = createSession({
    page: PAGE, client, name: client, sheet, clock,
    onPeers: () => d.mesh && d.mesh.peersChanged(),
    onFull: () => { d.full = true; },
  });
  d.start = () => {
    d.mesh = createMesh({
      client, session: d.session, rtc: net, timing: TIMING,
      publish: m => bus.publish(m),
      onFull: () => { d.full = true; },
    });
    d.leaveBus = bus.join(m => d.mesh.receive(m));
    d.mesh.start();
  };
  d.stop = bye => { d.mesh.stop(bye); d.leaveBus(); d.session.close(); };
  d.peers = () => d.session.peers().map(p => p.client).sort();
  return d;
}

async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) return false;
    await wait(10);
  }
  return true;
}
const everyoneLinked = ds => ds.every(d => d.peers().join() === ds.filter(o => o !== d).map(o => o.client).sort().join());

test('two devices on a page link up', async () => {
  const bus = relay(rng(1)), net = rtc();
  const a = device('aaaa0001', bus, net), b = device('bbbb0002', bus, net);
  a.start(); b.start();
  assert.ok(await until(() => everyoneLinked([a, b])));
  // The smaller id made the offer.
  assert.ok(bus.sent.filter(m => m.k === 'offer').every(m => m.from === 'aaaa0001'));
  a.stop(); b.stop();
});

test('four devices end up linked to everyone (6 links), whatever order they arrive in', async () => {
  for (const seed of [2, 3, 4]) {
    const bus = relay(rng(seed)), net = rtc();
    const ds = ['m3', 'q8', 'c1', 'x5'].map(c => device('dev00' + c, bus, net));
    for (const d of ds) { d.start(); await wait(Math.floor(rng(seed)() * 30)); }
    assert.ok(await until(() => everyoneLinked(ds)), 'seed ' + seed + ': ' + ds.map(d => d.client + '→' + d.peers()).join(' '));
    for (const d of ds) d.stop();
  }
});

test('a fifth device hears a full page and stops', async () => {
  const bus = relay(rng(5)), net = rtc();
  const ds = ['a', 'b', 'c', 'd'].map(c => device('dev000' + c, bus, net));
  for (const d of ds) d.start();
  assert.ok(await until(() => everyoneLinked(ds)));
  // Smaller than everyone, so it would make the offers if it could.
  const e = device('dev0000', bus, net);
  e.start();
  assert.ok(await until(() => e.full));
  await wait(100);
  assert.deepEqual(e.peers(), []);
  assert.ok(everyoneLinked(ds));
  for (const d of ds) d.stop();
});

test('a dropped link comes back without anyone doing anything', async () => {
  const bus = relay(rng(6)), net = rtc();
  const ds = ['a', 'b', 'c'].map(c => device('dev000' + c, bus, net));
  for (const d of ds) d.start();
  assert.ok(await until(() => everyoneLinked(ds)));
  // Cut every link (Wi-Fi blip).
  for (const p of net.pipes.values()) p.cut();
  assert.ok(await until(() => ds.every(d => !d.peers().length), 500));
  assert.ok(await until(() => everyoneLinked(ds)), ds.map(d => d.client + '→' + d.peers()).join(' '));
  for (const d of ds) d.stop();
});

test('a device whose link died on its side only (asleep) reconnects when it wakes', async () => {
  const bus = relay(rng(7)), net = rtc();
  const a = device('dev000a', bus, net), b = device('dev000b', bus, net);
  a.start(); b.start();
  assert.ok(await until(() => everyoneLinked([a, b])));
  await wait(60);                        // past `young`
  // b's side of the link goes, a still thinks it's linked.
  const link = [...b.session.peers()][0];
  assert.equal(link.client, 'dev000a');
  b.session.drop('dev000a');            // a's session isn't told: its pipe end is left dangling
  assert.deepEqual(b.peers(), []);
  b.mesh.kick();                         // woke up: says hi without listing a
  assert.ok(await until(() => everyoneLinked([a, b]) && a.peers().length === 1));
  a.stop(); b.stop();
});

test('a device that leaves says bye, and the others stop retrying', async () => {
  const bus = relay(rng(8)), net = rtc();
  const a = device('dev000a', bus, net), b = device('dev000b', bus, net);
  a.start(); b.start();
  assert.ok(await until(() => everyoneLinked([a, b])));
  b.stop(true);
  await wait(400);
  const his = bus.sent.filter(m => m.k === 'hi' && m.from === 'dev000a').length;
  await wait(400);
  assert.equal(bus.sent.filter(m => m.k === 'hi' && m.from === 'dev000a').length, his);
  assert.ok(his <= 2, 'retried ' + his + ' times');
  a.stop();
});

test('a device that comes back later rejoins, and drawing apart merges', async () => {
  const bus = relay(rng(9)), net = rtc();
  const a = device('dev000a', bus, net), b = device('dev000b', bus, net);
  a.start(); b.start();
  assert.ok(await until(() => everyoneLinked([a, b])));
  b.stop(true);
  // a draws while b is away.
  const s = { id: 'dev000a:1', t: 5, c: '#1d1d1fff', w: 2, p: [1, 2, 0.5] };
  const ch = M.change(); M.put(a.sheet, s, ch); a.session.local(ch);
  const b2 = device('dev000b', bus, net);
  b2.start();
  assert.ok(await until(() => everyoneLinked([a, b2]) && b2.sheet.strokes.has('dev000a:1')));
  a.stop(); b2.stop();
});

test('retries back off and stop after the last step', async () => {
  const bus = relay(rng(10)), net = rtc();
  const a = device('dev000a', bus, net), b = device('dev000b', bus, net);
  a.start(); b.start();
  assert.ok(await until(() => everyoneLinked([a, b])));
  // b vanishes without a bye (the tab was closed).
  const before = bus.sent.length;
  b.mesh.stop(false); b.leaveBus(); b.session.close();
  await wait(600);
  const his = bus.sent.slice(before).filter(m => m.k === 'hi' && m.from === 'dev000a').length;
  assert.equal(his, TIMING.backoff.length);
  a.stop();
});
