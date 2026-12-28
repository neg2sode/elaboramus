# Elaboramus: sync, pairing and storage

Dec 4, 2026 · updated Dec 22, 2026

## Overview

Elaboramus keeps every page on the device that drew it and syncs by sending strokes directly between devices. Up to 4 devices can share a page. There is no server of our own: the app is a static site on GitHub Pages.

- **Storage is local first.** Each device keeps its pages in IndexedDB and works fully offline. Sharing never moves a page into the cloud.
- **Strokes travel directly.** Devices on the same page connect to each other over WebRTC data channels, every device to every other (at most 6 links for 4 people).
- **A relay only introduces devices.** To open a WebRTC link, two devices must swap an offer and an answer. A free public relay passes these, encrypted with a key that only the paired devices hold. The relay never sees strokes and cannot read the handshake.
- **QR codes are the fallback.** If the relay can't be reached, devices pair by scanning each other's QR codes, and the first device acts as the hub for the others.
- **Merging is by id.** Every stroke has a unique id, and every message is safe to apply twice and in any order. When devices reconnect, they swap what they have and end up with the same page.

This design reuses ideas from the Play Online project (room ids, client ids, rebuilding from state, reconnect handling) but replaces its Node server with direct links.

## Pairing and reconnecting

Joining a page takes one scan or six typed digits; the rest goes through the relay without anyone tapping. (Milestone 7, Dec 4, 2026: the 6-digit code replaced the planned `#join=<page id>.<secret>` invite link.)

```
On the page:  Draw together ── encrypted invitation ──▶ Relay (code channel)
New device:   scan or type the code ──▶ find the invitation: page id, name, secret
New device:   open the page, listen on the page channel, say hi
Smaller id:   encrypted offer ──▶ Relay (page channel) ──▶ other: answer back
Both:         direct WebRTC data channel open; the relay only listens for newcomers
```

**The page secret.** (Dec 25, 2026: sharing starts when the page menu has been open for 0.3 s, not on a tap. A page nobody has joined yet, `met: false`, stops listening on the relay when its last code, `asked`, is 10 minutes old.) A shared page has a secret: 16 random bytes in base64url, created the first time the page is shared and stored with the page. From it every device derives, with HKDF (Web Crypto), a **channel name** on the relay and an **AES-GCM key** for everything sent there. The relay sees only the channel name and ciphertext. A device paired by QR code learns the secret in `hello`; if two devices ever hold different secrets for one page, both keep the smaller.

**The invitation.** The page menu shows a 6-digit code (`482 917`) and a small QR code of `https://<site>/#482917`. The code names a second channel (SHA-256 of the code) and gives a key (PBKDF2, 200,000 rounds); on it the device publishes the page's id, name and secret, encrypted. The other device scans the QR code, opens the link, or types the code (Join → Type a code), reads the invitation (messages from the last 10 minutes), creates or updates the page, opens it and meets everyone on the page channel. A code works for 10 minutes, for anyone (up to the 4-device limit); then a fresh one replaces it, at once if the menu is open. Until then the page keeps the same one however often the menu opens, unless the app reloads or another page's menu is opened. Six digits are easy to type but not a strong secret: the encryption keeps the invitation from casual readers of the relay, not from someone who tries every code within those 10 minutes.

**Meeting on the page channel** (`js/mesh.js`). Every device with a shared page open listens on the page's channel, unless it left the session. Messages, all sealed with the page key:

| `k` | Fields | Sent when |
| --- | --- | --- |
| `hi` | `from`, `peers` (who it's linked to) | It opens the page, comes back to the front or online, loses a link (retries), or replies to a newcomer |
| `offer` | `from`, `to`, `id`, `sdp` | It hears a `hi` from a device it isn't linked to and its client id is the smaller one |
| `answer` | `from`, `to`, `id`, `sdp` | An offer arrives for it |
| `bye` | `from` | It leaves the session or closes the page: the others don't retry |

Every message also has `at` (sent time) and `n` (a nonce); repeats and anything older than 2 minutes are ignored. The `sdp` is the compact pairing code (see QR fallback), a few hundred digits, so a message stays far under ntfy.sh's 4 KB limit. Each link is one `RTCPeerConnection` (one public STUN server, one ordered and reliable data channel named `elaboramus`, ICE gathered for at most 3 s); when it opens, both send `hello` and merge (see Messages and merge).

- **Everyone to everyone.** Each pair of devices that hear each other links once, so 4 devices make 6 links. Two offers crossing: the smaller id's wins.
- **Full.** A device already linked to 3 others doesn't offer; it replies `hi`, and a newcomer with no links that hears a `hi` listing 3 others (not itself) shows "This page is full (4 of 4)" and stops. A fifth link that still arrives gets `full`.
- **Leftover links.** A `hi` that doesn't list a device it is linked to means the sender lost that link (it slept, say); the device drops its leftover end and they link again. An offer from a linked device does the same.
- **One tab per device.** A Web Lock per page lets one tab join the channel; the device's other tabs pass their changes on through it.

**Reconnecting.** A device that loses a link says `hi` again after 1, 2, 4, 8, 16 and 30 s, then waits: the other side says `hi` itself when it comes back (`visibilitychange` to visible, `online`, `pageshow`), and opening the page says `hi` too. No scanning, and the merge restores anything drawn while apart. Retries are few on purpose: ntfy.sh limits how many messages one address may publish a day.

**The relay.** ntfy.sh (owner's choice, Dec 4, 2026), a free public publish-and-subscribe service over HTTPS: messages are POSTed to `https://ntfy.sh/<channel>` and read with Server-Sent Events (`/sse?since=…`, which replays recent messages). It is used through one small module (`relay.js`: `open(channel, onMessage, sinceSec)` giving `publish` and `close`), so it stays swappable. If it can't be reached within 5 s, pairing falls back to the QR codes.

**QR fallback.** If the relay can't be reached within 5 s, the page menu shows only a Draw together button from then on (`relayDown`), until a tap on it gets through. A tap that doesn't opens the two-scan flow from the design (`Pair.dc.html`, `Scan.dc.html`): the device on the page shows its offer as a QR code, the new device scans it and shows its answer, and the first device scans that. The offer and answer travel as links, `https://<site>/#<digits>`, so the system camera can open them too; the link is also shown as text under the QR code. The digits are one big decimal number holding a compact binary form (changed Dec 4, 2026: first from deflated JSON, then from base64url, because the codes were too dense to scan): the kind (offer or answer), the DTLS role, the page id, the ICE username fragment and password (6 bits a character), the DTLS sha-256 fingerprint, and up to 3 UDP candidates, local ones first (host IPv4, mDNS name, server-reflexive IPv4, then IPv6). Everything else in the SDP is the same for every Elaboramus data channel and is rebuilt on arrival. The QR code puts the site in a byte segment and the digits in a numeric segment (3.3 bits a digit), so it is about 41–45 modules. The page's name comes in `hello` (`title`): a page joined from a code is called "Shared page" until then. In this mode the first device acts as the hub and forwards messages between the others, until the relay can be reached: then everyone (having the page secret from `hello`) links directly and the hub stops forwarding. Scanning a code starts from Join on Home.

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
- **Page record.** `id` (random, 10 base36 characters), `name`, `created`, `edited`, `secret` (once shared), `left` (this device left the session), `binned` (when it was put in the bin on Home; absent otherwise, never synced or exported), `clock` (highest `t` seen).

## Messages and merge

Every message is one JSON object with a `type` and the `page` id, under 16 KB. A sheet goes in slices of 150 strokes; anything still over 16 KB (a very long stroke) is sent as `frag` messages (`id`, `i`, `n`, `s`: a slice of the JSON text) and put back together on arrival. A device says `hello` when a link opens and once more when it first hears the other's `hello`, so a greeting sent before the other end was listening isn't lost; other messages that arrive before `hello` wait for it. A fifth device gets `full` ("This page is full (4 of 4)"). In QR fallback mode the hub forwards every message it receives to its other links.

| `type` | Fields | Sent when |
| --- | --- | --- |
| `hello` | `v`, `client`, `name`, `title` (the page's name), `secret` (the page secret, if shared) | The channel opens |
| `peers` | `clients` | After `hello`, and whenever a link opens or closes |
| `name` | `name` | Someone changes their name in the people list |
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
- **The clipboard is per device**: Copy keeps the selected strokes in `kv` under `clip`, so it works across pages, tabs and reloads. Paste reads it from storage each time (a tab in the background can miss the message that another tab copied) and places the strokes at the tap point (or the visible centre). A tab also reloads it when it comes to the front or opens a menu, so Paste is enabled correctly.
- **Clear page** is not in the design; Select all + Delete covers it and is undoable.

## Storage

Every operation is saved to IndexedDB as it happens, one small record per stroke, so saving, syncing and several open tabs all use the same path.

| Store | Key | Holds |
| --- | --- | --- |
| `pages` | page id | The page record, plus the view (`x`, `y` in page units and `zoom`) and a small thumbnail (PNG bytes as an ArrayBuffer, not a Blob, which Safari can fail to load back; drawn when leaving the page, showing what the page showed then) |
| `strokes` | `[page id, stroke id]` | One stroke: `t`, `c`, `w`, `p` |
| `gone` | `[page id, stroke id]` | A tombstone's `t` |
| `kv` | name | `pens` (3, each with its colours `cs`, widths `ws`, the chosen one of each `ci` and `wi`, and pressure `pr`; one colour `c` and width `w` before Dec 28, 2026, converted on loading), `pen` (active index), `input` (`finger` or `pencil`), `eraser` (mode, the three sizes, the chosen one), `name` (this device's name for others), `clip` (the clipboard's strokes), `undo:<page id>` (undo and redo), `lastPage`, `corner` (where the toolbar sits: `tl`, `tr`, `bl` or `br`), `relayDown` (the last try at the relay failed), and the one-time flags `pencilPrompted`, `undoHinted`, `installHinted` |

Database name `elaboramus`, version 1. `localStorage` holds only `elab.client`.

- **What a stroke keeps.** Its points are smoothed before they are kept (see the design spec, How drawing feels) and rounded when the pen lifts, so live and saved copies on every device hold the same numbers. The predicted tip is never saved or sent.
- **When it saves.** Each finished stroke is one `put`; an erase is a `delete` plus a tombstone; the writes from one animation frame share one transaction. Page records (edited time, scroll) are saved about 1 s after a change. A stroke still being drawn is not saved until the pen lifts.
- **Opening a page** reads only its strokes (`getAll` on the key range `[pageId]` to `[pageId, '￿']`). Home reads only `pages`.
- **The bin.** Putting a page in the bin only sets `binned` on its record; its strokes stay, and putting it back removes the field. Emptying deletes each page with its strokes, tombstones and undo history, in one transaction that first checks the page is still in the bin (another tab may have put it back). It is per device: other people keep their copy, and joining the page again or importing it takes it out.
- **Several tabs.** Each page has an address, `#/page/<id>`. Tabs announce every operation on a `BroadcastChannel('elaboramus')`. A tab showing the same page draws it; every tab refreshes its page list, and a tab showing a page that was deleted or put in the bin returns to Home. Each tab writes only its own operations, and writing the same stroke twice is harmless.
- **Joining from a code.** An invitation for a page not on this device creates an empty page with that id, name and secret, then joins and merges. The page keeps the same id on every device, so later reconnects merge instead of duplicating.
- **Keeping data.** Call `navigator.storage.persist()` on first save, and suggest adding to the Home Screen once (Safari may clear a site's storage after 7 days without a visit otherwise).
- **Offline.** A service worker (`sw.js`) keeps a copy of the app: the page from the network first (the cached copy when offline), deployed scripts (`?v=<sha>`) from the copy first. Each deploy is a new copy, and old ones are dropped. It handles only the site's own files, never the relay.
- **Export** (page menu): PNG of the page, PDF (one image per page height), and `.elaboramus.json` with the page record and strokes for backup. Import accepts that JSON from Home.
- **Migration from Paper.** If an IndexedDB database `paper` with key `doc` exists, import it once as a page named "Paper", scaled to the 1000-unit page width (see the open question below).

## Disconnects, limits and open questions

A dropped link loses no ink: each device keeps drawing and saving, and the next connection merges.

- **Detecting a drop.** A link is down when its channel fires `close` or the connection state becomes `failed` (`disconnected` gets 5 s to recover first). The page menu's people list updates, and the toolbar dot disappears when nobody is left.
- **Coming back.** On `visibilitychange` to visible, on `online`, and after a drop, the device says `hi` on the page's relay channel (after a drop: 1 s to 30 s, six tries); see Reconnecting.
- **Keeping the screen on.** While others are connected, hold a Screen Wake Lock and take it again on `visibilitychange`, so an idle iPad does not lock and drop out.
- **Stop sharing** (page menu, red, with a confirmation) says `bye`, closes every link, stops listening on the relay and keeps the page and its secret. The page stays out of the session, even when reopened, until Draw together or a new code.

**Limits.** At most 4 devices per page. Devices must reach each other on the network (no TURN). The relay is a free public service with no guarantee, which is why the QR fallback stays. No copy of a page exists off the devices, so clearing site data deletes it unless it was exported.

**Not built:** accounts, pairing across the internet without the relay, live cursors, chat, version history.

**Open questions**

- [x] Which public relay to use: ntfy.sh (Dec 4, 2026). `relay.js` keeps it swappable.
- [ ] Migrating a Paper drawing: the old screen width was never saved. Milestone 1 assumes the current window's width (normally the same iPad) and shrinks further if the rightmost stroke would not fit. The owner may still change this.
- [ ] Should the secret be rotatable ("Stop sharing this page"), so an old QR code stops working?
