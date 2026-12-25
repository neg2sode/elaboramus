'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ASSETS, STATIC } = require('../sw.js');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('offline copy: every script and stylesheet index.html loads is cached', () => {
  const refs = [...html.matchAll(/(?:src|href)="((?:css|js|vendor)\/[^"?]+)"/g)].map(m => m[1]);
  assert.ok(refs.length > 10);
  assert.deepEqual([...refs].sort(), [...ASSETS].sort());
  assert.equal(Number(/FILES = (\d+)/.exec(html)[1]), ASSETS.length, 'the loading bar counts them all');
});

test('offline copy: the cached files exist, and the decoder the camera loads is among them', () => {
  for (const f of [...ASSETS, ...STATIC]) assert.ok(fs.existsSync(path.join(root, f)), f);
  const pair = fs.readFileSync(path.join(root, 'js/pair-qr.js'), 'utf8');
  for (const m of pair.matchAll(/loadScript\('([^']+)'\)/g)) assert.ok(STATIC.includes(m[1]), m[1]);
});

test('manifest: icons exist, and the page links the manifest and Home Screen icon', () => {
  const man = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
  for (const i of man.icons) assert.ok(fs.existsSync(path.join(root, i.src)), i.src);
  assert.match(html, /<link rel="manifest" href="manifest.webmanifest">/);
  assert.match(html, /<link rel="apple-touch-icon" href="icons\/icon-180.png">/);
});
