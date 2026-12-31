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

  // Safari can give several samples, or a whole batch, one timestamp: that of the
  // last. Read as they stand, the pen would stop and leap, and a curve fitted
  // over time would tremble. So samples that share a time are spread evenly
  // from the time before it (`last`: the sample before the batch), over at most
  // 20 ms.
  function spread(times, last) {
    const out = [];
    for (let i = 0; i < times.length;) {
      let n = 1;
      while (i + n < times.length && times[i + n] === times[i]) n++;
      const to = Math.max(times[i], last), from = Math.max(last, to - 20);
      for (let k = 1; k <= n; k++) out.push(from + (to - from) * k / n);
      last = to; i += n;
    }
    return out;
  }

  // Safari can deliver the first samples of a quick Pencil stroke twice: some
  // ten of them, the same places in the same order, after which it goes on
  // (iPad, Dec 28, 2026). Drawn, the line went back and forth over itself, and
  // smoothed, the start of a quick circle folded over. `add` takes the samples
  // of one event ({x, y, t}, in CSS px and as given) and returns those that are
  // new. A pen may well come back to a place, so a repeat only counts as one
  // when the sample after it repeats too, or its time is already past.
  const AGAIN_BACK = 2, AGAIN_LAST = 64;       // CSS px back from the pen; samples remembered
  function unrepeated(first) {
    let seen = [first], at = -1, late = first.t;       // `at`: how far a repeat under way has come
    const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;
    return {
      dropped: 0,
      add(l) {
        const out = [];
        l.forEach((q, i) => {
          const end = seen.length - 1, pen = seen[end];
          if (at >= 0) {
            let k = at + 1;
            while (k <= end && k < at + 4 && !same(q, seen[k])) k++;
            at = k <= end && same(q, seen[k]) ? k : -1;
          }
          if (at < 0 && Math.hypot(q.x - pen.x, q.y - pen.y) > AGAIN_BACK) {
            at = seen.findIndex((s, k) => k < end && same(q, s) && (q.t < late || l.length === 1 || same(l[i + 1], seen[k + 1])));
          }
          late = Math.max(late, q.t);
          if (at >= 0) { this.dropped++; if (at === end) at = -1; return; }
          seen.push(q); out.push(q);
        });
        if (at < 0 && seen.length > AGAIN_LAST) seen = seen.slice(-AGAIN_LAST);
        return out;
      },
    };
  }

  // ---------- from the pen's samples to a stroke ----------
  // Raw samples {x, y, pr, t} in (`add`, t in ms), the stroke's points out (`p`,
  // [x, y, pr, …], with their times in `ts`).
  //
  // Smooth first, then true to the pen. A Pencil's samples tremble a little,
  // which showed as bumps along its lines. So each point is read off all the
  // samples `reach` ms to either side of it, near ones counting most: the middle
  // of a parabola fitted to them. Their mean would be as calm, but lies inside
  // every bend, and fast letters came out small and round. (The mean of 20 ms
  // was used until Dec 26, 2026; a parabola over 24 ms, all samples counting the
  // same, followed the letters but trembled up to twice as much. The test
  // "trace: never less smooth …" holds this one to the mean's calm.) Where mean
  // and parabola differ by no more than NOISE CSS px there is no bend to keep,
  // and the point goes to the mean.
  //
  // A point settles once the samples `reach` ms after it are in. Until then
  // `ahead()` gives the way on to the pen, worked out the same way from the
  // samples there are; it is drawn meanwhile, never kept. Its width follows the
  // pressure up to now, as the kept points' will: at the width of the last
  // settled point, 30 to 45 ms old, a stroke began thin and its weight came in
  // behind the pen (found after a user reported lag, Dec 31, 2026).
  //
  // Points are at least MIN_STEP CSS px apart (`unit`: page units per CSS px).
  // A stroke's line passes beside its points, not through them (see stroke
  // geometry), cutting corners by a quarter of their height, so each point is
  // moved outwards by as much: `held` waits for the point after it.
  const MIN_STEP = 1, NOISE = 0.1;
  function trace({ reach, tauMs, unit, w, pressure }) {
    const p = [], ts = [], noise2 = (NOISE * unit) ** 2;
    let buf = [], next = 0;              // samples, and the first that isn't settled
    let before = null, held = null;
    const least = d2 => d2 / (d2 + noise2);      // near 0 for a tremble, 1 for a bend
    const read = i => {
      const t0 = buf[i].t;
      let n = 0, s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, x0 = 0, x1 = 0, x2 = 0, y0 = 0, y1 = 0, y2 = 0, pr = 0;
      for (const b of buf) {
        const t = (b.t - t0) / reach, t2 = t * t, k = 1 - t2;
        if (k <= 0) continue;
        n++; pr += k * b.pr;
        s0 += k; s1 += k * t; s2 += k * t2; s3 += k * t2 * t; s4 += k * t2 * t2;
        x0 += k * b.x; x1 += k * t * b.x; x2 += k * t2 * b.x;
        y0 += k * b.y; y1 += k * t * b.y; y2 += k * t2 * b.y;
      }
      const c0 = s2 * s4 - s3 * s3, c1 = s2 * s3 - s1 * s4, c2 = s1 * s3 - s2 * s2, det = s0 * c0 + s1 * c1 + s2 * c2;
      const a = { x: buf[i].x, y: buf[i].y, pr: pr / s0, t: t0 };
      if (n < 3 || det < 1e-9) return a;
      a.x = (x0 * c0 + x1 * c1 + x2 * c2) / det; a.y = (y0 * c0 + y1 * c1 + y2 * c2) / det;
      if (Math.abs(s1) < 0.02 * s0) {              // as many samples before as after
        const mx = x0 / s0, my = y0 / s0, dx = a.x - mx, dy = a.y - my, k = least(dx * dx + dy * dy);
        a.x = mx + dx * k; a.y = my + dy * k;
      }
      return a;
    };
    const settle = to => {
      if (!held) return;
      const ax = before.x, ay = before.y, dx = to.x - ax, dy = to.y - ay, l = dx * dx + dy * dy;
      const k = l ? Math.max(0, Math.min(1, ((held.x - ax) * dx + (held.y - ay) * dy) / l)) : 0;
      const ex = (held.x - ax - k * dx) / 4, ey = (held.y - ay - k * dy) / 4, e = least(ex * ex + ey * ey);
      p.push(held.x + ex * e, held.y + ey * e, held.pr); ts.push(held.t);
      before = held; held = null;
    };
    const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const take = a => {
      const last = held || before, L = far(a, last);
      if (L < MIN_STEP * unit) return;
      settle(a);
      held = { x: a.x, y: a.y, pr: pressure ? limitPressure(last.pr, a.pr, L, w, unit) : 0.5, t: a.t };
    };
    return {
      p, ts,
      add(q) {
        const last = buf[buf.length - 1], n = p.length;
        if (!last) {
          buf.push({ x: q.x, y: q.y, pr: q.pr, t: q.t });
          before = { x: q.x, y: q.y, pr: pressure ? q.pr : 0.5 };
          p.push(q.x, q.y, before.pr); ts.push(q.t);
          return true;
        }
        const t = Math.max(q.t, last.t + 0.5);
        buf.push({ x: q.x, y: q.y, pr: last.pr + (q.pr - last.pr) * (1 - Math.exp(-(t - last.t) / tauMs)), t });
        while (t - buf[next].t >= reach) take(read(next++));
        let old = 0;
        while (buf[old].t <= buf[next].t - reach) old++;
        if (old) { buf = buf.slice(old); next -= old; }
        return p.length > n;
      },
      ahead() {
        const out = held ? [held.x, held.y, held.pr] : [];
        let last = held || before;
        for (let i = next; i < buf.length; i++) {
          const a = read(i), L = far(a, last);
          if (i < buf.length - 1 && L < MIN_STEP * unit) continue;
          // The samples' pressure, not its mean: with few samples after this one, the mean is late.
          a.pr = pressure ? limitPressure(last.pr, buf[i].pr, L, w, unit) : 0.5;
          out.push(a.x, a.y, a.pr); last = a;
        }
        return out;
      },
      // The pen has lifted: on to where it did.
      end() {
        let a = null;
        for (; next < buf.length; next++) take(a = read(next));
        // The very end, without a tiny last step that could point anywhere.
        const last = held || before, L = a ? far(a, last) : 0;
        if (L > 0.05 * unit) {
          const pr = pressure ? limitPressure(last.pr, a.pr, L, w, unit) : 0.5;
          if (held && L < MIN_STEP * unit / 2) { held.x = a.x; held.y = a.y; }
          else { settle(a); held = { x: a.x, y: a.y, pr, t: a.t }; }
        }
        if (held) { p.push(held.x, held.y, held.pr); ts.push(held.t); before = held; held = null; }
      },
    };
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

  // A pen that lifts at full speed (the tail of a quick r) isn't going on: the
  // tip drawn ahead of it poked out past the end, and shrank back once it had
  // lifted. Its pressure tells beforehand. `liftIn` gives the ms until it runs
  // out, going by its fall over the newer half of `hist` ([{pr, t}]); Infinity
  // while it holds. `shorten` keeps the first share `k` of a path [x, y, …].
  function liftIn(hist) {
    const b = hist[hist.length - 1];
    if (!b) return Infinity;
    if (!(b.pr > 0)) return 0;
    const a = hist.find(h => h.t >= (hist[0].t + b.t) / 2);
    const fall = (a.pr - b.pr) / (b.t - a.t);
    return b.t - a.t >= 4 && fall > 0 ? b.pr / fall : Infinity;
  }
  function shorten(p, k) {
    if (k >= 1) return p;
    let left = 0;
    for (let i = 2; i < p.length; i += 2) left += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    left *= Math.max(0, k);
    const out = p.slice(0, 2);
    for (let i = 2; i < p.length && left > 0; i += 2) {
      const dx = p[i] - p[i - 2], dy = p[i + 1] - p[i - 1], l = Math.hypot(dx, dy), f = l > left ? left / l : 1;
      out.push(p[i - 2] + dx * f, p[i - 1] + dy * f);
      left -= l;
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
  const SWING_MIN = 10;
  // How fast the swings have to go, CSS px per ms, from the first turn to the
  // last but one. Joined-up letters are zigzags too ("the", "tuf"), and only
  // speed tells. On an iPad (5.2 CSS px per mm) this is about 105 mm a second:
  // 1 cm swings, 11 a second, or 2 cm ones, 5 a second. Letters 1 cm tall, 8
  // strokes a second, come to 80 mm, and ordinary ones to half that or less.
  // With ?debug, every zigzag's speed is listed (page.js, up).
  const RUB_SPEED = 0.55;
  function rubSpeed(z, times) {
    const { turns } = z, n = turns.length - 2;
    let far = 0;
    for (let i = 2; i <= n; i++) far += Math.abs(turns[i].a - turns[i - 1].a);
    const ms = times[turns[n].i] - times[turns[1].i];
    return ms > 0 ? far / ms : 0;
  }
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
  //  - it goes no faster than writing does;
  //  - shading: it turns back at an outline, or crosses nothing;
  //  - a quick wave along an axis;
  //  - more shading on top of shading.
  function scribbled(p, strokes, unit, times, may = () => true) {
    const z = zigzag(p, unit, LOOSE);
    if (!z) return [];
    if (rubSpeed(z, times) < RUB_SPEED * unit) return [];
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
  // A lasso's line without the hand's jitter, which shows most while another
  // finger scrolls: each point becomes the mean of those up to STEADY_MS to
  // either side, near ones counting most. The reach narrows towards the ends,
  // so the line still starts and ends exactly where the pointer did.
  // pts: [x, y, ...]; at: each point's time (ms).
  const STEADY_MS = 100;
  function steady(pts, at) {
    const n = at.length, out = [];
    for (let i = 0; i < n; i++) {
      const r = Math.min(STEADY_MS, at[i] - at[0], at[n - 1] - at[i]);
      let x = pts[i * 2], y = pts[i * 2 + 1], sum = 1;
      const add = j => {
        const w = 1 - ((at[j] - at[i]) / r) ** 2;
        x += pts[j * 2] * w; y += pts[j * 2 + 1] * w; sum += w;
      };
      for (let j = i - 1; j >= 0 && at[i] - at[j] < r; j--) add(j);
      for (let j = i + 1; j < n && at[j] - at[i] < r; j++) add(j);
      out.push(x / sum, y / sum);
    }
    return out;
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
    return contour(f, w, h, 0.5, x0, y0, u).filter(l => area(l) > 0);      // the other way round is a hole
  }
  function area(l) {
    let a = 0;
    for (let i = 0, j = l.length - 2; i < l.length; j = i, i += 2) a += l[j] * l[i + 1] - l[i] * l[j + 1];
    return a;
  }

  // The edges of where the grid f (w × h cells of size u, from x0, y0) is over T.
  function contour(f, w, h, T, x0, y0, u) {
    // Marching squares, the inside kept on the right. An edge is
    // named by its cell: 2k for the side towards x + 1, 2k + 1 towards y + 1.
    const to = new Map();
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
      loops.push(loop);
    }
    return loops;
  }

  // ---------- one outline turning into another ----------
  // From the loops `a` to the loops `b`: a function of 0 … 1 that gives the
  // loops on the way. Every place on a grid knows how far inside or outside each
  // of the two it is; the edge on the way is where the two, mixed, come to
  // zero. So the edge moves evenly from one to the other, flows into dents, and
  // parts where one loop becomes several, which points travelling each to its
  // nearest goal can't do.
  const MORPH_CELLS = 6000;
  function morph(a, b) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const l of [...a, ...b]) for (let i = 0; i < l.length; i += 2) {
      x0 = Math.min(x0, l[i]); x1 = Math.max(x1, l[i]); y0 = Math.min(y0, l[i + 1]); y1 = Math.max(y1, l[i + 1]);
    }
    const u = Math.max(1e-3, Math.sqrt((x1 - x0) * (y1 - y0) / MORPH_CELLS), Math.max(x1 - x0, y1 - y0) / 400);
    x0 -= 2.5 * u; y0 -= 2.5 * u;
    const w = Math.ceil((x1 - x0) / u) + 4, h = Math.ceil((y1 - y0) / u) + 4;
    const A = depth(a, w, h, x0, y0, u), B = depth(b, w, h, x0, y0, u), f = new Float32Array(w * h);
    return e => {
      for (let i = 0; i < f.length; i++) f[i] = A[i] + (B[i] - A[i]) * e;
      return contour(f, w, h, 0, x0, y0, u).filter(l => Math.abs(area(l)) > 12 * u * u);     // no specks
    };
  }
  // How deep inside the loops each grid point lies (negative outside).
  function depth(loops, w, h, x0, y0, u) {
    // In grid units, leaving out points closer together than half a cell.
    const seg = [];
    for (const l of loops) {
      const q = [];
      for (let i = 0; i < l.length; i += 2) {
        const x = (l[i] - x0) / u, y = (l[i + 1] - y0) / u, n = q.length;
        if (!n || Math.hypot(x - q[n - 2], y - q[n - 1]) >= 0.5) q.push(x, y);
      }
      for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) {
        // Short pieces, so that where a lasso crosses itself the part inside
        // isn't taken for the edge any further than right there.
        const n = Math.max(1, Math.ceil(Math.hypot(q[i] - q[j], q[i + 1] - q[j + 1]))), at = (m, c) => (m === n ? q[i + c] : q[j + c] + (q[i + c] - q[j + c]) * m / n);
        for (let m = 0; m < n; m++) seg.push(at(m, 0), at(m, 1), at(m + 1, 0), at(m + 1, 1));
      }
    }
    // Inside or not, by winding: a lasso that crosses itself has no holes.
    const wind = new Int16Array(w * h);
    for (let s = 0; s < seg.length; s += 4) {
      const ax = seg[s], ay = seg[s + 1], bx = seg[s + 2], by = seg[s + 3], d = by > ay ? 1 : -1;
      for (let j = Math.ceil(Math.min(ay, by)); j < Math.max(ay, by); j++) {
        const i = Math.max(0, Math.ceil(ax + (bx - ax) * (j - ay) / (by - ay)));
        if (i < w) wind[j * w + i] += d;
      }
    }
    for (let j = 0; j < h; j++) for (let i = 1; i < w; i++) wind[j * w + i] += wind[j * w + i - 1];
    // The nearest piece of the edge: found first right beside the edge, then
    // handed on from neighbour to neighbour, sweeping down and back up.
    const best = new Float32Array(w * h).fill(Infinity), by = new Int32Array(w * h).fill(-1);
    const offer = (i, j, s) => {
      const d = segDist(i, j, seg[s], seg[s + 1], seg[s + 2], seg[s + 3]), k = j * w + i;
      if (d < best[k]) { best[k] = d; by[k] = s; }
    };
    for (let s = 0; s < seg.length; s += 4) {
      const c = Math.max(0, Math.floor(Math.min(seg[s], seg[s + 2])) - 1), d = Math.min(w - 1, Math.ceil(Math.max(seg[s], seg[s + 2])) + 1);
      const e = Math.max(0, Math.floor(Math.min(seg[s + 1], seg[s + 3])) - 1), g = Math.min(h - 1, Math.ceil(Math.max(seg[s + 1], seg[s + 3])) + 1);
      for (let j = e; j <= g; j++) for (let i = c; i <= d; i++) offer(i, j, s);
    }
    const inside = (i, j) => i >= 0 && j >= 0 && i < w && j < h && wind[j * w + i] !== 0;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const v = inside(i, j), k = j * w + i;      // where a lasso merely crosses itself is no edge
      if (by[k] >= 0 && inside(i - 1, j) === v && inside(i + 1, j) === v && inside(i, j - 1) === v && inside(i, j + 1) === v) { best[k] = Infinity; by[k] = -1; }
    }
    const from = (i, j, di, dj) => {
      const x = i + di, y = j + dj;
      if (x >= 0 && y >= 0 && x < w && y < h && by[y * w + x] >= 0) offer(i, j, by[y * w + x]);
    };
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) { from(i, j, -1, 0); from(i, j, -1, -1); from(i, j, 0, -1); from(i, j, 1, -1); }
        for (let i = w - 1; i >= 0; i--) from(i, j, 1, 0);
      }
      for (let j = h - 1; j >= 0; j--) {
        for (let i = w - 1; i >= 0; i--) { from(i, j, 1, 0); from(i, j, 1, 1); from(i, j, 0, 1); from(i, j, -1, 1); }
        for (let i = 0; i < w; i++) from(i, j, -1, 0);
      }
    }
    for (let k = 0; k < best.length; k++) best[k] = (wind[k] ? 1 : -1) * Math.min(best[k], w + h) * u;
    return best;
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
  // is hard to see and clearly on the page's side of the lightness scale: on a
  // dark page contrast below 3:1 and OKLCH L below 0.45, on a light one contrast
  // below 1.5:1 and L above 0.7, so bright colours stay bright there. Mid
  // colours, which flipping would barely change, stay as drawn. The pens' own
  // colours are kept as they look on a dark page, with chosen twins on a light one.
  const ON_LIGHT = {
    '#ffffff': '#1d1d1f', '#6fd3b6': '#3dbf9c', '#edb447': '#e5a322',
    '#ce0213': '#fb3142', '#28ac3e': '#53d768', '#066dea': '#167efa',
  };
  function displayColor(c, page) {
    const h = toHex8(c);
    const darkPage = oklabL(page) < 0.5, twin = !darkPage && ON_LIGHT[h.slice(0, 7)];
    if (twin) return twin + h.slice(7);
    if (contrast(h, page) >= (darkPage ? 3 : 1.5)) return h;
    const L = oklabL(h);
    return (darkPage ? L < 0.45 : L > 0.7) ? flip(h) : h;
  }

  // ---------- pens ----------
  // Always three. Each has six colours (cs) and three widths (ws, page units)
  // of its own, the chosen one of each (ci, wi), and pressure on or off (pr).
  const PEN_COLOURS = ['#ffffffff', '#6fd3b6ff', '#edb447ff', '#ce0213ff', '#28ac3eff', '#066deaff'], PEN_WIDTHS = [1.2, 5.2, 9], W_MIN = 0.8, W_MAX = 14;
  const PEN_STARTS = [{ ci: 0, wi: 1, pr: true }, { ci: 2, wi: 1, pr: false }, { ci: 1, wi: 1, pr: true }];
  // Pens saved without v are from before Dec 29, 2026: the last three colours were
  // white, the middle width 2.2, and each pen started on another width (OLD_WI).
  // What is still as it started becomes the new start.
  const PEN_V = 2, OLD_WIDTHS = [1.2, 2.2, 9], OLD_WI = [1, 2, 0];
  // Before Dec 28, 2026 a pen was one colour (c) and one width (w), the colours
  // shared. The old starting colours become the new ones; one picked by hand is kept.
  const OLD_COLOURS = { '#1d1d1fff': 0, '#2554c7ff': 1, '#c26a128c': 2 };
  function loadPens(saved) {
    const width = w => (isNum(w) && w > 0 ? Math.min(W_MAX, Math.max(W_MIN, w)) : null);
    const slot = (i, of, def) => (Number.isInteger(i) && i >= 0 && i < of.length ? i : def);
    return PEN_STARTS.map((start, n) => {
      const p = { v: PEN_V, cs: [...PEN_COLOURS], ws: [...PEN_WIDTHS], ...start }, s = Array.isArray(saved) ? saved[n] : null;
      if (!s || typeof s !== 'object') return p;
      p.pr = s.pr !== false;
      if (Array.isArray(s.cs) && Array.isArray(s.ws)) {
        p.cs = p.cs.map((c, i) => (typeof s.cs[i] === 'string' ? toHex8(s.cs[i]) : c));
        p.ws = p.ws.map((w, i) => width(s.ws[i]) || w);
        p.ci = slot(s.ci, p.cs, p.ci); p.wi = slot(s.wi, p.ws, p.wi);
        if (s.v === PEN_V) return p;
        const white = PEN_COLOURS[0];
        if (p.ci > 2 && p.cs[p.ci] === white && p.cs[0] === white) p.ci = 0;
        p.cs = p.cs.map((c, i) => (i > 2 && i !== p.ci && c === white ? PEN_COLOURS[i] : c));
        if (p.wi === OLD_WI[n] && p.ws[p.wi] === OLD_WIDTHS[p.wi]) p.wi = start.wi;
        if (p.ws[1] === OLD_WIDTHS[1]) p.ws[1] = PEN_WIDTHS[1];
        return p;
      }
      if (typeof s.c === 'string') {
        const c = toHex8(s.c);
        if (c in OLD_COLOURS) p.ci = OLD_COLOURS[c]; else p.cs[p.ci] = c;
      }
      const w = width(s.w);
      if (w && w !== OLD_WIDTHS[OLD_WI[n]]) {
        const far = p.ws.map(x => Math.abs(x - w));
        p.wi = far.indexOf(Math.min(...far));
        p.ws[p.wi] = w;
      }
      return p;
    });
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
    try { d = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { throw new Error('This file isn’t an Elaboramus board.'); }
    if (!d || d.format !== FORMAT || !d.page) throw new Error('This file isn’t an Elaboramus board.');
    if (d.v !== 1) throw new Error('This board was saved by a newer version of Elaboramus.');
    const p = d.page;
    if (typeof p.id !== 'string' || !/^[0-9a-z]{10}$/.test(p.id)) throw new Error('This file isn’t an Elaboramus board.');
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
    clock, order, clean, roundPoints, widthAt, spread, unrepeated, trace, limitPressure, settleEnd, predict, liftIn, shorten, bbox, hits, uniform, samplePiece, sampleStroke, outline, cutStroke, scribbled, rubSpeed: (p, unit, times) => { const z = zigzag(p, unit, LOOSE); return z ? rubSpeed(z, times) / unit : 0; },
    sheet, change, put, erase, merge, maxT, applyPairs, translate, twoTap, inPolygon, segDist, steady, lassoPick, clusters, morph,
    toHex8, contrast, flip, displayColor, parseCssColor, loadPens,
    migratePaper,
  };
  root.Elab = root.Elab || {};
  root.Elab.model = M;
  if (typeof module === 'object' && module.exports) module.exports = M;
})(typeof window !== 'undefined' ? window : globalThis);
