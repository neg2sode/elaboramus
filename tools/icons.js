// Draws the home screen icons into icons/: one ink stroke on the light page
// colour, the way a pen with pressure draws it. Run: node tools/icons.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PAGE = [0xf7, 0xf7, 0xf7];
const INK = [0x1d, 0x1d, 0x1f];

// A cubic Bézier in unit coordinates, and its pressure: thin, full, thin.
const P0 = [0.24, 0.68], P1 = [0.30, 0.18], P2 = [0.64, 0.98], P3 = [0.76, 0.32];
const bez = (a, b, c, d, t) => {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
};

function draw(size) {
  const cover = new Float32Array(size * size);
  const R = 0.05 * size;
  const N = 400;
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    pts.push({
      x: bez(P0[0], P1[0], P2[0], P3[0], t) * size,
      y: bez(P0[1], P1[1], P2[1], P3[1], t) * size,
      r: R * (0.3 + 0.7 * Math.sin(Math.PI * t)),
    });
  }
  // Each piece is a capsule with tapering radius; coverage from the distance
  // to its edge gives smooth edges without supersampling.
  for (let i = 0; i < N; i++) {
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
        const k = y * size + x;
        if (c > cover[k]) cover[k] = c;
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
console.log('icons written to', out);
