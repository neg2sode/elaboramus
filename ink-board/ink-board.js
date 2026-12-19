/* Ink board: an inline handwriting board for web pages, tuned for iPad with
   Apple Pencil and for Mac with a trackpad or mouse. Strokes are saved in the
   browser (IndexedDB) under a board id and come back when the page opens
   again. No dependencies, no server.

     import { createBoard } from './ink-board.js';
     const board = createBoard(document.querySelector('#notes'), { id: 'plan-2026-12-14' });

   The engine is the Elaboramus one (js/canvas.js, js/input.js, js/page.js):
   input smoothing and tip prediction for low latency, pressure that changes
   only as the pen travels, palm rejection near the Pencil, two-finger scroll,
   pinch zoom and tap-to-undo, translucent ink that never darkens where it
   overlaps, and scrolling that moves drawn pixels instead of redrawing.
   README.md documents the options, methods, events and storage. */

import * as M from './core.js';
import * as S from './store.js';

// ---------- defaults ----------
const COLORS = ['#1d1d1fff', '#2554c7ff', '#2f8f4eff', '#b8891aff', '#c93a2eff', '#c26a128c'];
const WIDTHS = [{ name: 'Fine', w: 1.2 }, { name: 'Medium', w: 2.2 }, { name: 'Bold', w: 4.5 }, { name: 'Broad', w: 9 }];
const PENS = [
  { color: '#1d1d1fff', width: 2.2, pressure: true },     // ink, medium
  { color: '#c26a128c', width: 9, pressure: false },      // orange at 55%, broad (a highlighter)
  { color: '#2554c7ff', width: 1.2, pressure: true },     // blue, fine
];
const ERASE_SIZES = [{ name: 'Small', r: 6 }, { name: 'Medium', r: 14 }, { name: 'Large', r: 28 }];   // CSS px radius
const STROKE_ERASE_R = 10;

// ---------- feel (the values Elaboramus runs with, tested on iPad) ----------
const SMOOTH_MS = 10, PEN_SMOOTH_MS = 20, PRESSURE_MS = 25, SAMPLE_MS = 4;
const END_RUN = 16;   // CSS px at the end of a stroke that may narrow but not widen (M.settleEnd)
const MIN_STEP = 1;                              // CSS px between kept points
const PREDICT = { pen: [24, 40], touch: [14, 28], mouse: [14, 28] };   // ms ahead, at most CSS px
const TAP_MS = 300, TAP_MOVE = 10;
const DROP_MS = 180, DROP_MOVE = 18;             // a finger stroke this young becomes a two-finger gesture
const PALM_MS = 500, PALM_NEAR = 350;            // touches this soon after the Pencil, this close (CSS px), are a palm
const PAN_SLOP = 10, PINCH_SLOP = 0.06;
const ZOOM_MIN = 1, ZOOM_MAX = 6;
const UNDO_MAX = 200;
const FILL_MS = 3, SHIFT_EVERY = 4, SHIFT_MAX = 128;

const CHANNEL = 'ink-board';
const ID_RE = /^[\w.:@\/-]{1,200}$/;

// ---------- stylesheet (once per document) ----------
const CSS = `
.ink-board{--ib-paper:#f7f7f7;--ib-raised:#fcfcfc;--ib-text:#1d1d1f;--ib-sub:#636366;--ib-icon:#3a3a3c;--ib-active:#e9e9e9;--ib-line:rgba(0,0,0,.08);--ib-line2:rgba(0,0,0,.18);--ib-switch:#1d1d1f;
  position:absolute;inset:0;overflow:hidden;background:var(--ib-paper);color:var(--ib-text);outline:none;
  font:14px -apple-system,system-ui,sans-serif;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
.ink-board[data-theme=dark]{--ib-paper:#1a1a1a;--ib-raised:#212121;--ib-text:#f2f2f2;--ib-sub:#a1a1a6;--ib-icon:#d8d8dc;--ib-active:#2e2e2e;--ib-line:rgba(255,255,255,.10);--ib-line2:rgba(255,255,255,.22);--ib-switch:#fff}
@media (prefers-color-scheme:dark){.ink-board:not([data-theme=light]){--ib-paper:#1a1a1a;--ib-raised:#212121;--ib-text:#f2f2f2;--ib-sub:#a1a1a6;--ib-icon:#d8d8dc;--ib-active:#2e2e2e;--ib-line:rgba(255,255,255,.10);--ib-line2:rgba(255,255,255,.22);--ib-switch:#fff}}
.ink-board:focus-visible{box-shadow:inset 0 0 0 2px var(--ib-line2)}
.ink-board .ib-surface{position:absolute;inset:0;touch-action:none;cursor:crosshair}
.ink-board canvas{position:absolute;left:0;top:0;display:block}
.ink-board .ib-live{position:absolute;inset:0;pointer-events:none}
.ink-board .ib-bar{position:absolute;top:10px;right:10px;display:flex;gap:2px;padding:4px;background:var(--ib-raised);border:1px solid var(--ib-line);border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
.ink-board button{all:unset;box-sizing:border-box;cursor:pointer}
.ink-board .ib-btn{width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;color:var(--ib-icon)}
.ink-board .ib-btn[aria-pressed=true]{background:var(--ib-active)}
.ink-board .ib-btn:disabled{opacity:.35;cursor:default}
.ink-board .ib-btn svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.ink-board .ib-dot{border-radius:50%}
.ink-board .ib-sep{width:1px;margin:8px 3px;background:var(--ib-line)}
.ink-board .ib-panel{position:absolute;top:66px;right:10px;width:248px;padding:16px;background:var(--ib-raised);border:1px solid var(--ib-line);border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.14);display:flex;flex-direction:column;gap:14px}
.ink-board .ib-panel[hidden]{display:none}
.ink-board .ib-row{display:flex;justify-content:space-between}
.ink-board .ib-swatch{width:32px;height:32px;border-radius:50%;box-shadow:inset 0 0 0 1px var(--ib-line2)}
.ink-board .ib-swatch[aria-checked=true]{box-shadow:0 0 0 2px var(--ib-raised),0 0 0 4px var(--ib-text)}
.ink-board .ib-width{width:50px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center}
.ink-board .ib-width[aria-checked=true],.ink-board .ib-seg[aria-checked=true]{background:var(--ib-active)}
.ink-board .ib-width span{display:block;width:28px;border-radius:9px;background:var(--ib-icon)}
.ink-board .ib-seg{flex:1;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:var(--ib-text)}
.ink-board .ib-switch{display:flex;align-items:center;justify-content:space-between;color:var(--ib-text);cursor:pointer}
.ink-board .ib-switch input{appearance:none;-webkit-appearance:none;margin:0;width:44px;height:26px;border-radius:13px;background:var(--ib-line2);position:relative;cursor:pointer;transition:background .15s}
.ink-board .ib-switch input::after{content:"";position:absolute;top:2px;left:2px;width:22px;height:22px;border-radius:50%;background:var(--ib-raised);box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .15s}
.ink-board .ib-switch input:checked{background:var(--ib-switch)}
.ink-board .ib-switch input:checked::after{transform:translateX(18px)}
.ink-board button:focus-visible,.ink-board input:focus-visible{outline:2px solid var(--ib-text);outline-offset:2px}
@media (prefers-reduced-motion:reduce){.ink-board *{transition:none!important}}`;

function injectStyle() {
  if (document.getElementById('ink-board-style')) return;
  const st = document.createElement('style');
  st.id = 'ink-board-style';
  st.textContent = CSS;
  document.head.appendChild(st);
}

const ICONS = {
  eraser: '<path d="M8.5 19.5h11"/><path d="M4.9 15.3 14.6 5.6a2 2 0 0 1 2.8 0l2.9 2.9a2 2 0 0 1 0 2.8l-8.2 8.2H8.5l-3.6-3.6a.4.4 0 0 1 0-.6z"/><path d="m10.2 10 5.7 5.7"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// Ids for strokes drawn by this board instance: a fresh random client per
// instance keeps ids unique across tabs and boards without coordination.
const newClient = () => M.randomId(8);

// ---------- the board ----------
export function createBoard(host, options) {
  if (!host || !host.nodeType) throw new TypeError('createBoard: give it an element');
  const opts = Object.assign({
    id: '', toolbar: true, input: 'auto', storage: true, pageWidth: 1000,
    theme: 'auto', paper: '', pens: null,
  }, options || {});
  if (!ID_RE.test(String(opts.id))) throw new TypeError('createBoard: id must be 1-200 characters of letters, digits and . : @ / _ -');
  const ID = String(opts.id);
  const PAGE_W = opts.pageWidth > 0 ? Number(opts.pageWidth) : 1000;
  const keep = !!opts.storage;
  injectStyle();

  // ---------- DOM ----------
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  const root = document.createElement('div');
  root.className = 'ink-board';
  root.tabIndex = 0;
  if (opts.theme === 'light' || opts.theme === 'dark') root.dataset.theme = opts.theme;
  root.setAttribute('role', 'application');
  root.setAttribute('aria-roledescription', 'writing board');
  root.setAttribute('aria-label', opts.label || 'Writing board');
  const surface = document.createElement('div');
  surface.className = 'ib-surface';
  const cv = document.createElement('canvas');
  const lwrap = document.createElement('div');
  lwrap.className = 'ib-live';
  const lv = document.createElement('canvas'), tv = document.createElement('canvas');
  lwrap.append(lv, tv);
  surface.append(cv, lwrap);
  root.append(surface);
  host.append(root);
  const ctx = cv.getContext('2d');
  const lctx = lv.getContext('2d', { desynchronized: true }) || lv.getContext('2d');
  const tctx = tv.getContext('2d', { desynchronized: true }) || tv.getContext('2d');

  // Everything removed again by destroy().
  const cleanups = [];
  const listen = (target, type, fn, o) => { target.addEventListener(type, fn, o); cleanups.push(() => target.removeEventListener(type, fn, o)); };

  // ---------- events ----------
  const handlers = new Map();
  function on(type, fn) {
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(fn);
    return () => handlers.get(type).delete(fn);
  }
  function emit(type, detail) {
    const set = handlers.get(type);
    if (set) for (const fn of [...set]) { try { fn(detail); } catch (e) { console.error(e); } }
  }

  // ---------- state ----------
  const client = newClient();
  let seq = 1;
  let sh = M.sheet(), clk = M.clock(0);
  let list = [];                    // strokes in drawing order, each with its bbox `b`
  let bottom = 0;                   // bottom of the ink, board units
  let undoSt = [], redoSt = [], undoDirty = false;
  let edited = 0, loaded = false, destroyed = false;
  let tool = 'pen', active = 0, eraseMode = 'stroke', eraseSize = 1;
  let pens = (Array.isArray(opts.pens) && opts.pens.length ? opts.pens : PENS).slice(0, 3).map(normPen);
  while (pens.length < 3) pens.push(normPen(PENS[pens.length]));
  let inputPref = ['finger', 'pencil', 'auto'].includes(opts.input) ? opts.input : 'auto';
  let pencilSeen = false;
  const fingerDraws = () => inputPref === 'finger' || (inputPref === 'auto' && !pencilSeen);

  function normPen(p) {
    p = p || {};
    const w = Number(p.width);
    return { c: M.toHex8(p.color || '#1d1d1fff'), w: w > 0 && w < 200 ? w : 2.2, pr: p.pressure !== false };
  }
  const penOut = p => ({ color: p.c, width: p.w, pressure: p.pr });

  // ---------- view ----------
  // (vx, vy): scroll offset in CSS px, kept exactly. s: CSS px per board unit.
  let W = 0, H = 0, DPR = 1, zoom = 1, s = 1, cw = PAGE_W, vx = 0, vy = 0;
  let rectCache = null;
  const rect = () => rectCache || (rectCache = surface.getBoundingClientRect());
  listen(window, 'scroll', () => { rectCache = null; }, { capture: true, passive: true });
  listen(window, 'resize', () => { rectCache = null; });

  const clampZoom = z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z || 1));
  const maxX = () => Math.max(0, cw - W);
  // Scroll down until the ink's bottom reaches the middle of the view; writing
  // further down extends it.
  const maxY = () => Math.max(0, bottom * s - H * 0.5);
  function layout() { s = (W / PAGE_W) * zoom; cw = PAGE_W * s; }
  function place(x, y) {
    vx = Math.min(Math.max(0, x), maxX());
    // Past the limit (ink erased, a restored view) the view stays put: it can
    // scroll up, but not further down.
    vy = Math.min(Math.max(0, y), Math.max(maxY(), vy));
  }
  // Client point -> board units.
  function toBoard(clientX, clientY) {
    const r = rect();
    return { x: (clientX - r.left + vx) / s, y: (clientY - r.top + vy) / s };
  }
  const toLocal = (x, y) => ({ x: x * s - vx, y: y * s - vy });
  function getView() { return { x: vx / s, y: vy / s, zoom }; }
  function setView(v) {
    v = v || {};
    zoom = clampZoom(v.zoom);
    layout();
    vx = Math.min(Math.max(0, (Number(v.x) || 0) * s), maxX());
    vy = Math.max(0, (Number(v.y) || 0) * s);
    invalidate();
  }
  // Zoom so board point (ax, ay) sits under local point (cx, cy); a pan is
  // the same with an unchanged zoom.
  function zoomTo(z, ax, ay, cx, cy) {
    zoom = clampZoom(z);
    layout();
    place(ax * s - cx, ay * s - cy);
    schedule();
    queueSave();
  }
  function scrollBy(dx, dy) { place(vx + dx, vy + dy); schedule(); queueSave(); }

  function resize() {
    const r = surface.getBoundingClientRect();
    rectCache = r;
    const w = Math.max(1, r.width), h = Math.max(1, r.height), d = window.devicePixelRatio || 1;
    if (w === W && h === H && d === DPR) return;
    const v = getView();
    W = w; H = h; DPR = d;
    for (const c of [cv, lv, tv]) {
      c.width = Math.round(W * DPR); c.height = Math.round(H * DPR);
      c.style.width = W + 'px'; c.style.height = H + 'px';
    }
    tipRect = null; last = null;
    layout();
    vx = v.x * s; vy = v.y * s; place(vx, vy);
    render();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(surface);
  cleanups.push(() => ro.disconnect());

  // ---------- theme ----------
  let paper = '#f7f7f7', subColor = '#636366';
  const shown = new Map();
  const probe = document.createElement('canvas').getContext('2d');
  function toHex(css, fallback) {
    probe.fillStyle = fallback; probe.fillStyle = css || fallback;
    const v = probe.fillStyle;
    if (/^#[0-9a-f]{6}$/i.test(v)) return v;
    const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(v);
    return m ? '#' + [m[1], m[2], m[3]].map(x => Math.round(+x).toString(16).padStart(2, '0')).join('') : fallback;
  }
  function readTheme() {
    const css = getComputedStyle(root);
    paper = toHex(opts.paper || css.getPropertyValue('--ib-paper').trim(), '#f7f7f7');
    subColor = css.getPropertyValue('--ib-sub').trim() || '#636366';
    if (opts.paper) root.style.setProperty('--ib-paper', opts.paper);
    shown.clear();
    invalidate();
  }
  const show = c => { let d = shown.get(c); if (!d) { d = M.displayColor(c, paper); shown.set(c, d); } return d; };
  const alphaOf = hex8 => parseInt(hex8.slice(7, 9), 16) / 255;
  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (mq) listen(mq, 'change', () => { readTheme(); paintBar(); });

  // ---------- stroke paths ----------
  function pathSink(path) {
    return {
      band(...v) { path.moveTo(v[0], v[1]); for (let i = 2; i < 12; i += 2) path.lineTo(v[i], v[i + 1]); path.closePath(); },
      circle(x, y, r) { path.moveTo(x + r, y); path.arc(x, y, r, 0, Math.PI * 2); path.closePath(); },
      poly(v) { path.moveTo(v[0], v[1]); for (let i = 2; i < v.length; i += 2) path.lineTo(v[i], v[i + 1]); path.closePath(); },
    };
  }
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
  // Each finished stroke keeps its path until it changes: scrolling and
  // zooming only fill paths. A pen without pressure is one round-capped line;
  // with pressure, the exact outline, filled once.
  const paths = new WeakMap();
  function strokePath(st) {
    const hit = paths.get(st);
    if (hit && hit.n === st.p.length && hit.w === st.w) return hit;
    const n = st.p.length / 3, path = new Path2D();
    let line = 0;
    if (n > 1 && M.uniform(st)) { line = M.widthAt(st, st.p[2]); centreLine(path, st, 0, n); }
    else M.outline(M.sampleStroke(st), pathSink(path));
    const sp = { path, line, n: st.p.length, w: st.w };
    paths.set(st, sp);
    return sp;
  }
  function paint(g, sp, color) {
    if (sp.line) { g.strokeStyle = color; g.lineWidth = sp.line; g.lineCap = g.lineJoin = 'round'; g.stroke(sp.path); }
    else { g.fillStyle = color; g.fill(sp.path); }
  }
  function drawStroke(g, st) {
    const col = show(st.c), a = alphaOf(col), sp = strokePath(st);
    if (a >= 0.999) { paint(g, sp, col.slice(0, 7)); return; }
    const was = g.globalAlpha;
    g.globalAlpha = was * a;
    paint(g, sp, col.slice(0, 7));
    g.globalAlpha = was;
  }
  // Pieces [k0, k1) of the live stroke, solid, on its own layer (whose CSS
  // opacity is the pen's, so a translucent stroke never darkens on itself).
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

  // ---------- drawing the page ----------
  // When only the scroll changed, most frames move the page canvas with a CSS
  // transform; every SHIFT_EVERY frames (or after SHIFT_MAX CSS px) its pixels
  // shift for real and the ink of the strip that came into view is drawn over
  // the next frames, at most FILL_MS a frame. Anything else draws in full.
  const offX = () => Math.round(-DPR * vx), offY = () => Math.round(-DPR * vy);
  const pageTransform = g => g.setTransform(DPR * s, 0, 0, DPR * s, offX(), offY());
  let dirty = true, last = null, pending = [], added = [], eraserRing = null;
  let cox = 0, coy = 0, since = 0, cssDx = 0, cssDy = 0;
  const contentTransform = g => g.setTransform(DPR * s, 0, 0, DPR * s, cox, coy);
  function invalidate() { dirty = true; schedule(); }
  function render() { dirty = true; draw(); }

  let raf = 0;
  const frameHooks = [];
  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => {
      for (const fn of frameHooks) fn();
      raf = 0;
      draw();
    });
  }
  cleanups.push(() => cancelAnimationFrame(raf));

  function offsetCanvas(dx, dy) {
    if (dx === cssDx && dy === cssDy) return;
    cssDx = dx; cssDy = dy;
    cv.style.transform = dx || dy ? 'translate(' + dx / DPR + 'px,' + dy / DPR + 'px)' : '';
  }
  function draw() {
    if (destroyed) return;
    const t0 = performance.now();
    const ox = offX(), oy = offY(), dx = ox - cox, dy = oy - coy;
    if (!dirty && !eraserRing && last && last.s === s && last.w === cv.width && last.h === cv.height &&
        Math.abs(dx) < cv.width / 2 && Math.abs(dy) < cv.height / 2 && !(added.length && pending.length)) {
      since++;
      const max = SHIFT_MAX * DPR;
      if (dx || dy) {
        if (added.length || since >= SHIFT_EVERY || Math.abs(dx) >= max || Math.abs(dy) >= max) { shift(dx, dy); since = 0; }
        else schedule();
      }
      if (added.length) { contentTransform(ctx); for (const st of added) drawStroke(ctx, st); }
    } else {
      full();
    }
    added = [];
    dirty = false;
    last = { s, w: cv.width, h: cv.height };
    offsetCanvas(ox - cox, oy - coy);
    if (pending.length) { fill(t0); if (pending.length) schedule(); }
    drawLive();
  }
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
    ctx.fillStyle = paper;
    for (const r of rects) ctx.fillRect(r[0], r[1], r[2], r[3]);
    for (const g of pending) {
      for (const r of g.rects) { r[0] += dx; r[1] += dy; }
      g.rects = g.rects.filter(r => r[0] < Wd && r[1] < Hd && r[0] + r[2] > 0 && r[1] + r[3] > 0);
    }
    pending = pending.filter(g => g.rects.length);
    const lastG = pending[pending.length - 1];
    if (lastG && lastG.next === 0) lastG.rects.push(...rects);
    else pending.push({ rects, next: 0 });
  }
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
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, cv.width, cv.height);
    pageTransform(ctx);
    const x0 = vx / s, x1 = (vx + W) / s, y0 = vy / s, y1 = (vy + H) / s;
    for (const st of list) {
      const b = st.b;
      if (b[1] < y1 && b[3] > y0 && b[0] < x1 && b[2] > x0) drawStroke(ctx, st);
    }
    if (eraserRing) {
      ctx.save();
      ctx.lineWidth = 1.2 / s;
      ctx.strokeStyle = subColor;
      ctx.beginPath(); ctx.arc(eraserRing.x, eraserRing.y, eraserRing.r, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  // ---------- the live stroke ----------
  let live = null, liveInk = false, tip = null, tipRect = null;
  function setLive(st) {
    live = st;
    if (st) lwrap.style.opacity = String(alphaOf(show(st.c)));
    tip = null;
    schedule();
  }
  function drawLive() {
    if (liveInk) { lctx.setTransform(1, 0, 0, 1, 0, 0); lctx.clearRect(0, 0, lv.width, lv.height); liveInk = false; }
    if (live && live.p.length) {
      pageTransform(lctx);
      const n = live.p.length / 3;
      livePieces(lctx, live, 0, n === 1 ? 1 : n - 1, show(live.c).slice(0, 7));
      live.drawn = n === 1 ? 0 : n - 1;
      liveInk = true;
    }
    paintTip();
  }
  // Only the newly settled pieces, at once (not waiting for the frame).
  function paintLive() {
    if (!live) return;
    const n = live.p.length / 3, from = live.drawn || 0;
    if (n < 2 || n - 1 <= from) return;
    pageTransform(lctx);
    livePieces(lctx, live, from, n - 1, show(live.c).slice(0, 7));
    live.drawn = n - 1;
    liveInk = true;
  }
  // The newest piece through the pen's latest position and the predicted
  // points ahead of it. Redrawn on every move, never saved.
  function setTip(pts) { tip = pts; paintTip(); }
  function paintTip() {
    tctx.setTransform(1, 0, 0, 1, 0, 0);
    if (tipRect) { tctx.clearRect(tipRect[0], tipRect[1], tipRect[2], tipRect[3]); tipRect = null; }
    if (!live || !live.p.length) return;
    const p = live.p, d = live.drawn || 0, from = Math.max(0, d - 1);
    const ext = { c: live.c, w: live.w, p: p.slice(from * 3) };
    if (tip) {
      const pr = p[p.length - 1];
      for (let i = 0; i + 1 < tip.length; i += 2) {
        const L = ext.p.length;
        if (Math.hypot(tip[i] - ext.p[L - 3], tip[i + 1] - ext.p[L - 2]) > 0.05) ext.p.push(tip[i], tip[i + 1], pr);
      }
    }
    const m = ext.p.length / 3, k0 = d - from;
    if (m < 2 || k0 >= m) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ext.p.length; i += 3) {
      const x = ext.p[i], y = ext.p[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const pad = live.w * 0.85 + 2 / s;
    const a = toLocal(x0 - pad, y0 - pad), b = toLocal(x1 + pad, y1 + pad);
    tipRect = [Math.floor(a.x * DPR) - 1, Math.floor(a.y * DPR) - 1, Math.ceil((b.x - a.x) * DPR) + 3, Math.ceil((b.y - a.y) * DPR) + 3];
    pageTransform(tctx);
    livePieces(tctx, ext, k0, m, show(live.c).slice(0, 7));
  }

  // ---------- the list of strokes ----------
  function rebuild() {
    list = [];
    for (const st of sh.strokes.values()) {
      const e = erasing && erasing.get(st.id);
      if (e) { list.push(...e.pieces); continue; }
      if (!st.b) st.b = M.bbox(st);
      list.push(st);
    }
    list.sort(M.order);
    setList(list);
  }
  function setList(l) {
    list = l;
    let b = 0;
    for (const st of list) if (st.b[3] > b) b = st.b[3];
    bottom = b;
    invalidate();
  }

  // Show, save and announce a change made here.
  function commit(ch, source) {
    if (!ch.ops.length) return;
    const lastSt = list[list.length - 1];
    const only = ch.ops.length === 1 && ch.ops[0].k === 'put' ? ch.ops[0].s : null;
    if (only && !list.some(x => x.id === only.id) && (!lastSt || M.order(lastSt, only) < 0)) {
      // A stroke just drawn sorts last: draw it on top instead of redrawing the view.
      only.b = M.bbox(only);
      list.push(only);
      if (only.b[3] > bottom) bottom = only.b[3];
      if (!dirty) added.push(only);
      schedule();
    } else {
      rebuild();
    }
    if (keep) S.write(ID, ch);
    announce(ch);
    edited = Date.now();
    queueSave();
    paintBar();
    emit('change', { source });
  }

  // ---------- other tabs and boards with the same id ----------
  let bc = null;
  try { bc = new BroadcastChannel(CHANNEL); } catch (e) { bc = null; }
  function announce(ch) {
    if (!bc) return;
    const ops = [];
    for (const op of ch.ops) {
      if (op.k === 'put') ops.push({ k: 'put', s: M.clean(op.s) });
      else if (op.k === 'tomb') ops.push({ k: 'tomb', id: op.id, t: op.t });
    }
    if (ops.length) try { bc.postMessage({ type: 'ops', board: ID, from: client, ops }); } catch (e) {}
  }
  if (bc) {
    bc.onmessage = e => {
      const m = e.data;
      if (!loaded || !m || m.board !== ID || m.from === client || m.type !== 'ops' || !Array.isArray(m.ops)) return;
      const ch = M.change();
      for (const op of m.ops) {
        if (op.k === 'put' && M.validStroke(op.s)) { M.put(sh, M.clean(op.s), ch); clk.see(op.s.t); }
        else if (op.k === 'tomb' && typeof op.id === 'string' && Number.isInteger(op.t)) { M.erase(sh, [op.id], op.t, ch); clk.see(op.t); }
      }
      if (!ch.ops.length) return;
      rebuild();            // not saved here: the sender saves its own changes
      paintBar();
      emit('change', { source: 'remote' });
    };
    cleanups.push(() => bc.close());
  }

  // ---------- drawing and erasing ----------
  let cur = null, smooth = null, lastRaw = null;
  let erasing = null, lastQ = null, eraseR = STROKE_ERASE_R, tmpN = 0, gestureMode = 'stroke';
  const busy = () => !!(cur || erasing);

  function penDown(q, eraserButton) {
    if (!loaded) return;
    if (tool === 'eraser' || eraserButton) {
      // The Pencil's eraser end (or a mouse eraser button) always erases whole strokes.
      gestureMode = eraserButton && tool !== 'eraser' ? 'stroke' : eraseMode;
      eraseR = gestureMode === 'area' ? ERASE_SIZES[eraseSize].r : STROKE_ERASE_R;
      erasing = new Map(); lastQ = q;
      eraseAt(q);
      return;
    }
    const pen = pens[active];
    smooth = M.smoother(q.pen ? PEN_SMOOTH_MS : SMOOTH_MS, PRESSURE_MS, SAMPLE_MS);
    lastRaw = smooth({ x: q.x, y: q.y, pr: q.pr, t: q.t || 0 });
    cur = { id: M.strokeId(client, seq++), c: pen.c, w: pen.w, pr: pen.pr, p: [q.x, q.y, pen.pr ? q.pr : 0.5] };
    setLive(cur);
  }
  function penMove(q) {
    if (erasing) { eraseAt(q); return; }
    if (!cur) return;
    const a = smooth({ x: q.x, y: q.y, pr: q.pr, t: q.t || 0 });
    lastRaw = a;
    const p = cur.p, n = p.length;
    const L = Math.hypot(a.x - p[n - 3], a.y - p[n - 2]);
    if (L < MIN_STEP / s) return;
    p.push(a.x, a.y, cur.pr ? M.limitPressure(p[n - 1], a.pr, L, cur.w, 1 / s) : 0.5);
    paintLive();
  }
  function penUp() {
    if (cur) {
      // End exactly where the pen lifted, along the smoother's tail.
      const p = cur.p;
      if (lastRaw && smooth) {
        for (const a of smooth.tail()) {
          const n = p.length, L = Math.hypot(a.x - p[n - 3], a.y - p[n - 2]);
          if (L > 0.05) p.push(a.x, a.y, cur.pr ? M.limitPressure(p[n - 1], a.pr, L, cur.w, 1 / s) : 0.5);
        }
      }
      if (cur.pr) M.settleEnd(p, END_RUN / s);
      lastRaw = null;
      const st = { id: cur.id, t: clk.next(), c: cur.c, w: cur.w, p: M.roundPoints(cur.p) };
      cur = null;
      setLive(null);
      const ch = M.change();
      M.put(sh, st, ch);
      commit(ch, 'draw');
      record({ pairs: [[null, plain(st)]] });
    } else if (erasing) {
      // Each touched stroke goes; what is left of it comes back as new strokes.
      const pairs = [];
      for (const e of erasing.values()) {
        pairs.push([e.s, null]);
        for (const piece of e.pieces) pairs.push([null, { id: M.strokeId(client, seq++), c: piece.c, w: piece.w, p: piece.p }]);
      }
      erasing = null; lastQ = null; eraserRing = null;
      if (pairs.length) edit(pairs, 'erase'); else rebuild();
    }
  }
  // Drop the gesture without a trace (a finger that became a two-finger
  // gesture, a palm that touched before the Pencil).
  function penCancel() {
    if (cur) { cur = null; setLive(null); }
    else if (erasing) { erasing = null; lastQ = null; eraserRing = null; rebuild(); }
  }
  // Samples along the eraser's path so fast swipes skip nothing. Stroke mode
  // removes whole strokes; area mode only the ink under it. Shown now, saved on lift.
  function eraseAt(q) {
    const r = eraseR / s, step = Math.max(1, eraseR / 3) / s;
    const from = lastQ || q;
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - from.x, q.y - from.y) / step));
    let changed = false;
    for (let k = 1; k <= n; k++) {
      const x = from.x + ((q.x - from.x) * k) / n, y = from.y + ((q.y - from.y) * k) / n;
      for (let i = list.length - 1; i >= 0; i--) {
        const st = list[i];
        if (gestureMode === 'stroke') {
          if (!M.hits(st, x, y, r)) continue;
          const id = st.of || st.id;
          if (!erasing.has(id)) erasing.set(id, { s: sh.strokes.get(id) || st, pieces: [] });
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
    if (gestureMode === 'area') { eraserRing = { x: q.x, y: q.y, r }; invalidate(); }
    if (changed) setList(list);
  }

  // ---------- edits, undo and redo ----------
  const plain = st => ({ id: st.id, c: st.c, w: st.w, p: st.p });
  function record(entry) {
    undoSt.push(entry);
    if (undoSt.length > UNDO_MAX) undoSt.splice(0, undoSt.length - UNDO_MAX);
    redoSt = [];
    undoDirty = true; queueSave();
    paintBar();
  }
  function edit(pairs, source) {
    if (!pairs.length) return;
    pairs = pairs.map(([b, a]) => [b && plain(b), a && plain(a)]);
    const ch = M.change();
    M.applyPairs(sh, pairs, false, clk.next(), ch);
    commit(ch, source);
    record({ pairs });
  }
  function undo() {
    if (!loaded || busy() || !undoSt.length) return false;
    const e = undoSt.pop();
    const ch = M.change();
    M.applyPairs(sh, e.pairs, true, clk.next(), ch);
    redoSt.push(e);
    undoDirty = true;
    commit(ch, 'undo');
    paintBar();
    return true;
  }
  function redo() {
    if (!loaded || busy() || !redoSt.length) return false;
    const e = redoSt.pop();
    const ch = M.change();
    M.applyPairs(sh, e.pairs, false, clk.next(), ch);
    undoSt.push(e);
    undoDirty = true;
    commit(ch, 'redo');
    paintBar();
    return true;
  }

  // ---------- saving the record ----------
  // Strokes are written as they finish (store.js). The board record (edited
  // time, clock, view) and undo history follow at most 1 s after a change.
  let saveT = 0;
  function queueSave() { if (keep && !saveT && loaded) saveT = setTimeout(flush, 1000); }
  async function flush() {
    clearTimeout(saveT); saveT = 0;
    if (!keep || !loaded) return;
    const t = clk.t, view = getView(), ed = edited;
    const jobs = [S.flush(), S.updateBoard(ID, r => {
      r.clock = Math.max(r.clock || 0, t);
      r.edited = Math.max(r.edited || 0, ed || 0);
      r.view = view;
    })];
    if (undoDirty) { undoDirty = false; jobs.push(S.kvSet('undo:' + ID, { undo: undoSt, redo: redoSt })); }
    await Promise.all(jobs);
  }
  listen(document, 'visibilitychange', () => { if (document.hidden) flush(); });
  listen(window, 'pagehide', () => { flush(); });

  // ---------- input ----------
  let drawId = null, drawType = '', drawAt = null;
  const touches = new Map();          // touch pointerId -> {x, y, x0, y0} (client px)
  const down_ = new Set();            // every touch on the board, palms too
  let g = null, tap = null, samples = [], fling = 0, tg = null, trackDue = false;
  let force = 0, forceSeen = false;
  let penAt = -Infinity, penX = 0, penY = 0;
  let hist = [];

  function penSeenAt(e) {
    penAt = performance.now(); penX = e.clientX; penY = e.clientY;
    if (!pencilSeen) {
      pencilSeen = true;
      if (inputPref === 'auto' && keep) S.kvSet('pencilSeen', true);
      emit('pencil', {});
    }
  }
  const capture = e => { try { surface.setPointerCapture(e.pointerId); } catch (err) {} };
  // A plain click (force 1) draws a little lighter than a Pencil's 0.5; a force click (2) is firm.
  const forcePressure = f => Math.min(1, f <= 2 ? 0.3 + (f - 1) * 0.5 : 0.8 + (f - 2) * 0.2);
  function point(e) {
    const q = toBoard(e.clientX, e.clientY);
    q.t = e.timeStamp;
    q.pen = e.pointerType === 'pen';
    q.pr = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5)
      : e.pointerType === 'mouse' && force > 0 ? forcePressure(force) : 0.5;
    return q;
  }

  function down(e) {
    closePanels();
    rectCache = null;
    if (document.activeElement !== root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
    if (e.pointerType === 'pen') penSeenAt(e);
    if (e.pointerType === 'touch') { down_.add(e.pointerId); return touchDown(e); }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'mouse' && forceSeen) force = 1;
    if (drawId !== null && drawType !== 'touch') {
      // One Pencil: a new touch of it means the last lift never arrived.
      if (drawType !== 'pen' || e.pointerType !== 'pen') return;
      penUp(); drawId = null; drawType = '';
    }
    e.preventDefault();
    if (e.pointerType === 'pen') {
      if (drawType === 'touch') { penCancel(); drawId = null; }   // the palm landed first
      touches.clear(); g = null; tap = null;
    }
    stopFling();
    startDraw(e);
  }
  function startDraw(e) {
    drawId = e.pointerId; drawType = e.pointerType;
    hist = [{ x: e.clientX, y: e.clientY, t: e.timeStamp }];
    drawAt = { t: performance.now(), x: e.clientX, y: e.clientY };
    capture(e);
    penDown(point(e), (e.buttons & 32) !== 0);
  }
  function touchDown(e) {
    if (drawId !== null && drawType !== 'touch') return;            // a palm while the Pencil draws
    if (performance.now() - penAt < PALM_MS && Math.hypot(e.clientX - penX, e.clientY - penY) < PALM_NEAR) return;
    stopFling();
    const t = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY };
    if (drawType === 'touch' && drawId !== null) {
      // A second finger: a young stroke becomes a two-finger gesture; an established one ignores it.
      const d = touches.get(drawId);
      const young = performance.now() - drawAt.t < DROP_MS || Math.hypot(d.x - drawAt.x, d.y - drawAt.y) < DROP_MOVE;
      if (!young) return;
      penCancel();
      drawId = null; drawType = '';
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
        drawId = e.pointerId; drawType = 'touch';
        hist = [{ x: e.clientX, y: e.clientY, t: e.timeStamp }];
        drawAt = { t: performance.now(), x: e.clientX, y: e.clientY };
        penDown(point(e), false);
        return;
      }
    } else if (tap) {
      tap.n = Math.max(tap.n, touches.size);
    }
    regrab();
  }
  function move(e) {
    if (e.pointerType === 'pen') penSeenAt(e);     // hovering counts: the hand is coming
    const t = touches.get(e.pointerId);
    if (t) {
      t.x = e.clientX; t.y = e.clientY;
      if (tap && Math.hypot(t.x - t.x0, t.y - t.y0) > TAP_MOVE) tap.moved = true;
      if (e.pointerId === drawId) { drawMove(e); return; }
      trackDue = true;
      schedule();
      return;
    }
    if (e.pointerId !== drawId) return;
    e.preventDefault();
    drawMove(e);
  }
  function drawMove(e) {
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    for (const ev of evs.length ? evs : [e]) {
      penMove(point(ev));
      const t = Math.max(ev.timeStamp, hist[hist.length - 1].t + SAMPLE_MS);
      hist.push({ x: ev.clientX, y: ev.clientY, t });
    }
    while (hist.length > 2 && hist[hist.length - 1].t - hist[0].t > 24) hist.shift();
    if (!cur) return;
    const q = toBoard(e.clientX, e.clientY), pts = [q.x, q.y];
    const pred = e.getPredictedEvents ? e.getPredictedEvents() : [];
    if (pred.length) {
      for (const ev of pred) { const r = toBoard(ev.clientX, ev.clientY); pts.push(r.x, r.y); }
    } else {
      const [ahead, most] = PREDICT[e.pointerType] || PREDICT.touch;
      const ps = M.predict(hist, ahead, most);
      for (let i = 0; i < ps.length; i += 2) { const r = toBoard(ps[i], ps[i + 1]); pts.push(r.x, r.y); }
    }
    setTip(pts);
  }
  function up(e) {
    if (e.pointerType === 'pen') penSeenAt(e);
    if (e.pointerType === 'touch') down_.delete(e.pointerId);
    if (e.pointerId === drawId) {
      drawId = null; drawType = '';
      touches.delete(e.pointerId);
      tap = null;
      if (e.type === 'pointercancel') penCancel(); else penUp();
      return;
    }
    if (!touches.has(e.pointerId)) return;
    if (trackDue) track();
    touches.delete(e.pointerId);
    if (touches.size) { regrab(); return; }
    const pinched = g && g.pinched;
    g = null;
    const tp = tap; tap = null;
    const quick = tp && !tp.moved && !pinched && performance.now() - tp.t0 < TAP_MS && e.type !== 'pointercancel';
    if (quick && tp.n === 2) { undo(); return; }
    if (!pinched) startFling();
  }

  // Two fingers: the board point under their centre stays under it; their
  // spread sets the zoom. Nothing moves until they pass PAN_SLOP or PINCH_SLOP.
  function spread() {
    const pts = [...touches.values()], r = rect();
    let x = 0, y = 0;
    for (const p of pts) { x += p.x; y += p.y; }
    x = x / pts.length - r.left; y = y / pts.length - r.top;
    const d = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return { x, y, d };
  }
  const localToBoard = (x, y) => ({ x: (x + vx) / s, y: (y + vy) / s });
  function regrab() {
    if (trackDue) track();
    if (!touches.size) return;
    const c = spread(), a = localToBoard(c.x, c.y), was = g || {};
    g = { ax: a.x, ay: a.y, z0: zoom, d0: c.d, cx: c.x, cy: c.y,
      panning: !!was.panning, zooming: !!was.zooming && touches.size > 1, pinched: !!was.pinched };
    samples = [];
  }
  function track() {
    trackDue = false;
    if (!g || !touches.size) return;
    const c = spread();
    const two = touches.size > 1 && g.d0 > 20;
    const pinch = two && !g.zooming && Math.abs(c.d / g.d0 - 1) > PINCH_SLOP;
    const restart = () => { const a = localToBoard(c.x, c.y); g.ax = a.x; g.ay = a.y; g.z0 = zoom; g.d0 = c.d; };
    if (!g.panning) {
      if (!pinch && Math.hypot(c.x - g.cx, c.y - g.cy) <= PAN_SLOP) return;
      if (pinch) restart();
      g.panning = true;
    } else if (pinch) restart();
    if (pinch) g.zooming = g.pinched = true;
    const z = g.zooming && two ? g.z0 * (c.d / g.d0) : g.z0;
    zoomTo(z, g.ax, g.ay, c.x, c.y);
    const now = performance.now();
    samples.push({ t: now, x: vx, y: vy });
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
  }
  frameHooks.push(() => { if (trackDue) track(); });

  // Momentum after a flick, decelerating like iOS scrolling.
  function startFling() {
    if (samples.length < 2) return;
    const a = samples[0], b = samples[samples.length - 1], dt = b.t - a.t;
    if (dt <= 0 || performance.now() - b.t > 60) return;
    let fx = (b.x - a.x) / dt, fy = (b.y - a.y) / dt;
    if (Math.hypot(fx, fy) < 0.1) return;
    let x = vx, y = vy, lastT = performance.now();
    const step = now => {
      const d = Math.min(32, now - lastT); lastT = now;
      x += fx * d; y += fy * d;
      place(x, y); schedule();
      const k = Math.pow(0.998, d);
      fx *= k; fy *= k;
      fling = Math.hypot(fx, fy) > 0.02 && !destroyed ? requestAnimationFrame(step) : 0;
      if (!fling) queueSave();
    };
    fling = requestAnimationFrame(step);
  }
  function stopFling() { if (fling) cancelAnimationFrame(fling); fling = 0; }

  // Wheel and trackpad: scroll the board; at its top or bottom the page
  // scrolls instead. Ctrl/⌘ + wheel (and Chrome's trackpad pinch) zooms.
  function wheel(e) {
    const r = rect(), cx = e.clientX - r.left, cy = e.clientY - r.top;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      stopFling();
      const a = localToBoard(cx, cy);
      zoomTo(zoom * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.01)), a.x, a.y, cx, cy);
      return;
    }
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    const canY = (dy > 0 && vy < maxY() - 0.5) || (dy < 0 && vy > 0.5);
    const canX = (dx > 0 && vx < maxX() - 0.5) || (dx < 0 && vx > 0.5);
    if (!canY && !canX) return;
    e.preventDefault();
    stopFling();
    scrollBy(canX ? dx : 0, canY ? dy : 0);
  }
  // Safari's gesture events: trackpad pinch on a Mac. With a finger on the
  // board they come from the touch screen, which pointer events handle.
  function gesture(e) {
    e.preventDefault();
    if (down_.size || touches.size || e.type === 'gestureend') { tg = null; return; }
    const r = rect(), cx = e.clientX - r.left, cy = e.clientY - r.top;
    if (e.type === 'gesturestart') { stopFling(); const a = localToBoard(cx, cy); tg = { z0: zoom, ax: a.x, ay: a.y }; }
    else if (tg) zoomTo(tg.z0 * e.scale, tg.ax, tg.ay, cx, cy);
  }
  function zoomCentre(f) {
    stopFling();
    const a = localToBoard(W / 2, H / 2);
    zoomTo(f === 0 ? 1 : zoom * f, a.x, a.y, W / 2, H / 2);
  }
  function key(e) {
    const t = e.target;
    if (t && t.tagName === 'INPUT' && t.type !== 'checkbox') return;
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && k === 'y') { e.preventDefault(); redo(); }
    else if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomCentre(1.25); }
    else if (mod && k === '-') { e.preventDefault(); zoomCentre(0.8); }
    else if (mod && k === '0') { e.preventDefault(); zoomCentre(0); }
    else if (k === 'escape' && panelOpen()) { e.preventDefault(); closePanels(true); }
    else if (mod || e.altKey) return;
    else if (k === 'p') setTool('pen');
    else if (k === 'e') setTool('eraser');
    else if (k === '1' || k === '2' || k === '3') selectPen(Number(k) - 1);
  }

  listen(surface, 'pointerdown', down);
  listen(surface, 'pointermove', move);
  listen(surface, 'pointerup', up);
  listen(surface, 'pointercancel', up);
  // No native touch behaviour on the board: no scroll, zoom, selection or Scribble.
  for (const t of ['touchstart', 'touchmove']) listen(surface, t, e => e.preventDefault(), { passive: false });
  listen(surface, 'wheel', wheel, { passive: false });
  for (const t of ['gesturestart', 'gesturechange', 'gestureend']) listen(surface, t, gesture, { passive: false });
  listen(surface, 'contextmenu', e => e.preventDefault());
  // Force Touch trackpad (Safari on a Mac): pressing harder draws wider, and a force click doesn't open Look Up.
  listen(surface, 'mousedown', e => { if (e.webkitForce > 0) { force = e.webkitForce; forceSeen = true; } });
  listen(surface, 'webkitmouseforcechanged', e => { force = e.webkitForce; forceSeen = true; });
  for (const t of ['webkitmouseforcewillbegin', 'webkitmouseforcedown']) listen(surface, t, e => e.preventDefault());
  listen(root, 'keydown', key);

  // ---------- toolbar ----------
  let bar = null, penPanel = null, erasePanel = null;
  const btn = (cls, label, html) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.setAttribute('aria-label', label);
    if (html) b.innerHTML = html;
    return b;
  };
  const dotSize = w => Math.round(Math.min(18, Math.max(6, 5 + w * 1.4)));
  const panelOpen = () => (penPanel && !penPanel.hidden) || (erasePanel && !erasePanel.hidden);
  function closePanels(focusBack) {
    if (!bar) return;
    const wasPen = penPanel && !penPanel.hidden, wasErase = erasePanel && !erasePanel.hidden;
    if (penPanel) penPanel.hidden = true;
    if (erasePanel) erasePanel.hidden = true;
    paintBar();
    if (focusBack && wasPen) bar.querySelectorAll('.ib-pen')[active].focus();
    if (focusBack && wasErase) bar.querySelector('.ib-eraser').focus();
  }
  // A radio group of buttons: arrow keys, Home and End move and choose.
  function radioGroup(label, items, onPick) {
    const row = document.createElement('div');
    row.className = 'ib-row'; row.setAttribute('role', 'radiogroup'); row.setAttribute('aria-label', label);
    const bs = items.map((it, i) => {
      const b = btn(it.cls, it.label, it.html);
      b.setAttribute('role', 'radio');
      if (it.style) b.style.cssText = it.style;
      b.addEventListener('click', () => onPick(i));
      return b;
    });
    row.addEventListener('keydown', e => {
      const i = bs.indexOf(document.activeElement);
      if (i < 0) return;
      const n = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: bs.length - 1 }[e.key];
      if (n === undefined) return;
      e.preventDefault(); e.stopPropagation();
      const j = (n + bs.length) % bs.length;
      onPick(j); bs[j].focus();
    });
    row.append(...bs);
    return { row, bs };
  }
  let colorG, widthG, pressureIn, modeG, sizeG;
  function buildBar() {
    bar = document.createElement('div');
    bar.className = 'ib-bar'; bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Writing tools');
    pens.forEach((_, i) => {
      const b = btn('ib-btn ib-pen', '', '<span class="ib-dot"></span>');
      b.addEventListener('click', () => {
        if (tool === 'pen' && active === i) { const open = penPanel.hidden; closePanels(); penPanel.hidden = !open; paintBar(); }
        else { closePanels(); selectPen(i); }
      });
      bar.append(b);
    });
    const er = btn('ib-btn ib-eraser', 'Eraser', svg('eraser'));
    er.addEventListener('click', () => {
      if (tool === 'eraser') { const open = erasePanel.hidden; closePanels(); erasePanel.hidden = !open; paintBar(); }
      else { closePanels(); setTool('eraser'); }
    });
    const sep = document.createElement('div'); sep.className = 'ib-sep';
    const ub = btn('ib-btn ib-undo', 'Undo', svg('undo')), rb = btn('ib-btn ib-redo', 'Redo', svg('redo'));
    ub.addEventListener('click', () => undo());
    rb.addEventListener('click', () => redo());
    bar.append(er, sep, ub, rb);

    penPanel = document.createElement('div');
    penPanel.className = 'ib-panel'; penPanel.hidden = true;
    penPanel.setAttribute('role', 'dialog'); penPanel.setAttribute('aria-label', 'Pen settings');
    colorG = radioGroup('Colour', COLORS.map(c => ({ cls: 'ib-swatch', label: c, style: 'background:' + c })), i => setPen({ color: COLORS[i] }));
    widthG = radioGroup('Width', WIDTHS.map(w => ({ cls: 'ib-width', label: w.name, html: `<span style="height:${Math.max(1.5, w.w * 0.9)}px"></span>` })), i => setPen({ width: WIDTHS[i].w }));
    const sw = document.createElement('label');
    sw.className = 'ib-switch';
    sw.textContent = 'Pressure';
    pressureIn = document.createElement('input');
    pressureIn.type = 'checkbox'; pressureIn.setAttribute('role', 'switch');
    pressureIn.addEventListener('change', () => setPen({ pressure: pressureIn.checked }));
    sw.append(pressureIn);
    penPanel.append(colorG.row, widthG.row, sw);

    erasePanel = document.createElement('div');
    erasePanel.className = 'ib-panel'; erasePanel.hidden = true;
    erasePanel.setAttribute('role', 'dialog'); erasePanel.setAttribute('aria-label', 'Eraser settings');
    modeG = radioGroup('Erase', [{ cls: 'ib-seg', label: 'Whole strokes', html: 'Stroke' }, { cls: 'ib-seg', label: 'Only the ink under it', html: 'Area' }],
      i => setEraser({ mode: i ? 'area' : 'stroke' }));
    sizeG = radioGroup('Size', ERASE_SIZES.map(z => ({ cls: 'ib-seg', label: z.name, html: z.name })), i => setEraser({ size: i }));
    erasePanel.append(modeG.row, sizeG.row);

    root.append(bar, penPanel, erasePanel);
    // A tap outside an open panel closes it (the board's own pointerdown does too).
    listen(document, 'pointerdown', e => {
      if (panelOpen() && !penPanel.contains(e.target) && !erasePanel.contains(e.target) && !bar.contains(e.target)) closePanels();
    }, true);
  }
  function paintBar() {
    if (!bar) return;
    const pb = bar.querySelectorAll('.ib-pen');
    pens.forEach((p, i) => {
      const b = pb[i], dot = b.firstChild, d = dotSize(p.w), col = show(p.c);
      dot.style.cssText = `width:${d}px;height:${d}px;background:${col.slice(0, 7)};opacity:${Math.max(0.35, alphaOf(col))}`;
      const on = tool === 'pen' && active === i;
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', `Pen ${i + 1}` + (on ? '. Tap again for pen settings' : ''));
      b.setAttribute('aria-expanded', String(on && !penPanel.hidden));
    });
    const eb = bar.querySelector('.ib-eraser');
    eb.setAttribute('aria-pressed', String(tool === 'eraser'));
    eb.setAttribute('aria-label', tool === 'eraser' ? 'Eraser. Tap again for eraser settings' : 'Eraser');
    eb.setAttribute('aria-expanded', String(tool === 'eraser' && !erasePanel.hidden));
    bar.querySelector('.ib-undo').disabled = !undoSt.length;
    bar.querySelector('.ib-redo').disabled = !redoSt.length;
    const p = pens[active];
    colorG.bs.forEach((b, i) => { b.setAttribute('aria-checked', String(COLORS[i] === p.c)); b.tabIndex = COLORS[i] === p.c || (i === 0 && !COLORS.includes(p.c)) ? 0 : -1; });
    widthG.bs.forEach((b, i) => { b.setAttribute('aria-checked', String(WIDTHS[i].w === p.w)); b.tabIndex = WIDTHS[i].w === p.w || (i === 0 && !WIDTHS.some(w => w.w === p.w)) ? 0 : -1; });
    pressureIn.checked = p.pr;
    modeG.bs.forEach((b, i) => { const on = (i === 1) === (eraseMode === 'area'); b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
    sizeG.row.hidden = eraseMode !== 'area';
    sizeG.bs.forEach((b, i) => { b.setAttribute('aria-checked', String(i === eraseSize)); b.tabIndex = i === eraseSize ? 0 : -1; });
  }
  if (opts.toolbar) buildBar();

  // ---------- tools ----------
  function saveTools() { if (keep && !opts.pens) S.kvSet('pens', { pens: pens.map(penOut), active }); }
  function setTool(t) {
    if (t !== 'pen' && t !== 'eraser') return;
    tool = t; paintBar(); emit('tool', { tool, pen: active });
  }
  function selectPen(i) {
    if (!(i >= 0 && i < pens.length)) return;
    active = i; tool = 'pen'; paintBar(); saveTools(); emit('tool', { tool, pen: active });
  }
  function setPen(patch, i) {
    const k = i === undefined ? active : i;
    if (!(k >= 0 && k < pens.length) || !patch) return;
    const p = pens[k];
    pens[k] = normPen({
      color: patch.color !== undefined ? patch.color : p.c,
      width: patch.width !== undefined ? patch.width : p.w,
      pressure: patch.pressure !== undefined ? !!patch.pressure : p.pr,
    });
    paintBar(); saveTools(); emit('tool', { tool, pen: active });
  }
  function setEraser(patch) {
    if (!patch) return;
    if (patch.mode === 'stroke' || patch.mode === 'area') eraseMode = patch.mode;
    if (Number.isInteger(patch.size) && ERASE_SIZES[patch.size]) eraseSize = patch.size;
    tool = 'eraser';
    paintBar();
    if (keep) S.kvSet('eraser', { mode: eraseMode, size: eraseSize });
    emit('tool', { tool, pen: active });
  }

  // ---------- loading ----------
  async function load() {
    readTheme();
    resize();
    if (keep) {
      const [data, saved, pensSaved, er, inp] = await Promise.all([
        S.loadBoard(ID), S.kvGet('undo:' + ID), opts.pens ? null : S.kvGet('pens'), S.kvGet('eraser'),
        S.kvGet('pencilSeen'),
      ]);
      if (destroyed) return;
      for (const st of data.strokes) sh.strokes.set(st.id, st);
      for (const [id, t] of data.gone) sh.gone.set(id, t);
      clk = M.clock(Math.max(data.rec ? data.rec.clock || 0 : 0, M.maxT(sh)));
      edited = data.rec ? data.rec.edited || 0 : 0;
      if (saved && Array.isArray(saved.undo)) { undoSt = saved.undo; redoSt = Array.isArray(saved.redo) ? saved.redo : []; }
      if (pensSaved && Array.isArray(pensSaved.pens)) {
        pens = pens.map((p, i) => (pensSaved.pens[i] ? normPen(pensSaved.pens[i]) : p));
        if (Number.isInteger(pensSaved.active) && pens[pensSaved.active]) active = pensSaved.active;
      }
      if (er) { eraseMode = er.mode === 'area' ? 'area' : 'stroke'; if (ERASE_SIZES[er.size]) eraseSize = er.size; }
      if (inp === true) pencilSeen = true;
      loaded = true;
      rebuild();
      if (data.rec && data.rec.view) setView(data.rec.view);
    } else {
      loaded = true;
      rebuild();
    }
    paintBar();
    emit('ready', {});
  }
  const ready = load();

  // ---------- export and import ----------
  function exportJSON() { return M.exportBoard(ID, sh, clk.t); }

  // Merge an export into the board, by stroke id: strokes it has that this
  // board lacks are added, erased ones are erased. Not undoable. Resolves to
  // the number of changes.
  async function importJSON(data) {
    await ready;
    const d = M.parseExport(data);
    const ch = M.change();
    M.merge(sh, d.strokes, d.gone, ch);
    for (const st of d.strokes) clk.see(st.t);
    for (const [, t] of d.gone) clk.see(t);
    if (ch.ops.length) commit(ch, 'import');
    return ch.ops.filter(o => o.k === 'put' || o.k === 'tomb').length;
  }

  // Erase every stroke, as one undoable edit.
  function clear() {
    if (!loaded || busy() || !sh.strokes.size) return;
    edit([...sh.strokes.values()].map(st => [st, null]), 'clear');
  }

  // PNG of the board from its top to the bottom of the ink, `scale` pixels
  // per board unit, on the paper colour (or transparent).
  function exportPNG(o) {
    o = o || {};
    const k = o.scale > 0 ? o.scale : 2;
    const h = Math.max(bottom + 20, 100);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(PAGE_W * k)); c.height = Math.max(1, Math.round(h * k));
    const gx = c.getContext('2d');
    if (o.background !== false) { gx.fillStyle = paper; gx.fillRect(0, 0, c.width, c.height); }
    gx.setTransform(k, 0, 0, k, 0, 0);
    for (const st of list) drawStroke(gx, st);
    return new Promise(res => c.toBlob(b => res(b), 'image/png'));
  }

  async function destroy() {
    if (destroyed) return;
    if (cur || erasing) penUp();
    await flush();
    destroyed = true;
    stopFling();
    clearTimeout(saveT);
    for (const fn of cleanups.splice(0)) { try { fn(); } catch (e) {} }
    root.remove();
    handlers.clear();
  }

  return {
    id: ID,
    element: root,
    ready,
    on,
    get tool() { return tool; },
    setTool,
    get pens() { return pens.map(penOut); },
    get pen() { return active; },
    selectPen, setPen,
    get eraser() { return { mode: eraseMode, size: eraseSize }; },
    setEraser,
    get input() { return fingerDraws() ? 'finger' : 'pencil'; },
    setInput(m) { if (['finger', 'pencil', 'auto'].includes(m)) inputPref = m; },
    undo, redo,
    get canUndo() { return undoSt.length > 0; },
    get canRedo() { return redoSt.length > 0; },
    clear,
    get isEmpty() { return sh.strokes.size === 0; },
    exportJSON, importJSON, exportPNG,
    getView, setView,
    refresh() { readTheme(); rectCache = null; resize(); paintBar(); },
    flush, destroy,
  };
}

// Delete a saved board (its strokes, tombstones and undo history) from this
// browser. Boards open with that id keep what they show until reloaded.
export const deleteBoard = id => S.deleteBoard(String(id));
// Ids of the boards saved in this browser.
export const listBoards = () => S.listBoards();
