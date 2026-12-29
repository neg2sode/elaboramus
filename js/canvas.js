/* Elaboramus canvas: the view (page units, scaling to the window, zoom and
   scroll), drawing strokes (from Paper's renderer), the live stroke on its own
   layer, other tabs' and people's live strokes, the selection overlay, and
   off-screen renders for thumbnails and export.

   Translucent strokes: every finished stroke is a single path, filled or
   stroked once at its opacity, so it never darkens where pieces meet. The live
   stroke is drawn solid, a piece at a time, on its own layer whose CSS opacity
   is the pen's. */
(function () {
  'use strict';
  const M = Elab.model;

  const MAX_CSS_W = 1400;          // wider windows centre the page
  const ZOOM_MIN = 1, ZOOM_MAX = 6;
  const LIVE_TTL = 4000;           // a live stroke with no news for this long is dropped

  let cv, ctx, lv, lctx, tv, tctx, lwrap, sc, space;
  // The view's scroll offset in CSS px, kept exactly: the scroller's own
  // scrollTop/scrollLeft are rounded, and reading them back mid-pinch made the
  // page wobble under the fingers. Native scrolling (wheel, scroll bars) is
  // adopted when it moves the scroller by a pixel or more.
  let vx = 0, vy = 0;
  // While fingers pan or pinch (and during momentum), the hidden scroller is
  // left alone: resizing and scrolling it every frame is slow on iOS and made
  // pinching stutter. Everything draws from vx, vy; the scroller catches up
  // when the gesture ends.
  let held = false;
  let W = 0, H = 0, DPR = 1;
  let zoom = 1, s = 1, cw = M.PAGE_W;   // s: CSS px per page unit; cw: page width in CSS px
  let list = [], live = null, bottom = 0;
  const others = new Map();             // live strokes from other tabs or people: id -> {c, w, p, at}
  let overlay = null;                   // selection, lasso and space preview (select.js)
  let eraser = null;                    // the area eraser's ring while it erases: {x, y, r} in page units
  const renderHooks = [];
  let pageColor = '#f7f7f7', subColor = '#636366', raisedColor = '#fcfcfc', lineColor = 'rgba(0,0,0,.08)', dark = false;
  const tags = new Map();               // name tags fading after a partner lifts the pen: id -> {name, x, y, until}
  const TAG_FADE = 1000;
  const shown = new Map();

  // liveCanvas: the stroke being drawn, settled pieces only; tipCanvas: its
  // newest piece and the predicted points ahead of the pen, redrawn on every
  // move. Both sit in one wrapper whose CSS opacity is the pen's, so where they
  // meet a translucent stroke doesn't darken.
  function init(canvas, liveCanvas, tipCanvas, scroller, spacer) {
    cv = canvas; ctx = cv.getContext('2d');
    // desynchronized: low-latency drawing where the browser offers it.
    lv = liveCanvas; lctx = lv.getContext('2d', { desynchronized: true }) || lv.getContext('2d');
    tv = tipCanvas; tctx = tv.getContext('2d', { desynchronized: true }) || tv.getContext('2d');
    lwrap = lv.parentElement;
    sc = scroller; space = spacer;
    readTheme();
    resize();
    addEventListener('resize', resize);
    sc.addEventListener('scroll', () => {
      if (!held && (Math.abs(sc.scrollTop - Math.round(vy)) >= 1 || Math.abs(sc.scrollLeft - Math.round(vx)) >= 1)) {
        vy = sc.scrollTop; vx = wide() ? sc.scrollLeft : 0;
      }
      if (vy + H * 2 > space.offsetHeight) grow();
      schedule();
    }, { passive: true });
  }

  // ---------- theme ----------
  function readTheme() {
    dirty = true;
    const css = getComputedStyle(document.documentElement);
    const v = css.getPropertyValue('--page').trim();
    pageColor = /^#[0-9a-f]{3,8}$/i.test(v) ? v : '#f7f7f7';
    subColor = css.getPropertyValue('--sub').trim() || '#636366';
    raisedColor = css.getPropertyValue('--raised').trim() || '#fcfcfc';
    lineColor = css.getPropertyValue('--line').trim() || 'rgba(0,0,0,.08)';
    dark = M.contrast(pageColor, '#000000') < M.contrast(pageColor, '#ffffff');
    shown.clear();
  }
  // The colour a stroke shows in on this page colour.
  function show(c) {
    let d = shown.get(c);
    if (!d) { d = M.displayColor(c, pageColor); shown.set(c, d); }
    return d;
  }
  const alphaOf = hex8 => parseInt(hex8.slice(7, 9), 16) / 255;

  // ---------- view ----------
  const clampZoom = z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z || 1));
  const wide = () => cw > W + 0.5;
  const left = () => (wide() ? -vx : (W - cw) / 2);

  function layout() {
    s = (Math.min(W, MAX_CSS_W) / M.PAGE_W) * zoom;
    cw = M.PAGE_W * s;
    if (!held) sizeScroller();
  }
  function sizeScroller() {
    sc.style.overflowX = wide() ? 'auto' : 'hidden';
    space.style.width = wide() ? cw + 'px' : '1px';
    grow();
  }
  function hold(on) {
    if (held === !!on) return;
    held = !!on;
    if (!held) { sizeScroller(); place(vx, vy); }
  }

  // The page grows downward without limit: keep room below the ink and the view.
  function grow(minTop) {
    const top = Math.max(vy, minTop || 0);
    const need = Math.max(bottom * s + H * 1.5, top + H * 3, H * 3);
    if (Math.abs(parseFloat(space.style.height || 0) - need) > 1) space.style.height = need + 'px';
  }

  function resize() {
    const v = getView();
    DPR = window.devicePixelRatio || 1;
    W = innerWidth; H = innerHeight;
    for (const c of [cv, lv, tv]) { c.width = Math.round(W * DPR); c.height = Math.round(H * DPR); }
    tipRect = null;
    for (const c of [cv, lv, tv]) { c.style.width = W + 'px'; c.style.height = H + 'px'; }
    layout();
    place(v.x * s, v.y * s);
    render();
  }

  function place(x, y) {
    vy = Math.max(0, y);
    vx = wide() ? Math.min(Math.max(0, x), cw - W) : 0;
    if (held) return;
    grow(vy);
    sc.scrollTop = vy;
    sc.scrollLeft = vx;
  }

  // Page-unit view, saved with the page: top-left corner and zoom.
  function getView() {
    return { x: wide() ? vx / s : 0, y: vy / s, zoom };
  }
  function setView(v) {
    v = v || {};
    zoom = clampZoom(v.zoom);
    layout();
    place((v.x || 0) * s, (v.y || 0) * s);
    invalidate();
  }

  // Zoom so that page point (ax, ay) sits under window point (cx, cy).
  // Panning is the same call with an unchanged zoom.
  function zoomTo(z, ax, ay, cx, cy) {
    zoom = clampZoom(z);
    layout();
    place(ax * s - cx, ay * s - cy);
    schedule();
  }

  const toPage = (cx, cy) => ({ x: (cx - left()) / s, y: (cy + vy) / s });
  const toScreen = (x, y) => ({ x: x * s + left(), y: y * s - vy });
  // Scroll to CSS px offsets (momentum scrolling).
  function scrollTo(x, y) { place(x, y); schedule(); }

  // ---------- strokes ----------
  function setList(l) {
    list = l;
    let b = 0;
    for (const st of list) if (st.b[3] > b) b = st.b[3];
    bottom = b;
    grow();
    invalidate();
  }
  // One stroke added at the end of the list (a stroke just drawn here: it
  // sorts last). It is drawn on top of what is there, which gives the same
  // pixels as drawing the page again; the end of a stroke no longer redraws
  // the whole window.
  let added = [];
  function appended(l) {
    list = l;
    const st = l[l.length - 1];
    if (st.b[3] > bottom) { bottom = st.b[3]; grow(); }
    if (!dirty) added.push(st);
    schedule();
  }
  // The live stroke is cleared on the next render, together with the commit,
  // so it never blinks out for a frame.
  function setLive(st) {
    live = st;
    if (st) lwrap.style.opacity = String(alphaOf(show(st.c)));
    tip = null;
    schedule();
  }

  // Strokes (a set of ids) that the scribble under way would rub out: they
  // show faint, and so does the scribble, which goes with them. Null for none.
  const FAINT = 0.22, FAINT_LIVE = 0.45;
  let faint = null;
  function setFaint(ids) {
    if (!ids && !faint) return;
    if (ids && faint && ids.size === faint.size && [...ids].every(id => faint.has(id))) return;
    faint = ids;
    if (live) lwrap.style.opacity = String(alphaOf(show(live.c)) * (ids ? FAINT_LIVE : 1));
    invalidate();
  }

  // Live strokes from elsewhere (another tab now, other people later).
  // With `fade`, a removed stroke leaves its name tag for about a second.
  function setOther(id, st, fade) {
    if (st) { st.at = performance.now(); others.set(id, st); tags.delete(id); }
    else {
      const old = others.get(id);
      if (fade && old && old.name && old.p.length >= 3) {
        const n = old.p.length;
        tags.set(id, { name: old.name, x: old.p[n - 3], y: old.p[n - 2], until: performance.now() + TAG_FADE });
      }
      others.delete(id);
    }
    invalidate();
  }
  function clearOthers() { others.clear(); tags.clear(); invalidate(); }

  // A small grey tag with the person's name, just past their pen tip.
  function drawTag(name, x, y, alpha) {
    const p = toScreen(x, y);
    ctx.save();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.font = '500 13px -apple-system, system-ui, sans-serif';
    const w = Math.ceil(ctx.measureText(name).width) + 20, h = 26, tx = p.x + 10, ty = p.y + 10;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(tx, ty, w, h, 13) : ctx.rect(tx, ty, w, h);
    ctx.fillStyle = raisedColor; ctx.fill();
    ctx.strokeStyle = lineColor; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = subColor;
    ctx.textBaseline = 'middle';
    ctx.fillText(name, tx + 10, ty + h / 2 + 0.5);
    ctx.restore();
  }

  // ---------- stroke paths ----------
  // Each finished stroke keeps its path (in page units) until it changes, so
  // scrolling and zooming only fill paths. A pen without pressure is one
  // round-capped line; with pressure, the exact outline of circles along the
  // centre line (model.js), filled once. Either way a translucent stroke
  // paints every pixel once, so it never darkens where it crosses itself.
  function pathSink(path) {
    return {
      band(...v) { path.moveTo(v[0], v[1]); for (let i = 2; i < 12; i += 2) path.lineTo(v[i], v[i + 1]); path.closePath(); },
      circle(x, y, r) { path.moveTo(x + r, y); path.arc(x, y, r, 0, Math.PI * 2); path.closePath(); },
      poly(v) { path.moveTo(v[0], v[1]); for (let i = 2; i < v.length; i += 2) path.lineTo(v[i], v[i + 1]); path.closePath(); },
    };
  }
  // The centre line of a uniform stroke, pieces [k0, k1).
  function centreLine(path, st, k0, k1) {
    const p = st.p, n = p.length / 3;
    const mx = i => (p[i * 3] + p[i * 3 + 3]) / 2, my = i => (p[i * 3 + 1] + p[i * 3 + 4]) / 2;
    for (let k = k0; k < k1; k++) {
      if (k === 0) { path.moveTo(p[0], p[1]); path.lineTo(mx(0), my(0)); }
      else {
        if (k === k0) path.moveTo(mx(k - 1), my(k - 1));
        if (k === n - 1) path.lineTo(p[k * 3], p[k * 3 + 1]);
        else path.quadraticCurveTo(p[k * 3], p[k * 3 + 1], mx(k), my(k));
      }
    }
  }
  // { path, line: width or 0 for a filled outline }, cached per stroke object
  // (strokes are replaced, never changed, except live ones, which grow).
  const paths = new WeakMap();
  function strokePath(st) {
    const n = st.p.length / 3;
    const hit = paths.get(st);
    if (hit && hit.n === st.p.length && hit.w === st.w) return hit;
    const path = new Path2D();
    let line = 0;
    if (n > 1 && M.uniform(st)) {
      line = M.widthAt(st, st.p[2]);
      centreLine(path, st, 0, n);
    } else {
      M.outline(M.sampleStroke(st), pathSink(path));
    }
    const sp = { path, line, n: st.p.length, w: st.w };
    paths.set(st, sp);
    return sp;
  }
  function paint(g, sp, color) {
    if (sp.line) {
      g.strokeStyle = color; g.lineWidth = sp.line; g.lineCap = g.lineJoin = 'round';
      g.stroke(sp.path);
    } else {
      g.fillStyle = color;
      g.fill(sp.path);
    }
  }

  // Draw a finished stroke on g, at its opacity.
  function drawStroke(g, st) {
    const col = show(st.c), a = alphaOf(col) * (faint && g === ctx && faint.has(st.id) ? FAINT : 1);
    const sp = strokePath(st);
    if (a >= 0.999) { paint(g, sp, col.slice(0, 7)); return; }
    const was = g.globalAlpha;
    g.globalAlpha = was * a;
    paint(g, sp, col.slice(0, 7));
    g.globalAlpha = was;
  }

  // Pieces [k0, k1) of the live stroke, solid, on its own layer (whose CSS
  // opacity is the pen's).
  function livePieces(g, st, k0, k1, color) {
    if (k1 <= k0) return;
    const path = new Path2D();
    if (M.uniform(st)) {
      centreLine(path, st, k0, k1);
      g.strokeStyle = color; g.lineWidth = M.widthAt(st, st.p[2]); g.lineCap = g.lineJoin = 'round';
      g.stroke(path);
    } else {
      M.outline(M.sampleStroke(st, k0, k1), pathSink(path), true);
      g.fillStyle = color;
      g.fill(path);
    }
  }

  // The page sits on whole device pixels, so a scroll can move what is
  // already drawn instead of drawing it again (see draw).
  const offX = () => Math.round(DPR * left()), offY = () => Math.round(-DPR * vy);
  const pageTransform = g => g.setTransform(DPR * s, 0, 0, DPR * s, offX(), offY());

  // Drawing the whole page every frame made scrolling slow on pages with a
  // lot of ink. When only the scroll position changed since the last frame,
  // the canvas shifts its own pixels and clears the strip that came into
  // view. Anything else (ink, zoom, selection, people's live strokes, the
  // eraser ring, the theme, the window) sets `dirty` and the page is drawn
  // in full.
  //
  // The ink in those strips is drawn gradually: at most FILL_MS a frame,
  // the rest on the frames after. Drawing a strip whole could take 19 ms on
  // a full page (over a frame at 60 a second, a visible hitch); now the
  // scroll keeps its pace and the ink at the leading edge comes in a few
  // frames late. `pending` holds groups of strips still being filled, each
  // with the index in `list` it has reached; strips added to a group that
  // hasn't started yet join it, so a long stroke crossing many thin strips
  // is drawn once.
  const FILL_MS = 3;
  let dirty = true, last = null, pending = [];
  function invalidate() { dirty = true; schedule(); }
  function render() { dirty = true; draw(); }

  let drawMs = 0;                         // how long the last draw took (?debug)
  function draw() {
    const t0 = performance.now();
    drawPage(t0);
    drawMs = performance.now() - t0;
  }
  // Most scroll frames don't move pixels at all: the page canvas is moved
  // with a CSS transform (the GPU's job, nearly free), and the edge it
  // uncovers shows the page background, the same colour as the paper. Every
  // SHIFT_EVERY frames, or after SHIFT_MAX CSS px, the pixels are shifted for
  // real and the strip's ink drawn (gradually, see fill). (cox, coy) is the
  // view offset the canvas's pixels are drawn for.
  const SHIFT_EVERY = 4, SHIFT_MAX = 128;
  let cox = 0, coy = 0, since = 0;
  const contentTransform = g => g.setTransform(DPR * s, 0, 0, DPR * s, cox, coy);
  let cssDx = 0, cssDy = 0;
  function offsetCanvas(dx, dy) {
    if (dx === cssDx && dy === cssDy) return;
    cssDx = dx; cssDy = dy;
    cv.style.transform = dx || dy ? 'translate(' + dx / DPR + 'px,' + dy / DPR + 'px)' : '';
  }

  function drawPage(t0) {
    const ox = offX(), oy = offY();
    const quiet = !overlay && !others.size && !tags.size && !eraser;
    const dx = ox - cox, dy = oy - coy;
    if (!dirty && quiet && last && last.s === s && last.w === cv.width && last.h === cv.height &&
        Math.abs(dx) < cv.width / 2 && Math.abs(dy) < cv.height / 2 && !(added.length && pending.length)) {
      since++;
      const max = SHIFT_MAX * DPR;
      if (dx || dy) {
        if (added.length || since >= SHIFT_EVERY || Math.abs(dx) >= max || Math.abs(dy) >= max) {
          shift(dx, dy);
          since = 0;
        } else {
          schedule();                  // shift within SHIFT_EVERY frames, even if the scroll stops
        }
      }
      if (added.length) {
        contentTransform(ctx);
        for (const st of added) drawStroke(ctx, st);
      }
    } else {
      full();
    }
    added = [];
    dirty = false;
    last = { s, w: cv.width, h: cv.height };
    offsetCanvas(ox - cox, oy - coy);
    if (pending.length) {
      fill(t0);
      if (pending.length) schedule();
    }
    drawLive();
    for (const fn of renderHooks) fn();
  }

  // Move the page's pixels by (dx, dy) device px and clear what came into
  // view; its ink is drawn by fill.
  function shift(dx, dy) {
    const Wd = cv.width, Hd = cv.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(cv, dx, dy);
    ctx.globalCompositeOperation = 'source-over';
    cox += dx; coy += dy;
    const rects = [];
    if (dy < 0) rects.push([0, Hd + dy, Wd, -dy]); else if (dy > 0) rects.push([0, 0, Wd, dy]);
    if (dx < 0) rects.push([Wd + dx, 0, -dx, Hd]); else if (dx > 0) rects.push([0, 0, dx, Hd]);
    ctx.fillStyle = pageColor;
    for (const r of rects) ctx.fillRect(r[0], r[1], r[2], r[3]);
    // Strips still being filled moved with the pixels; drop those now off the canvas.
    for (const g of pending) {
      for (const r of g.rects) { r[0] += dx; r[1] += dy; }
      g.rects = g.rects.filter(r => r[0] < Wd && r[1] < Hd && r[0] + r[2] > 0 && r[1] + r[3] > 0);
    }
    pending = pending.filter(g => g.rects.length);
    const lastG = pending[pending.length - 1];
    if (lastG && lastG.next === 0) lastG.rects.push(...rects);
    else pending.push({ rects, next: 0 });
  }

  // Draw the ink of pending strips, oldest first, until FILL_MS have passed
  // since the frame began (at least one stroke a frame, so it always moves on).
  function fill(t0) {
    const k = DPR * s, ox = cox, oy = coy;
    let drew = false;
    while (pending.length) {
      const g = pending[0];
      const boxes = g.rects.map(r => [(r[0] - ox) / k, (r[1] - oy) / k, (r[0] + r[2] - ox) / k, (r[1] + r[3] - oy) / k]);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      for (const r of g.rects) ctx.rect(r[0], r[1], r[2], r[3]);
      ctx.clip();
      contentTransform(ctx);
      let out = false;
      for (; g.next < list.length; g.next++) {
        const b = list[g.next].b;
        let hit = false;
        for (const q of boxes) if (b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]) { hit = true; break; }
        if (!hit) continue;
        if (drew && performance.now() - t0 > FILL_MS) { out = true; break; }
        drawStroke(ctx, list[g.next]);
        drew = true;
      }
      ctx.restore();
      if (out) return;
      pending.shift();
    }
  }

  function full() {
    pending = [];
    cox = offX(); coy = offY(); since = 0;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = pageColor;
    ctx.fillRect(0, 0, cv.width, cv.height);
    pageTransform(ctx);
    const x0 = -left() / s, x1 = (W - left()) / s;
    const y0 = vy / s, y1 = (vy + H) / s;
    const visible = (b, dx, dy) => b[1] + dy < y1 && b[3] + dy > y0 && b[0] + dx < x1 && b[2] + dx > x0;
    const ov = overlay, lifted = ov && ov.ids && (ov.dx || ov.dy) ? ov.ids : null;
    for (const st of list) {
      if (lifted && lifted.has(st.id)) continue;
      if (visible(st.b, 0, 0)) drawStroke(ctx, st);
    }
    // A selection being moved, or the page below an added space, drawn where it will land.
    if (lifted) {
      ctx.translate(ov.dx, ov.dy);
      for (const st of list) if (lifted.has(st.id) && visible(st.b, ov.dx, ov.dy)) drawStroke(ctx, st);
      pageTransform(ctx);
    }
    const now = performance.now();
    for (const [id, st] of others) {
      if (now - st.at > LIVE_TTL) { others.delete(id); continue; }
      if (st.p.length) { st.b = M.bbox(st); drawStroke(ctx, st); }
    }
    if (ov) drawOverlay(ov);
    if (eraser) {
      ctx.save();
      ctx.lineWidth = 1.2 / s;
      ctx.strokeStyle = subColor;
      ctx.beginPath(); ctx.arc(eraser.x, eraser.y, eraser.r, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
    for (const st of others.values()) {
      const n = st.p.length;
      if (st.name && n >= 3) drawTag(st.name, st.p[n - 3], st.p[n - 2], 1);
    }
    for (const [id, t] of tags) {
      const left = t.until - now;
      if (left <= 0) { tags.delete(id); continue; }
      drawTag(t.name, t.x, t.y, Math.min(1, left / 400));
    }
    if (tags.size) invalidate();
  }

  // The live stroke, solid on its own layer (cleared only when it has ink:
  // clearing a whole screen every frame isn't free).
  let liveInk = false;
  function drawLive() {
    if (liveInk) {
      lctx.setTransform(1, 0, 0, 1, 0, 0);
      lctx.clearRect(0, 0, lv.width, lv.height);
      liveInk = false;
    }
    if (live && live.p.length) {
      pageTransform(lctx);
      const n = live.p.length / 3;
      // Everything settled so far: every piece but the tail (a lone point is a dot).
      livePieces(lctx, live, 0, n === 1 ? 1 : n - 1, show(live.c).slice(0, 7));
      live.drawn = n === 1 ? 0 : n - 1;
      liveInk = true;
    }
    paintTip();
  }
  // Hooks run at the start of each frame, before it is drawn: touch panning
  // and pinching settle once per frame, after every finger has moved.
  const frameHooks = [];
  let raf = 0;
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      for (const fn of frameHooks) fn();   // may move the view; raf is still set, so no second frame
      raf = 0;
      draw();
    });
  }

  // Paint only the newly settled pieces of the live stroke.
  function paintLive() {
    if (!live) return;
    const n = live.p.length / 3, from = live.drawn || 0;
    if (n < 2 || n - 1 <= from) return;
    pageTransform(lctx);
    livePieces(lctx, live, from, n - 1, show(live.c).slice(0, 7));
    live.drawn = n - 1;
    liveInk = true;
  }

  // The tip of the live stroke: its newest piece, which paintLive leaves for
  // the next point, drawn now through the pen's latest position and the
  // points the browser predicts ahead of it ([x, y, …] in page units, at the
  // last pressure). Cleared and redrawn on every move, never saved.
  // Only the area the last tip covered is cleared (clearing the whole layer
  // on every pen move cost time on large screens).
  let tip = null, tipRect = null;
  function setTip(pts) { tip = pts; paintTip(); }
  function paintTip() {
    tctx.setTransform(1, 0, 0, 1, 0, 0);
    if (tipRect) { tctx.clearRect(tipRect[0], tipRect[1], tipRect[2], tipRect[3]); tipRect = null; }
    if (!live || !live.p.length) return;
    const p = live.p, d = live.drawn || 0;
    const from = Math.max(0, d - 1);
    const ext = { c: live.c, w: live.w, p: p.slice(from * 3) };
    if (tip) {
      const pr = p[p.length - 1];
      for (let i = 0; i + 1 < tip.length; i += 2) {
        const L = ext.p.length;
        if (Math.hypot(tip[i] - ext.p[L - 3], tip[i + 1] - ext.p[L - 2]) > 0.05) ext.p.push(tip[i], tip[i + 1], pr);
      }
    }
    const m = ext.p.length / 3;
    const k0 = d - from;
    if (m < 2 || k0 >= m) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ext.p.length; i += 3) {
      const x = ext.p[i], y = ext.p[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const pad = live.w * 0.85 + 2 / s;
    const a = toScreen(x0 - pad, y0 - pad), b = toScreen(x1 + pad, y1 + pad);
    tipRect = [Math.floor(a.x * DPR) - 1, Math.floor(a.y * DPR) - 1, Math.ceil((b.x - a.x) * DPR) + 3, Math.ceil((b.y - a.y) * DPR) + 3];
    pageTransform(tctx);
    livePieces(tctx, ext, k0, m, show(live.c).slice(0, 7));
  }

  // ---------- selection overlay ----------
  // { ids: Set, dx, dy, lasso: [x, y, ...] open, line: y }
  function setOverlay(o) { overlay = o; invalidate(); }
  function drawOverlay(o) {
    ctx.save();
    ctx.lineWidth = 1.4 / s;
    ctx.setLineDash([6 / s, 5 / s]);
    ctx.strokeStyle = subColor;
    const path = (pts, close) => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += 2) i ? ctx.lineTo(pts[i], pts[i + 1]) : ctx.moveTo(pts[i], pts[i + 1]);
      if (close) ctx.closePath();
    };
    if (o.lasso && o.lasso.length >= 4) { path(o.lasso, false); ctx.stroke(); }
    if (o.line !== undefined && o.line !== null) {
      const xa = -left() / s, xb = (W - left()) / s;
      for (const y of o.dy ? [o.line, o.line + o.dy] : [o.line]) {
        ctx.beginPath(); ctx.moveTo(xa, y); ctx.lineTo(xb, y); ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ---------- off-screen renders ----------
  // Draw page units [x0, x0 + w) × [y0, y0 + h) of `strokes`, k pixels per
  // unit, onto a new canvas with the page colour behind (the current light or
  // dark look). Without x0 and w, the page's whole width.
  function renderRegion(strokes, k, y0, h, x0 = 0, w = M.PAGE_W) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    const g = c.getContext('2d');
    g.fillStyle = pageColor;
    g.fillRect(0, 0, c.width, c.height);
    g.setTransform(k, 0, 0, k, -x0 * k, -y0 * k);
    for (const st of strokes) {
      const b = st.b || (st.b = M.bbox(st));
      if (b[1] < y0 + h && b[3] > y0 && b[0] < x0 + w && b[2] > x0) drawStroke(g, st);
    }
    return c;
  }

  // Bottom of the ink in page units (0 for an empty page).
  function inkBottom(strokes) {
    let b = 0;
    for (const st of strokes) { const bb = st.b || (st.b = M.bbox(st)); if (bb[3] > b) b = bb[3]; }
    return b;
  }

  // The part of the page a saved view {x, y, zoom} shows in this window, in
  // page units: its top-left corner and width.
  function viewRegion(v) {
    v = v || {};
    const k = (Math.min(W, MAX_CSS_W) / M.PAGE_W) * clampZoom(v.zoom);
    const w = Math.min(M.PAGE_W, W / k);
    return { x: Math.min(Math.max(0, v.x || 0), M.PAGE_W - w), y: Math.max(0, v.y || 0), w };
  }

  // Thumbnail: what the page showed when it was left (the top of its view, at
  // the view's width), in the card's 4:3 shape. A page never opened (no view)
  // shows its top, or the top of its ink when that starts further down.
  // Resolves to a PNG Blob.
  const THUMB_W = 480, THUMB_H = 360;
  function thumbnail(strokes, view) {
    if (!view) {
      const h = (M.PAGE_W * THUMB_H) / THUMB_W;
      let top = Infinity;
      for (const st of strokes) { const bb = st.b || (st.b = M.bbox(st)); if (bb[1] < top) top = bb[1]; }
      view = { x: 0, y: top === Infinity || top < h * 0.6 ? 0 : Math.max(0, top - 40), zoom: 1 };
    }
    const r = viewRegion(view);
    // At thumbnail size a medium line on the whole page width would be under a
    // pixel: draw the ink up to twice as thick, less when zoomed in.
    const f = Math.max(1, (2 * r.w) / M.PAGE_W);
    const bold = strokes.map(st => { const b = { c: st.c, w: st.w * f, p: st.p }; b.b = M.bbox(b); return b; });
    const c = renderRegion(bold, THUMB_W / r.w, r.y, (r.w * THUMB_H) / THUMB_W, r.x, r.w);
    return new Promise(res => c.toBlob(b => res(b), 'image/png'));
  }
  // Which thumbnail a page record needs: look, clock and view.
  const thumbKey = (clock, view) => (dark ? 'd' : 'l2') + ':' + (clock || 0) +
    (view ? ':' + [view.x, view.y, view.zoom].map(n => Math.round((n || 0) * 10) / 10).join(',') : '');

  // Where a saved view puts the visible page in this window (CSS px): its
  // left edge and width.
  function viewBox(v) {
    const pw = Math.min(W, MAX_CSS_W) * clampZoom(v && v.zoom);
    return pw > W + 0.5 ? { x: 0, w: W } : { x: (W - pw) / 2, w: pw };
  }

  // A still of the window as the page shows it now, for the zoom out to Home,
  // and where the visible part of the page sits in it (CSS px).
  function snapshot() {
    const c = document.createElement('canvas');
    c.width = cv.width; c.height = cv.height;
    c.getContext('2d').drawImage(cv, 0, 0);
    c.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px';
    if (cv.style.transform) c.style.transform = cv.style.transform;
    return { canvas: c, x: Math.max(0, left()), w: Math.min(cw, W), W, H };
  }

  window.Elab.canvas = {
    init, readTheme, show, render, schedule,
    getView, setView, zoomTo, scrollTo, toPage, toScreen,
    scroll: () => ({ x: vx, y: vy }),
    hold,
    onFrame: fn => frameHooks.push(fn),
    setList, appended, setLive, setFaint, paintLive, setTip, setOther, clearOthers, setOverlay,
    setEraser(e) { eraser = e; invalidate(); },
    onRender: fn => renderHooks.push(fn),
    renderRegion, inkBottom, thumbnail, thumbKey, snapshot, viewBox,
    isDark: () => dark,
    pageColor: () => pageColor,
    scale: () => s,
    drawMs: () => drawMs,
    zoom: () => zoom,
    size: () => ({ w: W, h: H }),
  };
})();
