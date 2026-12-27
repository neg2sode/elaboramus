# Elaboramus: product and design spec

Dec 4, 2026 · updated Dec 22, 2026

## What it is and the rules

Elaboramus is a focused drawing app for iPad (also iPhone and desktop browsers) where up to 4 people in the same room draw on the same page. It is one static web page on GitHub Pages: no accounts and no server of its own. Devices connect directly over WebRTC; `sync-and-storage.md` covers sync and storage.

The name is Latin for "we work it out".

**Design rules**

1. **The ink is the only colour.** Everything around the drawing is greyscale: toolbars, panels, selection, status, avatars. Selected and "on" states are shown by lightness alone (brighter white in dark mode, near-black in light mode), never by a hue.
2. **Red is the one exception**, used only for destructive actions: Delete selection, Empty bin, Stop sharing.
3. **Nothing distracts from the drawing.** No notification badges or counts; status is a quiet grey dot. The page background is a flat colour with no ruling, grid or dots.
4. **Fewer buttons.** The drawing toolbar has three buttons. Settings sit behind a second tap on the thing already selected ("tap to choose, tap again to adjust").
5. **Follow the system.** Light and dark follow the device setting. Native controls are used where Safari offers them: the iOS colour picker, switches, sliders.

## Visual tokens

These are the exact values used on the design canvas. Light and dark follow `prefers-color-scheme`.

| Token | Light | Dark | Used for |
| --- | --- | --- | --- |
| `page` | `#f7f7f7` | `#1a1a1a` | The drawing page |
| `raised` | `#fcfcfc` | `#212121` | Toolbar, panels, menus, cards |
| `sunken` | `#f0f0f0` | `#141414` | Home grid background |
| `text` | `#1d1d1f` | `#f2f2f2` | Main text, selection rings |
| `sub` | `#636366` | `#a1a1a6` | Secondary text |
| `icon` | `#3a3a3c` | `#d8d8dc` | Toolbar icons |
| `active` | `#e9e9e9` | `#2e2e2e` | Pressed toolbar button |
| `line` | `rgba(0,0,0,.08)` | `rgba(255,255,255,.10)` | Borders, dividers |
| `line2` | `rgba(0,0,0,.18)` | `rgba(255,255,255,.22)` | Stronger outlines, dashed slots |
| `accent` | `#949494` | `#bfbfbf` | Status dots (someone connected, Live) |
| `switchOn` | `#1d1d1f` | `#ffffff` | Switches that are on |
| `avatar` | `#e5e5ea` | `#3a3a3c` | People circles, partner name tag |
| `danger` | `#c0392b` | `#ff7a6b` | Destructive actions only |

The bin's can has its own greys (`--can-top`, `--can-bottom`, `--can-rim`, `--can-in`, `--can-in2`, `--can-shade` in `css/app.css`), lighter in light mode.

**Type:** the system font (`-apple-system, system-ui, sans-serif`). Sizes: app title 28/650, panel title 17/650, body 14–15, labels 13, captions 12. No other fonts.

**Shape:** toolbar radius 16, buttons 44 × 44 with radius 12, menus radius 18, pen panel radius 28, cards radius 14. One soft shadow for floating surfaces: `0 12px 40px rgba(0,0,0,.14)`; toolbar `0 2px 12px rgba(0,0,0,.06)`.

**Touch targets:** at least 44 × 44 px everywhere.

## Screens

Each screen has a matching board in `design/` (one HTML file each; read the markup for exact layout, sizes and colours, and ignore the `x-dc`, `sc-if`, `sc-for` and `data-props` wrapper, which belongs to the design tool).

| Screen | Board | What it holds |
| --- | --- | --- |
| Home | `Main.dc.html`, `HomeDark.dc.html` | Title, page count, Join and Import buttons; a 4-column grid that starts with a dashed New page card, then page cards, newest first (thumbnail, name, last edited; the board's Live tag is not built), and the bin in the bottom-right corner |
| Page | `Page.dc.html` | The drawing, edge to edge, and one floating toolbar in a corner (the board shows it at the top right; it starts at the top left) |
| Pen panel | `PageDark.dc.html` | Opens under the toolbar on a second tap of the pen |
| Page menu | `PageShare.dc.html` | Opens from the first toolbar button |
| Finger tap menu | `PageMenu.dc.html` | Apple Pencil only mode: a one-finger tap on the page |
| Lasso selection | `PageSelect.dc.html` | A dashed grey loop and an action menu |
| Pairing fallback | `Pair.dc.html`, `Scan.dc.html` | Two-scan pairing, used only when the relay can't be reached |

`HomeDark`, `PageDark` and `PageShare` are thin wrappers that show `Main` or `Page` in another state (dark mode, pen panel open, page menu open).

**Toolbar** (three buttons, left to right):

1. **Page menu.** A grid icon. Shows a 6 px `accent` dot in its top-right corner while anyone else is connected (no count). Opens the page menu.
2. **Pen.** A pen icon with a short bar in the active pen's colour. Tap to switch to the pen; tap again while it's selected to open the pen panel.
3. **Eraser.** One tap to switch; tap again for its settings: **Stroke** (removes whole strokes it touches, the default) or **Area** (removes only the ink under it, in three sizes, with a ring showing where it erases). The Pencil's eraser end always removes whole strokes.

**Where it sits.** At the top left to start with, so the other hand can switch tools for a right-handed person. Drag it by any part, or flick it, and it goes to the nearest of the four corners, remembered per device; Shift and an arrow key move it from the keyboard. The menu and panels open away from the edge.

The toolbar stays as it is while drawing: no dimming or fading (owner, Dec 4, 2026).

**Pen panel** (left to right, by how often each part is used):

- **Width and pressure:** four width presets (fine, medium, bold, broad). Tap the selected preset again for a slider to fine-tune. A Pressure switch below.
- **Colours:** a 3 × 2 grid of colour slots. The selected slot has a ring and a small pencil badge.
- **Pens:** always 3, drawn as pen shapes (a pointed nib when pressure is on, a flat tip when off); the selected one is raised.
- **Footer:** "Draw with: Finger | Apple Pencil only", followed by the current mode's scrolling ("Two fingers scroll" / "One finger scrolls"; kept by the owner, Dec 7, 2026, because it states the mode rather than instructing). Standing hint text is kept rare: controls explain themselves, and most hints are one-time or a short toast. This is a preference, not a rule (owner, Dec 22, 2026); the bin keeps a short one.

**Page menu:**

- **Leave** (back to Home): a wide button at the top, in the same type and style as Home's buttons. In user interviews people didn't find the old All pages row
- While anyone is connected: "Drawing together · 2 of 4" and the people, a grey circle with an initial and a name per person, You first. Tap You to change the name others see (per device; the device type until then)
- **The page's QR code**, with the 6 digits and Copy link, made as the menu opens. Until the invitation is on the relay, it is faint and out of focus in its place, too soft to scan, then comes into focus: a code that can be read always works. Sending waits 0.3 s, so opening the menu just to leave shares nothing. The menu stays open as people join, until the page is full. The code lasts 10 minutes. After Stop sharing, a Draw together button, a twin of Leave, takes its place, so only a tap shares that page again. If the relay fails once, the menu shows only that button from then on (no message, no loading), until a tap on it gets through; a tap that doesn't opens the pairing fallback
- Name this page (plain grey text; tap to type, empty it to remove the name), Export… (PNG, PDF, JSON), Stop sharing (red, with a confirmation; shown while someone else is connected, or has been and would reconnect by themselves)

Select, Paste and Add space are not here: they belong where you point (Fingers, below).

There is no Delete here: pages go to the bin only from Home. Scan a code is only on Home, under Join.

**Names.** A page has no name unless someone gives it one, and "Untitled" is never shown: people know a page by what is on it, and write titles by hand. A name shows on the Home card, in the bin, in the browser tab and on exported files (otherwise the date and time).

The toolbar has no undo, redo or clear buttons: undo is the two-finger tap, ⌘Z, or the system undo workaround; clearing is Select all + Delete (milestone 4).

**Home** (finished for this round, Dec 22, 2026). The design boards show an earlier version: they have a New page button at the top right and no bin.

- **Title:** "Elaboramus Whiteboard" in light, "Elaboramus Blackboard" in dark, on Home and in its tab (a page's tab keeps the page's name). When the app opens on Home, the second word is written in with a marker or a chalk; when the look changes, a felt eraser wipes it off first. Just set with Reduce Motion.
- **Loading.** "Elaboramus", large and faint in the middle, fills to full strength from left to right as the app's files arrive. On Home it then shrinks into its place in the title, over Home, and the second word is written. A link straight to a page has no title to go to: the name fades out, and shows only if loading takes over 0.4 s. With Reduce Motion it fills but doesn't move. `playLoad()` in the browser's console plays it again (`playLoad(20)` for a 20-second load). It is inline, with an empty 64 px SVG, and placed before the stylesheet link in `index.html`: Safari otherwise shows blank white, in dark too, until every file has loaded.
- **Header:** the title, the page count (pages in the bin don't count), Join and Import (`.elaboramus.json` files).
- **Grid:** 4 columns, 3 below 1000 px, 2 below 720 px. The dashed New page card is always first, then the pages, last edited first. It is the only New page button.
- **Thumbnails** show the view the page was left at, not the top of the page.
- **Zooming.** Opening a page, its card's thumbnail grows to where the page will show and sharpens on the way; a new page grows out of the New page card. Home stays behind, dimmed, until the zoom ends (0.42 s); the page already takes ink meanwhile. Leaving a page, a still of it shrinks into its card. No zooms with Reduce Motion.

**The bin** (`js/bin.js`) stands in Home's bottom-right corner, a plain grey can.

- **In:** carry a page over it and let go. Nothing is asked, because nothing is lost yet. A mouse picks a card up as it moves; a finger or Pencil rests on it for 0.3 s or swipes sideways (up and down scrolls). Over the bin the page shrinks around the finger. On a keyboard, Delete on a focused card.
- **Inside:** the last three pages stick out of the top. Pressing the bin opens a panel above it, newest first; pressing a page puts it back. With a mouse, a round return arrow floats over the page under the pointer (or the one with keyboard focus); on touch there is no arrow. Beside the title, in small grey text: "Tap one to put it back" ("Click one…" with a mouse).
- **Gone:** Empty bin… turns into the question in the same place ("All 3, gone for good?", Keep / Empty bin). It never empties itself.
- A page in the bin doesn't open from a link. Joining or importing it takes it out. Another tab that has it open returns to Home.

**Partner presence:** while someone draws, a small grey name tag (`raised` background, `sub` text) follows their pen tip and fades about 1 s after they lift it.

**Pairing fallback screens:** a centred card with a large QR code, two numbered steps and Copy link / Scan their code; then a full-screen camera with corner brackets and "Point at the code on the other device". Pairing copy says "device", not "iPad" (owner, Dec 7, 2026). Shown only when the relay is unreachable.

## Pens and colours

A pen is only a colour, a width and pressure on or off. There are no pen types: a pen with pressure off is a monoline. Each device keeps its own pens and colour slots; they are not shared with others.

| Setting | Values | Default |
| --- | --- | --- |
| Pens | Always 3 | Pen 1: ink, medium, pressure on. Pen 2: orange at 55% opacity, broad, pressure off. Pen 3: blue, fine, pressure on |
| Width presets (page units) | Fine 1.2 · Medium 2.2 · Bold 4.5 · Broad 9; slider 0.8 to 14 | Medium |
| Colour slots | 6, each any colour with opacity | Ink `#1d1d1f`, blue `#2554c7`, green `#2f8f4e`, yellow `#b8891a`, red `#c93a2e`, orange `#c26a12` at 55% |
| Draw with | Finger · Apple Pencil only | Finger |

**Changing a colour slot.** Tap a slot to use it. Tap the selected slot again to open the iOS colour picker for that slot. It is an `<input type="color" alpha colorspace="display-p3">`, so the picker includes an Opacity slider. The picked colour replaces the slot and becomes the active pen's colour. Only the selected slot is a colour input (the others are plain buttons), because iOS Safari does not open the picker from script.

**Colours in light and dark.** A stroke keeps the colour it was drawn with. When a stroke would be hard to see on the viewer's page colour (contrast below 3:1), and it is clearly on the page's side of the lightness scale (OKLCH L below 0.45 on a dark page, above 0.7 on a light one), it is drawn with its lightness flipped in OKLCH (L becomes 1 − L), keeping hue, chroma and opacity. (The lightness condition was added in milestone 3 so the default yellow, at 2.96:1 on the light page, keeps its designed look.) Black ink therefore shows near-white in dark mode, while mid blues and oranges stay as they are. Thumbnails follow the same rule. The swatches in the pen panel show the colour as it will appear in the current mode.

## Input and gestures

Pointer Events tell input apart: `pointerType` is `"pen"` for Apple Pencil, `"touch"` for a finger and `"mouse"` for a mouse or trackpad. The Pencil and the mouse always draw with the selected tool. What a finger does depends on the Draw with setting, saved per device.

**Pressure** (pens with Pressure on): the Apple Pencil's own; on a Mac with a Force Touch trackpad in Safari, the click force (`webkitForce`), a plain click drawing a little lighter than the Pencil's middle and a force click firm. Force clicks don't open Look Up on the page. Fingers and other mice draw at an even width.

| Finger | Finger mode (default) | Apple Pencil only mode |
| --- | --- | --- |
| One-finger drag | Draws | Scrolls |
| Two-finger drag | Scrolls | Scrolls |
| Two-finger tap | Undo | Undo |
| One-finger tap | Draws a dot | Opens the finger tap menu (Select, Select all, Paste, Add space) |
| Hold still | Opens the same menu there (0.5 s) | Lasso |
| Long-press, then drag | Draws | Lasso |
| Two-finger pinch | Zooms (1× to 6×) | Zooms (1× to 6×) |
| Three-finger swipe left / right | System undo / redo, if the workaround holds | Same |

- **Selecting in Finger mode:** hold a finger still, then Select; the next drag is a lasso. A one-time toast says so after a few strokes. With a mouse, a right-click opens the same menu.
- **Scrolling while selecting:** while a finger or the Pencil draws a lasso, moves a selection or adds space, another finger scrolls the page (two more zoom), in either mode. The lasso or the moved writing stays with the pointer that has it, also when that is held still. Both movements are taken together once per frame, and the lasso's line is steadied over 0.1 s to either side (`steady` in `js/model.js`). With the Pencil, the finger must land further than the palm distance away.
- **After a lasso:** a menu offers Copy, Duplicate, Colour (the six colour slots) and Delete (red). The loop closes in on the writing in a third of a second, its edge moving evenly, flowing into dents and parting where there are several clusters (`morph` in `js/model.js`), and becomes a moving dashed outline around each cluster (words on a line and lines of a paragraph share one); dragging any of them moves everything selected, and a tap outside them ends the selection. Pasted and duplicated ink is outlined the same way. The dashes stand still with Reduce Motion. No hint line under the selection. Select and Add space show a short toast when chosen ("Draw a loop to select", "Drag down to add space").
- **Keyboard:** ⌘A select all, ⌘C copy, ⌘X cut, ⌘V paste, ⌘D duplicate, Delete removes the selection, Esc ends it.
- **First Apple Pencil seen:** show a one-time prompt, "Apple Pencil detected. Use it for drawing and fingers for scrolling?" with Switch and Not now.
- **Palm rejection:** a touch is ignored when it starts within 350 CSS px of the Pencil while the Pencil is down or hovering, or within 0.5 s after; a finger of the other hand, further away, still scrolls at once. A two-finger tap still counts beside a Pencil that only hovers (it must be brief, 0.25 s). A finger stroke that the Pencil interrupts is dropped. Safari's own pinch events are ignored whenever any finger is down, so ignored palms can't move the page either.
- **No lost strokes:** a Pencil stroke outside a selection ends it and draws (a tap only ends it); one begun while a page is still opening is held and drawn once it is open; one the system cancels is kept, unless it began within 30 CSS px of the screen's edge; toasts don't catch touches. Where Safari sends no pointer event for a Pencil touch, its touch events draw the stroke (`?debug` counts these as "strays"). Pointers whose lift never came are let go when no touch is left, or the app is hidden.
- **The first touch after writing:** a finger refused as a palm because it landed just after a stroke starts to scroll once the Pencil has been away for 0.5 s and the finger travels 24 px. The hidden scroller catches up only after the glass has been clear for 0.25 s, never as a touch lands. `?debug` lists what became of each touch.
- **Bottom edge:** a finger that lands in the lowest 20 CSS px never scrolls: it is swiping the app away (owner, Dec 26, 2026). In Finger mode it still draws.
- **Two-finger tap:** both fingers land within 0.25 s, move less than 10 CSS px and lift within 0.5 s, timed by the events themselves. Quick taps may overlap: the next can land before the last finger is up.
- **Undo** covers only this device's own actions (see the sync doc). A step that would change nothing on the page is passed over. **Undo never changes ink out of sight** (owner, Dec 26, 2026): when the next step is off screen, an arrow at the edge points to it; undoing again, or tapping the arrow, scrolls there and undoes it. The arrow goes away after 5 s, or on the next stroke. Redo does the same. A one-time hint, "Tap with two fingers to undo", shows when someone picks the eraser within 15 s of drawing.
- **System undo workaround:** keep a hidden text field focused with `inputmode="none"`, make one invisible edit in it per drawing action so the system undo stack has entries, and handle `beforeinput` events with `inputType` `historyUndo` / `historyRedo` by cancelling them and running Elaboramus's own undo or redo. Fragile: build it last, behind a flag. (Built in milestone 3: add `?sysundo` to the address to turn it on, e.g. `https://<site>/?sysundo#/`.)
- **Keyboard (iPad keyboard or desktop):** ⌘Z / Ctrl+Z undo, ⇧⌘Z / Ctrl+Y redo, P pen, E eraser, 1–3 pens, ⌘+ / ⌘− / ⌘0 zoom.
- **Apple Pencil double-tap and squeeze** are not available to web pages, so they do nothing.

**Scribble to erase** takes back what was just written (owner, Dec 26, 2026). With a pen, a very fast zigzag or loops over ink (four swings or more, however rough, at 0.55 CSS px per ms or more: about 105 mm a second on an iPad, faster than anyone writes, so joined-up words like "the" stay) erase the strokes they cross when the pen lifts, and go with them; while drawing, what would go shows faint, and so does the zigzag; one undo brings the ink back. It reaches only the last minute of this device's own writing, counted back from the latest stroke still on the page: a pause doesn't use it up, and older or other people's ink can't go. It stays ink when it crosses nothing recent, stops at an outline (shading), runs along an axis, lies over earlier shading, or is drawn with a see-through pen (highlighting). After an undo, one of the same size and place stays ink for a minute. A stroke goes whole or not at all, so joined-up writing can't be taken back a few letters at a time. The rules are `scribbled` in `js/model.js` and `justWritten` in `js/page.js`.

**How drawing feels** (core drawing work, Dec 7, 2026):

- **Smoothing.** Smooth first, then true to the pen (owner, Dec 26, 2026: the smoothness of the mean below is the standard, only to be improved on). Each point is read off the raw samples up to 28 ms to either side of it for the Pencil (36 ms for fingers and mice), near ones counting most: the middle of a parabola fitted to them. The mean of the last 20 ms was used before; it is calm but lies inside every bend, so fast letters came out smaller and rounder than written. A parabola over 24 ms with all samples counting the same was tried for an hour: true to the letters, but it trembled up to twice as much, and the owner felt it. The test "trace: never less smooth …" holds the line to the old mean's calm. Safari gives the Pencil 480 samples a second that follow straight lines between positions changing about 120 times a second; the 28 ms take in several of those. Where parabola and mean differ by about 0.1 CSS px or less, the point goes to the mean. A point settles 28 ms after its sample; until then it is drawn from the samples there are, and not kept. The line drawn through a stroke's points cuts their corners by a quarter, so each point is moved outwards by as much (`trace` in `js/model.js`); saved strokes and their format are unchanged. Pressure is smoothed over time (15 ms time constant), then averaged over the same samples as the position. Points sharing a timestamp, as Safari can batch them, are spread evenly over the time since the batch before. Kept points are at least 1 CSS px apart, and a stroke ends exactly where the pen lifted, reaching it along the last few smoothed points. Like a real nib, the width changes only as the pen travels: its edge widens by at most 0.1 of the distance moved and narrows by at most 0.25 (pens under about 8.5 units wide change as slowly as one that wide, in screen distance, since the slowing before a lift is about 10 px of hand travel whatever the pen), so pressing harder while slowing or turning no longer swells into a blot. When the pen lifts, the last 16 CSS px of the stroke (at most its second half) may narrow but never widen, so a stroke ends without a fat tail. With `?debug` in the address, a line at the bottom left shows the samples per second the browser delivers while drawing, and each raw sample is drawn as a dot (red where it repeats the one before).
- **Latency.** The newest piece of a stroke is drawn at once, along the last smoothed samples to the pen's latest position, then a short prediction: the browser's (`getPredictedEvents`) where offered, otherwise our own, which continues along the pen's current speed and turning rate (so a fast circle keeps curving instead of shooting off along a straight line), 24 ms (at most 40 px, and less on a tight curve) for the Pencil and 14 ms (28 px) for fingers and mice. The prediction is redrawn on every move and never saved, so a wrong guess lasts one frame. With a panel or menu open, a finger or mouse tap on the page only closes it; the Apple Pencil closes it and draws.
- **Panning and zooming.** They settle once per frame, after every finger has moved. A pan starts after 10 px of travel and then catches up with the fingers; two fingers pan without zooming until their spread changes by 6% and at least 12 px, and zooming then starts from there, without a jump. Most scroll frames only move the page canvas with a CSS transform (the uncovered edge shows the paper colour); every 4 frames, or after 128 CSS px, the canvas shifts its pixels and clears the strip that came into view, and that ink is drawn over the next frames, at most 3 ms a frame. A full page scrolls at a steady pace; ink at the leading edge of a scroll comes in a few frames late. A finished stroke is drawn on top of the page instead of redrawing the window. (Safari draws pages at most 60 times a second, even on ProMotion, so the page's own scrolling can't reach 120.)

## Page width, devices and accessibility

**Page width.** Every page is `PAGE_W = 1000` page units wide and grows downward without limit. The view scales the page to the window's width, so resizing a window rescales the ink instead of cropping or moving it. On windows wider than 1400 CSS px the page stops growing and is centred; the margins are the same `page` colour, so nothing shows. **Zoom** (added by the owner, Dec 4, 2026): pinch with two fingers to zoom from 1× (the page fits the window, as above) to 6×, around the point between the fingers; while zoomed in, the page also scrolls sideways. Finger scrolling has momentum. On a desktop, trackpad pinch or Ctrl/⌘ + wheel zooms, and ⌘+ / ⌘− / ⌘0 zoom in, out and back to fit. Zoom is per device, saved with the page's scroll position, and never changes the ink.

| Device | Notes |
| --- | --- |
| iPad with Apple Pencil | The main target. Suggest Apple Pencil only mode once a Pencil is seen |
| iPad without Pencil | Finger mode (the default) |
| iPhone | Same page, scaled to the narrow width. Same three-button toolbar; panels become sheets from the bottom. Not yet designed |
| Mac or PC browser | Mouse or trackpad draws; keyboard shortcuts; panels as on iPad |
| Home Screen app | Full screen, no tabs, opens offline. In iPad and iPhone Safari, a one-time toast suggests adding it, the first time someone returns to Home from a page with ink, because Safari may clear site storage after 7 days without a visit otherwise |

**Accessibility.** Every control is a real `button`, `a`, `input` or `label`, and icon-only buttons have an `aria-label` ("Page menu, 2 people drawing", "Pen. Tap again for pen settings"). Text meets 4.5:1 contrast. Selected states also set `aria-pressed`, `aria-checked` or `aria-expanded`. Arrow keys (and Home / End) move within radio groups and menus; a panel or menu opened from the keyboard takes focus, and Escape closes it and gives focus back to its button. On Home, Delete on a focused page card puts it in the bin and focus moves to the next card; Escape drops a page being carried, steps back from the Empty bin question (which starts on Keep), then closes the bin. Focus outlines show on every control. Reduced motion turns off transitions. The canvas is labelled with the page name.

**Copy.** Plain and short, in sentence case: "Draw together", "Scan to join this page", "Couldn't connect. Use the same Wi-Fi, or a phone hotspot.", "To keep your pages safe and open them offline, add Elaboramus to your Home Screen from the Share menu.
