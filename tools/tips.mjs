// Pictures of every tip as the app shows it now, on an iPad and an iPhone:
//
//     node tools/tips.mjs        makes private/tips/index.html and opens it
//
// The tips are TIPS in js/ui.js; this only says when each one comes up. It needs
// Playwright's WebKit (`npx playwright install webkit`), nothing the app uses.
import { spawn } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const root = path.resolve(import.meta.dirname, '..'), out = path.join(root, 'private', 'tips');
const WHEN = {
  pencil: ['board', 'The first time an Apple Pencil touches the screen. Once per device.'],
  finger: ['home', 'Home: the button is switched to Finger. Every time.'],
  pencilOnly: ['home', 'Home: the button is switched to Pencil. Every time.'],
  scroll: ['board', 'A finger’s line ends in the lowest quarter of the screen. Once per device.'],
  undo: ['board', 'The eraser is picked up within 15 s of drawing. Once per device.'],
  hold: ['board', 'After six strokes with a finger. Once per device.'],
  lasso: ['board', 'Select is chosen. Every time.'],
  space: ['board', 'Add space is chosen. Every time.'],
  install: ['home', 'In iPad or iPhone Safari: back on Home from a board with ink. Once per device.'],
  carry: ['home', 'In the Home Screen app: it opens with no boards. Once per device.'],
};

function playwright() {
  const npx = path.join(os.homedir(), '.npm', '_npx');
  const places = [root, ...(fs.existsSync(npx) ? fs.readdirSync(npx).map(d => path.join(npx, d)) : [])];
  for (const p of places) {
    try {
      const { webkit } = createRequire(path.join(p, 'node_modules', '/'))('playwright');
      if (fs.existsSync(webkit.executablePath())) return webkit;
    } catch (e) { /* not here */ }
  }
  console.error('Playwright’s WebKit is missing. Get it with: npx playwright install webkit');
  process.exit(1);
}
const webkit = playwright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((q, r) => {
  const name = q.url.split('?')[0], file = path.join(root, name === '/' ? 'index.html' : path.normalize(name));
  if (!types[path.extname(file)] || !fs.existsSync(file)) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'Content-Type': types[path.extname(file)] }); r.end(fs.readFileSync(file));
});
await new Promise(f => server.listen(0, '127.0.0.1', f));

const devices = {
  ipad: { viewport: { width: 1180, height: 820 }, colorScheme: 'light', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' },
  iphone: { viewport: { width: 390, height: 760 }, colorScheme: 'dark', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' },
};
fs.mkdirSync(out, { recursive: true });
const browser = await webkit.launch();
let names = [];
await Promise.all(Object.entries(devices).map(async ([device, look]) => {
  const cx = await browser.newContext({ deviceScaleFactor: 2, serviceWorkers: 'block', ...look });
  await cx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 }));
  const pg = await cx.newPage();
  await pg.goto('http://127.0.0.1:' + server.address().port + '/');
  await pg.waitForFunction(() => !document.getElementById('boot') && document.querySelector('.card-new'));
  await pg.waitForTimeout(1300);
  names = await pg.evaluate(() => Elab.ui.tips);
  for (const place of ['home', 'board']) {
    if (place === 'board') {
      await pg.evaluate(() => document.querySelector('.card-new').click());
      await pg.waitForTimeout(1200);
    }
    for (const name of names.filter(n => (WHEN[n] || ['home'])[0] === place)) {
      await pg.evaluate(n => Elab.ui.tip(n), name);
      await pg.waitForTimeout(500);             // a fade is over
      await pg.screenshot({ path: path.join(out, name + '-' + device + '.png') });
    }
  }
}));
await browser.close();
server.close();

const missing = names.filter(n => !WHEN[n]);
if (missing.length) console.log('Say in tools/tips.mjs when these come up: ' + missing.join(', '));
fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tips in Elaboramus</title>
<style>:root{color-scheme:light dark}body{font:16px/1.4 -apple-system,system-ui,sans-serif;max-width:1080px;margin:40px auto;padding:0 20px}section{margin:0 0 56px}h2{margin:0;font-size:20px}p{margin:4px 0 14px;opacity:.7}div{display:flex;gap:16px;align-items:flex-start}img{display:block;min-width:0;border-radius:12px;border:1px solid #8884}img.ipad{flex:1180}img.iphone{flex:300;max-width:26%}</style>
<h1>Tips in Elaboramus</h1><p>Taken ${new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}. To take them again: node tools/tips.mjs</p>
${names.map(n => `<section><h2>${n}</h2><p>${(WHEN[n] || ['', '—'])[1]}</p><div><img class="ipad" src="${n}-ipad.png" alt=""><img class="iphone" src="${n}-iphone.png" alt=""></div></section>`).join('\n')}
`);
console.log(names.length + ' tips in ' + path.join(out, 'index.html'));
if (process.platform === 'darwin') spawn('open', [path.join(out, 'index.html')], { detached: true, stdio: 'ignore' }).unref();
