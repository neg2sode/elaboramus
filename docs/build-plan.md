# Elaboramus: build plan

Dec 4, 2026 · updated Dec 22, 2026

## How to use these docs

Build Elaboramus from the existing Paper page (`index.html`) in the order below, finishing each milestone before starting the next. Three docs describe it:

| File in the repo | What it decides |
| --- | --- |
| `docs/build-plan.md` (this doc) | Order of work, file layout, tests, deploy |
| `docs/design-spec.md` | Look and behaviour: tokens, screens, pens, gestures |
| `docs/sync-and-storage.md` | Pairing, relay, data model, messages, merge, IndexedDB |
| `design/*.dc.html` | One HTML file per screen with the exact layout, sizes and colours. Read the markup; ignore the `x-dc`, `sc-if`, `sc-for` and `data-props` wrapper, which belongs to the design tool |

**Hard constraints**

- A static site on GitHub Pages: plain HTML, CSS and JavaScript (ES2020+), loaded with classic `<script>` tags. No framework, no bundler, no npm packages at runtime.
- Third-party code only as small files committed to `vendor/` with their licences: a QR encoder, a QR decoder, and a WebSocket client for the relay if one is needed.
- Node.js is used only for tests and the build script.
- Everything works offline except pairing; drawing alone never needs the network.

## Repository layout

One page, split into scripts by job. Each script attaches one object to `window` (`Elab.store`, `Elab.sync`, and so on) and has no imports.

| Path | Role |
| --- | --- |
| `index.html` | Markup for Home, the page view, toolbar, pen panel, page menu, tap menu, selection menu and pairing screens; loads the scripts |
| `css/app.css` | Tokens as CSS custom properties for light and dark (`prefers-color-scheme`), and all styles |
| `js/model.js` | Pure functions: stroke ids, the `t` clock, merge, tombstones, undo entries, colour flipping, stroke outlines, input smoothing. No DOM, so Node can test it |
| `js/store.js` | IndexedDB: pages, strokes, tombstones, `kv`; `BroadcastChannel` between tabs; persist and migration from Paper |
| `js/canvas.js` | Drawing and rendering (from Paper's code): page units and scaling, the view's exact scroll offsets, scrolling by shifting drawn pixels, three layers (the page; the live stroke and its predicted tip, sharing one opacity), thumbnails |
| `js/page.js` | The open page: its sheet, the `t` clock, undo and redo, turning gestures into operations that are shown and saved |
| `js/bin.js` | The bin on Home: carrying a page to it, what is inside, putting back, emptying |
| `js/select.js` | Lasso, moving a selection, Add space, the clipboard, and Copy, Duplicate, Colour, Delete, Paste, Select all |
| `js/files.js` | Export (PNG, PDF with one image per A4 page, `.elaboramus.json`) and Import; the PDF writer runs in Node for tests |
| `js/input.js` | Pointer and touch handling: finger vs Pencil modes, gestures, palm rejection, pan and pinch once per frame, tip prediction, eraser, lasso, keyboard shortcuts |
| `js/ui.js` | Home grid, zooming between Home and a page, toolbar, pen panel, page menu, menus, toasts, routing (`#/page/<id>`, `#<6-digit code>`, `#<pairing digits>`) |
| `js/peers.js` | The sync protocol over any transport (`send`, `buffered`, `close`): messages, `peers`, merge, live strokes, fragments, backpressure, hub forwarding; also the in-memory test pipe. Runs in Node. WebRTC links (milestone 6) are transports for it |
| `js/relay.js` | The swappable relay client (ntfy.sh): `open`, `publish`, `post`, `close`; short codes (PBKDF2), page secrets (HKDF), AES-GCM via Web Crypto |
| `js/mesh.js` | Meeting on a shared page's relay channel: everyone linked to everyone, the 4-device limit, reconnecting with backoff, one tab per device, Screen Wake Lock. The decisions run in Node for tests |
| `js/pair-qr.js` | QR fallback: code format (Node-tested), the pairing card, the camera (BarcodeDetector, else jsQR loaded on demand), `#<digits>` links |
| `sw.js` | Service worker: keeps a copy of the app so it opens and draws offline. The deploy stamps its `VERSION` with the commit sha |
| `manifest.webmanifest`, `icons/` | Home Screen name and icons; `tools/icons.js` draws the icons (`node tools/icons.js`) |
| `vendor/` | QR encoder, QR decoder, relay client library if used; each with its licence |
| `test/*.test.js` | Node tests with `node:test` and `node:assert/strict` |
| `docs/`, `design/` | These docs and the design boards |
| `.github/workflows/pages.yml` | Test and deploy to GitHub Pages |

## Milestones

Build alone-on-one-device first, then sync without a network, then real connections. Each milestone ends with its tests passing and a commit.

1. **Foundation.** Split Paper into the files above. Tokens and light/dark. Flat page background (remove the paper styles and their button). Page units with `PAGE_W = 1000` and scaling to the window. Stroke `id`, `t`, colour as `#rrggbbaa`. The new IndexedDB stores, saving one stroke per record. Migration from Paper's `doc`.
   - Done when: drawing feels as it does in Paper on an iPad, a reload keeps everything, and a Paper drawing appears as a page named "Paper".
2. **Pages and Home.** Page records, the Home grid with thumbnails (`design/Main.dc.html`), New page, Rename, routing `#/page/<id>`, tabs kept in step with `BroadcastChannel`, Export (PNG, PDF, JSON) and Import (JSON).
   - Done when: two tabs on the same page show each other's strokes live, and a JSON export imports back identically.
3. **Pens and input.** The three-button toolbar and the pen panel (`design/Page.dc.html`, `design/PageDark.dc.html`): width presets and fine-tune slider, Pressure, 6 colour slots with the native picker, up to 3 pens. Eraser. Colour flipping between modes. Draw with Finger / Apple Pencil only, every gesture in the design spec's table, the one-time Pencil prompt, keyboard shortcuts. The system-undo workaround last, behind a flag.
   - Done when: every row of the gestures table works on an iPad with and without a Pencil.
4. **Selection.** Lasso (`design/PageSelect.dc.html`), move, recolor, delete, duplicate, copy and paste, Add space, the finger tap menu (`design/PageMenu.dc.html`), undo and redo for each.
   - Done when: each action undoes and redoes cleanly, including after a reload.
5. **Sync without a network.** `peers.js` over a transport interface. Messages, live strokes, merge, backpressure. A test transport links two or more page instances in one Node process or two browser tabs.
   - Done when: the merge and conflict tests pass for 2, 3 and 4 instances, including instances that drew while disconnected.
6. **Real connections, QR fallback.** WebRTC data channels, the two-scan QR flow (`design/Pair.dc.html`, `design/Scan.dc.html`), hub forwarding.
   - Done when: two iPads on the same Wi-Fi pair by QR and draw together; a third joins through the hub.
7. **Relay, groups of 4 and reconnecting.** `relay.js`, invite QR and Copy link in the page menu (`design/PageShare.dc.html`), one-scan joining, linking everyone to everyone, the 4-device limit, reconnect with backoff, Screen Wake Lock, people list, toolbar status dot, Leave session.
   - Built Dec 4, 2026: the invite is the 6-digit code on the Draw together card (owner's choice) rather than a QR code inside the menu; `mesh.js` does the rest. Waiting on the on-device checks below.
   - Done when: four devices join with one scan each, and an iPad that sleeps and wakes rejoins without anyone tapping.
8. **Finish.** iPhone layout (panels as bottom sheets), desktop check, accessibility pass, `navigator.storage.persist()`, the Add to Home Screen hint, offline behaviour.
   - Built Dec 7, 2026, except the iPhone layout (postponed by the owner): offline copy (`sw.js`, manifest, icons), the one-time Add to Home Screen hint, keyboard focus and arrow keys in menus and pickers, reduced motion. `navigator.storage.persist()` was already in `store.js`.
   - Done when: the on-device checklist below passes on iPad, iPhone and one desktop browser.

### After milestone 8

Elaboramus is useful as it is (owner, Dec 7, 2026). Improvements now come in two rounds:

1. **Core drawing** (Dec 7, 2026, done and tested by the owner on iPad): lower latency (immediate tip, prediction), Pencil lines without bumps or kinks (input smoothing), finer curves, smooth pinch (once per frame, dead zones, Safari's own pinch ignored), faster scrolling (shifting drawn pixels), palm rejection near the Pencil, and a clipboard that works across pages, tabs and reloads. Details in `design-spec.md`, How drawing feels.
2. **UI** (under way). **Home is done** (Dec 22, 2026): the bin (`js/bin.js`), one New page card, first in the grid, thumbnails of the view a page was left at, and zooming between Home and a page; see `design-spec.md`, Home and The bin. **The page is done** (Dec 26, 2026): the shorter page menu with Leave and the page's QR code, optional names, holding still to select or paste, the moving selection outline, the toolbar in any corner, scribble to erase, and the loading screen that becomes Home's title. The owner tested the selection and scribble to erase on iPad. Not yet tried on real devices: the page's QR code with the real relay (it was blocked on the owner's network). Ideas so far: several pages open as tabs inside Elaboramus instead of Safari tabs. The iPhone layout (milestone 8) waits for this round.

## Tests and on-device checks

Run `node --test test/` before every commit. The tests cover `js/model.js` and the sync protocol over the test transport:

- ids and the `t` clock; drawing order `(t, id)`
- merge: union of strokes, tombstones winning over older strokes, newer `t` winning for `erase`, `restore`, `move` and `recolor`
- the same message applied twice or out of order gives the same page
- 2, 3 and 4 instances drawing, erasing and undoing while apart, then reconnecting, end up identical
- undo and redo for every action in the sync doc's table, own actions only
- colour flipping: black flips in dark mode, mid colours stay, opacity is kept
- QR code format round-trip (numeric codes), QR size, and rejection of other text
- relay messages: encrypt with one secret, fail to decrypt with another
- the offline copy lists every file `index.html` loads, and the manifest's icons exist
- input smoothing: a fast pen is averaged over its window, a finger is unchanged, pressure follows time however often points come, and points sharing a timestamp are spaced one sample apart
- the ink at the pen has nearly its final width while it is being written, and isn't drawn on past a pen about to lift
- scribble to erase: rough zigzags and loops over a word, and what must stay ink (writing on, shading, graphs, making a line bolder, older ink)
- the mesh over a fake relay: 2 and 4 devices link to everyone, a fifth hears the page is full, dropped and one-sided links come back, `bye` stops retries, retries stop after the last step

Some behaviour only shows on real devices. Before calling milestones 3, 6, 7 and 8 done, check:

- [ ] Pencil pressure and palm rejection in Apple Pencil only mode
- [ ] Finger mode: one finger draws, two scroll, two-finger tap undoes
- [ ] The iOS colour picker opens from the selected slot and its opacity is kept
- [ ] Light and dark: black ink shows near-white in dark mode
- [ ] Two iPads pair by QR; four devices join with one scan each
- [ ] Lock an iPad for a minute and wake it: it rejoins and catches up
- [ ] Airplane mode on one device: it keeps drawing; it merges after reconnecting
- [ ] A guest Wi-Fi that blocks devices shows the "Couldn't connect" message
- [ ] Added to the Home Screen, with Airplane mode on: the app opens, pages show, drawing works
- [ ] The same on a Wi-Fi with no internet behind it: it opens within about 3 s
- [ ] After a new deploy, the second visit shows the new version
- [ ] Desktop: every toolbar button, panel and menu works with Tab, arrow keys, Enter and Escape
- [ ] Apple Pencil lines are as smooth as finger lines, and the tip keeps up without overshooting turns
- [ ] While selecting, moving a selection or adding space, another finger scrolls, and a resting palm doesn't
- [ ] Pinching and scrolling stay under the fingers, with a palm resting and right after writing
- [ ] The bin on an iPad: rest a finger or the Pencil on a page, drag it in, put it back; scrolling Home never picks a page up
- [ ] The page's QR code comes into focus and a second device joins with one scan, on a network that reaches ntfy.sh
- [ ] Small or cramped writing never sets off scribble to erase
- [ ] Copy in one Safari tab, paste in another (and after a reload)

## Deploy

GitHub Pages serves the site over HTTPS, which the camera, Web Crypto, wake lock and WebRTC need. Use the same Actions setup as the Play Online project:

1. `.github/workflows/pages.yml` runs on every push to `main` (and by hand).
2. It checks out the repo, sets up Node 22 with `actions/setup-node@v4`, and runs `node --test test/`.
3. It copies `index.html`, `css/`, `js/`, `vendor/`, `icons/`, `manifest.webmanifest` and a `.nojekyll` file into `_site`, adding a `?v=<commit sha>` version to every script and stylesheet link so iPads don't keep stale copies, and copies `sw.js` with its `VERSION` set to the commit sha (a new sha means a new offline copy, and the old one is dropped).
4. It publishes with `actions/configure-pages@v5`, `actions/upload-pages-artifact@v3` and `actions/deploy-pages@v4`.

Locally, `tools/server start` in the repo, and `tools/server stop` when done; `tools/server` alone says whether it is running. It runs `tools/serve.py` in the background (not `python3 -m http.server`: browsers then mix old and new scripts, and an iPad lost strokes that way), and prints the addresses: `http://localhost:8000` on the Mac. No build step; reload after a change. Pages are kept per address, so the ones on the Pages site don't show there (Export and Import carry them over). Pairing between devices needs HTTPS, so test it on the Pages site or the https address below.

**Testing the Pencil needs https:** `https://<computer name>.local:8443`, served by the same `tools/serve.py`. Over plain http Safari withholds `getCoalescedEvents`, the strokes get about one sample a frame, and quick circles turn into polygons (Dec 28, 2026). `sh tools/cert.sh` makes the certificate, once, in `private/https/`; send `ca.crt` to the iPad by AirDrop, install it (Settings → General → VPN & Device Management), then switch it on (Settings → General → About → Certificate Trust Settings). It lasts 820 days.

**Before a local test on the iPad.** The owner starts and stops the server by hand (since Dec 29, 2026); Claude does it only when asked.

1. `tools/server start` (it says so if it is already running). With no server, an iPad goes on showing the page it already has open, which looks like the change didn't work.
2. Check that it gives out the current code at the address the iPad uses: `curl -s --cacert private/https/ca.crt https://<computer name>.local:8443/js/model.js | cmp - js/model.js` prints nothing. (`scutil --get LocalHostName` gives the name.) Over https the iPad keeps an offline copy, so with the server off it opens an older version without saying so.
3. Reload on the iPad: an open page keeps its old code until then. The GitHub Pages site and its Home Screen app have only what was pushed.

## Decisions and questions

These were decided on purpose; keep them unless the owner changes them:

- The ink is the only colour; the interface is greyscale, with red only for destructive actions. No badges or counts.
- Three toolbar buttons: Page menu, Pen, Eraser. Settings open on a second tap of the selected item.
- Finger drawing is the default everywhere; the choice is saved per device.
- A pen is colour, width and pressure on or off. No pen types and no pencil texture.
- Exactly 3 pens, 6 colours and 3 sizes for each (since Dec 28, 2026), and at most 4 devices per page.
- No server of our own. The relay carries only encrypted handshakes and must stay swappable; QR pairing stays as the fallback.
- No frameworks or runtime npm packages.

Ask the owner instead of guessing on:

- [x] Which public relay to use: ntfy.sh (Dec 4, 2026)
- [ ] How to scale a migrated Paper drawing
- [ ] Whether a page can stop being shared (rotating its secret)
- [ ] The iPhone layout, which has no design board yet (postponed, Dec 7, 2026)
