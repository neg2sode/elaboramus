/* Elaboramus QR pairing, the fallback when the relay can't be reached
   (design/Pair.dc.html, design/Scan.dc.html):

   1. The device on the page shows its WebRTC offer as a QR code (e1.o.…).
   2. The other device scans it, opens the page and shows its answer (e1.a.…).
   3. The first device scans that, and the two connect directly.

   Codes are JSON, deflated with CompressionStream and base64url-encoded.
   The first device acts as the hub, forwarding between the others.
   The code format runs in Node for tests; the rest needs a browser. */
(function (root) {
  'use strict';

  // ---------- the code format ----------
  const PREFIX = { o: 'e1.o.', a: 'e1.a.' };

  function b64url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64url(s) {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function pipeBytes(bytes, stream) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }

  // kind 'o' (offer: { p: page id, n: page name, s: sdp }) or 'a' (answer: { p, s }).
  async function encode(kind, obj) {
    if (!PREFIX[kind]) throw new Error('kind');
    const raw = new TextEncoder().encode(JSON.stringify(obj));
    return PREFIX[kind] + b64url(await pipeBytes(raw, new CompressionStream('deflate-raw')));
  }

  // Accepts a bare code or a link with #pair=<code>. Throws for anything else.
  async function decode(text) {
    let s = String(text || '').trim();
    const at = s.indexOf('#pair=');
    if (at >= 0) s = decodeURIComponent(s.slice(at + 6));
    const kind = s.startsWith(PREFIX.o) ? 'o' : s.startsWith(PREFIX.a) ? 'a' : null;
    if (!kind) throw new Error('not a pairing code');
    let obj;
    try {
      const bytes = await pipeBytes(unb64url(s.slice(5)), new DecompressionStream('deflate-raw'));
      obj = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) { throw new Error('not a pairing code'); }
    if (!obj || typeof obj.p !== 'string' || !/^[0-9a-z]{10}$/.test(obj.p) || typeof obj.s !== 'string' || !/^v=0/.test(obj.s)) {
      throw new Error('not a pairing code');
    }
    if (kind === 'o') obj.n = typeof obj.n === 'string' && obj.n.trim() ? obj.n.trim().slice(0, 200) : 'Untitled';
    return { kind, obj };
  }

  const Q = { encode, decode };
  root.Elab = root.Elab || {};
  root.Elab.pair = Q;
  if (typeof module === 'object' && module.exports) { module.exports = Q; return; }

  // ---------- browser: the pairing card and the camera ----------
  const R = Elab.peers, S = Elab.store, P = Elab.page;
  const ui = () => Elab.ui;
  const $ = id => document.getElementById(id);
  const NO_CONNECT = 'Couldn’t connect. Use the same Wi-Fi, or a phone hotspot.';
  const linkFor = code => location.origin + location.pathname + '#pair=' + code;

  let pending = null;        // { role: 'offer' | 'answer', pc, dc?, page, code }
  let gen = 0;               // bumps on cancel, so stale async steps stop

  // QR code as SVG: dark modules on white, sharp at any size.
  function qrSvg(text) {
    const q = qrcode(0, 'L');
    q.addData(text, 'Byte');
    q.make();
    const n = q.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" aria-hidden="true"><path d="${d}" fill="#111"/></svg>`;
  }

  // ---------- the card ----------
  const CHECK = '<svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  function steps(list) {
    $('pair-steps').innerHTML = list.map(([state, text], i) =>
      `<li class="${state}"><span class="num">${state === 'done' ? CHECK : i + 1}</span>${text}</li>`).join('');
  }
  function showCard(role, name) {
    $('pair').hidden = false;
    $('pair-error').hidden = true;
    $('pair-steps').hidden = false;
    $('pair-name').textContent = name;
    $('pair-qr').innerHTML = '';
    $('pair-qr').classList.add('loading');
    $('pair-copy').disabled = true;
    if (role === 'offer') {
      $('pair-title').textContent = 'Draw together';
      $('pair-sub').textContent = 'Scan this code with the other iPad, or send it the link.';
      steps([['now', 'They scan this code'], ['later', 'You scan the code on their screen']]);
      $('pair-scan').hidden = false;
    } else {
      $('pair-title').textContent = 'Almost there';
      $('pair-sub').textContent = 'Let the first iPad scan this code, or send it the link.';
      steps([['done', 'You scanned their code'], ['now', 'They scan the code on your screen']]);
      $('pair-scan').hidden = true;
    }
  }
  function showCode(code) {
    pending.code = code;
    $('pair-qr').classList.remove('loading');
    $('pair-qr').innerHTML = qrSvg(code);
    $('pair-copy').disabled = false;
  }
  function showError(text) {
    $('pair-qr').classList.remove('loading');
    $('pair-error').textContent = text;
    $('pair-error').hidden = false;
    $('pair-steps').hidden = true;
  }
  function hideCard() { $('pair').hidden = true; }

  function cancel() {
    gen++;
    if (pending && pending.pc && !pending.connected) { try { pending.pc.close(); } catch (e) {} }
    pending = null;
    hideCard();
    closeScan();
  }

  function connected() {
    if (pending) pending.connected = true;
    pending = null;
    hideCard();
    ui().toast('Connected');
  }

  // Step 1, on the device with the page open.
  async function startOffer() {
    const rec = P.current();
    if (!rec) return;
    cancel();
    const g = gen;
    showCard('offer', rec.name);
    try {
      const o = await R.rtcOffer();
      if (g !== gen) { o.pc.close(); return; }
      pending = { role: 'offer', pc: o.pc, dc: o.dc, page: rec.id };
      showCode(await encode('o', { p: rec.id, n: rec.name, s: o.sdp }));
    } catch (e) {
      if (g === gen) showError('This browser can’t connect to other devices.');
    }
  }

  // Step 2, on the device that scanned the offer: open the page, answer.
  async function join(o) {
    cancel();
    const g = gen;
    if (!(await S.getPage(o.p))) {
      const now = Date.now();
      await S.putPage({ id: o.p, name: o.n, created: now, edited: now, clock: 0, view: null });
    }
    await ui().goToPage(o.p);
    if (g !== gen) return;
    showCard('answer', o.n);
    try {
      const a = await R.rtcAnswer(o.s);
      if (g !== gen) { a.pc.close(); return; }
      pending = { role: 'answer', pc: a.pc, page: o.p };
      showCode(await encode('a', { p: o.p, s: a.sdp }));
      // Wait for the first device to scan (a few minutes at most).
      const dc = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('timeout')), 5 * 60 * 1000);
        a.channel.then(ch => { clearTimeout(t); res(ch); });
        a.pc.addEventListener('connectionstatechange', () => { if (a.pc.connectionState === 'failed') { clearTimeout(t); rej(new Error('failed')); } });
      });
      if (g !== gen) return;
      await R.rtcAttach(a.pc, dc, P.connect);
      if (g === gen) connected();
    } catch (e) {
      if (g === gen) showError(NO_CONNECT);
    }
  }

  // Step 3, back on the first device: its answer arrives.
  async function finishOffer(a) {
    if (!pending || pending.role !== 'offer' || pending.page !== a.p) {
      ui().toast('Tap Draw together on this iPad first, then scan their code.');
      return;
    }
    const g = gen, p = pending;
    $('pair').hidden = false;
    steps([['done', 'They scanned this code'], ['now', 'Connecting…']]);
    try {
      await R.rtcFinish(p.pc, a.s);
      P.setHub(true);                       // QR fallback: the first device forwards for the others
      await R.rtcAttach(p.pc, p.dc, P.connect);
      if (g === gen) connected();
    } catch (e) {
      if (g === gen) showError(NO_CONNECT);
    }
  }

  // A code from the camera, a pasted link, or a #pair= address.
  async function handleCode(text) {
    let d;
    try { d = await decode(text); } catch (e) { ui().toast('That isn’t an Elaboramus code.'); return false; }
    if (d.kind === 'o') join(d.obj); else finishOffer(d.obj);
    return true;
  }

  // ---------- the camera ----------
  let stream = null, scanT = 0, detector = null, scanning = false;
  const grab = document.createElement('canvas');

  function loadScript(src) {
    return new Promise((res, rej) => {
      if (window.jsQR) return res();
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = rej;
      document.head.append(s);
    });
  }

  async function openScan(step) {
    closeScan();
    scanning = true;
    $('scan').hidden = false;
    $('scan-step').textContent = step;
    $('scan-step').hidden = !step;
    $('scan-msg').hidden = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (!scanning) { stopStream(); return; }
      const v = $('scan-video');
      v.srcObject = stream;
      await v.play().catch(() => {});
      if (!detector && 'BarcodeDetector' in window) {
        try { if ((await BarcodeDetector.getSupportedFormats()).includes('qr_code')) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) {}
      }
      if (!detector) await loadScript('vendor/jsQR.js');
      tick();
    } catch (e) {
      $('scan-msg').textContent = 'The camera isn’t available. Paste a link instead.';
      $('scan-msg').hidden = false;
    }
  }

  async function tick() {
    if (!scanning) return;
    const v = $('scan-video');
    let text = null;
    if (v.videoWidth) {
      const k = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight));
      grab.width = Math.round(v.videoWidth * k); grab.height = Math.round(v.videoHeight * k);
      const g = grab.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, 0, 0, grab.width, grab.height);
      try {
        if (detector) {
          const found = await detector.detect(grab);
          if (found.length) text = found[0].rawValue;
        } else if (window.jsQR) {
          const img = g.getImageData(0, 0, grab.width, grab.height);
          const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (r) text = r.data;
        }
      } catch (e) {}
    }
    if (text && /e1\.[oa]\./.test(text)) {
      closeScan();
      handleCode(text);
      return;
    }
    scanT = setTimeout(tick, 150);
  }

  function stopStream() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
  }
  function closeScan() {
    scanning = false;
    clearTimeout(scanT);
    stopStream();
    const v = $('scan-video');
    if (v) v.srcObject = null;
    if ($('scan')) $('scan').hidden = true;
  }

  async function pasteLink() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch (e) {}
    if (!/e1\.[oa]\./.test(text)) text = prompt('Paste the link') || '';
    if (!text) return;
    closeScan();
    handleCode(text);
  }

  function wire() {
    $('pair-close').addEventListener('click', cancel);
    $('pair-copy').addEventListener('click', async () => {
      if (!pending || !pending.code) return;
      try { await navigator.clipboard.writeText(linkFor(pending.code)); ui().toast('Link copied'); }
      catch (e) { prompt('Copy this link', linkFor(pending.code)); }
    });
    $('pair-scan').addEventListener('click', () => openScan('Step 2 of 2'));
    $('scan-back').addEventListener('click', closeScan);
    $('scan-paste').addEventListener('click', pasteLink);
    addEventListener('keydown', e => { if (e.key === 'Escape') { if (!$('scan').hidden) closeScan(); else if (!$('pair').hidden) cancel(); } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();

  Object.assign(Q, {
    startOffer, handleCode, cancel, linkFor, qrSvg,
    scan: () => openScan(pending && pending.role === 'offer' ? 'Step 2 of 2' : 'Step 1 of 2'),
    busy: () => !!pending,
    link: () => (pending && pending.code ? linkFor(pending.code) : null),
  });
})(typeof window !== 'undefined' ? window : globalThis);
