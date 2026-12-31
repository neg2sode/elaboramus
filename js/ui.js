/* Elaboramus UI: routing (#/ for Home, #/page/<id>), the Home grid, the
   three-button toolbar, the pen panel, the page menu, toasts and prompts, pen
   settings kept per device, light and dark, messages from other tabs, and
   start-up. */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas, P = Elab.page, I = Elab.input, F = Elab.files, X = Elab.select, B = Elab.bin;
  const $ = id => document.getElementById(id);

  let peerCount = 0, peerList = [], myName = '';
  let tool = 'pen', pens = M.loadPens(), penIx = 0;
  let inputMode = 'finger', pencilPrompted = false, undoHinted = false, client = '';
  let choosing = false;                // the three sizes are out, in place of the chosen one's slider
  // The eraser: whole strokes, or only the ink under it (three sizes, CSS px radius, each can be changed).
  const ERASE_MIN = 4, ERASE_MAX = 40, ERASE_SIZES = [6, 14, 28];
  let eraseMode = 'stroke', eraseSizes = [...ERASE_SIZES], eraseSize = 1, eraseChoosing = false;
  const cur = () => pens[penIx] || pens[0];
  const look = p => ({ c: p.cs[p.ci], w: p.ws[p.wi], pr: p.pr });    // what a pen draws with now
  const pen = () => look(cur());
  const atHome = () => document.body.classList.contains('at-home');

  // ---------- toolbar ----------
  function setTool(t) {
    if (t === 'eraser' && tool !== 'eraser') maybeUndoHint();
    tool = t;
    if (t !== 'pen') closePanel();
    if (t !== 'eraser') closeEraser();
    refresh();
  }

  // ---------- moving the toolbar ----------
  // Dragged by any part of it, it goes to the nearest corner (a flick counts),
  // per device. Shift and an arrow key do the same from the keyboard.
  const DRAG_PX = 8, FLICK_MS = 120;
  let corner = 'tl';
  function setCorner(c, keep) {
    corner = /^[tb][lr]$/.test(c) ? c : 'tl';
    document.body.dataset.corner = corner;
    if (keep) saveKv('corner', corner);
  }
  // To a corner from wherever the toolbar is now, sliding there.
  function glideTo(c) {
    const bar = $('bar'), was = bar.getBoundingClientRect();
    bar.style.transform = '';
    setCorner(c, c !== corner);
    if (calm()) return;
    const now = bar.getBoundingClientRect();
    bar.animate([{ transform: 'translate(' + (was.left - now.left) + 'px,' + (was.top - now.top) + 'px)' }, { transform: 'none' }],
      { duration: 380, easing: 'cubic-bezier(.2, 1.25, .4, 1)' });
  }
  function wireBar() {
    const bar = $('bar');
    let d = null, moved = false;         // moved: the click ending a drag isn't a tap on a button
    bar.addEventListener('pointerdown', e => {
      moved = false;
      if (d || (e.pointerType === 'mouse' && e.button !== 0)) return;
      d = { id: e.pointerId, x: e.clientX, y: e.clientY, on: false, last: [] };
    });
    // On the window: the pointer can leave the toolbar before the drag begins.
    addEventListener('pointermove', e => {
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.on) {
        if (Math.hypot(dx, dy) < DRAG_PX) return;
        d.on = moved = true;
        closeMenu(); closePanel(); closeEraser();
        for (const a of bar.getAnimations()) a.finish();
        bar.classList.add('dragging');
        try { bar.setPointerCapture(e.pointerId); } catch (err) {}
      }
      d.last.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
      while (e.timeStamp - d.last[0].t > FLICK_MS) d.last.shift();
      bar.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    });
    const drop = e => {
      if (!d || e.pointerId !== d.id) return;
      const { on, last } = d;
      d = null;
      if (!on) return;
      bar.classList.remove('dragging');
      if (e.type === 'pointercancel') { glideTo(corner); return; }
      const r = bar.getBoundingClientRect(), a = last[0], z = last[last.length - 1], t = Math.max(16, e.timeStamp - a.t);
      // Where it would coast to: a flick carries on for a moment.
      const x = r.left + r.width / 2 + (z.x - a.x) / t * 180, y = r.top + r.height / 2 + (z.y - a.y) / t * 180;
      glideTo((y < innerHeight / 2 ? 't' : 'b') + (x < innerWidth / 2 ? 'l' : 'r'));
    };
    addEventListener('pointerup', drop);
    addEventListener('pointercancel', drop);
    bar.addEventListener('click', e => { if (moved) { moved = false; e.preventDefault(); e.stopPropagation(); } }, true);
    bar.addEventListener('keydown', e => {
      const to = { ArrowUp: 't' + corner[1], ArrowDown: 'b' + corner[1], ArrowLeft: corner[0] + 'l', ArrowRight: corner[0] + 'r' }[e.key];
      if (!e.shiftKey || !to) return;
      e.preventDefault();
      if (to !== corner) { closeMenu(); closePanel(); closeEraser(); glideTo(to); }
    });
  }
  // The band at the top and bottom that floating menus keep clear of.
  const roomTop = () => (corner[0] === 't' ? 76 : 12), roomBottom = () => (corner[0] === 'b' ? 76 : 12);

  // ---------- eraser panel ----------
  const eraserOpen = () => !$('eraser-panel').hidden;
  function openEraser() {
    closeMenu(); closePanel();
    eraseChoosing = false;
    renderEraser();
    $('eraser-panel').hidden = false;
    scrollToBar($('eraser-panel'));
    $('eraser').setAttribute('aria-expanded', 'true');
  }
  function closeEraser() {
    $('eraser-panel').hidden = true;
    $('eraser').setAttribute('aria-expanded', 'false');
  }
  // The size's slider is there with Whole strokes too: using it, or tapping the
  // size, switches to erasing only the ink under the eraser.
  function eraseArea() {
    if (eraseMode === 'area') return;
    eraseMode = 'area';
    $('erase-stroke').setAttribute('aria-checked', 'false');
    $('erase-sizes').classList.add('sizing');
    saveEraser();
  }
  function renderEraser() {
    const area = eraseMode === 'area';
    $('erase-stroke').setAttribute('aria-checked', String(!area));
    sizeRow($('erase-sizes'), {
      sizes: eraseSizes, at: eraseSize, open: !eraseChoosing, min: ERASE_MIN, max: ERASE_MAX, step: 1,
      draw: r => `<span class="ring" style="width:${r + 4}px;height:${r + 4}px"></span>`,
      choose: i => { eraseSize = i; eraseChoosing = false; saveEraser(); },
      toggle: on => { if (eraseMode === 'area') eraseChoosing = !on; else eraseArea(); },
      use: eraseArea, off: !area, label: area ? '' : 'Only the ink under the eraser',
      change: saveEraser,
      render: renderEraser,
    });
  }
  function saveEraser() { saveKv('eraser', { mode: eraseMode, size: eraseSize, sizes: eraseSizes }); }
  function selectPen(ix) {
    if (!pens[ix]) return;
    penIx = ix; tool = 'pen'; choosing = false;
    savePens(); refresh(); renderPanel();
  }

  function refresh() {
    const p = pen();
    const pb = $('pen'), eb = $('eraser');
    pb.classList.toggle('lasso', !!held);
    pb.setAttribute('aria-label', held ? 'Selection. Tap for its colour and size' : 'Pen. Tap again for pen settings');
    pb.title = held ? 'Selection' : 'Pen (P)';
    pb.classList.toggle('on', tool === 'pen'); pb.setAttribute('aria-pressed', tool === 'pen');
    eb.classList.toggle('on', tool === 'eraser'); eb.setAttribute('aria-pressed', tool === 'eraser');
    $('pen-bar').style.background = C.show(p.c);
    const rec = P.current();
    if (rec) {
      const name = M.pageName(rec);
      $('menu-name').textContent = name || 'Name this board';
      $('m-name').classList.toggle('unnamed', !name);
      $('m-name').setAttribute('aria-label', name ? name + '. Change the name' : 'Name this board');
      $('menu-sub').textContent = 'Drawing together · ' + (peerCount + 1) + ' of 4';
      document.title = name ? name + ' · Elaboramus' : 'Elaboramus ' + boardName();
      $('c').setAttribute('aria-label', name ? 'Drawing, ' + name : 'Drawing');
    }
    renderPeople();
  }

  // The people list in the page menu: you first (tap to set your name), then
  // everyone connected. Stop sharing shows while someone is, or
  // would reconnect by themselves.
  const initial = n => (Array.from(String(n || '?').trim())[0] || '?').toUpperCase();
  function person(name, label, tag) {
    const el = document.createElement(tag);
    el.className = 'person';
    el.setAttribute('role', 'listitem');
    const av = document.createElement('span');
    av.className = 'av'; av.setAttribute('aria-hidden', 'true'); av.textContent = initial(name);
    const nm = document.createElement('span');
    nm.className = 'nm'; nm.textContent = label;
    el.append(av, nm);
    return el;
  }
  function renderPeople() {
    if (!menuOpen()) return;
    const box = $('people');
    $('m-leave').hidden = !peerCount && !P.reconnects();
    $('together').hidden = !peerCount;
    if (!peerCount) { box.replaceChildren(); return; }
    const me = person(P.deviceName(), 'You', 'button');
    me.type = 'button';
    me.setAttribute('aria-label', 'You, ' + P.deviceName() + '. Change your name');
    me.addEventListener('click', changeName);
    box.replaceChildren(me, ...peerList.map(p => person(p.name, p.name || 'Someone', 'span')));
  }
  async function changeName() {
    const n = prompt('Your name, as others see it', myName || P.deviceName());
    if (n === null) return;
    myName = n.trim().slice(0, 40);
    await saveKv('name', myName);
    P.setMyName(myName);
    refresh();
  }
  async function leaveSession() {
    if (!confirm('Stop sharing on this device? You keep the board, and the others can go on drawing.')) return;
    closeMenu();
    Elab.pair.forget();
    await P.leave();
  }

  // Settings are per device: other tabs reload them.
  function saveKv(k, v) { return S.kvSet(k, v).then(() => S.announce({ type: 'kv' })); }
  function savePens() { S.kvSet('pens', pens); saveKv('pen', penIx); }

  // ---------- pen panel ----------
  const panelOpen = () => !$('panel-wrap').hidden;
  function openPanel() {
    closeMenu(); closeEraser();
    choosing = false;
    holdSelection();
    renderPanel();
    $('panel-wrap').hidden = false;
    scrollToBar($('panel'), held);
    $('pen').setAttribute('aria-expanded', 'true');
  }
  // On a narrow screen a panel scrolls sideways: start at the toolbar's end, or
  // at the other one for a selection, whose colours and sizes are there.
  function scrollToBar(box, far) {
    const row = box.querySelector('.panel-main');
    row.scrollLeft = (corner[1] === 'r') !== !!far ? row.scrollWidth : 0;
  }
  function closePanel() {
    $('panel-wrap').hidden = true;
    $('pen').setAttribute('aria-expanded', 'false');
  }

  // A size is shown as a short line about as thick as it draws.
  const line = w => `<span class="line" style="height:${Math.max(1.5, w * 1.4).toFixed(1)}px"></span>`;

  // A pen with pressure has a pointed nib; without, a flat marker tip.
  function penSvg(p) {
    const ink = C.show(p.c);
    const tip = p.pr
      ? `<path d="M20 2l3 10h-6z" fill="${ink}"/><path d="M17 12h6l7 26H10z" fill="var(--pen-body)"/>`
      : `<rect x="18.5" y="2" width="3" height="12" fill="${ink}"/><path d="M15 14h10v10h4v14H11V24h4z" fill="var(--pen-body)"/>`;
    return `<svg width="36" height="106" viewBox="0 0 40 118" aria-hidden="true">${tip}` +
      `<rect x="10" y="38" width="20" height="82" rx="2" fill="var(--pen-body)"/><rect x="10" y="60" width="20" height="6" fill="${ink}"/></svg>`;
  }

  // Colour inputs differ: some take #rrggbbaa (with the alpha attribute), older ones only #rrggbb.
  function setColorInput(inp, hex8) {
    inp.value = hex8;
    if (inp.value.toLowerCase() !== hex8) inp.value = hex8.slice(0, 7);
  }

  // A size, the pens' and the eraser's: its picture and a slider to change it.
  // A tap on the picture brings out the three sizes in its place; choosing one
  // brings its slider back. With no size chosen (o.at -1) the three are out.
  function sizeRow(box, o) {
    box.classList.toggle('sizing', o.open && !o.off);      // its background: this is what is chosen
    box.setAttribute('role', o.open ? 'group' : 'radiogroup');
    const button = i => {
      const b = document.createElement('button'), on = i === o.at;
      b.type = 'button';
      b.innerHTML = o.draw(o.sizes[i]);
      if (!o.open) { b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on); }
      b.setAttribute('aria-label', o.open ? o.label || 'Size ' + (i + 1) + '. Tap to choose another' : 'Size ' + (i + 1) + (on ? ', selected. Tap again for its slider' : ''));
      b.addEventListener('click', e => {
        if (on) o.toggle(!o.open); else o.choose(i);
        o.render();
        if (fromKeyboard(e)) box.querySelector('input, [aria-checked=true]').focus();
      });
      return b;
    };
    if (!o.open) { box.replaceChildren(...o.sizes.map((s, i) => button(i))); return; }
    const b = button(o.at), inp = document.createElement('input');
    const fill = () => inp.style.setProperty('--f', (inp.value - o.min) / (o.max - o.min));
    inp.type = 'range'; inp.min = o.min; inp.max = o.max; inp.step = o.step;
    inp.value = o.sizes[o.at];
    inp.setAttribute('aria-label', 'Size');
    if (o.use) for (const t of ['pointerdown', 'input']) inp.addEventListener(t, o.use);
    inp.addEventListener('input', () => { o.sizes[o.at] = Number(inp.value); b.innerHTML = o.draw(o.sizes[o.at]); fill(); });
    inp.addEventListener('change', o.change);
    fill();
    box.replaceChildren(b, inp);
  }

  // While something is selected the pen menu is the lasso's: its colours and
  // sizes go to the selection, and pens and pressure are off. It works on a copy
  // of the pen, so changing a colour or a size here leaves the pen as it was.
  let held = null;
  function holdSelection() {
    const l = X.look();
    if (!l) { held = null; return; }
    const p = cur();
    held = { cs: [...p.cs], ws: [...p.ws], pr: p.pr };
    held.ci = held.cs.indexOf(l.c && M.toHex8(l.c)); held.wi = held.ws.indexOf(l.w);
  }
  // A selection has come or gone.
  function lassoChanged() {
    if (X.has() === !!held) return;
    holdSelection();
    choosing = false;
    refresh();
    if (panelOpen()) renderPanel();
  }

  function renderPanel() {
    const p = held || cur();
    $('pressure').checked = p.pr;
    $('pressure').disabled = $('pens').inert = !!held;
    $('panel').classList.toggle('lasso', !!held);
    $('panel').setAttribute('aria-label', held ? 'Selection' : 'Pen');
    const keepSize = () => { if (p === held) X.resize(p.ws[p.wi]); else savePens(); };

    sizeRow($('sizes'), {
      sizes: p.ws, at: p.wi, open: p.wi >= 0 && !choosing, min: 0.8, max: 14, step: 0.1, draw: line,
      choose: i => { p.wi = i; choosing = false; keepSize(); },
      toggle: on => { choosing = !on; },
      change: keepSize,
      render: () => { if (!held) tool = 'pen'; refresh(); renderPanel(); },
    });

    // Colours: only the selected one is a colour input, since iOS Safari
    // won't open the picker from script.
    $('slots').replaceChildren(...p.cs.map((c, i) => {
      const shown = C.show(c);
      if (i === p.ci) {
        const l = document.createElement('label');
        l.className = 'slot sel';
        l.innerHTML = `<span class="sw" style="--c:${shown}"></span>`;
        const inp = document.createElement('input');
        inp.type = 'color';
        inp.setAttribute('aria-label', 'Colour ' + (i + 1) + ', selected. Tap again to change this colour');
        inp.setAttribute('alpha', '');
        inp.setAttribute('colorspace', 'display-p3');
        setColorInput(inp, shown);       // as it looks here, not its twin for the other look
        inp.addEventListener('input', () => pickColor(p, i, inp, false));
        inp.addEventListener('change', () => pickColor(p, i, inp, true));
        l.prepend(inp);
        return l;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'slot';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.setAttribute('aria-label', 'Colour ' + (i + 1));
      b.innerHTML = `<span class="sw" style="--c:${shown}"></span>`;
      b.addEventListener('click', () => {
        p.ci = i; choosing = false;
        if (p === held) X.recolor(p.cs[i]); else { tool = 'pen'; savePens(); }
        refresh(); renderPanel();
      });
      return b;
    }));

    // Pens: tap to choose.
    $('pens').replaceChildren(...pens.map((pp, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pen';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', i === penIx);
      b.setAttribute('aria-label', 'Pen ' + (i + 1) + ', pressure ' + (pp.pr ? 'on' : 'off'));
      b.innerHTML = penSvg(look(pp));
      b.addEventListener('click', () => selectPen(i));
      return b;
    }));

  }

  // The picked colour takes its place among the pen's six. While the picker
  // is open, update in place (re-rendering would close it).
  function pickColor(p, i, inp, done) {
    const c = M.parseCssColor(inp.value, parseInt(p.cs[i].slice(7, 9), 16) / 255);
    if (!c) return;
    // Closing the picker unchanged keeps the colour, not how it looks here.
    if (c !== M.toHex8(C.show(p.cs[i]))) p.cs[i] = c;
    const sw = inp.parentElement.querySelector('.sw');
    if (sw) sw.style.setProperty('--c', C.show(p.cs[i]));
    refresh();
    const b = $('pens').children[pens.indexOf(p)];
    if (b) b.innerHTML = penSvg(look(p));
    if (!done) return;
    if (pens.includes(p)) savePens(); else if (p === held) X.recolor(p.cs[i]);
  }

  // ---------- finger or Apple Pencil ----------
  // For every page on this device, so its button is on Home, beside Join.
  function renderInput() {
    const b = $('input-mode'), pencil = inputMode === 'pencil', name = pencil ? 'Apple Pencil only' : 'Finger';
    b.dataset.m = inputMode;
    $('input-name').textContent = pencil ? 'Pencil' : 'Finger';
    b.title = 'Draw with: ' + name;
    b.setAttribute('aria-label', 'Draw with: ' + name + '. Tap to change');
  }
  function setInputMode(m) {
    inputMode = m === 'pencil' ? 'pencil' : 'finger';
    saveKv('input', inputMode);
    renderInput();
  }
  function switchInput() {
    setInputMode(inputMode === 'finger' ? 'pencil' : 'finger');
    tip(inputMode === 'finger' ? 'finger' : 'pencilOnly');
    if (inputMode === 'finger') scrollSeen();
  }

  // ---------- selection menu and finger tap menu ----------
  let colsOpen = false, tapAt = null;
  const clampX = (x, w) => Math.min(Math.max(x, w / 2 + 12), C.size().w - w / 2 - 12);

  // The selection menu sits above the loop (below it when there's no room).
  function placeSelMenu() {
    lassoChanged();
    const r = atHome() ? null : X.screenRect();
    const menu = $('sel-menu'), cols = $('sel-colours');
    if (!r) { menu.hidden = cols.hidden = true; colsOpen = false; return; }
    const el = colsOpen ? cols : menu;
    (colsOpen ? menu : cols).hidden = true;
    el.hidden = false;
    $('sel-swatch').style.background = C.show(pen().c);
    const w = el.offsetWidth, H = C.size().h, top = roomTop(), low = H - roomBottom();
    let y = r.top - 46 - 14;
    if (y < top) y = r.bottom + 14;
    if (y + 46 > low) y = Math.max(top, Math.min(low - 46, r.top + 12));
    el.style.left = clampX((r.left + r.right) / 2, w) + 'px';
    el.style.top = y + 'px';
  }
  // The pen's colours, those that look the same here only once.
  function penColours() {
    const seen = new Set();
    return cur().cs.filter(c => !seen.has(C.show(c)) && seen.add(C.show(c)));
  }
  function openColours() {
    $('sel-colours').replaceChildren(...penColours().map((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.setAttribute('aria-label', 'Colour ' + (i + 1));
      b.innerHTML = `<span class="swatch" style="background:${C.show(c)}"></span>`;
      b.addEventListener('click', () => { X.recolor(c); colsOpen = false; placeSelMenu(); });
      return b;
    }));
    colsOpen = true;
    placeSelMenu();
  }

  const tapOpen = () => !$('tap-menu').hidden;
  function openTapMenu(x, y) {
    tapAt = C.toPage(x, y);
    const ring = $('tap-ring'), m = $('tap-menu');
    ring.style.left = x - 22 + 'px'; ring.style.top = y - 22 + 'px';
    ring.hidden = false;
    const pb = m.querySelector('[data-a=paste]');
    pb.disabled = !X.canPaste();
    S.kvGet('clip').then(v => { X.loadClip(v); pb.disabled = !X.canPaste(); });
    m.hidden = false;
    let top = y - 22 - 14 - 46;
    if (top < roomTop()) top = y + 22 + 14;
    m.style.left = clampX(x, m.offsetWidth) + 'px';
    m.style.top = top + 'px';
  }
  function closeTapMenu() { $('tap-menu').hidden = true; $('tap-ring').hidden = true; }

  // A one-finger tap in Apple Pencil only mode: end a selection, or open the menu.
  function fingerTap(x, y) {
    if (X.has() || X.armed()) { X.end(); return; }
    openTapMenu(x, y);
  }

  // Holding a finger still in Finger mode, or a right-click: the same menu.
  function holdMenu(x, y) {
    X.end();
    holdSeen();
    openTapMenu(x, y);
  }

  function armLasso() { X.arm('lasso'); tip('lasso'); }
  function armSpace(y) { X.arm('space', y); tip('space'); }

  const undo = () => { X.end(); stepBack(true); };
  const redo = () => { X.end(); stepBack(false); };

  // Undo never changes ink that can't be seen. When the next step is off
  // screen, an arrow points to it and nothing else happens; undoing again, or
  // tapping the arrow, goes there and undoes it. Left alone, the arrow goes away.
  const ARROW_MS = 5000, GO_MS = 320, SEE_MS = 140;
  let arrow = null, arrowT = 0;               // { back, box }
  const seen = b => {
    const { w, h } = C.size(), p = C.toScreen(b[0], b[1]), q = C.toScreen(b[2], b[3]);
    const over = (a, z, len) => Math.min(z, len) - Math.max(a, 0) >= Math.min(16, (z - a) / 2);
    return over(p.x, q.x, w) && over(p.y, q.y, h);
  };
  function nearest(boxes) {
    const { w, h } = C.size(), c = C.toPage(w / 2, h / 2);
    const far = b => Math.hypot((b[0] + b[2]) / 2 - c.x, (b[1] + b[3]) / 2 - c.y);
    return boxes.reduce((a, b) => (far(b) < far(a) ? b : a));
  }
  function stepBack(back) {
    const boxes = P.drawing() ? null : P.nextBoxes(back);
    if (!boxes || boxes.some(seen)) { hideArrow(); back ? P.undo() : P.redo(); return; }
    if (arrow && arrow.back === back) { goAndStep(); return; }
    arrow = { back, box: nearest(boxes) };
    $('undo-arrow').setAttribute('aria-label', back ? 'Go to the last change and undo it' : 'Go to the next change and redo it');
    $('undo-arrow').hidden = false;
    placeArrow();
    clearTimeout(arrowT);
    arrowT = setTimeout(hideArrow, ARROW_MS);
  }
  function goAndStep() {
    if (!arrow) return;
    const { back, box } = arrow, { w, h } = C.size(), k = C.scale(), at = C.scroll();
    clearTimeout(arrowT);
    arrowT = setTimeout(hideArrow, ARROW_MS);   // still there if a touch stops the glide
    const x = at.x + C.toScreen((box[0] + box[2]) / 2, 0).x - w / 2, y = Math.max(0, (box[1] + box[3]) / 2 * k - h / 2);
    I.glideTo(x, y, calm() ? 0 : GO_MS, () => {
      const id = P.current() && P.current().id;
      hideArrow();
      setTimeout(() => {                        // seen first, then undone
        if (!id || !P.current() || P.current().id !== id) return;
        back ? P.undo() : P.redo();
      }, SEE_MS);
    });
  }
  function hideArrow() { clearTimeout(arrowT); arrow = null; $('undo-arrow').hidden = true; }
  // At the edge of the window nearest the change, clear of the toolbar.
  function placeArrow() {
    if (!arrow) return;
    const { w, h } = C.size(), b = arrow.box, t = C.toScreen((b[0] + b[2]) / 2, (b[1] + b[3]) / 2), m = 48;
    const x = Math.min(w - m, Math.max(m, t.x));
    let y = Math.min(h - m, Math.max(m, t.y));
    const bar = $('bar').getBoundingClientRect(), gap = 34;
    if (x > bar.left - gap && x < bar.right + gap && y > bar.top - gap && y < bar.bottom + gap) y = bar.top > h / 2 ? bar.top - gap : bar.bottom + gap;
    const el = $('undo-arrow');
    el.style.left = x + 'px'; el.style.top = y + 'px';
    el.firstElementChild.style.transform = 'rotate(' + (Math.atan2(t.y - y, t.x - x) * 180 / Math.PI + 90) + 'deg)';
  }

  // ---------- people ----------
  // A quiet grey dot on the page menu button while anyone else is connected.
  function peersChanged(list) {
    peerCount = list.length;
    peerList = list;
    if (Elab.pair.peers) Elab.pair.peers(peerCount);
    $('live-dot').hidden = !peerCount;
    $('menu-btn').setAttribute('aria-label', peerCount ? 'Board menu, ' + (peerCount + 1) + ' people drawing' : 'Board menu');
    refresh();
  }

  // ---------- first-use notes ----------
  // The first Apple Pencil on this device switches to it, without asking; only
  // once, so Finger chosen on Home afterwards stays.
  function pencilSeen() {
    if (pencilPrompted || inputMode === 'pencil') return;
    pencilPrompted = true;
    S.kvSet('pencilPrompted', true);
    setInputMode('pencil');
    tip('pencil');
  }
  // Shown once, on a device with touch: when someone reaches for the eraser
  // soon after drawing, which is when undo would have done.
  const JUST_DREW_MS = 15000;
  let drewAt = -Infinity;
  let touched = false;
  addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') touched = true; }, true);
  // Shown once, a few strokes into drawing with a finger.
  let holdHinted = false, strokes = 0;
  function holdSeen() { if (!holdHinted) { holdHinted = true; S.kvSet('holdHinted', true); } }
  function maybeHoldHint() {
    if (holdHinted || !touched || inputMode !== 'finger' || ++strokes < 6) return;
    holdSeen();
    tip('hold');
  }
  // Shown once: a finger's line ends low on the screen, where the next one
  // needs more page. Not to someone who has scrolled with two fingers already.
  let scrollHinted = false, lastUp = null;
  addEventListener('pointerup', e => { lastUp = { finger: e.pointerType === 'touch', y: e.clientY }; }, true);
  function scrollSeen() { if (!scrollHinted) { scrollHinted = true; S.kvSet('scrollHinted', true); } }
  function maybeScrollHint() {
    if (scrollHinted || tool !== 'pen' || inputMode !== 'finger' || !lastUp || !lastUp.finger || lastUp.y < innerHeight * 0.75) return false;
    scrollSeen();
    tip('scroll');
    return true;
  }
  function maybeUndoHint() {
    if (undoHinted || !touched || performance.now() - drewAt > JUST_DREW_MS) return;
    undoHinted = true;
    S.kvSet('undoHinted', true);
    tip('undo');
  }

  // Shown once, the first time someone comes back to Home from a page with ink,
  // in Safari on iPad or iPhone when Elaboramus isn't on the Home Screen yet.
  // Safari may clear a website's storage after weeks without a visit; a Home
  // Screen app keeps its pages, and opens without a network. Its storage is its
  // own, though: boards made in Safari don't come along (maybeCarryHint).
  let installHinted = false;
  function maybeInstallHint() {
    if (installHinted || navigator.standalone !== false) return;
    installHinted = true;
    S.kvSet('installHinted', true);
    tip('install');
  }
  // Shown once, in the Home Screen app, while it has no boards yet.
  async function maybeCarryHint() {
    if (navigator.standalone !== true || !atHome() || $('grid').querySelector('a.card') || await S.kvGet('carryHinted')) return;
    S.kvSet('carryHinted', true);
    tip('carry');
  }

  // ---------- keyboard ----------
  // Arrow keys move between the buttons of a radio group or menu, and a panel
  // opened from the keyboard takes focus (and gives it back on Escape).
  const fromKeyboard = e => e && e.detail === 0;
  function focusFirst(box) {
    const el = box.querySelector('[aria-checked="true"], .slot.sel input, button:not([disabled]), input');
    if (el) el.focus();
  }
  function arrowKeys(e) {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Home: -Infinity, End: Infinity };
    const step = keys[e.key];
    if (!step || e.target.matches('input[type=range], input[type=text]')) return;
    const group = e.target.closest('[role=radiogroup], [role=menu]');
    if (!group) return;
    const items = [...group.querySelectorAll('button:not([disabled]), input[type=color]')].filter(el => el.offsetParent !== null);
    const i = items.indexOf(e.target);
    if (i < 0) return;
    e.preventDefault();
    const j = step === -Infinity ? 0 : step === Infinity ? items.length - 1 : (i + step + items.length) % items.length;
    items[j].focus();
  }

  // ---------- system undo (three-finger swipe), behind ?sysundo ----------
  // A hidden field, kept focused, gets one invisible edit per drawing action so
  // the system undo stack has entries; its undo and redo run Elaboramus's own.
  let sys = null;
  function setupSysUndo() {
    if (!new URLSearchParams(location.search).has('sysundo')) return;
    sys = document.createElement('textarea');
    sys.id = 'sysundo';
    sys.setAttribute('inputmode', 'none');
    sys.setAttribute('aria-hidden', 'true');
    sys.tabIndex = -1;
    document.body.append(sys);
    sys.addEventListener('beforeinput', e => {
      if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
      else if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); }
    });
    const keep = () => { if (!atHome() && document.activeElement !== sys && !document.activeElement.matches('input, textarea')) sys.focus({ preventScroll: true }); };
    document.addEventListener('pointerup', keep);
    P.onAction(() => {
      keep();
      try { document.execCommand('insertText', false, '.'); } catch (e) {}
    });
  }

  // ---------- time ----------
  function edited(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date(), diff = now - d;
    if (diff < 60e3) return 'Edited now';
    if (diff < 3600e3) { const m = Math.floor(diff / 60e3); return 'Edited ' + m + (m === 1 ? ' minute ago' : ' minutes ago'); }
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(now) - day(d)) / 864e5);
    if (days === 0) { const h = Math.floor(diff / 3600e3); return 'Edited ' + h + (h === 1 ? ' hour ago' : ' hours ago'); }
    if (days === 1) return 'Edited yesterday';
    if (days < 7) return 'Edited ' + d.toLocaleDateString(undefined, { weekday: 'long' });
    return 'Edited ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }

  // ---------- toast ----------
  let toastT = 0;
  function toast(text, ms, look = '') {
    const t = $('toast');
    t.textContent = text; t.className = look; t.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { t.hidden = true; }, ms || 4000);
  }

  // Every tip: its words, and for how long. Short ones: people don't read long
  // text. `node tools/tips.mjs` takes a picture of each.
  const TIPS = {
    pencil: ['Switched to Apple Pencil. Change it on Home.', 7000],
    finger: ['Fingers draw, two fingers scroll'],
    pencilOnly: ['Only Apple Pencil draws, fingers scroll'],
    scroll: ['Scroll with two fingers'],
    undo: ['Tap with two fingers to undo'],
    hold: ['Hold a finger still to select or paste'],
    lasso: ['Draw a loop to select'],
    space: ['Drag down to add space'],
    install: ['Add to Home Screen to draw in full screen', 10000],
    carry: ['Boards in Safari? Export them there, Import here', 7000],
  };
  // No website can add itself to the Home Screen; it goes through Safari's Share
  // button. So `install` carries that button's symbol, and on an iPad, where the
  // button is always at the top right, sits below it and points up. On an iPhone
  // its place depends on the version and the tab layout.
  const onIPad = () => navigator.maxTouchPoints > 1 && /iPad|Macintosh/.test(navigator.userAgent);
  function tip(name) {
    const [text, ms] = TIPS[name];
    toast(text, ms, name === 'install' ? (onIPad() ? 'share up' : 'share') : '');
    if (name === 'install') $('toast').insertAdjacentHTML('afterbegin', '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3M8 6.5 12 2.7l4 3.8M8.5 10H6.5a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-8a1.5 1.5 0 0 0-1.5-1.5h-2"/></svg>');
  }

  // On an iPad it stands where Home's buttons are; any tap brings those back.
  addEventListener('pointerdown', () => { const t = $('toast'); if (t.classList.contains('up')) t.hidden = true; }, true);

  // ---------- Home ----------
  let urls = [], homeT = 0, homeGen = 0;
  const thumbKeyFor = rec => C.thumbKey(rec.clock, rec.view);

  function scheduleHome() {
    if (!atHome()) return;
    clearTimeout(homeT);
    homeT = setTimeout(renderHome, 250);
  }

  async function renderHome() {
    if (B.busy()) return;              // a card is being carried: drawn once it is let go
    const gen = ++homeGen;
    const all = await S.getPages();
    if (gen !== homeGen || B.busy()) return;
    const pages = all.filter(r => !r.binned).sort((a, b) => (b.edited || 0) - (a.edited || 0));
    const binned = all.filter(r => r.binned);
    $('count').textContent = pages.length === 1 ? '1 board' : pages.length + ' boards';
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    const grid = $('grid');
    const frag = document.createDocumentFragment();
    const stale = [];
    // New page comes first, where the newest page will be.
    const nb = document.createElement('button');
    nb.type = 'button';
    nb.className = 'card card-new';
    nb.innerHTML = '<span class="thumb"><svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></span><span class="card-text"><span class="name">New board</span></span>';
    nb.addEventListener('click', newPage);
    frag.append(nb);
    for (const rec of pages) {
      const a = document.createElement('a');
      a.className = 'card';
      a.href = '#/page/' + rec.id;
      a.draggable = false;             // carried by bin.js, not dragged as a link
      const th = document.createElement('div');
      th.className = 'thumb';
      const img = document.createElement('img');
      img.alt = '';
      // Never show the broken-image icon: an image that fails just stays blank.
      img.onerror = () => img.removeAttribute('src');
      const has = rec.thumb instanceof ArrayBuffer;
      if (has) {
        const u = URL.createObjectURL(new Blob([rec.thumb], { type: 'image/png' }));
        urls.push(u);
        img.src = u;
      }
      th.append(img);
      if (!has || rec.thumbKey !== thumbKeyFor(rec)) stale.push([rec, () => [img]]);
      const text = document.createElement('div');
      text.className = 'card-text';
      const named = M.pageName(rec);
      a.setAttribute('aria-label', (named || 'Board') + (rec.edited ? ', ' + edited(rec.edited).replace(/^E/, 'e') : ''));
      if (named) {
        const name = document.createElement('span');
        name.className = 'name'; name.textContent = named;
        text.append(name);
      }
      const when = document.createElement('span');
      when.className = 'when'; when.textContent = edited(rec.edited);
      text.append(when);
      a.append(th, text);
      frag.append(a);
    }
    grid.replaceChildren(frag);
    B.draw(binned);
    for (const rec of binned) if (!(rec.thumb instanceof ArrayBuffer) || rec.thumbKey !== thumbKeyFor(rec)) stale.push([rec, () => B.images(rec.id)]);
    redrawStale(stale, gen);
  }

  async function redrawStale(stale, gen) {
    // Pages without a thumbnail for this look and view (new, imported, migrated, stored
    // as a Blob by an older version, or changed in another tab) get one drawn
    // from their strokes. Thumbnails are stored as bytes, not Blobs: Safari can
    // hand back a Blob from IndexedDB whose URL no longer loads.
    for (const [rec, images] of stale) {
      if (gen !== homeGen || !atHome()) return;
      const data = await S.loadPage(rec.id);
      const blob = await C.thumbnail(data.strokes, rec.view);
      if (!blob || gen !== homeGen) return;
      const key = thumbKeyFor(rec), bytes = await blob.arrayBuffer();
      await S.updatePage(rec.id, r => { r.thumb = bytes; r.thumbKey = key; });
      const u = URL.createObjectURL(blob);
      urls.push(u);
      for (const img of images()) img.src = u;
    }
  }

  let fresh = null;                    // the page being made, until it is open: it grows out of the New page card
  async function newPage() {
    if (fresh) return;                 // a second tap while the first page opens
    const now = Date.now();
    const rec = { id: M.newPageId(), name: '', created: now, edited: now, clock: 0, view: null };
    fresh = rec.id;
    try {
      await S.putPage(rec);
      await goToPage(rec.id);
    } finally {
      fresh = null;
    }
  }

  // ---------- routing ----------
  let routing = Promise.resolve();
  function route() {
    routing = routing.then(doRoute, doRoute).catch(e => console.warn('Elaboramus: route failed', e));
    return routing;
  }
  // Open a page from code (pairing): resolves once it is showing.
  function goToPage(id) {
    history.pushState(null, '', '#/page/' + id);
    return route();
  }

  async function doRoute() {
    // Options typed after the page link (#/page/…?debug) belong before the #.
    const qi = location.hash.indexOf('?');
    if (qi >= 0) {
      const opts = new URLSearchParams(location.search);
      for (const [k, v] of new URLSearchParams(location.hash.slice(qi + 1))) opts.set(k, v);
      history.replaceState(null, '', location.pathname + '?' + opts + location.hash.slice(0, qi));
    }
    // A pairing link: #482917 (a short code), or #<digits> / #p=<digits> (QR fallback)
    if (/^#(\d{6}|(p=)?\d{100,})$/.test(location.hash)) {
      const code = location.hash;
      const cur = P.current();
      history.replaceState(null, '', cur ? '#/page/' + cur.id : '#/');
      setTimeout(() => Elab.pair.handleCode(code), 0);
      if (cur) return;
    }
    const m = /^#\/page\/([0-9a-z]{10})$/.exec(location.hash);
    const want = m ? m[1] : null;
    const cur = P.current();
    if (cur && cur.id === want) { showPage(); return; }
    const zoom = cur && !want ? zoomOutStart() : null;   // a still of the page, before it closes
    closeMenu();
    closePanel();
    closeEraser();
    closeTapMenu();
    hideArrow();
    B.close();
    X.end();
    if (cur) { if (Elab.pair.busy()) Elab.pair.cancel(); await P.close(); peersChanged([]); }
    const left = !!cur && cur.clock > 0;   // close() saved the clock: anything drawn there?
    if (want) {
      const rec = await S.getPage(want);
      if (rec && !rec.binned) {
        const grow = !cur ? zoomInStart(rec) : null;   // from Home: the card grows into the page
        try {
          await P.open(rec, client);
          if (grow) zoomInSharpen(grow);
          S.kvSet('lastPage', want);
          showPage();
        } finally {
          if (grow) zoomInEnd(grow);
        }
        return;
      }
      history.replaceState(null, '', '#/');
      if (rec) toast('That board is in the bin.');
    }
    document.body.classList.add('at-home');
    document.title = 'Elaboramus ' + boardName();
    await renderHome();
    if (zoom) zoomOutEnd(zoom, cur.id);
    if (left) maybeInstallHint();
  }

  // ---------- the title: a whiteboard in light, a blackboard in dark ----------
  // The word is written when the app opens on Home, and wiped off and written
  // again when the look changes while Home is showing. Just set with Reduce Motion.
  const darkMq = matchMedia('(prefers-color-scheme: dark)');
  const boardName = () => (darkMq.matches ? 'Blackboard' : 'Whiteboard');
  let boardAnims = [], boardGen = 0;
  async function drawBoard(wipe) {
    const gen = ++boardGen, word = $('board'), head = $('title'), name = boardName();
    for (const a of boardAnims) a.cancel();   // a change part way through starts over
    boardAnims = [];
    for (const t of head.querySelectorAll('.board-tool')) t.remove();
    head.setAttribute('aria-label', 'Elaboramus ' + name);
    if (atHome()) document.title = 'Elaboramus ' + name;
    if (calm() || !atHome() || document.hidden) { word.textContent = name; return; }
    const run = (el, frames, opts) => { const a = el.animate(frames, { fill: 'both', ...opts }); boardAnims.push(a); return a.finished; };
    const tool = kind => { const t = document.createElement('span'); t.className = 'board-tool ' + kind; t.setAttribute('aria-hidden', 'true'); head.append(t); return t; };
    // Clip away the word up to (or from) a share of its width; the slack leaves room for overhang.
    const cut = (l, r) => ({ clipPath: `inset(-20% ${r}% -20% ${l}%)` });
    const at = () => ({ x: word.offsetLeft, y: word.offsetTop, w: word.offsetWidth, h: word.offsetHeight });
    try {
      if (wipe) {
        const b = at(), felt = tool('felt'), y = b.y + (b.h - 32) / 2;
        // Two steps on, one back, like a hand scrubbing: the word goes as the felt first passes.
        const path = [0, .38, .24, .72, .56, 1], seen = path.map((p, i) => Math.max(...path.slice(0, i + 1)));
        const wiping = [
          run(word, seen.map(p => cut(p * 100, -5)), { duration: 520 }),
          run(felt, path.map((p, i) => ({ transform: `translate(${b.x + p * b.w - 10}px, ${y + (i % 2 ? 3 : -3)}px) rotate(${i % 2 ? 8 : -4}deg)` })), { duration: 520 }),
        ];
        await Promise.all(wiping);
        run(felt, [{ opacity: 1 }, { opacity: 0 }], { duration: 120 }).then(() => felt.remove(), () => {});
      }
      word.textContent = name;
      const b = at(), chalk = darkMq.matches, tip = tool(chalk ? 'chalk' : 'marker'), ms = 760, steps = name.length * 2;
      const pen = [];
      for (let i = 0; i <= steps; i++) {
        pen.push({ transform: `translate(${b.x + b.w * i / steps}px, ${b.y + b.h * (i % 2 ? .3 : .8)}px) rotate(${i % 2 ? 32 : 24}deg)` });
      }
      if (chalk) for (let i = 1; i <= 9; i++) {
        const d = tool('dust'), x = b.x + b.w * i / 10, y = b.y + b.h * .75;
        run(d, [{ opacity: 0, transform: `translate(${x}px, ${y}px)` }, { opacity: 1, offset: .1 },
          { opacity: 0, transform: `translate(${x + (i * 7 % 9) - 4}px, ${y + 14 + (i * 5 % 11)}px)` }],
          { duration: 480, delay: ms * i / 10, easing: 'ease-in' }).then(() => d.remove(), () => {});
      }
      await Promise.all([run(word, [cut(-5, 100), cut(-5, -5)], { duration: ms }), run(tip, pen, { duration: ms })]);
      await run(tip, [{ opacity: 1 }, { opacity: 0 }], { duration: 160 });
      tip.remove();
      if (gen === boardGen) { for (const a of boardAnims) if (a.effect.target === word) a.cancel(); }
    } catch (e) { /* cancelled: a newer look has taken over */ }
  }

  // The loading screen goes once there is something to show.
  function booted() {
    const b = $('boot');
    if (!b) return;
    spare = spare || b.cloneNode(true);
    b.dataset.done = '';
    return window.booting.finish().then(async () => {
      if (calm() || document.hidden) b.remove();
      else if (atHome() && !b.style.transform) await landTitle(b);     // fitted into a zoomed window: see index.html
      else fadeAway(b);
      drawBoard(false);
      maybeCarryHint();
    });
  }
  // The loading screen's name shrinks into its place in Home's title, over Home,
  // which can be used meanwhile; then the second word is written.
  async function landTitle(b) {
    const word = b.querySelector('.word'), head = $('title');
    const box = el => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
    const from = box(word), to = box($('brand')), s = to.width / from.width;
    word.style.transformOrigin = '0 0';
    // The line boxes differ in height, not the letters' place in them: match middles.
    const own = word.getBoundingClientRect(), mid = (from.top + from.height / 2 - own.top) * s;
    const x = to.left - own.left - (from.left - own.left) * s, y = to.top + to.height / 2 - own.top - mid;
    b.style.pointerEvents = 'none';
    head.style.visibility = 'hidden';
    b.querySelector('.sheet').animate([{ opacity: 1 }, { opacity: 0 }], { duration: 320, delay: 60, easing: 'ease-out', fill: 'both' });
    const move = word.animate([{ transform: 'none' }, { transform: `translate(${x}px, ${y}px) scale(${s})` }], { duration: 620, easing: 'cubic-bezier(.5, 0, .1, 1)', fill: 'forwards' });
    await Promise.race([move.finished, new Promise(res => setTimeout(res, 1200))]).catch(() => {});
    head.style.visibility = '';
    b.remove();
  }
  // For the browser's console: playLoad() plays the loading screen over Home
  // again, as if the files took that many seconds to arrive, in fits and starts.
  let spare = null;
  window.playLoad = async (seconds = 9) => {
    if ($('boot') || !spare) return 'Already loading';
    const b = spare.cloneNode(true), files = 15;
    document.body.prepend(b);
    window.booting = window.bootScreen(b);
    document.documentElement.classList.remove('to-page');
    if (!atHome()) { location.hash = '#/'; }
    const gaps = Array.from({ length: files }, () => 0.2 + Math.random() ** 2 * 2), all = gaps.reduce((a, g) => a + g, 0);
    for (let i = 0; i < files; i++) {
      await new Promise(res => setTimeout(res, gaps[i] / all * seconds * 1000));
      window.booting.to(0.9 * (i + 1) / files);
    }
    await booted();
    return 'Loaded in ' + seconds + ' s';
  };

  // ---------- zooming between Home and a page ----------
  // Leaving a page for Home, a still of the page shrinks into the page's card,
  // whose thumbnail shows the same view (canvas.js), then hands over to it.
  // Opening a page from Home, the card's thumbnail grows to where the page
  // will show, sharpening to the page itself once it has loaded, and the page
  // takes over. None with Reduce Motion.
  const ZOOM_MS = 420, EASE = 'cubic-bezier(.2, .8, .2, 1)';
  const calm = () => !Element.prototype.animate || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const zoomBox = (x, w, h) => {
    const box = document.createElement('div');
    box.className = 'zoom';
    box.setAttribute('aria-hidden', 'true');
    box.style.left = x + 'px';
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    document.body.append(box);
    return box;
  };
  // A page's card thumbnail and its rect, when the card is on screen. A page
  // just made has no card yet: the New page card stands in.
  function cardThumb(id) {
    const card = [...$('grid').querySelectorAll('a.card')].find(a => a.getAttribute('href') === '#/page/' + id) || (id === fresh && $('grid').querySelector('.card-new'));
    const th = card && card.querySelector('.thumb');
    const r = th && th.getBoundingClientRect();
    return r && r.width && r.bottom > 0 && r.top < innerHeight ? { th, r } : null;
  }
  // Keyframe for a box of width w (at left x, top 0) shrunk onto the card rect r.
  const onCard = (r, x, w) => {
    const k = r.width / w;
    return { transform: 'translate(' + (r.left - x) + 'px,' + r.top + 'px) scale(' + k + ')',
      height: r.height / k + 'px', borderRadius: 14 / k + 'px' };
  };
  const fadeAway = box => box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, fill: 'forwards' }).finished
    .catch(() => {}).then(() => box.remove());

  function zoomOutStart() {
    if (calm()) return null;
    const snap = C.snapshot();
    const box = zoomBox(snap.x, snap.w, snap.H);
    snap.canvas.style.left = -snap.x + 'px';
    box.append(snap.canvas);
    return { box, snap };
  }
  async function zoomOutEnd({ box, snap }, id) {
    try {
      const c = cardThumb(id);
      if (c) {
        const a = box.animate([{ transform: 'none', height: snap.H + 'px', borderRadius: '0px' }, onCard(c.r, snap.x, snap.w)],
          { duration: ZOOM_MS, easing: EASE, fill: 'forwards' });
        $('home').animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: ZOOM_MS, easing: EASE });
        await a.finished;
        // The card's own image takes over once it can show.
        const img = c.th.querySelector('img');
        if (img && img.src) await Promise.race([img.decode().catch(() => {}), new Promise(res => setTimeout(res, 300))]);
      }
    } catch (e) { /* fall through: never leave the still on screen */ }
    fadeAway(box);
  }

  function zoomInStart(rec) {
    if (calm() || !atHome()) return null;
    const c = cardThumb(rec.id);
    if (!c) return null;
    const { x, w } = C.viewBox(rec.view), H = innerHeight;
    const box = zoomBox(x, w, H);
    const img = c.th.querySelector('img');
    if (img && img.src) { const i = document.createElement('img'); i.alt = ''; i.src = img.src; box.append(i); }
    if (rec.id === fresh) box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });   // over the dashed card
    const anim = box.animate([onCard(c.r, x, w), { transform: 'none', height: H + 'px', borderRadius: '0px' }],
      { duration: ZOOM_MS, easing: EASE, fill: 'forwards' });
    document.body.classList.add('zooming');
    const dim = $('home').animate([{ opacity: 1 }, { opacity: 0.4 }], { duration: ZOOM_MS, easing: EASE, fill: 'forwards' });
    return { box, anim, dim, x };
  }
  // Once the page has opened, the thumbnail (drawn small, so soft when grown)
  // gives way mid-zoom to a full-resolution still of the page.
  function zoomInSharpen({ box, x }) {
    try {
      C.render();
      const snap = C.snapshot();
      snap.canvas.style.left = -x + 'px';
      box.prepend(snap.canvas);
      const img = box.querySelector('img');
      if (img) img.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: 'forwards' });
    } catch (e) { /* the thumbnail stays */ }
  }
  async function zoomInEnd({ box, anim, dim }) {
    await anim.finished.catch(() => {});
    document.body.classList.remove('zooming');
    dim.cancel();
    fadeAway(box);
  }

  function showPage() {
    document.body.classList.remove('at-home');
    C.render();
    refresh();
  }

  // ---------- page menu ----------
  const menuOpen = () => !$('menu').hidden;
  function openMenu() {
    closePanel(); closeEraser();
    $('menu').hidden = false;
    $('menu-btn').setAttribute('aria-expanded', 'true');
    $('menu-btn').classList.add('on');
    refresh();
    Elab.pair.openTile();
  }
  function closeMenu() {
    if ($('menu-rename').hidden === false) finishRename(true);
    $('menu').hidden = true;
    Elab.pair.closeTile();
    $('export-row').hidden = true;
    $('m-export').setAttribute('aria-expanded', 'false');
    $('menu-btn').setAttribute('aria-expanded', 'false');
    $('menu-btn').classList.remove('on');
  }

  function startRename() {
    const rec = P.current();
    if (!rec) return;
    const inp = $('menu-rename');
    inp.value = M.pageName(rec);
    $('m-name').hidden = true;
    inp.hidden = false;
    inp.focus();
    inp.select();
  }
  function finishRename(save) {
    const inp = $('menu-rename');
    if (inp.hidden) return;
    inp.hidden = true;
    $('m-name').hidden = false;
    // An emptied name makes it a plain page again.
    if (save && P.current() && inp.value.trim() !== M.pageName(P.current())) P.rename(inp.value);
    refresh();
  }

  function exportAs(kind) {
    try {
      const p = kind === 'png' ? F.exportPng() : kind === 'pdf' ? F.exportPdf() : F.exportJson();
      if (p && p.catch) p.catch(e => toast('Couldn’t export: ' + e.message));
    } catch (e) {
      toast('Couldn’t export: ' + e.message);
    }
  }

  // ---------- wiring ----------
  function wire() {
    const tap = (el, fn) => el.addEventListener('click', fn);
    tap($('pen'), e => {
      if (tool === 'pen' || held) {
        if (tool !== 'pen') setTool('pen');
        if (panelOpen()) closePanel();
        else { openPanel(); if (fromKeyboard(e)) focusFirst($('panel')); }
      } else setTool('pen');
    });
    tap($('eraser'), e => {
      if (tool === 'eraser') {
        if (eraserOpen()) closeEraser();
        else { openEraser(); if (fromKeyboard(e)) focusFirst($('eraser-panel')); }
      } else setTool('eraser');
    });
    tap($('erase-stroke'), () => { eraseMode = 'stroke'; eraseChoosing = false; saveEraser(); renderEraser(); });
    $('pressure').addEventListener('change', e => { cur().pr = e.target.checked; savePens(); renderPanel(); });
    tap($('input-mode'), switchInput);

    wireBar();

    // Page menu
    tap($('menu-btn'), e => {
      if (menuOpen()) closeMenu();
      else { openMenu(); if (fromKeyboard(e)) $('menu').querySelector('a, button:not([disabled])').focus(); }
    });
    tap($('m-name'), startRename);
    tap($('m-leave'), leaveSession);
    tap($('join'), () => Elab.pair.scan());
    for (const b of document.querySelectorAll('#sel-menu button')) tap(b, () => {
      const a = b.dataset.a;
      if (a === 'copy') { X.copy(); toast('Copied'); }
      else if (a === 'duplicate') X.duplicate();
      else if (a === 'colour') openColours();
      else if (a === 'delete') X.remove();
    });
    for (const b of document.querySelectorAll('#tap-menu button')) tap(b, () => {
      const a = b.dataset.a, at = tapAt;
      closeTapMenu();
      if (a === 'select') armLasso();
      else if (a === 'all') X.selectAll();
      else if (a === 'paste') X.paste(at);
      else if (a === 'space') armSpace(at.y);
    });
    C.onRender(placeSelMenu);
    C.onRender(placeArrow);
    P.onAction(hideArrow);
    tap($('undo-arrow'), goAndStep);
    $('scroller').addEventListener('scroll', () => { if (tapOpen()) closeTapMenu(); }, { passive: true });
    tap($('m-export'), () => {
      const row = $('export-row');
      row.hidden = !row.hidden;
      $('m-export').setAttribute('aria-expanded', String(!row.hidden));
    });
    for (const b of document.querySelectorAll('#export-row button')) tap(b, () => exportAs(b.dataset.x));
    $('menu-rename').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRename(false); }
    });
    $('menu-rename').addEventListener('blur', () => finishRename(true));
    // A tap outside a menu or panel closes it, and doesn't also draw; the
    // Apple Pencil closes it and draws (the person has gone back to drawing,
    // and its first stroke went missing).
    document.addEventListener('pointerdown', e => {
      const t = e.target;
      let closed = false;
      if (menuOpen() && !$('menu').contains(t) && !$('menu-btn').contains(t)) { closeMenu(); closed = true; }
      if (panelOpen() && !$('panel-wrap').contains(t) && !$('pen').contains(t)) { closePanel(); closed = true; }
      if (eraserOpen() && !$('eraser-panel').contains(t) && !$('eraser').contains(t)) { closeEraser(); closed = true; }
      if (tapOpen() && !$('tap-menu').contains(t)) { closeTapMenu(); closed = true; }
      if (colsOpen && !$('sel-colours').contains(t)) { colsOpen = false; placeSelMenu(); }
      if (closed && $('scroller').contains(t) && e.pointerType !== 'pen') { e.preventDefault(); e.stopPropagation(); }
    }, true);
    addEventListener('keydown', arrowKeys);
    addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      const a = document.activeElement;
      const back = (box, btn) => { if (box.contains(a)) btn.focus(); };
      if (menuOpen()) { back($('menu'), $('menu-btn')); closeMenu(); }
      if (panelOpen()) { back($('panel-wrap'), $('pen')); closePanel(); }
      if (eraserOpen()) { back($('eraser-panel'), $('eraser')); closeEraser(); }
      if (tapOpen()) closeTapMenu();
    });

    // Home
    B.init({ render: renderHome, toast, calm });
    tap($('import'), () => $('import-file').click());
    $('import-file').addEventListener('change', async e => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const id = await F.importFile(file);
        location.hash = '#/page/' + id;
      } catch (err) {
        toast(err.message || 'Couldn’t import that file.');
      }
    });

    // Saving when leaving
    $('scroller').addEventListener('scroll', () => P.viewChanged(), { passive: true });
    addEventListener('pagehide', () => P.flush());
    // Back in front: another tab may have copied meanwhile.
    const reloadClip = () => S.kvGet('clip').then(v => {
      X.loadClip(v);
      $('tap-menu').querySelector('[data-a=paste]').disabled = !X.canPaste();
    });
    addEventListener('focus', reloadClip);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { reloadClip(); if (atHome()) scheduleHome(); return; }
      P.flush();
      P.saveThumb();
    });

    // Light and dark
    const theme = () => { C.readTheme(); C.render(); refresh(); if (panelOpen()) renderPanel(); scheduleHome(); if (!$('boot')) drawBoard(true); };
    darkMq.addEventListener ? darkMq.addEventListener('change', theme) : darkMq.addListener(theme);

    // Other tabs
    S.onMessage(msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ops' && Array.isArray(msg.ops)) { P.applyRemote(msg.page, msg.ops); scheduleHome(); }
      else if (msg.type === 'begin') P.remoteBegin(msg);
      else if (msg.type === 'pts') P.remotePoints(msg);
      else if (msg.type === 'cancel') P.remoteCancel(msg);
      else if (msg.type === 'kv') loadSettings();
      else if (msg.type === 'page') {
        P.reloadRecord(msg.id).then(r => {
          const cur = P.current();
          if (!r || !r.binned || !cur || cur.id !== r.id) return;
          return P.close().then(() => { location.hash = '#/'; toast('This board was moved to the bin in another tab.'); });
        });
        scheduleHome();
      }
      else if (msg.type === 'deleted') {
        const cur = P.current();
        if (cur && cur.id === msg.id) { P.close().then(() => { location.hash = '#/'; toast('This board was deleted in another tab.'); }); }
        scheduleHome();
      }
    });

    addEventListener('hashchange', route);
  }

  // Pens and Draw with are per device, shared by its tabs.
  async function loadSettings() {
    pens = M.loadPens(await S.kvGet('pens'));
    const ix = await S.kvGet('pen');
    penIx = Number.isInteger(ix) && pens[ix] ? ix : 0;
    inputMode = (await S.kvGet('input')) === 'pencil' ? 'pencil' : 'finger';
    renderInput();
    pencilPrompted = !!(await S.kvGet('pencilPrompted'));
    if (!$('bar').classList.contains('dragging')) setCorner(await S.kvGet('corner'));
    undoHinted = !!(await S.kvGet('undoHinted'));
    holdHinted = !!(await S.kvGet('holdHinted'));
    scrollHinted = !!(await S.kvGet('scrollHinted'));
    installHinted = !!(await S.kvGet('installHinted'));
    X.loadClip(await S.kvGet('clip'));
    Elab.pair.relayDown(!!(await S.kvGet('relayDown')));
    const nm = await S.kvGet('name');
    myName = typeof nm === 'string' ? nm : '';
    if (myName !== P.deviceName()) P.setMyName(myName);
    const er = await S.kvGet('eraser');
    if (er && typeof er === 'object') {
      eraseMode = er.mode === 'area' ? 'area' : 'stroke';
      eraseSize = Number.isInteger(er.size) && er.size >= 0 && er.size < 3 ? er.size : 1;
      eraseSizes = ERASE_SIZES.map((r, i) => { const v = Array.isArray(er.sizes) ? er.sizes[i] : r; return Number.isFinite(v) ? Math.min(ERASE_MAX, Math.max(ERASE_MIN, v)) : r; });
    }
    if (eraserOpen()) renderEraser();
    refresh();
    if (panelOpen()) renderPanel();
  }

  async function boot() {
    C.init($('c'), $('live'), $('tip'), $('scroller'), $('space'));
    I.init($('scroller'));
    wire();
    refresh();

    await S.open();
    client = S.client();
    try { await S.migratePaper(innerWidth, client); } catch (e) { console.warn('Elaboramus: Paper migration failed', e); }

    await loadSettings();
    setupSysUndo();
    P.onAction(() => { if (tool === 'pen') drewAt = performance.now(); });
    P.onAction(() => { if (!maybeScrollHint()) maybeHoldHint(); });
    const first = route();
    offline();
    await first;
  }

  // The service worker (sw.js) keeps a copy of the app so it opens and draws
  // with no network. Only over HTTPS (or localhost), never from a file.
  function offline() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext || location.protocol === 'file:') return;
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('Elaboramus: offline copy unavailable', e));
  }

  window.Elab.ui = {
    tool: () => tool, pen, setTool, tip, tips: Object.keys(TIPS),
    eraser: () => ({ mode: eraseMode, r: eraseSizes[eraseSize] }), selectPen, refresh, toast,
    inputMode: () => inputMode, pencilSeen, fingerTap, holdMenu, undo, redo,
    selectionChanged: placeSelMenu,
    peersChanged, goToPage, closeMenu,
    scrollHintSeen: scrollSeen,
    undoHintSeen() { if (!undoHinted) { undoHinted = true; S.kvSet('undoHinted', true); } },
  };
  boot().catch(e => console.error('Elaboramus: start-up failed', e)).then(booted);
})();
