/* Elaboramus input: Apple Pencil and mouse draw; fingers scroll and pinch to
   zoom (with momentum); trackpad pinch and Ctrl/⌘ + wheel zoom; keyboard
   shortcuts. Touches are ignored while the Pencil is down (palm rejection). */
(function () {
  'use strict';
  const C = Elab.canvas;
  const P = () => Elab.page;

  let sc;
  let drawId = null;                  // pointer drawing or erasing
  const touches = new Map();          // touch pointerId -> {x, y}
  let g = null;                       // touch gesture: anchor page point, start zoom and spread
  let samples = [];                   // recent scroll positions, for momentum
  let fling = 0;
  let tg = null;                      // Safari trackpad pinch

  function init(scroller) {
    sc = scroller;
    sc.addEventListener('pointerdown', down);
    sc.addEventListener('pointermove', move);
    sc.addEventListener('pointerup', up);
    sc.addEventListener('pointercancel', up);
    // No native touch behaviour on the page: no scroll, zoom, selection or Scribble.
    for (const t of ['touchstart', 'touchmove']) sc.addEventListener(t, e => e.preventDefault(), { passive: false });
    sc.addEventListener('wheel', wheel, { passive: false });
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, gesture, { passive: false });
    addEventListener('keydown', key);
  }

  const capture = e => { try { sc.setPointerCapture(e.pointerId); } catch (err) {} };
  function pagePoint(e) {
    const q = C.toPage(e.clientX, e.clientY);
    q.pr = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5) : 0.5;
    return q;
  }

  // ---------- pointers ----------
  function down(e) {
    if (e.pointerType === 'touch') {
      if (drawId !== null) return;                       // a palm while the Pencil draws
      stopFling();
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      capture(e);
      regrab();
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drawId !== null) return;
    e.preventDefault();
    if (e.pointerType === 'pen' && touches.size) { touches.clear(); g = null; }   // the palm landed first
    stopFling();
    drawId = e.pointerId;
    capture(e);
    P().down(pagePoint(e), (e.buttons & 32) !== 0);
  }

  function move(e) {
    const t = touches.get(e.pointerId);
    if (t) {
      t.x = e.clientX; t.y = e.clientY;
      track();
      return;
    }
    if (e.pointerId !== drawId) return;
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    for (const ev of evs.length ? evs : [e]) P().move(pagePoint(ev));
  }

  function up(e) {
    if (touches.has(e.pointerId)) {
      touches.delete(e.pointerId);
      if (touches.size) regrab();
      else { const pinched = g && g.pinched; g = null; if (!pinched) startFling(); }
      return;
    }
    if (e.pointerId !== drawId) return;
    drawId = null;
    P().up();
  }

  // ---------- touch pan and pinch ----------
  // The page point under the fingers' centre stays under it; the spread of the
  // first two fingers sets the zoom.
  function spread() {
    const pts = [...touches.values()];
    let x = 0, y = 0;
    for (const p of pts) { x += p.x; y += p.y; }
    x /= pts.length; y /= pts.length;
    const d = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return { x, y, d };
  }
  function regrab() {
    const c = spread();
    const a = C.toPage(c.x, c.y);
    g = { ax: a.x, ay: a.y, z0: C.zoom(), d0: c.d, pinched: g ? g.pinched : false };
    samples = [];
  }
  function track() {
    if (!g) return;
    const c = spread();
    let z = g.z0;
    if (touches.size > 1 && g.d0 > 20) {
      z = g.z0 * (c.d / g.d0);
      if (Math.abs(c.d / g.d0 - 1) > 0.03) g.pinched = true;
    }
    C.zoomTo(z, g.ax, g.ay, c.x, c.y);
    const now = performance.now();
    samples.push({ t: now, x: sc.scrollLeft, y: sc.scrollTop });
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
  }

  // Momentum after a flick, decelerating like iOS scrolling.
  function startFling() {
    if (samples.length < 2) return;
    const a = samples[0], b = samples[samples.length - 1], dt = b.t - a.t;
    if (dt <= 0 || performance.now() - b.t > 60) return;
    let vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    if (Math.hypot(vx, vy) < 0.1) return;
    let x = sc.scrollLeft, y = sc.scrollTop, last = performance.now();
    const step = now => {
      const d = Math.min(32, now - last); last = now;
      x += vx * d; y += vy * d;
      sc.scrollLeft = x; sc.scrollTop = y;
      const k = Math.pow(0.998, d);
      vx *= k; vy *= k;
      fling = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : 0;
    };
    fling = requestAnimationFrame(step);
  }
  function stopFling() { if (fling) cancelAnimationFrame(fling); fling = 0; }

  // ---------- desktop: Ctrl/⌘ + wheel (Chrome and Firefox trackpad pinch) ----------
  function wheel(e) {
    if (!e.ctrlKey && !e.metaKey) return;             // plain wheel scrolls natively
    e.preventDefault();
    stopFling();
    const a = C.toPage(e.clientX, e.clientY);
    const unit = e.deltaMode === 1 ? 0.05 : e.deltaMode === 2 ? 1 : 0.01;
    C.zoomTo(C.zoom() * Math.exp(-e.deltaY * unit), a.x, a.y, e.clientX, e.clientY);
  }

  // Safari's gesture events: trackpad pinch on a Mac. On iPad the same events
  // come from two fingers, which the pointer handlers already deal with.
  function gesture(e) {
    e.preventDefault();
    if (touches.size || e.type === 'gestureend') { tg = null; return; }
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
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
    if (!P().current()) return;                       // Home: no page shortcuts
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? P().redo() : P().undo(); }
    else if (mod && k === 'y') { e.preventDefault(); P().redo(); }
    else if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomCentre(1.25); }
    else if (mod && k === '-') { e.preventDefault(); zoomCentre(0.8); }
    else if (mod && k === '0') { e.preventDefault(); zoomCentre(0); }
    else if (mod || e.altKey) return;
    else if (k === 'p') Elab.ui.setTool('pen');
    else if (k === 'e') Elab.ui.setTool('eraser');
  }

  window.Elab.input = { init };
})();
