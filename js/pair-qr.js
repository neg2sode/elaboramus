/* Elaboramus QR pairing, the fallback when the relay can't be reached
   (design/Pair.dc.html, design/Scan.dc.html):

   1. The device on the page shows its WebRTC offer as a QR code (e1.o.…).
   2. The other device scans it, opens the page and shows its answer (e1.a.…).
   3. The first device scans that, and the two connect directly.

   A code carries only what a data channel needs, packed into ~130 bytes
   (see below), and travels as a link: https://<site>/#p=e1.o.…
   The first device acts as the hub, forwarding between the others.
   The code format runs in Node for tests; the rest needs a browser. */
(function (root) {
  'use strict';

  // ---------- the code format ----------
  // A code is e1.o.<data> (offer) or e1.a.<data> (answer), where <data> is
  // base64url of a compact binary form of just what a data channel needs:
  //   byte 0      kind (bit 0: 0 offer, 1 answer), setup (bits 1-2: actpass, active, passive)
  //   7 bytes     page id (10 base36 characters, as a number)
  //   1 + n       ICE username fragment
  //   1 + n       ICE password
  //   32 bytes    DTLS fingerprint (sha-256)
  //   1 byte      candidate count, then per candidate:
  //               type (0 host IPv4, 1 host IPv6, 2 host mDNS name, 3 srflx IPv4, 4 srflx IPv6),
  //               address (4 or 16 bytes), port (2 bytes)
  // The rest of the SDP is the same for every Elaboramus data channel and is
  // rebuilt on arrival. An offer is about 130 bytes, so the whole link stays
  // near 220 characters and the QR code small.
  const PREFIX = { o: 'e1.o.', a: 'e1.a.' };
  const SETUPS = ['actpass', 'active', 'passive'];
  const MAX_CANDS = 8;

  function b64url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64url(s) {
    if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad');
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---------- addresses ----------
  function v4bytes(a) {
    const p = a.split('.').map(Number);
    if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    return p;
  }
  function v6bytes(a) {
    if (!/^[0-9a-f:]+$/i.test(a) || a.split('::').length > 2) return null;
    const [head, tail] = a.includes('::') ? a.split('::') : [a, null];
    const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
    const fill = tail === null ? 0 : 8 - h.length - t.length;
    const groups = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t];
    if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
    const out = [];
    for (const g of groups) { const n = parseInt(g, 16); out.push(n >> 8, n & 255); }
    return out;
  }
  function v6text(b) {
    const g = [];
    for (let i = 0; i < 16; i += 2) g.push(((b[i] << 8) | b[i + 1]).toString(16));
    // Compress the longest run of zero groups.
    let best = -1, len = 0;
    for (let i = 0; i < 8; i++) {
      let j = i; while (j < 8 && g[j] === '0') j++;
      if (j - i > len && j - i > 1) { best = i; len = j - i; }
    }
    if (best < 0) return g.join(':');
    return g.slice(0, best).join(':') + '::' + g.slice(best + len).join(':');
  }
  function mdnsBytes(a) {
    const m = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i.exec(a);
    if (!m) return null;
    const hex = m.slice(1).join('');
    const out = [];
    for (let i = 0; i < 32; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }
  function mdnsText(b) {
    const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
  }

  // ---------- SDP <-> fields ----------
  function sdpFields(sdp) {
    const line = k => { const m = new RegExp('^a=' + k + ':(.+)$', 'm').exec(sdp); return m ? m[1].trim() : null; };
    const ufrag = line('ice-ufrag'), pwd = line('ice-pwd'), setup = line('setup');
    const fp = /^a=fingerprint:sha-256 ([0-9A-F:]{95})$/im.exec(sdp);
    if (!ufrag || !pwd || !fp || SETUPS.indexOf(setup) < 0) throw new Error('unsupported description');
    const cands = [];
    const re = /^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)/gim;
    let m;
    while ((m = re.exec(sdp)) && cands.length < MAX_CANDS) {
      const [, addr, port, typ] = m;
      let type = -1, bytes = null;
      if ((bytes = v4bytes(addr))) type = typ === 'host' ? 0 : 3;
      else if ((bytes = mdnsBytes(addr))) type = typ === 'host' ? 2 : -1;
      else if ((bytes = v6bytes(addr))) type = typ === 'host' ? 1 : 4;
      if (type < 0) continue;
      const key = type + addr + port;
      if (cands.some(c => c.key === key)) continue;
      cands.push({ key, type, bytes, port: Number(port) });
    }
    return { ufrag, pwd, setup, fp: fp[1].split(':').map(x => parseInt(x, 16)), cands };
  }

  function fieldsSdp(f) {
    const fp = f.fp.map(x => x.toString(16).toUpperCase().padStart(2, '0')).join(':');
    const lines = [
      'v=0', 'o=- ' + (1e15 + Math.floor(Math.random() * 8e15)) + ' 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
      'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    ];
    f.cands.forEach((c, i) => {
      const host = c.type <= 2;
      const addr = c.type === 0 || c.type === 3 ? c.bytes.join('.') : c.type === 2 ? mdnsText(c.bytes) : v6text(c.bytes);
      const prio = (host ? 2122260223 : 1686052607) - i;
      lines.push(`a=candidate:${i + 1} 1 udp ${prio} ${addr} ${c.port} typ ${host ? 'host' : 'srflx'}` +
        (host ? '' : ' raddr 0.0.0.0 rport 0') + ' generation 0');
    });
    lines.push('a=ice-ufrag:' + f.ufrag, 'a=ice-pwd:' + f.pwd, 'a=fingerprint:sha-256 ' + fp,
      'a=setup:' + f.setup, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144');
    return lines.join('\r\n') + '\r\n';
  }

  // ---------- pack / unpack ----------
  const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';
  function idBytes(id) {
    let n = 0;
    for (const ch of id) n = n * 36 + B36.indexOf(ch);
    const out = [];
    for (let i = 6; i >= 0; i--) { out[i] = n % 256; n = Math.floor(n / 256); }
    return out;
  }
  function idText(b) {
    let n = 0;
    for (const x of b) n = n * 256 + x;
    let s = '';
    for (let i = 0; i < 10; i++) { s = B36[n % 36] + s; n = Math.floor(n / 36); }
    return s;
  }
  const ascii = s => Array.from(s, ch => { const c = ch.charCodeAt(0); if (c < 33 || c > 126) throw new Error('bad'); return c; });

  // kind 'o' or 'a'; obj { p: page id, s: SDP }.
  async function encode(kind, obj) {
    if (!PREFIX[kind] || !/^[0-9a-z]{10}$/.test(obj.p)) throw new Error('kind');
    const f = sdpFields(obj.s);
    const u = ascii(f.ufrag), w = ascii(f.pwd);
    if (u.length > 255 || w.length > 255) throw new Error('unsupported description');
    const bytes = [(kind === 'a' ? 1 : 0) | (SETUPS.indexOf(f.setup) << 1), ...idBytes(obj.p), u.length, ...u, w.length, ...w, ...f.fp, f.cands.length];
    for (const c of f.cands) bytes.push(c.type, ...c.bytes, c.port >> 8, c.port & 255);
    return PREFIX[kind] + b64url(Uint8Array.from(bytes));
  }

  // Accepts a bare code or a link with #p= (or #pair=). Throws for anything else.
  async function decode(text) {
    let s = String(text || '').trim();
    const m = /#(?:p|pair)=([^\s#&]+)/.exec(s);
    if (m) { try { s = decodeURIComponent(m[1]); } catch (e) { s = m[1]; } }
    s = s.replace(/[.,;:!?)\]]+$/, '');        // punctuation picked up when copied from a message
    const kind = s.startsWith(PREFIX.o) ? 'o' : s.startsWith(PREFIX.a) ? 'a' : null;
    if (!kind) throw new Error('not a pairing code');
    try {
      const b = unb64url(s.slice(5));
      let i = 0;
      const take = n => { if (i + n > b.length) throw new Error('short'); const out = b.subarray(i, i + n); i += n; return out; };
      const head = take(1)[0];
      if ((head & 1) !== (kind === 'a' ? 1 : 0)) throw new Error('kind');
      const setup = SETUPS[(head >> 1) & 3];
      if (!setup) throw new Error('setup');
      const p = idText(take(7));
      const str = () => String.fromCharCode(...take(take(1)[0]));
      const ufrag = str(), pwd = str();
      const fp = Array.from(take(32));
      const n = take(1)[0];
      if (n > MAX_CANDS || !ufrag || !pwd) throw new Error('bad');
      const cands = [];
      for (let k = 0; k < n; k++) {
        const type = take(1)[0];
        const len = type === 0 || type === 3 ? 4 : type === 1 || type === 2 || type === 4 ? 16 : -1;
        if (len < 0) throw new Error('type');
        const bytes = Array.from(take(len)), pp = take(2);
        cands.push({ type, bytes, port: (pp[0] << 8) | pp[1] });
      }
      if (i !== b.length) throw new Error('trailing');
      return { kind, obj: { p, s: fieldsSdp({ ufrag, pwd, setup, fp, cands }) } };
    } catch (e) {
      throw new Error('not a pairing code');
    }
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
  const linkFor = code => location.origin + location.pathname + '#p=' + code;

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
    $('pair-raw').textContent = '';
    $('pair-raw').hidden = true;
    $('pair-page').hidden = !name;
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
  // The QR code holds the whole link, so the system camera can open it too;
  // the link is also shown as text for when a camera can't read it.
  function showCode(code) {
    pending.code = code;
    const link = linkFor(code);
    $('pair-qr').classList.remove('loading');
    $('pair-qr').innerHTML = qrSvg(link);
    $('pair-raw').textContent = link;
    $('pair-raw').hidden = false;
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
      showCode(await encode('o', { p: rec.id, s: o.sdp }));
    } catch (e) {
      if (g === gen) showError('This browser can’t connect to other devices.');
    }
  }

  // Step 2, on the device that scanned the offer: open the page, answer.
  async function join(o) {
    cancel();
    const g = gen;
    const had = await S.getPage(o.p);
    if (!had) {
      // Named once the first device says hello.
      const now = Date.now();
      await S.putPage({ id: o.p, name: 'Shared page', created: now, edited: now, clock: 0, view: null, joined: true });
    }
    await ui().goToPage(o.p);
    if (g !== gen) return;
    showCard('answer', had ? had.name : '');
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
      const k = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
      grab.width = Math.round(v.videoWidth * k); grab.height = Math.round(v.videoHeight * k);
      const g = grab.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, 0, 0, grab.width, grab.height);
      try {
        if (detector) {
          const found = await detector.detect(grab);
          if (found.length) text = found[0].rawValue;
        } else if (window.jsQR) {
          const img = g.getImageData(0, 0, grab.width, grab.height);
          const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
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
    $('pair-raw').addEventListener('click', () => {
      const r = document.createRange();
      r.selectNodeContents($('pair-raw'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    });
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
