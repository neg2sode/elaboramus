# Elaboramus: sync, pairing and storage

Dec 4, 2026

## Overview

Elaboramus keeps every page on the device that drew it and syncs by sending strokes directly between devices. Up to 4 devices can share a page. There is no server of our own: the app is a static site on GitHub Pages.

- **Storage is local first.** Each device keeps its pages in IndexedDB and works fully offline. Sharing never moves a page into the cloud.
- **Strokes travel directly.** Devices on the same page connect to each other over WebRTC data channels, every device to every other (at most 6 links for 4 people).
- **A relay only introduces devices.** To open a WebRTC link, two devices must swap an offer and an answer. A free public relay passes these, encrypted with a key that only the paired devices hold. The relay never sees strokes and cannot read the handshake.
- **QR codes are the fallback.** If the relay can't be reached, devices pair by scanning each other's QR codes, and the first device acts as the hub for the others.
- **Merging is by id.** Every stroke has a unique id, and every message is safe to apply twice and in any order. When devices reconnect, they swap what they have and end up with the same page.

This design reuses ideas from the Play Online project (room ids, client ids, rebuilding from state, reconnect handling) but replaces its Node server with direct links.

## Pairing and reconnecting

Joining a page takes one scan. The invite QR code in the page menu carries everything the new device needs; the rest goes through the relay without anyone tapping.

```
On the page:  Show invite QR ──camera──▶ New device: Scan the code, derive the key
New device:   encrypted offer ──▶ Relay ──▶ On the page: Answer automatically
On the page:  encrypted answer ──▶ Relay ──▶ New device: Connect (set the answer)
Both:         direct WebRTC data channel open; the relay is no longer used
```

**The invite.** The QR code (and Copy link) is `https://<site>/#join=<page id>.<secret>`. The secret is 16 random bytes in base64url, created with the page's first share and stored with the page. From it, every device derives two values with HKDF (Web Crypto): a **channel name** for the relay and an **AES-GCM key** for the handshake. The relay sees only the channel name and ciphertext.

**The handshake.**

1. The new device opens an `RTCPeerConnection` (one public STUN server, one ordered and reliable data channel named `elaboramus`), creates an offer, waits until ICE gathering is complete (at most 3 s), encrypts the offer and publishes it on the channel with its client id.
2. Every device on that page listens on the channel while the page is open. On an offer it creates the answer the same way and publishes it, addressed to the sender's client id.
3. The new device sets the answer. When the data channel opens, both send `hello` and merge (see Messages and merge).

**More than two people.** After connecting, each device sends a `peers` message listing who else it is linked to. A device that is missing a link to someone on that list sends that device an offer over the relay, so everyone ends up linked to everyone. A page allows 4 devices; a fifth gets "This page is full (4 of 4)".

**Reconnecting.** When a link drops, or the app comes back to the front, the device publishes a new offer on the page's channel and the others answer. No scanning is needed, and the merge restores anything drawn while apart. Retries back off from 1 s to 30 s.

**The relay.** ntfy.sh (owner's choice, Dec 4, 2026), a free public publish-and-subscribe service over HTTPS: messages are POSTed to `https://ntfy.sh/<channel>` and read with Server-Sent Events (`/sse?since=…`, which replays recent messages). It is used through one small module (`relay.js`: `open(channel, onMessage, sinceSec)` giving `publish` and `close`), so it stays swappable. If it can't be reached within 5 s, pairing falls back to the QR codes.

**Short codes (built Dec 4, 2026, ahead of the invite links).** Draw together shows a 6-digit code (`482 917`) and a small QR code of `https://<site>/#482917`. Both devices derive from the code a channel name (SHA-256) and an AES-GCM key (PBKDF2, 200,000 rounds). The first device publishes its encrypted offer; the other device scans the QR code, opens the link, or types the code (Join → Type a code), finds the offer, and publishes its encrypted answer; the first device connects without a second scan. A code lives 10 minutes (then a fresh one replaces it) and is used once. Six digits are easy to type but not a strong secret: the encryption keeps the handshake from casual readers of the relay, not from someone who tries every code.

**QR fallback.** If the relay can't be reached within 5 s, the page menu offers the two-scan flow from the design (`Pair.dc.html`, `Scan.dc.html`): the device on the page shows its offer as a QR code, the new device scans it and shows its answer, and the first device scans that. The offer and answer travel as links, `https://<site>/#<digits>`, so the system camera can open them too; the link is also shown as text under the QR code. The digits are one big decimal number holding a compact binary form (changed Dec 4, 2026: first from deflated JSON, then from base64url, because the codes were too dense to scan): the kind (offer or answer), the DTLS role, the page id, the ICE username fragment and password (6 bits a character), the DTLS sha-256 fingerprint, and up to 3 UDP candidates, local ones first (host IPv4, mDNS name, server-reflexive IPv4, then IPv6). Everything else in the SDP is the same for every Elaboramus data channel and is rebuilt on arrival. The QR code puts the site in a byte segment and the digits in a numeric segment (3.3 bits a digit), so it is about 41–45 modules. The page's name comes in `hello` (`title`): a page joined from a code is called "Shared page" until then. In this mode the first device acts as the hub and forwards messages between the others. Until milestone 7, the page menu offers Draw together (show a code) and Scan a code directly, and Home has Join (scan).

**Networks.** Devices on the same Wi-Fi usually connect directly. Guest and office Wi-Fi often keep devices apart; a phone hotspot works. There is no TURN relay, so a network that blocks both direct routes can't connect, and the page says: "Couldn't connect. Use the same Wi-Fi, or a phone hotspot."

## Data model

A page is a set of strokes plus a set of tombstones. A stroke has five fields and is never edited in place except by `move` and `recolor`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `<client>:<n>`. `client` is the device's random id (8 base36 characters, `localStorage` key `elab.client`); `n` counts up on that device |
| `t` | integer | Ordering clock: one more than the highest `t` this device has seen from anyone. Strokes are drawn in `(t, id)` order |
| `c` | string | Colour with opacity, `#rrggbbaa`, as drawn (see the design spec for display in light and dark) |
| `w` | number | Base width in page units |
| `p` | number[] | Flat list `x, y, pressure, x, y, pressure, …`. `x` and `y` in page units (page width 1000), rounded to 0.1; pressure 0.05–1, rounded to 0.001 |

- **Monoline needs no field.** A pen with pressure off records 0.5 for every point. The drawn width at a point is `w × (0.3 + 1.4 × pressure)`, as in Paper today.
- **Tombstones.** An erased stroke leaves `id → t` in the page's tombstones, so a stroke erased on one device while devices were apart doesn't come back from another.
- **Last writer wins per stroke.** `erase`, `restore`, `move` and `recolor` carry a new `t`. A device applies one only if its `t` is newer than what it holds for that stroke. Ties: an erase beats a stroke with the same `t`, and of two different versions with the same `t` (two devices edited the stroke at once with equal clocks) the one whose content sorts higher wins, so every device keeps the same one.
- **Page record.** `id` (random, 10 base36 characters), `name`, `created`, `edited`, `secret` (once shared), `clock` (highest `t` seen).

## Messages and merge

Every message is one JSON object with a `type` and the `page` id, under 16 KB. A sheet goes in slices of 150 strokes; anything still over 16 KB (a very long stroke) is sent as `frag` messages (`id`, `i`, `n`, `s`: a slice of the JSON text) and put back together on arrival. A device says `hello` when a link opens and once more when it first hears the other's `hello`, so a greeting sent before the other end was listening isn't lost; other messages that arrive before `hello` wait for it. A fifth device gets `full` ("This page is full (4 of 4)"). In QR fallback mode the hub forwards every message it receives to its other links.

| `type` | Fields | Sent when |
| --- | --- | --- |
| `hello` | `v`, `client`, `name`, `title` (the page's name) | The channel opens |
| `peers` | `clients` | After `hello`, and whenever a link opens or closes |
| `sheet` | `strokes` (a slice), `gone`, `last` | After `hello`, by both sides |
| `begin` | `id`, `c`, `w`, `p` (first point) | The pen goes down |
| `pts` | `id`, `p` (new points only) | Every 40 ms while drawing |
| `end` | `id`, `t`, `c`, `w`, `p` (all points, rounded) | The pen lifts; the stroke is committed |
| `cancel` | `id` | A stroke in progress is dropped (a palm, or a finger that became a two-finger gesture) |
| `erase` | `ids`, `t` | An eraser gesture ends, an undo removes strokes, or a selection is deleted |
| `restore` | `strokes`, `t` | An undo brings strokes back, or a redo re-adds a stroke |
| `move` | `strokes` (the moved strokes, whole), `t` | A selection is dropped after dragging, or space is added |
| `recolor` | `strokes` (the recoloured strokes, whole), `t` | Colour is chosen for a selection |

`move` and `recolor` carry the resulting strokes rather than an offset or a colour alone (changed in milestone 4): with last-writer-wins per stroke, offsets from two devices moving the same stroke at once would leave them with different pages, while whole strokes settle on the newest. Duplicate and Paste send the copied strokes in one `restore` message. The copies get new ids, so every device treats them as new strokes.

**Live strokes.** Each device keeps a `live` map of other people's strokes still being drawn and draws them after the committed strokes, with the person's name tag at the last point. `end` replaces the live copy with the rounded points, so every device holds identical numbers.

**Merge on connect.** Each side applies the other's `sheet`. A stroke is added unless its id is already there or a newer tombstone exists; a tombstone newer than a held stroke removes it. Afterwards both hold the union of strokes minus everything anyone erased, and save at once.

**Backpressure.** While a channel's `bufferedAmount` is over 1 MB, `pts` messages are combined instead of queued, so a large `sheet` cannot stall live ink.

## Undo, erase and selection

Each device undoes only its own actions; other people's actions never enter its undo or redo stack. Everyone shares the page, so anyone can erase, move or recolor any stroke.

| Action | Sent | Undo sends | Redo sends |
| --- | --- | --- | --- |
| Draw a stroke | `begin`, `pts`, `end` | `erase` of it | `restore` of it |
| Erase (anyone's strokes) | `erase` of the strokes hit | `restore` of them | `erase` again |
| Move a selection | `move` with the moved strokes | `move` with the strokes as they were | `move` again |
| Recolor a selection | `recolor` with the new colour | `recolor` back, per stroke | `recolor` again |
| Delete a selection | `erase` of the selection | `restore` of them | `erase` again |
| Duplicate or paste | `restore` of the copies | `erase` of the copies | `restore` again |

- **Undo entries keep ids and copies** of the strokes they touch, as before/after pairs, so `restore` can resend strokes that already left the page. They are saved per page in `kv` under `undo:<page id>` (the last 200), so undo and redo survive a reload.
- **Every undo and redo carries a new `t`**, so it settles the same way on every device even when someone else changed the same stroke meanwhile.
- **The clipboard is per device**, in memory: Copy keeps the selected strokes; Paste places them at the tap point (or the visible centre).
- **Clear page** is not in the design; Select all + Delete covers it and is undoable.

## Storage

Every operation is saved to IndexedDB as it happens, one small record per stroke, so saving, syncing and several open tabs all use the same path.

| Store | Key | Holds |
| --- | --- | --- |
| `pages` | page id | The page record, plus the view (`x`, `y` in page units and `zoom`) and a small thumbnail (a PNG Blob, drawn when leaving the page) |
| `strokes` | `[page id, stroke id]` | One stroke: `t`, `c`, `w`, `p` |
| `gone` | `[page id, stroke id]` | A tombstone's `t` |
| `kv` | name | `pens` (3: colour, width, pressure on or off), `slots` (6 colours), `pen` (active index), `input` (`finger` or `pencil`), `pencilPrompted`, `lastPage` |

Database name `elaboramus`, version 1. `localStorage` holds only `elab.client`.

- **When it saves.** Each finished stroke is one `put`; an erase is a `delete` plus a tombstone; the writes from one animation frame share one transaction. Page records (edited time, scroll) are saved about 1 s after a change. A stroke still being drawn is not saved until the pen lifts.
- **Opening a page** reads only its strokes (`getAll` on the key range `[pageId]` to `[pageId, '￿']`). Home reads only `pages`.
- **Several tabs.** Each page has an address, `#/page/<id>`. Tabs announce every operation on a `BroadcastChannel('elaboramus')`. A tab showing the same page draws it; every tab refreshes its page list. Each tab writes only its own operations, and writing the same stroke twice is harmless.
- **Joining from a link.** `#join=<page id>.<secret>` for a page not on this device creates an empty page with that id and secret, then joins and merges. The page keeps the same id on every device, so later reconnects merge instead of duplicating.
- **Keeping data.** Call `navigator.storage.persist()` on first save, and suggest adding to the Home Screen (Safari may clear a site's storage after 7 days without a visit otherwise).
- **Export** (page menu): PNG of the page, PDF (one image per page height), and `.elaboramus.json` with the page record and strokes for backup. Import accepts that JSON from Home.
- **Migration from Paper.** If an IndexedDB database `paper` with key `doc` exists, import it once as a page named "Paper", scaled to the 1000-unit page width (see the open question below).

## Disconnects, limits and open questions

A dropped link loses no ink: each device keeps drawing and saving, and the next connection merges.

- **Detecting a drop.** A link is down when its channel fires `close` or the connection state becomes `failed` (`disconnected` gets 5 s to recover first). The page menu's people list updates, and the toolbar dot disappears when nobody is left.
- **Coming back.** On `visibilitychange` to visible, on `online`, and after a drop, the device publishes a fresh offer on the page's relay channel (backoff 1 s to 30 s).
- **Keeping the screen on.** While others are connected, hold a Screen Wake Lock and take it again on `visibilitychange`, so an idle iPad does not lock and drop out.
- **Leave session** closes every link, stops listening on the relay and keeps the page and its secret, so the person can rejoin later.

**Limits.** At most 4 devices per page. Devices must reach each other on the network (no TURN). The relay is a free public service with no guarantee, which is why the QR fallback stays. No copy of a page exists off the devices, so clearing site data deletes it unless it was exported.

**Not built:** accounts, pairing across the internet without the relay, live cursors, chat, version history.

**Open questions**

- [x] Which public relay to use: ntfy.sh (Dec 4, 2026). `relay.js` keeps it swappable.
- [ ] Migrating a Paper drawing: the old screen width was never saved. Milestone 1 assumes the current window's width (normally the same iPad) and shrinks further if the rightmost stroke would not fit. The owner may still change this.
- [ ] Should the secret be rotatable ("Stop sharing this page"), so an old QR code stops working?
