/* Elaboramus input. Apple Pencil and mouse always draw with the selected tool.
   What a finger does depends on "Draw with" (design-spec.md, Input and gestures):

                          Finger mode            Apple Pencil only mode
   one-finger drag        draws                  scrolls (with momentum)
   two-finger drag/pinch  scrolls and zooms      scrolls and zooms
   two-finger tap         undo                   undo
   one-finger tap         draws a dot            finger tap menu
   long-press, then drag  draws                  lasso

   With a selection, a drag that starts inside the loop moves it; a tap
   outside ends it (a Pencil stroke outside ends it and draws). After Select
   or Add space, the next drag is a lasso or adds space (select.js). While any
   of these is under way, another finger scrolls (two zoom), and the lasso or
   what is being moved stays with the finger or Pencil that has it.

   Palm rejection: a touch is ignored when it starts near the Pencil
   (within PALM_NEAR) while the Pencil is down or hovering, or within PALM_MS
   after; a finger of the other hand, further away, still scrolls at once. A
   finger stroke that a Pencil interrupts is dropped. A resting palm doesn't
   move the page: panning starts after the fingers travel PAN_SLOP (the page
   then catches up with them), and zooming after their spread changes by
   PINCH_SLOP (picking up from there, without a jump). Panning and zooming
   settle once per frame, after every finger has moved. Also trackpad pinch,
   Ctrl/⌘ + wheel and keyboard shortcuts.

   The two-finger tap is told apart on its own (model.js, twoTap), beside
   whatever else the fingers do. It also works by a hovering Pencil, where
   fingers otherwise count as a palm, but not where the Pencil has just written.

   No Pencil stroke may go missing: touch events stand in when a pointer event
   doesn't come (strayPen), and pointers whose lift never came are let go
   (letGo).

   Pressure: the Pencil's own; on a Mac with a Force Touch trackpad, Safari's
   click force (webkitForce: 1 at the click, 2 at a force click, up to 3).
   Fingers and other mice draw at a steady 0.5. */
(function () {
  'use strict';
  const C = Elab.canvas;
  const P = () => Elab.page;
  const U = () => Elab.ui;
  const X = () => Elab.select;

  const TAP_MS = 300, TAP_MOVE = 10, LONG_MS = 500;
  const DROP_MS = 180, DROP_MOVE = 18;     // a finger stroke this young becomes a two-finger gesture
  const PALM_MS = 500, PALM_NEAR = 350;    // touches starting this soon after the Pencil, this close (CSS px), are a palm
  const PAN_SLOP = 10, PINCH_SLOP = 0.06, PINCH_PX = 12;  // CSS px of travel; change in spread, and at least this many CSS px
  const BOTTOM = 20;                       // CSS px: a finger from here is swiping the app away, not scrolling
  const LATE_MOVE = 24;                    // CSS px a finger taken for a palm travels before it scrolls after all
  const EDGE = 30;                         // CSS px: a Pencil stroke from here that is cancelled was the system's gesture

  let sc;
  let drawId = null, drawType = '', drawAt = null;   // pointer drawing or erasing
  const touches = new Map();          // touch pointerId -> {x, y, x0, y0}
  let g = null;                       // pan/pinch: anchor page point, start zoom and spread
  let tap = null;                     // possible tap: {n, t0, moved}
  let longT = 0;
  let samples = [];                   // recent scroll positions, for momentum
  let fling = 0;
  let tg = null;                      // Safari trackpad pinch
  let claimId = null, claimType = '';  // pointer handed to the selection (lasso, move, space)
  let claimAt = null;                 // where it is: {x, y} in the window, {px, py} on the page when last told
  let force = 0;                      // Force Touch trackpad: last webkitForce, 0 when unknown
  let forceSeen = false;              // this Mac reports force
  let penAt = -Infinity;              // last time the Pencil touched, moved or hovered
  let penX = 0, penY = 0;             // and where
  let inkAt = -Infinity;              // last time it was on the glass, not hovering
  const twoTap = Elab.model.twoTap();
  let ender = false, far = 0;         // this stroke ended a selection; how far it has gone (CSS px)
  let early = [];                     // strokes begun while the page is still opening: {evs, done}
  let landings = 0;                   // pointers that have come down so far
  let penOff = false, strays = 0;     // the system took this Pencil touch; strokes begun from touch events
  const refused = new Map();          // fingers taken for a palm as they landed after a stroke: pointerId -> {x, y, from}
  let shut = null;                    // the last finger refused because the Pencil was drawing: its pointerdown
  let trackDue = false;               // fingers moved since the last frame
  const down_ = new Set();            // every touch on the screen, palms and ignored ones too
  let hist = [];                      // the drawing pointer's recent positions and pressure, for prediction
  let penPr = 0.5;                    // the Pencil's last pressure that wasn't 0
  let tipLen = 0;                     // how far ahead of the pen the tip was last drawn (CSS px)
  // How far ahead the tip is drawn when the browser can't predict (ms, CSS px).
  // The Pencil's 240 points a second give a steady speed, so it can look
  // further ahead than a finger.
  const PREDICT = { pen: [24, 40], touch: [14, 28], mouse: [14, 28] };
  const SAMPLE_MS = 4;                    // one Pencil sample; points sharing a timestamp are spaced by this

  function init(scroller) {
    sc = scroller;
    sc.addEventListener('pointerdown', down);
    sc.addEventListener('pointermove', move);
    sc.addEventListener('pointerup', up);
    sc.addEventListener('pointercancel', up);
    // No native touch behaviour on the page: no scroll, zoom, selection or Scribble.
    // Listened for on the whole document: Safari decides by area, and ahead of
    // time, whether a touch waits for the page or may start its own gesture.
    for (const t of ['touchstart', 'touchmove']) {
      document.addEventListener(t, e => { if (sc.contains(e.target) && e.cancelable) e.preventDefault(); }, { passive: false, capture: true });
    }
    document.addEventListener('touchstart', penGone, { passive: true });
    sc.addEventListener('touchmove', e => {
      if (debug && [...e.changedTouches].some(t => t.touchType === 'stylus')) debug.tm++;
    }, { passive: true });
    for (const t of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) document.addEventListener(t, strayPen, { passive: true });
    for (const t of ['touchend', 'touchcancel']) document.addEventListener(t, allUp, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) letGo(); });
    sc.addEventListener('wheel', wheel, { passive: false });
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, gesture, { passive: false });
    // A right-click opens the menu that holding a finger still does.
    sc.addEventListener('contextmenu', e => {
      e.preventDefault();
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') U().holdMenu(e.clientX, e.clientY);
    });
    // Force Touch trackpad (Safari on a Mac): pressing harder draws wider, and
    // a force click doesn't open Look Up.
    sc.addEventListener('mousedown', e => { if (e.webkitForce > 0) { force = e.webkitForce; forceSeen = true; } });
    sc.addEventListener('webkitmouseforcechanged', e => { force = e.webkitForce; forceSeen = true; });
    for (const t of ['webkitmouseforcewillbegin', 'webkitmouseforcedown']) sc.addEventListener(t, e => e.preventDefault());
    addEventListener('keydown', key);
    C.onFrame(() => { if (trackDue) track(); follow(); });
  }

  // Behind ?debug: what became of each pointer that landed, for finding out on
  // the device why a stroke or a scroll went missing.
  const tracing = new URLSearchParams(location.search).has('debug');
  const notes = [];
  let noteEl = null;
  function note(text) {
    if (!tracing) return;
    if (!noteEl) {
      noteEl = document.createElement('pre');
      noteEl.style.cssText = 'position:fixed;right:8px;top:8px;z-index:9;margin:0;font:11px ui-monospace,monospace;color:var(--sub);pointer-events:none;text-align:right';
      document.body.appendChild(noteEl);
    }
    notes.push((performance.now() / 1000).toFixed(2) + ' ' + text);
    if (notes.length > 18) notes.shift();
    noteEl.textContent = notes.join('\n');
  }

  const hovers = e => e.type === 'pointermove' && !e.buttons && !e.pressure;
  function penSeen(e) {
    penAt = performance.now(); penX = e.clientX; penY = e.clientY;
    if (!hovers(e)) inkAt = penAt;
  }
  const capture = e => { try { sc.setPointerCapture(e.pointerId); } catch (err) {} };
  function pagePoint(e, t) {
    const q = C.toPage(e.clientX, e.clientY);
    q.t = t === undefined ? e.timeStamp : t;
    q.pen = e.pointerType === 'pen';
    q.pr = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5)
      : e.pointerType === 'mouse' && force > 0 ? forcePressure(force) : 0.5;
    return q;
  }
  // A plain click (force 1) draws a little lighter than a Pencil's 0.5, so
  // pressing harder has room to widen the line; a force click (2) is firm.
  const forcePressure = f => Math.min(1, f <= 2 ? 0.3 + (f - 1) * 0.5 : 0.8 + (f - 2) * 0.2);
  const fingerDraws = () => U().inputMode() === 'finger';

  // ---------- pointers ----------
  function down(e) {
    landings++;
    note(e.pointerType + ' down' + (e.pointerId === STRAY ? ' (from touch events)' : ''));
    if (e.pointerType === 'pen') penSeen(e);
    if (e.pointerType === 'touch') down_.add(e.pointerId);
    if (e.pointerType === 'touch') return touchDown(e);
    if (e.pointerType === 'mouse' && (e.button !== 0 || (e.ctrlKey && /Mac/.test(navigator.platform)))) return;
    if (e.pointerType === 'mouse' && forceSeen) force = 1;   // pointerdown comes before mousedown
    if (drawId !== null && drawType !== 'touch') {
      // There is one Pencil: a new touch of it means the last lift never
      // arrived. Keep that stroke and draw this one, rather than ignoring the Pencil.
      if (e.pointerType !== 'pen') return;
      if (drawId === STRAY) dropDraw(); else endDraw();
    }
    e.preventDefault();
    if (e.pointerType === 'pen') {
      U().pencilSeen();
      // The palm landed first: drop its stroke and any pan.
      if (drawId !== null) dropDraw();
      if (claimId !== null) { if (claimType === 'touch') { claimId = null; X().cancel(); } else endClaim(); }
      touches.clear(); g = null; tap = null; clearTimeout(longT);
      twoTap.reset(); penOff = false; refused.clear();
      release();
    }
    stopFling();
    const k = X().down(pagePoint(e), true);
    if (k === 'take') { claim(e); return; }
    // The Pencil ends a selection and writes on; only a tap just ends it.
    if (k === 'swallow' && e.pointerType !== 'pen') return;
    startDraw(e);
    ender = k === 'swallow';
  }
  function claim(e) { note(e.pointerType + ' has the selection'); claimId = e.pointerId; claimType = e.pointerType; claimedAt(e.clientX, e.clientY); capture(e); }
  function claimedAt(x, y) { const q = C.toPage(x, y); claimAt = { x, y, px: q.x, py: q.y }; }
  // Once per frame, after the page has scrolled: where the pointer that has the
  // selection is on the page now, even if it was held still. Its own moves wait
  // for this too: told apart from the scrolling, they made the lasso a staircase.
  function follow() {
    if (claimId === null) return;
    const { x, y, px, py } = claimAt, q = C.toPage(x, y);
    if (Math.hypot(q.x - px, q.y - py) * C.scale() < 0.5) return;
    claimedAt(x, y);
    X().move(q);
  }
  // The selection's pointer has lifted: bring it up to date, then let it end.
  function endClaim() {
    if (trackDue) track();
    follow();
    claimId = null;
    X().up();
  }
  // Where the Pencil lifted. Safari tells it only with the lift itself, up to
  // 17 px past the last move of a fast stroke, whose end was missing. A small
  // step is left out: a dot stays a dot. The lift's own pressure is 0, so the last one counts.
  const LIFT_MIN = 2;
  function lastSample(e) {
    if (drawType !== 'pen' || !once || early.length) return;
    const b = hist[hist.length - 1], d = Math.hypot(e.clientX - b.x, e.clientY - b.y);
    note('  lifted ' + d.toFixed(1) + ' px and ' + (e.timeStamp - b.t).toFixed(0) + ' ms after the last move; the tip was ' + tipLen.toFixed(1) + ' px ahead');
    if (d < LIFT_MIN || !once.add([{ x: e.clientX, y: e.clientY, t: e.timeStamp }]).length) return;
    far = Math.max(far, Math.hypot(e.clientX - drawAt.x, e.clientY - drawAt.y));
    const q = pagePoint(e, timesOf([e])[0]);
    q.pr = penPr;
    P().move(q);
  }
  function endDraw() {
    drawId = null; drawType = '';
    if (early.length) early[early.length - 1].done = true;
    else if (ender && far < TAP_MOVE) P().cancel();
    else P().up();
    ender = false;
  }
  function dropDraw() {
    drawId = null; drawType = ''; ender = false;
    if (early.length) early.pop(); else P().cancel();
  }

  function startDraw(e) {
    drawId = e.pointerId; drawType = e.pointerType;
    hist = [{ x: e.clientX, y: e.clientY, t: e.timeStamp, pr: e.pressure }];
    penPr = Math.max(0.05, e.pressure || 0.5); tipLen = 0;
    drawAt = { t: performance.now(), x: e.clientX, y: e.clientY };
    lastT = e.timeStamp;
    once = Elab.model.unrepeated({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    capture(e);
    ender = false; far = 0;
    if (P().opening()) { early.push({ evs: [raw(e)], done: false }); return; }
    P().down(pagePoint(e), (e.buttons & 32) !== 0);
  }

  // The page has opened: strokes begun while it was opening are drawn now.
  const raw = (e, t = e.timeStamp) => ({ clientX: e.clientX, clientY: e.clientY, timeStamp: t, pointerType: e.pointerType, pressure: e.pressure, buttons: e.buttons });
  function pageOpen() {
    const l = early;
    early = [];
    for (const { evs, done } of l) {
      P().down(pagePoint(evs[0]), (evs[0].buttons & 32) !== 0);
      for (const e of evs.slice(1)) P().move(pagePoint(e));
      if (done) P().up();
    }
  }

  // ---------- pointers that went missing ----------
  // Touch events tell of the same Pencil touch, after its pointer events. If
  // the Pencil is on the page and no gesture has it, its pointerdown never came
  // or it was cancelled: draw from the touch events instead.
  const STRAY = -1;
  function strayPen(e) {
    for (const t of e.changedTouches) {
      if (t.touchType !== 'stylus' || !sc.contains(t.target)) continue;
      const ends = e.type === 'touchend' || e.type === 'touchcancel';
      const p = {
        type: e.type, pointerId: STRAY, pointerType: 'pen', button: 0, buttons: ends ? 0 : 1,
        clientX: t.clientX, clientY: t.clientY, pressure: t.force, timeStamp: e.timeStamp, preventDefault() {},
      };
      if (ends) { penOff = false; if (drawId === STRAY || claimId === STRAY) up(p); }
      else if (e.type === 'touchstart') penOff = false;
      if (ends || penOff) continue;
      if (drawId === STRAY || claimId === STRAY) { if (e.type === 'touchmove') move(p); }
      else if (drawType !== 'pen' && claimedBy() !== 'pen') { strays++; down(p); }
    }
  }
  // A finger lands and the Pencil isn't among the touches, yet it is still
  // drawing: its lift never came. End its stroke, and let the finger in.
  function penGone(e) {
    const l = [...e.touches];
    if (!l.some(t => t.touchType === 'direct') || l.some(t => t.touchType === 'stylus')) return;
    if (drawId !== null && drawType === 'pen') endDraw();
    else if (claimedBy() === 'pen') endClaim();
    else return;
    note('pen lift was missing');
    if (shut && down_.has(shut.pointerId)) touchDown(shut);
    shut = null;
  }
  const claimedBy = () => (claimId === null ? '' : claimType);

  // No touch is left on the screen: a pointer still held a moment later has
  // lost its lift, and would block drawing or undo from now on.
  function allUp(e) {
    if (e.touches.length) return;
    const n = landings;
    setTimeout(() => { if (landings === n) letGo(); }, 60);      // unless something has landed since
  }
  // Let go of the Pencil and every finger. A Pencil stroke is kept, a finger's dropped.
  function letGo() {
    if (drawId !== null && drawType !== 'mouse') { drawType === 'pen' ? endDraw() : dropDraw(); }
    if (claimId !== null && claimType !== 'mouse') { claimId = null; X().cancel(); }
    down_.clear(); refused.clear();
    twoTap.reset();
    if (!touches.size) return;
    touches.clear();
    clearTimeout(longT);
    tap = null; g = null; trackDue = false;
    if (!fling) release();
  }

  function undoTap() { U().undo(); U().undoHintSeen(); }

  // A finger that lands while another pointer has the selection scrolls the
  // page, in either mode; it never draws, taps or opens a menu.
  function scrollBeside(e) {
    if (e.clientY > innerHeight - BOTTOM) { note('  ignored: bottom edge'); return; }
    note('  scrolls beside the selection');
    stopFling();
    clearTimeout(longT);
    tap = null;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
    capture(e);
    regrab();
  }

  function touchDown(e) {
    const now = performance.now(), near = Math.hypot(e.clientX - penX, e.clientY - penY) < PALM_NEAR;
    // A palm while the Pencil draws. While it selects, a finger further away scrolls.
    if ((drawId !== null && drawType !== 'touch') || (claimedBy() === 'pen' && near)) { shut = e; note('  ignored: pen drawing'); return; }
    if (claimedBy() === 'pen') { scrollBeside(e); return; }
    const palm = near && now - penAt < PALM_MS;                // a palm by the Pencil
    if (!(near && now - inkAt < PALM_MS) &&
        twoTap.landed(e.pointerId, e.clientX, e.clientY, e.timeStamp, palm)) undoTap();
    if (palm) { refused.set(e.pointerId, { x: e.clientX, y: e.clientY, from: null }); note('  ignored for now: by the pen'); return; }
    if (e.clientY > innerHeight - BOTTOM && (!fingerDraws() || touches.size)) { note('  ignored: bottom edge'); return; }
    if (claimId !== null) { scrollBeside(e); return; }
    stopFling();
    if (!touches.size && drawId === null) {
      // In Finger mode a touch outside a selection ends it; in Apple Pencil
      // only mode fingers still scroll, and a tap outside ends it.
      const k = X().down(pagePoint(e), fingerDraws());
      if (k === 'take') { claim(e); return; }
      if (k === 'swallow') return;
    }
    const t = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY };

    if (drawType === 'touch' && drawId !== null) {
      // A second finger while one is drawing: a young stroke becomes a
      // two-finger gesture; an established one ignores the extra finger.
      const young = performance.now() - drawAt.t < DROP_MS ||
        Math.hypot(touches.get(drawId).x - drawAt.x, touches.get(drawId).y - drawAt.y) < DROP_MOVE;
      if (!young) return;
      dropDraw();
      touches.set(e.pointerId, t);
      capture(e);
      for (const o of touches.values()) { o.x0 = o.x; o.y0 = o.y; }
      tap = { n: touches.size, t0: performance.now(), moved: false };
      regrab();
      return;
    }

    touches.set(e.pointerId, t);
    capture(e);
    if (touches.size === 1) {
      tap = { n: 1, t0: performance.now(), moved: false };
      if (fingerDraws()) {
        startDraw(e);
        // Held still, it wasn't a dot: the menu opens there instead.
        clearTimeout(longT);
        const held = e.pointerId;
        longT = setTimeout(() => {
          if (drawId !== held || !tap || tap.n !== 1 || tap.moved) return;
          dropDraw();
          tap = null;
          touches.delete(held);
          U().holdMenu(t.x, t.y);
        }, LONG_MS);
        return;
      }
      clearTimeout(longT);
      const id = e.pointerId;
      longT = setTimeout(() => {
        if (!tap || tap.n !== 1 || tap.moved || !touches.has(id)) return;
        if (X().longPress(C.toPage(t.x, t.y))) {
          touches.delete(id); g = null; tap = null; samples = [];
          claimId = id; claimType = 'touch'; claimedAt(t.x, t.y);
        }
      }, LONG_MS);
    } else if (tap) {
      tap.n = Math.max(tap.n, touches.size);
      clearTimeout(longT);
    }
    regrab();
  }

  function move(e) {
    if (e.pointerType === 'pen') {
      penSeen(e);                                // hovering counts: the hand is coming
      // Hovering for a while, so its last lift never came.
      if (hovers(e) && drawType === 'pen' && penAt - inkAt > 100) { endDraw(); return; }
    }
    if (e.pointerType === 'touch') twoTap.moved(e.pointerId, e.clientX, e.clientY);
    if (refused.has(e.pointerId)) { late(e); return; }
    if (e.pointerId === claimId) { e.preventDefault(); claimAt.x = e.clientX; claimAt.y = e.clientY; C.schedule(); return; }
    const t = touches.get(e.pointerId);
    if (t) {
      t.x = e.clientX; t.y = e.clientY;
      if (tap && Math.hypot(t.x - t.x0, t.y - t.y0) > TAP_MOVE) { tap.moved = true; clearTimeout(longT); }
      if (e.pointerId === drawId) { drawMove(e); return; }
      trackDue = true;
      if (debug) debug.moves = (debug.moves || 0) + 1;
      C.schedule();
      return;
    }
    if (e.pointerId !== drawId) return;
    e.preventDefault();
    drawMove(e);
  }
  // A finger that landed right after a stroke, beside the Pencil, may be a palm.
  // Once the Pencil has been away for PALM_MS, a finger that goes on travelling
  // was scrolling all along. (It used to stay dead until it was lifted.) In
  // Finger mode one finger doesn't start drawing half way; two scroll.
  function late(e) {
    const r = refused.get(e.pointerId);
    r.x = e.clientX; r.y = e.clientY;
    if (performance.now() - penAt < PALM_MS || drawId !== null || claimId !== null) { r.from = null; return; }
    if (!r.from) r.from = { x: r.x, y: r.y };
    if (Math.hypot(r.x - r.from.x, r.y - r.from.y) < LATE_MOVE) return;
    if (fingerDraws() && refused.size + touches.size < 2) return;
    note('touch let in: scrolls');
    stopFling();
    for (const [id, o] of fingerDraws() ? [...refused] : [[e.pointerId, r]]) {
      refused.delete(id);
      touches.set(id, { x: o.x, y: o.y, x0: o.x, y0: o.y });
    }
    capture(e);
    tap = null;
    regrab();
  }
  // Behind ?debug: how many samples a second the browser hands over while
  // drawing, and how many per event (1 means no coalesced events).
  let debug = null;
  // Each raw sample is also drawn as a dot (red where it repeats the sample
  // before), cleared when the next stroke starts.
  function debugCount(e, evs) {
    if (debug === null) debug = new URLSearchParams(location.search).has('debug') ? { n: 0, ev: 0, tm: 0, dup: 0, t0: 0, el: null } : false;
    if (!debug) return;
    const now = performance.now();
    if (!debug.el) {
      debug.el = document.createElement('div');
      debug.el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9;font:12px ui-monospace,monospace;color:var(--sub);pointer-events:none';
      document.body.appendChild(debug.el);
      debug.cv = document.createElement('canvas');
      debug.cv.style.cssText = 'position:fixed;left:0;top:0;z-index:9;pointer-events:none';
      document.body.appendChild(debug.cv);
    }
    const cv = debug.cv, d = devicePixelRatio || 1;
    if (cv.width !== Math.round(innerWidth * d) || cv.height !== Math.round(innerHeight * d)) {
      cv.width = Math.round(innerWidth * d); cv.height = Math.round(innerHeight * d);
      cv.style.width = innerWidth + 'px'; cv.style.height = innerHeight + 'px';
    }
    const g = cv.getContext('2d');
    if (debug.stroke !== drawAt) { debug.stroke = drawAt; g.clearRect(0, 0, cv.width, cv.height); debug.prev = null; }
    const list = evs.length ? evs : [e];
    for (const ev of list) {
      const same = debug.prev && ev.clientX === debug.prev.x && ev.clientY === debug.prev.y;
      if (same) debug.dup++;
      g.fillStyle = same ? '#ff3b30' : '#8e8e93';
      g.fillRect(ev.clientX * d - 1.5 * d, ev.clientY * d - 1.5 * d, 3 * d, 3 * d);
      debug.prev = { x: ev.clientX, y: ev.clientY };
    }
    const k = list.length;
    if (now - debug.t0 > 1000) {
      if (debug.t0 && now - debug.t0 < 1200) {
        const sec = (now - debug.t0) / 1000;
        debug.el.textContent = e.pointerType + ': ' + Math.round(debug.n / sec) + ' samples/s, ' +
          Math.round(debug.ev / sec) + ' events/s, ' + Math.round(debug.tm / sec) + ' touchmove/s, ' + Math.round(debug.dup / sec) + ' repeats/s, coalesced ' +
          (e.getCoalescedEvents ? 'yes' : 'no') + ', strays ' + strays + lagText();
      }
      debug.t0 = now; debug.n = 0; debug.ev = 0; debug.tm = 0; debug.dup = 0;
    }
    debug.n += k; debug.ev++;
  }

  // Behind ?debug, while drawing: how old the newest sample is when it gets here,
  // how long drawing it takes, and for the browser's prediction and our own how
  // far ahead they reach and how far off they were once the pen got there.
  // ?debug&predict=own draws with ours even where the browser has one.
  const ownOnly = tracing && new URLSearchParams(location.search).get('predict') === 'own';
  let lag = null;
  const noLag = () => ({ n: 0, age: 0, work: 0, worst: 0, by: { browser: { n: 0, ms: 0, px: 0, off: 0 }, own: { n: 0, ms: 0, px: 0, off: 0 } }, due: [] });
  function debugLag(e, t0, guesses) {
    if (!lag || lag.stroke !== drawAt) { lag = lag || noLag(); lag.stroke = drawAt; lag.due = []; }
    const now = performance.now(), pen = hist[hist.length - 1], a = hist[0];
    lag.n++; lag.age += t0 - e.timeStamp; lag.work += now - t0; lag.worst = Math.max(lag.worst, now - t0);
    // Guesses whose time has come: where was the pen then?
    lag.due = lag.due.filter(g => {
      if (g.t > pen.t) return true;
      const i = hist.findIndex(h => h.t >= g.t);
      if (i > 0) {
        const p = hist[i - 1], q = hist[i], k = (g.t - p.t) / (q.t - p.t), b = lag.by[g.who];
        b.n++; b.ms += g.ms; b.px += g.px; b.off += Math.hypot(p.x + (q.x - p.x) * k - g.x, p.y + (q.y - p.y) * k - g.y);
      }
      return false;
    });
    const speed = pen.t > a.t ? Math.hypot(pen.x - a.x, pen.y - a.y) / (pen.t - a.t) : 0;
    if (speed < 0.1) return;
    for (const [who, x, y, at] of guesses) {
      const px = Math.hypot(x - pen.x, y - pen.y), ms = at > e.timeStamp ? at - e.timeStamp : px / speed;
      lag.due.push({ who, x, y, px, ms, t: pen.t + ms });
    }
  }
  function lagText() {
    if (!lag || !lag.n) return '';
    const l = lag, one = (who, b) => (b.n ? '; ' + who + ' predicts ' + (b.ms / b.n).toFixed(0) + ' ms, ' + (b.px / b.n).toFixed(1) + ' px, off by ' + (b.off / b.n).toFixed(1) + ' px' : '; ' + who + ' predicts nothing');
    lag = { ...noLag(), stroke: l.stroke, due: l.due };
    return ' | samples ' + (l.age / l.n).toFixed(1) + ' ms old, drawing ' + (l.work / l.n).toFixed(1) + ' ms (slowest ' + l.worst.toFixed(1) + ')' +
      one('Safari', l.by.browser) + one('ours', l.by.own) + (ownOnly ? ' (ours drawn)' : '');
  }

  // Behind ?debug, while scrolling: frames a second, frames that came late
  // (over 1.5 refreshes after the one before), the slowest page draw and
  // finger moves a second. The readout is shown after scrolling stops.
  function debugScroll() {
    if (debug === null) debug = new URLSearchParams(location.search).has('debug') ? { n: 0, ev: 0, tm: 0, dup: 0, t0: 0, el: null } : false;
    if (!debug) return;
    if (!debug.el) {
      debug.el = document.createElement('div');
      debug.el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9;font:12px ui-monospace,monospace;color:var(--sub);pointer-events:none';
      document.body.appendChild(debug.el);
    }
    const now = performance.now(), d = debug.sc || (debug.sc = { t0: now, at: now, frames: 0, late: 0, worst: 0, gaps: [] });
    if (now - d.at > 200) { d.t0 = now; d.frames = 0; d.late = 0; d.worst = 0; d.gaps = []; debug.moves = 0; }
    else {
      const gap = now - d.at;
      d.gaps.push(gap);
      if (d.gaps.length > 20) d.gaps.shift();
      const usual = [...d.gaps].sort((a, b) => a - b)[d.gaps.length >> 1];
      if (gap > usual * 1.5) d.late++;
    }
    d.at = now; d.frames++;
    d.worst = Math.max(d.worst, C.drawMs());
    clearTimeout(d.show);
    d.show = setTimeout(() => {
      const sec = (d.at - d.t0) / 1000;
      if (sec < 0.3) return;
      debug.el.textContent = 'scroll: ' + Math.round(d.frames / sec) + ' frames/s, ' + d.late + ' late of ' + d.frames +
        ', slowest draw ' + d.worst.toFixed(1) + ' ms, ' + Math.round((debug.moves || 0) / sec) + ' finger moves/s';
    }, 250);
  }

  // When each sample of a batch was taken (model.js, spread).
  let lastT = 0;
  let once = null;                        // leaves out samples delivered twice (model.js, unrepeated)
  function timesOf(l) {
    const at = Elab.model.spread(l.map(ev => ev.timeStamp), lastT);
    lastT = at[at.length - 1];
    return at;
  }

  function drawMove(e) {
    const t0 = tracing ? performance.now() : 0;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    if (debug !== false) debugCount(e, evs);
    const opening = early.length && early[early.length - 1].evs;
    far = Math.max(far, Math.hypot(e.clientX - drawAt.x, e.clientY - drawAt.y));
    const l = once.add((evs.length ? evs : [e]).map(ev => ({ x: ev.clientX, y: ev.clientY, t: ev.timeStamp, ev }))).map(q => q.ev);
    if (!l.length) return;
    const at = timesOf(l);
    for (const [i, ev] of l.entries()) {
      if (opening) opening.push(raw(ev, at[i]));
      else {
        // Leaving the glass, the Pencil can report 0: no pressure of its own, so the last one stays.
        const q = pagePoint(ev, at[i]);
        if (q.pen) { if (ev.pressure > 0) penPr = q.pr; else q.pr = penPr; }
        P().move(q);
      }
      const t = Math.max(ev.timeStamp, hist[hist.length - 1].t + SAMPLE_MS);
      hist.push({ x: ev.clientX, y: ev.clientY, t, pr: ev.pressure });
    }
    if (opening) return;
    // Speed from the last 24 ms: enough Pencil samples to be steady, recent
    // enough to follow a turn.
    while (hist.length > 2 && hist[hist.length - 1].t - hist[0].t > 24) hist.shift();
    // The tip: the pen's latest position (even when too close to keep), then
    // where it is going: the browser's prediction, or our own, which follows
    // the pen's speed and turning rate over the last few milliseconds
    // (model.js, predict). It is redrawn on every move, so a wrong guess lasts
    // one frame.
    let ahead = [e.clientX, e.clientY], ms = 0;
    const pred = e.getPredictedEvents ? e.getPredictedEvents() : [];
    const own = () => { const [ahead, most] = PREDICT[e.pointerType] || PREDICT.touch; return Elab.model.predict(hist, ahead, most); };
    if (pred.length && !ownOnly) {
      for (const ev of pred) ahead.push(ev.clientX, ev.clientY);
      ms = pred[pred.length - 1].timeStamp - e.timeStamp;
    } else {
      ahead.push(...own());
    }
    // No further than the pen will still be on the glass (model.js, liftIn).
    if (e.pointerType === 'pen') ahead = Elab.model.shorten(ahead, Elab.model.liftIn(hist) / (ms > 0 ? ms : PREDICT.pen[0]));
    const tip = [];
    tipLen = 0;
    for (let i = 0; i < ahead.length; i += 2) {
      const r = C.toPage(ahead[i], ahead[i + 1]); tip.push(r.x, r.y);
      if (i) tipLen += Math.hypot(ahead[i] - ahead[i - 2], ahead[i + 1] - ahead[i - 1]);
    }
    P().tip(tip);
    if (debug) {
      const guesses = [], ps = own(), n = ps.length, last = pred[pred.length - 1];
      if (last) guesses.push(['browser', last.clientX, last.clientY, last.timeStamp]);
      if (n) guesses.push(['own', ps[n - 2], ps[n - 1], 0]);
      debugLag(e, t0, guesses);
    }
  }

  function up(e) {
    if (e.pointerType === 'pen') penSeen(e);
    const cancelled = e.type === 'pointercancel' || e.type === 'touchcancel';
    note(e.pointerType + (cancelled ? ' CANCELLED' : ' up') + (e.pointerId === drawId && once.dropped ? ', ' + once.dropped + ' samples came twice' : ''));
    refused.delete(e.pointerId);
    // The first finger of a two-finger tap to lift leaves no dot and moves no selection.
    const ofTap = e.pointerType === 'touch' && twoTap.pending();
    if (e.pointerType === 'touch') {
      down_.delete(e.pointerId);
      twoTap.moved(e.pointerId, e.clientX, e.clientY);
      if (twoTap.lifted(e.pointerId, e.timeStamp, cancelled)) {
        clearTimeout(longT);
        if (e.pointerId === claimId) { claimId = null; X().cancel(); }
        if (e.pointerId === drawId) dropDraw();
        touches.delete(e.pointerId);
        tap = null;
        if (touches.size) regrab(); else { g = null; trackDue = false; release(); }
        undoTap();
        return;
      }
    }
    if (e.pointerId === claimId) {
      if (cancelled || (ofTap && twoTap.pending())) { claimId = null; X().cancel(); } else endClaim();
      return;
    }
    if (e.pointerId === drawId) {
      touches.delete(e.pointerId);
      clearTimeout(longT);
      tap = null;
      // A cancelled Pencil stroke stays (a Pencil is no palm), unless it came
      // from the screen's edge: that was a system gesture, such as Quick Note.
      const edge = drawAt.x < EDGE || drawAt.y < EDGE || drawAt.x > innerWidth - EDGE || drawAt.y > innerHeight - EDGE;
      if (cancelled && drawType === 'pen' && edge) penOff = true;
      if ((cancelled && (drawType !== 'pen' || edge)) || (ofTap && twoTap.pending())) dropDraw(); else { if (!cancelled) lastSample(e); endDraw(); }
      return;
    }
    if (!touches.has(e.pointerId)) return;
    if (trackDue) track();
    touches.delete(e.pointerId);
    if (touches.size) { regrab(); return; }
    clearTimeout(longT);
    const pinched = g && g.pinched;
    g = null;
    release();
    const tp = tap; tap = null;
    const quick = tp && !tp.moved && !pinched && performance.now() - tp.t0 < TAP_MS && e.type !== 'pointercancel';
    if (quick && tp.n === 1) { U().fingerTap(e.clientX, e.clientY); return; }
    if (!pinched) startFling();
  }

  // ---------- touch pan and pinch ----------
  // The page point under the fingers' centre stays under it; the spread of the
  // first two fingers sets the zoom. Nothing moves until the fingers pass
  // PAN_SLOP or PINCH_SLOP; the gesture then starts from where they are.
  function spread() {
    const pts = [...touches.values()];
    let x = 0, y = 0;
    for (const p of pts) { x += p.x; y += p.y; }
    x /= pts.length; y /= pts.length;
    const d = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return { x, y, d };
  }
  function regrab() {
    if (trackDue) track();
    if (!touches.size) return;
    const c = spread();
    const a = C.toPage(c.x, c.y);
    const was = g || {};
    g = {
      ax: a.x, ay: a.y, z0: C.zoom(), d0: c.d, cx: c.x, cy: c.y,
      panning: !!was.panning, zooming: !!was.zooming && touches.size > 1, pinched: !!was.pinched,
    };
    samples = [];
  }
  function track() {
    trackDue = false;
    if (debug !== false) debugScroll();
    if (!g) return;
    const c = spread();
    const two = touches.size > 1 && g.d0 > 20;
    const pinch = two && !g.zooming && Math.abs(c.d - g.d0) > Math.max(PINCH_PX, g.d0 * PINCH_SLOP);
    // Start panning, or start zooming, from where the fingers are now, so the page doesn't jump.
    const restart = () => {
      const a = C.toPage(c.x, c.y);
      g.ax = a.x; g.ay = a.y; g.z0 = C.zoom(); g.d0 = c.d;
    };
    if (!g.panning) {
      if (!pinch && Math.hypot(c.x - g.cx, c.y - g.cy) <= PAN_SLOP) return;
      // A pan keeps its first anchor, so the page catches up with the
      // fingers instead of trailing them by PAN_SLOP; a pinch starts from here.
      if (pinch) restart();
      g.panning = true;
      C.hold(true);
      if (touches.size > 1) U().scrollHintSeen();
    } else if (pinch) {
      restart();
    }
    if (pinch) g.zooming = g.pinched = true;
    const z = g.zooming && two ? g.z0 * (c.d / g.d0) : g.z0;
    C.zoomTo(z, g.ax, g.ay, c.x, c.y);
    const now = performance.now(), v = C.scroll();
    samples.push({ t: now, x: v.x, y: v.y });
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
  }

  // Momentum after a flick, decelerating like iOS scrolling.
  function startFling() {
    if (samples.length < 2) return;
    const a = samples[0], b = samples[samples.length - 1], dt = b.t - a.t;
    if (dt <= 0 || performance.now() - b.t > 60) return;
    let vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    if (Math.hypot(vx, vy) < 0.1) return;
    const v = C.scroll();
    let x = v.x, y = v.y, last = performance.now();
    C.hold(true);
    const step = now => {
      if (debug !== false) debugScroll();
      const d = Math.min(32, now - last); last = now;
      x += vx * d; y += vy * d;
      C.scrollTo(x, y);
      const k = Math.pow(0.998, d);
      vx *= k; vy *= k;
      fling = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : 0;
      if (!fling) release();
    };
    fling = requestAnimationFrame(step);
  }
  // The hidden scroller catches up (canvas.js, hold) only once the glass has
  // been clear for a moment. It used to be resized and scrolled just as a
  // finger or the Pencil landed, which can make Safari drop that touch.
  const CLEAR_MS = 250;
  let releaseT = 0;
  function release() {
    clearTimeout(releaseT);
    releaseT = setTimeout(() => {
      if (down_.size || touches.size || drawId !== null || claimId !== null || fling) release();
      else C.hold(false);
    }, CLEAR_MS);
  }

  // Scroll to (x, y) in CSS px and call `done` there. Any touch stops it.
  function glideTo(x, y, ms, done) {
    stopFling();
    const a = C.scroll(), t0 = performance.now();
    C.hold(true);
    const step = now => {
      const k = ms ? Math.min(1, Math.max(0, now - t0) / ms) : 1, e = 1 - (1 - k) ** 3;
      C.scrollTo(a.x + (x - a.x) * e, a.y + (y - a.y) * e);
      fling = k < 1 ? requestAnimationFrame(step) : 0;
      if (!fling) { release(); done(); }
    };
    fling = requestAnimationFrame(step);
  }
  function stopFling() { if (fling) { cancelAnimationFrame(fling); release(); } fling = 0; }

  // ---------- desktop: Ctrl/⌘ + wheel (Chrome and Firefox trackpad pinch) ----------
  function wheel(e) {
    if (!e.ctrlKey && !e.metaKey) {                   // plain wheel scrolls natively
      if (!fling && !touches.size) C.hold(false);
      return;
    }
    e.preventDefault();
    stopFling();
    const a = C.toPage(e.clientX, e.clientY);
    const unit = e.deltaMode === 1 ? 0.05 : e.deltaMode === 2 ? 1 : 0.01;
    C.zoomTo(C.zoom() * Math.exp(-e.deltaY * unit), a.x, a.y, e.clientX, e.clientY);
  }

  // Safari's gesture events: trackpad pinch on a Mac. On iPad the same events
  // come from two fingers, which the pointer handlers already deal with, or
  // ignore on purpose (a palm): any finger on the screen means they're not
  // from a trackpad. (Letting them through made pinches fight themselves.)
  function gesture(e) {
    e.preventDefault();
    if (down_.size || touches.size || e.type === 'gestureend') { tg = null; return; }
    if (e.type === 'gesturestart') {
      stopFling();
      const a = C.toPage(e.clientX, e.clientY);
      tg = { z0: C.zoom(), ax: a.x, ay: a.y };
    } else if (tg) {
      C.zoomTo(tg.z0 * e.scale, tg.ax, tg.ay, e.clientX, e.clientY);
    }
  }

  // ---------- keyboard ----------
  function zoomCentre(f) {
    stopFling();
    const { w, h } = C.size();
    const a = C.toPage(w / 2, h / 2);
    C.zoomTo(f === 0 ? 1 : C.zoom() * f, a.x, a.y, w / 2, h / 2);
  }
  function key(e) {
    const t = e.target;
    const tag = t && t.tagName;
    if ((tag === 'INPUT' && t.type !== 'checkbox' && t.type !== 'range' && t.type !== 'color') || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;
    if (!P().current()) return;                       // Home: no page shortcuts
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? U().redo() : U().undo(); }
    else if (mod && k === 'y') { e.preventDefault(); U().redo(); }
    else if (mod && k === 'a') { e.preventDefault(); X().selectAll(); }
    else if (mod && k === 'c') { if (X().has()) { e.preventDefault(); X().copy(); } }
    else if (mod && k === 'x') { if (X().has()) { e.preventDefault(); X().copy(); X().remove(); } }
    else if (mod && k === 'v') { e.preventDefault(); X().paste(); }
    else if (mod && k === 'd') { if (X().has()) { e.preventDefault(); X().duplicate(); } }
    else if ((k === 'backspace' || k === 'delete') && X().has()) { e.preventDefault(); X().remove(); }
    else if (k === 'escape' && (X().has() || X().armed())) X().end();
    else if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomCentre(1.25); }
    else if (mod && k === '-') { e.preventDefault(); zoomCentre(0.8); }
    else if (mod && k === '0') { e.preventDefault(); zoomCentre(0); }
    else if (mod || e.altKey) return;
    else if (k === 'p') U().setTool('pen');
    else if (k === 'e') U().setTool('eraser');
    else if (k === '1' || k === '2' || k === '3') U().selectPen(Number(k) - 1);
  }

  window.Elab.input = { init, pageOpen, glideTo, note: tracing ? note : null, fingerDrawing: () => drawType === 'touch' };
})();
