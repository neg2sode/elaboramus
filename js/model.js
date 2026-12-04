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

  function roundPoints(p) {
    const out = new Array(p.length);
    for (let i = 0; i < p.length; i++) {
      if (i % 3 === 2) out[i] = Math.min(1, Math.max(0.05, Math.round(p[i] * 1000) / 1000));
      else out[i] = Math.round(p[i] * 10) / 10;
    }
    return out;
  }

  const widthAt = (s, pr) => s.w * (0.3 + 1.4 * pr);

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
    for (let i = 0; i < p.length; i += 3) { p[i] = Math.round((p[i] + dx) * 10) / 10; p[i + 1] = Math.round((p[i + 1] + dy) * 10) / 10; }
    return { id: s.id, c: s.c, w: s.w, p };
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
  const pageFields = r => ({ id: r.id, name: r.name, created: r.created, edited: r.edited, clock: r.clock || 0 });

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
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 200) : 'Untitled',
      created: isNum(p.created) ? p.created : now,
      edited: isNum(p.edited) ? p.edited : now,
      clock: Number.isInteger(p.clock) ? p.clock : 0,
    };
    return { page, strokes, gone };
  }

  const M = {
    PAGE_W,
    exportPage, parseExport,
    newClientId, newPageId, strokeId, nextSeq,
    clock, order, clean, roundPoints, widthAt, bbox, hits,
    sheet, change, put, erase, merge, maxT, applyPairs, translate, inPolygon, lassoPick,
    toHex8, contrast, flip, displayColor, parseCssColor,
    migratePaper,
  };
  root.Elab = root.Elab || {};
  root.Elab.model = M;
  if (typeof module === 'object' && module.exports) module.exports = M;
})(typeof window !== 'undefined' ? window : globalThis);
