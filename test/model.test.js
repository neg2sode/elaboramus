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

test('roundPoints: 0.01 for x and y, 0.001 for pressure clamped to 0.05..1', () => {
  assert.deepEqual(M.roundPoints([1.2345, 5.678, 0.12345, 3, 4, 0.01, 3, 4, 1.4]), [1.23, 5.68, 0.123, 3, 4, 0.05, 3, 4, 1]);
});

// ---------- stroke geometry ----------
// Winding number of point (x, y) for the shapes an outline emits, as a canvas
// nonzero fill would count them (arcs as fine polygons).
function shapes(q, round) {
  const polys = [];
  const poly = v => { const out = []; for (let i = 0; i < v.length; i += 2) out.push([v[i], v[i + 1]]); polys.push(out); };
  const arc = (x, y, r, a0, a1, from) => { const pts = from ? [from] : []; const m = Math.max(8, Math.ceil((a1 - a0) * 40)); for (let i = 0; i <= m; i++) { const a = a0 + (a1 - a0) * i / m; pts.push([x + r * Math.cos(a), y + r * Math.sin(a)]); } return pts; };
  M.outline(q, {
    band: (...v) => polys.push([0, 2, 4, 6, 8, 10].map(i => [v[i], v[i + 1]])),
    circle: (x, y, r) => polys.push(arc(x, y, r, 0, Math.PI * 2)),
    poly,
  }, round);
  return polys;
}
const area = poly => { let a = 0; for (let i = 0; i < poly.length; i++) { const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length]; a += x0 * y1 - x1 * y0; } return a / 2; };
function winding(polys, x, y) {
  let w = 0;
  for (const poly of polys) for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length];
    const side = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0);
    if (y0 <= y) { if (y1 > y && side > 0) w++; } else if (y1 <= y && side < 0) w--;
  }
  return w;
}
// Distance from (x, y) to the true ink: the union of circles along the samples.
function inkDist(q, x, y) {
  let best = Infinity;
  for (let i = 0; i + 3 < q.length; i += 3) {
    const [ax, ay, ar, bx, by, br] = q.slice(i, i + 6);
    for (let k = 0; k <= 40; k++) { const t = k / 40; best = Math.min(best, Math.hypot(x - (ax + (bx - ax) * t), y - (ay + (by - ay) * t)) - (ar + (br - ar) * t)); }
  }
  if (q.length === 3) best = Math.hypot(x - q[0], y - q[1]) - q[2];
  return best;
}

test('outline: every shape winds the same way, so one fill paints their union once', () => {
  const s = S('a:1', 1, { w: 6, p: [0, 0, 0.1, 20, 5, 0.9, 25, 30, 0.4, 0, 32, 1, 3, 3, 0.2, 40, 0, 0.6] });
  for (const round of [false, true]) {
    const polys = shapes(M.sampleStroke(s), round);
    assert.ok(polys.length > 2);
    for (const poly of polys) assert.ok(area(poly) > 0, 'positive winding');
  }
});

test('outline: covers exactly the ink, through sharp corners and changing widths', () => {
  const cases = [
    [0, 0, 0.1, 20, 5, 0.9, 25, 30, 0.4, 0, 32, 1, 3, 3, 0.2, 40, 0, 0.6],   // loops back on itself
    [0, 0, 0.5, 50, 0, 0.5, 0, 1, 0.5],                                      // hairpin
    [0, 0, 0.05, 1, 0, 1, 2, 0, 0.05, 30, 0, 1],                             // width jumps over short steps
    [10, 10, 0.7],                                                           // a dot
  ];
  for (const p of cases) {
    const s = S('a:1', 1, { w: 8, p });
    const q = M.sampleStroke(s);
    for (const mode of [false, true]) {
    const polys = shapes(q, mode);
    const b = M.bbox(s);
    let bad = 0, n = 0;
    for (let x = b[0]; x <= b[2]; x += 0.37) for (let y = b[1]; y <= b[3]; y += 0.41) {
      const d = inkDist(q, x, y);
      if (Math.abs(d) < 0.15) continue;                // on the edge: polygons approximate arcs
      n++;
      if ((winding(polys, x, y) !== 0) !== (d < 0)) bad++;
    }
    assert.ok(n > 100);
    assert.equal(bad, 0, (mode ? 'live' : 'finished') + ': points wrongly in or out for ' + p.slice(0, 6));
    }
  }
});

test('outline: random jagged and smooth strokes are covered exactly, finished and live', () => {
  let seed = 11; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 12; k++) {
    const p = []; let x = 0, y = 0, a = 0;
    for (let i = 0; i < 10; i++) {
      a += k % 2 ? (r() - 0.5) * 3 : (r() - 0.5) * 0.6;
      const step = k % 2 ? r() * 6 : 0.5 + r() * 2;
      x += Math.cos(a) * step; y += Math.sin(a) * step;
      p.push(+x.toFixed(2), +y.toFixed(2), +(0.05 + r() * 0.95).toFixed(3));
    }
    const s = S('a:1', 1, { w: 2 + r() * 8, p }), q = M.sampleStroke(s), b = M.bbox(s);
    for (const mode of [false, true]) {
      const polys = shapes(q, mode);
      let bad = 0;
      for (let X = b[0]; X <= b[2]; X += 0.53) for (let Y = b[1]; Y <= b[3]; Y += 0.59) {
        const d = inkDist(q, X, Y);
        if (Math.abs(d) >= 0.15 && (winding(polys, X, Y) !== 0) !== (d < 0)) bad++;
      }
      assert.equal(bad, 0, 'stroke ' + k + (mode ? ' live' : ' finished'));
    }
  }
});

test('area eraser: a circle across the middle leaves two pieces outside it', () => {
  const s = S('a:1', 1, { w: 2, p: [0, 0, 0.5, 100, 0, 0.5] });
  const parts = M.cutStroke(s, 50, 0, 9);               // reaches 9 + 1 = 10 either side
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], [0, 0, 0.5, 40, 0, 0.5]);
  assert.deepEqual(parts[1], [60, 0, 0.5, 100, 0, 0.5]);
  assert.equal(M.cutStroke(s, 50, 30, 9), null, 'a miss changes nothing');
  assert.deepEqual(M.cutStroke(s, 50, 0, 200), [], 'a big circle takes it all');
  assert.deepEqual(M.cutStroke(s, 0, 0, 5), [[6, 0, 0.5, 100, 0, 0.5]], 'trims an end');
});

test('area eraser: pressure is interpolated at the cut, and crumbs are dropped', () => {
  const s = S('a:1', 1, { w: 2, p: [0, 0, 0.2, 10, 0, 0.6, 20, 0, 1] });
  const parts = M.cutStroke(s, 10, 0, 4);
  assert.deepEqual(parts, [[0, 0, 0.2, 5, 0, 0.4], [15, 0, 0.8, 20, 0, 1]]);
  assert.deepEqual(M.cutStroke(s, 10, 0, 9.95), [], 'leftovers under 0.2 units go');
  assert.deepEqual(M.cutStroke(S('a:2', 1, { p: [5, 5, 0.5] }), 5, 6, 2), []);
});

test('sampleStroke: the centre line runs through the first and last points', () => {
  const s = S('a:1', 1, { p: [0, 0, 0.5, 10, 10, 0.5, 20, 0, 0.5, 30, 10, 0.5] });
  const q = M.sampleStroke(s);
  assert.deepEqual(q.slice(0, 2), [0, 0]);
  assert.deepEqual(q.slice(-3, -1), [30, 10]);
  assert.ok(M.uniform(s));
  assert.ok(!M.uniform(S('a:2', 1, { p: [0, 0, 0.5, 1, 1, 0.6] })));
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
  assert.throws(() => M.parseExport('not json'), /isn’t an Elaboramus board/);
  assert.throws(() => M.parseExport('{"format":"paper"}'), /isn’t an Elaboramus board/);
  assert.throws(() => M.parseExport({ format: 'elaboramus', v: 2, page: { id: 'k3j4h5g6f7' } }), /newer version/);
  assert.throws(() => M.parseExport({ format: 'elaboramus', v: 1, page: { id: '../x' } }), /isn’t an Elaboramus board/);
  const d = M.parseExport({ format: 'elaboramus', v: 1, page: { id: 'k3j4h5g6f7', name: '  ' },
    strokes: [S('a:1', 1), { id: 'bad', t: 1, c: 'red', w: 1, p: [1, 2, 3] }, S('a:2', 2, { p: [1, 2] })], gone: [['a:9', 5], ['x', 'y']] });
  assert.equal(d.page.name, '');
  assert.equal(M.pageName({ name: 'Untitled' }), '', 'the old default is no name');
  assert.equal(M.pageName({ name: ' Bridge study ' }), 'Bridge study');
  assert.equal(M.pageName(null), '');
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
  assert.notEqual(M.displayColor('#e0e0e0ff', light), '#e0e0e0ff', 'light grey flips on a light page');
  assert.equal(M.displayColor('#53d768ff', light), '#53d768ff', 'a bright colour stays bright on a light page');
});

test('colour flipping: the pens\' own colours have twins on a light page, opacity kept', () => {
  const light = '#f7f7f7', dark = '#1a1a1a';
  for (const c of M.loadPens()[0].cs) {
    assert.equal(M.displayColor(c, dark), c, c + ' in dark');
    assert.notEqual(M.displayColor(c, light), M.flip(c), c + ' has a chosen twin');
    assert.ok(M.contrast(M.displayColor(c, light), light) >= 1.7, c + ' shows in light');
  }
  assert.deepEqual(M.loadPens()[0].cs.slice(3).map(c => M.displayColor(c, light)), ['#fb3142ff', '#53d768ff', '#167efaff']);
  assert.equal(M.displayColor('#ffffff80', light), '#1d1d1f80');
});

test('pens: six colours and three sizes each; older settings carry over', () => {
  const three = M.loadPens();
  assert.equal(three.length, 3);
  for (const p of three) { assert.equal(p.cs.length, 6); assert.equal(p.ws.length, 3); }
  assert.notEqual(three[0].cs, three[1].cs, 'each pen has its own');
  assert.deepEqual(M.loadPens(three), three, 'saved and loaded');
  assert.deepEqual(M.loadPens(null), three);
  const old = [{ c: '#1d1d1fff', w: 2.2, pr: true }, { c: '#c26a128c', w: 9, pr: false }, { c: '#2554c7ff', w: 1.2, pr: true }];
  assert.deepEqual(M.loadPens(old), three, 'the old starting pens become the new ones');
  const own = M.loadPens([{ c: '#112233ff', w: 7.5, pr: false }])[0];
  assert.equal(own.cs[own.ci], '#112233ff', 'a colour of one\'s own is kept');
  assert.equal(own.ws[own.wi], 7.5, 'and a width');
  assert.equal(own.pr, false);
  const few = M.loadPens([{ cs: ['#112233ff', '#445566ff', '#778899ff'], ws: [1, 2, 3], ci: 2, wi: 0 }])[0];
  assert.deepEqual([few.cs.length, few.cs[few.ci], few.cs[5]], [6, '#778899ff', '#066deaff'], 'saved with three colours: three more');
  const bad = M.loadPens([{ cs: [1], ws: ['x', -1, 99], ci: 7, wi: null }])[0];
  assert.deepEqual(bad, { ...three[0], ws: [1.2, 5.2, 14] });
});

test('pens: saved before Dec 29, 2026, what was never changed follows the new start', () => {
  const W = '#ffffffff', cs = [W, '#6fd3b6ff', '#edb447ff', W, W, W], ws = [1.2, 2.2, 9], three = M.loadPens();
  const was = [{ cs, ws, ci: 0, wi: 1, pr: true }, { cs, ws, ci: 2, wi: 2, pr: false }, { cs, ws, ci: 1, wi: 0, pr: true }];
  assert.deepEqual(M.loadPens(was), three);
  const own = M.loadPens([{ cs: [W, W, W, W, '#112233ff', W], ws: [1, 3, 9], ci: 3, wi: 2, pr: true }])[0];
  assert.deepEqual([own.cs, own.ws, own.ci, own.wi], [[W, W, W, '#ce0213ff', '#112233ff', '#066deaff'], [1, 3, 9], 0, 2]);
  const kept = { ...three[0], cs: [...three[0].cs.slice(0, 5), W], ws: [1.2, 2.2, 9], ci: 5 };
  assert.deepEqual(M.loadPens([kept])[0], kept, 'white and 2.2 chosen since then stay');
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

test('lasso: a jittery line is steadied, its ends stay where the pointer was', () => {
  const pts = [], at = [];
  for (let i = 0; i < 60; i++) { pts.push(i * 5, i * 8 + (i % 2 ? 3 : -3)); at.push(i * 16); }
  const out = M.steady(pts, at);
  assert.equal(out.length, pts.length);
  assert.deepEqual(out.slice(0, 2), pts.slice(0, 2));
  assert.deepEqual(out.slice(-2), pts.slice(-2));
  for (let i = 8; i < 52; i++) assert.ok(Math.abs(out[i * 2 + 1] - i * 8) < 0.6, 'jitter gone at ' + i);
  assert.deepEqual(M.steady([1, 2], [0]), [1, 2]);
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

test('predict: follows a fast circle instead of shooting off along a tangent', () => {
  // A pen going round a circle of radius 50 px, four times a second, at 240 Hz.
  const R = 50, w = 2 * Math.PI * 4 / 1000;
  const at = t => ({ x: R * Math.cos(w * t), y: R * Math.sin(w * t), t });
  const hist = [];
  for (let t = 0; t <= 24; t += 4) hist.push(at(t));
  const ps = M.predict(hist, 24, 40);
  assert.ok(ps.length >= 4);
  for (let i = 0; i < ps.length; i += 2) {
    assert.ok(Math.abs(Math.hypot(ps[i], ps[i + 1]) - R) < 1.5, 'stays on the circle: ' + Math.hypot(ps[i], ps[i + 1]));
  }
  // Ahead of the pen along the circle, never more than MAX_TURN round it.
  const end = Math.atan2(ps[ps.length - 1], ps[ps.length - 2]);
  assert.ok(end > w * 24 && end - w * 24 <= 0.81);
});

test('predict: straight lines stay straight, capped in length; still pen predicts nothing', () => {
  const hist = [0, 4, 8, 12, 16, 20, 24].map(t => ({ x: t * 3, y: 0, t }));
  const ps = M.predict(hist, 24, 40);
  for (let i = 1; i < ps.length; i += 2) assert.ok(Math.abs(ps[i]) < 1e-9);
  assert.ok(Math.abs(ps[ps.length - 2] - (72 + 40)) < 1e-6);
  assert.deepEqual(M.predict([0, 4, 8, 12].map(t => ({ x: 5, y: 5, t })), 24, 40), []);
  assert.deepEqual(M.predict([{ x: 0, y: 0, t: 0 }, { x: 1, y: 0, t: 4 }], 24, 40), []);
});

test('limitPressure: width grows only as the pen travels, and narrows faster', () => {
  // Standing still, pressing harder changes nothing.
  assert.equal(M.limitPressure(0.4, 1, 0, 9), 0.4);
  // A broad pen: the edge widens at most 0.1 of the distance (r = w(0.3 + 1.4 pr)/2).
  const w = 9, L = 2, pr = M.limitPressure(0.4, 1, L, w);
  assert.ok(Math.abs((M.widthAt({ w }, pr) - M.widthAt({ w }, 0.4)) / 2 - 0.1 * L) < 1e-9);
  assert.ok(M.limitPressure(0.4, 0, L, w) < 0.4 - (pr - 0.4) * 2);
  // Thin pens take as much hand travel per pressure step as a 6 px run, more when zoomed out.
  assert.equal(M.limitPressure(0.4, 1, 6, 1.2), M.limitPressure(0.4, 1, 6, 2.2));
  assert.ok(Math.abs(M.limitPressure(0.4, 1, 6, 1.2) - 0.5) < 1e-9);
  assert.ok(Math.abs(M.limitPressure(0.4, 1, 3, 1.2, 0.5) - 0.5) < 1e-9);
  // Small changes over a long move pass through.
  assert.equal(M.limitPressure(0.4, 0.45, 50, 4), 0.45);
});

test('settleEnd: the end may narrow but never widen; the rest is untouched', () => {
  const p = [];
  for (let i = 0; i <= 40; i++) p.push(i, 0, i < 30 ? 0.4 : 0.4 + 0.02 * (i - 29));
  p[35 * 3 + 2] = 0.3;                                   // a dip, then rising again
  const q = M.settleEnd(p.slice(), 16);
  for (let i = 0; i <= 24; i++) assert.equal(q[i * 3 + 2], p[i * 3 + 2]);
  for (let i = 25; i <= 40; i++) assert.ok(q[i * 3 + 2] <= q[i * 3 - 1]);
  assert.equal(q[34 * 3 + 2], 0.4);
  assert.equal(q[40 * 3 + 2], 0.3);
  // A short stroke settles only its second half; tiny strokes are left alone.
  const s = M.settleEnd([0, 0, 0.2, 2, 0, 0.5, 4, 0, 0.6, 6, 0, 0.8], 16);
  assert.deepEqual(s.filter((v, i) => i % 3 === 2), [0.2, 0.5, 0.5, 0.5]);
  assert.deepEqual(M.settleEnd([0, 0, 0.2, 1, 0, 0.9], 16), [0, 0, 0.2, 1, 0, 0.9]);
});

test('clusters: a word shares an outline, writing further apart gets its own', () => {
  const letter = (x, y, k = 1) => ({ w: 2, p: [x, y, .5, x + 6 * k, y + 20 * k, .5, x + 12 * k, y, .5] });
  const line = (x, y, n) => Array.from({ length: n }, (_, i) => letter(x + i * 18, y));
  const heading = [...line(100, 100, 4), ...line(200, 100, 5)];     // two words, 34 apart
  const note = line(120, 400, 6);
  const all = [...heading, ...note], loops = M.clusters(all, 10);
  assert.equal(loops.length, 2);
  // Every point of the ink is inside exactly one outline, with room around it.
  for (const s of all) for (let i = 0; i < s.p.length; i += 3) {
    for (const [dx, dy] of [[0, 0], [5, 0], [-5, 0], [0, 5], [0, -5]]) {
      assert.equal(loops.filter(l => M.inPolygon(s.p[i] + dx, s.p[i + 1] + dy, l)).length, 1);
    }
  }
  assert.ok(loops.every(l => !M.inPolygon(200, 260, l)), 'the space between is outside');
  assert.equal(M.clusters([{ w: 2, p: [500, 500, .5] }], 10).length, 1, 'a dot');
  assert.deepEqual(M.clusters([], 10), []);
  // A ring is outlined once: the hole inside it is not an outline.
  const ring = []; for (let a = 0; a <= 64; a++) ring.push(500 + 200 * Math.cos(a / 32 * Math.PI), 500 + 200 * Math.sin(a / 32 * Math.PI), .5);
  assert.equal(M.clusters([{ w: 2, p: ring }], 10).length, 1);
  // A large title keeps its words together, also beside plenty of small notes.
  const title = [0, 50, 100, 195, 245].map(x => letter(100 + x, 100, 3));
  assert.equal(M.clusters([...title, ...line(100, 400, 30)], 10).length, 2);
  // Paragraph lines belong together.
  assert.equal(M.clusters([...line(100, 100, 8), ...line(100, 136, 8)], 10).length, 1);
});

// A pen as Safari gives it: a position with a little noise every `step` ms, and
// `sub` samples on the straight line from each to the next.
function samples(at, ms, step, sub, noise, seed = 1) {
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => noise * Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
  const out = [];
  let a = null;
  for (let t = 0; t <= ms; t += step) {
    const [x, y] = at(t), b = { x: x + gauss(), y: y + gauss() };
    if (!a) out.push({ ...b, pr: 0.5, t });
    else for (let i = 1; i <= sub; i++) out.push({ x: a.x + (b.x - a.x) * i / sub, y: a.y + (b.y - a.y) * i / sub, pr: 0.5, t: t - step + step * i / sub });
    a = b;
  }
  return out;
}
function traced(l, reach) {
  const tr = M.trace({ reach, tauMs: 15, unit: 1, w: 2, pressure: true });
  for (const q of l) tr.add(q);
  tr.end();
  return tr;
}
// What strokes were made of until Dec 26, 2026: the mean of the last 20 ms
// (10 for a finger), samples counted as at least 4 ms apart. The owner's
// standard for smoothness.
function meant(l, ms) {
  const buf = [], p = [];
  let t = -Infinity;
  for (const q of l) {
    t = Math.max(q.t, t + 4); buf.push({ x: q.x, y: q.y, t });
    while (buf.length > 1 && t - buf[0].t > ms) buf.shift();
    const x = buf.reduce((s, b) => s + b.x, 0) / buf.length, y = buf.reduce((s, b) => s + b.y, 0) / buf.length, n = p.length;
    if (!n || Math.hypot(x - p[n - 3], y - p[n - 2]) >= 1) p.push(x, y, 0.5);
  }
  return p;
}
// How far a line is from the true path (rms, px), and how much it trembles: its
// direction against the path's, slow drifts left out (rms, degrees).
function judge(p, at, ms) {
  const q = M.sampleStroke({ p, w: 2 }), line = [], off = [], turn = [];
  for (let i = 0; i < q.length; i += 3) { const l = line[line.length - 1]; if (!l || Math.hypot(q[i] - l[0], q[i + 1] - l[1]) >= 0.7) line.push([q[i], q[i + 1]]); }
  let j = 0;
  for (let i = 1; i < line.length - 1; i++) {
    let best = Infinity, bj = j;
    for (let k = Math.max(0, j - 10); k < Math.min(ms * 2, j + 90); k++) { const [x, y] = at(k / 2), d = Math.hypot(x - line[i][0], y - line[i][1]); if (d < best) { best = d; bj = k; } }
    j = bj;
    if (j < 80 || j > ms * 2 - 120) continue;
    const a = at(j / 2 - 0.5), b = at(j / 2 + 0.5), d = Math.atan2(line[i + 1][1] - line[i - 1][1], line[i + 1][0] - line[i - 1][0]) - Math.atan2(b[1] - a[1], b[0] - a[0]);
    off.push(best); turn.push(Math.atan2(Math.sin(d), Math.cos(d)) * 180 / Math.PI);
  }
  const rms = l => Math.sqrt(l.reduce((s, v) => s + v * v, 0) / l.length);
  return { off: rms(off), tremble: rms(turn.map((v, i) => { const l = turn.slice(Math.max(0, i - 5), i + 6); return v - l.reduce((s, x) => s + x, 0) / l.length; })) };
}
const hands = {
  slow: t => [0.06 * t + 6 * Math.cos(0.008 * t), -8 * Math.sin(0.008 * t)],
  normal: t => [0.08 * t + 7 * Math.cos(0.022 * t), -10 * Math.sin(0.022 * t)],
  fast: t => [0.13 * t + 9 * Math.cos(0.045 * t), -12 * Math.sin(0.045 * t)],
  tall: t => [0.1 * t + 6 * Math.cos(0.044 * t), -28 * Math.sin(0.044 * t)],
};

test('trace: never less smooth than the mean it replaced, and closer to the pen when it writes fast', () => {
  for (const [name, step, sub, reach, ms] of [['Pencil, 480 a second', 8.333, 4, 28, 20], ['Pencil, 240 a second', 8.333, 2, 28, 20], ['finger, 120 a second', 8.333, 1, 36, 10]]) {
    for (const noise of [0.06, 0.15, 0.3]) for (const [hand, at] of Object.entries(hands)) {
      const sum = { a: 0, b: 0, x: 0, y: 0 };
      for (let k = 1; k <= 8; k++) {
        const l = samples(at, 900, step, sub, noise, 1000 * k + 7), now = judge(traced(l, reach).p, at, 900), was = judge(meant(l, ms), at, 900);
        sum.a += now.tremble / 8; sum.b += was.tremble / 8; sum.x += now.off / 8; sum.y += was.off / 8;
      }
      const what = `${name}, noise ${noise}, ${hand}: trembles ${sum.a.toFixed(2)}, was ${sum.b.toFixed(2)}; off ${sum.x.toFixed(2)}, was ${sum.y.toFixed(2)}`;
      assert.ok(sum.a <= sum.b * 1.02, what);
      if (hand === 'fast' || hand === 'tall') assert.ok(sum.x < sum.y * 0.9, what);
    }
  }
});

test('spread: samples that share a timestamp are taken evenly, and the line stays as smooth', () => {
  assert.deepEqual(M.spread([10, 10, 10, 10], 2), [4, 6, 8, 10]);
  assert.deepEqual(M.spread([4, 4, 8, 8], 0), [2, 4, 6, 8]);
  assert.deepEqual(M.spread([3, 5, 9], 1), [3, 5, 9]);
  assert.deepEqual(M.spread([500, 500], 2), [490, 500]);                     // after a rest
  assert.deepEqual(M.spread([5], 5), [5]);
  for (const size of [2, 4, 8]) {
    const l = samples(hands.fast, 900, 8.333, 4, 0.1), even = judge(traced(l, 28).p, hands.fast, 900).tremble;
    let last = 0;
    for (let i = 1; i < l.length; i += size) {
      const batch = l.slice(i, i + size), at = M.spread(batch.map(() => batch[batch.length - 1].t), last);
      batch.forEach((q, k) => { q.t = at[k]; });
      last = at[at.length - 1];
    }
    assert.ok(judge(traced(l, 28).p, hands.fast, 900).tremble < even * 1.05 + 0.01, size + ' at a time');
  }
});

// The Pencil's own samples of a quick circle whose start came out folded
// (iPad, Dec 28, 2026), from the dots `?debug` draws; about 4.1 ms apart.
const quickCircle = [
  401.8, 736.8, 396.2, 730.8, 390.8, 725.8, 385.2, 721.2, 379.8, 718.2, 373.2, 715.8, 366.8, 714.8, 358.2, 714.8,
  348.8, 716.8, 340.8, 719.8, 330.8, 725.8, 321.8, 732.8, 313.2, 741.2, 303.8, 752.2, 296.2, 763.8, 290.8, 774.2,
  284.8, 788.8, 280.8, 802.2, 278.2, 815.8, 277.8, 829.2, 278.8, 841.8, 281.8, 852.2, 286.8, 862.2, 294.2, 870.8,
  302.8, 876.8, 313.8, 880.8, 327.2, 881.8, 339.2, 880.8, 356.2, 875.8, 373.2, 869.2, 390.2, 860.2, 408.2, 849.2,
  425.8, 836.8, 443.8, 822.8, 460.2, 808.2, 475.8, 793.8, 489.2, 779.8, 500.2, 767.2, 508.2, 756.8, 512.8, 748.2,
  514.8, 741.8, 515.2, 736.2, 513.2, 731.8, 507.8, 728.2, 500.2, 726.2, 490.8, 726.2, 478.8, 727.8, 465.2, 732.2,
  451.2, 738.8, 437.2, 746.8, 423.2, 756.8, 409.2, 767.2, 395.8, 778.8, 383.2, 790.2, 372.2, 801.8, 362.8, 813.2,
  354.8, 823.8, 349.2, 832.8, 345.2, 841.8, 343.2, 848.8, 343.2, 855.2, 343.8, 859.8,
];
const circle = Array.from({ length: quickCircle.length / 2 }, (_, i) => ({ x: quickCircle[2 * i], y: quickCircle[2 * i + 1], pr: 0.3, t: 4.1 * i }));
const unrepeat = evs => { const u = M.unrepeated(evs[0][0]); return [evs[0][0], ...evs.slice(1).flatMap(l => u.add(l))]; };
const inEvents = (l, n) => { const out = []; for (let i = 0; i < l.length; i += n) out.push(l.slice(i, i + n)); return out; };

test('unrepeated: samples delivered twice are drawn once, however they are split up', () => {
  const plain = traced(circle, 28).p;
  for (const size of [1, 2, 3, 5]) for (const from of [0, 1, 4]) for (const to of [8, 12, 16, 24]) for (const stamp of ['own', 'new']) {
    const again = circle.slice(from, to).map((q, i) => (stamp === 'own' ? q : { ...q, t: circle[to - 1].t + 0.1 * (i + 1) }));
    const what = `${from} to ${to} again, ${size} at a time, ${stamp} times`;
    const apart = [[circle[0]], ...inEvents(circle.slice(1, to), 2), ...inEvents(again, size), ...inEvents(circle.slice(to), 2)];
    const joined = [[circle[0]], ...inEvents(circle.slice(1, to), 2), ...inEvents([...again, ...circle.slice(to)], size)];
    for (const evs of [apart, joined]) {
      const l = unrepeat(evs);
      assert.deepEqual(l, circle, what);
      assert.deepEqual(traced(l, 28).p, plain, what);
    }
  }
});

test('unrepeated: a pen that comes back over its own line, or rests, keeps its samples', () => {
  const l = [];
  for (let i = 0; i <= 30; i++) l.push({ x: 50, y: 100 + 2 * i, t: 4 * i });           // down, and up the same way
  for (let i = 1; i <= 30; i++) l.push({ x: 50, y: 160 - 2 * i, t: 120 + 4 * i });
  for (let i = 1; i <= 5; i++) l.push({ x: 50, y: 100, t: 240 + 4 * i });              // held still
  assert.equal(unrepeat([[l[0]], ...inEvents(l.slice(1), 2)]).length, l.length);
  assert.equal(unrepeat([[circle[0]], ...inEvents(circle.slice(1), 2)]).length, circle.length);
});

test('trace: starts and ends where the pen did, and the ink ahead of it reaches the pen and hardly moves later', () => {
  for (const at of Object.values(hands)) {
    const l = samples(at, 700, 8.333, 4, 0.06), tr = M.trace({ reach: 28, tauMs: 15, unit: 1, w: 2, pressure: true }), seen = [];
    l.forEach((q, i) => {
      tr.add(q);
      if (i < 30) return;
      const a = tr.ahead(), n = a.length;
      assert.ok(Math.hypot(a[n - 3] - q.x, a[n - 2] - q.y) < 0.6, 'reaches the pen');
      if (i < l.length - 30) for (let k = 0; k < n; k += 3) seen.push([a[k], a[k + 1]]);
    });
    tr.end();
    const p = tr.p, n = p.length, last = l[l.length - 1], q = M.sampleStroke({ p, w: 2 });
    assert.equal(tr.ts.length * 3, n);
    assert.deepEqual([p[0], p[1]], [l[0].x, l[0].y]);
    assert.ok(Math.hypot(p[n - 3] - last.x, p[n - 2] - last.y) < 0.6);
    for (const [x, y] of seen) {
      let d = Infinity;
      for (let i = 3; i < q.length; i += 3) d = Math.min(d, M.segDist(x, y, q[i - 3], q[i - 2], q[i], q[i + 1]));
      assert.ok(d < 0.8, 'moved by ' + d.toFixed(2));
    }
  }
});

test('tip: a pen about to lift is not drawn on past its end, one that goes on is', () => {
  const h = f => [0, 4, 8, 12, 16, 20, 24].map(t => ({ t, pr: f(t) }));
  assert.equal(M.liftIn(h(() => 0.4)), Infinity);
  assert.equal(M.liftIn(h(t => 0.1 + t / 100)), Infinity);
  assert.ok(M.liftIn(h(t => 0.4 + 0.02 * Math.sin(t))) > 100, 'a tremble in pressure changes nothing');
  assert.ok(Math.abs(M.liftIn(h(t => 0.4 - t * 0.4 / 30)) - 6) < 0.01, 'gone in 6 ms');
  assert.equal(M.liftIn(h(t => (t < 24 ? 0.4 : 0))), 0);
  assert.equal(M.liftIn([{ t: 0, pr: 0.3 }]), Infinity);
  const p = [0, 0, 10, 0, 10, 10];
  assert.deepEqual(M.shorten(p, Infinity), p);
  assert.deepEqual(M.shorten(p, 0), [0, 0]);
  assert.deepEqual(M.shorten(p, 0.75), [0, 0, 10, 0, 10, 5]);
});

// The width at the pen while writing, against the width kept there in the end.
test('trace: the ink at the pen has nearly its final width at once, not when it settles', () => {
  for (const w of [2, 5.2]) for (const at of Object.values(hands)) {
    const l = samples(at, 300, 8.333, 4, 0.06).map(q => ({ ...q, pr: Math.max(0.05, 0.5 * (1 - Math.exp(-q.t / 20))) }));
    const tr = M.trace({ reach: 28, tauMs: 15, unit: 1, w, pressure: true });
    const seen = l.map(q => { tr.add(q); const a = tr.ahead(); return { t: q.t, now: a.length ? a[a.length - 1] : tr.p[tr.p.length - 1], settled: tr.p[tr.p.length - 1] }; });
    tr.end();
    let off = 0, was = 0, n = 0;
    for (const s of seen) {
      if (s.t < 8 || s.t > 150) continue;
      let k = 0; while (k < tr.ts.length - 1 && tr.ts[k] < s.t) k++;
      const kept = tr.p[k * 3 + 2];
      off += Math.abs(s.now - kept); was += Math.abs(s.settled - kept); n++;
      assert.ok(s.now < kept + 0.08, 'not fatter than it ends up');
    }
    assert.ok(off < was * 0.5, `off by ${(off / n).toFixed(3)}, at the settled width ${(was / n).toFixed(3)}`);
  }
  const flat = M.trace({ reach: 28, tauMs: 15, unit: 1, w: 2, pressure: false });
  for (let i = 0; i < 40; i++) { flat.add({ x: 3 * i, y: 0, pr: i / 40, t: 4 * i }); assert.ok(flat.ahead().every((v, k) => k % 3 !== 2 || v === 0.5)); }
});

test('trace: a tap is a dot; without pressure the width never changes; a jump in pressure comes gently', () => {
  const o = { reach: 28, tauMs: 15, unit: 1, w: 2, pressure: true };
  const dot = M.trace(o);
  dot.add({ x: 5, y: 6, pr: 0.4, t: 0 });
  dot.end();
  assert.deepEqual(dot.p, [5, 6, 0.4]);
  const flat = M.trace({ ...o, pressure: false });
  for (let i = 0; i < 40; i++) flat.add({ x: 3 * i, y: i * i / 9, pr: i / 40, t: 4 * i });
  flat.end();
  assert.ok(M.uniform({ p: flat.p, w: 2 }));
  const push = M.trace(o);
  for (let i = 0; i < 80; i++) push.add({ x: 2 * i, y: 0, pr: i < 40 ? 0.2 : 0.8, t: 4 * i });
  push.end();
  const pr = push.p.filter((v, i) => i % 3 === 2);
  pr.forEach((v, i) => assert.ok(!i || (v >= pr[i - 1] - 1e-9 && v - pr[i - 1] < 0.1), 'pressure steps: ' + v));
  assert.ok(pr[pr.length - 1] > 0.75);
});

test('morph: starts at one outline, ends at the other, and moves steadily between, dents and all', () => {
  const circle = (cx, cy, r) => { const l = []; for (let i = 0; i < 120; i++) l.push(cx + r * Math.cos(i / 120 * 6.2832), cy + r * Math.sin(i / 120 * 6.2832)); return l; };
  const area = ls => ls.reduce((s, l) => { let a = 0; for (let i = 0, j = l.length - 2; i < l.length; j = i, i += 2) a += l[j] * l[i + 1] - l[i] * l[j + 1]; return s + Math.abs(a) / 2; }, 0);
  const u = [150, 150, 250, 150, 250, 250, 220, 250, 220, 180, 180, 180, 180, 250, 150, 250];       // a deep dent
  const far = (ls, ms) => Math.max(...ls.flatMap(l => { const o = []; for (let i = 0; i < l.length; i += 2) o.push(Math.min(...ms.map(m => { let d = Infinity; for (let j = 0, k = m.length - 2; j < m.length; k = j, j += 2) d = Math.min(d, Math.hypot(l[i] - m[j], l[i + 1] - m[j + 1]), M.segDist(l[i], l[i + 1], m[k], m[k + 1], m[j], m[j + 1])); return d; }))); return o; }));
  const lasso = circle(200, 200, 110);
  for (const to of [[u], [circle(150, 200, 20), circle(250, 200, 25)]]) {
    const way = M.morph([lasso], to);
    assert.equal(way(0).length, 1);
    assert.ok(far(way(0), [lasso]) < 1, 'starts at the lasso');
    assert.equal(way(1).length, to.length);
    assert.ok(far(way(1), to) < 2, 'ends at the outline: ' + far(way(1), to));
    // Between two frames no part of the edge travels much further than its share.
    let was = way(0), a = area(was);
    for (let e = 0.05; e <= 1.0001; e += 0.05) {
      const now = way(Math.min(1, e)), b = area(now);
      assert.ok(b < a + 1, 'only ever closes in');
      assert.ok(a - b < area([lasso]) * 0.2, 'no leaps');
      was = now; a = b;
    }
  }
  // A lasso that crosses itself (its ends overlap) leaves no hole.
  for (const n of [10, 30, 60]) {
    const way = M.morph([[...lasso, ...circle(200, 200, 100).slice(0, n * 2)]], [u]);
    for (const e of [0, 0.02, 0.1, 0.3, 0.6]) assert.equal(way(e).length, 1, `${n} points over, at ${e}`);
  }
});

// ---------- scribble to erase ----------
// A hand-like path through corners: points every 4 units, with a little wobble.
let wob = 0;
const path = (corners, amp = 0.8) => {
  const p = [];
  for (let i = 1; i < corners.length; i++) {
    const [ax, ay] = corners[i - 1], [bx, by] = corners[i], n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / 4));
    for (let k = i > 1 ? 1 : 0; k <= n; k++) { wob += 1.7; p.push(ax + (bx - ax) * k / n + amp * Math.sin(wob), ay + (by - ay) * k / n + amp * Math.cos(wob * 1.3), 0.5); }
  }
  return p;
};
let sid = 0;
const ink = (corners, amp) => ({ id: 'x:' + (++sid), t: 1, c: '#1d1d1fff', w: 2.2, p: path(corners, amp) });
const curve = (f, a, b, n = 60) => Array.from({ length: n + 1 }, (_, i) => f(a + (b - a) * i / n));
const ring = (x, y, r, ry = r) => ink(curve(t => [x + r * Math.cos(t), y + ry * Math.sin(t)], 0, 6.3), 0.3);
// Up and down between y0 and y1 while going from x0 to x1; or side to side.
const updown = (x0, x1, y0, y1, n) => path(Array.from({ length: n + 1 }, (_, i) => [x0 + (x1 - x0) * i / n, i % 2 ? y1 : y0]));
const sideways = (x0, x1, y0, y1, n) => path(Array.from({ length: n + 1 }, (_, i) => [i % 2 ? x1 : x0, y0 + (y1 - y0) * i / n]));
// "hello"-like writing at (x, y): stems, bowls and a dot, 100 wide and 40 tall.
const word = (x, y) => [ink([[x, y], [x, y + 40]]), ink(curve(t => [x + 10 - 10 * Math.cos(t), y + 30 - 10 * Math.sin(t)], 0, 3.1)), ring(x + 38, y + 30, 10),
  ink([[x + 60, y], [x + 60, y + 40]]), { id: 'x:' + (++sid), t: 1, c: '#000000ff', w: 2.2, p: [x + 75, y + 12, 0.5] }, ink([[x + 75, y + 20], [x + 75, y + 40]]), ring(x + 95, y + 30, 9)];
const times = (p, ms) => Array.from({ length: p.length / 3 }, (_, i) => ms * i / (p.length / 3 - 1));
const rub = (p, strokes, ms = 700, unit = 1) => M.scribbled(p, strokes, unit, times(p, ms)).sort();
const ids = l => l.map(s => s.id).sort();

test('scribble: a zigzag over a word takes the whole word, whichever way it swings, and nothing beside it', () => {
  const w = word(100, 100), others = [...word(100, 170), ...word(260, 100), ...word(100, 30)];
  assert.deepEqual(rub(updown(92, 212, 96, 146, 14), [...w, ...others]), ids(w));
  assert.deepEqual(rub(sideways(90, 214, 102, 140, 7), [...w, ...others]), ids(w));
  // slanted, as a hand does it
  const slant = path(Array.from({ length: 15 }, (_, i) => [90 + i * 8 + (i % 2 ? -8 : 14), i % 2 ? 148 : 94]));
  assert.deepEqual(rub(slant, [...w, ...others]), ids(w));
});

test('scribble: one letter, a dot, a short line; and the same when zoomed out', () => {
  const o = ring(100, 100, 9), line = ink([[80, 200], [120, 200]]);
  assert.deepEqual(rub(updown(85, 115, 84, 116, 7), [o, line], 280), [o.id]);
  assert.deepEqual(rub(updown(76, 124, 186, 214, 8), [o, line], 280), [line.id]);
  const w = word(100, 100);
  assert.deepEqual(rub(updown(92, 212, 96, 146, 14), w, 350, 2), ids(w));
});

test('scribble: only faster than anyone writes', () => {
  // Joined-up zigzag letters, tall ones 50 px (1 cm), over what was just written.
  const w = word(100, 100), p = updown(92, 212, 96, 146, 14);
  assert.deepEqual(rub(p, w, 1700), [], '8 strokes a second, in a great hurry');
  assert.deepEqual(rub(p, w, 1400), []);
  assert.deepEqual(rub(p, w, 800), ids(w));
  // Zoomed in, the same hand covers less of the page: the same answer.
  const small = p.map((v, i) => (i % 3 === 2 ? v : v / 3)), sw = w.map(s => ({ ...s, b: null, p: s.p.map((v, i) => (i % 3 === 2 ? v : v / 3)) }));
  assert.deepEqual(rub(small, sw, 800, 1 / 3), ids(w));
  assert.deepEqual(rub(small, sw, 1700, 1 / 3), []);
});

test('scribble: writing is never one, even on top of other ink', () => {
  const w = word(100, 100);
  assert.deepEqual(rub(path([[205, 100], [220, 140], [235, 100], [250, 140], [265, 100]]), w), []);                      // w, next to it
  assert.deepEqual(rub(path([[95, 100], [120, 140], [140, 100]]), w), []);                                             // v
  assert.deepEqual(rub(updown(90, 210, 105, 135, 6), w), []);                                                          // a wide wave
  assert.deepEqual(rub(updown(92, 212, 96, 146, 14), w, 9000), []);                                                    // slowly
});

test('scribble: shading stays', () => {
  const box = ink([[100, 100], [200, 100], [200, 180], [100, 180], [100, 100]]), label = ring(150, 140, 10);
  assert.deepEqual(rub(updown(104, 196, 103, 177, 20), [box, label]), []);          // inside an outline, over its label
  assert.deepEqual(rub(updown(104, 196, 103, 177, 20), [box]), []);
  const arc = ink(curve(t => [100 + t * 40, 180 - 70 * Math.sin(t)], 0, 3.14)), axis = ink([[80, 180], [250, 180]]);
  const under = path(Array.from({ length: 21 }, (_, i) => { const t = 0.3 + i * 0.125; return [100 + t * 40, i % 2 ? 178 : 183 - 70 * Math.sin(t)]; }));
  assert.deepEqual(rub(under, [arc, axis]), []);                                    // under a curve
  const first = { id: 'x:first', t: 1, c: '#1d1d1fff', w: 2.2, p: updown(300, 400, 100, 160, 20) };
  assert.deepEqual(rub(sideways(300, 400, 100, 160, 14), [first]), []);              // across earlier shading
});

test('scribble: a quick wave along an axis, and going over a line to make it bolder, stay', () => {
  const axis = ink([[60, 140], [320, 140]]);
  assert.deepEqual(rub(updown(100, 280, 105, 175, 16), [axis]), []);
  const line = ink([[100, 100], [200, 100]]);
  assert.deepEqual(rub(sideways(100, 200, 99, 101, 8), [line]), []);
});

test('scribble: a long stroke it only covers part of stays', () => {
  const long = ink([[100, 170], [600, 170]]), w = word(100, 100);
  assert.deepEqual(rub(updown(92, 212, 96, 146, 14), [...w, long]), ids(w));
  assert.deepEqual(rub(updown(300, 360, 150, 215, 8), [ink(curve(t => [100 + t, 180 + 0.0005 * t * t], 0, 500))]), []);
});

test('scribble: resting at the end, to look at the hint, does not call it off', () => {
  const w = word(100, 100), p = updown(92, 212, 96, 146, 14), t = times(p, 700), n = p.length;
  for (let i = 0; i < 200; i++) { p.push(p[n - 3] + Math.sin(i), p[n - 2] + Math.cos(i), 0.5); t.push(700 + i * 20); }
  assert.deepEqual(M.scribbled(p, w, 1, t).sort(), ids(w));
});

test('scribble: the hint never shows part way through shading or a wave, and only grows over a word', () => {
  const part = (p, strokes, ms) => {
    const t = times(p, ms), out = [];
    for (let n = 6; n <= p.length / 3; n += 2) out.push(M.scribbled(p.slice(0, n * 3), strokes, 1, t).length);
    return out;
  };
  const box = ink([[100, 100], [200, 100], [200, 180], [100, 180], [100, 100]]);
  assert.equal(Math.max(...part(updown(104, 196, 103, 177, 20), [box, ring(150, 140, 10)], 1500)), 0);
  assert.equal(Math.max(...part(updown(100, 280, 105, 175, 16), [ink([[60, 140], [320, 140]])], 1000)), 0);
  const seen = part(updown(92, 212, 96, 146, 14), word(100, 100), 700);
  assert.equal(seen[seen.length - 1], 7);
  seen.forEach((n, i) => assert.ok(!i || n >= seen[i - 1] - 1, 'flickers: ' + seen));
});

test('scribble: a quick, rough one is enough', () => {
  const w = word(100, 100), after = word(230, 100), all = [...w, ...after];
  assert.deepEqual(rub(updown(96, 208, 98, 142, 6).slice(0, -30), [...w], 350), ids(w));                                    // few, wide swings
  assert.deepEqual(rub(sideways(92, 212, 108, 138, 4), all, 450), ids(w));                                                // back and forth twice
  assert.deepEqual(rub(path(curve(t => [98 + t * 5 + 9 * Math.cos(t), 120 + 24 * Math.sin(t)], 0, 22, 120)), all, 450), ids(w)); // loops
  assert.deepEqual(rub(sideways(92, 212, 118, 140, 5), all, 600), ids(w));                                                // the lower half
});

test('scribble: only strokes it may take go, and the others still show it is shading', () => {
  const w = word(100, 100), old = new Set([w[0].id, w[2].id]);
  assert.deepEqual(M.scribbled(updown(92, 212, 96, 146, 14), w, 1, times(updown(92, 212, 96, 146, 14), 700), id => !old.has(id)).sort(), ids(w.filter(s => !old.has(s.id))));
  const box = ink([[100, 100], [200, 100], [200, 180], [100, 180], [100, 100]]), label = ring(150, 140, 10), p = updown(104, 196, 103, 177, 20);
  assert.deepEqual(M.scribbled(p, [box, label], 1, times(p, 900), id => id === label.id), []);
});

test('scribble: a graph over axes drawn in one stroke stays', () => {
  const axes = ink([[80, 60], [80, 140], [320, 140]]);
  assert.deepEqual(rub(updown(90, 300, 100, 180, 8), [axes]), []);
});

test('scribble: writing on, letter after letter, never takes the letters before', () => {
  // Zigzag letters set tight against, and a little into, an o, an l and a dot.
  for (const gap of [4, 0, -3]) for (const [n, wide] of [[4, 28], [6, 40], [8, 50]]) {
    const o = ring(100, 120, 10), l = ink([[80, 90], [80, 130]]), dot = { id: 'x:dot', t: 1, c: '#000000ff', w: 2.2, p: [108, 104, 0.5] };
    const letters = updown(110 + gap, 110 + gap + wide, 110, 130, n);
    assert.deepEqual(rub(letters, [o, l, dot], 500), [], `gap ${gap}, ${n} swings`);
  }
  // = then a slash, a hat over a wide letter, a line under a word
  const w = word(100, 100);
  assert.deepEqual(rub(path([[95, 146], [212, 146]]), w), []);
  assert.deepEqual(rub(updown(95, 212, 145, 157, 16), w), []);                       // a wavy underline
});

// ---------- the two-finger tap ----------
test('two-finger tap: lands together, stays put, lifts soon', () => {
  const tap = (f) => { const t = M.twoTap(); return f(t); };
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 40), t.lifted(1, 200) || t.lifted(2, 230))), true);
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.lifted(1, 100))), false, 'one finger');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 40), t.landed(3, 90, 0, 50), t.lifted(1, 90) || t.lifted(2, 95) || t.lifted(3, 99))), false, 'three fingers');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 40), t.moved(2, 60, 12), t.lifted(1, 90) || t.lifted(2, 95))), false, 'a scroll');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 40), t.lifted(1, 90) || t.lifted(2, 600))), false, 'held');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 300), t.lifted(1, 350) || t.lifted(2, 360))), false, 'one after the other');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0), t.landed(2, 60, 0, 40), t.lifted(1, 90, true) || t.lifted(2, 95))), false, 'cancelled');
  assert.equal(tap(t => (t.landed(1, 0, 0, 0, true), t.landed(2, 60, 0, 40, true), t.lifted(1, 90) || t.lifted(2, 300))), false, 'a palm by the Pencil');
});

test('two-finger tap: a resting palm does not spoil it', () => {
  const t = M.twoTap();
  t.landed(9, 0, 0, 0);
  t.landed(1, 500, 0, 900); t.landed(2, 560, 0, 920);
  assert.equal(t.lifted(1, 1000) || t.lifted(2, 1010), true);
});

test('two-finger tap: every one of a quick run counts, though they overlap', () => {
  const t = M.twoTap();
  let id = 0, n = 0, left = null;
  for (let k = 0; k < 12; k++) {
    const at = k * 150, a = ++id, b = ++id;
    if (t.landed(a, 0, 0, at)) n++;
    if (left && t.lifted(left, at + 10)) n++;       // the tap before's last finger lifts late
    if (t.landed(b, 60, 0, at + 20)) n++;
    if (t.lifted(a, at + 90)) n++;
    left = b;
  }
  if (t.lifted(left, 12 * 150)) n++;
  assert.equal(n, 12);
});
