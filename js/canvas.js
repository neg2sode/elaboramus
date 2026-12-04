/* Elaboramus canvas: the view (page units, scaling to the window, zoom and
   scroll) and drawing strokes, from Paper's renderer. */
(function () {
  'use strict';
  const M = Elab.model;

  const MAX_CSS_W = 1400;          // wider windows centre the page
  const ZOOM_MIN = 1, ZOOM_MAX = 6;

  let cv, ctx, sc, space;
  let W = 0, H = 0, DPR = 1;
  let zoom = 1, s = 1, cw = M.PAGE_W;   // s: CSS px per page unit; cw: page width in CSS px
  let list = [], live = null, bottom = 0;
  let pageColor = '#f7f7f7';
  const shown = new Map();

  function init(canvas, scroller, spacer) {
    cv = canvas; ctx = cv.getContext('2d'); sc = scroller; space = spacer;
    readTheme();
    resize();
    addEventListener('resize', resize);
    sc.addEventListener('scroll', () => {
      if (sc.scrollTop + H * 2 > space.offsetHeight) grow();
      schedule();
    }, { passive: true });
  }

  // ---------- theme ----------
  function readTheme() {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--page').trim();
    pageColor = /^#[0-9a-f]{3,8}$/i.test(v) ? v : '#f7f7f7';
    shown.clear();
  }
  // The colour a stroke shows in on this page colour.
  function show(c) {
    let d = shown.get(c);
    if (!d) { d = M.displayColor(c, pageColor); shown.set(c, d); }
    return d;
  }

  // ---------- view ----------
  const clampZoom = z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z || 1));
  const wide = () => cw > W + 0.5;
  const left = () => (wide() ? -sc.scrollLeft : (W - cw) / 2);

  function layout() {
    s = (Math.min(W, MAX_CSS_W) / M.PAGE_W) * zoom;
    cw = M.PAGE_W * s;
    sc.style.overflowX = wide() ? 'auto' : 'hidden';
    space.style.width = wide() ? cw + 'px' : '1px';
    grow();
  }

  // The page grows downward without limit: keep room below the ink and the view.
  function grow(minTop) {
    const top = Math.max(sc.scrollTop, minTop || 0);
    const need = Math.max(bottom * s + H * 1.5, top + H * 3, H * 3);
    if (Math.abs(parseFloat(space.style.height || 0) - need) > 1) space.style.height = need + 'px';
  }

  function resize() {
    const v = getView();
    DPR = window.devicePixelRatio || 1;
    W = innerWidth; H = innerHeight;
    cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    layout();
    place(v.x * s, v.y * s);
    render();
  }

  function place(x, y) {
    grow(y);
    sc.scrollTop = y;
    sc.scrollLeft = wide() ? x : 0;
  }

  // Page-unit view, saved with the page: top-left corner and zoom.
  function getView() {
    return { x: wide() ? sc.scrollLeft / s : 0, y: sc.scrollTop / s, zoom };
  }
  function setView(v) {
    v = v || {};
    zoom = clampZoom(v.zoom);
    layout();
    place((v.x || 0) * s, (v.y || 0) * s);
    schedule();
  }

  // Zoom so that page point (ax, ay) sits under window point (cx, cy).
  // Panning is the same call with an unchanged zoom.
  function zoomTo(z, ax, ay, cx, cy) {
    zoom = clampZoom(z);
    layout();
    place(ax * s - cx, ay * s - cy);
    schedule();
  }

  const toPage = (cx, cy) => ({ x: (cx - left()) / s, y: (cy + sc.scrollTop) / s });

  // ---------- strokes ----------
  function setList(l) {
    list = l;
    let b = 0;
    for (const st of list) if (st.b[3] > b) b = st.b[3];
    bottom = b;
    grow();
    schedule();
  }
  function setLive(st) { live = st; if (!st) schedule(); }

  // A stroke is drawn as: head line, smoothed quadratic pieces, tail line.
  function line(st, x1, y1, x2, y2, pr) {
    ctx.lineWidth = M.widthAt(st, pr);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  function head(st) { const p = st.p; line(st, p[0], p[1], (p[0] + p[3]) / 2, (p[1] + p[4]) / 2, p[2]); }
  function piece(st, k) {
    const p = st.p, i = k * 3;
    ctx.lineWidth = M.widthAt(st, p[i + 2]);
    ctx.beginPath();
    ctx.moveTo((p[i - 3] + p[i]) / 2, (p[i - 2] + p[i + 1]) / 2);
    ctx.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 3]) / 2, (p[i + 1] + p[i + 4]) / 2);
    ctx.stroke();
  }
  function tail(st) {
    const p = st.p, i = p.length - 3;
    line(st, (p[i - 3] + p[i]) / 2, (p[i - 2] + p[i + 1]) / 2, p[i], p[i + 1], p[i + 2]);
  }
  function dot(st) {
    const p = st.p;
    ctx.beginPath(); ctx.arc(p[0], p[1], M.widthAt(st, p[2]) / 2, 0, Math.PI * 2); ctx.fill();
  }
  function style(st) {
    ctx.strokeStyle = ctx.fillStyle = show(st.c);
    ctx.lineCap = ctx.lineJoin = 'round';
  }
  function drawStroke(st, done) {
    const n = st.p.length / 3;
    style(st);
    if (n === 1) { if (done) dot(st); return; }
    head(st);
    for (let k = 1; k < n - 1; k++) piece(st, k);
    if (done) tail(st);
  }

  const pageTransform = () => ctx.setTransform(DPR * s, 0, 0, DPR * s, DPR * left(), -DPR * sc.scrollTop);

  function render() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = pageColor;
    ctx.fillRect(0, 0, cv.width, cv.height);
    pageTransform();
    const x0 = -left() / s, x1 = (W - left()) / s;
    const y0 = sc.scrollTop / s, y1 = (sc.scrollTop + H) / s;
    for (const st of list) {
      const b = st.b;
      if (b[1] < y1 && b[3] > y0 && b[0] < x1 && b[2] > x0) drawStroke(st, true);
    }
    if (live && live.p.length) drawStroke(live, false);
  }
  let raf = 0;
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }

  // Paint only the newly settled piece of the live stroke.
  function paintLive() {
    if (!live) return;
    pageTransform();
    style(live);
    const k = live.p.length / 3;
    if (k === 2) head(live); else if (k > 2) piece(live, k - 2);
  }

  window.Elab.canvas = {
    init, readTheme, show, render, schedule,
    getView, setView, zoomTo, toPage,
    setList, setLive, paintLive,
    scale: () => s,
    zoom: () => zoom,
    size: () => ({ w: W, h: H }),
  };
})();
