/* Elaboramus UI: the toolbar, pen settings kept per device, light and dark,
   and start-up (open storage, migrate Paper, open the last page). */
(function () {
  'use strict';
  const M = Elab.model, S = Elab.store, C = Elab.canvas, P = Elab.page, I = Elab.input;
  const $ = id => document.getElementById(id);

  const WIDTHS = [2.2, 4.5, 9];                      // Medium, Bold, Broad (page units)
  const DOTS = [4, 7, 11];                           // their toolbar indicator, CSS px
  const defaultPens = () => [
    { c: '#1d1d1fff', w: 2.2, pr: true },            // Pen 1: ink, medium, pressure on
    { c: '#c26a128c', w: 9, pr: false },             // Pen 2: orange at 55%, broad, pressure off
  ];

  let tool = 'pen', pens = defaultPens(), penIx = 0;

  const pen = () => pens[penIx] || pens[0];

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
  }

  function savePens() { S.kvSet('pens', pens); S.kvSet('pen', penIx); }

  function dim(on) { $('bar').classList.toggle('dim', on); }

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

    $('scroller').addEventListener('scroll', () => P.viewChanged(), { passive: true });
    addEventListener('pagehide', P.flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) P.flush(); });

    const mq = matchMedia('(prefers-color-scheme: dark)');
    const theme = () => { C.readTheme(); C.render(); refresh(); };
    mq.addEventListener ? mq.addEventListener('change', theme) : mq.addListener(theme);
  }

  async function boot() {
    C.init($('c'), $('scroller'), $('space'));
    I.init($('scroller'));
    wire();
    refresh();

    await S.open();
    const client = S.client();
    try { await S.migratePaper(innerWidth, client); } catch (e) { console.warn('Elaboramus: Paper migration failed', e); }

    const savedPens = await S.kvGet('pens');
    if (Array.isArray(savedPens) && savedPens.length) pens = savedPens.slice(0, 3);
    const savedIx = await S.kvGet('pen');
    if (Number.isInteger(savedIx) && pens[savedIx]) penIx = savedIx;

    let rec = null;
    const last = await S.kvGet('lastPage');
    if (last) rec = await S.getPage(last);
    if (!rec) rec = (await S.getPages()).sort((a, b) => b.edited - a.edited)[0] || null;
    if (!rec) {
      const now = Date.now();
      rec = { id: M.newPageId(), name: 'Untitled', created: now, edited: now, clock: 0, view: null };
      await S.putPage(rec);
    }
    await P.open(rec, client);
    S.kvSet('lastPage', rec.id);
  }

  window.Elab.ui = { tool: () => tool, pen, setTool, refresh, dim };
  boot();
})();
