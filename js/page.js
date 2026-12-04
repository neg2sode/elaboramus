/* Elaboramus open page: its sheet (strokes + tombstones), the t clock, this
   device's undo and redo, and turning pen and eraser gestures into operations
   that are applied, shown and saved. */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas;
  const ui = () => Elab.ui;

  let rec = null, sh = M.sheet(), clk = M.clock(0), seq = 1, client = '';
  let list = [];                       // strokes in drawing order, each with a bbox `b`
  let undoSt = [], redoSt = [];
  let cur = null, lastPr = 0.5;        // stroke being drawn
  let erasing = null, lastQ = null;    // eraser gesture: id -> stroke
  let saveT = 0;

  async function open(r, clientId) {
    client = clientId;
    rec = r;
    const data = await S.loadPage(r.id);
    sh = M.sheet();
    for (const s of data.strokes) sh.strokes.set(s.id, s);
    for (const [id, t] of data.gone) sh.gone.set(id, t);
    clk = M.clock(Math.max(r.clock || 0, M.maxT(sh)));
    seq = M.nextSeq([...sh.strokes.keys(), ...sh.gone.keys()], client);
    undoSt = []; redoSt = [];
    rebuild();
    C.setView(r.view);
    ui().refresh();
  }

  function rebuild() {
    list = [...sh.strokes.values()];
    for (const s of list) if (!s.b) s.b = M.bbox(s);
    list.sort(M.order);
    C.setList(list);
  }

  // Show and save a change from the model.
  function commit(ch) {
    if (!ch.ops.length) return;
    const last = list[list.length - 1];
    const only = ch.ops.length === 1 && ch.ops[0].k === 'put' ? ch.ops[0].s : null;
    if (only && !list.some(x => x.id === only.id) && (!last || M.order(last, only) < 0)) {
      only.b = M.bbox(only);
      list.push(only);
      C.setList(list);
    } else {
      rebuild();
    }
    S.write(rec.id, ch);
    rec.edited = Date.now();
    queueSave();
    ui().refresh();
  }

  // ---------- gestures from input.js ----------
  function down(q, eraserButton) {
    if (!rec) return;
    ui().dim(true);
    if (ui().tool() === 'eraser' || eraserButton) {
      erasing = new Map(); lastQ = q; eraseAt(q);
      return;
    }
    const pen = ui().pen();
    lastPr = pen.pr ? q.pr : 0.5;
    cur = { c: pen.c, w: pen.w, pr: pen.pr, p: [q.x, q.y, lastPr] };
    C.setLive(cur);
  }

  function move(q) {
    if (erasing) { eraseAt(q); return; }
    if (!cur) return;
    const p = cur.p, n = p.length;
    if (Math.hypot(q.x - p[n - 3], q.y - p[n - 2]) < 0.6 / C.scale()) return;
    lastPr = cur.pr ? lastPr * 0.65 + q.pr * 0.35 : 0.5;
    p.push(q.x, q.y, lastPr);
    C.paintLive();
  }

  function up() {
    ui().dim(false);
    if (cur) {
      const s = { id: M.strokeId(client, seq++), t: clk.next(), c: cur.c, w: cur.w, p: M.roundPoints(cur.p) };
      cur = null;
      C.setLive(null);
      const ch = M.change();
      M.put(sh, s, ch);
      commit(ch);
      record({ kind: 'add', strokes: [M.clean(s)] });
    } else if (erasing) {
      const gone = [...erasing.values()];
      erasing = null; lastQ = null;
      if (gone.length) {
        const ch = M.change();
        M.erase(sh, gone.map(s => s.id), clk.next(), ch);
        commit(ch);
        record({ kind: 'remove', strokes: gone.map(M.clean) });
      }
    }
  }

  // The eraser removes whole strokes it touches, sampling along its path so
  // fast swipes don't skip any. Removed from view now, erased on lift.
  function eraseAt(q) {
    const r = 10 / C.scale(), step = 5 / C.scale();
    const from = lastQ || q;
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - from.x, q.y - from.y) / step));
    let changed = false;
    for (let k = 1; k <= n; k++) {
      const x = from.x + ((q.x - from.x) * k) / n, y = from.y + ((q.y - from.y) * k) / n;
      for (let i = list.length - 1; i >= 0; i--) {
        if (M.hits(list[i], x, y, r)) {
          erasing.set(list[i].id, list[i]);
          list.splice(i, 1);
          changed = true;
        }
      }
    }
    lastQ = q;
    if (changed) C.setList(list);
  }

  // ---------- undo and redo: this device's own actions ----------
  function record(entry) { undoSt.push(entry); redoSt = []; ui().refresh(); }

  // Every undo and redo carries a new t.
  function run(kind, strokes) {
    const ch = M.change(), t = clk.next();
    if (kind === 'add') for (const s of strokes) M.put(sh, { id: s.id, t, c: s.c, w: s.w, p: s.p }, ch);
    else M.erase(sh, strokes.map(s => s.id), t, ch);
    commit(ch);
  }
  const busy = () => !!(cur || erasing);
  function undo() {
    if (busy() || !undoSt.length) return;
    const e = undoSt.pop();
    run(e.kind === 'add' ? 'remove' : 'add', e.strokes);
    redoSt.push(e);
    ui().refresh();
  }
  function redo() {
    if (busy() || !redoSt.length) return;
    const e = redoSt.pop();
    run(e.kind, e.strokes);
    undoSt.push(e);
    ui().refresh();
  }
  function clearAll() {
    if (busy() || !list.length) return;
    const all = list.map(M.clean);
    run('remove', all);
    record({ kind: 'remove', strokes: all });
  }

  // ---------- page record: edited time, clock, view ----------
  // At most 1 s after the first unsaved change, even while scrolling continues.
  function queueSave() {
    if (!saveT) saveT = setTimeout(flush, 1000);
  }
  function flush() {
    clearTimeout(saveT);
    saveT = 0;
    if (!rec) return;
    rec.clock = clk.t;
    rec.view = C.getView();
    S.putPage(rec);
    S.flush();
  }

  window.Elab.page = {
    open, down, move, up, undo, redo, clearAll, flush,
    viewChanged: queueSave,
    canUndo: () => undoSt.length > 0,
    canRedo: () => redoSt.length > 0,
    isEmpty: () => list.length === 0,
    drawing: busy,
  };
})();
