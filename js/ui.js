/* Elaboramus UI: routing (#/ for Home, #/page/<id>), the Home grid, the
   three-button toolbar, the pen panel, the page menu, toasts and prompts, pen
   settings kept per device, light and dark, messages from other tabs, and
   start-up. */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas, P = Elab.page, I = Elab.input, F = Elab.files;
  const $ = id => document.getElementById(id);

  // Width presets in page units, and their dots in the panel (CSS px).
  const PRESETS = [
    { name: 'Fine', w: 1.2, dot: 4 },
    { name: 'Medium', w: 2.2, dot: 8 },
    { name: 'Bold', w: 4.5, dot: 13 },
    { name: 'Broad', w: 9, dot: 20 },
  ];
  const W_MIN = 0.8, W_MAX = 14, MAX_PENS = 3;
  const defaultPens = () => [
    { c: '#1d1d1fff', w: 2.2, pr: true },            // Pen 1: ink, medium, pressure on
    { c: '#c26a128c', w: 9, pr: false },             // Pen 2: orange at 55%, broad, pressure off
  ];
  const defaultSlots = () => ['#1d1d1fff', '#2554c7ff', '#2f8f4eff', '#b8891aff', '#c93a2eff', '#c26a128c'];

  let tool = 'pen', pens = defaultPens(), penIx = 0, slots = defaultSlots();
  let inputMode = 'finger', pencilPrompted = false, undoHinted = false, client = '';
  let fineOpen = false, removing = -1;
  const pen = () => pens[penIx] || pens[0];
  const atHome = () => document.body.classList.contains('at-home');

  // ---------- toolbar ----------
  function setTool(t) {
    tool = t;
    if (t !== 'pen') closePanel();
    refresh();
  }
  function selectPen(ix) {
    if (!pens[ix]) return;
    penIx = ix; tool = 'pen';
    savePens(); refresh(); renderPanel();
  }

  function refresh() {
    const p = pen();
    const pb = $('pen'), eb = $('eraser');
    pb.classList.toggle('on', tool === 'pen'); pb.setAttribute('aria-pressed', tool === 'pen');
    eb.classList.toggle('on', tool === 'eraser'); eb.setAttribute('aria-pressed', tool === 'eraser');
    $('pen-bar').style.background = C.show(p.c);
    const rec = P.current();
    if (rec) {
      if ($('menu-rename').hidden) $('menu-name').textContent = rec.name;
      $('menu-sub').textContent = edited(rec.edited);
      document.title = rec.name + ' · Elaboramus';
    }
  }

  // Settings are per device: other tabs reload them.
  function saveKv(k, v) { return S.kvSet(k, v).then(() => S.announce({ type: 'kv' })); }
  function savePens() { S.kvSet('pens', pens); saveKv('pen', penIx); }
  function dim(on) { $('bar').classList.toggle('dim', on); }

  // ---------- pen panel ----------
  const panelOpen = () => !$('panel-wrap').hidden;
  function openPanel() {
    closeMenu();
    fineOpen = false; removing = -1;
    renderPanel();
    $('panel-wrap').hidden = false;
    $('pen').setAttribute('aria-expanded', 'true');
  }
  function closePanel() {
    $('panel-wrap').hidden = true;
    $('pen').setAttribute('aria-expanded', 'false');
    removing = -1;
  }

  const near = (a, b) => Math.abs(a - b) < 0.01;
  const selSlot = () => slots.indexOf(pen().c);
  const pencilIcon = '<svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1.2-4.4L15.8 5a2 2 0 0 1 2.8 0l.4.4a2 2 0 0 1 0 2.8L8.4 18.8z"/></svg>';

  // A pen with pressure has a pointed nib; without, a flat marker tip.
  function penSvg(p) {
    const ink = C.show(p.c);
    const tip = p.pr
      ? `<path d="M20 2l3 10h-6z" fill="${ink}"/><path d="M17 12h6l7 26H10z" fill="var(--pen-body)"/>`
      : `<rect x="18.5" y="2" width="3" height="12" fill="${ink}"/><path d="M15 14h10v10h4v14H11V24h4z" fill="var(--pen-body)"/>`;
    return `<svg width="40" height="118" viewBox="0 0 40 118" aria-hidden="true">${tip}` +
      `<rect x="10" y="38" width="20" height="82" rx="2" fill="var(--pen-body)"/><rect x="10" y="60" width="20" height="6" fill="${ink}"/></svg>`;
  }

  // Colour inputs differ: some take #rrggbbaa (with the alpha attribute), older ones only #rrggbb.
  function setColorInput(inp, hex8) {
    inp.value = hex8;
    if (inp.value.toLowerCase() !== hex8) inp.value = hex8.slice(0, 7);
  }

  function renderPanel() {
    const p = pen();
    // Width presets: tap to choose, tap the chosen one again to fine-tune.
    const widths = $('widths');
    widths.replaceChildren(...PRESETS.map(pr => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      const on = near(p.w, pr.w);
      b.setAttribute('aria-checked', on);
      b.setAttribute('aria-label', on ? pr.name + ', selected. Tap again to fine-tune' : pr.name);
      b.innerHTML = `<span style="width:${pr.dot}px;height:${pr.dot}px"></span>`;
      b.addEventListener('click', () => {
        if (near(pen().w, pr.w)) fineOpen = !fineOpen;
        else { pen().w = pr.w; fineOpen = false; savePens(); }
        tool = 'pen'; refresh(); renderPanel();
      });
      return b;
    }));
    $('fine').hidden = !fineOpen;
    $('fine-range').value = p.w;
    $('fine-val').textContent = p.w.toFixed(1);
    $('pressure').checked = !!p.pr;

    // Colour slots: only the selected one is a colour input, since iOS Safari
    // won't open the picker from script.
    const sel = selSlot();
    $('slots').replaceChildren(...slots.map((c, i) => {
      const shown = C.show(c);
      if (i === sel) {
        const l = document.createElement('label');
        l.className = 'slot sel';
        l.setAttribute('aria-label', 'Colour ' + (i + 1) + ', selected. Tap again to change this colour');
        l.innerHTML = `<span class="sw" style="background:${shown}"></span><span class="badge">${pencilIcon}</span>`;
        const inp = document.createElement('input');
        inp.type = 'color';
        inp.setAttribute('alpha', '');
        inp.setAttribute('colorspace', 'display-p3');
        setColorInput(inp, c);
        inp.addEventListener('input', () => pickColor(i, inp, false));
        inp.addEventListener('change', () => pickColor(i, inp, true));
        l.prepend(inp);
        return l;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'slot';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.setAttribute('aria-label', 'Colour ' + (i + 1));
      b.innerHTML = `<span class="sw" style="background:${shown}"></span>`;
      b.addEventListener('click', () => { pen().c = slots[i]; tool = 'pen'; savePens(); refresh(); renderPanel(); });
      return b;
    }));

    // Pens: tap to choose, long-press to remove, dashed slot to add.
    const kids = pens.map((pp, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pen';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', i === penIx);
      b.setAttribute('aria-label', 'Pen ' + (i + 1) + ', pressure ' + (pp.pr ? 'on' : 'off'));
      b.innerHTML = penSvg(pp);
      let t = 0, long = false;
      b.addEventListener('pointerdown', () => {
        long = false;
        clearTimeout(t);
        if (pens.length > 1) t = setTimeout(() => { long = true; removing = i; renderPanel(); }, 500);
      });
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, () => clearTimeout(t));
      b.addEventListener('click', e => {
        if (long) { e.preventDefault(); return; }
        removing = -1;
        selectPen(i);
      });
      if (i === removing) {
        const r = document.createElement('button');
        r.type = 'button';
        r.className = 'remove';
        r.textContent = 'Remove';
        r.setAttribute('aria-label', 'Remove pen ' + (i + 1));
        r.addEventListener('click', e => { e.stopPropagation(); removePen(i); });
        const wrap = document.createElement('div');
        wrap.style.position = 'relative';
        wrap.append(b, r);
        return wrap;
      }
      return b;
    });
    if (pens.length < MAX_PENS) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'add';
      add.setAttribute('aria-label', 'Add a pen');
      add.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
      add.addEventListener('click', () => {
        pens.push({ ...pen() });
        selectPen(pens.length - 1);
      });
      kids.push(add);
    }
    $('pens').replaceChildren(...kids);

    // Draw with
    for (const b of document.querySelectorAll('#drawwith button')) b.setAttribute('aria-checked', b.dataset.m === inputMode);
    $('foot-hint').textContent = inputMode === 'finger' ? 'Two fingers scroll' : 'One finger scrolls';
  }

  // The picked colour replaces the slot and becomes the active pen's colour.
  // While the picker is open, update in place (re-rendering would close it).
  function pickColor(i, inp, done) {
    const prevAlpha = parseInt(slots[i].slice(7, 9), 16) / 255;
    const c = M.parseCssColor(inp.value, prevAlpha);
    if (!c) return;
    slots[i] = c;
    pen().c = c;
    const sw = inp.parentElement.querySelector('.sw');
    if (sw) sw.style.background = C.show(c);
    refresh();
    const ps = $('pens').querySelectorAll('.pen');
    if (ps[penIx]) ps[penIx].innerHTML = penSvg(pen());
    if (done) { S.kvSet('slots', slots); savePens(); }
  }

  function removePen(i) {
    if (pens.length < 2) return;
    pens.splice(i, 1);
    if (penIx >= pens.length || penIx > i) penIx = Math.max(0, penIx - 1);
    removing = -1;
    savePens(); refresh(); renderPanel();
  }

  function setInputMode(m) {
    inputMode = m === 'pencil' ? 'pencil' : 'finger';
    saveKv('input', inputMode);
    if (panelOpen()) renderPanel();
  }

  // ---------- first-use prompts ----------
  function pencilSeen() {
    if (pencilPrompted || inputMode === 'pencil') return;
    pencilPrompted = true;
    S.kvSet('pencilPrompted', true);
    $('prompt').hidden = false;
  }
  // Shown once, after the first action on a device where fingers have touched the page.
  let touched = false;
  addEventListener('pointerdown', e => { if (e.pointerType === 'touch') touched = true; }, true);
  function maybeUndoHint() {
    if (undoHinted || !touched) return;
    undoHinted = true;
    S.kvSet('undoHinted', true);
    toast('Tap with two fingers to undo');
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
      if (e.inputType === 'historyUndo') { e.preventDefault(); P.undo(); }
      else if (e.inputType === 'historyRedo') { e.preventDefault(); P.redo(); }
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
  function toast(text) {
    const t = $('toast');
    t.textContent = text; t.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { t.hidden = true; }, 4000);
  }

  // ---------- Home ----------
  let urls = [], homeT = 0, homeGen = 0;
  const thumbKeyFor = rec => (C.isDark() ? 'd' : 'l') + ':' + (rec.clock || 0);

  function scheduleHome() {
    if (!atHome()) return;
    clearTimeout(homeT);
    homeT = setTimeout(renderHome, 250);
  }

  async function renderHome() {
    const gen = ++homeGen;
    const pages = (await S.getPages()).sort((a, b) => (b.edited || 0) - (a.edited || 0));
    if (gen !== homeGen) return;
    $('count').textContent = pages.length === 1 ? '1 page' : pages.length + ' pages';
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    const grid = $('grid');
    const frag = document.createDocumentFragment();
    const stale = [];
    for (const rec of pages) {
      const a = document.createElement('a');
      a.className = 'card';
      a.href = '#/page/' + rec.id;
      const th = document.createElement('div');
      th.className = 'thumb';
      const img = document.createElement('img');
      img.alt = '';
      if (rec.thumb instanceof Blob) {
        const u = URL.createObjectURL(rec.thumb);
        urls.push(u);
        img.src = u;
      }
      th.append(img);
      if (!(rec.thumb instanceof Blob) || rec.thumbKey !== thumbKeyFor(rec)) stale.push([rec, img]);
      const text = document.createElement('div');
      text.className = 'card-text';
      const name = document.createElement('span');
      name.className = 'name'; name.textContent = rec.name;
      const when = document.createElement('span');
      when.className = 'when'; when.textContent = edited(rec.edited);
      text.append(name, when);
      a.append(th, text);
      frag.append(a);
    }
    const nb = document.createElement('button');
    nb.type = 'button';
    nb.className = 'card card-new';
    nb.innerHTML = '<span class="thumb"><svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></span><span class="card-text"><span class="name">New page</span></span>';
    nb.addEventListener('click', newPage);
    frag.append(nb);
    grid.replaceChildren(frag);
    // Pages without a thumbnail for this look (new, imported, migrated, or
    // changed in another tab) get one drawn from their strokes.
    for (const [rec, img] of stale) {
      if (gen !== homeGen || !atHome()) return;
      const data = await S.loadPage(rec.id);
      const blob = await C.thumbnail(data.strokes);
      if (!blob || gen !== homeGen) return;
      const key = thumbKeyFor(rec);
      await S.updatePage(rec.id, r => { r.thumb = blob; r.thumbKey = key; });
      const u = URL.createObjectURL(blob);
      urls.push(u);
      img.src = u;
    }
  }

  async function newPage() {
    const now = Date.now();
    const rec = { id: M.newPageId(), name: 'Untitled', created: now, edited: now, clock: 0, view: null };
    await S.putPage(rec);
    location.hash = '#/page/' + rec.id;
  }

  // ---------- routing ----------
  let routing = Promise.resolve();
  function route() { routing = routing.then(doRoute, doRoute).catch(e => console.warn('Elaboramus: route failed', e)); }

  async function doRoute() {
    const m = /^#\/page\/([0-9a-z]{10})$/.exec(location.hash);
    const want = m ? m[1] : null;
    const cur = P.current();
    if (cur && cur.id === want) { showPage(); return; }
    closeMenu();
    closePanel();
    if (cur) await P.close();
    if (want) {
      const rec = await S.getPage(want);
      if (rec) {
        await P.open(rec, client);
        S.kvSet('lastPage', want);
        showPage();
        return;
      }
      history.replaceState(null, '', '#/');
    }
    document.body.classList.add('at-home');
    document.title = 'Elaboramus';
    await renderHome();
  }

  function showPage() {
    document.body.classList.remove('at-home');
    C.render();
    refresh();
  }

  // ---------- page menu ----------
  const menuOpen = () => !$('menu').hidden;
  function openMenu() {
    closePanel();
    $('menu').hidden = false;
    $('menu-btn').setAttribute('aria-expanded', 'true');
    $('menu-btn').classList.add('on');
    refresh();
  }
  function closeMenu() {
    if ($('menu-rename').hidden === false) finishRename(true);
    $('menu').hidden = true;
    $('export-row').hidden = true;
    $('m-export').setAttribute('aria-expanded', 'false');
    $('menu-btn').setAttribute('aria-expanded', 'false');
    $('menu-btn').classList.remove('on');
  }

  function startRename() {
    const rec = P.current();
    if (!rec) return;
    const inp = $('menu-rename');
    inp.value = rec.name;
    $('menu-name').hidden = true;
    inp.hidden = false;
    inp.focus();
    inp.select();
  }
  function finishRename(save) {
    const inp = $('menu-rename');
    if (inp.hidden) return;
    inp.hidden = true;
    $('menu-name').hidden = false;
    if (save && inp.value.trim() && P.current() && inp.value.trim() !== P.current().name) P.rename(inp.value);
    refresh();
  }

  async function deletePage() {
    const rec = P.current();
    if (!rec) return;
    if (!confirm('Delete “' + rec.name + '”? This can’t be undone.')) return;
    closeMenu();
    const id = rec.id;
    await P.close();
    await S.deletePage(id);
    location.hash = '#/';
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
    tap($('pen'), () => {
      if (tool === 'pen') { panelOpen() ? closePanel() : openPanel(); }
      else setTool('pen');
    });
    tap($('eraser'), () => setTool('eraser'));
    $('fine-range').addEventListener('input', e => {
      const w = Math.min(W_MAX, Math.max(W_MIN, Number(e.target.value)));
      pen().w = Math.round(w * 10) / 10;
      $('fine-val').textContent = pen().w.toFixed(1);
      for (const b of $('widths').children) b.setAttribute('aria-checked', 'false');
      refresh();
    });
    $('fine-range').addEventListener('change', () => { savePens(); renderPanel(); });
    $('pressure').addEventListener('change', e => { pen().pr = e.target.checked; savePens(); renderPanel(); });
    for (const b of document.querySelectorAll('#drawwith button')) tap(b, () => setInputMode(b.dataset.m));
    tap($('prompt-yes'), () => { $('prompt').hidden = true; setInputMode('pencil'); toast('Apple Pencil draws; fingers scroll. Change it in the pen settings.'); });
    tap($('prompt-no'), () => { $('prompt').hidden = true; });
    $('panel').addEventListener('click', e => {
      if (removing >= 0 && !e.target.closest('.remove')) { removing = -1; renderPanel(); }
    });

    // Page menu
    tap($('menu-btn'), () => (menuOpen() ? closeMenu() : openMenu()));
    tap($('m-rename'), startRename);
    tap($('m-export'), () => {
      const row = $('export-row');
      row.hidden = !row.hidden;
      $('m-export').setAttribute('aria-expanded', String(!row.hidden));
    });
    for (const b of document.querySelectorAll('#export-row button')) tap(b, () => exportAs(b.dataset.x));
    tap($('m-delete'), deletePage);
    $('menu-rename').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRename(false); }
    });
    $('menu-rename').addEventListener('blur', () => finishRename(true));
    // A tap outside the menu closes it, and doesn't also draw.
    // A tap outside the menu or the pen panel closes it, and doesn't also draw.
    document.addEventListener('pointerdown', e => {
      const t = e.target;
      let closed = false;
      if (menuOpen() && !$('menu').contains(t) && !$('menu-btn').contains(t)) { closeMenu(); closed = true; }
      if (panelOpen() && !$('panel-wrap').contains(t) && !$('pen').contains(t)) { closePanel(); closed = true; }
      if (closed && $('scroller').contains(t)) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (menuOpen()) closeMenu();
      if (panelOpen()) closePanel();
    });

    // Home
    tap($('new'), newPage);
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
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { if (atHome()) scheduleHome(); return; }
      P.flush();
      P.saveThumb();
    });

    // Light and dark
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const theme = () => { C.readTheme(); C.render(); refresh(); if (panelOpen()) renderPanel(); scheduleHome(); };
    mq.addEventListener ? mq.addEventListener('change', theme) : mq.addListener(theme);

    // Other tabs
    S.onMessage(msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ops' && Array.isArray(msg.ops)) { P.applyRemote(msg.page, msg.ops); scheduleHome(); }
      else if (msg.type === 'begin') P.remoteBegin(msg);
      else if (msg.type === 'pts') P.remotePoints(msg);
      else if (msg.type === 'cancel') P.remoteCancel(msg);
      else if (msg.type === 'kv') loadSettings();
      else if (msg.type === 'page') { P.reloadRecord(msg.id); scheduleHome(); }
      else if (msg.type === 'deleted') {
        const cur = P.current();
        if (cur && cur.id === msg.id) { P.close().then(() => { location.hash = '#/'; toast('This page was deleted in another tab.'); }); }
        scheduleHome();
      }
    });

    addEventListener('hashchange', route);
  }

  // Pens, colour slots and Draw with are per device, shared by its tabs.
  async function loadSettings() {
    const ps = await S.kvGet('pens');
    if (Array.isArray(ps) && ps.length) pens = ps.slice(0, MAX_PENS).map(p => ({ c: M.toHex8(p.c), w: Number(p.w) || 2.2, pr: p.pr !== false }));
    const ix = await S.kvGet('pen');
    penIx = Number.isInteger(ix) && pens[ix] ? ix : 0;
    const sl = await S.kvGet('slots');
    if (Array.isArray(sl) && sl.length === 6) slots = sl.map(M.toHex8);
    inputMode = (await S.kvGet('input')) === 'pencil' ? 'pencil' : 'finger';
    pencilPrompted = !!(await S.kvGet('pencilPrompted'));
    undoHinted = !!(await S.kvGet('undoHinted'));
    refresh();
    if (panelOpen()) renderPanel();
  }

  async function boot() {
    C.init($('c'), $('scroller'), $('space'));
    I.init($('scroller'));
    wire();
    refresh();

    await S.open();
    client = S.client();
    try { await S.migratePaper(innerWidth, client); } catch (e) { console.warn('Elaboramus: Paper migration failed', e); }

    await loadSettings();
    setupSysUndo();
    P.onAction(maybeUndoHint);
    route();
  }

  window.Elab.ui = {
    tool: () => tool, pen, setTool, selectPen, refresh, dim, toast,
    inputMode: () => inputMode, pencilSeen,
    fingerTap() {}, longPress() {},          // the finger tap menu and lasso arrive in milestone 4
    undoHintSeen() { if (!undoHinted) { undoHinted = true; S.kvSet('undoHinted', true); } },
  };
  boot();
})();
