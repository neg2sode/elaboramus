/* Elaboramus pairing (design/Pair.dc.html, design/Scan.dc.html).

   With the relay (relay.js): the page menu shows a 6-digit code, also as
   a QR code of the link <site>/#482917. The code leads to an
   invitation on the relay (the page's id, name and secret, encrypted with a
   key from the code); the other device scans or types it, opens the page and
   meets everyone on the page's own channel (mesh.js). One scan, or six
   digits typed. A code works for 10 minutes, for up to 3 people.

   QR fallback, when the relay can't be reached:
   1. The device on the page shows its WebRTC offer as a QR code.
   2. The other device scans it, opens the page and shows its answer.
   3. The first device scans that, and the two connect directly.

   A code carries only what a data channel needs, packed into ~110 bytes
   (see below), and travels as a link: https://<site>/#<digits>
   The first device acts as the hub, forwarding between the others.
   The code format runs in Node for tests; the rest needs a browser. */
(function (root) {
  'use strict';

  // ---------- the code format ----------
  // A code is a string of digits: a compact binary form of just what a data
  // channel needs, written as one big decimal number. QR codes pack digits
  // at 3.3 bits each (letters cost 8), so the code stays small to scan.
  //   byte 0      1 (bit 7, keeps the number's length) | candidate count (bits 3-4)
  //               | setup (bits 1-2: actpass, active, passive) | kind (bit 0: 0 offer, 1 answer)
  //   7 bytes     page id (10 base36 characters, as a number)
  //   1 + n       ICE username fragment, 6 bits a character
  //   1 + n       ICE password, 6 bits a character
  //   32 bytes    DTLS fingerprint (sha-256)
  //   per candidate: type (0 host IPv4, 1 host IPv6, 2 host mDNS name, 3 srflx IPv4,
  //               4 srflx IPv6), address (4 or 16 bytes), port (2 bytes)
  // At most three candidates, local ones first: enough on the same Wi-Fi.
  // The rest of the SDP is the same for every Elaboramus data channel and is
  // rebuilt on arrival. A link is https://<site>/#<about 260 digits>.
  const SETUPS = ['actpass', 'active', 'passive'];
  const MAX_CANDS = 3;
  const RANK = [0, 3, 1, 2, 4];             // by type: host IPv4, mDNS, srflx IPv4, host IPv6, srflx IPv6
  const ICE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function toDigits(bytes) {
    let hex = '';
    for (const b of bytes) hex += b.toString(16).padStart(2, '0');
    return BigInt('0x' + hex).toString(10);
  }
  function fromDigits(d) {
    let hex = BigInt(d).toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
    return out;
  }
  function iceBytes(str) {
    const out = [];
    let acc = 0, bits = 0;
    for (const ch of str) {
      const v = ICE.indexOf(ch);
      if (v < 0) throw new Error('unsupported description');
      acc = (acc << 6) | v; bits += 6;
      while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    }
    if (bits) out.push((acc << (8 - bits)) & 255);
    return out;
  }
  function iceText(bytes, n) {
    let s = '', acc = 0, bits = 0, i = 0;
    while (s.length < n) {
      if (bits < 6) { if (i >= bytes.length) throw new Error('short'); acc = ((acc << 8) | bytes[i++]) & 0xffff; bits += 8; }
      bits -= 6; s += ICE[(acc >> bits) & 63];
    }
    return s;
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
    while ((m = re.exec(sdp))) {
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
    cands.sort((a, b) => RANK[a.type] - RANK[b.type]);   // stable: keeps the browser's order within a type
    cands.length = Math.min(cands.length, MAX_CANDS);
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
  // kind 'o' or 'a'; obj { p: page id, s: SDP }.
  async function encode(kind, obj) {
    if ((kind !== 'o' && kind !== 'a') || !/^[0-9a-z]{10}$/.test(obj.p)) throw new Error('kind');
    const f = sdpFields(obj.s);
    if (f.ufrag.length > 255 || f.pwd.length > 255) throw new Error('unsupported description');
    const head = 0x80 | (f.cands.length << 3) | (SETUPS.indexOf(f.setup) << 1) | (kind === 'a' ? 1 : 0);
    const bytes = [head, ...idBytes(obj.p), f.ufrag.length, ...iceBytes(f.ufrag), f.pwd.length, ...iceBytes(f.pwd), ...f.fp];
    for (const c of f.cands) bytes.push(c.type, ...c.bytes, c.port >> 8, c.port & 255);
    return toDigits(bytes);
  }

  // Finds the code in a link (#… or #p=…), a bare code, or pasted text with
  // spaces or line breaks in it. Throws for anything else.
  function find(text) {
    const s = String(text || '').replace(/\s+/g, '');
    const m = /^(?:[^#]*#(?:p=)?)?(\d{100,})(?:[.,;:!?)\]]*)$/.exec(s);
    return m ? m[1] : null;
  }

  async function decode(text) {
    const digits = find(text);
    if (!digits) throw new Error('not a pairing code');
    try {
      const b = fromDigits(digits);
      let i = 0;
      const take = n => { if (i + n > b.length) throw new Error('short'); const out = b.subarray(i, i + n); i += n; return out; };
      const head = take(1)[0];
      if (!(head & 0x80) || (head & 0x60)) throw new Error('version');
      const kind = head & 1 ? 'a' : 'o';
      const setup = SETUPS[(head >> 1) & 3];
      if (!setup) throw new Error('setup');
      const n = (head >> 3) & 3;
      const p = idText(take(7));
      const ice = () => { const len = take(1)[0]; return iceText(take(Math.ceil(len * 6 / 8)), len); };
      const ufrag = ice(), pwd = ice();
      const fp = Array.from(take(32));
      if (!ufrag || !pwd) throw new Error('bad');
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

  // A 6-digit short code, alone or at the end of a link ("482 917", "482-917", …/#482917).
  function shortCode(text) {
    const m = /^(?:[^#\s]*#)?(\d{3})[\s-]?(\d{3})[.,;:!?)\]]*$/.exec(String(text || '').trim());
    return m ? m[1] + m[2] : null;
  }

  const Q = { encode, decode, find, shortCode };
  root.Elab = root.Elab || {};
  root.Elab.pair = Q;
  if (typeof module === 'object' && module.exports) { module.exports = Q; return; }

  // ---------- browser: the pairing card and the camera ----------
  const R = Elab.peers, S = Elab.store, P = Elab.page, L = Elab.relay, M = Elab.model;
  const CODE_MS = 10 * 60 * 1000;     // a short code lives this long
  const LOOKUP_MS = 8000;             // how long to look for an offer on the relay
  const ui = () => Elab.ui;
  const $ = id => document.getElementById(id);
  const NO_CONNECT = 'Couldn’t connect. Use the same Wi-Fi, or a phone hotspot.';
  const linkFor = code => location.origin + location.pathname + '#' + code;

  let pending = null;        // { role: 'offer' | 'answer' | 'lookup' | 'joining', pc?, dc?, page, code, relay? }
  let gen = 0;               // bumps on cancel, so stale async steps stop

  // QR code as SVG: dark modules on white, sharp at any size. The digits at
  // the end of a link go in a numeric segment, the densest kind.
  function qrFor(text) {
    const q = qrcode(0, 'L');
    const m = /^(.*?)(\d*)$/.exec(text);
    if (m[1]) q.addData(m[1], 'Byte');
    if (m[2]) q.addData(m[2], 'Numeric');
    q.make();
    return q;
  }
  function qrSvg(text) {
    const q = qrFor(text);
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
  // The card opens finished: a code is made before it shows, never while.
  function showCard(role) {
    $('pair').hidden = false;
    $('pair-close').focus({ preventScroll: true });
    $('pair-raw').hidden = true;
    $('pair-qr').hidden = false;
    $('pair-copy').hidden = false;
    $('pair-error').hidden = true;
    $('pair-steps').hidden = false;
    $('pair-qr').innerHTML = '';
    $('pair-copy').disabled = true;
    if (role === 'offer') {
      $('pair-title').textContent = 'Draw together';
      $('pair-sub').textContent = 'Scan this code with the other device, or send it the link.';
      steps([['now', 'They scan this code'], ['later', 'You scan the code on their screen']]);
      $('pair-scan').hidden = false;
    } else if (role === 'join') {
      $('pair-title').textContent = 'Joining';
      $('pair-sub').textContent = '';
      $('pair-qr').hidden = true;
      $('pair-copy').hidden = true;
      steps([['now', 'Finding the other device']]);
      $('pair-scan').hidden = true;
    } else {
      $('pair-title').textContent = 'Almost there';
      $('pair-sub').textContent = 'Let the first device scan this code, or send it the link.';
      steps([['done', 'You scanned their code'], ['now', 'They scan the code on your screen']]);
      $('pair-scan').hidden = true;
    }
  }
  // The QR code holds the whole link, so the system camera can open it too;
  // the link is also shown as text for when a camera can't read it.
  function showCode(code) {
    pending.code = code;
    const link = linkFor(code);
    $('pair-qr').innerHTML = qrSvg(link);
    $('pair-raw').textContent = link;
    $('pair-raw').hidden = false;
    $('pair-copy').disabled = false;
  }
  function showError(text) {
    if (!$('pair-qr').firstChild) $('pair-qr').hidden = true;      // no code came
    $('pair-error').textContent = text;
    $('pair-error').hidden = false;
    $('pair-steps').hidden = true;
  }
  function hideCard() { $('pair').hidden = true; }

  function cancel() {
    gen++;
    if (pending && pending.relay) pending.relay.close();
    if (pending && pending.pc && !pending.connected) { try { pending.pc.close(); } catch (e) {} }
    pending = null;
    hideCard();
    closeScan();
  }

  function connected() {
    if (pending) { pending.connected = true; if (pending.relay) pending.relay.close(); }
    pending = null;
    hideCard();
    ui().toast('Connected');
  }

  async function copyLink(code) {
    try { await navigator.clipboard.writeText(linkFor(code)); ui().toast('Link copied'); }
    catch (e) { prompt('Copy this link', linkFor(code)); }
  }

  // ---------- Draw together: the code in the page menu ----------
  // It is made when the menu opens, and shows once the invitation is on the
  // relay, never before: a code on screen always works. Sending waits a moment,
  // so opening the menu just to leave shares nothing. A code stays for its 10
  // minutes and works for everyone who joins. After Stop sharing, a button
  // takes its place: only a tap shares that page again.
  const SEND_MS = 600;
  // Once the relay has failed, the menu only offers the button, until a tap on
  // it gets through again (kept per device).
  let down = false;
  function setDown(on) {
    if (down === on) return;
    down = on;
    S.kvSet('relayDown', on).then(() => S.announce({ type: 'kv' }));
  }
  let inv = null;            // { page, code, sent: '' | 'sending' | 'yes', asked: made by a tap on the button }
  let here = 0;              // how many others are on the page
  let sendT = 0;
  const live = () => { const r = P.current(); return inv && r && inv.page === r.id ? inv : null; };
  const menuOpen = () => !$('menu').hidden;
  // The icon's stroke, drawing itself while there is no code yet (app.css).
  const drawing = '<svg class="drawing" viewBox="0 0 100 100" aria-hidden="true"><mask id="invite-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><path d="M24 68C30 18 64 98 76 32" pathLength="1" fill="none" stroke="#fff" stroke-width="14"/></mask><path mask="url(#invite-mask)" fill="currentColor" d="M25.5 68.2L26.8 62.8L28.3 58.8L29.9 56.2L31.4 54.8L32.6 54.4L33.5 54.5L34.6 54.8L36.1 55.4L38.0 56.4L40.3 57.6L42.8 59.0L45.5 60.5L48.4 61.8L51.5 63.0L54.8 63.8L58.4 64.1L62.0 63.5L65.5 62.0L68.5 59.4L71.0 56.0L73.1 51.7L74.8 46.4L76.3 40.0L77.5 32.3A1.5 1.5 0 0 0 74.5 31.7L72.5 39.0L70.3 44.8L68.0 49.2L65.8 52.2L63.7 54.0L61.8 54.9L60.2 55.2L58.7 55.0L56.9 54.6L54.8 53.8L52.5 52.8L50.0 51.5L47.4 50.2L44.7 48.9L41.8 47.7L38.8 46.8L35.7 46.3L32.4 46.6L29.3 47.9L26.8 50.3L25.0 53.4L23.8 57.3L23.0 62.0L22.5 67.8A1.5 1.5 0 0 0 25.5 68.2Z"/></svg>';

  // A softer QR code: the same squares, with corners rounded where nothing
  // touches them, and round finder rings.
  function softQr(text) {
    const q = qrFor(text), n = q.getModuleCount();
    const finder = (r, c) => (r < 7 && (c < 7 || c > n - 8)) || (r > n - 8 && c < 7);
    const on = (r, c) => r >= 0 && c >= 0 && r < n && c < n && !finder(r, c) && q.isDark(r, c);
    const box = (x, y, w, tl, tr, br, bl) => `M${x + tl} ${y}H${x + w - tr}a${tr} ${tr} 0 0 1 ${tr} ${tr}V${y + w - br}a${br} ${br} 0 0 1 ${-br} ${br}H${x + bl}a${bl} ${bl} 0 0 1 ${-bl} ${-bl}V${y + tl}a${tl} ${tl} 0 0 1 ${tl} ${-tl}z`;
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (!on(r, c)) continue;
      const u = on(r - 1, c), b = on(r + 1, c), l = on(r, c - 1), t = on(r, c + 1), k = 0.5;
      d += box(c, r, 1, u || l ? 0 : k, u || t ? 0 : k, b || t ? 0 : k, b || l ? 0 : k);
    }
    for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) d += box(x, y, 7, 2, 2, 2, 2) + box(x + 1, y + 1, 5, 1.2, 1.2, 1.2, 1.2) + box(x + 2, y + 2, 3, 0.9, 0.9, 0.9, 0.9);
    return `<svg viewBox="0 0 ${n} ${n}" aria-hidden="true"><path fill-rule="evenodd" d="${d}" fill="#1d1d1f"/></svg>`;
  }

  // The button fills up. How long a step takes isn't known, so the fill eases
  // towards the step's end and only gets there when the step is really done.
  function progress(to, ms) {
    const bar = $('m-together').querySelector('.progress i');
    bar.style.transition = 'transform ' + ms + 'ms cubic-bezier(.1, .6, .3, 1)';
    bar.style.transform = 'scaleX(' + to + ')';
  }
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pause = ms => new Promise(res => setTimeout(res, ms));

  // Show the code as things stand.
  function tile() {
    if (!menuOpen()) return;
    const v = live(), qr = $('invite-qr'), ready = !!v && v.sent === 'yes';
    $('invite').hidden = here >= 3;       // the page is full
    // Tapped, the button stays put until there is a code, or the card opens.
    const waits = !!v && v.asked && !ready;
    qr.hidden = $('invite-line').hidden = !v || waits;
    $('m-together').hidden = !!v && !waits;
    $('m-together').setAttribute('aria-busy', String(waits));
    qr.classList.toggle('loading', !ready);
    qr.setAttribute('aria-label', ready ? 'QR code to join this page' : 'Getting a code');
    const shows = ready ? v.code : 'loading';
    if (!v || qr.dataset.shows === shows) return;
    qr.dataset.shows = shows;
    qr.innerHTML = ready ? softQr(linkFor(v.code)) : drawing;
    $('invite-code').textContent = ready ? v.code.slice(0, 3) + ' ' + v.code.slice(3) : '';
  }
  // The menu opens, and closes.
  function openTile() {
    const rec = P.current();
    if (!rec) return;
    here = P.peers().length;
    if (!live() && !rec.left && !down) inv = { page: rec.id, code: L.newCode(), sent: '' };
    tile();
    clearTimeout(sendT);
    if (live() && !inv.sent && here < 3) sendT = setTimeout(() => send(false), SEND_MS);
  }
  function closeTile() { clearTimeout(sendT); }

  async function send(asked, offer) {
    clearTimeout(sendT);
    const rec = P.current(), mine = live();
    if (!rec || !mine || mine.sent) return;
    mine.sent = 'sending';
    try {
      const secret = await P.share();
      if (inv !== mine) return;
      const { channel, key } = await L.derive(mine.code);
      const note = await L.seal(key, { k: 'invite', p: rec.id, s: secret, n: M.pageName(rec), at: Date.now() });
      if (inv !== mine) return;
      await L.post(channel, note);
      mine.sent = 'yes';
      setDown(false);
      if (offer) offer.then(drop);
      setTimeout(() => {                  // too old: a fresh one, if it is being looked at
        if (inv !== mine) return;
        inv = null;
        if (menuOpen()) openTile();
      }, CODE_MS);
    } catch (e) {
      console.warn('Elaboramus: relay', e);
      setDown(true);
      // Asked for by a tap: the two-scan QR codes, which need no relay. The
      // button fills until they are ready to show.
      if (asked) progress(0.9, 3000);
      const made = asked ? await (offer || makeOffer(rec)) : null;
      if (made) { progress(1, 120); await pause(150); }     // seen to finish
      const still = inv === mine && menuOpen() && P.current() === rec;
      if (inv === mine) inv = null;
      if (made && still) { ui().closeMenu(); showOffer(rec, made); return; }
      if (made) drop(made);
    }
    tile();
  }
  // The button: after Stop sharing, or once the relay has failed.
  function together() {
    const rec = P.current();
    if (!rec) return;
    if (live()) return;                   // already on its way
    inv = { page: rec.id, code: L.newCode(), sent: '', asked: true };
    progress(0.02, 0);
    void $('m-together').offsetWidth;
    progress(calm() ? 0.1 : 0.65, 4000);
    tile();
    // With the relay down last time, it most likely still is: make the other
    // code meanwhile, so there is one wait and not two.
    send(true, down ? makeOffer(rec) : null);
  }

  // Without the relay: this device's offer as a QR code, then the other's
  // answer. Resolves to { o, code }, or {} if this browser can't.
  async function makeOffer(rec) {
    let o = null;
    try {
      o = await R.rtcOffer();
      return { o, code: await encode('o', { p: rec.id, s: o.sdp }) };
    } catch (e) {
      drop({ o });
      return {};
    }
  }
  const drop = made => { if (made.o) { try { made.o.pc.close(); } catch (e) {} } };
  function showOffer(rec, { o, code }) {
    cancel();
    showCard('offer');
    if (!code) { showError('This browser can’t connect to other devices.'); return; }
    pending = { role: 'offer', pc: o.pc, dc: o.dc, page: rec.id };
    showCode(code);
  }

  // The other side of a short code: find the invitation, open the page, and
  // let mesh.js connect to everyone on it.
  async function joinShort(short) {
    cancel();
    const g = gen;
    pending = { role: 'lookup' };
    showCard('join');
    let ch = null;
    try {
      const { channel, key } = await L.derive(short);
      let found;
      const got = new Promise(res => { found = res; });
      ch = await L.open(channel, async text => {
        const m = await L.unseal(key, text);
        if (m && m.k === 'invite' && Date.now() - m.at < CODE_MS && /^[0-9a-z]{10}$/.test(m.p) &&
            typeof m.s === 'string' && /^[\w-]{16,64}$/.test(m.s)) found(m);
      }, CODE_MS / 1000);
      if (g !== gen) { ch.close(); return; }
      pending.relay = ch;
      const m = await Promise.race([got, new Promise(res => setTimeout(() => res(null), LOOKUP_MS))]);
      ch.close(); ch = null;
      if (g !== gen) return;
      pending.relay = null;
      if (!m) { showError('No one is sharing with ' + short.slice(0, 3) + ' ' + short.slice(3) + '. Check the code, or ask for a new one.'); return; }
      await openInvite(m, g);
    } catch (e) {
      if (ch) ch.close();
      if (g === gen) showError('Couldn’t look up the code. Check the internet connection, or scan their code instead.');
    }
  }

  async function openInvite(m, g) {
    const had = await S.getPage(m.p);
    if (had && had.binned) await S.updatePage(m.p, r => { delete r.binned; });   // joining takes it out of the bin
    if (!had) {
      const now = Date.now();
      const name = M.pageName({ name: m.n });
      await S.putPage({ id: m.p, name, created: now, edited: now, clock: 0, view: null });
    }
    pending = null;                       // so opening the page doesn't cancel this
    await ui().goToPage(m.p);
    if (g !== gen || !P.current() || P.current().id !== m.p) return;
    pending = { role: 'joining', page: m.p };
    $('pair').hidden = false;
    steps([['done', 'Found their page'], ['now', 'Connecting…']]);
    await P.share(m.s);                   // joins the page's channel
    if (g !== gen) return;
    if (P.peers().length) { connected(); return; }
    setTimeout(() => { if (g === gen && pending && pending.role === 'joining') showError(NO_CONNECT); }, 30000);
  }

  // Told by the page when people come and go.
  function peers(n) {
    const more = n > here;
    here = n;
    // The menu stays open and lists them: a third and fourth may be joining.
    if (more && inv && inv.sent === 'yes' && !menuOpen()) ui().toast('Connected');
    tile();
    if (!pending) return;
    if (pending.role === 'joining' && n > 0) connected();
  }
  function full() {
    if (pending && pending.role === 'joining') showError('This page is full (4 of 4).');
  }

  // Step 2, on the device that scanned the offer: open the page, answer.
  async function join(o) {
    cancel();
    const g = gen;
    const had = await S.getPage(o.p);
    if (!had) {
      // Named once the first device says hello.
      const now = Date.now();
      await S.putPage({ id: o.p, name: '', created: now, edited: now, clock: 0, view: null, joined: true });
    } else if (had.binned) {
      await S.updatePage(o.p, r => { delete r.binned; });   // joining takes it out of the bin
    }
    await ui().goToPage(o.p);
    if (g !== gen) return;
    try {
      const a = await R.rtcAnswer(o.s), code = await encode('a', { p: o.p, s: a.sdp });
      if (g !== gen || !P.current() || P.current().id !== o.p) { a.pc.close(); return; }
      pending = { role: 'answer', pc: a.pc, page: o.p };
      showCard('answer');
      showCode(code);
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
      if (g !== gen) return;
      if ($('pair').hidden) showCard('answer');
      showError(NO_CONNECT);
    }
  }

  // Step 3, back on the first device: its answer arrives.
  async function finishOffer(a) {
    if (!pending || pending.role !== 'offer' || pending.page !== a.p) {
      ui().toast('Tap Draw together on this device first, then scan their code.');
      return;
    }
    const g = gen, p = pending;
    $('pair').hidden = false;
    steps([['done', 'They scanned this code'], ['now', 'Connecting…']]);
    try {
      await R.rtcFinish(p.pc, a.s);
      if (!Elab.mesh.onRelay()) P.setHub(true);   // QR fallback: the first device forwards for the others
      await R.rtcAttach(p.pc, p.dc, P.connect);
      if (g === gen) connected();
    } catch (e) {
      if (g === gen) showError(NO_CONNECT);
    }
  }

  // A code from the camera, a pasted link, or a #pair= address.
  async function handleCode(text) {
    const short = shortCode(text);
    if (short) { joinShort(short); return true; }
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
      $('scan-msg').textContent = 'The camera isn’t available. Type the code instead.';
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
    if (text && (find(text) || shortCode(text))) {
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

  // Type the 6-digit code (or paste a link). A code or link already on the
  // clipboard is used straight away.
  async function pasteLink() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch (e) {}
    if (!find(text) && !shortCode(text)) text = prompt('Type the 6-digit code, or paste a link') || '';
    if (!text) return;
    closeScan();
    handleCode(text);
  }

  function wire() {
    $('m-together').addEventListener('click', together);
    $('invite-copy').addEventListener('click', () => { const v = live(); if (v && v.sent === 'yes') copyLink(v.code); });
    $('pair-close').addEventListener('click', cancel);
    $('pair-raw').addEventListener('click', () => {
      const r = document.createRange();
      r.selectNodeContents($('pair-raw'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    });
    $('pair-copy').addEventListener('click', () => { if (pending && pending.code) copyLink(pending.code); });
    $('pair-scan').addEventListener('click', () => openScan('Step 2 of 2'));
    $('scan-back').addEventListener('click', closeScan);
    $('scan-paste').addEventListener('click', pasteLink);
    addEventListener('keydown', e => { if (e.key === 'Escape') { if (!$('scan').hidden) closeScan(); else if (!$('pair').hidden) cancel(); } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();

  Object.assign(Q, {
    openTile, closeTile, handleCode, cancel, linkFor, qrSvg, peers, full,
    scan: () => openScan(pending && pending.role === 'offer' ? 'Step 2 of 2' : 'Step 1 of 2'),
    busy: () => !!pending,
    relayDown(on) { down = on; },
    forget() { inv = null; tile(); },
  });
})(typeof window !== 'undefined' ? window : globalThis);
