/* Elaboramus storage: IndexedDB `elaboramus` v1 with stores pages, strokes,
   gone and kv. One record per stroke; writes from one animation frame share a
   transaction. Tabs announce every operation on BroadcastChannel('elaboramus').
   Also the client id and the one-time migration from Paper. */
(function () {
  'use strict';
  const M = Elab.model;

  let db = null, client = null, queue = [], pending = false, persistAsked = false;

  // ---------- other tabs ----------
  let bc = null;
  const listeners = [];
  try { bc = new BroadcastChannel('elaboramus'); bc.onmessage = e => listeners.forEach(fn => fn(e.data)); } catch (e) { bc = null; }
  function announce(msg) { if (bc) try { bc.postMessage(msg); } catch (e) {} }
  const onMessage = fn => listeners.push(fn);

  const done = tx => new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
  const result = r => new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const range = pageId => IDBKeyRange.bound([pageId], [pageId, '￿']);

  function open() {
    return new Promise(res => {
      let r;
      try { r = indexedDB.open('elaboramus', 1); } catch (e) { return res(false); }
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('pages', { keyPath: 'id' });
        d.createObjectStore('strokes', { keyPath: ['page', 'id'] });
        d.createObjectStore('gone', { keyPath: ['page', 'id'] });
        d.createObjectStore('kv');
      };
      r.onsuccess = () => {
        db = r.result;
        db.onversionchange = () => { db.close(); db = null; };
        res(true);
      };
      r.onerror = () => res(false);
    });
  }

  function getClient() {
    if (client) return client;
    const ok = v => typeof v === 'string' && /^[0-9a-z]{8}$/.test(v);
    try {
      client = localStorage.getItem('elab.client');
      if (!ok(client)) {
        client = M.newClientId();
        localStorage.setItem('elab.client', client);
      }
    } catch (e) {
      if (!ok(client)) client = M.newClientId();
    }
    return client;
  }

  // ---------- kv and pages ----------
  async function kvGet(k) {
    if (!db) return undefined;
    try { return await result(db.transaction('kv').objectStore('kv').get(k)); } catch (e) { return undefined; }
  }
  function kvSet(k, v) {
    if (!db) return Promise.resolve();
    try {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(v, k);
      return done(tx).catch(() => {});
    } catch (e) { return Promise.resolve(); }
  }
  async function getPage(id) {
    if (!db) return null;
    try { return (await result(db.transaction('pages').objectStore('pages').get(id))) || null; } catch (e) { return null; }
  }
  async function getPages() {
    if (!db) return [];
    try { return await result(db.transaction('pages').objectStore('pages').getAll()); } catch (e) { return []; }
  }
  function putPage(rec) {
    if (!db) return Promise.resolve();
    try {
      const tx = db.transaction('pages', 'readwrite');
      tx.objectStore('pages').put(rec);
      askPersist();
      return done(tx).then(() => announce({ type: 'page', id: rec.id }), () => {});
    } catch (e) { return Promise.resolve(); }
  }

  // Read, change and write a page record in one transaction, so tabs that
  // change different fields (name, view, thumbnail) don't undo each other.
  // Resolves to the updated record, or null when the page is gone.
  function updatePage(id, fn) {
    if (!db) return Promise.resolve(null);
    return new Promise(res => {
      let out = null;
      try {
        const tx = db.transaction('pages', 'readwrite');
        const st = tx.objectStore('pages');
        const g = st.get(id);
        g.onsuccess = () => {
          if (!g.result) return;
          out = g.result;
          fn(out);
          st.put(out);
        };
        tx.oncomplete = () => { if (out) announce({ type: 'page', id }); res(out); };
        tx.onerror = tx.onabort = () => res(null);
      } catch (e) { res(null); }
    });
  }

  // Delete a page with its strokes and tombstones. `binnedOnly`: leave it alone
  // if it is no longer in the bin (another tab put it back).
  async function deletePage(id, binnedOnly) {
    if (!db) return;
    const tx = db.transaction(['pages', 'strokes', 'gone', 'kv'], 'readwrite');
    const g = tx.objectStore('pages').get(id);
    let gone = false;
    g.onsuccess = () => {
      if (binnedOnly && !(g.result && g.result.binned)) return;
      gone = true;
      tx.objectStore('kv').delete('undo:' + id);
      tx.objectStore('pages').delete(id);
      tx.objectStore('strokes').delete(range(id));
      tx.objectStore('gone').delete(range(id));
    };
    await done(tx);
    if (gone) announce({ type: 'deleted', id });
  }

  // Replace a page's record, strokes and tombstones in one transaction (import).
  async function savePage(rec, strokes, gone) {
    if (!db) return;
    const tx = db.transaction(['pages', 'strokes', 'gone'], 'readwrite');
    const st = tx.objectStore('strokes'), gn = tx.objectStore('gone');
    tx.objectStore('pages').put(rec);
    st.delete(range(rec.id));
    gn.delete(range(rec.id));
    for (const s of strokes) st.put({ page: rec.id, id: s.id, t: s.t, c: s.c, w: s.w, p: s.p });
    for (const [id, t] of gone) gn.put({ page: rec.id, id, t });
    askPersist();
    await done(tx);
    announce({ type: 'page', id: rec.id });
  }

  // A page's strokes and tombstones only.
  async function loadPage(pageId) {
    if (!db) return { strokes: [], gone: [] };
    const tx = db.transaction(['strokes', 'gone']);
    const [rows, gone] = await Promise.all([
      result(tx.objectStore('strokes').getAll(range(pageId))),
      result(tx.objectStore('gone').getAll(range(pageId))),
    ]);
    return { strokes: rows.map(M.clean), gone: gone.map(g => [g.id, g.t]) };
  }

  // ---------- writing operations ----------
  // Queue a change from the model ({ops}) for one page; flushed once per frame.
  function write(pageId, ch) {
    for (const op of ch.ops) queue.push([pageId, op]);
    // Other tabs need only puts and tombstones; deletes and untombs follow from them.
    const ops = [];
    for (const op of ch.ops) {
      if (op.k === 'put') ops.push({ k: 'put', s: M.clean(op.s) });
      else if (op.k === 'tomb') ops.push(op);
    }
    if (ops.length) announce({ type: 'ops', page: pageId, ops });
    if (pending) return;
    pending = true;
    if (document.hidden) setTimeout(flush, 0);
    else requestAnimationFrame(flush);
  }

  function flush() {
    pending = false;
    if (!db || !queue.length) { queue = []; return; }
    const ops = queue; queue = [];
    try {
      const tx = db.transaction(['strokes', 'gone'], 'readwrite');
      const st = tx.objectStore('strokes'), gn = tx.objectStore('gone');
      for (const [page, op] of ops) {
        if (op.k === 'put') st.put({ page, id: op.s.id, t: op.s.t, c: op.s.c, w: op.s.w, p: op.s.p });
        else if (op.k === 'del') st.delete([page, op.id]);
        else if (op.k === 'tomb') gn.put({ page, id: op.id, t: op.t });
        else if (op.k === 'untomb') gn.delete([page, op.id]);
      }
      askPersist();
      done(tx).catch(e => console.warn('Elaboramus: save failed', e));
    } catch (e) {
      console.warn('Elaboramus: save failed', e);
    }
  }

  function askPersist() {
    if (persistAsked) return;
    persistAsked = true;
    try { navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch (e) {}
  }

  // ---------- migration from Paper ----------
  // Paper kept one drawing in IndexedDB `paper`, store kv, key doc.
  // Open it without creating it when it isn't there.
  function readPaperDoc() {
    return new Promise(res => {
      let r;
      try { r = indexedDB.open('paper'); } catch (e) { return res(null); }
      r.onupgradeneeded = () => { try { r.transaction.abort(); } catch (e) {} };
      r.onerror = e => { e && e.preventDefault && e.preventDefault(); res(null); };
      r.onsuccess = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('kv')) { d.close(); return res(null); }
        try {
          const g = d.transaction('kv').objectStore('kv').get('doc');
          g.onsuccess = () => { d.close(); res(g.result || null); };
          g.onerror = () => { d.close(); res(null); };
        } catch (e) { d.close(); res(null); }
      };
    });
  }

  // Import Paper's drawing once as a page named "Paper". Returns the page or null.
  async function migratePaper(viewW, clientId) {
    if (!db || (await kvGet('paperMigrated'))) return null;
    const doc = await readPaperDoc();
    let rec = null;
    const tx = db.transaction(['pages', 'strokes', 'kv'], 'readwrite');
    if (doc && Array.isArray(doc.strokes) && doc.strokes.length) {
      const m = M.migratePaper(doc, viewW, clientId);
      if (m.strokes.length) {
        const now = Date.now();
        rec = { id: M.newPageId(), name: 'Paper', created: now, edited: now, clock: m.strokes.length, view: { x: 0, y: m.y, zoom: 1 } };
        tx.objectStore('pages').put(rec);
        const st = tx.objectStore('strokes');
        for (const s of m.strokes) st.put({ page: rec.id, id: s.id, t: s.t, c: s.c, w: s.w, p: s.p });
      }
    }
    tx.objectStore('kv').put(true, 'paperMigrated');
    await done(tx);
    return rec;
  }

  window.Elab.store = {
    open, client: getClient, kvGet, kvSet,
    getPage, getPages, putPage, updatePage, deletePage, savePage, loadPage,
    write, flush, migratePaper, announce, onMessage,
  };
})();
