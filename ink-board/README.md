# Ink board

An inline handwriting board for web pages. You put it inside any element. On iPad it works with Apple Pencil or a finger; on Mac, with a trackpad or mouse. Strokes are saved in the browser (IndexedDB) under a board id and come back when the page opens again.

- No dependencies, no build step, no server: four ES module files.
- The writing feel comes from the Elaboramus engine (`../js/`): input smoothing, tip prediction, pressure that changes only as the pen travels, palm rejection near the Pencil, and translucent ink that never darkens where it overlaps.
- Demo: `demo.html` (deployed at `/ink-board/demo.html` on the Pages site).

## Contents

- [Quick start](#quick-start)
- [Files](#files)
- [Options](#options)
- [Methods and properties](#methods-and-properties)
- [Events](#events)
- [Using it](#using-it)
- [Toolbar](#toolbar)
- [Saving](#saving)
- [Export format](#export-format)
- [Theming](#theming)
- [Browsers and limits](#browsers-and-limits)
- [Tests](#tests)
- [How it relates to Elaboramus](#how-it-relates-to-elaboramus)

## Quick start

```html
<div id="notes" style="height: 420px"></div>

<script type="module">
  import { createBoard } from './ink-board/ink-board.js';

  const board = createBoard(document.getElementById('notes'), {
    id: 'plan-2026-12-14',          // strokes are saved under this id
  });

  board.on('change', e => console.log('changed by', e.source));
</script>
```

The board fills its element: it is positioned `absolute` with `inset: 0`, and the element is made `position: relative` if it is static. Give the element a height. The board's writing area is as wide as the element and grows downward as people write; it scrolls inside the element.

A planner usually makes one board per day or per plan item, each with its own id. Call `destroy()` when that part of the page goes away. Strokes stay saved; `destroy()` only removes the board from the page.

## Files

| File | What it holds |
| --- | --- |
| `ink-board.js` | `createBoard`, `deleteBoard`, `listBoards`: the board's DOM, view, renderer, input, toolbar and API |
| `core.js` | Pure functions with no DOM: ids and the t clock, smoothing, pressure, prediction, stroke outline, hit test, area eraser, merge, undo pairs, colours, export format |
| `store.js` | IndexedDB storage |
| `demo.html` | A two-day planner page for trying the board |
| `package.json` | Marks the folder as ES modules (`"type": "module"`), so Node can test `core.js` |

Copy the folder as it is and import `ink-board.js`. The files import each other by relative path.

## Options

`createBoard(element, options)`

| Option | Default | Meaning |
| --- | --- | --- |
| `id` | required | Board id: 1–200 characters of letters, digits and `. : @ / _ -`. Boards with the same id share their strokes |
| `toolbar` | `true` | Show the built-in toolbar. With `false`, drive the board through the API and draw your own controls |
| `input` | `'auto'` | What one finger does on a touch screen: `'finger'` draws; `'pencil'` scrolls (only the Pencil draws); `'auto'` draws until an Apple Pencil is first seen, then scrolls. The switch is remembered in this browser |
| `storage` | `true` | Save strokes, undo history and tool settings in IndexedDB. With `false`, nothing is kept; use `exportJSON` / `importJSON` to keep the board elsewhere |
| `pageWidth` | `1000` | How many board units span the board's width. Stroke widths are in these units, so a smaller number makes ink thicker on screen. Keep it fixed for a board: changing it later rescales the saved ink |
| `pens` | 3 defaults | Up to 3 pens, `[{ color, width, pressure }]`. When given, pens are not saved or restored, so the planner owns them |
| `theme` | `'auto'` | `'light'`, `'dark'`, or follow the system |
| `paper` | from CSS | Paper colour, any CSS colour. It overrides `--ib-paper` (see [Theming](#theming)) |
| `label` | `'Writing board'` | Accessible name of the board |

Default pens: ink `#1d1d1fff`, medium (2.2), pressure on · orange `#c26a128c` (55%), broad (9), pressure off · blue `#2554c7ff`, fine (1.2), pressure on.

## Methods and properties

| Member | Returns | Meaning |
| --- | --- | --- |
| `ready` | Promise | Resolves once the saved strokes are loaded and shown |
| `id` | string | The board id |
| `element` | Element | The board's root element (inside your element) |
| `on(type, fn)` | function | Listen to an event; call the returned function to stop |
| `tool` | `'pen'` \| `'eraser'` | Current tool |
| `setTool(tool)` | | Choose the pen or the eraser |
| `pens` | array | Copies of the 3 pens, `{ color, width, pressure }` |
| `pen` | number | Index of the current pen (0–2) |
| `selectPen(i)` | | Choose pen `i` (also selects the pen tool) |
| `setPen(patch, i?)` | | Change the current pen (or pen `i`): `{ color, width, pressure }`. Colour is `#rgb`, `#rrggbb` or `#rrggbbaa` (opacity included). Width is in board units: Fine 1.2, Medium 2.2, Bold 4.5, Broad 9 |
| `eraser` | object | `{ mode: 'stroke' \| 'area', size: 0 \| 1 \| 2 }` |
| `setEraser(patch)` | | `stroke` removes whole strokes; `area` removes only the ink under it, at size Small, Medium or Large (6, 14, 28 px radius). Also selects the eraser |
| `input` | `'finger'` \| `'pencil'` | What one finger does right now |
| `setInput(mode)` | | `'finger'`, `'pencil'` or `'auto'`, for this board, now |
| `undo()` / `redo()` | boolean | Undo or redo this board's last action; `false` when there is nothing to do or a stroke is being drawn |
| `canUndo` / `canRedo` | boolean | |
| `clear()` | | Erase every stroke, as one undoable action |
| `isEmpty` | boolean | No strokes |
| `exportJSON()` | object | The board as JSON (see [Export format](#export-format)) |
| `importJSON(data)` | Promise&lt;number&gt; | Merge an export (object or JSON text) into the board, by stroke id. It resolves to the number of strokes added or erased. It is not undoable, and it throws on a file that isn't an export |
| `exportPNG({ scale, background })` | Promise&lt;Blob&gt; | PNG from the top of the board to the bottom of the ink. `scale` is pixels per board unit (default 2, so 2000 px wide); `background: false` makes it transparent. It uses the current light or dark look |
| `getView()` / `setView(v)` | `{ x, y, zoom }` | Scroll position in board units and zoom (1–6). Saved with the board |
| `refresh()` | | Read the theme and size again (after changing CSS variables, say) |
| `flush()` | Promise | Save now (strokes, the board record, undo history) |
| `destroy()` | Promise | Finish any stroke in progress, save, and remove the board and its listeners |

Module functions:

| Function | Meaning |
| --- | --- |
| `deleteBoard(id)` | Delete a saved board (strokes, tombstones, undo history) from this browser. A board open with that id keeps what it shows until it reloads |
| `listBoards()` | Ids of the boards saved in this browser |

## Events

| Event | Detail | When |
| --- | --- | --- |
| `ready` | `{}` | The saved strokes are loaded |
| `change` | `{ source }` | The strokes changed. `source` is `'draw'`, `'erase'`, `'undo'`, `'redo'`, `'clear'`, `'import'`, or `'remote'` (another tab or board with the same id) |
| `tool` | `{ tool, pen }` | The tool, pen or eraser settings changed |
| `pencil` | `{}` | An Apple Pencil was seen for the first time on this board |

## Using it

**Apple Pencil, mouse and trackpad** always use the current tool. A Pencil's eraser end, or a mouse's eraser button, always erases whole strokes.

**Fingers** (touch screens):

| Gesture | Finger mode | Pencil mode |
| --- | --- | --- |
| One-finger drag | Draws | Scrolls, with momentum |
| Two-finger drag | Scrolls | Scrolls |
| Pinch | Zooms 1× to 6× | Zooms 1× to 6× |
| Two-finger tap | Undo | Undo |

- **Palm rejection.** A touch is ignored if it starts within 350 px of the Pencil while the Pencil is down or hovering, or within 0.5 s after. A finger of the other hand, further away, still scrolls.
- **A resting palm doesn't move the board.** Panning starts after the fingers travel 10 px, and zooming after their spread changes by 6%.
- **A finger stroke becomes a gesture.** If a second finger lands within 180 ms (or 18 px) of the first, the first finger's stroke is dropped and the two fingers scroll, zoom or undo.

**Mac:**

- **Scrolling.** The trackpad or wheel scrolls the board. At the board's top or bottom, the page scrolls instead.
- **Zooming.** Pinch on the trackpad (Safari), or ⌘/Ctrl + wheel.
- **Pressure.** In Safari, Force Touch click pressure is pen pressure: a plain click draws a little lighter than a Pencil's middle, and a force click draws firm.

**Keyboard** (while the board has focus; clicking or drawing on it gives it focus):

| Keys | Action |
| --- | --- |
| ⌘Z / Ctrl+Z | Undo |
| ⇧⌘Z, ⌘Y / Ctrl+Y | Redo |
| P · E · 1 2 3 | Pen · eraser · pen 1, 2, 3 |
| ⌘+ · ⌘− · ⌘0 | Zoom in, zoom out, back to 1× |
| Esc | Close an open panel |

**How the ink is drawn:**

- **Smoothing.** A point is kept at the mean of the raw points from the last 10 ms, or 20 ms for the Pencil. This removes the Pencil's noise and keeps fast circles round. Pressure is smoothed over 25 ms.
- **Pressure.** The drawn width is `width × (0.3 + 1.4 × pressure)`. It may change only as the pen travels, so ink doesn't swell into a blot when the pen pauses or lifts.
- **Latency.** The newest piece of a line is drawn at once. A prediction runs ahead of the pen: the browser's own where available, otherwise 24 ms (Pencil) or 14 ms (finger, mouse) along the pen's speed and turn. The prediction is redrawn every frame and never saved.
- **Scrolling.** Most frames move the drawn canvas with a CSS transform. Every few frames the pixels shift for real, and the strip that came into view is filled over the next frames, at most 3 ms a frame.

## Toolbar

The toolbar sits at the board's top right. It has three pen buttons (each a dot in the pen's colour and width), the eraser, then undo and redo.

- **Tap to choose, tap again to adjust.** A second tap on the selected pen opens its panel: 6 colours, 4 widths and Pressure. A second tap on the eraser opens Stroke or Area, and the size for Area.
- **Closing a panel.** Tap outside it, or press Esc.
- **Keyboard.** Every control is a real button with an accessible name and a pressed or checked state. Arrow keys move within the colour, width and eraser choices.
- **Your own controls.** Use `toolbar: false`, then `setTool`, `selectPen`, `setPen`, `setEraser`, `undo` and `redo`, and listen to `tool` and `change` to keep them in step.

## Saving

Everything is saved in this browser, in the IndexedDB database `ink-board` (version 1):

| Store | Key | Holds |
| --- | --- | --- |
| `boards` | board id | `{ id, edited, clock, view }` |
| `strokes` | `[board id, stroke id]` | One stroke: `{ board, id, t, c, w, p }` |
| `gone` | `[board id, stroke id]` | An erased stroke's tombstone: `{ board, id, t }` |
| `kv` | name | `undo:<board id>` (the last 200 undo and redo steps), `pens`, `eraser`, `pencilSeen` |

- **When.** A stroke is written when the pen lifts. An erase is a delete plus a tombstone. Writes made in one animation frame share one transaction. The board record and undo history follow at most 1 s later, and at once when the page is hidden or closed.
- **Opening.** A board reads only its own strokes. Undo and redo survive a reload.
- **Several tabs.** Boards with the same id, in other tabs or on the same page, stay in step through `BroadcastChannel('ink-board')`. Each board saves only its own changes.
- **Keeping data.** The board asks for `navigator.storage.persist()` on its first save. Safari may still clear a site's storage after 7 days without a visit, unless the site is on the Home Screen. Clearing site data deletes the boards. For anything that must last, also keep `exportJSON()` on your server and `importJSON()` it back.
- **Syncing later.** Every stroke has a unique id, and merging is by id with tombstones (`core.js`). So a server copy can be merged back into any browser with `importJSON`, in any order and more than once, and every copy ends up the same.

**A stroke:**

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `<client>:<n>`; each board instance has its own random 8-character client id |
| `t` | integer | Ordering clock: one more than the highest `t` the board has seen. Strokes draw in `(t, id)` order |
| `c` | string | Colour with opacity, `#rrggbbaa`, as drawn |
| `w` | number | Base width in board units |
| `p` | number[] | `x, y, pressure, x, y, pressure, …`. `x` and `y` are in board units, `x` from 0 to `pageWidth`, rounded to 0.01. Pressure is 0.05–1, rounded to 0.001; a pen with pressure off records 0.5 |

## Export format

```json
{
  "format": "ink-board",
  "v": 1,
  "board": { "id": "plan-2026-12-14", "clock": 42 },
  "strokes": [{ "id": "k3x9a0qe:1", "t": 1, "c": "#1d1d1fff", "w": 2.2, "p": [120.5, 88.12, 0.5, 121.9, 88.4, 0.512] }],
  "gone": [["k3x9a0qe:7", 40]]
}
```

`gone` lists erased stroke ids with the `t` they were erased at, so a stroke erased in one copy doesn't come back from another. `importJSON` keeps valid strokes and tombstones and drops the rest. It throws on any other file, and on a newer `v`.

## Theming

The board's look is set by CSS variables on `.ink-board`. Override them on your element or on `.ink-board`:

| Variable | Light | Dark | Used for |
| --- | --- | --- | --- |
| `--ib-paper` | `#f7f7f7` | `#1a1a1a` | Board background |
| `--ib-raised` | `#fcfcfc` | `#212121` | Toolbar and panels |
| `--ib-text` | `#1d1d1f` | `#f2f2f2` | Text, selected rings |
| `--ib-sub` | `#636366` | `#a1a1a6` | Area eraser ring |
| `--ib-icon` | `#3a3a3c` | `#d8d8dc` | Toolbar icons |
| `--ib-active` | `#e9e9e9` | `#2e2e2e` | Pressed buttons |
| `--ib-line`, `--ib-line2` | 8%, 18% black | 10%, 22% white | Borders |
| `--ib-switch` | `#1d1d1f` | `#ffffff` | The Pressure switch when on |

The toolbar is greyscale on purpose: the ink is the only colour. A stroke keeps the colour it was drawn with. When it would be hard to see on the paper (contrast under 3:1, and clearly on the paper's side of light and dark), it is shown with its lightness flipped. So black ink shows near-white on dark paper, and mid colours stay as drawn. After changing variables, call `refresh()`.

## Browsers and limits

- **Browsers.** Current Safari on iPad and Mac, and current Chrome, Edge and Firefox. It needs ES modules, Pointer Events, `ResizeObserver`, `Path2D` and IndexedDB. Coalesced and predicted pointer events are used where the browser has them.
- **HTTPS.** Drawing and saving work on any origin. `storage.persist()` needs HTTPS.
- **iPhone.** It works, but the toolbar is sized for iPad and Mac.
- **Touches on the board belong to the board.** Its touches don't scroll the page, so on iPad scroll the page from outside the board. On Mac, the wheel passes to the page at the board's ends.
- **One browser per board.** Strokes don't travel between devices by themselves; see [Saving](#saving).
- **Apple Pencil double-tap and squeeze** are not available to web pages.
- **Not included.** These are in Elaboramus and can be added later: lasso selection (move, recolour, copy and paste), drawing together on several devices, and a custom colour picker.

## Tests

```sh
node --test test/*.test.js
```

`test/ink-board.test.js` checks `core.js`:

- **Parity with the Elaboramus model.** Smoothing, pressure limits, prediction, outlines, hit test, the area eraser and colour flipping must give the same numbers.
- **Merging.** Merges settle the same way in any order and when repeated.
- **Undo.** Undo and redo pairs.
- **Export.** It round-trips, and invalid files are rejected.

The DOM part was checked in WebKit and Chromium: drawing, reload, undo and redo, both erasers, panels, import, PNG export, finger and Pencil modes, two-finger tap and scrolling. Check these on a real iPad before release:

- [ ] Pencil pressure and palm rejection while writing with a resting hand
- [ ] Finger mode until the Pencil is first used, then fingers scroll
- [ ] Two-finger scroll, pinch and two-finger tap undo
- [ ] Reload and come back: the ink and undo history are there
- [ ] Two tabs with the same board: strokes appear in both
- [ ] Mac Safari: Force Touch pressure, trackpad pinch, scrolling past the board's ends

## How it relates to Elaboramus

| Ink board | Elaboramus source |
| --- | --- |
| `core.js` | `js/model.js` (minus pages, lasso, move and the Paper migration) |
| Renderer and live tip in `ink-board.js` | `js/canvas.js` (scaled to the element instead of the window, scrolling without a native scroller) |
| Input in `ink-board.js` | `js/input.js` (no selection or finger tap menu; listeners on the board, not the window) |
| Drawing, erasing, undo in `ink-board.js` | `js/page.js` (no sync with other devices) |
| Toolbar in `ink-board.js` | `js/ui.js` (fixed colour slots, plus undo and redo buttons) |
| `store.js` | `js/store.js` (per board, its own database) |

A fix to the drawing feel in `js/` should be copied here too. The parity tests fail when the numbers drift.
