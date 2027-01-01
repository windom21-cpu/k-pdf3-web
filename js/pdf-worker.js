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
let docStream = null; // doc の読み取り元。閉じるときに読み込みキャッシュ (最大 48MB) をすぐ手放す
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
      x.stream?.destroy();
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
  try {
    docStream?.destroy();
  } catch {
    /* ignore */
  }
  docStream = null;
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

// ---------------------------------------------------------------- 文字を「文字のまま」埋め込む
//
// 入れた文字 (明朝) を 900dpi の画像ではなく、MS 明朝を部分埋め込みした本物の文字として
// PDF に書き込む。アプリ版 K-PDF3 の vector-text-layer.js と同じ方式:
//   - 文字を画像で印刷すると、縁のぼかしが網点になって Word より薄く出る。
//     文字のまま埋め込めば Word と同じ濃さで刷れる (アプリ版の実機検証による)。
//   - 書体は画面側が読み取って渡す (setFont)。行の分け方と位置は画面側で決め、
//     ここでは並べ直さない (画面と紙が必ず一致するように)。
//   - mupdf の addFont で Identity-H として埋め込み、内容には glyph 番号を直接書く。
//     使った字だけを残す部分埋め込みは、別の作業用 PDF で subsetFonts() を回して作る
//     (glyph 番号はそのまま保たれる)。
//   - 字が書体に無い場合は例外にして保存を止める (黙って字が抜けるのが一番危険)。
//     画面側が先に probe で確かめ、無い字を含む書き込みは画像のまま保存する。

let vfont = null; // { name, ttf: Uint8Array, font: mupdf.Font, gidMap: Map, memo: { key, ttf } | null }

/** TTC (複数書体をまとめたファイル) から 1 書体分を取り出して単体の TTF にする。 */
function extractTtf(bytes, index) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== "ttcf") return bytes; // もともと単体
  const numFonts = v.getUint32(8);
  if (index >= numFonts) throw new Error("書体ファイルの中に目的の書体がありません");
  const off = v.getUint32(12 + index * 4);
  const numTables = v.getUint16(off + 4);
  const tables = [];
  for (let i = 0; i < numTables; i++) {
    const rec = off + 12 + i * 16;
    tables.push({ rec, offset: v.getUint32(rec + 8), length: v.getUint32(rec + 12) });
  }
  const headerSize = 12 + numTables * 16;
  let dataSize = 0;
  for (const t of tables) dataSize += (t.length + 3) & ~3;
  const out = new Uint8Array(headerSize + dataSize);
  const ov = new DataView(out.buffer);
  out.set(bytes.subarray(off, off + 12), 0);
  let cursor = headerSize;
  let headOut = -1;
  tables.forEach((t, i) => {
    const rec = 12 + i * 16;
    out.set(bytes.subarray(t.rec, t.rec + 8), rec); // tag + checksum (表の中身は変えないので流用)
    ov.setUint32(rec + 8, cursor);
    ov.setUint32(rec + 12, t.length);
    out.set(bytes.subarray(t.offset, t.offset + t.length), cursor);
    if (tag(t.rec) === "head") headOut = cursor;
    cursor += (t.length + 3) & ~3;
  });
  if (headOut < 0) throw new Error("書体ファイルが壊れています");
  ov.setUint32(headOut + 8, 0);
  let sum = 0;
  for (let i = 0; i < out.length; i += 4) sum = (sum + ov.getUint32(i)) >>> 0;
  ov.setUint32(headOut + 8, (0xb1b0afba - sum) >>> 0);
  return out;
}

function setVectorFont(bytes, name, index) {
  const ttf = extractTtf(new Uint8Array(bytes), index || 0);
  const v = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const kind = v.getUint32(0);
  // TrueType 形式 (FontFile2 として埋め込める) だけを受け付ける
  if (kind !== 0x00010000 && kind !== 0x74727565) throw new Error("この書体の形式には対応していません");
  const font = new mupdf.Font(name, ttf);
  if (font.encodeCharacter("国".codePointAt(0)) === 0) throw new Error("日本語の字が入っていない書体です");
  try {
    vfont?.font.destroy();
  } catch {
    /* ignore */
  }
  vfont = { name, ttf, font, gidMap: new Map(), memo: null };
}

function gidOf(cp) {
  let gid = vfont.gidMap.get(cp);
  if (gid === undefined) {
    gid = vfont.font.encodeCharacter(cp);
    vfont.gidMap.set(cp, gid);
  }
  return gid;
}

/** 使った字だけを残した TTF を作る。失敗したら全体を返す (大きくなるが結果は正しい)。 */
function buildSubsetTtf(gids) {
  const key = gids.join(",");
  if (vfont.memo?.key === key) return vfont.memo.ttf;
  let scratch = null;
  let ttf = vfont.ttf;
  try {
    scratch = new mupdf.PDFDocument();
    const full = new mupdf.Font(vfont.name, vfont.ttf);
    const ref = scratch.addFont(full);
    full.destroy(); // PDF 側が自分の分を持つので、こちらはすぐ手放す (9MB 前後ある)
    const hex = gids.map((g) => g.toString(16).padStart(4, "0")).join("");
    const page = scratch.addPage([0, 0, 100, 100], 0, { Font: { F0: ref } }, `BT /F0 10 Tf <${hex}> Tj ET`);
    scratch.insertPage(-1, page);
    scratch.subsetFonts();
    const ff = scratch.findPage(0).get("Resources").get("Font").get("F0").get("DescendantFonts").get(0).get("FontDescriptor").get("FontFile2");
    if (!ff || ff.isNull()) throw new Error("FontFile2 not found");
    const buf = ff.readStream();
    const bytes = new Uint8Array(buf.asUint8Array()); // wasm ヒープからコピー
    if (!bytes.length) throw new Error("empty FontFile2");
    ttf = bytes;
  } catch (e) {
    console.warn("[vector-text] subset failed, embedding full font:", e?.message || e);
  } finally {
    try {
      scratch?.destroy();
    } catch {
      /* ignore */
    }
  }
  vfont.memo = { key, ttf };
  return ttf;
}

/** 検索・コピー用の対応表 (glyph 番号 → 文字)。部分埋め込みした書体には無いので自作する。 */
function buildToUnicodeCMap(gidToCp) {
  const entries = [...gidToCp.entries()].sort((a, b) => a[0] - b[0]);
  const utf16 = (cp) => {
    const s = String.fromCodePoint(cp);
    let hex = "";
    for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0");
    return hex;
  };
  let body = "";
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    body += `${chunk.length} beginbfchar\n`;
    for (const [gid, cp] of chunk) body += `<${gid.toString(16).padStart(4, "0")}> <${utf16(cp)}>\n`;
    body += "endbfchar\n";
  }
  return (
    "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
    "/CIDSystemInfo <</Registry (Adobe) /Ordering (UCS) /Supplement 0>> def\n" +
    "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n" +
    "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n" +
    body +
    "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n"
  );
}

/** 保存する PDF に、文字用の書体 (使う字だけ) を 1 つ埋め込む。 */
function embedVectorFont(pdf, items) {
  if (!vfont) throw new Error("文字を埋め込むための書体が読み込まれていません");
  const gidSet = new Set([0]);
  const gidToCp = new Map();
  for (const it of items) {
    for (const ch of it.text) {
      const cp = ch.codePointAt(0);
      const gid = gidOf(cp);
      if (gid === 0) throw new Error(`書体に無い字があります: ${ch}`);
      gidSet.add(gid);
      if (!gidToCp.has(gid)) gidToCp.set(gid, cp);
    }
  }
  const subset = buildSubsetTtf([...gidSet].sort((a, b) => a - b));
  const font = new mupdf.Font(vfont.name, subset);
  const ref = pdf.addFont(font);
  font.destroy();
  ref.put("ToUnicode", pdf.addStream(buildToUnicodeCMap(gidToCp), pdf.newDictionary()));
  return ref;
}

function textHex(text) {
  let hex = "";
  for (const ch of text) hex += gidOf(ch.codePointAt(0)).toString(16).padStart(4, "0");
  return hex;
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
 *         [{ page, vtext: true, text, x, y, size, color: [r, g, b], rot }]
 *                                                文字のまま埋め込む 1 行 (x, y はベースライン左端)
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
function exportWithOverlays(items, images, pages, secure) {
  const stream = new mupdf.Stream(new BlobStreamHandle(currentFile));
  const out = mupdf.Document.openDocument(stream, "application/pdf");
  try {
    if (out.needsPassword() && !out.authenticatePassword(currentPassword || "")) {
      throw new Error("パスワードを確認できませんでした");
    }
    const pdf = out.asPDF();
    if (!pdf) throw new Error("PDF ではないため保存できません");
    // パスワードや制限の付いた PDF は、外して保存する (アプリ版と同じ。提出用の写しを作るため)。
    // 付けたまま書き出すと、墨消しや情報の消去の結果を確かめにくい。
    const wasEncrypted = !pdf.getTrailer().get("Encrypt").isNull();

    const mainCount = pdf.countPages();
    pages ??= Array.from({ length: mainCount }, (_, i) => ({ id: i, rot: 0 }));

    // 0. 挿入した PDF のうち、使われているページを末尾に取り込む。
    //    以後 pages の id は「保存する PDF の中でのページ番号」に読み替える。
    const used = new Set(pages.map((p) => p.id));
    const indexOf = new Map();
    let grafted = 0;
    for (const x of extras) {
      const src = x.doc.asPDF();
      // 同じ挿入元のページは 1 つの対応表で取り込む (書体や画像など、ページ間で共有している
      // 部品が 1 回だけ写される。ページごとに取り込むと、その数だけ重複して巨大になる)
      let map = null;
      try {
        for (let j = 0; j < x.count; j++) {
          if (!used.has(x.start + j)) continue;
          map ??= pdf.newGraftMap();
          map.graftPage(-1, src, j);
          indexOf.set(x.start + j, mainCount + grafted++);
        }
      } finally {
        map?.destroy();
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

    const vtexts = items.filter((it) => it.vtext);
    const fontRef = vtexts.length ? embedVectorFont(pdf, vtexts) : null;

    let serial = 0;
    let redacted = false;
    for (const [pageIndex, list] of byPage) {
      const page = pdf.loadPage(pageIndex);
      try {
        const bounds = page.getBounds();

        // 墨消し: 先に中身を削除する (この後で塗りと他の書き込みを上に載せる)
        const redactions = list.filter((it) => it.redact);
        if (redactions.length) {
          // 他のソフトで付けたまま適用していない墨消しがあると、下の applyRedactions が
          // それも一緒に適用してしまう (利用者が指定していない範囲が黙って消える)。扱えないので止める。
          // (一覧は、こちらの墨消しを足す前に取っておく)
          const existing = [...page.getWidgets(), ...page.getAnnotations()];
          if (existing.some((a) => a.getType() === "Redact")) {
            throw new Error("このページには、他のソフトで付けた未適用の墨消しがあるため、墨消しを保存できません。元のソフトで適用するか取り除いてから開き直してください。");
          }
          const rects = [];
          for (const it of redactions) {
            const x = it.x + bounds[0];
            const y = it.y + bounds[1];
            const rect = [x, y, x + it.w, y + it.h];
            rects.push(rect);
            page.createAnnotation("Redact").setRect(rect);
          }
          page.applyRedactions(
            false, // 塗りは下で自前で描く
            mupdf.PDFPage.REDACT_IMAGE_PIXELS,
            mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
            mupdf.PDFPage.REDACT_TEXT_REMOVE,
          );
          // applyRedactions が消すのはページ本体の中身だけ。範囲に掛かる注釈 (コメント、テキスト
          // ボックス、スタンプなど) とフォームの入力欄は別の部品なので、ここで取り除く。
          // 残すと、その中身がファイルに残るうえ、保存した PDF では塗りの上に表示されてしまう。
          const hit = (b) => rects.some((r) => b[0] < r[2] && b[2] > r[0] && b[1] < r[3] && b[3] > r[1]);
          // (墨消しの適用で注釈の一覧が作り直されるので、ページを読み直して新しい一覧を使う)
          const fresh = pdf.loadPage(pageIndex);
          try {
            for (const a of [...fresh.getWidgets(), ...fresh.getAnnotations()]) {
              if (!hit(a.getBounds())) continue;
              // 入力欄の値は、欄の部品やその親に入っている。欄ごと消す前に値を消しておく
              for (let o = a.getObject(), depth = 0; o && o.isDictionary() && depth < 8; o = o.get("Parent"), depth++) {
                for (const k of ["V", "DV", "RV", "Contents", "RC", "AP"]) o.delete(k);
              }
              fresh.deleteAnnotation(a);
            }
          } finally {
            fresh.destroy();
          }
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
        let fontName = null;
        if (fontRef && list.some((it) => it.vtext)) {
          const fonts = pdf.newDictionary();
          const oldF = res.get("Font");
          if (oldF.isDictionary()) oldF.forEach((v, k) => fonts.put(k, v));
          for (let n = 0; ; n++) {
            fontName = `KpWF${n}`;
            if (fonts.get(fontName).isNull()) break;
          }
          fonts.put(fontName, fontRef);
          res.put("Font", fonts);
        }
        pageObj.put("Resources", res);

        let ops = "Q\n";
        // 画面と同じ順 (書き込んだ順) に重ねる。墨消しの塗りも同じ。
        // 以前は塗りを必ず先に描いていたが、吹き出し・文字の上から墨消しをした場合に、
        // 画面では黒が上なのに、保存すると吹き出し・文字が黒の上に出てしまっていた
        for (const it of list) {
          const x = it.x + bounds[0];
          const y = it.y + bounds[1];
          // 単位正方形 (左下原点) を、表示座標の矩形に置く
          const m = mupdf.Matrix.concat([it.w, 0, 0, -it.h, x, y + it.h], inv);
          if (it.vtext) {
            // 文字の座標系 (x 右・y 上) を、表示座標 (y 下向き) で時計回りに rot 度回して置く
            const th = ((it.rot || 0) * Math.PI) / 180;
            const cos = Math.cos(th);
            const sin = Math.sin(th);
            const tm = mupdf.Matrix.concat([cos, sin, sin, -cos, x, y], inv);
            const hex = textHex(it.text);
            if (hex) {
              ops += `q BT /${fontName} ${num(it.size)} Tf ${it.color.map(num).join(" ")} rg 0 Tr ${tm.map(num).join(" ")} Tm <${hex}> Tj ET Q\n`;
            }
          } else if (it.vpath) {
            // 図形・吹き出しの枠: 表示座標で書かれた描画命令を、PDF の座標に直して置く
            const pm = mupdf.Matrix.concat([1, 0, 0, 1, bounds[0], bounds[1]], inv);
            ops += `q ${pm.map(num).join(" ")} cm\n${it.ops}Q\n`;
          } else if (it.fill) {
            ops += `q ${it.fill.map(num).join(" ")} rg ${m.map(num).join(" ")} cm 0 0 1 1 re f Q\n`;
          } else {
            // 前に保存したときの名前 (KpW1 など) がページに残っていることがある。
            // 同じ名前で登録すると、前の文字やスタンプが今回の画像に置き換わってしまうので、空いている名前を使う
            let name;
            do name = `KpW${++serial}`;
            while (!xobj.get(name).isNull());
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

    // 4. 見た目に出ない情報の消去 (アプリ版の「セキュア書き出し」と同じ範囲)。
    //    - 文書のプロパティ (Info: 作成者・タイトル・作成ソフト・作成日時など)
    //    - XMP メタデータ (同じ情報の写し)
    //    - 追記保存で残った古い版の中身 (下の garbage 付きの書き出しで、使われていないものを捨てる)
    //    しおりとページの内容は変えない。
    if (secure) {
      const trailer = pdf.getTrailer();
      trailer.delete("Info");
      const root = trailer.get("Root");
      if (root.isDictionary()) root.delete("Metadata");
      if (!trailer.get("Info").isNull() || !trailer.get("Root").get("Metadata").isNull()) {
        throw new Error("文書の情報を消去できませんでした");
      }
    }

    // 書き足した画像を圧縮する (指定しないと無圧縮のまま入り、数 MB 単位で膨らむ)。
    // 墨消しやページの削除があるときは、消した中身が残らないよう不要なものを捨てて書き出す。
    const opts = ["compress=yes"];
    if (redacted || reordered || secure || wasEncrypted) opts.push("garbage=yes");
    if (wasEncrypted) opts.push("decrypt=yes");
    const buf = pdf.saveToBuffer(opts.join(","));
    try {
      return { bytes: new Uint8Array(buf.asUint8Array()), decrypted: wasEncrypted }; // wasm ヒープからコピー
    } finally {
      buf.destroy();
    }
  } finally {
    out.destroy();
    stream.destroy(); // 読み込みキャッシュをすぐ手放す (分割保存で何度も呼ばれる)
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
    docStream = new mupdf.Stream(new BlobStreamHandle(file));
    doc = mupdf.Document.openDocument(docStream, "application/pdf");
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
  /** 文字を「文字のまま」埋め込むための書体を受け取る。 */
  setFont({ bytes, name, index }) {
    setVectorFont(bytes, name || "MS-Mincho", index || 0);
    return { ok: true };
  },
  /** 渡された文字のうち、書体に無い字を返す。 */
  probeFont({ text }) {
    if (!vfont) return { available: false, missing: [] };
    const missing = new Set();
    for (const ch of text) if (ch !== "\n" && gidOf(ch.codePointAt(0)) === 0) missing.add(ch);
    return { available: true, missing: [...missing] };
  },
  /**
   * 画像を 1 ページの PDF にする (アプリ版と同じ決まり)。
   *   - A4。横長の画像は A4 横。縦横比を保って中央に置く。
   *   - 小さい画像は 150dpi 相当の原寸まで (それ以上は拡大しない)。大きい画像はページに収まるよう縮める。
   * orient は写真の向きの情報 (EXIF: 3 = 180°、6 = 右 90°、8 = 左 90°)。
   * JPEG は元のデータのまま入れる (画質は落ちない)。
   */
  imageToPdf({ bytes, orient }) {
    const A4_W = 595.28;
    const A4_H = 841.89;
    let image = null;
    let pdf = null;
    try {
      image = new mupdf.Image(new Uint8Array(bytes));
      let iw = image.getWidth();
      let ih = image.getHeight();
      if (!(iw > 0 && ih > 0)) throw new Error("画像の寸法を取得できませんでした");
      if (orient === 6 || orient === 8) [iw, ih] = [ih, iw];
      const landscape = iw > ih;
      const pageW = landscape ? A4_H : A4_W;
      const pageH = landscape ? A4_W : A4_H;
      let dw = (iw * 72) / 150;
      let dh = (ih * 72) / 150;
      if (dw > pageW || dh > pageH) {
        const k = Math.min(pageW / iw, pageH / ih);
        dw = iw * k;
        dh = ih * k;
      }
      const x = (pageW - dw) / 2;
      const y = (pageH - dh) / 2;
      let m = [dw, 0, 0, dh, x, y];
      if (orient === 3) m = [-dw, 0, 0, -dh, x + dw, y + dh];
      else if (orient === 6) m = [0, -dh, dw, 0, x, y + dh];
      else if (orient === 8) m = [0, dh, -dw, 0, x + dw, y];
      pdf = new mupdf.PDFDocument();
      const ref = pdf.addImage(image);
      const page = pdf.addPage([0, 0, pageW, pageH], 0, { XObject: { Im0: ref } }, `q ${m.map(num).join(" ")} cm /Im0 Do Q`);
      pdf.insertPage(-1, page);
      const buf = pdf.saveToBuffer("compress=yes");
      try {
        const out = new Uint8Array(buf.asUint8Array());
        return { result: { bytes: out }, transfer: [out.buffer] };
      } finally {
        buf.destroy();
      }
    } finally {
      try {
        image?.destroy();
        pdf?.destroy();
      } catch {
        /* ignore */
      }
    }
  },
  /** 別の PDF を挿入用に開く。ページは通し番号の末尾に続く。 */
  addSource({ file }) {
    if (!doc) throw new Error("文書が開かれていません");
    const stream = new mupdf.Stream(new BlobStreamHandle(file));
    let d;
    try {
      d = mupdf.Document.openDocument(stream, "application/pdf");
    } catch {
      stream.destroy();
      throw new Error("PDF として読み込めませんでした");
    }
    try {
      if (d.needsPassword()) throw new Error("パスワード付きの PDF は挿入できません");
      if (!d.asPDF()) throw new Error("PDF ではありません");
      const count = d.countPages();
      if (!count) throw new Error("ページがありません");
      const start = totalPages();
      const x = { doc: d, stream, file, start, count };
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
      if (!extras.some((x) => x.doc === d)) {
        d.destroy();
        stream.destroy();
      }
      throw e;
    }
  },
  render({ page, scale, rotate }) {
    if (!doc) throw new Error("文書が開かれていません");
    const r = renderPage(page, scale, rotate);
    return { result: { page, scale, width: r.width, height: r.height, pixels: r.pixels }, transfer: [r.pixels.buffer] };
  },
  export({ items, images, pages, secure }) {
    if (!doc || !currentFile) throw new Error("文書が開かれていません");
    const { bytes, decrypted } = exportWithOverlays(items, images, pages, !!secure);
    return { result: { bytes, decrypted }, transfer: [bytes.buffer] };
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
