'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../js/files.js');

test('PDF: one page per image, with a valid cross-reference table', () => {
  const jpeg = n => ({ w: 10, h: 14, data: new Uint8Array(n).fill(0xab) });
  const pdf = F.buildPdf([jpeg(100), jpeg(57)]);
  const text = Buffer.from(pdf).toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.endsWith('%%EOF\n'));
  assert.match(text, /\/Type \/Pages \/Kids \[3 0 R 6 0 R\] \/Count 2/);
  assert.equal((text.match(/\/Subtype \/Image/g) || []).length, 2);
  // startxref points at the xref table, and every entry points at "n 0 obj".
  const xref = Number(/startxref\n(\d+)\n/.exec(text)[1]);
  assert.equal(text.slice(xref, xref + 4), 'xref');
  const entries = text.slice(xref).split('\n').slice(3, 3 + 8);
  entries.forEach((line, i) => {
    const off = Number(line.slice(0, 10));
    assert.equal(text.slice(off, off + String(i + 1).length + 6), (i + 1) + ' 0 obj');
  });
  // Image stream lengths match the data.
  assert.match(text, /\/Length 100 >>\nstream\n/);
  assert.match(text, /\/Length 57 >>\nstream\n/);
});
