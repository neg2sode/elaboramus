'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../js/model.js');

// ink-board/core.js is an ES module (ink-board/package.json).
let B;
test.before(async () => { B = await import('../ink-board/core.js'); });

const S = (id, t, extra = {}) => ({ id, t, c: '#1d1d1fff', w: 2.2, p: [10, 10, 0.5, 20, 20, 0.5], ...extra });
const snapshot = sh => ({
  strokes: [...sh.strokes.values()].map(B.clean).sort(B.order),
  gone: [...sh.gone.entries()].sort(),
});

// ---------- parity with the Elaboramus engine ----------

test('ink-board parity: smoothing, pressure limit and prediction match the Elaboramus model', () => {
  const pts = [];
  for (let i = 0; i < 60; i++) pts.push({ x: 100 + 80 * Math.cos(i / 6), y: 100 + 80 * Math.sin(i / 6), pr: 0.3 + 0.01 * (i % 30), t: 1000 + 4 * Math.floor(i / 2) });
  const a = B.smoother(20, 25, 4), b = E.smoother(20, 25, 4);
  for (const q of pts) assert.deepEqual(a(q), b(q));
  assert.deepEqual(a.tail(), b.tail());
  for (const [prev, pr, L, w, u] of [[0.5, 0.9, 1, 2.2], [0.5, 0.1, 3, 2.2], [0.2, 0.8, 0.1, 9], [0.3, 0.9, 4, 1.2, 0.5]])
    assert.equal(B.limitPressure(prev, pr, L, w, u), E.limitPressure(prev, pr, L, w, u));
  const end = pts.flatMap(q => [q.x, q.y, q.pr]);
  assert.deepEqual(B.settleEnd(end.slice(), 16), E.settleEnd(end.slice(), 16));
  const hist = pts.slice(0, 8).map(q => ({ x: q.x, y: q.y, t: q.t + q.x / 50 }));
  assert.deepEqual(B.predict(hist, 24, 40), E.predict(hist, 24, 40));
});

test('ink-board parity: stroke outline, hit test and area cut match the Elaboramus model', () => {
  const p = [];
  for (let i = 0; i < 40; i++) p.push(10 + i * 3, 50 + 20 * Math.sin(i / 4), 0.2 + 0.02 * i);
  const st = { id: 'a:1', t: 1, c: '#1d1d1fff', w: 2.2, p };
  const rec = () => { const out = []; return { out, band: (...v) => out.push(['b', ...v]), circle: (...v) => out.push(['c', ...v]), poly: v => out.push(['p', ...v]) }; };
  const x = rec(), y = rec();
  B.outline(B.sampleStroke(st), x); E.outline(E.sampleStroke(st), y);
  assert.deepEqual(x.out, y.out);
  const x2 = rec(), y2 = rec();
  B.outline(B.sampleStroke(st, 3, 9), x2, true); E.outline(E.sampleStroke(st, 3, 9), y2, true);
  assert.deepEqual(x2.out, y2.out);
  assert.deepEqual(B.bbox(st), E.bbox(st));
  assert.equal(B.hits({ ...st }, 40, 50, 5), E.hits({ ...st }, 40, 50, 5));
  assert.deepEqual(B.cutStroke(st, 40, 55, 6), E.cutStroke(st, 40, 55, 6));
  for (const c of ['#1d1d1fff', '#2554c7ff', '#b8891aff', '#f2f2f2ff', '#c26a128c'])
    for (const paper of ['#f7f7f7', '#1a1a1a']) assert.equal(B.displayColor(c, paper), E.displayColor(c, paper));
});

// ---------- the sheet ----------

test('ink-board sheet: put, erase and merge settle the same in any order and twice', () => {
  const strokes = [S('a:1', 1), S('a:2', 3), S('b:1', 2)];
  const gone = [['a:1', 4], ['b:1', 1]];
  const one = B.sheet();
  B.merge(one, strokes, gone);
  const two = B.sheet();
  B.merge(two, strokes.slice().reverse(), gone.slice().reverse());
  B.merge(two, strokes, gone);
  assert.deepEqual(snapshot(one), snapshot(two));
  assert.deepEqual(snapshot(one).strokes.map(s => s.id), ['b:1', 'a:2']);   // b:1 is newer than its tombstone
  assert.deepEqual(snapshot(one).gone, [['a:1', 4]]);                        // an older erase leaves no tombstone
});

test('ink-board sheet: undo and redo pairs restore and erase with a new t', () => {
  const sh = B.sheet(), clk = B.clock(0);
  const st = { id: 'a:1', c: '#1d1d1fff', w: 2.2, p: [1, 1, 0.5] };
  const pairs = [[null, st]];
  B.applyPairs(sh, pairs, false, clk.next());
  assert.equal(sh.strokes.size, 1);
  const ch = B.change();
  B.applyPairs(sh, pairs, true, clk.next(), ch);
  assert.equal(sh.strokes.size, 0);
  assert.deepEqual(ch.ops.map(o => o.k), ['del', 'tomb']);
  B.applyPairs(sh, pairs, false, clk.next());
  assert.equal(sh.strokes.get('a:1').t, 3);
  assert.equal(sh.gone.size, 0);
});

// ---------- export and import ----------

test('ink-board export: round-trips through JSON and drops invalid strokes', () => {
  const sh = B.sheet();
  B.merge(sh, [S('a:1', 1), S('a:2', 2)], [['z:9', 5]]);
  const out = B.exportBoard('plan-1', sh);
  assert.equal(out.format, 'ink-board');
  assert.equal(out.board.clock, 5);
  const back = B.parseExport(JSON.stringify(out));
  assert.equal(back.id, 'plan-1');
  assert.deepEqual(back.strokes, out.strokes);
  assert.deepEqual(back.gone, out.gone);
  out.strokes.push({ id: 'bad', t: 0, c: 'red', w: 1, p: [1] });
  assert.equal(B.parseExport(out).strokes.length, 2);
});

test('ink-board export: rejects other files and newer versions', () => {
  assert.throws(() => B.parseExport('not json'), /Not an ink board export/);
  assert.throws(() => B.parseExport({ format: 'elaboramus', v: 1, page: {} }), /Not an ink board export/);
  assert.throws(() => B.parseExport({ format: 'ink-board', v: 2, board: {} }), /newer version/);
});

test('ink-board ids: random client ids are base36 and stroke ids join client and counter', () => {
  assert.match(B.randomId(8), /^[0-9a-z]{8}$/);
  assert.equal(B.strokeId('abcd1234', 3), 'abcd1234:3');
});
