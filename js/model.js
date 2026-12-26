/* Elaboramus model: pure functions with no DOM, so Node can test them.
   Ids and the t clock, stroke geometry, merge (strokes + tombstones),
   colours (#rrggbbaa, light/dark flipping) and the Paper migration. */
(function (root) {
  'use strict';

  const PAGE_W = 1000;

  // ---------- ids ----------
  const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';
  function randomId(n) {
    const bytes = new Uint8Array(n);
    root.crypto.getRandomValues(bytes);
    let out = '';
    for (const b of bytes) out += B36[b % 36];
    return out;
  }
  const newClientId = () => randomId(8);
  const newPageId = () => randomId(10);
  const strokeId = (client, n) => client + ':' + n;

  // Next free counter for this client, given every id the page knows (strokes and tombstones).
  function nextSeq(ids, client) {
    const pre = client + ':';
    let n = 0;
    for (const id of ids) {
      if (!id.startsWith(pre)) continue;
      const k = Number(id.slice(pre.length));
      if (Number.isInteger(k) && k > n) n = k;
    }
    return n + 1;
  }

  // ---------- the t clock ----------
  // One more than the highest t this device has seen from anyone.
  function clock(t0) {
    let t = t0 || 0;
    return {
      get t() { return t; },
      see(x) { if (x > t) t = x; return t; },
      next() { return ++t; },
    };
  }

  // Drawing order: (t, id).
  function order(a, b) {
    return a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  // ---------- strokes ----------
  const clean = s => ({ id: s.id, t: s.t, c: s.c, w: s.w, p: s.p });

  // Coordinates are kept to 0.01 page units (a tenth of a pixel even at the
  // highest zoom), pressure to 0.001.
  const round2 = v => Math.round(v * 100) / 100;
  function roundPoints(p) {
    const out = new Array(p.length);
    for (let i = 0; i < p.length; i++) {
      if (i % 3 === 2) out[i] = Math.min(1, Math.max(0.05, Math.round(p[i] * 1000) / 1000));
      else out[i] = round2(p[i]);
    }
    return out;
  }

  const widthAt = (s, pr) => s.w * (0.3 + 1.4 * pr);

  // ---------- input smoothing ----------
  // An Apple Pencil reports a point every few milliseconds, each with a little
  // noise in position and pressure, which showed as small bumps along its
  // lines (a finger, at a point every 8–16 ms, didn't). Before a point is
  // kept: its position is the mean of the raw points from the last `windowMs`
  // (one point for a finger, so fingers are unchanged), and its pressure is
  // smoothed over time with time constant `tauMs`, however often it comes.
  // Points are {x, y, pr, t} with t in ms. Safari can hand over several
  // Pencil points with one timestamp; read literally, no time passed between
  // them, the pressure only moved once per batch and the width stepped at
  // every batch (a kink every frame). So each point is taken to come at least
  // `minDtMs` (one Pencil sample) after the one before.
  // A raw point that repeats the one before (same place, pressure and
  // timestamp) adds nothing and is skipped: counted, it would make time run fast. `tail()`
  // gives the points from the last mean to the last raw point, dropping the
  // oldest raw point each time, so a stroke ends where the pen lifted along
  // a curve instead of a straight jump.
  function smoother(windowMs, tauMs, minDtMs) {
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
  // The Pencil's pressure often rises while it slows down: at a turn, a
  // pause, or just before it lifts. The width followed it over almost no
  // distance, so the ink swelled into a blot there (a leak mid-stroke, a fat
  // tail at the end). Like a real nib, the width now changes only as the pen
  // travels: its edge may widen by at most WIDEN of the distance moved, and
  // narrow by at most NARROW (quicker, so lifting still tapers).
  // The rate was once set by the pen width alone, but the slowing before a
  // lift is a stretch of the hand (about 10 CSS px), many widths of a thin
  // pen, so Fine and Medium swelled as if unlimited. Below MIN_RUN CSS px the
  // width counts as MIN_RUN: a pressure step takes as much hand travel on a
  // thin pen as on a 9-wide one.
  // `prev` is the last kept point's pressure, `L` the distance from it (page
  // units), `w` the pen width, `unit` page units per CSS px (1 / zoom).
  const WIDEN = 0.1, NARROW = 0.25, MIN_RUN = 6;
  function limitPressure(prev, pr, L, w, unit) {
    const per = L / Math.max(0.7 * w, MIN_RUN * (unit || 1));   // pressure step that moves the edge by L
    return Math.min(prev + WIDEN * per, Math.max(prev - NARROW * per, pr));
  }

  // When the pen lifts, the stroke's last `d` page units (at most half the
  // stroke) may narrow but never widen: each point's pressure is at most the
  // one before it. However slowly the width grows, a pen that slows and
  // presses before lifting still grows it a little over that last stretch; a
  // nib leaves no blob there. Changes `p` ([x, y, pr, …]) in place.
  function settleEnd(p, d) {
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
  // Where the pen is going, when the browser can't say: points [x, y, …]
  // after the last of `hist` ([{x, y, t}], oldest first, spanning a few tens
  // of ms). A straight guess along the recent speed poked out of fast curves
  // as short straight lines (on a quick circle the pen turns by half a radian
  // in 24 ms). So the guess follows the pen's current turning rate: the
  // heading of the older half of `hist` and of the newer half give the turn
  // per ms, and the tip continues along that arc. It looks `aheadMs` ahead,
  // less when the turn over that time would pass MAX_TURN (a tight or
  // uncertain curve) or the path would pass `most` units.
  const MAX_TURN = 0.8, PREDICT_STEP = 4;   // radians; ms between predicted points
  function predict(hist, aheadMs, most) {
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
    if (speed < 0.03 || Math.hypot(vx0, vy0) < 0.03) return [];   // px/ms: barely moving
    let turn = Math.atan2(vy1, vx1) - Math.atan2(vy0, vx0);
    if (turn > Math.PI) turn -= 2 * Math.PI; else if (turn < -Math.PI) turn += 2 * Math.PI;
    const w = turn / ((d0 + d1) / 2);                  // radians per ms
    let T = Math.min(aheadMs, most / speed);
    if (Math.abs(w) * T > MAX_TURN) T = MAX_TURN / Math.abs(w);
    // The newer chord's heading belongs to its middle; bring it up to now.
    let h = Math.atan2(vy1, vx1) + w * d1 / 2;
    let x = b.x, y = b.y;
    const steps = Math.max(1, Math.ceil(T / PREDICT_STEP)), dt = T / steps;
    const out = [];
    for (let i = 0; i < steps; i++) {
      const hm = h + w * dt / 2;                       // midpoint heading: follows the arc closely
      x += Math.cos(hm) * speed * dt; y += Math.sin(hm) * speed * dt;
      h += w * dt;
      out.push(x, y);
    }
    return out;
  }

  // ---------- stroke geometry ----------
  // A stroke's centre line runs through the midpoints of its points, curving
  // (quadratically) around each point: piece 0 is the straight head from the
  // first point to the first midpoint, pieces 1 … n-2 the curves, and piece
  // n-1 the straight tail to the last point. The ink is every circle along
  // that line, its radius following the pressure.

  // Same width all along (a pen without pressure)? Then it is one plain line.
  function uniform(s) {
    const p = s.p;
    for (let i = 5; i < p.length; i += 3) if (p[i] !== p[2]) return false;
    return true;
  }

  // Page units between samples on long pieces, and the most samples a piece
  // gets: fine enough that a fast, curving stroke stays round at 6× zoom.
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

  // The whole centre line, pieces [k0, k1), as one list of samples.
  function sampleStroke(s, k0, k1) {
    const n = s.p.length / 3;
    if (k0 === undefined) { k0 = 0; k1 = n === 1 ? 1 : n; }
    const out = [];
    for (let k = k0; k < k1; k++) {
      const one = samplePiece(s, k);
      const L = out.length;
      // Skip a start that repeats the previous piece's end.
      const skip = L && Math.abs(out[L - 3] - one[0]) < 1e-9 && Math.abs(out[L - 2] - one[1]) < 1e-9 ? 3 : 0;
      for (let i = skip; i < one.length; i++) out.push(one[i]);
    }
    return out;
  }

  // The outline of samples [x, y, r, …] as filled shapes, all wound the same
  // way so that one nonzero fill paints their union exactly once (no darker
  // overlaps for translucent ink):
  //   sink.poly([x, y, …])          a strip: a run of samples with gentle bends,
  //                                 one side forward and the other back
  //   sink.band(x0, y0, … x5, y5)  the exact band between two samples: both
  //                                 tangent points and the centre at each end
  //   sink.circle(x, y, r)          ends of strips and bands
  // Finished strokes use strips where they can (cheap to fill). With `round`
  // (the live stroke, drawn a piece at a time) every sample gets a band and a circle.
  function outline(q, sink, round) {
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

  // Finished strokes: runs of gentle segments become one strip polygon each
  // (cheap to fill); the rest are bands. A segment joins a strip when its width
  // changes slowly (under 0.15 of its length), the bends at its ends are under
  // 0.3 rad, and neither edge of the strip folds back along it. Circles cover
  // the ends of strips and bands.
  function strips(q, sink) {
    const n = q.length / 3;
    const X = i => q[i * 3], Y = i => q[i * 3 + 1], R = i => q[i * 3 + 2];
    const ux = new Float64Array(n - 1), uy = new Float64Array(n - 1), ok = new Uint8Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      const dx = X(i + 1) - X(i), dy = Y(i + 1) - Y(i), L = Math.hypot(dx, dy);
      if (L > 1e-9) { ux[i] = dx / L; uy[i] = dy / L; }
      ok[i] = L > 1e-9 && Math.abs(R(i + 1) - R(i)) <= 0.15 * L ? 1 : 0;
    }
    // Joint j (between segments j-1 and j) is smooth when both are in and it bends gently.
    const smooth = j => j > 0 && j < n - 1 && ok[j - 1] && ok[j] && ux[j - 1] * ux[j] + uy[j - 1] * uy[j] >= 0.955;
    // Offset direction (right-hand normal) at sample j, as segment i sees it.
    const normal = (j, i) => {
      if (smooth(j)) {
        const bx = ux[j - 1] + ux[j], by = uy[j - 1] + uy[j], l = Math.hypot(bx, by);
        return [by / l, -bx / l];
      }
      return [uy[i], -ux[i]];
    };
    // Drop segments whose strip edges would fold back, until none do.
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
      // A strip from sample i to sample j.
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
  // The exact band between circles a and b (their tangent hull without the circles).
  function band(sink, ax, ay, ar, bx, by, br) {
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    if (L <= Math.abs(ar - br) + 1e-9) return;           // one circle holds the other
    const ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
    const sa = (ar - br) / L, ca = Math.sqrt(1 - sa * sa);
    const px = nx * ca + ux * sa, py = ny * ca + uy * sa;
    const mx = -nx * ca + ux * sa, my = -ny * ca + uy * sa;
    sink.band(ax + mx * ar, ay + my * ar, bx + mx * br, by + my * br, bx, by,
      bx + px * br, by + py * br, ax + px * ar, ay + py * ar, ax, ay);
  }




  function bbox(s) {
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

  // Does a circle of radius r at (x, y) touch stroke s? s.b must be its bbox.
  function hits(s, x, y, r) {
    const b = s.b || (s.b = bbox(s));
    if (x < b[0] - r || x > b[2] + r || y < b[1] - r || y > b[3] + r) return false;
    const p = s.p, rr = r + s.w;
    if (p.length === 3) return Math.hypot(p[0] - x, p[1] - y) <= rr;
    for (let i = 3; i < p.length; i += 3)
      if (segDist(x, y, p[i - 3], p[i - 2], p[i], p[i + 1]) <= rr) return true;
    return false;
  }

  // ---------- the area eraser ----------
  // What is left of stroke s after a circle of radius r at (x, y) wipes the
  // ink under it: null when the circle misses, otherwise a list of point
  // arrays (possibly empty). The cut reaches half the ink's width further, so
  // the round ends of what remains stay outside the circle.
  function cutStroke(s, x, y, r) {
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
      // Where the segment a→b is inside the circle: t in [t0, t1].
      const dx = bx - ax, dy = by - ay, fx = ax - x, fy = ay - y;
      const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - RR;
      let t0 = 2, t1 = -1;
      if (A > 1e-12) {
        const D = B * B - 4 * A * C;
        if (D >= 0) { const sq = Math.sqrt(D); t0 = (-B - sq) / (2 * A); t1 = (-B + sq) / (2 * A); }
      } else if (C <= 0) { t0 = 0; t1 = 1; }
      const at = t => [ax + dx * t, ay + dy * t, ap + (bp - ap) * t];
      if (t1 < 0 || t0 > 1 || t1 <= t0) {           // the circle misses this segment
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
    // Drop crumbs: leftovers shorter than a fifth of a unit.
    return parts.filter(q => {
      let len = 0;
      for (let i = 3; i < q.length; i += 3) len += Math.hypot(q[i] - q[i - 3], q[i + 1] - q[i - 2]);
      return len >= 0.2;
    }).map(roundPoints);
  }

  // ---------- scribble to erase ----------
  // A tight zigzag back and forth: its swings, seen along their own direction
  // (a) and across it (b), or null when the points are something else.
  // `unit` is page units per CSS px: what counts as tight or tiny is a matter
  // of the hand, not of the page.
  // Loose for the scribble itself, which only reaches what was just written;
  // tight for telling shading that is already there.
  const LOOSE = { swings: 4, advance: 0.6, straight: 0.55 }, TIGHT = { swings: 6, advance: 0.3, straight: 0.75 };
  const SWING_MIN = 10, SWING_MS = 450;
  function zigzag(p, unit, rule) {
    const n = p.length / 3;
    if (n < rule.swings + 1) return null;
    // The swings' direction: the mean of every step's, there and back alike.
    let c2 = 0, s2 = 0, len = 0;
    for (let i = 1; i < n; i++) {
      const dx = p[i * 3] - p[i * 3 - 3], dy = p[i * 3 + 1] - p[i * 3 - 2], l = Math.hypot(dx, dy);
      if (!l) continue;
      c2 += (dx * dx - dy * dy) / l; s2 += 2 * dx * dy / l; len += l;
    }
    const th = Math.atan2(s2, c2) / 2, ux = Math.cos(th), uy = Math.sin(th);
    const at = i => ({ a: p[i * 3] * ux + p[i * 3 + 1] * uy, b: p[i * 3 + 1] * ux - p[i * 3] * uy, x: p[i * 3], y: p[i * 3 + 1], i });
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { const { a } = at(i); if (a < lo) lo = a; if (a > hi) hi = a; }
    const slack = Math.max(6 * unit, (hi - lo) * 0.15);
    // Where it turns back by more than the slack.
    const turns = [at(0)];
    let far = at(0), dir = 0;
    for (let i = 1; i < n; i++) {
      const q = at(i);
      if (!dir) { if (Math.abs(q.a - turns[0].a) > slack) { dir = Math.sign(q.a - turns[0].a); far = q; } continue; }
      if ((q.a - far.a) * dir >= 0) far = q;
      else if ((far.a - q.a) * dir > slack) { turns.push(far); far = q; dir = -dir; }
    }
    if (dir) turns.push(far);
    const k = turns.length - 1;
    if (k < rule.swings) return null;
    const mid = xs => xs.sort((x, y) => x - y)[xs.length >> 1];
    const runs = [], steps = [];
    let along = 0;
    for (let i = 1; i <= k; i++) {
      const r = Math.abs(turns[i].a - turns[i - 1].a);
      runs.push(r); along += r; steps.push(Math.abs(turns[i].b - turns[i - 1].b));
    }
    const swing = mid(runs), step = mid(steps);
    if (swing < SWING_MIN * unit || step > swing * rule.advance || along < len * rule.straight) return null;
    const b = [Math.min(...turns.map(t => t.b)), Math.max(...turns.map(t => t.b))];
    // Over and over the same line: making it bolder.
    if (b[1] - b[0] < Math.max(5 * unit, swing * 0.08)) return null;
    return { ux, uy, turns, swing, step, b0: b[0], b1: b[1] };
  }

  // The ids of the strokes that scribble p rubs out: those it crosses, and what
  // little of the same writing sticks out beside them. `times` has the time of
  // each point (ms); a rest at the end, to look at the hint, doesn't count.
  // Only strokes that `may(id)` allows can go; the others still tell what the
  // zigzag is.
  // Empty when it isn't a scribble, or is one that is meant to stay:
  //  - shading: it turns back at an outline, or crosses nothing;
  //  - a quick wave along an axis;
  //  - more shading on top of shading.
  function scribbled(p, strokes, unit, times, may = () => true) {
    const z = zigzag(p, unit, LOOSE);
    if (!z) return [];
    const last = z.turns.length - 2;
    if (times[z.turns[last].i] - times[0] > last * SWING_MS) return [];
    const { ux, uy, turns, swing } = z, m = z.step / 2 + 6 * unit;
    const xs = turns.map(t => t.x), ys = turns.map(t => t.y);
    const X0 = Math.min(...xs) - m, X1 = Math.max(...xs) + m, Y0 = Math.min(...ys) - m, Y1 = Math.max(...ys) + m;
    const size = Math.hypot(X1 - X0, Y1 - Y0);
    // How far along the swings a point lies: 0 and 1 are where they turn, on
    // the lines through the turns of each side, so slanting edges count too.
    // An end that stopped short, part way through a swing, isn't an edge.
    const up = turns[1].a > turns[0].a ? 1 : 0, end = turns.length - 1;
    const whole = (t, i) => (i && i < end) || Math.abs(t.a - turns[i ? end - 1 : 1].a) > swing * 0.8;
    const side = k => turns.filter((t, i) => i % 2 === k && whole(t, i)).sort((x, y) => x.b - y.b);
    const his = side(up), los = side(1 - up);
    const edge = (side, b) => {
      const i = side.findIndex(t => t.b >= b);
      if (i === 0) return side[0].a;
      if (i < 0) return side[side.length - 1].a;
      const s = side[i - 1], t = side[i];
      return s.a + (t.a - s.a) * (b - s.b) / (t.b - s.b || 1);
    };
    const place = (x, y) => {
      const a = x * ux + y * uy, b = y * ux - x * uy;
      if (b < z.b0 - m || b > z.b1 + m) return NaN;
      const lo = edge(los, b), hi = edge(his, b);
      return hi - lo > swing * 0.1 ? (a - lo) / (hi - lo) : NaN;
    };
    const near = [];
    for (const s of strokes) {
      const q = s.p, bb = s.b || (s.b = bbox(s));
      if (bb[2] < X0 || bb[0] > X1 || bb[3] < Y0 || bb[1] > Y1) continue;
      // Shares of the stroke's length that are crossed, and that are inside at all.
      let all = 0, crossed = 0, inside = 0, middle = 0, along = 0;
      const count = (x, y, l, db) => {
        const f = place(x, y), b = y * ux - x * uy;
        all += l;
        if (f >= 0.1 && f <= 0.9 && b >= z.b0 && b <= z.b1) crossed += l;     // beside it isn't under it
        if (f >= -0.12 && f <= 1.12) inside += l;
        if (f >= 0.3 && f <= 0.7) { middle += l; along += db; }
      };
      if (q.length === 3) count(q[0], q[1], 1, 0);
      for (let i = 3; i < q.length; i += 3) {
        const dx = q[i] - q[i - 3], dy = q[i + 1] - q[i - 2], l = Math.hypot(dx, dy);
        const cuts = Math.min(64, Math.max(1, Math.ceil(l / (6 * unit))));
        for (let j = 0; j < cuts; j++) count(q[i - 3] + dx * (j + 0.5) / cuts, q[i - 2] + dy * (j + 0.5) / cuts, l / cuts, Math.abs(dy * ux - dx * uy) / cuts);
      }
      if (!all) continue;
      near.push({ s, all, crossed: crossed / all, inside: inside / all, middle, along });
    }
    // An axis, on its own or as part of a stroke: straight along the middle of a
    // wave that is longer than it is high, and running on past it.
    const long = z.b1 - z.b0;
    if (long > swing * 0.8 && near.some(e => e.middle > long * 0.7 && e.along > e.middle * 0.85 && e.all * (1 - e.inside) > long * 0.05)) return [];
    // A stroke larger than the scribble has to be mostly under it; of a letter, a third will do.
    const large = e => Math.hypot(e.s.b[2] - e.s.b[0], e.s.b[3] - e.s.b[1]) > size * 0.8;
    const core = near.filter(e => may(e.s.id) && e.crossed >= (large(e) ? 0.6 : 0.33) && !zigzag(e.s.p, unit, TIGHT));
    if (!core.length) return [];
    // An outline, about as large as the scribble, that most turns stop at.
    const outlines = near.filter(e => !core.includes(e) && large(e));
    if (outlines.length) {
      const r = swing * 0.1 + 5 * unit;
      const stops = turns.slice(1, -1).filter(t => outlines.some(e => hits(e.s, t.x, t.y, r)));
      if (stops.length >= (turns.length - 2) * 0.6) return [];
    }
    return near.filter(e => core.includes(e) || (may(e.s.id) && e.inside >= (large(e) ? 0.7 : 0.5))).map(e => e.s.id);
  }

  // ---------- the sheet: strokes + tombstones, merged by id ----------
  // Every operation records what it changed, in order, as a list of ops
  // ({k:'put', s} | {k:'del', id} | {k:'tomb', id, t} | {k:'untomb', id}),
  // so storage and the view can replay exactly that.
  const sheet = () => ({ strokes: new Map(), gone: new Map() });
  const change = () => ({ ops: [] });

  // Add a stroke, or a newer version of one (restore, move, recolor).
  // Skipped when the page already holds that id at a newer t (at the same t,
  // the version that sorts higher by content wins), or a tombstone at the same
  // or a newer t (ties go to the erase).
  function put(sh, s, ch) {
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

  // Two different versions of a stroke with the same t (two devices edited it
  // at once with equal clocks): every device keeps the same one, by content.
  const versionKey = s => s.c + '|' + s.w + '|' + s.p.join(',');
  function wins(a, b) {
    const ka = versionKey(a), kb = versionKey(b);
    return ka > kb;
  }

  // Erase ids at time t. A stroke with a newer t (restored or changed later) survives.
  function erase(sh, ids, t, ch) {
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

  // Apply another device's sheet: strokes [{id,t,c,w,p}] and gone [[id, t]].
  function merge(sh, strokes, gone, ch) {
    for (const s of strokes) put(sh, clean(s), ch);
    for (const [id, t] of gone) erase(sh, [id], t, ch);
  }

  // Highest t a sheet holds.
  function maxT(sh) {
    let t = 0;
    for (const s of sh.strokes.values()) if (s.t > t) t = s.t;
    for (const g of sh.gone.values()) if (g > t) t = g;
    return t;
  }

  // ---------- editing: before/after pairs ----------
  // Every edit is a list of pairs [before, after] of clean strokes:
  // [null, s] adds s, [s, null] removes s, [s, s2] changes s into s2 (move,
  // recolor). Doing or redoing applies the `after` side, undoing the `before`
  // side, each with one new t. Changes carry whole strokes rather than offsets,
  // so concurrent edits settle the same way on every device (newest t wins).
  function applyPairs(sh, pairs, undo, t, ch) {
    const list = undo ? pairs.slice().reverse() : pairs;
    const erased = [];
    for (const [before, after] of list) {
      const target = undo ? before : after, other = undo ? after : before;
      if (target) put(sh, { id: target.id, t, c: target.c, w: target.w, p: target.p }, ch);
      else if (other) erased.push(other.id);
    }
    if (erased.length) erase(sh, erased, t, ch);
  }

  function translate(s, dx, dy) {
    const p = s.p.slice();
    for (let i = 0; i < p.length; i += 3) { p[i] = round2(p[i] + dx); p[i + 1] = round2(p[i + 1] + dy); }
    return { id: s.id, c: s.c, w: s.w, p };
  }

  // ---------- the two-finger tap ----------
  // Two fingers land together, stay put and lift soon after. Told apart here,
  // on the events' own times (a busy page handles them late), whatever else the
  // fingers set off meanwhile. In quick tapping the next tap often lands before
  // the last finger of this one is up: this one counts then, and that finger
  // no longer matters. `landed` and `lifted` return true when a tap is complete.
  const TWO_TAP = { join: 250, ms: 500, brief: 250, move: 10 };   // ms, ms, ms by a hovering Pencil, CSS px
  function twoTap() {
    let g = null;
    const good = t => g.ok && g.n === 2 && t - g.t0 <= (g.brief ? TWO_TAP.brief : TWO_TAP.ms);
    return {
      landed(id, x, y, t, brief) {
        let done = false;
        if (g && g.n === 2 && g.down.size === 1) { done = good(t); g = null; }
        // Fingers down for longer (a resting palm, a lift that never came) are no part of this tap.
        if (!g || t - g.t0 > TWO_TAP.ms) g = { n: 0, t0: t, ok: true, brief: false, down: new Map() };
        g.n++;
        if (g.n > 2 || t - g.t0 > TWO_TAP.join) g.ok = false;
        if (brief) g.brief = true;
        g.down.set(id, [x, y]);
        return done;
      },
      moved(id, x, y) {
        const p = g && g.down.get(id);
        if (p && Math.hypot(x - p[0], y - p[1]) > TWO_TAP.move) g.ok = false;
      },
      lifted(id, t, cancelled) {
        if (!g || !g.down.delete(id)) return false;
        if (cancelled) g.ok = false;
        if (g.down.size) return false;
        const done = good(t);
        g = null;
        return done;
      },
      pending: () => !!g && g.ok && g.n === 2,     // so far, this is one
      reset() { g = null; },
    };
  }

  // Point in polygon (flat [x, y, x, y, ...]), even-odd rule.
  function inPolygon(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
      const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  // Strokes a lasso takes: at least half of their points inside the loop.
  function lassoPick(strokes, poly) {
    if (poly.length < 6) return [];
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = 0; i < poly.length; i += 2) {
      a = Math.min(a, poly[i]); c = Math.max(c, poly[i]);
      b = Math.min(b, poly[i + 1]); d = Math.max(d, poly[i + 1]);
    }
    const out = [];
    for (const s of strokes) {
      const bb = s.b || bbox(s);
      if (bb[2] < a || bb[0] > c || bb[3] < b || bb[1] > d) continue;
      let n = 0, k = 0;
      for (let i = 0; i < s.p.length; i += 3, k++) if (inPolygon(s.p[i], s.p[i + 1], poly)) n++;
      if (n * 2 >= k) out.push(s.id);
    }
    return out;
  }

  // Closed outlines around clusters of writing, `pad` page units from the ink:
  // [[x, y, x, y, …], …]. Words on a line and lines of a paragraph share one;
  // writing further apart gets its own. How far that is follows the size of
  // the writing.
  //
  // Strokes near each other for their size are grouped first, so a large title
  // and small notes each keep their own idea of near.
  function clusters(strokes, pad) {
    const all = strokes.map(s => {
      const b = s.b || bbox(s);
      return { s, b, m: Math.min(60, Math.max(16, b[2] - b[0], b[3] - b[1])), up: null };
    }).sort((a, b) => a.b[1] - b.b[1]);
    const root = a => { while (a.up) { if (a.up.up) a.up = a.up.up; a = a.up; } return a; };
    const near = 2.4 * pad, most = Math.max(near, 60);
    let open = [];                       // strokes further up that may still be near
    for (const a of all) {
      open = open.filter(o => a.b[1] - o.b[3] <= most);
      for (const o of open) {
        const m = Math.min(a.m, o.m), gx = Math.max(a.b[0] - o.b[2], o.b[0] - a.b[2]), gy = a.b[1] - o.b[3];
        if (gx > Math.max(near, 1.6 * m) || gy > Math.max(near, 0.8 * m)) continue;
        const p = root(a), q = root(o);
        if (p !== q) p.up = q;
      }
      open.push(a);
    }
    const groups = new Map();
    for (const a of all) { const r = root(a); if (groups.has(r)) groups.get(r).push(a.s); else groups.set(r, [a.s]); }
    return [...groups.values()].flatMap(g => edges(g, pad));
  }

  // The outline of one group (or a few, where its ink has wide gaps).
  // The ink is marked on a coarse grid, grown until neighbours touch, shrunk
  // back to `pad` (which leaves the gaps filled), softened, and its edge traced.
  function edges(strokes, pad) {
    const sizes = strokes.map(s => { const b = s.b || bbox(s); return Math.max(b[2] - b[0], b[3] - b[1]); }).sort((a, b) => a - b);
    const mid = sizes[sizes.length >> 1], within = (v, a, b) => Math.min(b, Math.max(a, v));
    const jx = Math.max(pad, within(mid * 0.9, 16, 60)), jy = Math.max(pad, within(mid * 0.45, 10, 30));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) {
      const b = s.b || bbox(s);
      x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
    }
    const mx = jx + pad * 2, my = jy + pad * 2;
    const u = Math.max(pad / 4, Math.sqrt((x1 - x0 + 2 * mx) * (y1 - y0 + 2 * my) / 90000));   // cell size
    x0 -= mx + 3 * u; y0 -= my + 3 * u;
    const w = Math.ceil((x1 + mx - x0) / u) + 4, h = Math.ceil((y1 + my - y0) / u) + 4;
    let g = new Uint8Array(w * h);
    const mark = (x, y, r) => {
      const a = Math.round((x - r - x0) / u), b = Math.round((x + r - x0) / u), c = Math.round((y - r - y0) / u), d = Math.round((y + r - y0) / u);
      for (let j = c; j <= d; j++) for (let i = a; i <= b; i++) g[j * w + i] = 1;
    };
    for (const s of strokes) {
      const p = s.p, r = s.w / 2;
      mark(p[0], p[1], r);
      for (let i = 3; i < p.length; i += 3) {
        const dx = p[i] - p[i - 3], dy = p[i + 1] - p[i - 2], n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / u));
        for (let k = 1; k <= n; k++) mark(p[i - 3] + dx * k / n, p[i - 2] + dy * k / n, r);
      }
    }
    // Set cells within n of a cell that is `v` to `v`, along rows (step 1) or columns.
    const spread = (v, n, along) => {
      if (n < 1) return;
      const out = g.slice(), lines = along ? h : w, len = along ? w : h, step = along ? 1 : w, next = along ? w : 1;
      for (let l = 0; l < lines; l++) {
        let since = Infinity;
        for (let i = 0, k = l * next; i < len; i++, k += step) { since = g[k] === v ? 0 : since + 1; if (since <= n) out[k] = v; }
        since = Infinity;
        for (let i = len - 1, k = l * next + (len - 1) * step; i >= 0; i--, k -= step) { since = g[k] === v ? 0 : since + 1; if (since <= n) out[k] = v; }
      }
      g = out;
    };
    const cells = v => Math.round(v / u);
    spread(1, cells(jx), true); spread(1, cells(jy), false);
    spread(0, cells(jx) - cells(pad), true); spread(0, cells(jy) - cells(pad), false);
    // Soften: two passes of a box blur, so corners come out round.
    let f = Float32Array.from(g);
    const R = Math.max(1, Math.round(pad * 0.4 / u));
    const blur = (step, len, lines, next) => {
      const out = new Float32Array(f.length);
      for (let l = 0; l < lines; l++) {
        const at = i => (i < 0 || i >= len ? 0 : f[l * next + i * step]);
        let sum = 0;
        for (let i = -R; i <= R; i++) sum += at(i);
        for (let i = 0; i < len; i++) { out[l * next + i * step] = sum / (2 * R + 1); sum += at(i + R + 1) - at(i - R); }
      }
      f = out;
    };
    for (let k = 0; k < 2; k++) { blur(1, w, h, w); blur(w, h, w, 1); }
    // Marching squares at one half, the inside kept on the right. An edge is
    // named by its cell: 2k for the side towards x + 1, 2k + 1 towards y + 1.
    const T = 0.5, to = new Map();
    for (let j = 0; j < h - 1; j++) for (let i = 0; i < w - 1; i++) {
      const k = j * w + i;
      const c = (f[k] > T ? 1 : 0) | (f[k + 1] > T ? 2 : 0) | (f[k + w + 1] > T ? 4 : 0) | (f[k + w] > T ? 8 : 0);
      if (c === 0 || c === 15) continue;
      const top = 2 * k, left = 2 * k + 1, right = 2 * (k + 1) + 1, low = 2 * (k + w);
      switch (c) {
        case 1: to.set(top, left); break;
        case 2: to.set(right, top); break;
        case 3: to.set(right, left); break;
        case 4: to.set(low, right); break;
        case 5: to.set(top, left); to.set(low, right); break;
        case 6: to.set(low, top); break;
        case 7: to.set(low, left); break;
        case 8: to.set(left, low); break;
        case 9: to.set(top, low); break;
        case 10: to.set(right, top); to.set(left, low); break;
        case 11: to.set(right, low); break;
        case 12: to.set(left, right); break;
        case 13: to.set(top, right); break;
        case 14: to.set(left, top); break;
      }
    }
    const point = e => {
      const k = e >> 1, i = k % w, j = (k - i) / w, down = e & 1, a = f[k], b = f[k + (down ? w : 1)], t = (T - a) / (b - a);
      return [x0 + (i + (down ? 0 : t)) * u, y0 + (j + (down ? t : 0)) * u];
    };
    const loops = [];
    while (to.size) {
      const first = to.keys().next().value, loop = [];
      for (let e = first; to.has(e);) { const n = to.get(e); to.delete(e); loop.push(...point(e)); e = n; }
      let area = 0;
      for (let i = 0, j = loop.length - 2; i < loop.length; j = i, i += 2) area += loop[j] * loop[i + 1] - loop[i] * loop[j + 1];
      if (area > 0) loops.push(loop);      // the other way round is a hole
    }
    return loops;
  }

  // ---------- colours ----------
  function toHex8(c) {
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
  // WCAG contrast of the opaque colours (opacity is ignored on purpose: a
  // highlighter keeps its hue, it is not flipped for being translucent).
  function contrast(a, b) {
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

  // Lightness flipped in OKLCH (L -> 1 - L), keeping hue, opacity and as much chroma as fits sRGB.
  function flip(c) {
    const [r, g, b, a] = parse(c);
    const [L, A, B] = linToOklab(toLin(r), toLin(g), toLin(b));
    const L2 = 1 - L;
    let k = 1, rgb = oklabToLin(L2, A, B);
    if (!inGamut(rgb)) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (inGamut(oklabToLin(L2, A * mid, B * mid))) lo = mid; else hi = mid;
      }
      k = lo;
      rgb = oklabToLin(L2, A * k, B * k);
    }
    return '#' + rgb.map(v => hex2(toGam(Math.min(1, Math.max(0, v))))).join('') + hex2(a);
  }

  // What a colour input gives back, as #rrggbbaa in sRGB: hex (3, 4, 6 or 8
  // digits), rgb()/rgba(), or color(display-p3 | srgb r g b [/ a]) from the
  // picker with alpha and colorspace="display-p3". Returns null when unreadable.
  // `alpha` is used when the value carries no opacity of its own.
  function parseCssColor(v, alpha) {
    if (typeof v !== 'string') return null;
    const s = v.trim().toLowerCase();
    const keep = a => (a === undefined ? (alpha === undefined ? 1 : alpha) : a);
    const num = (x, scale) => {
      if (x === undefined) return undefined;
      if (x.endsWith('%')) return parseFloat(x) / 100;
      const n = parseFloat(x);
      return Number.isFinite(n) ? n / scale : NaN;
    };
    let r, g, b, a;
    if (s[0] === '#') {
      const h = s.slice(1);
      if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(h)) return null;
      const [R, G, B, A] = parse(s);
      return toHex8('#' + [R, G, B].map(hex2).join('') + hex2(h.length === 4 || h.length === 8 ? A : keep()));
    }
    let m = /^rgba?\(([^)]*)\)$/.exec(s);
    if (m) {
      const parts = m[1].split(/[\s,/]+/).filter(Boolean);
      if (parts.length < 3) return null;
      [r, g, b] = parts.slice(0, 3).map(x => num(x, 255));
      a = num(parts[3], 1);
    } else if ((m = /^color\(\s*(display-p3|srgb)\s+([^)]*)\)$/.exec(s))) {
      const parts = m[2].split(/[\s/]+/).filter(Boolean);
      if (parts.length < 3) return null;
      [r, g, b] = parts.slice(0, 3).map(x => num(x, 1));
      a = num(parts[3], 1);
      if (m[1] === 'display-p3' && [r, g, b].every(Number.isFinite)) {
        const [lr, lg, lb] = [r, g, b].map(toLin);
        [r, g, b] = [
          1.2249401762805598 * lr - 0.22494017628055996 * lg,
          -0.04205695470968816 * lr + 1.0420569547096881 * lg,
          -0.019637554590334432 * lr - 0.07863604555063187 * lg + 1.0982736001409663 * lb,
        ].map(x => toGam(Math.min(1, Math.max(0, x))));
      }
    } else return null;
    if (![r, g, b].every(Number.isFinite) || (a !== undefined && !Number.isFinite(a))) return null;
    return '#' + [r, g, b, keep(a)].map(hex2).join('');
  }

  const oklabL = c => { const [r, g, b] = parse(c); return linToOklab(toLin(r), toLin(g), toLin(b))[0]; };

  // The colour a stroke is shown in on a page of colour `page`: flipped when it
  // is hard to see (contrast below 3:1) and clearly on the page's side of the
  // lightness scale (OKLCH L below 0.45 on a dark page, above 0.7 on a light
  // one). Mid colours, which flipping would barely change, stay as drawn.
  function displayColor(c, page) {
    const h = toHex8(c);
    if (contrast(h, page) >= 3) return h;
    const L = oklabL(h), darkPage = oklabL(page) < 0.5;
    return (darkPage ? L < 0.45 : L > 0.7) ? flip(h) : h;
  }

  // ---------- migration from Paper ----------
  // Paper stored strokes in CSS pixels of the window it ran in, and never saved
  // that width. Assume the window it ran in was as wide as `viewW` (normally the
  // same device), and shrink further if the rightmost ink would not fit.
  function migratePaper(doc, viewW, client) {
    const src = ((doc && doc.strokes) || []).filter(s =>
      s && Array.isArray(s.p) && s.p.length >= 3 && s.p.length % 3 === 0 && s.w > 0);
    let right = 0;
    for (const s of src)
      for (let i = 0; i < s.p.length; i += 3) right = Math.max(right, s.p[i] + s.w * 0.85);
    const k = PAGE_W / Math.max(viewW > 0 ? viewW : PAGE_W, right, 1);
    const strokes = src.map((s, i) => {
      const p = s.p.map((v, j) => (j % 3 === 2 ? v : v * k));
      return { id: strokeId(client, i + 1), t: i + 1, c: toHex8(s.c), w: Math.round(s.w * k * 1000) / 1000, p: roundPoints(p) };
    });
    return { strokes, y: Math.max(0, (Number(doc && doc.scroll) || 0) * k), scale: k };
  }

  // ---------- export and import (.elaboramus.json) ----------
  const FORMAT = 'elaboramus';
  // Pages have no name unless someone gives them one. Older versions called
  // every page "Untitled", and a joined one "Shared page": those count as none.
  const pageName = r => {
    const n = r && typeof r.name === 'string' ? r.name.trim().slice(0, 200) : '';
    return n === 'Untitled' || n === 'Shared page' ? '' : n;
  };
  const pageFields = r => ({ id: r.id, name: pageName(r), created: r.created, edited: r.edited, clock: r.clock || 0 });

  function exportPage(rec, sh) {
    return {
      format: FORMAT, v: 1,
      page: pageFields(rec),
      strokes: [...sh.strokes.values()].map(clean).sort(order),
      gone: [...sh.gone.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    };
  }

  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  function validStroke(s) {
    return s && typeof s.id === 'string' && s.id.length < 64 && Number.isInteger(s.t) && s.t > 0 &&
      typeof s.c === 'string' && /^#[0-9a-f]{8}$/.test(s.c) && isNum(s.w) && s.w > 0 && s.w < 200 &&
      Array.isArray(s.p) && s.p.length >= 3 && s.p.length % 3 === 0 && s.p.every(isNum);
  }

  // Parse and check an export. Throws an Error with a short message when it isn't one.
  function parseExport(text) {
    let d;
    try { d = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { throw new Error('This file isn’t an Elaboramus page.'); }
    if (!d || d.format !== FORMAT || !d.page) throw new Error('This file isn’t an Elaboramus page.');
    if (d.v !== 1) throw new Error('This page was saved by a newer version of Elaboramus.');
    const p = d.page;
    if (typeof p.id !== 'string' || !/^[0-9a-z]{10}$/.test(p.id)) throw new Error('This file isn’t an Elaboramus page.');
    const strokes = (Array.isArray(d.strokes) ? d.strokes : []).filter(validStroke).map(clean);
    const gone = (Array.isArray(d.gone) ? d.gone : []).filter(g =>
      Array.isArray(g) && typeof g[0] === 'string' && Number.isInteger(g[1]) && g[1] > 0);
    const now = Date.now();
    const page = {
      id: p.id,
      name: pageName(p),
      created: isNum(p.created) ? p.created : now,
      edited: isNum(p.edited) ? p.edited : now,
      clock: Number.isInteger(p.clock) ? p.clock : 0,
    };
    return { page, strokes, gone };
  }

  const M = {
    PAGE_W,
    exportPage, parseExport, pageName,
    newClientId, newPageId, strokeId, nextSeq,
    clock, order, clean, roundPoints, widthAt, smoother, limitPressure, settleEnd, predict, bbox, hits, uniform, samplePiece, sampleStroke, outline, cutStroke, scribbled,
    sheet, change, put, erase, merge, maxT, applyPairs, translate, twoTap, inPolygon, lassoPick, clusters,
    toHex8, contrast, flip, displayColor, parseCssColor,
    migratePaper,
  };
  root.Elab = root.Elab || {};
  root.Elab.model = M;
  if (typeof module === 'object' && module.exports) module.exports = M;
})(typeof window !== 'undefined' ? window : globalThis);
