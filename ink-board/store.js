/* Ink board storage: IndexedDB database `ink-board`, version 1.

   Store    Key                    Holds
   boards   board id               { id, edited, clock, view }
   strokes  [board id, stroke id]  one stroke: { board, id, t, c, w, p }
   gone     [board id, stroke id]  an erased stroke's tombstone: { board, id, t }
   kv       name                   'undo:<board id>' (undo and redo), 'pens', 'eraser', 'pencilSeen'

   One record per stroke: a finished stroke is one put, an erase a delete
   plus a tombstone. Writes queued in one animation frame share a transaction.
   When IndexedDB can't be opened (some private windows), every call still
   works and nothing is kept. */

const DB_NAME = 'ink-board', DB_VERSION = 1;

let dbp = null;                       // Promise<IDBDatabase | null>
let persistAsked = false;

const done = tx => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = tx.onabort = () => rej(tx.error);
});
const result = r => new Promise((res, rej) => {
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const range = board => IDBKeyRange.bound([board], [board, '￿']);

export function open() {
  if (dbp) return dbp;
  dbp = new Promise(res => {
    let r;
    try { r = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { return res(null); }
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('boards', { keyPath: 'id' });
      d.createObjectStore('strokes', { keyPath: ['board', 'id'] });
      d.createObjectStore('gone', { keyPath: ['board', 'id'] });
      d.createObjectStore('kv');
    };
    r.onsuccess = () => {
      const db = r.result;
      // A newer version opened elsewhere: let it upgrade, reopen next time.
      db.onversionchange = () => { db.close(); dbp = null; };
      res(db);
    };
    r.onerror = () => res(null);
    r.onblocked = () => res(null);
  });
  return dbp;
}

function askPersist() {
  if (persistAsked) return;
  persistAsked = true;
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch (e) {}
}

// ---------- kv ----------
export async function kvGet(k) {
  const db = await open();
  if (!db) return undefined;
  try { return await result(db.transaction('kv').objectStore('kv').get(k)); } catch (e) { return undefined; }
}
export async function kvSet(k, v) {
  const db = await open();
  if (!db) return;
  try {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(v, k);
    await done(tx);
  } catch (e) {}
}

// ---------- boards ----------
// A board's record, strokes and tombstones.
export async function loadBoard(id) {
  const db = await open();
  if (!db) return { rec: null, strokes: [], gone: [] };
  try {
    const tx = db.transaction(['boards', 'strokes', 'gone']);
    const [rec, rows, gone] = await Promise.all([
      result(tx.objectStore('boards').get(id)),
      result(tx.objectStore('strokes').getAll(range(id))),
      result(tx.objectStore('gone').getAll(range(id))),
    ]);
    return {
      rec: rec || null,
      strokes: rows.map(s => ({ id: s.id, t: s.t, c: s.c, w: s.w, p: s.p })),
      gone: gone.map(g => [g.id, g.t]),
    };
  } catch (e) {
    return { rec: null, strokes: [], gone: [] };
  }
}

// Read, change and write a board record in one transaction, creating it
// when missing, so two tabs changing different fields don't undo each other.
export async function updateBoard(id, fn) {
  const db = await open();
  if (!db) return;
  await new Promise(res => {
    try {
      const tx = db.transaction('boards', 'readwrite');
      const st = tx.objectStore('boards');
      const g = st.get(id);
      g.onsuccess = () => {
        const rec = g.result || { id, edited: 0, clock: 0 };
        fn(rec);
        st.put(rec);
      };
      tx.oncomplete = res;
      tx.onerror = tx.onabort = res;
    } catch (e) { res(); }
  });
}

// Delete a board with its strokes, tombstones and undo history.
export async function deleteBoard(id) {
  const db = await open();
  if (!db) return;
  const tx = db.transaction(['boards', 'strokes', 'gone', 'kv'], 'readwrite');
  tx.objectStore('boards').delete(id);
  tx.objectStore('strokes').delete(range(id));
  tx.objectStore('gone').delete(range(id));
  tx.objectStore('kv').delete('undo:' + id);
  await done(tx);
}

// Ids of every board saved on this device.
export async function listBoards() {
  const db = await open();
  if (!db) return [];
  try { return await result(db.transaction('boards').objectStore('boards').getAllKeys()); } catch (e) { return []; }
}

// ---------- writing operations ----------
// Queue a change ({ops} from core.js) for one board; written once per frame.
let queue = [], pending = false;
export function write(board, ch) {
  for (const op of ch.ops) queue.push([board, op]);
  if (pending) return;
  pending = true;
  if (typeof document !== 'undefined' && document.hidden) setTimeout(flush, 0);
  else requestAnimationFrame(flush);
}

export async function flush() {
  pending = false;
  if (!queue.length) return;
  const ops = queue; queue = [];
  const db = await open();
  if (!db) return;
  try {
    const tx = db.transaction(['strokes', 'gone'], 'readwrite');
    const st = tx.objectStore('strokes'), gn = tx.objectStore('gone');
    for (const [board, op] of ops) {
      if (op.k === 'put') st.put({ board, id: op.s.id, t: op.s.t, c: op.s.c, w: op.s.w, p: op.s.p });
      else if (op.k === 'del') st.delete([board, op.id]);
      else if (op.k === 'tomb') gn.put({ board, id: op.id, t: op.t });
      else if (op.k === 'untomb') gn.delete([board, op.id]);
    }
    askPersist();
    await done(tx);
  } catch (e) {
    console.warn('ink-board: save failed', e);
  }
}
