'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../js/pair-qr.js');

// An offer shaped like Safari's on an iPad (addresses from the documentation ranges).
const SAFARI = [
  'v=0', 'o=- 1111111111111111111 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=application 59095 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 203.0.113.42',
  'a=candidate:100000001 1 udp 2113939711 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.local 54546 typ host generation 0 network-cost 999',
  'a=candidate:100000002 1 udp 2113937151 5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9.local 59095 typ host generation 0 network-cost 999',
  'a=candidate:100000003 1 udp 1677732095 2001:db8:4e83:9e01:b91a:160f:32e3:607c 54546 typ srflx raddr :: rport 0 generation 0 network-cost 999',
  'a=candidate:100000004 1 udp 1677729535 203.0.113.42 59095 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-cost 999',
  'a=candidate:9 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active generation 0',
  'a=ice-ufrag:Qk7d', 'a=ice-pwd:Zr4Tn0Wq9Lx2Vb6Hs1Kp8Jy3',
  'a=fingerprint:sha-256 A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90',
  'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
].join('\r\n');

// An answer as Chrome makes it, with plain local addresses and IPv6.
const CHROME = [
  'v=0', 'o=- 123 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=extmap-allow-mixed', 'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2122260223 192.168.1.23 61001 typ host generation 0 network-id 1',
  'a=candidate:2 1 udp 2122194687 fe80::1c2b:3aff:fe00:12 61002 typ host generation 0 network-id 2',
  'a=candidate:3 1 udp 1686052607 203.0.113.9 61001 typ srflx raddr 192.168.1.23 rport 61001 generation 0',
  'a=ice-ufrag:aB+/', 'a=ice-pwd:0123456789abcdefABCDEF+/', 'a=ice-options:trickle',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:active', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
].join('\r\n');

const field = (sdp, k) => (new RegExp('^a=' + k + ':(.+)$', 'm').exec(sdp) || [])[1];
const cands = sdp => [...sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)/gm)].map(m => m.slice(1).join(' '));

const SITE = 'https://neg2sode.github.io/elaboramus/#';

test('pairing codes: an offer survives the round trip with everything a data channel needs', async () => {
  const code = await Q.encode('o', { p: '2sk012hj16', s: SAFARI });
  assert.match(code, /^\d+$/);
  const d = await Q.decode(code);
  assert.equal(d.kind, 'o');
  assert.equal(d.obj.p, '2sk012hj16');
  for (const k of ['ice-ufrag', 'ice-pwd', 'fingerprint', 'setup', 'sctp-port']) assert.equal(field(d.obj.s, k), field(SAFARI, k), k);
  assert.deepEqual(cands(d.obj.s), [
    '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.local 54546 host',
    '5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9.local 59095 host',
    '203.0.113.42 59095 srflx',
  ], 'UDP only, local first, at most three, addresses exact');
  assert.match(d.obj.s, /^m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel$/m);
});

test('pairing codes: an answer with IPv4, IPv6 and odd ICE characters', async () => {
  const code = await Q.encode('a', { p: 'k3j4h5g6f7', s: CHROME });
  const d = await Q.decode(code);
  assert.equal(d.kind, 'a');
  assert.equal(d.obj.p, 'k3j4h5g6f7');
  for (const k of ['ice-ufrag', 'ice-pwd', 'fingerprint', 'setup']) assert.equal(field(d.obj.s, k), field(CHROME, k), k);
  assert.deepEqual(cands(d.obj.s), ['192.168.1.23 61001 host', '203.0.113.9 61001 srflx', 'fe80::1c2b:3aff:fe00:12 61002 host']);
});

test('pairing codes: ICE strings of every length pack and unpack', async () => {
  for (let n = 4; n <= 32; n++) {
    const pwd = 'aZ09+/xY'.repeat(4).slice(0, n);
    const d = await Q.decode(await Q.encode('o', { p: '0000000001', s: CHROME.replace(/ice-pwd:.*/, 'ice-pwd:' + pwd) }));
    assert.equal(field(d.obj.s, 'ice-pwd'), pwd);
    assert.equal(d.obj.p, '0000000001');
  }
});

test('pairing codes: the link and its QR code stay small', async () => {
  global.qrcode = require('../vendor/qrcode-generator.js');
  const code = await Q.encode('o', { p: '2sk012hj16', s: SAFARI });
  const link = SITE + code;
  assert.ok(link.length <= 320, 'link is ' + link.length + ' characters');
  const q = global.qrcode(0, 'L');
  q.addData(SITE, 'Byte'); q.addData(code, 'Numeric'); q.make();
  assert.ok(q.getModuleCount() <= 45, 'QR code is ' + q.getModuleCount() + ' modules');
});

test('pairing codes: links, pasted text, line breaks and trailing punctuation are accepted', async () => {
  const code = await Q.encode('o', { p: '2sk012hj16', s: SAFARI });
  const broken = code.slice(0, 50) + '\n' + code.slice(50, 120) + ' ' + code.slice(120);
  for (const t of [code, ' ' + code + '.\n', SITE + code, 'https://x.org/e/#p=' + code + ').', broken, SITE + broken]) {
    assert.equal((await Q.decode(t)).obj.p, '2sk012hj16', t.slice(0, 30));
  }
});

test('pairing codes: other text and broken codes are rejected', async () => {
  const code = await Q.encode('o', { p: '2sk012hj16', s: SAFARI });
  for (const bad of [code.slice(0, 60), code.slice(0, -3), code + '000', '9' + code, 'see ' + code + ' thanks',
    'e1.o.nZPLbtswEEV', 'https://example.org/', 'hello', '']) {
    await assert.rejects(Q.decode(bad), /not a pairing code/, bad.slice(0, 24));
  }
  await assert.rejects(Q.encode('o', { p: '../etc', s: SAFARI }));
  await assert.rejects(Q.encode('o', { p: '2sk012hj16', s: SAFARI.replace('sha-256', 'sha-1') }), /unsupported/);
});

test('short codes: six digits, alone, spaced, dashed or at the end of a link', () => {
  for (const t of ['482917', '482 917', '482-917', ' 482917\n', SITE + '482917', 'http://127.0.0.1:8765/#482917', '482917.']) {
    assert.equal(Q.shortCode(t), '482917', JSON.stringify(t));
  }
  for (const t of ['48291', '4829170', '48 29 17', 'abc482917', SITE + '4829', '', 'hello']) assert.equal(Q.shortCode(t), null, JSON.stringify(t));
});
