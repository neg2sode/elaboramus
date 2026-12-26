/* Elaboramus open page: its sheet (strokes + tombstones), the t clock, this
   device's undo and redo, turning pen and eraser gestures into operations that
   are applied, shown, saved and announced to other tabs, and applying other
   tabs' operations. */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas;
  const ui = () => Elab.ui;

  let rec = null, sh = M.sheet(), clk = M.clock(0), seq = 1, client = '';
  let list = [];                       // strokes in drawing order, each with a bbox `b`
  let undoSt = [], redoSt = [];
  let cur = null, lastPr = 0.5;        // stroke being drawn
  let smooth = null, lastRaw = null;   // its input smoothing (model.js smoother), and the pen's newest raw position
  const SMOOTH_MS = 10, PRESSURE_MS = 25, MIN_STEP = 1;   // ms, ms, CSS px between kept points
  // The Pencil's position is averaged over longer. Safari hands over 480 Pencil
  // samples a second, but they follow straight lines between positions that
  // change about 120 times a second (iPad, Dec 7, 2026); averaged over 10 ms,
  // fast circles kept those corners and looked like polygons. 20 ms covers two
  // of them, rounding the corners as a finger's line is.
  const PEN_SMOOTH_MS = 20;
  const END_RUN = 16;   // CSS px at the end of a stroke that may narrow but not widen (M.settleEnd)
  let sent = 0, sendT = 0;             // points of `cur` already announced
  let erasing = null, lastQ = null;    // eraser gesture: original id -> { s, pieces: what is left, shown meanwhile }
  let saveT = 0, thumbFor = '', undoDirty = false;
  const UNDO_MAX = 200;                // entries kept per page, saved so undo survives a reload
  const changeFns = [];                // told when the page's strokes change (selection)
  const liveStrokes = new Map();      // other tabs' and people's strokes being drawn: id -> {c, w, p, name}
  let session = null;                 // sync with other devices (peers.js)

  // What other people see on this device's name tag: the name set in the
  // people list, or the kind of device.
  let myName = '';
  function deviceName() {
    if (myName) return myName;
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Android/.test(ua)) return 'Android';
    return 'Computer';
  }

  // Strokes begun while a page is opening are held by input.js, and drawn once it is open.
  let opening = false;
  async function open(r, clientId) {
    opening = true;
    try { await load(r, clientId); } finally { if (opening) opened(); }
  }
  function opened() { opening = false; if (Elab.input) Elab.input.pageOpen(); }

  async function load(r, clientId) {
    client = clientId;
    // Everything is read before the page counts as open: a stroke begun between
    // two reads was thrown away by the second.
    const [data, saved] = await Promise.all([S.loadPage(r.id), S.kvGet('undo:' + r.id)]);
    rec = r;
    sh = M.sheet();
    for (const s of data.strokes) sh.strokes.set(s.id, s);
    for (const [id, t] of data.gone) sh.gone.set(id, t);
    clk = M.clock(Math.max(r.clock || 0, M.maxT(sh)));
    seq = M.nextSeq([...sh.strokes.keys(), ...sh.gone.keys()], client);
    undoSt = saved && Array.isArray(saved.undo) ? saved.undo : [];
    redoSt = saved && Array.isArray(saved.redo) ? saved.redo : [];
    undoDirty = false;
    cur = null; erasing = null;
    thumbFor = r.thumbKey || '';
    liveStrokes.clear();
    C.clearOthers();
    if (session) session.close();
    session = Elab.peers.createSession({
      page: r.id, client, name: deviceName(), sheet: sh, clock: clk,
      onChange: applyPeer, onLive: peerLive,
      onPeers: list => { if (list.length) metSomeone(); Elab.mesh.peersChanged(list.length); if (ui().peersChanged) ui().peersChanged(list); },
      onFull: pageFull,
      title: () => (rec && !rec.joined ? M.pageName(rec) : undefined),
      onTitle: t => { if (rec && rec.joined) adoptName(t); },
      secret: () => (rec && !rec.left ? rec.secret : undefined),
      onSecret: adoptSecret,
    });
    rebuild();
    C.setView(r.view);
    ui().refresh();
    opened();
    joinMesh();
  }

  // ---------- drawing together ----------
  // A shared page (one with a secret) meets the others on its relay channel
  // whenever it is open, unless this device left the session.
  // A page whose code nobody has used yet (met: false) stops listening once
  // the code has run out, so merely opening the menu doesn't leave it connected
  // for good.
  const CODE_MS = 10 * 60 * 1000;
  function joinMesh() {
    if (rec && rec.met === false && Date.now() - (rec.asked || 0) > CODE_MS) return;
    // On the relay everyone links to everyone, so a QR hub stops forwarding
    // (forwarded live points would arrive twice).
    if (rec && rec.secret && !rec.left && session) {
      Elab.mesh.start(rec.id, rec.secret, session, { onFull: pageFull, onOpen: () => session && session.setHub(false) });
    }
  }
  let fullT = 0;
  function pageFull() {
    if (Date.now() - fullT > 3000) ui().toast('This page is full (4 of 4)');
    fullT = Date.now();
    if (Elab.pair.full) Elab.pair.full();
  }

  // Draw together: give the page a secret if it has none, and join its
  // channel. `given`: the secret from an invitation (a 6-digit code).
  async function share(given) {
    if (!rec) return null;
    const id = rec.id;
    if (!rec.secret || rec.left || (given && given !== rec.secret)) {
      const secret = given || rec.secret || Elab.relay.newSecret();
      if (!given && !rec.secret) rec.met = false;
      rec.secret = secret; delete rec.left;
      const met = rec.met;
      await S.updatePage(id, r => { r.secret = secret; delete r.left; if (met === false) r.met = false; });
    }
    if (rec && rec.id === id && rec.met === false) {
      const asked = rec.asked = Date.now();
      await S.updatePage(id, r => { r.asked = asked; });
    }
    joinMesh();
    return rec && rec.id === id ? rec.secret : null;
  }

  // A device paired by QR learns the page's secret in hello. If two devices
  // hold different secrets for the page, both keep the smaller one.
  async function adoptSecret(secret) {
    if (!rec || rec.left || rec.secret === secret || (rec.secret && rec.secret < secret)) return;
    rec.secret = secret;
    const id = rec.id;
    await S.updatePage(id, r => { r.secret = secret; });
    if (rec && rec.id === id) joinMesh();
  }

  // Leave session: close every link, stop listening, keep the page and its
  // secret. Draw together (or a new code) joins again.
  async function leave() {
    if (!rec) return;
    rec.left = true;
    Elab.mesh.stop(true);
    if (session) session.close();
    await S.updatePage(rec.id, r => { r.left = true; });
    ui().refresh();
  }
  // Someone has joined: from now on the page finds them whenever it is open,
  // until Stop sharing.
  const reconnects = () => !!(rec && rec.secret && !rec.left && rec.met);
  function metSomeone() {
    if (!rec || rec.met) return;
    rec.met = true;
    S.updatePage(rec.id, r => { r.met = true; });
  }

  function setMyName(n) {
    myName = n;
    if (session) session.setName(deviceName());
  }

  // Save everything, draw the thumbnail and let go of the page.
  async function close() {
    if (!rec) return;
    if (cur || erasing) up();
    await flush();
    await saveThumb();
    Elab.mesh.stop(true);
    if (session) { session.close(); session = null; }
    rec = null;
    sh = M.sheet(); list = []; undoSt = []; redoSt = [];
    liveStrokes.clear();
    C.clearOthers();
    C.setList(list);
  }

  function rebuild() {
    list = [];
    for (const s of sh.strokes.values()) {
      const e = erasing && erasing.get(s.id);
      if (e) { list.push(...e.pieces); continue; }
      if (!s.b) s.b = M.bbox(s);
      list.push(s);
    }
    list.sort(M.order);
    C.setList(list);
    for (const fn of changeFns) fn();
  }

  // Show, save and announce a change from the model.
  function commit(ch) {
    if (!ch.ops.length) return;
    const last = list[list.length - 1];
    const only = ch.ops.length === 1 && ch.ops[0].k === 'put' ? ch.ops[0].s : null;
    if (only && !list.some(x => x.id === only.id) && (!last || M.order(last, only) < 0)) {
      only.b = M.bbox(only);
      list.push(only);
      C.appended(list);
    } else {
      rebuild();
    }
    S.write(rec.id, ch);
    if (session) session.local(ch);
    rec.edited = Date.now();
    queueSave();
    ui().refresh();
  }

  // Changes from other devices: shown, saved here (and so announced to this
  // device's other tabs), never sent back.
  function applyPeer(ch) {
    if (!rec) return;
    for (const op of ch.ops) if (op.k === 'put') { liveStrokes.delete(op.s.id); C.setOther(op.s.id, null, true); }
    rebuild();
    S.write(rec.id, ch);
    rec.edited = Date.now();
    queueSave();
    ui().refresh();
  }

  // Other people's strokes in progress, with their name tag.
  function peerLive(e) {
    if (e.type === 'begin') {
      const st = { c: e.c, w: e.w, p: e.p.slice(), name: e.name };
      liveStrokes.set(e.id, st);
      C.setOther(e.id, st);
    } else if (e.type === 'pts') {
      liveAppend(e.id, e.p);
    } else if (e.type === 'cancel') {
      liveStrokes.delete(e.id);
      C.setOther(e.id, null);
    } else if (e.type === 'gone') {
      for (const id of [...liveStrokes.keys()]) if (id.startsWith(e.from + ':')) { liveStrokes.delete(id); C.setOther(id, null); }
    }
  }

  // ---------- gestures from input.js ----------
  function down(q, eraserButton) {
    if (!rec) return;
    if (ui().tool() === 'eraser' || eraserButton) {
      // The Pencil's eraser end (or a mouse eraser button) always erases whole strokes.
      const er = eraserButton && ui().tool() !== 'eraser' ? { mode: 'stroke' } : ui().eraser();
      erasing = new Map(); lastQ = q; eraseMode = er.mode; eraseR = er.mode === 'area' ? er.r : 10;
      eraseAt(q);
      return;
    }
    const pen = ui().pen();
    smooth = M.smoother(q.pen ? PEN_SMOOTH_MS : SMOOTH_MS, PRESSURE_MS);
    lastRaw = smooth({ x: q.x, y: q.y, pr: q.pr, t: q.t || 0 });
    lastPr = pen.pr ? q.pr : 0.5;
    cur = { id: M.strokeId(client, seq++), c: pen.c, w: pen.w, pr: pen.pr, p: [q.x, q.y, lastPr] };
    curT = [q.t || 0]; hintAt = 0;
    C.setLive(cur);
    const begin = { type: 'begin', page: rec.id, id: cur.id, c: cur.c, w: cur.w, p: M.roundPoints(cur.p) };
    S.announce(begin);
    if (session) session.live(begin);
    sent = 3;
  }

  function move(q) {
    if (erasing) { eraseAt(q); return; }
    if (!cur) return;
    const a = smooth({ x: q.x, y: q.y, pr: q.pr, t: q.t || 0 });
    lastRaw = { x: q.x, y: q.y, pr: a.pr };
    const p = cur.p, n = p.length;
    const L = Math.hypot(a.x - p[n - 3], a.y - p[n - 2]);
    if (L < MIN_STEP / C.scale()) return;
    lastPr = cur.pr ? M.limitPressure(p[n - 1], a.pr, L, cur.w, 1 / C.scale()) : 0.5;
    p.push(a.x, a.y, lastPr);
    curT.push(q.t || 0);
    C.paintLive();
    hint();
    if (!sendT) sendT = setTimeout(sendPoints, 40);
  }

  // Where the pen is now and is predicted to be next ([x, y, …] in page
  // units): drawn ahead of the live stroke, never kept.
  function tip(pts) { if (cur) C.setTip(pts); }

  // New points of the live stroke, every 40 ms.
  function sendPoints() {
    sendT = 0;
    if (!cur || !rec || cur.p.length <= sent) return;
    const pts = { type: 'pts', page: rec.id, id: cur.id, p: M.roundPoints(cur.p.slice(sent)) };
    S.announce(pts);
    if (session) session.live(pts);
    sent = cur.p.length;
  }

  function up() {
    if (cur) {
      faint([]);
      // The stroke ends exactly where the pen lifted (smoothing trails a
      // little), reaching it along the smoother's tail.
      const p = cur.p;
      if (lastRaw && smooth) {
        for (const a of smooth.tail()) {
          const n = p.length, L = Math.hypot(a.x - p[n - 3], a.y - p[n - 2]);
          if (L > 0.05) p.push(a.x, a.y, cur.pr ? M.limitPressure(p[n - 1], a.pr, L, cur.w, 1 / C.scale()) : 0.5);
        }
      }
      if (cur.pr) M.settleEnd(p, END_RUN / C.scale());
      lastRaw = null;
      const rubbed = rubs(cur);
      if (rubbed.length) {
        // A scribble: it goes, along with what it was drawn over.
        const box = M.bbox(cur);
        cancel();
        edit(rubbed.map(s => [s, null]));
        scribble = { entry: undoSt[undoSt.length - 1], box };
        return;
      }
      clearTimeout(sendT); sendT = 0;
      sendPoints();
      const s = { id: cur.id, t: clk.next(), c: cur.c, w: cur.w, p: M.roundPoints(cur.p) };
      drawn.set(s.id, Date.now());
      cur = null;
      C.setLive(null);
      const ch = M.change();
      M.put(sh, s, ch);
      commit(ch);
      record({ pairs: [[null, plain(s)]] });
    } else if (erasing) {
      // Each touched stroke goes; whatever is left of it comes back as new strokes.
      const pairs = [];
      for (const e of erasing.values()) {
        pairs.push([e.s, null]);
        for (const piece of e.pieces) {
          const id = M.strokeId(client, seq++);
          if (drawn.has(e.s.id)) drawn.set(id, drawn.get(e.s.id));
          pairs.push([null, { id, c: piece.c, w: piece.w, p: piece.p }]);
        }
      }
      erasing = null; lastQ = null;
      C.setEraser(null);
      if (pairs.length) edit(pairs); else rebuild();
    }
  }

  // Scribble to erase (model.js, scribbled). It reaches what was just written
  // here: the last minute of writing, counted back from the latest stroke still
  // on the page, so a pause to think doesn't use it up. Undone, it was meant as
  // ink: for a minute, one just like it stays. A see-through pen is a highlighter.
  const WARY_MS = 60000, JUST_MS = 60000;
  const drawn = new Map();              // id -> when it was drawn, on this device since the app opened
  function justWritten() {
    let latest = 0;
    for (const [id, at] of drawn) if (at > latest && sh.strokes.has(id)) latest = at;
    return id => drawn.has(id) && drawn.get(id) >= latest - JUST_MS;
  }
  function alike(a, b) {
    const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    const area = q => (q[2] - q[0]) * (q[3] - q[1]);
    return w > 0 && h > 0 && w * h > 0.7 * (area(a) + area(b) - w * h);
  }
  const HINT_MS = 50;
  let curT = [], hintAt = 0, hintT = 0, scribble = null, wary = null;
  // An extra on top of drawing: if it ever fails, the stroke is still kept.
  const extra = (fn, other) => { try { return fn(); } catch (e) { console.error('Elaboramus: scribble', e); return other; } };
  const faint = l => extra(() => C.setFaint(l.length ? new Set(l.map(s => s.id)) : null));
  const rubs = st => extra(() => rubbedBy(st), []);
  function rubbedBy(st) {
    if (Number.parseInt(M.toHex8(st.c).slice(7), 16) < 230) return [];
    if (wary && Date.now() < wary.until && alike(M.bbox(st), wary.box)) return [];
    return M.scribbled(st.p, list, 1 / C.scale(), curT, justWritten()).map(id => sh.strokes.get(id)).filter(Boolean);
  }

  // While scribbling, what would go if the pen lifted now shows faint. Looked at
  // every 50 ms, less often if that takes long.
  function hint() {
    clearTimeout(hintT);
    const now = performance.now();
    if (!cur) return;
    if (now < hintAt) { hintT = setTimeout(hint, hintAt - now); return; }     // the last look isn't skipped
    const r = rubs(cur);
    faint(r);
    hintAt = now + Math.max(HINT_MS, 8 * (performance.now() - now));
  }

  // Drop the gesture in progress without a trace: a finger that turned out to
  // be the start of a two-finger gesture, or a palm that touched before the Pencil.
  function cancel() {
    clearTimeout(sendT); sendT = 0;
    faint([]);
    if (cur) {
      if (rec) S.announce({ type: 'cancel', page: rec.id, id: cur.id });
      if (session) session.live({ type: 'cancel', id: cur.id });
      cur = null;
      C.setLive(null);
    } else if (erasing) {
      erasing = null; lastQ = null;
      C.setEraser(null);
      rebuild();
    }
  }

  // The eraser samples along its path so fast swipes don't skip anything.
  // Stroke mode removes whole strokes it touches; area mode removes only the
  // ink under it, keeping the rest as pieces. Shown now, saved on lift.
  let eraseMode = 'stroke', eraseR = 10, tmpN = 0;
  function eraseAt(q) {
    const r = eraseR / C.scale(), step = Math.max(1, eraseR / 3) / C.scale();
    const from = lastQ || q;
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - from.x, q.y - from.y) / step));
    let changed = false;
    for (let k = 1; k <= n; k++) {
      const x = from.x + ((q.x - from.x) * k) / n, y = from.y + ((q.y - from.y) * k) / n;
      for (let i = list.length - 1; i >= 0; i--) {
        const st = list[i];
        if (eraseMode === 'stroke') {
          if (!M.hits(st, x, y, r)) continue;
          const id = st.of || st.id;
          if (!erasing.has(id)) erasing.set(id, { s: sh.strokes.get(id) || st, pieces: [] });
          // Pieces an area erase left during this same gesture can't occur here;
          // a stroke mode gesture removes the whole stroke.
          erasing.get(id).pieces = [];
          list.splice(i, 1);
          changed = true;
          continue;
        }
        const b = st.b || (st.b = M.bbox(st));
        if (x < b[0] - r || x > b[2] + r || y < b[1] - r || y > b[3] + r) continue;
        const parts = M.cutStroke(st, x, y, r);
        if (!parts) continue;
        const id = st.of || st.id;
        let e = erasing.get(id);
        if (!e) { e = { s: sh.strokes.get(id) || st, pieces: [] }; erasing.set(id, e); }
        // Pieces stand in for the stroke while erasing, in its place in the order.
        const made = parts.map(p => {
          const piece = { id: id + '~' + (tmpN++).toString(36).padStart(6, '0'), t: e.s.t, c: st.c, w: st.w, p, of: id };
          piece.b = M.bbox(piece);
          return piece;
        });
        e.pieces = e.pieces.filter(x => x !== st).concat(made);
        list.splice(i, 1, ...made);
        changed = true;
      }
    }
    lastQ = q;
    if (eraseMode === 'area') C.setEraser({ x: q.x, y: q.y, r });
    if (changed) C.setList(list);
  }

  // ---------- other tabs ----------
  // Their own counters share this device's client id: keep ours past theirs.
  function seen(id) {
    const pre = client + ':';
    if (!id.startsWith(pre)) return;
    const n = Number(id.slice(pre.length));
    if (Number.isInteger(n) && n >= seq) seq = n + 1;
  }

  // Apply another tab's operations. Not saved here: that tab saves its own.
  function applyRemote(pageId, ops) {
    if (!rec || pageId !== rec.id) return;
    const ch = M.change();
    for (const op of ops) {
      if (op.k === 'put' && op.s) {
        M.put(sh, M.clean(op.s), ch);
        clk.see(op.s.t); seen(op.s.id);
        liveStrokes.delete(op.s.id);
        C.setOther(op.s.id, null);
      } else if (op.k === 'tomb') {
        M.erase(sh, [op.id], op.t, ch);
        clk.see(op.t); seen(op.id);
      }
    }
    if (ch.ops.length) {
      rebuild(); ui().refresh();
      if (session) session.local(ch);      // this device's other tab: pass it on to other devices
    }
  }

  function liveAppend(id, p) {
    // C keeps the object we hand it; keep our own reference to extend it.
    const st = liveStrokes.get(id);
    if (!st) return;
    st.p.push(...p);
    C.setOther(id, st);
  }

  // ---------- edits, undo and redo: this device's own actions ----------
  const plain = s => ({ id: s.id, c: s.c, w: s.w, p: s.p });

  function record(entry) {
    undoSt.push(entry);
    if (undoSt.length > UNDO_MAX) undoSt.splice(0, undoSt.length - UNDO_MAX);
    redoSt = [];
    undoDirty = true; queueSave();
    ui().refresh();
    for (const fn of actionFns) fn();
  }
  const actionFns = [];

  // Apply an edit (pairs of [before, after], see model.js) with one new t,
  // and make it undoable.
  function edit(pairs) {
    if (!rec || !pairs.length) return;
    pairs = pairs.map(([b, a]) => [b && plain(b), a && plain(a)]);
    const ch = M.change();
    M.applyPairs(sh, pairs, false, clk.next(), ch);
    commit(ch);
    record({ pairs });
  }

  // Undo entries from before milestone 4 were {kind, strokes}.
  const pairsOf = e => e.pairs || (e.kind === 'add' ? e.strokes.map(x => [null, x]) : e.strokes.map(x => [x, null]));

  const busy = () => !!(cur || erasing);
  // A step that changes nothing on the page (someone else has already erased
  // that stroke, say) is passed over, so every undo and redo shows.
  function step(from, to, back) {
    if (!rec || busy() || !from.length) return;
    let shows = false;
    while (from.length && !shows) {
      const e = from.pop();
      if (back && scribble && scribble.entry === e) wary = { box: scribble.box, until: Date.now() + WARY_MS };
      const ch = M.change();
      M.applyPairs(sh, pairsOf(e), back, clk.next(), ch);
      commit(ch);
      to.push(e);
      shows = ch.ops.some(op => op.k === 'put' || op.k === 'del');
    }
    undoDirty = true; queueSave();
    ui().refresh();
  }
  // Where the next undo (or redo) shows: the boxes of the strokes it changes, or null.
  function nextBoxes(back) {
    const st = back ? undoSt : redoSt;
    for (let i = st.length - 1; i >= 0; i--) {
      const out = [];
      for (const [b, a] of pairsOf(st[i])) {
        const to = back ? b : a, from = back ? a : b;
        if (!to && !(from && sh.strokes.has(from.id))) continue;    // already gone
        for (const s of [from, to]) if (s) out.push(M.bbox(s));
      }
      if (out.length) return out;
    }
    return null;
  }
  const undo = () => step(undoSt, redoSt, true);
  const redo = () => step(redoSt, undoSt, false);

  // ---------- page record: edited time, clock, view, name, thumbnail ----------
  // At most 1 s after the first unsaved change, even while scrolling continues.
  function queueSave() {
    if (!saveT) saveT = setTimeout(flush, 1000);
  }
  function flush() {
    clearTimeout(saveT);
    saveT = 0;
    S.flush();
    if (!rec) return Promise.resolve();
    const id = rec.id, t = clk.t, edited = rec.edited, view = C.getView();
    rec.clock = t; rec.view = view;
    if (undoDirty) { undoDirty = false; S.kvSet('undo:' + id, { undo: undoSt, redo: redoSt }); }
    return S.updatePage(id, r => {
      r.clock = Math.max(r.clock || 0, t);
      r.edited = Math.max(r.edited || 0, edited || 0);
      r.view = view;
    });
  }

  // The thumbnail shows what the page showed: it changes with the view too.
  async function saveThumb() {
    if (!rec) return;
    const view = C.getView(), key = C.thumbKey(clk.t, view);
    if (key === thumbFor) return;
    const id = rec.id;
    const blob = await C.thumbnail(list, view);
    if (!blob) return;
    thumbFor = key;
    // Bytes, not the Blob: see renderHome in ui.js.
    const bytes = await blob.arrayBuffer();
    await S.updatePage(id, r => { r.thumb = bytes; r.thumbKey = key; });
  }

  // A page joined from a pairing code takes the name the other device gives it.
  async function adoptName(name) {
    if (!rec) return;
    rec.name = name; delete rec.joined;
    await S.updatePage(rec.id, r => { r.name = name; delete r.joined; });
    ui().refresh();
  }

  async function rename(name) {
    if (!rec) return;
    name = name.trim().slice(0, 200);   // empty: a page without a name
    rec.name = name;
    delete rec.joined;
    await S.updatePage(rec.id, r => { r.name = name; delete r.joined; });
    ui().refresh();
  }

  // Another tab changed this page's record (a rename, say). Resolves to the record.
  async function reloadRecord(id) {
    if (!rec || rec.id !== id) return;
    const r = await S.getPage(id);
    if (r && rec && rec.id === id) { rec.name = r.name; ui().refresh(); }
    return r;
  }

  window.Elab.page = {
    open, close, down, move, tip, up, cancel, undo, redo, nextBoxes, edit, flush, saveThumb,
    onChange(fn) { changeFns.push(fn); },
    connect: transport => (session ? session.connect(transport) : null),
    setHub: on => session && session.setHub(on),
    share, leave, reconnects, setMyName, deviceName,
    peers: () => (session ? session.peers() : []),
    newId: () => M.strokeId(client, seq++),
    byIds(ids) { const out = []; for (const id of ids) { const x = sh.strokes.get(id); if (x) out.push(x); } return out; },
    onAction(fn) { actionFns.push(fn); },
    remoteCancel(msg) {
      if (!rec || msg.page !== rec.id) return;
      liveStrokes.delete(msg.id);
      C.setOther(msg.id, null);
    },
    rename, reloadRecord, applyRemote,
    remoteBegin(msg) {
      if (!rec || msg.page !== rec.id || typeof msg.id !== 'string' || !Array.isArray(msg.p)) return;
      seen(msg.id);
      const st = { c: msg.c, w: msg.w, p: msg.p.slice() };
      liveStrokes.set(msg.id, st);
      C.setOther(msg.id, st);
    },
    remotePoints(msg) {
      if (!rec || msg.page !== rec.id || !Array.isArray(msg.p)) return;
      liveAppend(msg.id, msg.p);
    },
    viewChanged: queueSave,
    current: () => rec,
    opening: () => opening,
    strokes: () => list,
    exportData: () => M.exportPage({ ...rec, clock: clk.t }, sh),
    canUndo: () => undoSt.length > 0,
    canRedo: () => redoSt.length > 0,
    isEmpty: () => list.length === 0,
    drawing: busy,
  };
})();
