/* Elaboramus bin: the can in the corner of Home. A page carried over it and
   let go drops in without a question, because nothing is lost yet: its record
   is marked `binned` (the time) and its strokes stay. The last three stick out
   of the top. Pressed, it shows what is inside: press a page to put it back, or
   Empty bin, which asks once; only then is anything deleted. Adapted from
   Orimono's bin. */
(function () {
  'use strict';
  const S = Elab.store;
  const $ = id => document.getElementById(id);

  let home = null;                     // from ui.js: { render, toast, calm }
  let pages = [], drawn = null, urls = [];   // binned page records, oldest first

  const hrefOf = id => '#/page/' + id;
  const idOf = card => card.getAttribute('href').slice(hrefOf('').length);
  const cards = () => [...$('grid').querySelectorAll('a.card')];
  const isOpen = () => !$('bin-pop').hidden;

  // ---------- drawing ----------
  const SPOTS = [{ x: 22, r: -20 }, { x: 41, r: 16 }, { x: 31, r: -4 }];   // in the can's 64 x 72 drawing

  function picture(rec, url) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.dataset.page = rec.id;
    img.onerror = () => img.removeAttribute('src');
    if (url) img.src = url;
    return img;
  }

  // Show these pages in the bin. Called whenever Home is drawn; does nothing
  // when they are the ones already showing.
  function draw(list) {
    pages = list.slice().sort((a, b) => a.binned - b.binned);
    const key = pages.map(r => [r.id, r.binned, r.thumbKey, r.name].join('|')).join('\n');
    if (key === drawn) return;
    drawn = key;
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    const n = pages.length;
    const url = new Map();
    for (const r of pages) if (r.thumb instanceof ArrayBuffer) {
      const u = URL.createObjectURL(new Blob([r.thumb], { type: 'image/png' }));
      urls.push(u);
      url.set(r.id, u);
    }

    const last = pages.slice(-3), spots = SPOTS.slice(3 - last.length);
    $('bin-scraps').replaceChildren(...last.map((r, i) => {
      const el = document.createElement('span');
      el.style.left = (spots[i].x / 64) * 100 + '%';
      el.style.transform = 'translateX(-50%) rotate(' + spots[i].r + 'deg) skewX(' + spots[i].r / 3 + 'deg)';
      el.append(picture(r, url.get(r.id)));
      return el;
    }));

    $('bin-items').replaceChildren(...pages.slice().reverse().map((r, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', 'Put back ' + (Elab.model.pageName(r) || 'board ' + (i + 1) + ' of ' + n));
      const th = document.createElement('span');
      th.className = 'thumb';
      th.append(picture(r, url.get(r.id)));
      const back = document.createElement('span');
      back.className = 'back';
      back.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>';
      th.append(back);
      b.append(th);
      const named = Elab.model.pageName(r);
      if (named) {
        const nm = document.createElement('span');
        nm.className = 'name';
        nm.textContent = named;
        b.append(nm);
      }
      b.addEventListener('click', e => putBack(r.id, th.getBoundingClientRect(), e.detail === 0));
      return b;
    }));
    $('bin-none').hidden = n > 0;
    $('bin-hint').hidden = !n;
    $('bin').setAttribute('aria-label', n ? 'Bin, ' + n + (n === 1 ? ' board' : ' boards') : 'Bin, empty');
    unsure();                          // the question was about what was inside before
  }
  // The images showing a page in the bin, for a thumbnail that needs redrawing.
  const images = id => [...$('bin-wrap').querySelectorAll('img')].filter(i => i.dataset.page === id);

  // Play a short animation on the can again, even if it is still running.
  function play(name) {
    const b = $('bin');
    b.classList.remove(name);
    void b.offsetWidth;
    b.classList.add(name);
  }

  // Redraw Home, sliding the cards from where they were to where they are now.
  // `from`: { id, rect } for a card that comes from somewhere else.
  async function slide(from) {
    const was = new Map(cards().map(c => [idOf(c), c.getBoundingClientRect()]));
    if (from) was.set(from.id, from.rect);
    const nb = $('grid').querySelector('.card-new');
    const nbWas = nb && nb.getBoundingClientRect();
    await home.render();
    if (home.calm()) return;
    const go = (el, a) => {
      const b = el.getBoundingClientRect(), dx = a.left - b.left, dy = a.top - b.top, k = a.width / b.width;
      if (!dx && !dy) return;
      el.animate([{ transformOrigin: '0 0', transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + k + ')' }, { transformOrigin: '0 0', transform: 'none' }],
        { duration: 300, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    };
    for (const c of cards()) { const a = was.get(idOf(c)); if (a) go(c, a); }
    const now = $('grid').querySelector('.card-new');
    if (now && nbWas) go(now, nbWas);
  }

  // ---------- in, back, and gone ----------
  async function throwIn(id) {
    const r = await S.updatePage(id, x => { x.binned = Date.now(); });
    await slide();
    if (r) play('gulp');
    else home.toast('Couldn’t move the board to the bin.');
  }

  async function putBack(id, rect, byKey) {
    const r = await S.updatePage(id, x => { delete x.binned; });
    await slide(r ? { id, rect } : null);
    if (!pages.length) close();
    if (byKey) (isOpen() ? $('bin-items').querySelector('button') : $('bin')).focus();
  }

  async function empty() {
    const ids = pages.map(r => r.id);
    close();
    if (!home.calm()) {                // what sticks out sinks to the bottom
      $('bin').classList.add('emptying');
      await new Promise(res => setTimeout(res, 300));
    }
    try {
      for (const id of ids) await S.deletePage(id, true);   // only what is still in the bin
    } catch (e) {
      home.toast('Couldn’t empty the bin.');
    }
    await home.render();
    $('bin').classList.remove('emptying');
  }

  // ---------- the window ----------
  function open() {
    unsure();
    $('bin-hint').textContent = (matchMedia('(hover: hover) and (pointer: fine)').matches ? 'Click' : 'Tap') + ' one to put it back';
    $('bin-pop').hidden = false;
    $('bin-wrap').classList.add('open');
    $('bin').setAttribute('aria-expanded', 'true');
  }
  function close() {
    $('bin-pop').hidden = true;
    $('bin-wrap').classList.remove('open');
    $('bin').setAttribute('aria-expanded', 'false');
  }
  function unsure() {
    $('bin-sure').hidden = true;
    $('bin-row').hidden = !pages.length;
  }
  function ask() {
    const n = pages.length;
    $('bin-what').textContent = n === 1 ? 'Gone for good?' : 'All ' + n + ', gone for good?';
    $('bin-row').hidden = true;
    $('bin-sure').hidden = false;
    $('bin-keep').focus({ preventScroll: true });          // the safe answer has the keys
  }

  // ---------- carrying a page ----------
  // A mouse picks a card up as soon as it moves. A finger or Pencil rests on it
  // for a moment first (or swipes sideways, which never scrolls), because
  // moving up or down scrolls Home. While a card is held, Home isn't redrawn.
  const HOLD_MS = 320, SLOP = 6, NEAR = 16;
  let press = null;     // { id, card, thumb, pointer, x, y, lifted, timer, ghost, over }
  let missed = false, quietUntil = 0;

  const busy = () => { if (press) missed = true; return !!press; };

  function overBin(x, y) {
    const b = $('bin-wrap').getBoundingClientRect();
    return Math.hypot(x - (b.left + b.width / 2), y - (b.top + b.height / 2)) < b.width / 2 + NEAR;
  }

  function down(e) {
    const card = e.target.closest('a.card');
    if (press || !card || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const p = press = { id: idOf(card), card, thumb: card.querySelector('.thumb'), pointer: e.pointerId, x: e.clientX, y: e.clientY, lifted: e.pointerType === 'mouse', timer: 0, ghost: null, over: false };
    if (!p.lifted) p.timer = setTimeout(() => { p.lifted = p.held = true; card.classList.add('lifted'); }, HOLD_MS);
  }

  function move(e) {
    const p = press;
    if (!p || e.pointerId !== p.pointer) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (!p.ghost) {
      if (Math.hypot(dx, dy) <= SLOP) return;
      if (!p.lifted && Math.abs(dx) <= Math.abs(dy)) { finish(); return; }   // a scroll
      p.lifted = true;
      pickUp(p);
    }
    p.ghost.style.translate = dx + 'px ' + dy + 'px';
    const over = overBin(e.clientX, e.clientY);
    if (over !== p.over) {
      // Over the bin the page shrinks around the finger, so the bin stays in sight.
      p.over = over;
      p.ghost.style.scale = over ? String(44 / p.w) : '';
      p.ghost.classList.toggle('small', over);
      $('bin').classList.toggle('over', over);
    }
  }

  function pickUp(p) {
    clearTimeout(p.timer);
    p.card.classList.remove('lifted');
    close();
    const r = p.thumb.getBoundingClientRect();
    const g = p.ghost = p.thumb.cloneNode(true);
    p.w = r.width;
    g.classList.add('carried');
    g.setAttribute('aria-hidden', 'true');
    Object.assign(g.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
      transformOrigin: p.x - r.left + 'px ' + (p.y - r.top) + 'px' });
    document.body.append(g);
    document.body.classList.add('carrying');
    p.card.classList.add('away');
    try { $('grid').setPointerCapture(p.pointer); } catch (err) {}
  }

  // The press is over: the card is a plain card again. Returns the carried copy.
  function finish() {
    const p = press;
    press = null;
    clearTimeout(p.timer);
    p.card.classList.remove('lifted');
    document.body.classList.remove('carrying');
    $('bin').classList.remove('over');
    if (p.held || p.ghost) quietUntil = performance.now() + 400;   // the click that may follow isn't a tap
    return p;
  }

  function leave(g, to, ms) {
    if (home.calm()) { g.remove(); return Promise.resolve(); }
    return g.animate(to, { duration: ms, easing: 'ease-in-out', fill: 'forwards' }).finished.catch(() => {}).then(() => g.remove());
  }

  async function up(e) {
    if (!press || e.pointerId !== press.pointer) return;
    await drop(e.type === 'pointerup');
  }
  async function drop(let_go) {
    const p = finish();
    if (p.ghost) {
      if (p.over && let_go) {
        const b = $('bin-wrap').getBoundingClientRect();
        const x = b.left + b.width / 2 - p.x, y = b.top + b.height * 0.2 - p.y;
        missed = false;                // throwIn draws Home
        await leave(p.ghost, [{}, { translate: x + 'px ' + (y - 18) + 'px', offset: 0.55 }, { translate: x + 'px ' + (y + 12) + 'px', opacity: 0 }], 260);
        await throwIn(p.id);
        p.card.classList.remove('away');   // if it couldn't go and Home wasn't redrawn
        return;
      }
      await leave(p.ghost, [{}, { translate: '0px 0px', scale: '1', opacity: 1 }], 200);
      p.card.classList.remove('away');
    }
    if (missed) { missed = false; home.render(); }
  }

  // ---------- wiring ----------
  function init(h) {
    home = h;
    const grid = $('grid');
    grid.addEventListener('pointerdown', down);
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
    // Lifted: the finger carries the page instead of scrolling Home.
    grid.addEventListener('touchmove', e => { if (press && press.lifted && e.cancelable) e.preventDefault(); }, { passive: false });
    grid.addEventListener('contextmenu', e => { if (press && press.pointer !== undefined && (press.held || press.ghost)) e.preventDefault(); });
    grid.addEventListener('dragstart', e => e.preventDefault());
    grid.addEventListener('click', e => {
      if (e.detail !== 0 && performance.now() < quietUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    // Delete on a focused card throws it in, and focus moves to the next one.
    grid.addEventListener('keydown', async e => {
      const card = e.target.closest('a.card');
      if (!card || press || e.repeat || (e.key !== 'Delete' && e.key !== 'Backspace')) return;
      e.preventDefault();
      const i = cards().indexOf(card);
      await throwIn(idOf(card));
      const left = cards();
      (left[Math.min(i, left.length - 1)] || grid.querySelector('.card-new')).focus();
    });

    $('bin').addEventListener('click', e => {
      if (isOpen()) { close(); return; }
      open();
      const first = $('bin-items').querySelector('button');
      if (e.detail === 0 && first) first.focus();
    });
    $('bin').addEventListener('animationend', () => $('bin').classList.remove('gulp'));
    $('bin-empty').addEventListener('click', ask);
    $('bin-keep').addEventListener('click', () => { unsure(); $('bin-empty').focus({ preventScroll: true }); });
    $('bin-yes').addEventListener('click', empty);
    document.addEventListener('pointerdown', e => { if (isOpen() && !$('bin-wrap').contains(e.target)) close(); }, true);
    addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (press) { drop(false); return; }
      if (!isOpen()) return;
      if (!$('bin-sure').hidden) { unsure(); $('bin-empty').focus(); return; }
      const inside = $('bin-pop').contains(document.activeElement);
      close();
      if (inside) $('bin').focus();
    });
  }

  window.Elab.bin = { init, draw, images, busy, close };
})();
