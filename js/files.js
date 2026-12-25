/* Elaboramus files: export the open page as PNG, PDF or .elaboramus.json, and
   import that JSON. The PDF writer is plain JavaScript (JPEG pages), so Node
   can test it. */
(function (root) {
  'use strict';

  // ---------- PDF: one JPEG image per page ----------
  // images: [{ w, h, data: Uint8Array (JPEG) }]; page size in points (A4 default).
  function buildPdf(images, pageW = 595.28, pageH = 841.89) {
    const enc = new TextEncoder();
    const parts = [], offsets = [];
    let size = 0;
    const push = x => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); size += b.length; };
    const obj = (n, body) => { offsets[n] = size; push(n + ' 0 obj\n'); body(); push('\nendobj\n'); };
    const n = images.length, total = 2 + n * 3;
    const f = v => (Math.round(v * 100) / 100).toString();

    push('%PDF-1.4\n');
    push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));   // binary marker comment
    obj(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
    obj(2, () => push('<< /Type /Pages /Kids [' + images.map((_, i) => (3 + i * 3) + ' 0 R').join(' ') + '] /Count ' + n + ' >>'));
    images.forEach((im, i) => {
      const page = 3 + i * 3, content = page + 1, img = page + 2;
      obj(page, () => push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + f(pageW) + ' ' + f(pageH) + '] ' +
        '/Resources << /XObject << /Im0 ' + img + ' 0 R >> >> /Contents ' + content + ' 0 R >>'));
      const ops = 'q ' + f(pageW) + ' 0 0 ' + f(pageH) + ' 0 0 cm /Im0 Do Q';
      obj(content, () => { push('<< /Length ' + ops.length + ' >>\nstream\n'); push(ops); push('\nendstream'); });
      obj(img, () => {
        push('<< /Type /XObject /Subtype /Image /Width ' + im.w + ' /Height ' + im.h +
          ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + im.data.length + ' >>\nstream\n');
        push(im.data);
        push('\nendstream');
      });
    });
    const xref = size;
    let x = 'xref\n0 ' + (total + 1) + '\n0000000000 65535 f \n';
    for (let i = 1; i <= total; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    push(x + 'trailer\n<< /Size ' + (total + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');

    const out = new Uint8Array(size);
    let at = 0;
    for (const b of parts) { out.set(b, at); at += b.length; }
    return out;
  }

  const F = { buildPdf };
  root.Elab = root.Elab || {};
  root.Elab.files = F;
  if (typeof module === 'object' && module.exports) { module.exports = F; return; }

  // ---------- browser only ----------
  const M = Elab.model, S = Elab.store, C = Elab.canvas, P = Elab.page;

  const PDF_PAGE_H = Math.round((M.PAGE_W * 841.89) / 595.28);   // A4 proportions, in page units

  function dataUrlBytes(url) {
    const bin = atob(url.slice(url.indexOf(',') + 1));
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return b;
  }
  // A page without a name is exported under the date and time.
  const stamp = () => {
    const d = new Date(), two = n => String(n).padStart(2, '0');
    return 'Elaboramus ' + d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + '.' + two(d.getMinutes());
  };
  const fileName = (rec, ext) => (M.pageName(rec) || stamp()).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) + ext;

  // Share sheet on iPad and iPhone (Save to Files, AirDrop); a download elsewhere.
  // Everything before this runs synchronously, so the tap still counts as the gesture.
  function deliver(blob, name) {
    const file = new File([blob], name, { type: blob.type });
    const touch = navigator.maxTouchPoints > 0;
    if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
      return navigator.share({ files: [file] }).catch(e => { if (e && e.name !== 'AbortError') download(blob, name); });
    }
    download(blob, name);
    return Promise.resolve();
  }
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  // The drawn height of the page: the ink plus a margin, never less than a screenful.
  const pageHeight = strokes => Math.max(C.inkBottom(strokes) + 40, M.PAGE_W * 0.75);

  F.exportPng = function () {
    const rec = P.current();
    if (!rec) return;
    const strokes = P.strokes(), h = pageHeight(strokes);
    const k = Math.min(2, Math.sqrt(16e6 / (M.PAGE_W * h)));       // stay under iOS's canvas size limit
    const url = C.renderRegion(strokes, k, 0, h).toDataURL('image/png');
    return deliver(new Blob([dataUrlBytes(url)], { type: 'image/png' }), fileName(rec, '.png'));
  };

  F.exportPdf = function () {
    const rec = P.current();
    if (!rec) return;
    const strokes = P.strokes();
    const pages = Math.max(1, Math.ceil((C.inkBottom(strokes) + 40) / PDF_PAGE_H));
    const images = [];
    for (let i = 0; i < pages; i++) {
      const c = C.renderRegion(strokes, 1.6, i * PDF_PAGE_H, PDF_PAGE_H);
      images.push({ w: c.width, h: c.height, data: dataUrlBytes(c.toDataURL('image/jpeg', 0.92)) });
      c.width = c.height = 0;
    }
    return deliver(new Blob([buildPdf(images)], { type: 'application/pdf' }), fileName(rec, '.pdf'));
  };

  F.exportJson = function () {
    const rec = P.current();
    if (!rec) return;
    const json = JSON.stringify(P.exportData());
    return deliver(new Blob([json], { type: 'application/json' }), fileName(rec, '.elaboramus.json'));
  };

  // Import a .elaboramus.json. A page that is already on this device (same id)
  // is merged, as when two devices reconnect; otherwise it is added.
  // Resolves to the page id; rejects with a short message.
  F.importFile = async function (file) {
    const d = M.parseExport(await file.text());
    const existing = await S.getPage(d.page.id);
    const sh = M.sheet();
    if (existing) {
      const cur = await S.loadPage(d.page.id);
      for (const s of cur.strokes) sh.strokes.set(s.id, s);
      for (const [id, t] of cur.gone) sh.gone.set(id, t);
    }
    const ch = M.change();
    M.merge(sh, d.strokes, d.gone, ch);
    const rec = existing
      ? Object.assign(existing, { edited: Math.max(existing.edited || 0, d.page.edited) })
      : { ...d.page, view: null };
    rec.clock = Math.max(rec.clock || 0, d.page.clock, M.maxT(sh));
    delete rec.thumb; delete rec.thumbKey;
    delete rec.binned;                 // importing a page that is in the bin takes it out
    await S.savePage(rec, [...sh.strokes.values()], [...sh.gone.entries()]);
    const ops = ch.ops.filter(o => o.k === 'put' || o.k === 'tomb').map(o => (o.k === 'put' ? { k: 'put', s: M.clean(o.s) } : o));
    if (ops.length) S.announce({ type: 'ops', page: rec.id, ops });
    return rec.id;
  };
})(typeof window !== 'undefined' ? window : globalThis);
