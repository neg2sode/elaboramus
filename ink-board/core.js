/* Ink board core: pure functions with no DOM, so Node can test them.

   Ported from the Elaboramus engine (js/model.js): stroke ids and the t
   clock, input smoothing, pressure along the line, tip prediction, the
   stroke outline, hit testing and the area eraser, the sheet of strokes and
   tombstones merged by id, undo pairs, colours shown on light and dark
   paper, and the JSON export format.

   A stroke is { id, t, c, w, p }:
     id  '<client>:<n>', unique per stroke
     t   ordering clock; strokes draw in (t, id) order
     c   colour with opacity, '#rrggbbaa'
     w   base width in board units
     p   flat [x, y, pressure, x, y, pressure, …] in board units, pressure 0.05–1 */

// ---------- ids ----------
const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';
export function randomId(n) {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += B36[b % 36];
  return out;
}
export const strokeId = (client, n) => client + ':' + n;

// ---------- the t clock ----------
// One more than the highest t this board has seen.
export function clock(t0) {
  let t = t0 || 0;
  return {
    get t() { return t; },
    see(x) { if (x > t) t = x; return t; },
    next() { return ++t; },
  };
}

// Drawing order: (t, id).
export function order(a, b) {
  return a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// ---------- strokes ----------
export const clean = s => ({ id: s.id, t: s.t, c: s.c, w: s.w, p: s.p });

// Coordinates are kept to 0.01 units, pressure to 0.001.
const round2 = v => Math.round(v * 100) / 100;
export function roundPoints(p) {
  const out = new Array(p.length);
  for (let i = 0; i < p.length; i++) {
    if (i % 3 === 2) out[i] = Math.min(1, Math.max(0.05, Math.round(p[i] * 1000) / 1000));
    else out[i] = round2(p[i]);
  }
  return out;
}

// Drawn width at a point of pressure pr.
export const widthAt = (s, pr) => s.w * (0.3 + 1.4 * pr);

// ---------- input smoothing ----------
// Before a point is kept, its position is the mean of the raw points from the
// last `windowMs` (a finger's points are far enough apart that they pass
// unchanged) and its pressure is smoothed over time with time constant
// `tauMs`. Points are {x, y, pr, t} with t in ms. Points sharing a timestamp,
// as Safari can batch the Pencil's, are taken to come `minDtMs` (one Pencil
// sample) apart. A repeat of the raw point before is skipped. `tail()` gives
// the points from the last mean to the last raw point, so a stroke ends where
// the pen lifted.
export function smoother(windowMs, tauMs, minDtMs) {
  const buf = [];
  const minDt = minDtMs === undefined ? 4 : minDtMs;
  let pr = null, lastT = -Infinity, last = null, out = null;
  const mean = from => {
    let x = 0, y = 0;
    for (let i = from; i < buf.length; i++) { x += buf[i].x; y += buf[i].y; }
    return { x: x / (buf.length - from), y: y / (buf.length - from), pr, t: lastT };
  };
  function push(q0) {
    if (last && q0.x === last.x && q0.y === last.y && q0.pr === last.pr && q0.t === last.t) return out;
    last = q0;
    const q = { x: q0.x, y: q0.y, pr: q0.pr, t: Math.max(q0.t, lastT + minDt) };
    buf.push(q);
    while (buf.length > 1 && q.t - buf[0].t > windowMs) buf.shift();
    if (pr === null) pr = q.pr;
    else pr += (q.pr - pr) * (1 - Math.exp(-(q.t - lastT) / tauMs));
    lastT = q.t;
    return (out = mean(0));
  }
  push.tail = () => {
    const pts = [];
    for (let i = 1; i < buf.length; i++) pts.push(mean(i));
    return pts;
  };
  return push;
}

// ---------- pressure along the line ----------
// Like a real nib, the width changes only as the pen travels: its edge may
// widen by at most WIDEN of the distance moved and narrow by at most NARROW.
// Without this, pressure rising as the pen slows (a turn, a pause, a lift)
// swells the ink into a blot. `prev` is the last kept pressure, `L` the
// distance from that point, `w` the pen width, `unit` board units per CSS px.
// Below MIN_RUN CSS px the width counts as MIN_RUN, so thin pens are limited
// by hand travel too (Elaboramus model.js explains).
const WIDEN = 0.1, NARROW = 0.25, MIN_RUN = 6;
export function limitPressure(prev, pr, L, w, unit) {
  const per = L / Math.max(0.7 * w, MIN_RUN * (unit || 1));
  return Math.min(prev + WIDEN * per, Math.max(prev - NARROW * per, pr));
}

// At the lift, the last `d` units (at most half the stroke) may narrow but
// never widen. Changes `p` in place.
export function settleEnd(p, d) {
  const n = p.length / 3;
  if (n < 3) return p;
  const seg = i => Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]);
  let total = 0;
  for (let i = 1; i < n; i++) total += seg(i);
  const run = Math.min(d, total / 2);
  let s = n - 1;
  for (let acc = 0; s > 0 && acc < run; s--) acc += seg(s);
  for (let i = s + 1; i < n; i++) if (p[i * 3 + 2] > p[i * 3 - 1]) p[i * 3 + 2] = p[i * 3 - 1];
  return p;
}

// ---------- tip prediction ----------
// Where the pen is going when the browser can't say: points [x, y, …] after
// the last of `hist` ([{x, y, t}], oldest first). The guess follows the pen's
// current speed and turning rate along an arc, `aheadMs` ahead, less when the
// turn would pass MAX_TURN or the path would pass `most` units.
const MAX_TURN = 0.8, PREDICT_STEP = 4;
export function predict(hist, aheadMs, most) {
  const n = hist.length;
  if (n < 3) return [];
  const a = hist[0], b = hist[n - 1];
  const tm = (a.t + b.t) / 2;
  let k = 1;
  for (let i = 2; i < n - 1; i++) if (Math.abs(hist[i].t - tm) < Math.abs(hist[k].t - tm)) k = i;
  const m = hist[k];
  const d0 = m.t - a.t, d1 = b.t - m.t;
  if (d0 < 2 || d1 < 2) return [];
  const vx0 = (m.x - a.x) / d0, vy0 = (m.y - a.y) / d0;
  const vx1 = (b.x - m.x) / d1, vy1 = (b.y - m.y) / d1;
  const speed = Math.hypot(vx1, vy1);
  if (speed < 0.03 || Math.hypot(vx0, vy0) < 0.03) return [];
  let turn = Math.atan2(vy1, vx1) - Math.atan2(vy0, vx0);
  if (turn > Math.PI) turn -= 2 * Math.PI; else if (turn < -Math.PI) turn += 2 * Math.PI;
  const w = turn / ((d0 + d1) / 2);
  let T = Math.min(aheadMs, most / speed);
  if (Math.abs(w) * T > MAX_TURN) T = MAX_TURN / Math.abs(w);
  let h = Math.atan2(vy1, vx1) + w * d1 / 2;
  let x = b.x, y = b.y;
  const steps = Math.max(1, Math.ceil(T / PREDICT_STEP)), dt = T / steps;
  const out = [];
  for (let i = 0; i < steps; i++) {
    const hm = h + w * dt / 2;
    x += Math.cos(hm) * speed * dt; y += Math.sin(hm) * speed * dt;
    h += w * dt;
    out.push(x, y);
  }
  return out;
}

// ---------- stroke geometry ----------
// The centre line runs through the midpoints of the points, curving
// quadratically around each point: piece 0 is the straight head to the first
// midpoint, pieces 1 … n-2 the curves, piece n-1 the straight tail. The ink is
// every circle along that line, its radius following the pressure.

// Same width all along (a pen without pressure)? Then it is one plain line.
export function uniform(s) {
  const p = s.p;
  for (let i = 5; i < p.length; i += 3) if (p[i] !== p[2]) return false;
  return true;
}

const SAMPLE = 0.5, MAX_SAMPLES = 48;

// Samples of piece k as [x, y, r, …], its start included.
function samplePiece(s, k, out) {
  const p = s.p, n = p.length / 3;
  const R = i => widthAt(s, p[i * 3 + 2]) / 2;
  const X = i => p[i * 3], Y = i => p[i * 3 + 1];
  const mid = i => [(X(i) + X(i + 1)) / 2, (Y(i) + Y(i + 1)) / 2, (R(i) + R(i + 1)) / 2];
  out = out || [];
  if (n === 1) { out.push(X(0), Y(0), R(0)); return out; }
  let a, b;
  if (k === 0) { a = [X(0), Y(0), R(0)]; b = mid(0); }
  else if (k === n - 1) { a = mid(n - 2); b = [X(n - 1), Y(n - 1), R(n - 1)]; }
  else {
    a = mid(k - 1); b = mid(k);
    const c = [X(k), Y(k), R(k)];
    const len = Math.hypot(c[0] - a[0], c[1] - a[1]) + Math.hypot(b[0] - c[0], b[1] - c[1]);
    const m = Math.min(MAX_SAMPLES, Math.max(1, Math.ceil(len / SAMPLE)));
    for (let j = 0; j <= m; j++) {
      const t = j / m, u = 1 - t, A = u * u, B = 2 * u * t, C = t * t;
      out.push(A * a[0] + B * c[0] + C * b[0], A * a[1] + B * c[1] + C * b[1], A * a[2] + B * c[2] + C * b[2]);
    }
    return out;
  }
  const m = Math.min(MAX_SAMPLES, Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SAMPLE)));
  for (let j = 0; j <= m; j++) {
    const t = j / m;
    out.push(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
  }
  return out;
}

// The centre line, pieces [k0, k1), as one list of samples.
export function sampleStroke(s, k0, k1) {
  const n = s.p.length / 3;
  if (k0 === undefined) { k0 = 0; k1 = n === 1 ? 1 : n; }
  const out = [];
  for (let k = k0; k < k1; k++) {
    const one = samplePiece(s, k);
    const L = out.length;
    const skip = L && Math.abs(out[L - 3] - one[0]) < 1e-9 && Math.abs(out[L - 2] - one[1]) < 1e-9 ? 3 : 0;
    for (let i = skip; i < one.length; i++) out.push(one[i]);
  }
  return out;
}

// The outline of samples [x, y, r, …] as filled shapes, all wound the same
// way, so one nonzero fill paints their union once (no darker overlaps for
// translucent ink):
//   sink.poly([x, y, …])         a strip along gentle bends
//   sink.band(x0, y0, … x5, y5)  the band between two samples
//   sink.circle(x, y, r)         the ends of strips and bands
// Finished strokes use strips where they can; `round` (the live stroke, drawn
// a piece at a time) gives every sample a band and a circle.
export function outline(q, sink, round) {
  const n = q.length / 3;
  if (!n) return;
  if (n === 1) { sink.circle(q[0], q[1], q[2]); return; }
  if (!round) { strips(q, sink); return; }
  for (let i = 0; i < n - 1; i++) {
    band(sink, q[i * 3], q[i * 3 + 1], q[i * 3 + 2], q[i * 3 + 3], q[i * 3 + 4], q[i * 3 + 5]);
    sink.circle(q[i * 3], q[i * 3 + 1], q[i * 3 + 2]);
  }
  sink.circle(q[n * 3 - 3], q[n * 3 - 2], q[n * 3 - 1]);
}

function strips(q, sink) {
  const n = q.length / 3;
  const X = i => q[i * 3], Y = i => q[i * 3 + 1], R = i => q[i * 3 + 2];
  const ux = new Float64Array(n - 1), uy = new Float64Array(n - 1), ok = new Uint8Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = X(i + 1) - X(i), dy = Y(i + 1) - Y(i), L = Math.hypot(dx, dy);
    if (L > 1e-9) { ux[i] = dx / L; uy[i] = dy / L; }
    ok[i] = L > 1e-9 && Math.abs(R(i + 1) - R(i)) <= 0.15 * L ? 1 : 0;
  }
  const smooth = j => j > 0 && j < n - 1 && ok[j - 1] && ok[j] && ux[j - 1] * ux[j] + uy[j - 1] * uy[j] >= 0.955;
  const normal = (j, i) => {
    if (smooth(j)) {
      const bx = ux[j - 1] + ux[j], by = uy[j - 1] + uy[j], l = Math.hypot(bx, by);
      return [by / l, -bx / l];
    }
    return [uy[i], -ux[i]];
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < n - 1; i++) {
      if (!ok[i]) continue;
      const [ax, ay] = normal(i, i), [bx, by] = normal(i + 1, i);
      const ra = R(i), rb = R(i + 1), fx = X(i + 1) - X(i), fy = Y(i + 1) - Y(i);
      const right = (fx + bx * rb - ax * ra) * ux[i] + (fy + by * rb - ay * ra) * uy[i];
      const left = (fx - bx * rb + ax * ra) * ux[i] + (fy - by * rb + ay * ra) * uy[i];
      if (right <= 1e-9 || left <= 1e-9) { ok[i] = 0; changed = true; }
    }
  }
  let i = 0;
  while (i < n - 1) {
    if (!ok[i]) {
      band(sink, X(i), Y(i), R(i), X(i + 1), Y(i + 1), R(i + 1));
      sink.circle(X(i), Y(i), R(i));
      sink.circle(X(i + 1), Y(i + 1), R(i + 1));
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n - 1 && smooth(j)) j++;
    const right = [], left = [];
    for (let k = i; k <= j; k++) {
      const [nx, ny] = normal(k, k < j ? k : k - 1), r = R(k);
      right.push(X(k) + nx * r, Y(k) + ny * r);
      left.push(X(k) - nx * r, Y(k) - ny * r);
    }
    for (let k = left.length - 2; k >= 0; k -= 2) right.push(left[k], left[k + 1]);
    sink.poly(right);
    sink.circle(X(i), Y(i), R(i));
    sink.circle(X(j), Y(j), R(j));
    i = j;
  }
}

// The band between circles a and b (their tangent hull without the circles).
function band(sink, ax, ay, ar, bx, by, br) {
  const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
  if (L <= Math.abs(ar - br) + 1e-9) return;
  const ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
  const sa = (ar - br) / L, ca = Math.sqrt(1 - sa * sa);
  const px = nx * ca + ux * sa, py = ny * ca + uy * sa;
  const mx = -nx * ca + ux * sa, my = -ny * ca + uy * sa;
  sink.band(ax + mx * ar, ay + my * ar, bx + mx * br, by + my * br, bx, by,
    bx + px * br, by + py * br, ax + px * ar, ay + py * ar, ax, ay);
}

// [left, top, right, bottom], padded for the widest the ink can be.
export function bbox(s) {
  const p = s.p;
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < a) a = p[i];
    if (p[i] > c) c = p[i];
    if (p[i + 1] < b) b = p[i + 1];
    if (p[i + 1] > d) d = p[i + 1];
  }
  const m = s.w * 1.8;
  return [a - m, b - m, c + m, d + m];
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Does a circle of radius r at (x, y) touch stroke s?
export function hits(s, x, y, r) {
  const b = s.b || (s.b = bbox(s));
  if (x < b[0] - r || x > b[2] + r || y < b[1] - r || y > b[3] + r) return false;
  const p = s.p, rr = r + s.w;
  if (p.length === 3) return Math.hypot(p[0] - x, p[1] - y) <= rr;
  for (let i = 3; i < p.length; i += 3)
    if (segDist(x, y, p[i - 3], p[i - 2], p[i], p[i + 1]) <= rr) return true;
  return false;
}

// ---------- the area eraser ----------
// What is left of stroke s after a circle of radius r at (x, y) wipes the ink
// under it: null when the circle misses, otherwise a list of point arrays
// (possibly empty). Leftovers shorter than 0.2 units are dropped.
export function cutStroke(s, x, y, r) {
  const p = s.p, n = p.length / 3;
  const R = r + s.w * 0.5, RR = R * R;
  const inside = i => (p[i * 3] - x) ** 2 + (p[i * 3 + 1] - y) ** 2 <= RR;
  if (n === 1) return inside(0) ? [] : null;
  const parts = [];
  let cur = inside(0) ? null : [p[0], p[1], p[2]];
  let touched = !cur;
  for (let i = 1; i < n; i++) {
    const ax = p[i * 3 - 3], ay = p[i * 3 - 2], ap = p[i * 3 - 1];
    const bx = p[i * 3], by = p[i * 3 + 1], bp = p[i * 3 + 2];
    const dx = bx - ax, dy = by - ay, fx = ax - x, fy = ay - y;
    const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - RR;
    let t0 = 2, t1 = -1;
    if (A > 1e-12) {
      const D = B * B - 4 * A * C;
      if (D >= 0) { const sq = Math.sqrt(D); t0 = (-B - sq) / (2 * A); t1 = (-B + sq) / (2 * A); }
    } else if (C <= 0) { t0 = 0; t1 = 1; }
    const at = t => [ax + dx * t, ay + dy * t, ap + (bp - ap) * t];
    if (t1 < 0 || t0 > 1 || t1 <= t0) {
      if (cur) cur.push(bx, by, bp);
      continue;
    }
    touched = true;
    if (cur && t0 > 0) { cur.push(...at(t0)); parts.push(cur); }
    else if (cur) parts.push(cur);
    cur = t1 < 1 ? [...at(t1), bx, by, bp] : null;
  }
  if (cur) parts.push(cur);
  if (!touched) return null;
  return parts.filter(q => {
    let len = 0;
    for (let i = 3; i < q.length; i += 3) len += Math.hypot(q[i] - q[i - 3], q[i + 1] - q[i - 2]);
    return len >= 0.2;
  }).map(roundPoints);
}

// ---------- the sheet: strokes + tombstones, merged by id ----------
// Every operation records what it changed, in order, as a list of ops
// ({k:'put', s} | {k:'del', id} | {k:'tomb', id, t} | {k:'untomb', id}), so
// storage and the view replay exactly that.
export const sheet = () => ({ strokes: new Map(), gone: new Map() });
export const change = () => ({ ops: [] });

// Add a stroke or a newer version of one. Skipped when the sheet holds that
// id at a newer t (at the same t the version that sorts higher by content
// wins), or a tombstone at the same or a newer t (ties go to the erase).
export function put(sh, s, ch) {
  const g = sh.gone.get(s.id);
  if (g !== undefined && g >= s.t) return false;
  const cur = sh.strokes.get(s.id);
  if (cur && (cur.t > s.t || (cur.t === s.t && !wins(s, cur)))) return false;
  sh.strokes.set(s.id, s);
  ch && ch.ops.push({ k: 'put', s });
  if (g !== undefined) {
    sh.gone.delete(s.id);
    ch && ch.ops.push({ k: 'untomb', id: s.id });
  }
  return true;
}
const versionKey = s => s.c + '|' + s.w + '|' + s.p.join(',');
const wins = (a, b) => versionKey(a) > versionKey(b);

// Erase ids at time t. A stroke with a newer t survives.
export function erase(sh, ids, t, ch) {
  let any = false;
  for (const id of ids) {
    const cur = sh.strokes.get(id);
    if (cur && cur.t > t) continue;
    if (cur) {
      sh.strokes.delete(id);
      ch && ch.ops.push({ k: 'del', id });
    }
    const g = sh.gone.get(id);
    if (g === undefined || g < t) {
      sh.gone.set(id, t);
      ch && ch.ops.push({ k: 'tomb', id, t });
    }
    any = true;
  }
  return any;
}

// Apply strokes [{id,t,c,w,p}] and tombstones [[id, t]] from elsewhere.
export function merge(sh, strokes, gone, ch) {
  for (const s of strokes) put(sh, clean(s), ch);
  for (const [id, t] of gone) erase(sh, [id], t, ch);
}

export function maxT(sh) {
  let t = 0;
  for (const s of sh.strokes.values()) if (s.t > t) t = s.t;
  for (const g of sh.gone.values()) if (g > t) t = g;
  return t;
}

// ---------- edits: before/after pairs ----------
// An edit is a list of [before, after] strokes: [null, s] adds s, [s, null]
// removes s. Doing or redoing applies the `after` side, undoing the `before`
// side, each with one new t.
export function applyPairs(sh, pairs, undo, t, ch) {
  const list = undo ? pairs.slice().reverse() : pairs;
  const erased = [];
  for (const [before, after] of list) {
    const target = undo ? before : after, other = undo ? after : before;
    if (target) put(sh, { id: target.id, t, c: target.c, w: target.w, p: target.p }, ch);
    else if (other) erased.push(other.id);
  }
  if (erased.length) erase(sh, erased, t, ch);
}

// ---------- colours ----------
export function toHex8(c) {
  if (typeof c !== 'string') return '#000000ff';
  let h = c.trim().toLowerCase();
  if (h[0] !== '#') return '#000000ff';
  h = h.slice(1);
  if (!/^[0-9a-f]+$/.test(h)) return '#000000ff';
  if (h.length === 3 || h.length === 4) h = [...h].map(x => x + x).join('');
  if (h.length === 6) h += 'ff';
  return h.length === 8 ? '#' + h : '#000000ff';
}
function parse(c) {
  const h = toHex8(c);
  return [1, 3, 5, 7].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
}
const hex2 = v => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
const toLin = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toGam = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

function luminance(c) {
  const [r, g, b] = parse(c).map(toLin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
// WCAG contrast of the opaque colours.
export function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function linToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
function oklabToLin(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}
const inGamut = rgb => rgb.every(v => v >= -1e-4 && v <= 1 + 1e-4);

// Lightness flipped in OKLCH (L -> 1 - L), keeping hue and opacity and as
// much chroma as fits sRGB.
export function flip(c) {
  const [r, g, b, a] = parse(c);
  const [L, A, B] = linToOklab(toLin(r), toLin(g), toLin(b));
  const L2 = 1 - L;
  let rgb = oklabToLin(L2, A, B);
  if (!inGamut(rgb)) {
    let lo = 0, hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklabToLin(L2, A * mid, B * mid))) lo = mid; else hi = mid;
    }
    rgb = oklabToLin(L2, A * lo, B * lo);
  }
  return '#' + rgb.map(v => hex2(toGam(Math.min(1, Math.max(0, v))))).join('') + hex2(a);
}

const oklabL = c => { const [r, g, b] = parse(c); return linToOklab(toLin(r), toLin(g), toLin(b))[0]; };

// The colour a stroke shows in on paper of colour `paper`: flipped when it is
// hard to see (contrast under 3:1) and clearly on the paper's side of the
// lightness scale (OKLCH L under 0.45 on dark paper, over 0.7 on light).
export function displayColor(c, paper) {
  const h = toHex8(c);
  if (contrast(h, paper) >= 3) return h;
  const L = oklabL(h), dark = oklabL(paper) < 0.5;
  return (dark ? L < 0.45 : L > 0.7) ? flip(h) : h;
}

// ---------- export and import ----------
export const FORMAT = 'ink-board';

export function exportBoard(id, sh, t) {
  return {
    format: FORMAT, v: 1,
    board: { id, clock: t || maxT(sh) },
    strokes: [...sh.strokes.values()].map(clean).sort(order),
    gone: [...sh.gone.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  };
}

const isNum = v => typeof v === 'number' && Number.isFinite(v);
export function validStroke(s) {
  return !!s && typeof s.id === 'string' && s.id.length > 0 && s.id.length < 64 && Number.isInteger(s.t) && s.t > 0 &&
    typeof s.c === 'string' && /^#[0-9a-f]{8}$/.test(s.c) && isNum(s.w) && s.w > 0 && s.w < 200 &&
    Array.isArray(s.p) && s.p.length >= 3 && s.p.length % 3 === 0 && s.p.every(isNum);
}

// Check an export (an object or its JSON text). Invalid strokes and
// tombstones are dropped; anything that isn't an export throws.
export function parseExport(data) {
  let d;
  try { d = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { throw new Error('Not an ink board export'); }
  if (!d || d.format !== FORMAT || typeof d.board !== 'object' || !d.board) throw new Error('Not an ink board export');
  if (d.v !== 1) throw new Error('Saved by a newer version of the ink board');
  const strokes = (Array.isArray(d.strokes) ? d.strokes : []).filter(validStroke).map(clean);
  const gone = (Array.isArray(d.gone) ? d.gone : []).filter(g =>
    Array.isArray(g) && typeof g[0] === 'string' && Number.isInteger(g[1]) && g[1] > 0).map(g => [g[0], g[1]]);
  return { id: typeof d.board.id === 'string' ? d.board.id : null, strokes, gone };
}
