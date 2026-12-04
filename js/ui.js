/* Elaboramus UI: routing (#/ for Home, #/page/<id>), the Home grid, the
   toolbar and page menu, toasts, pen settings kept per device, light and dark,
   messages from other tabs, and start-up. */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas, P = Elab.page, I = Elab.input, F = Elab.files;
  const $ = id => document.getElementById(id);

  const WIDTHS = [2.2, 4.5, 9];                      // Medium, Bold, Broad (page units)
  const DOTS = [4, 7, 11];                           // their toolbar indicator, CSS px
  const defaultPens = () => [
    { c: '#1d1d1fff', w: 2.2, pr: true },            // Pen 1: ink, medium, pressure on
    { c: '#c26a128c', w: 9, pr: false },             // Pen 2: orange at 55%, broad, pressure off
  ];

  let tool = 'pen', pens = defaultPens(), penIx = 0, client = '';
  const pen = () => pens[penIx] || pens[0];
  const atHome = () => document.body.classList.contains('at-home');

  // ---------- toolbar ----------
  function setTool(t) { tool = t; refresh(); }

  function refresh() {
    const p = pen();
    const pb = $('pen'), eb = $('eraser');
    pb.classList.toggle('on', tool === 'pen'); pb.setAttribute('aria-pressed', tool === 'pen');
    eb.classList.toggle('on', tool === 'eraser'); eb.setAttribute('aria-pressed', tool === 'eraser');
    $('pen-bar').style.background = C.show(p.c);
    for (const b of document.querySelectorAll('.col')) {
      const on = b.dataset.c === p.c;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
      b.firstElementChild.style.background = C.show(b.dataset.c);
    }
    const ix = Math.max(0, WIDTHS.indexOf(p.w));
    const dot = $('size').firstElementChild;
    dot.style.width = dot.style.height = DOTS[ix] + 'px';
    $('undo').disabled = !P.canUndo();
    $('redo').disabled = !P.canRedo();
    $('clear').disabled = P.isEmpty();
    const rec = P.current();
    if (rec) {
      if ($('menu-rename').hidden) $('menu-name').textContent = rec.name;
      $('menu-sub').textContent = edited(rec.edited);
      document.title = rec.name + ' · Elaboramus';
    }
  }

  function savePens() { S.kvSet('pens', pens); S.kvSet('pen', penIx); }
  function dim(on) { $('bar').classList.toggle('dim', on); }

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
    tap($('pen'), () => setTool('pen'));
    tap($('eraser'), () => setTool('eraser'));
    for (const b of document.querySelectorAll('.col')) {
      tap(b, () => { pen().c = b.dataset.c; tool = 'pen'; refresh(); savePens(); });
    }
    tap($('size'), () => {
      const p = pen(), ix = WIDTHS.indexOf(p.w);
      p.w = WIDTHS[(ix + 1) % WIDTHS.length];
      tool = 'pen'; refresh(); savePens();
    });
    tap($('undo'), () => P.undo());
    tap($('redo'), () => P.redo());
    tap($('clear'), () => P.clearAll());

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
    document.addEventListener('pointerdown', e => {
      if (!menuOpen() || $('menu').contains(e.target) || $('menu-btn').contains(e.target)) return;
      closeMenu();
      if ($('scroller').contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    addEventListener('keydown', e => { if (e.key === 'Escape' && menuOpen()) closeMenu(); });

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
    const theme = () => { C.readTheme(); C.render(); refresh(); scheduleHome(); };
    mq.addEventListener ? mq.addEventListener('change', theme) : mq.addListener(theme);

    // Other tabs
    S.onMessage(msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ops' && Array.isArray(msg.ops)) { P.applyRemote(msg.page, msg.ops); scheduleHome(); }
      else if (msg.type === 'begin') P.remoteBegin(msg);
      else if (msg.type === 'pts') P.remotePoints(msg);
      else if (msg.type === 'page') { P.reloadRecord(msg.id); scheduleHome(); }
      else if (msg.type === 'deleted') {
        const cur = P.current();
        if (cur && cur.id === msg.id) { P.close().then(() => { location.hash = '#/'; toast('This page was deleted in another tab.'); }); }
        scheduleHome();
      }
    });

    addEventListener('hashchange', route);
  }

  async function boot() {
    C.init($('c'), $('scroller'), $('space'));
    I.init($('scroller'));
    wire();
    refresh();

    await S.open();
    client = S.client();
    try { await S.migratePaper(innerWidth, client); } catch (e) { console.warn('Elaboramus: Paper migration failed', e); }

    const savedPens = await S.kvGet('pens');
    if (Array.isArray(savedPens) && savedPens.length) pens = savedPens.slice(0, 3);
    const savedIx = await S.kvGet('pen');
    if (Number.isInteger(savedIx) && pens[savedIx]) penIx = savedIx;
    refresh();
    route();
  }

  window.Elab.ui = { tool: () => tool, pen, setTool, refresh, dim, toast };
  boot();
})();
