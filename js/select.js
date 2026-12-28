/* Elaboramus selection: the lasso, moving a selection, Add space, the
   per-device clipboard (kept with the device's settings, so it works across
   pages, tabs and reloads), and Copy, Duplicate, Colour, Delete, Paste and Select
   all. Every change goes through Elab.page.edit, so each one undoes and redoes
   (see model.js applyPairs). */
(function () {
  'use strict';
  const M = Elab.model, C = Elab.canvas, P = Elab.page;
  const ui = () => Elab.ui;

  const PAD_PX = 11;              // CSS px between a selection's ink and its outline
  const REACH_PX = 8;             // a touch this far outside an outline still takes it
  const TIGHTEN_MS = 340;         // the lasso closing in on the writing
  const DUP_OFFSET = 24;          // a duplicate lands this far down and right

  let armed = null;               // 'lasso' | 'space': what the next drag does
  let spaceAt = null;             // Insert space from the tap menu: the line's y
  let sel = null;                 // { ids: Set, strokes: [...], loops: [[x, y, ...], ...] }, one loop a cluster
  let drag = null;                // { kind: 'lasso' | 'move' | 'space', ... }
  let clip = [];                  // copied strokes: [{c, w, p}]

  // ---------- overlay ----------
  function show() {
    let o = null;
    if (drag && drag.kind === 'space') o = { ids: drag.ids, dx: 0, dy: drag.dy, line: drag.y };
    else if (armed === 'space' && spaceAt !== null) o = { line: spaceAt };
    else if (sel || drag) {
      // A selection at rest needs nothing on the page's canvas: its outline has its own layer.
      if (drag && drag.kind === 'move') o = { ids: sel.ids, dx: drag.dx, dy: drag.dy };
      if (drag && drag.kind === 'lasso') o = { lasso: drag.pts };
    }
    C.setOverlay(o);
    ui().selectionChanged();
  }

  function bounds(strokes) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const s of strokes) {
      const bb = s.b || (s.b = M.bbox(s));
      a = Math.min(a, bb[0]); b = Math.min(b, bb[1]); c = Math.max(c, bb[2]); d = Math.max(d, bb[3]);
    }
    return [a, b, c, d];
  }

  // Select these strokes, outlined as they are now.
  function pick(ids) {
    const strokes = P.byIds(ids);
    sel = strokes.length ? { ids: new Set(ids), strokes, loops: M.clusters(strokes, Math.min(28, Math.max(3, PAD_PX / C.scale()))) } : null;
  }

  // ---------- the outline ----------
  // An SVG over the page, so the moving dashes (CSS) don't redraw the ink.
  // Its paths are made for one zoom and moved along as the page scrolls.
  const svg = document.getElementById('outline'), paths = svg.querySelectorAll('path');
  let drawn = null, drawnAt = 0, tight = null;
  function outline() {
    if (tight && (!sel || drag)) tight = null;
    const k = C.scale(), loops = tight ? tight.loops : sel ? sel.loops : null;
    if (loops !== drawn || (loops && k !== drawnAt)) {
      drawn = loops; drawnAt = k;
      let d = '';
      for (const l of loops || []) {
        for (let i = 0; i < l.length; i += 2) d += (i ? 'L' : 'M') + (l[i] * k).toFixed(1) + ' ' + (l[i + 1] * k).toFixed(1);
        d += 'z';
      }
      for (const p of paths) p.setAttribute('d', d);
    }
    if (!loops) return;
    const o = C.toScreen(0, 0), dx = drag && drag.kind === 'move' ? drag.dx * k : 0, dy = drag && drag.kind === 'move' ? drag.dy * k : 0;
    svg.firstElementChild.setAttribute('transform', 'translate(' + (o.x + dx) + ' ' + (o.y + dy) + ')');
  }
  C.onRender(outline);

  // After a lasso, the loop closes in on the writing, flowing into its dents
  // and parting into one outline a cluster (model.js, morph).
  function tighten(pts) {
    if (!sel || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const way = M.morph([pts], sel.loops);
    let marks = [[pts[0], pts[1]]];        // where each loop's dashes start
    const mine = tight = { loops: [pts] }, t0 = performance.now();
    const frame = now => {
      if (tight !== mine) return;
      const k = Math.min(1, Math.max(0, now - t0) / TIGHTEN_MS);
      if (k < 1) {
        mine.loops = way(k * k * (3 - 2 * k)).map(l => startBy(l, marks));
        marks = mine.loops.map(l => [l[0], l[1]]);
      } else {
        tight = null;
        sel.loops = sel.loops.map(l => startBy(l, marks));
      }
      outline();
      if (tight) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  // The same loop, starting at its point nearest to any of `marks`: a loop is
  // traced anew each frame, and its dashes would jump if it began elsewhere.
  function startBy(l, marks) {
    let best = Infinity, at = 0;
    for (let i = 0; i < l.length; i += 2) for (const [x, y] of marks) {
      const d = (l[i] - x) ** 2 + (l[i + 1] - y) ** 2;
      if (d < best) { best = d; at = i; }
    }
    return at ? [...l.slice(at), ...l.slice(0, at)] : l;
  }
  const REACH = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [.7, .7], [-.7, .7], [.7, -.7], [-.7, -.7]];
  const touches = q => {
    const r = REACH_PX / C.scale();
    return sel.loops.some(l => REACH.some(([x, y]) => M.inPolygon(q.x + x * r, q.y + y * r, l)));
  };

  // ---------- pointers (from input.js) ----------
  // Returns 'take' when this pointer now belongs to the selection, 'swallow'
  // when it only ended the selection, or null to let it draw or scroll.
  function down(q, endOutside) {
    if (sel) {
      if (touches(q)) {
        drag = { kind: 'move', x0: q.x, y0: q.y, dx: 0, dy: 0 };
        show();
        return 'take';
      }
      if (!endOutside) return null;
      end();
      return 'swallow';
    }
    if (armed === 'lasso') {
      armed = null;
      drag = lasso(q);
      show();
      return 'take';
    }
    if (armed === 'space') {
      const y = spaceAt !== null ? spaceAt : q.y;
      armed = null; spaceAt = null;
      const ids = new Set(P.strokes().filter(s => s.b[1] >= y).map(s => s.id));
      drag = { kind: 'space', y, y0: q.y, dy: 0, ids };
      show();
      return 'take';
    }
    return null;
  }

  // `raw` is where the pointer went, `pts` the smoothed line that shows and selects.
  const lasso = q => ({ kind: 'lasso', raw: [q.x, q.y], at: [performance.now()], pts: [q.x, q.y] });

  // A long-press in Apple Pencil only mode starts a lasso at once.
  function longPress(q) {
    if (sel || drag) return false;
    end();
    drag = lasso(q);
    show();
    return true;
  }

  function move(q) {
    if (!drag) return;
    if (drag.kind === 'lasso') {
      const p = drag.raw, n = p.length;
      if (Math.hypot(q.x - p[n - 2], q.y - p[n - 1]) * C.scale() < 3) return;
      p.push(q.x, q.y);
      drag.at.push(performance.now());
      drag.pts = M.steady(p, drag.at);
    } else if (drag.kind === 'move') {
      drag.dx = q.x - drag.x0; drag.dy = q.y - drag.y0;
    } else if (drag.kind === 'space') {
      drag.dy = Math.max(0, q.y - drag.y0);
    }
    show();
  }

  function up() {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.kind === 'lasso') {
      pick(M.lassoPick(P.strokes(), d.pts));
      tighten(d.pts);
    } else if (d.kind === 'move') {
      const dx = Math.round(d.dx * 10) / 10, dy = Math.round(d.dy * 10) / 10;
      if (Math.abs(dx) + Math.abs(dy) >= 0.2) P.edit(P.byIds(sel.ids).map(s => [s, M.translate(s, dx, dy)]));
    } else if (d.kind === 'space') {
      const dy = Math.round(d.dy * 10) / 10;
      if (dy >= 1 && d.ids.size) P.edit(P.byIds(d.ids).map(s => [s, M.translate(s, 0, dy)]));
    }
    show();
  }

  function cancel() { drag = null; show(); }

  // ---------- actions ----------
  function arm(kind, y) {
    end();
    armed = kind;
    spaceAt = kind === 'space' && typeof y === 'number' ? y : null;
    show();
  }

  function end() {
    armed = null; spaceAt = null;
    if (!sel && !drag) { show(); return; }
    sel = null; drag = null;
    show();
  }

  function selectAll() {
    end();
    const all = P.strokes();
    if (!all.length) return;
    pick(all.map(s => s.id));
    show();
  }

  function copy() {
    if (!sel) return;
    clip = P.byIds(sel.ids).map(s => ({ c: s.c, w: s.w, p: s.p.slice() }));
    const S = Elab.store;
    S.kvSet('clip', clip).then(() => S.announce({ type: 'kv' }));
  }
  // The device's clipboard, from storage (at start, and when another tab copies).
  function loadClip(v) {
    if (!Array.isArray(v)) return;
    clip = v.filter(s => s && typeof s.c === 'string' && typeof s.w === 'number' && Array.isArray(s.p) && s.p.length >= 3 && s.p.length % 3 === 0)
      .map(s => ({ c: M.toHex8(s.c), w: s.w, p: s.p }));
  }

  // New copies with new ids, moved by (dx, dy), become the selection.
  function place(strokes, dx, dy) {
    const pairs = strokes.map(s => [null, M.translate({ id: P.newId(), c: s.c, w: s.w, p: s.p }, dx, dy)]);
    P.edit(pairs);
    pick(pairs.map(p => p[1].id));
    show();
  }

  function duplicate() {
    if (!sel) return;
    const src = P.byIds(sel.ids);
    if (src.length) place(src, DUP_OFFSET, DUP_OFFSET);
  }

  // Paste at a page point (the tap), or in the middle of the view. The
  // clipboard is read from storage first: another tab may have copied since
  // (a tab in the background can miss the message that says so).
  async function paste(at) {
    loadClip(await Elab.store.kvGet('clip'));
    if (!clip.length || !P.current()) return;
    end();
    if (!at) { const { w, h } = C.size(); at = C.toPage(w / 2, h / 2); }
    const bb = bounds(clip.map(s => ({ ...s, b: M.bbox(s) })));
    const dx = Math.round((at.x - (bb[0] + bb[2]) / 2) * 10) / 10, dy = Math.round((at.y - (bb[1] + bb[3]) / 2) * 10) / 10;
    place(clip, dx, dy);
  }

  // One colour or one width for everything selected.
  function restyle(look) {
    if (!sel) return;
    const pairs = P.byIds(sel.ids).map(s => [s, { id: s.id, c: s.c, w: s.w, p: s.p, ...look }]).filter(([a, b]) => a.c !== b.c || a.w !== b.w);
    if (pairs.length) P.edit(pairs);
  }
  const recolor = c => restyle({ c }), resize = w => restyle({ w });
  // The colour and the width that all of it has, or null where they differ.
  function look() {
    if (!sel) return null;
    const ss = P.byIds(sel.ids), all = k => (ss.length && ss.every(s => s[k] === ss[0][k]) ? ss[0][k] : null);
    return { c: all('c'), w: all('w') };
  }

  function remove() {
    if (!sel) return;
    const pairs = P.byIds(sel.ids).map(s => [s, null]);
    end();
    if (pairs.length) P.edit(pairs);
  }

  // Strokes can move, change or disappear under a selection (this device's own
  // edits, someone else's, an undo): the outline follows.
  P.onChange(() => {
    if (!sel) return;
    const now = P.byIds(sel.ids);
    if (now.length === sel.strokes.length && now.every((s, i) => s === sel.strokes[i])) return;
    pick(now.map(s => s.id));
    show();
  });

  // Where the selection menu goes: the outlines' rectangle on screen, or null.
  function screenRect() {
    if (!sel || drag) return null;
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const l of sel.loops) for (let i = 0; i < l.length; i += 2) {
      const p = C.toScreen(l[i], l[i + 1]);
      a = Math.min(a, p.x); c = Math.max(c, p.x); b = Math.min(b, p.y); d = Math.max(d, p.y);
    }
    return { left: a, top: b, right: c, bottom: d };
  }

  window.Elab.select = {
    down, move, up, cancel, longPress,
    arm, end, selectAll, copy, duplicate, paste, recolor, resize, look, remove, loadClip,
    has: () => !!sel,
    busy: () => !!drag,
    armed: () => armed,
    canPaste: () => clip.length > 0,
    screenRect,
  };
})();
