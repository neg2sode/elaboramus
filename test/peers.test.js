'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/model.js');
const { createSession, makePipe, MAX_MSG } = require('../js/peers.js');

const PAGE = 'k3j4h5g6f7';

// A seeded random source, so failures repeat.
function rng(seed) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }

// One device with the page open: a sheet, a clock, its own undo, and a session.
function device(client, opts = {}) {
  const sheet = M.sheet(), clock = M.clock(0);
  let seq = 1;
  const undo = [], redo = [];
  const liveSeen = [];
  const session = createSession({
    page: PAGE, client, name: client.toUpperCase(), sheet, clock, hub: opts.hub,
    onLive: e => liveSeen.push(e), onFull: () => { d.full = true; },
  });
  const edit = (pairs, keep = true) => {
    const ch = M.change();
    M.applyPairs(sheet, pairs, false, clock.next(), ch);
    session.local(ch);
    if (keep) { undo.push(pairs); redo.length = 0; }
  };
  const d = {
    client, sheet, clock, session, liveSeen,
    draw(r) {
      const id = M.strokeId(client, seq++);
      const x = Math.round(r() * 900), y = Math.round(r() * 2000);
      const s = { id, t: clock.next(), c: '#1d1d1fff', w: 2.2, p: [x, y, 0.5, x + 20, y + 5, 0.6, x + 40, y + 2, 0.5] };
      session.live({ type: 'begin', id, c: s.c, w: s.w, p: s.p.slice(0, 3) });
      session.live({ type: 'pts', id, p: s.p.slice(3) });
      const ch = M.change();
      M.put(sheet, s, ch);
      session.local(ch);
      undo.push([[null, M.clean(s)]]); redo.length = 0;
    },
    eraseSome(r) {
      const all = [...sheet.strokes.values()];
      if (!all.length) return;
      const pick = all.filter(() => r() < 0.3).slice(0, 3);
      if (pick.length) edit(pick.map(s => [M.clean(s), null]));
    },
    moveSome(r) {
      const all = [...sheet.strokes.values()];
      const pick = all.filter(() => r() < 0.3).slice(0, 4);
      if (pick.length) edit(pick.map(s => [M.clean(s), M.translate(s, Math.round(r() * 40 - 20), Math.round(r() * 40 - 20))]));
    },
    recolorSome(r) {
      const all = [...sheet.strokes.values()];
      const pick = all.filter(() => r() < 0.3).slice(0, 4);
      if (pick.length) edit(pick.map(s => [M.clean(s), { id: s.id, c: '#c93a2eff', w: s.w, p: s.p }]));
    },
    undo() {
      const e = undo.pop();
      if (!e) return;
      const ch = M.change();
      M.applyPairs(sheet, e, true, clock.next(), ch);
      session.local(ch);
      redo.push(e);
    },
    redo() {
      const e = redo.pop();
      if (!e) return;
      const ch = M.change();
      M.applyPairs(sheet, e, false, clock.next(), ch);
      session.local(ch);
      undo.push(e);
    },
    act(r) {
      const k = r();
      if (k < 0.45) d.draw(r);
      else if (k < 0.6) d.eraseSome(r);
      else if (k < 0.7) d.moveSome(r);
      else if (k < 0.78) d.recolorSome(r);
      else if (k < 0.92) d.undo();
      else d.redo();
    },
  };
  return d;
}

const snapshot = d => JSON.stringify({
  strokes: [...d.sheet.strokes.values()].map(M.clean).sort(M.order),
  gone: [...d.sheet.gone.entries()].sort(),
});

function link(a, b, opts) {
  const p = makePipe(opts);
  p.attach(a.session, 'a');
  p.attach(b.session, 'b');
  return p;
}
function mesh(devs, opts) {
  const pipes = [];
  for (let i = 0; i < devs.length; i++) for (let j = i + 1; j < devs.length; j++) pipes.push(link(devs[i], devs[j], opts));
  return pipes;
}
const settle = async pipes => {
  for (let k = 0; k < 2000; k++) {
    await new Promise(r => setTimeout(r, 1));
    if (pipes.every(p => p.stats.inFlight === 0)) {
      await new Promise(r => setTimeout(r, 60));                 // backpressure drains, then done
      if (pipes.every(p => p.stats.inFlight === 0)) return;
    }
  }
  throw new Error('did not settle');
};
const same = devs => {
  const s0 = snapshot(devs[0]);
  devs.slice(1).forEach(d => assert.equal(snapshot(d), s0, d.client + ' differs from ' + devs[0].client));
};

for (const n of [2, 3, 4]) {
  test(`${n} devices that drew, erased, moved, recoloured and undid while apart end up identical`, async () => {
    const r = rng(1000 + n);
    const devs = Array.from({ length: n }, (_, i) => device('dev' + i + 'xxxx'.slice(0, 4)));
    // A shared start: everyone has the same first strokes.
    devs[0].draw(r); devs[0].draw(r);
    let pipes = mesh(devs);
    await settle(pipes);
    same(devs);
    // Apart.
    pipes.forEach(p => p.cut());
    for (let k = 0; k < 40; k++) for (const d of devs) d.act(r);
    // Together again, over links that delay, reorder and duplicate messages.
    pipes = mesh(devs, { reorder: 15, duplicate: 0.3, rand: r });
    await settle(pipes);
    same(devs);
    assert.ok(devs[0].sheet.strokes.size > 0);
    // Drawing together, with the same unreliable links.
    for (let k = 0; k < 25; k++) for (const d of devs) d.act(r);
    await settle(pipes);
    same(devs);
  });
}

test('drawing apart in waves: links drop and come back several times', async () => {
  const r = rng(77);
  const devs = [device('aaaaaaaa'), device('bbbbbbbb'), device('cccccccc')];
  for (let wave = 0; wave < 5; wave++) {
    for (let k = 0; k < 10; k++) for (const d of devs) d.act(r);
    // A different subset is connected in each wave.
    const pipes = wave % 2 ? [link(devs[0], devs[1]), link(devs[1], devs[2])] : mesh(devs, { reorder: 8, rand: r });
    await settle(pipes);
    pipes.forEach(p => p.cut());
  }
  const pipes = mesh(devs);
  await settle(pipes);
  same(devs);
});

test('hub: in QR fallback mode the first device forwards between the others', async () => {
  const r = rng(5);
  const hub = device('hhhhhhhh', { hub: true }), b = device('bbbbbbbb'), c = device('cccccccc');
  for (let k = 0; k < 10; k++) { b.act(r); c.act(r); hub.act(r); }
  const pipes = [link(hub, b), link(hub, c)];          // b and c never link directly
  await settle(pipes);
  same([hub, b, c]);
  for (let k = 0; k < 15; k++) { b.act(r); c.act(r); }
  await settle(pipes);
  same([hub, b, c]);
  assert.ok(c.liveSeen.some(e => e.type === 'begin' && e.from === 'hhhhhhhh' && e.id.startsWith('bbbbbbbb:')),
    'b’s live strokes reach c through the hub');
});

test('messages stay under 16 KB: a very long stroke travels in fragments', async () => {
  const a = device('aaaaaaaa'), b = device('bbbbbbbb');
  const p = [];
  for (let i = 0; i < 6000; i++) p.push(Math.round(i * 1.37 * 10) / 10, 500 + (i % 50), 0.5);
  const ch = M.change();
  M.put(a.sheet, { id: 'aaaaaaaa:1', t: a.clock.next(), c: '#1d1d1fff', w: 2, p }, ch);
  const pipe = link(a, b);
  await settle([pipe]);
  same([a, b]);
  a.session.local(M.change());                          // nothing to send
  const ch2 = M.change();
  M.put(a.sheet, { id: 'aaaaaaaa:2', t: a.clock.next(), c: '#1d1d1fff', w: 2, p }, ch2);
  a.session.local(ch2);
  await settle([pipe]);
  same([a, b]);
  assert.ok(pipe.stats.sent.every(m => m.size <= MAX_MSG), 'largest ' + Math.max(...pipe.stats.sent.map(m => m.size)));
  assert.ok(pipe.stats.sent.some(m => m.type === 'frag'));
});

test('backpressure: live points are combined while a link is backed up', async () => {
  let backed = false;
  const a = device('aaaaaaaa'), b = device('bbbbbbbb');
  const pipe = makePipe({ buffered: from => (from === 'a' && backed ? 2 << 20 : 0) });
  pipe.attach(a.session, 'a'); pipe.attach(b.session, 'b');
  await settle([pipe]);
  backed = true;
  a.session.live({ type: 'begin', id: 'aaaaaaaa:9', c: '#1d1d1fff', w: 2, p: [0, 0, 0.5] });
  for (let i = 1; i <= 20; i++) a.session.live({ type: 'pts', id: 'aaaaaaaa:9', p: [i, i, 0.5] });
  await new Promise(r => setTimeout(r, 120));
  const ptsWhileBacked = pipe.stats.sent.filter(m => m.type === 'pts').length;
  assert.equal(ptsWhileBacked, 0, 'no points queued while backed up');
  backed = false;
  await settle([pipe]);
  const pts = b.liveSeen.filter(e => e.type === 'pts' && e.id === 'aaaaaaaa:9');
  assert.equal(pts.length, 1, 'one combined message');
  assert.equal(pts[0].p.length, 60);
});

test('live strokes: begin, points and end arrive in order with the sender’s name', async () => {
  const a = device('aaaaaaaa'), b = device('bbbbbbbb');
  const pipe = link(a, b);
  await settle([pipe]);
  a.draw(rng(3));
  await settle([pipe]);
  const kinds = b.liveSeen.filter(e => e.from === 'aaaaaaaa').map(e => e.type);
  assert.deepEqual(kinds, ['begin', 'pts', 'end']);
  assert.equal(b.liveSeen[0].name, 'AAAAAAAA');
  same([a, b]);
  pipe.cut();
  assert.ok(b.liveSeen.some(e => e.type === 'gone' && e.from === 'aaaaaaaa'));
  assert.deepEqual(b.session.peers(), []);
});

test('a page holds 4 devices: a fifth is told it is full', async () => {
  const devs = ['a', 'b', 'c', 'd'].map(c => device(c.repeat(8)));
  const pipes = mesh(devs);
  await settle(pipes);
  assert.equal(devs[0].session.peers().length, 3);
  const e = device('eeeeeeee');
  const p = link(devs[0], e);
  await settle([...pipes, p]);
  assert.ok(e.full);
  assert.equal(devs[0].session.peers().length, 3);
});

test('a second link to the same device is refused', async () => {
  const a = device('aaaaaaaa'), b = device('bbbbbbbb');
  const p1 = link(a, b);
  await settle([p1]);
  const p2 = link(a, b);
  await settle([p1, p2]);
  assert.equal(a.session.peers().length, 1);
});
