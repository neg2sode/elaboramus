// Draws the app icons into icons/: a handwritten ß, one pen stroke, on the
// light page colour. The stroke is light at the top and swells in the lower
// bowl, where a pen pressing harder would put the weight. The 32 px tab icon
// draws it bolder so it holds at 16 px. Run: node tools/icons.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PAGE = [0xf7, 0xf7, 0xf7];   // --page in the light look
const INK = [0x1d, 0x1d, 0x1f];

// The ß as five cubic Béziers in 0–100 units: up the stem, over the top,
// into the waist, round the lower bowl, curling in at the bottom.
const ESS = [
  [[33, 86], [33, 62], [31, 32], [37, 22]],
  [[37, 22], [43, 10], [64, 10], [66, 24]],
  [[66, 24], [68, 36], [58, 43], [49, 45]],
  [[49, 45], [65, 46], [74, 56], [72, 67]],
  [[72, 67], [70, 80], [57, 86], [46, 81]],
];
const bez = (a, b, c, d, t) => {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
};
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
// Radius in 0–100 units at u, 0–5 along the five pieces.
function radius(u) {
  const stem = 3.4 - 0.8 * smooth(0, 1.2, u);                                // lighter as it rises
  const bowl = 4.0 * Math.sin(Math.PI * Math.min(1, Math.max(0, (u - 3) / 2.15)));  // the lower bowl swells
  return (stem + bowl) * (0.75 + 0.25 * smooth(0, 0.12, u));                // the pen sets down
}

function draw(size, weight = 1) {
  const cover = new Float32Array(size * size);
  const k = size / 100;
  const N = 200;
  const pts = [];
  ESS.forEach((c, i) => {
    for (let j = i ? 1 : 0; j <= N; j++) {
      const t = j / N;
      pts.push({
        x: bez(c[0][0], c[1][0], c[2][0], c[3][0], t) * k,
        y: bez(c[0][1], c[1][1], c[2][1], c[3][1], t) * k,
        r: radius(i + t) * k * weight,
      });
    }
  });
  // Each piece is a capsule with tapering radius; coverage from the distance
  // to its edge gives smooth edges without supersampling.
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const rMax = Math.max(a.r, b.r) + 1;
    const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - rMax)), x1 = Math.min(size - 1, Math.ceil(Math.max(a.x, b.x) + rMax));
    const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - rMax)), y1 = Math.min(size - 1, Math.ceil(Math.max(a.y, b.y) + rMax));
    const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy || 1;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / len2));
        const d = Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
        const r = a.r + (b.r - a.r) * t;
        const c = Math.max(0, Math.min(1, r - d + 0.5));
        const q = y * size + x;
        if (c > cover[q]) cover[q] = c;
      }
    }
  }
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const c = cover[y * size + x], o = y * (size * 3 + 1) + 1 + x * 3;
      for (let j = 0; j < 3; j++) raw[o + j] = Math.round(PAGE[j] + (INK[j] - PAGE[j]) * c);
    }
  }
  return png(size, raw);
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = path.join(__dirname, '..', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const s of [180, 192, 512]) fs.writeFileSync(path.join(out, `icon-${s}.png`), draw(s));
fs.writeFileSync(path.join(out, 'icon-32.png'), draw(32, 1.5));
console.log('icons written to', out);
