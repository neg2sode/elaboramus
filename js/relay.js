/* Elaboramus relay: a free public publish/subscribe service that only ever
   carries encrypted handshakes, so two devices can find each other from a
   short code (docs/sync-and-storage.md). Swappable: everything else uses
   open(), publish() and close(). Now: ntfy.sh (owner's choice, Dec 4, 2026).

   A 6-digit code gives both devices the same channel name and AES-GCM key
   (PBKDF2 of the code). The relay sees only the channel name and ciphertext.
   A short code is easy to type but not a strong secret: it keeps the
   handshake private from casual readers, it lives at most 10 minutes, and
   it is used once. */
(function () {
  'use strict';
  const BASE = 'https://ntfy.sh/';
  const OPEN_MS = 5000;              // give up on the relay after this (QR fallback)
  const enc = new TextEncoder(), dec = new TextDecoder();

  // Listen on a channel and publish to it. Resolves once listening, with
  // messages from the last `sinceSec` seconds replayed first.
  function open(channel, onMessage, sinceSec) {
    return new Promise((resolve, reject) => {
      const since = Math.floor(Date.now() / 1000) - (sinceSec || 0);
      const es = new EventSource(BASE + channel + '/sse?since=' + since);
      let ready = false, closed = false;
      const ch = {
        publish(text) {
          return fetch(BASE + channel, { method: 'POST', body: text }).then(r => {
            if (!r.ok) throw new Error('relay ' + r.status);
          });
        },
        close() { closed = true; es.close(); },
      };
      const t = setTimeout(() => { if (!ready) { ch.close(); reject(new Error('relay unreachable')); } }, OPEN_MS);
      es.addEventListener('open', () => {
        if (ready || closed) return;
        ready = true; clearTimeout(t); resolve(ch);
      });
      es.addEventListener('message', e => {
        if (closed) return;
        try {
          const m = JSON.parse(e.data);
          if (m.event === 'message' && typeof m.message === 'string') onMessage(m.message);
        } catch (err) {}
      });
      es.addEventListener('error', () => {
        // EventSource retries by itself; only a relay that never opened is a failure.
        if (!ready && es.readyState === EventSource.CLOSED) { clearTimeout(t); ch.close(); reject(new Error('relay unreachable')); }
      });
    });
  }

  // Publish once without listening; fails if the relay doesn't answer in 5 s.
  async function post(channel, text) {
    const ab = new AbortController();
    const t = setTimeout(() => ab.abort(), OPEN_MS);
    try {
      const r = await fetch(BASE + channel, { method: 'POST', body: text, signal: ab.signal });
      if (!r.ok) throw new Error('relay ' + r.status);
    } finally { clearTimeout(t); }
  }

  // ---------- short codes ----------
  function newCode() {
    const b = new Uint32Array(1);
    let n;
    do { crypto.getRandomValues(b); n = b[0]; } while (n >= 4294000000);   // no bias
    return String(n % 1000000).padStart(6, '0');
  }

  const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

  // Channel name and key for a code.
  async function derive(code) {
    const name = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('elaboramus-channel:' + code)));
    const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('elaboramus-pair-v1'), iterations: 200000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { channel: 'elab-' + b64(name.subarray(0, 18)), key };
  }

  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return b64(out);
  }
  // null for anything this key didn't seal.
  async function unseal(key, text) {
    try {
      const b = unb64(text);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12));
      return JSON.parse(dec.decode(pt));
    } catch (e) { return null; }
  }

  // ---------- a page's own channel ----------
  // A shared page has a secret (16 random bytes); every device on the page
  // derives the same channel name and AES-GCM key from it with HKDF.
  function newSecret() { return b64(crypto.getRandomValues(new Uint8Array(16))); }
  async function derivePage(secret) {
    const base = await crypto.subtle.importKey('raw', unb64(secret), 'HKDF', false, ['deriveBits', 'deriveKey']);
    const hk = info => ({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('elaboramus-page-v1'), info: enc.encode(info) });
    const name = new Uint8Array(await crypto.subtle.deriveBits(hk('channel'), base, 144));
    const key = await crypto.subtle.deriveKey(hk('key'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { channel: 'elab-' + b64(name), key };
  }

  window.Elab.relay = { open, post, newCode, derive, seal, unseal, newSecret, derivePage };
})();
