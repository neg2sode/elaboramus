'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/model.js');

const S = (id, t, extra = {}) => ({ id, t, c: '#1d1d1fff', w: 2.2, p: [10, 10, 0.5, 20, 20, 0.5], ...extra });
const snapshot = sh => ({
  strokes: [...sh.strokes.values()].map(M.clean).sort(M.order),
  gone: [...sh.gone.entries()].sort(),
});

test('ids: client and page ids are base36 of the right length, and unique', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const c = M.newClientId(), p = M.newPageId();
    assert.match(c, /^[0-9a-z]{8}$/);
    assert.match(p, /^[0-9a-z]{10}$/);
    seen.add(c);
  }
  assert.equal(seen.size, 500);
  assert.equal(M.strokeId('abcd1234', 7), 'abcd1234:7');
});

test('ids: nextSeq continues after this client only, counting tombstoned ids', () => {
  assert.equal(M.nextSeq([], 'aaaaaaaa'), 1);
  assert.equal(M.nextSeq(['aaaaaaaa:3', 'aaaaaaaa:12', 'bbbbbbbb:99', 'aaaaaaaa:x'], 'aaaaaaaa'), 13);
});

test('clock: next is one more than the highest t seen', () => {
  const c = M.clock(4);
  assert.equal(c.next(), 5);
  c.see(20);
  assert.equal(c.next(), 21);
  c.see(3);
  assert.equal(c.next(), 22);
});

test('order: by t, then by id', () => {
  const list = [S('b:1', 2), S('a:9', 2), S('z:1', 1)].sort(M.order);
  assert.deepEqual(list.map(s => s.id), ['z:1', 'a:9', 'b:1']);
});

test('roundPoints: 0.1 for x and y, 0.001 for pressure clamped to 0.05..1', () => {
  assert.deepEqual(M.roundPoints([1.234, 5.678, 0.12345, 3, 4, 0.01, 3, 4, 1.4]), [1.2, 5.7, 0.123, 3, 4, 0.05, 3, 4, 1]);
});

test('hits: a stroke is hit near its path and missed far away', () => {
  const s = S('a:1', 1, { p: [0, 0, 0.5, 100, 0, 0.5] });
  assert.ok(M.hits(s, 50, 3, 2));
  assert.ok(!M.hits(s, 50, 40, 2));
  assert.ok(M.hits(S('a:2', 1, { p: [5, 5, 0.5] }), 6, 6, 1));
});

test('merge: union of strokes; adding the same stroke twice is a no-op', () => {
  const sh = M.sheet(), ch = M.change();
  assert.ok(M.put(sh, S('a:1', 1), ch));
  assert.ok(!M.put(sh, S('a:1', 1), ch));
  M.merge(sh, [S('b:1', 2), S('a:1', 1)], [], ch);
  assert.deepEqual([...sh.strokes.keys()].sort(), ['a:1', 'b:1']);
  assert.equal(ch.ops.length, 2);
});

test('merge: a newer tombstone removes a stroke and keeps it from coming back', () => {
  const sh = M.sheet(), ch = M.change();
  M.put(sh, S('a:1', 1));
  M.erase(sh, ['a:1'], 5, ch);
  assert.equal(sh.strokes.size, 0);
  assert.equal(sh.gone.get('a:1'), 5);
  assert.deepEqual(ch.ops, [{ k: 'del', id: 'a:1' }, { k: 'tomb', id: 'a:1', t: 5 }]);
  assert.ok(!M.put(sh, S('a:1', 1)));        // the old stroke arrives again from another device
  assert.equal(sh.strokes.size, 0);
});

test('merge: an erase that arrives before its stroke still wins', () => {
  const sh = M.sheet();
  M.erase(sh, ['a:1'], 4);
  M.put(sh, S('a:1', 2));
  assert.equal(sh.strokes.size, 0);
});

test('restore: a newer t brings a stroke back and clears its tombstone', () => {
  const sh = M.sheet(), ch = M.change();
  M.put(sh, S('a:1', 1));
  M.erase(sh, ['a:1'], 2);
  assert.ok(M.put(sh, S('a:1', 3), ch));
  assert.equal(sh.strokes.get('a:1').t, 3);
  assert.ok(!sh.gone.has('a:1'));
  assert.deepEqual(ch.ops.map(o => o.k), ['put', 'untomb']);
  M.erase(sh, ['a:1'], 2);                      // an older erase arriving late changes nothing
  assert.ok(sh.strokes.has('a:1'));
});

test('ties: an erase and a restore with the same t settle the same way in either order', () => {
  const a = M.sheet(), b = M.sheet();
  M.put(a, S('a:1', 1)); M.put(b, S('a:1', 1));
  M.put(a, S('a:1', 5)); M.erase(a, ['a:1'], 5);
  M.erase(b, ['a:1'], 5); M.put(b, S('a:1', 5));
  assert.deepEqual(snapshot(a), snapshot(b));
});

test('applying the same messages twice or in any order gives the same page', () => {
  const ops = [
    sh => M.put(sh, S('a:1', 1)),
    sh => M.put(sh, S('b:1', 2)),
    sh => M.erase(sh, ['a:1'], 3),
    sh => M.put(sh, S('a:1', 4)),          // undo of the erase
    sh => M.erase(sh, ['b:1'], 5),
    sh => M.put(sh, S('c:1', 6)),
    sh => M.erase(sh, ['c:1', 'a:1'], 7),
    sh => M.put(sh, S('c:1', 8)),
  ];
  const ref = M.sheet();
  ops.forEach(f => f(ref));
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 300; k++) {
    const sh = M.sheet();
    const run = ops.concat(ops).map(f => [rand(), f]).sort((x, y) => x[0] - y[0]).map(x => x[1]);
    run.forEach(f => f(sh));
    assert.deepEqual(snapshot(sh), snapshot(ref));
  }
});

test('merge of two sheets that changed apart is symmetric', () => {
  const a = M.sheet(), b = M.sheet();
  for (const sh of [a, b]) M.put(sh, S('x:1', 1));
  M.put(a, S('a:1', 2)); M.erase(a, ['x:1'], 3);
  M.put(b, S('b:1', 2)); M.put(b, S('b:2', 3));
  const dump = sh => [[...sh.strokes.values()], [...sh.gone.entries()]];
  const [as, ag] = dump(a), [bs, bg] = dump(b);
  M.merge(a, bs, bg); M.merge(b, as, ag);
  assert.deepEqual(snapshot(a), snapshot(b));
  assert.deepEqual([...a.strokes.keys()].sort(), ['a:1', 'b:1', 'b:2']);
});

test('maxT covers strokes and tombstones', () => {
  const sh = M.sheet();
  M.put(sh, S('a:1', 3));
  M.erase(sh, ['b:1'], 9);
  assert.equal(M.maxT(sh), 9);
});

test('colours: normalised to #rrggbbaa', () => {
  assert.equal(M.toHex8('#1D1D1F'), '#1d1d1fff');
  assert.equal(M.toHex8('#abc'), '#aabbccff');
  assert.equal(M.toHex8('#c26a128c'), '#c26a128c');
  assert.equal(M.toHex8('nonsense'), '#000000ff');
});

test('colour flipping: black flips to near-white in dark mode and stays in light mode', () => {
  const dark = '#1a1a1a', light = '#f7f7f7';
  assert.equal(M.displayColor('#1d1d1fff', light), '#1d1d1fff');
  const shown = M.displayColor('#1d1d1fff', dark);
  assert.notEqual(shown, '#1d1d1fff');
  assert.ok(M.contrast(shown, dark) >= 7, 'flipped ink reads clearly on the dark page');
  const [r, g, b] = [1, 3, 5].map(i => parseInt(shown.slice(i, i + 2), 16));
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 4, 'stays neutral grey');
  assert.ok(r > 170, 'light');
});

test('colour flipping: mid colours stay, white ink flips in light mode, opacity is kept', () => {
  const dark = '#1a1a1a', light = '#f7f7f7';
  for (const c of ['#c26a12ff', '#2f8f4eff', '#c93a2eff']) {
    assert.equal(M.displayColor(c, dark), c);
    assert.equal(M.displayColor(c, light), c);
  }
  assert.equal(M.displayColor('#c26a128c', dark), '#c26a128c');
  const w = M.displayColor('#f2f2f280', light);
  assert.notEqual(w.slice(0, 7), '#f2f2f2');
  assert.equal(w.slice(7), '80');
  assert.equal(M.displayColor('#1d1d1f40', dark).slice(7), '40');
});

test('colour flipping keeps the hue of a dark blue', () => {
  const shown = M.displayColor('#0a1a5aff', '#1a1a1a');
  const [r, g, b] = [1, 3, 5].map(i => parseInt(shown.slice(i, i + 2), 16));
  assert.ok(b > r && b > g, 'still blue: ' + shown);
});

test('Paper migration: scaled by the window width, or by the rightmost ink when wider', () => {
  const doc = { v: 1, scroll: 500, strokes: [
    { c: '#1d1d1f', w: 2.2, p: [100, 50, 0.5, 600, 70, 0.6] },
    { c: '#2554c7', w: 4.5, p: [10, 10, 0.4] },
    { c: '#c93a2e', w: 2, p: [1, 2] },               // broken: dropped
  ] };
  const m = M.migratePaper(doc, 1000 / 0.8, 'abcd1234');
  assert.equal(m.scale, 0.8);
  assert.equal(m.strokes.length, 2);
  assert.deepEqual(m.strokes[0], { id: 'abcd1234:1', t: 1, c: '#1d1d1fff', w: 1.76, p: [80, 40, 0.5, 480, 56, 0.6] });
  assert.equal(m.strokes[1].id, 'abcd1234:2');
  assert.equal(m.strokes[1].c, '#2554c7ff');
  assert.equal(m.y, 400);

  const wideInk = { strokes: [{ c: '#000', w: 2, p: [0, 0, 0.5, 1998.3, 0, 0.5] }] };
  const w = M.migratePaper(wideInk, 800, 'abcd1234');
  assert.equal(w.scale, 0.5);
  assert.ok(Math.max(...w.strokes[0].p.filter((_, i) => i % 3 === 0)) <= 1000);
  assert.deepEqual(M.migratePaper(null, 800, 'x').strokes, []);
});

test('export: a JSON export parses back to the same page', () => {
  const sh = M.sheet();
  M.put(sh, S('abcd1234:2', 3, { c: '#2554c7ff' }));
  M.put(sh, S('abcd1234:1', 1));
  M.erase(sh, ['abcd1234:3'], 4);
  const rec = { id: 'k3j4h5g6f7', name: 'Bridge study', created: 1, edited: 2, clock: 4, view: { x: 0, y: 0, zoom: 2 }, thumb: {} };
  const out = M.exportPage(rec, sh);
  assert.deepEqual(Object.keys(out.page).sort(), ['clock', 'created', 'edited', 'id', 'name']);
  assert.deepEqual(out.strokes.map(s => s.id), ['abcd1234:1', 'abcd1234:2']);
  const back = M.parseExport(JSON.stringify(out));
  assert.deepEqual(back.page, out.page);
  assert.deepEqual(back.strokes, out.strokes);
  assert.deepEqual(back.gone, [['abcd1234:3', 4]]);
  // Importing into an empty sheet gives the identical page.
  const sh2 = M.sheet();
  M.merge(sh2, back.strokes, back.gone);
  assert.deepEqual(M.exportPage(rec, sh2), out);
});

test('export: other files are refused with a short message', () => {
  assert.throws(() => M.parseExport('not json'), /isn’t an Elaboramus page/);
  assert.throws(() => M.parseExport('{"format":"paper"}'), /isn’t an Elaboramus page/);
  assert.throws(() => M.parseExport({ format: 'elaboramus', v: 2, page: { id: 'k3j4h5g6f7' } }), /newer version/);
  assert.throws(() => M.parseExport({ format: 'elaboramus', v: 1, page: { id: '../x' } }), /isn’t an Elaboramus page/);
  const d = M.parseExport({ format: 'elaboramus', v: 1, page: { id: 'k3j4h5g6f7', name: '  ' },
    strokes: [S('a:1', 1), { id: 'bad', t: 1, c: 'red', w: 1, p: [1, 2, 3] }, S('a:2', 2, { p: [1, 2] })], gone: [['a:9', 5], ['x', 'y']] });
  assert.equal(d.page.name, 'Untitled');
  assert.deepEqual(d.strokes.map(s => s.id), ['a:1']);
  assert.deepEqual(d.gone, [['a:9', 5]]);
});

test('colour picker values: hex, rgb() and display-p3, with opacity kept', () => {
  assert.equal(M.parseCssColor('#2554C7'), '#2554c7ff');
  assert.equal(M.parseCssColor('#2554c7', 0.55), '#2554c78c');      // no alpha in the value: keep the slot's
  assert.equal(M.parseCssColor('#2554c780', 0.55), '#2554c780');
  assert.equal(M.parseCssColor('rgb(37 84 199 / 50%)'), '#2554c780');
  assert.equal(M.parseCssColor('rgba(37, 84, 199, 0.25)'), '#2554c740');
  assert.equal(M.parseCssColor('color(srgb 1 0 0 / 0.5)'), '#ff000080');
  // Pure display-p3 red is outside sRGB: clipped to sRGB red.
  assert.equal(M.parseCssColor('color(display-p3 1 0 0)'), '#ff0000ff');
  // A P3 grey is the same grey in sRGB.
  assert.equal(M.parseCssColor('color(display-p3 0.6 0.6 0.6 / 0.4)'), '#99999966');
  assert.equal(M.parseCssColor('color(display-p3 0.6 0.6 0.6)', 0.55), '#9999998c');
  assert.equal(M.parseCssColor('hsl(0 100% 50%)'), null);
  assert.equal(M.parseCssColor('#12'), null);
});

test('colour flipping: the default palette shows as designed in both modes', () => {
  const light = '#f7f7f7', dark = '#1a1a1a';
  for (const c of ['#2554c7ff', '#2f8f4eff', '#b8891aff', '#c93a2eff', '#c26a128c']) {
    assert.equal(M.displayColor(c, light), c, c + ' in light');
    assert.equal(M.displayColor(c, dark), c, c + ' in dark');
  }
  assert.notEqual(M.displayColor('#1d1d1fff', dark), '#1d1d1fff');
  assert.notEqual(M.displayColor('#5a3a10ff', dark), '#5a3a10ff', 'dark brown flips on a dark page');
  assert.notEqual(M.displayColor('#c0c0c0ff', light), '#c0c0c0ff', 'light grey flips on a light page');
});

// ---------- milestone 4: edits as before/after pairs ----------
const plain = sh => [...sh.strokes.values()].map(s => ({ id: s.id, c: s.c, w: s.w, p: s.p })).sort((a, b) => (a.id < b.id ? -1 : 1));

test('edits: every action undoes and redoes cleanly', () => {
  const sh = M.sheet(), clk = M.clock(0);
  const a = { id: 'me:1', c: '#1d1d1fff', w: 2, p: [0, 0, 0.5, 10, 10, 0.5] };
  const b = { id: 'me:2', c: '#2554c7ff', w: 2, p: [50, 50, 0.5] };
  const run = pairs => {
    const before = plain(sh);
    M.applyPairs(sh, pairs, false, clk.next());
    const after = plain(sh);
    M.applyPairs(sh, pairs, true, clk.next());
    assert.deepEqual(plain(sh), before, 'undo restores');
    M.applyPairs(sh, pairs, false, clk.next());
    assert.deepEqual(plain(sh), after, 'redo repeats');
  };
  run([[null, a], [null, b]]);                                            // draw / duplicate / paste
  run([[a, M.translate(a, 30, -5)], [b, M.translate(b, 30, -5)]]);       // move
  const moved = plain(sh);
  run(moved.map(s => [s, { ...s, c: '#c93a2eff' }]));                   // recolor
  run(plain(sh).map(s => [s, null]));                                    // delete
  assert.equal(sh.strokes.size, 0);
  M.applyPairs(sh, plain(sh).map(s => [s, null]), true, clk.next());     // nothing to undo: no-op
});

test('edits: concurrent moves of the same stroke settle the same on every device', () => {
  const s0 = { id: 'x:1', t: 1, c: '#1d1d1fff', w: 2, p: [0, 0, 0.5] };
  const A = M.sheet(), B = M.sheet();
  M.put(A, { ...s0 }); M.put(B, { ...s0 });
  const chA = M.change(), chB = M.change();
  M.applyPairs(A, [[s0, M.translate(s0, 10, 0)]], false, 5, chA);       // A moves right
  M.applyPairs(B, [[s0, M.translate(s0, 0, 40)]], false, 6, chB);       // B moves down, later t
  for (const op of chB.ops) if (op.k === 'put') M.put(A, { ...op.s });
  for (const op of chA.ops) if (op.k === 'put') M.put(B, { ...op.s });
  assert.deepEqual(A.strokes.get('x:1'), B.strokes.get('x:1'));
  assert.deepEqual(A.strokes.get('x:1').p, [0, 40, 0.5]);
});

test('lasso: picks strokes with at least half their points inside', () => {
  const sq = [0, 0, 100, 0, 100, 100, 0, 100];
  assert.ok(M.inPolygon(50, 50, sq));
  assert.ok(!M.inPolygon(150, 50, sq));
  const inside = { id: 'a', w: 1, p: [10, 10, .5, 90, 90, .5] };
  const half = { id: 'b', w: 1, p: [50, 50, .5, 150, 50, .5] };
  const out = { id: 'c', w: 1, p: [120, 10, .5, 190, 90, .5, 90, 50, .5] };
  assert.deepEqual(M.lassoPick([inside, half, out], sq), ['a', 'b']);
  assert.deepEqual(M.lassoPick([inside], [0, 0, 10, 10]), []);
});

test('ties: two different versions of a stroke with the same t settle the same in either order', () => {
  const base = S('a:1', 1);
  const moved = { ...base, t: 5, p: [30, 30, 0.5, 40, 40, 0.5] };
  const red = { ...base, t: 5, c: '#c93a2eff' };
  const A = M.sheet(), B = M.sheet();
  M.put(A, { ...base }); M.put(B, { ...base });
  M.put(A, { ...moved }); M.put(A, { ...red });
  M.put(B, { ...red }); M.put(B, { ...moved });
  assert.deepEqual(A.strokes.get('a:1'), B.strokes.get('a:1'));
  assert.ok(!M.put(A, { ...A.strokes.get('a:1') }), 'the same version again is a no-op');
});
