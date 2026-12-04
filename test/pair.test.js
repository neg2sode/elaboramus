'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../js/pair-qr.js');
const { trimSdp } = require('../js/peers.js');

const SDP = [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=extmap-allow-mixed',
  'a=msid-semantic: WMS', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2113937151 3f2c8d4e-1b2a-4c3d-9e8f-0a1b2c3d4e5f.local 54321 typ host generation 0 network-cost 999',
  'a=candidate:2 1 udp 1677729535 203.0.113.7 54321 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-cost 999',
  'a=candidate:3 1 tcp 1518280447 3f2c8d4e-1b2a-4c3d-9e8f-0a1b2c3d4e5f.local 9 typ host tcptype active generation 0',
  'a=ice-ufrag:Xy3q', 'a=ice-pwd:8hN2kq0e7Jm3pVz9sTq1wXy4', 'a=ice-options:trickle',
  'a=fingerprint:sha-256 4A:1B:9C:2D:7E:3F:60:81:92:A3:B4:C5:D6:E7:F8:09:1A:2B:3C:4D:5E:6F:70:81:92:A3:B4:C5:D6:E7:F8:09',
  'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
].join('\r\n');

test('pairing codes: offer and answer round-trip, with the e1.o. / e1.a. prefixes', async () => {
  const offer = { p: 'k3j4h5g6f7', n: 'Bridge study', s: SDP };
  const code = await Q.encode('o', offer);
  assert.ok(code.startsWith('e1.o.'));
  assert.match(code, /^e1\.o\.[A-Za-z0-9_-]+$/, 'base64url only');
  assert.deepEqual(await Q.decode(code), { kind: 'o', obj: offer });
  const ans = await Q.encode('a', { p: 'k3j4h5g6f7', s: SDP });
  assert.ok(ans.startsWith('e1.a.'));
  assert.equal((await Q.decode(ans)).kind, 'a');
  // As a link, with spaces around it.
  assert.deepEqual(await Q.decode('  https://example.org/elaboramus/#pair=' + code + '\n'), { kind: 'o', obj: offer });
});

test('pairing codes: other prefixes and broken codes are rejected', async () => {
  const code = await Q.encode('o', { p: 'k3j4h5g6f7', n: 'x', s: SDP });
  for (const bad of ['e2.o.' + code.slice(5), 'e1.x.' + code.slice(5), 'https://example.org/', 'hello', '', 'e1.o.!!!!', code.slice(0, 40)]) {
    await assert.rejects(Q.decode(bad), /not a pairing code/, bad.slice(0, 20));
  }
  await assert.rejects(Q.decode(await Q.encode('o', { p: '../etc', n: 'x', s: SDP })), /not a pairing code/);
  await assert.rejects(Q.decode(await Q.encode('o', { p: 'k3j4h5g6f7', n: 'x', s: 'hello' })), /not a pairing code/);
  assert.equal((await Q.decode(await Q.encode('o', { p: 'k3j4h5g6f7', n: '  ', s: SDP }))).obj.n, 'Untitled');
});

test('pairing codes: trimmed SDP keeps what a data channel needs and fits a QR code', async () => {
  const t = trimSdp(SDP);
  assert.ok(!/ tcp /.test(t) && !/ice-options|extmap|msid/.test(t));
  for (const keep of ['a=ice-ufrag', 'a=ice-pwd', 'a=fingerprint', 'a=setup', 'a=sctp-port', 'typ host', 'typ srflx', 'm=application']) assert.ok(t.includes(keep), keep);
  const code = await Q.encode('o', { p: 'k3j4h5g6f7', n: 'Bridge study', s: t });
  assert.ok(code.length < 900, 'code is ' + code.length + ' characters');
});
