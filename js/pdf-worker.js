// K-PDF3 Web — PDF worker.
//
// mupdf (WASM) はすべてこの worker 内で動かす。画面側 (app.js) とは
// メッセージでやり取りし、描画中も画面の操作が止まらないようにする。
//
// PDF はメモリに丸ごと読み込まない。File を FileReaderSync で必要な部分だけ
// 読む Stream として mupdf に渡す (大きな記録 PDF をタブレットで開くため)。

import * as mupdf from "../vendor/mupdf/mupdf.js";

const BLOCK_SIZE = 1 << 20; // 1MB
const MAX_BLOCKS = 48; // 読み込みキャッシュ上限 48MB

/** File / Blob を部分読みする mupdf StreamHandle。 */
class BlobStreamHandle {
  constructor(blob) {
    this.blob = blob;
    this.size = blob.size;
    this.reader = new FileReaderSync();
    this.blocks = new Map(); // blockIndex -> Uint8Array (Map の挿入順を LRU に使う)
  }
  fileSize() {
    return this.size;
  }
  _block(index) {
    let b = this.blocks.get(index);
    if (b) {
      this.blocks.delete(index);
      this.blocks.set(index, b);
      return b;
    }
    const start = index * BLOCK_SIZE;
    const end = Math.min(this.size, start + BLOCK_SIZE);
    b = new Uint8Array(this.reader.readAsArrayBuffer(this.blob.slice(start, end)));
    this.blocks.set(index, b);
    if (this.blocks.size > MAX_BLOCKS) {
      this.blocks.delete(this.blocks.keys().next().value);
    }
    return b;
  }
  read(memory, offset, length, position) {
    if (position >= this.size) return 0;
    const n = Math.min(length, this.size - position);
    let done = 0;
    while (done < n) {
      const pos = position + done;
      const index = Math.floor(pos / BLOCK_SIZE);
      const inner = pos - index * BLOCK_SIZE;
      const block = this._block(index);
      const take = Math.min(n - done, block.length - inner);
      if (take <= 0) break;
      memory.set(block.subarray(inner, inner + take), offset + done);
      done += take;
    }
    return done;
  }
  close() {
    this.blocks.clear();
  }
}

let doc = null;
// 挿入した別の PDF。ページ番号は「通し番号」で扱う:
//   0 .. (本体のページ数 - 1) が本体、その後ろに挿入した PDF のページが順に続く。
let extras = []; // [{ doc, file, start, count }]
let currentFile = null; // 保存時に、表示用とは別にもう一度開くため
let currentPassword = null;
let docGeneration = 0; // 文書を開き直すたびに増やし、古い分割処理を止める
let searchToken = 0;

function closeDoc() {
  docGeneration++;
  searchToken++;
  for (const x of extras) {
    try {
      x.doc.destroy();
    } catch {
      /* ignore */
    }
  }
  extras = [];
  if (doc) {
    try {
      doc.destroy();
    } catch {
      /* ignore */
    }
    doc = null;
  }
}

/** 通し番号のページを読み込む (本体か、挿入した PDF か)。 */
function loadAny(id) {
  for (const x of extras) {
    if (id >= x.start && id < x.start + x.count) return x.doc.loadPage(id - x.start);
  }
  return doc.loadPage(id);
}
const totalPages = () => (extras.length ? extras[extras.length - 1].start + extras[extras.length - 1].count : doc.countPages());

function pageSize(index) {
  const page = loadAny(index);
  try {
    const b = page.getBounds();
    return [b[2] - b[0], b[3] - b[1]];
  } finally {
    page.destroy();
  }
}

function convertOutline(items) {
  if (!items) return [];
  const out = [];
  for (const it of items) {
    let page = typeof it.page === "number" ? it.page : -1;
    if (page < 0 && it.uri) {
      try {
        page = doc.resolveLink(it.uri);
      } catch {
        page = -1;
      }
    }
    out.push({
      title: (it.title || "").trim() || "(無題)",
      page,
      open: !!it.open,
      down: convertOutline(it.down),
    });
  }
  return out;
}

function describeDoc() {
  const pageCount = doc.countPages();
  let first = [595, 842];
  if (pageCount > 0) {
    try {
      first = pageSize(0);
    } catch {
      /* 1 ページ目が壊れていても開く */
    }
  }
  let outline = [];
  let outlineError = null;
  try {
    outline = convertOutline(doc.loadOutline());
  } catch (e) {
    outlineError = String(e?.message || e);
  }
  return { pageCount, firstSize: first, outline, outlineError };
}

/** 全ページの寸法を少しずつ調べて画面側へ送る (描画要求を挟めるよう分割)。 */
function streamPageSizes() {
  const gen = docGeneration;
  const total = doc.countPages();
  let next = 0;
  const step = () => {
    if (gen !== docGeneration || !doc) return;
    const start = next;
    const t0 = performance.now();
    const sizes = [];
    while (next < total && performance.now() - t0 < 12) {
      try {
        const s = pageSize(next);
        sizes.push(s[0], s[1]);
      } catch {
        sizes.push(0, 0); // 0 = 不明 (画面側は仮の寸法のまま)
      }
      next++;
    }
    const arr = new Float32Array(sizes);
    self.postMessage({ type: "sizes", gen, start, sizes: arr, done: next >= total }, [arr.buffer]);
    if (next < total) setTimeout(step, 0);
  };
  setTimeout(step, 0);
}

function renderPage(index, scale, rotate) {
  const page = loadAny(index);
  let pixmap = null;
  let device = null;
  try {
    const b = page.getBounds();
    // rotate は利用者が付けた追加の回転 (時計回り、0/90/180/270)
    const matrix = mupdf.Matrix.concat([scale, 0, 0, scale, 0, 0], mupdf.Matrix.rotate(rotate || 0));
    const xs = [];
    const ys = [];
    for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]]) {
      xs.push(matrix[0] * x + matrix[2] * y + matrix[4]);
      ys.push(matrix[1] * x + matrix[3] * y + matrix[5]);
    }
    const bbox = [
      Math.floor(Math.min(...xs) + 0.001),
      Math.floor(Math.min(...ys) + 0.001),
      Math.ceil(Math.max(...xs) - 0.001),
      Math.ceil(Math.max(...ys) - 0.001),
    ];
    // 白で塗った不透明 RGBA に直接描く (ImageData にそのまま渡せる)
    pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, true);
    pixmap.clear(255);
    device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
    page.run(device, matrix);
    device.close();
    const width = pixmap.getWidth();
    const height = pixmap.getHeight();
    const stride = pixmap.getStride();
    const src = pixmap.getPixels();
    let pixels;
    if (stride === width * 4) {
      pixels = new Uint8ClampedArray(src); // wasm ヒープからコピー
    } else {
      pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        pixels.set(src.subarray(y * stride, y * stride + width * 4), y * width * 4);
      }
    }
    return { width, height, pixels };
  } finally {
    device?.destroy?.();
    pixmap?.destroy?.();
    page.destroy();
  }
}

const num = (v) => {
  const s = v.toFixed(5);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};

/**
 * 書き込み (PNG 画像) を各ページに焼き込んだ PDF を作る。
 * 表示中の文書は変えず、同じファイルを別に開いて加工する。
 *
 * items : [{ page, x, y, w, h, img }]            画像として焼き込む書き込み
 *         [{ page, x, y, w, h, fill: [r, g, b], redact: true }]  墨消し
 *         page は画面での順番 (pages の添字)、座標は表示どおり (回転後) のページ左上原点の pt。
 * images: PNG のバイト列の配列。img はその番号 (同じ画像を複数箇所で使い回せる)。
 * pages : [{ id, rot }] 保存するページの並び。id は元の PDF のページ番号、rot は追加の回転。
 *         ここに無いページは保存する PDF から取り除く (中身も残さない)。
 *
 * 墨消しは、塗りつぶすだけでなく、その範囲の文字・画像・線を PDF の中身から削除する
 * (アプリ版 K-PDF3 と同じ方式):
 *   - 文字: 範囲に少しでも掛かる文字は丸ごと削除
 *   - 画像 (スキャンなど): 覆われた画素だけを消す (画像全体は残す)
 *   - 線画: 範囲に完全に入っているものだけ削除 (表の罫線などは残す)
 * 削除に失敗した場合は例外にして保存を中止する (塗っただけの PDF は作らない)。
 * 保存時は不要になった中身を捨てて書き出す (古い中身が残らないようにする)。
 */
function exportWithOverlays(items, images, pages) {
  const stream = new mupdf.Stream(new BlobStreamHandle(currentFile));
  const out = mupdf.Document.openDocument(stream, "application/pdf");
  try {
    if (out.needsPassword() && !out.authenticatePassword(currentPassword || "")) {
      throw new Error("パスワードを確認できませんでした");
    }
    const pdf = out.asPDF();
    if (!pdf) throw new Error("PDF ではないため保存できません");

    const mainCount = pdf.countPages();
    pages ??= Array.from({ length: mainCount }, (_, i) => ({ id: i, rot: 0 }));

    // 0. 挿入した PDF のうち、使われているページを末尾に取り込む。
    //    以後 pages の id は「保存する PDF の中でのページ番号」に読み替える。
    const used = new Set(pages.map((p) => p.id));
    const indexOf = new Map();
    let grafted = 0;
    for (const x of extras) {
      const src = x.doc.asPDF();
      for (let j = 0; j < x.count; j++) {
        if (!used.has(x.start + j)) continue;
        pdf.graftPage(-1, src, j);
        indexOf.set(x.start + j, mainCount + grafted++);
      }
    }
    pages = pages.map((p) => ({ id: indexOf.get(p.id) ?? p.id, rot: p.rot }));
    for (const p of pages) {
      if (!(p.id >= 0 && p.id < mainCount + grafted)) throw new Error("ページの並びが文書と合いません");
    }
    const total = mainCount + grafted;
    const reordered = pages.length !== total || pages.some((p, i) => p.id !== i);

    // 1. 回転。先にページの /Rotate を書き換えておくと、この後の書き込みは
    //    「回転後の見た目どおり」の座標でそのまま置ける。
    for (const p of pages) {
      if (!p.rot) continue;
      const page = pdf.loadPage(p.id);
      try {
        const obj = page.getObject();
        const cur = obj.getInheritable("Rotate");
        const base = cur.isNull() ? 0 : cur.asNumber();
        obj.put("Rotate", (((base + p.rot) % 360) + 360) % 360);
      } finally {
        page.destroy();
      }
    }

    // 2. 書き込み。元の PDF のページ番号ごとにまとめる。
    const byPage = new Map();
    for (const it of items) {
      const src = pages[it.page].id;
      if (!byPage.has(src)) byPage.set(src, []);
      byPage.get(src).push(it);
    }

    const imageRefs = new Map(); // 画像番号 -> PDF 内の画像オブジェクト
    const imageRef = (n) => {
      if (!imageRefs.has(n)) {
        const image = new mupdf.Image(new Uint8Array(images[n]));
        imageRefs.set(n, pdf.addImage(image));
        image.destroy();
      }
      return imageRefs.get(n);
    };

    let serial = 0;
    let redacted = false;
    for (const [pageIndex, list] of byPage) {
      const page = pdf.loadPage(pageIndex);
      try {
        const bounds = page.getBounds();

        // 墨消し: 先に中身を削除する (この後で塗りと他の書き込みを上に載せる)
        const redactions = list.filter((it) => it.redact);
        if (redactions.length) {
          for (const it of redactions) {
            const x = it.x + bounds[0];
            const y = it.y + bounds[1];
            page.createAnnotation("Redact").setRect([x, y, x + it.w, y + it.h]);
          }
          page.applyRedactions(
            false, // 塗りは下で自前で描く
            mupdf.PDFPage.REDACT_IMAGE_PIXELS,
            mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
            mupdf.PDFPage.REDACT_TEXT_REMOVE,
          );
          redacted = true;
        }

        // 表示座標 (左上原点・回転後) → PDF 本来の座標 への変換
        const inv = mupdf.Matrix.invert(page.getTransform());
        const pageObj = page.getObject();

        // Resources は親から継承されていたり他ページと共有されていたりするので、
        // このページ用に写しを作ってから画像を登録する。
        const res = pdf.newDictionary();
        const oldRes = pageObj.getInheritable("Resources");
        if (oldRes.isDictionary()) oldRes.forEach((v, k) => res.put(k, v));
        const xobj = pdf.newDictionary();
        const oldX = res.get("XObject");
        if (oldX.isDictionary()) oldX.forEach((v, k) => xobj.put(k, v));
        res.put("XObject", xobj);
        pageObj.put("Resources", res);

        let ops = "Q\n";
        // 塗り (墨消し) を先に描き、文字やスタンプをその上に載せる
        for (const it of [...list.filter((i) => i.fill), ...list.filter((i) => !i.fill)]) {
          const x = it.x + bounds[0];
          const y = it.y + bounds[1];
          // 単位正方形 (左下原点) を、表示座標の矩形に置く
          const m = mupdf.Matrix.concat([it.w, 0, 0, -it.h, x, y + it.h], inv);
          if (it.fill) {
            ops += `q ${it.fill.map(num).join(" ")} rg ${m.map(num).join(" ")} cm 0 0 1 1 re f Q\n`;
          } else {
            const name = `KpW${++serial}`;
            xobj.put(name, imageRef(it.img));
            ops += `q ${m.map(num).join(" ")} cm /${name} Do Q\n`;
          }
        }

        // 元の内容を q ... Q で包み、元の描画状態に影響されない位置へ書き足す
        const contents = pdf.newArray();
        contents.push(pdf.addStream("q\n", pdf.newDictionary()));
        const old = pageObj.get("Contents");
        if (old.isArray()) old.forEach((v) => contents.push(v));
        else if (!old.isNull()) contents.push(old);
        contents.push(pdf.addStream(ops, pdf.newDictionary()));
        pageObj.put("Contents", contents);
      } finally {
        page.destroy();
      }
    }

    // 3. 削除と並べ替え
    if (reordered) pdf.rearrangePages(pages.map((p) => p.id));

    // 書き足した画像を圧縮する (指定しないと無圧縮のまま入り、数 MB 単位で膨らむ)。
    // 墨消しやページの削除があるときは、消した中身が残らないよう不要なものを捨てて書き出す。
    const buf = pdf.saveToBuffer(redacted || reordered ? "garbage=yes,compress=yes" : "compress=yes");
    try {
      return new Uint8Array(buf.asUint8Array()); // wasm ヒープからコピー
    } finally {
      buf.destroy();
    }
  } finally {
    out.destroy();
  }
}

function runSearch(id, query) {
  const token = ++searchToken;
  const gen = docGeneration;
  const total = totalPages();
  let next = 0;
  let hitCount = 0;
  const step = () => {
    if (token !== searchToken || gen !== docGeneration || !doc) return;
    const t0 = performance.now();
    const results = [];
    while (next < total && performance.now() - t0 < 20) {
      let page = null;
      try {
        page = loadAny(next);
        const hits = page.search(query, 200);
        if (hits && hits.length) {
          const b = page.getBounds();
          // ページ左上を原点にした矩形 [x, y, w, h] (pt) に直す
          const rects = [];
          for (const quads of hits) {
            const group = [];
            for (const q of quads) {
              const xs = [q[0], q[2], q[4], q[6]];
              const ys = [q[1], q[3], q[5], q[7]];
              const x0 = Math.min(...xs);
              const y0 = Math.min(...ys);
              group.push([x0 - b[0], y0 - b[1], Math.max(...xs) - x0, Math.max(...ys) - y0]);
            }
            rects.push(group);
          }
          hitCount += rects.length;
          results.push({ page: next, hits: rects });
        }
      } catch {
        /* 壊れたページは飛ばす */
      } finally {
        page?.destroy();
      }
      next++;
    }
    self.postMessage({ type: "search", id, results, scanned: next, total, hitCount, done: next >= total });
    if (next < total) setTimeout(step, 0);
  };
  setTimeout(step, 0);
}

const handlers = {
  open({ file }) {
    closeDoc();
    currentFile = file;
    currentPassword = null;
    const stream = new mupdf.Stream(new BlobStreamHandle(file));
    doc = mupdf.Document.openDocument(stream, "application/pdf");
    if (doc.needsPassword()) return { needsPassword: true };
    const info = describeDoc();
    streamPageSizes();
    return { needsPassword: false, gen: docGeneration, ...info };
  },
  password({ password }) {
    if (!doc) throw new Error("文書が開かれていません");
    if (!doc.authenticatePassword(password)) return { ok: false };
    currentPassword = password;
    const info = describeDoc();
    streamPageSizes();
    return { ok: true, gen: docGeneration, ...info };
  },
  close() {
    closeDoc();
    return {};
  },
  /** 別の PDF を挿入用に開く。ページは通し番号の末尾に続く。 */
  addSource({ file }) {
    if (!doc) throw new Error("文書が開かれていません");
    const stream = new mupdf.Stream(new BlobStreamHandle(file));
    let d;
    try {
      d = mupdf.Document.openDocument(stream, "application/pdf");
    } catch {
      throw new Error("PDF として読み込めませんでした");
    }
    try {
      if (d.needsPassword()) throw new Error("パスワード付きの PDF は挿入できません");
      if (!d.asPDF()) throw new Error("PDF ではありません");
      const count = d.countPages();
      if (!count) throw new Error("ページがありません");
      const start = totalPages();
      const x = { doc: d, file, start, count };
      extras.push(x);
      const sizes = new Float32Array(count * 2);
      for (let j = 0; j < count; j++) {
        let s = [595, 842];
        try {
          s = pageSize(start + j);
        } catch {
          /* 壊れたページは仮の寸法 */
        }
        sizes[j * 2] = s[0];
        sizes[j * 2 + 1] = s[1];
      }
      return { result: { start, count, sizes }, transfer: [sizes.buffer] };
    } catch (e) {
      if (!extras.some((x) => x.doc === d)) d.destroy();
      throw e;
    }
  },
  render({ page, scale, rotate }) {
    if (!doc) throw new Error("文書が開かれていません");
    const r = renderPage(page, scale, rotate);
    return { result: { page, scale, width: r.width, height: r.height, pixels: r.pixels }, transfer: [r.pixels.buffer] };
  },
  export({ items, images, pages }) {
    if (!doc || !currentFile) throw new Error("文書が開かれていません");
    const bytes = exportWithOverlays(items, images, pages);
    return { result: { bytes }, transfer: [bytes.buffer] };
  },
  search({ id, query }) {
    if (!doc) throw new Error("文書が開かれていません");
    runSearch(id, query);
    return {};
  },
  cancelSearch() {
    searchToken++;
    return {};
  },
};

self.onmessage = (ev) => {
  const { reqId, cmd, args } = ev.data;
  try {
    const out = handlers[cmd](args || {});
    if (out && out.transfer) {
      self.postMessage({ type: "reply", reqId, ok: true, result: out.result }, out.transfer);
    } else {
      self.postMessage({ type: "reply", reqId, ok: true, result: out });
    }
  } catch (e) {
    self.postMessage({ type: "reply", reqId, ok: false, error: String(e?.message || e) });
  }
};

self.postMessage({ type: "ready" });
