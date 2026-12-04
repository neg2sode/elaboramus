/* Elaboramus canvas: the view (page units, scaling to the window, zoom and
   scroll), drawing strokes (from Paper's renderer), other tabs' and people's
   live strokes, and off-screen renders for thumbnails and export. */
(function () {
  'use strict';
  const M = Elab.model;

  const MAX_CSS_W = 1400;          // wider windows centre the page
  const ZOOM_MIN = 1, ZOOM_MAX = 6;
  const LIVE_TTL = 4000;           // a live stroke with no news for this long is dropped

  let cv, ctx, sc, space;
  let W = 0, H = 0, DPR = 1;
  let zoom = 1, s = 1, cw = M.PAGE_W;   // s: CSS px per page unit; cw: page width in CSS px
  let list = [], live = null, bottom = 0;
  const others = new Map();             // live strokes from other tabs or people: id -> {c, w, p, at}
  let pageColor = '#f7f7f7', dark = false;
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
    dark = M.contrast(pageColor, '#000000') < M.contrast(pageColor, '#ffffff');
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

  // Live strokes from elsewhere (another tab now, other people later).
  function setOther(id, st) {
    if (st) { st.at = performance.now(); others.set(id, st); } else others.delete(id);
    schedule();
  }
  function clearOthers() { others.clear(); schedule(); }

  // A stroke is drawn as: head line, smoothed quadratic pieces, tail line.
  function line(g, st, x1, y1, x2, y2, pr) {
    g.lineWidth = M.widthAt(st, pr);
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
  }
  function head(g, st) { const p = st.p; line(g, st, p[0], p[1], (p[0] + p[3]) / 2, (p[1] + p[4]) / 2, p[2]); }
  function piece(g, st, k) {
    const p = st.p, i = k * 3;
    g.lineWidth = M.widthAt(st, p[i + 2]);
    g.beginPath();
    g.moveTo((p[i - 3] + p[i]) / 2, (p[i - 2] + p[i + 1]) / 2);
    g.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 3]) / 2, (p[i + 1] + p[i + 4]) / 2);
    g.stroke();
  }
  function tail(g, st) {
    const p = st.p, i = p.length - 3;
    line(g, st, (p[i - 3] + p[i]) / 2, (p[i - 2] + p[i + 1]) / 2, p[i], p[i + 1], p[i + 2]);
  }
  function dot(g, st) {
    const p = st.p;
    g.beginPath(); g.arc(p[0], p[1], M.widthAt(st, p[2]) / 2, 0, Math.PI * 2); g.fill();
  }
  function style(g, st, colorOf) {
    g.strokeStyle = g.fillStyle = colorOf(st.c);
    g.lineCap = g.lineJoin = 'round';
  }
  function drawStroke(g, st, done, colorOf) {
    const n = st.p.length / 3;
    style(g, st, colorOf || show);
    if (n === 1) { if (done) dot(g, st); return; }
    head(g, st);
    for (let k = 1; k < n - 1; k++) piece(g, st, k);
    if (done) tail(g, st);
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
      if (b[1] < y1 && b[3] > y0 && b[0] < x1 && b[2] > x0) drawStroke(ctx, st, true);
    }
    const now = performance.now();
    for (const [id, st] of others) {
      if (now - st.at > LIVE_TTL) { others.delete(id); continue; }
      if (st.p.length) drawStroke(ctx, st, true);
    }
    if (live && live.p.length) drawStroke(ctx, live, false);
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
    style(ctx, live, show);
    const k = live.p.length / 3;
    if (k === 2) head(ctx, live); else if (k > 2) piece(ctx, live, k - 2);
  }

  // ---------- off-screen renders ----------
  // Draw page units [y0, y0 + h) of `strokes`, k pixels per unit, onto a new
  // canvas with the page colour behind (the current light or dark look).
  function renderRegion(strokes, k, y0, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(M.PAGE_W * k));
    c.height = Math.max(1, Math.round(h * k));
    const g = c.getContext('2d');
    g.fillStyle = pageColor;
    g.fillRect(0, 0, c.width, c.height);
    g.setTransform(k, 0, 0, k, 0, -y0 * k);
    for (const st of strokes) {
      const b = st.b || (st.b = M.bbox(st));
      if (b[1] < y0 + h && b[3] > y0) drawStroke(g, st, true);
    }
    return c;
  }

  // Bottom of the ink in page units (0 for an empty page).
  function inkBottom(strokes) {
    let b = 0;
    for (const st of strokes) { const bb = st.b || (st.b = M.bbox(st)); if (bb[3] > b) b = bb[3]; }
    return b;
  }

  // Thumbnail: the top of the page (or of the ink, when it starts further down),
  // in the card's 4:3 shape. Resolves to a PNG Blob.
  const THUMB_W = 480, THUMB_H = 360;
  function thumbnail(strokes) {
    const h = (M.PAGE_W * THUMB_H) / THUMB_W;
    let top = Infinity;
    for (const st of strokes) { const bb = st.b || (st.b = M.bbox(st)); if (bb[1] < top) top = bb[1]; }
    const y0 = top === Infinity || top < h * 0.6 ? 0 : Math.max(0, top - 40);
    // At thumbnail size a medium line would be under a pixel: draw the ink twice as thick.
    const bold = strokes.map(st => ({ c: st.c, w: st.w * 2, p: st.p, b: st.b }));
    const c = renderRegion(bold, THUMB_W / M.PAGE_W, y0, h);
    return new Promise(res => c.toBlob(b => res(b), 'image/png'));
  }

  window.Elab.canvas = {
    init, readTheme, show, render, schedule,
    getView, setView, zoomTo, toPage,
    setList, setLive, paintLive, setOther, clearOthers,
    renderRegion, inkBottom, thumbnail,
    isDark: () => dark,
    pageColor: () => pageColor,
    scale: () => s,
    zoom: () => zoom,
    size: () => ({ w: W, h: H }),
  };
})();
