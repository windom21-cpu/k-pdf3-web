// K-PDF3 Web — 編集機能 (PC 向け、試作)。
//
// いまあるのは「文字入れ」「スタンプ (日付・定型文字・画像)」と
// 「書き込みを焼き込んだ PDF の保存」。
// タブレット (指で操作する端末) では編集機能そのものを出さない。
//
// 書き込み (overlay) の持ち方はアプリ版 K-PDF3 に合わせている:
//   { id, page, type, x, y, w, h, props }   座標は表示どおりのページ左上原点の pt (72dpi)
//   type "text"  : props { text, fontSize, fontId, color }
//   type "stamp" : props { kind: "text-frame", text, fontSize, color, frame }
//                  props { kind: "image", assetId }
//   type "redaction" : props { color: "black" | "white" }
//                  保存するとき、範囲内の文字・画像を PDF の中身から削除する (pdf-worker.js)
//
// 画面に出す内容と保存する内容は、同じ関数 (drawOverlay) で canvas に描く。
// 画面と保存結果で位置や改行がずれないようにするため。

const $ = (id) => document.getElementById(id);

const PAD = 2; // 文字枠と文字の間 (pt)
const LINE_H = 1.3;
const EXPORT_DPI = 900; // アプリ版と同じ解像度で焼き込む
const EXPORT_MAX_PX = 8192;
const STAMP_MIN = 8; // スタンプの最小辺 (pt)
const IMAGE_MAX_PX = 1600; // 登録する画像の最大辺

const FONTS = {
  mincho: '"MS 明朝", "MS Mincho", "Hiragino Mincho ProN", "Yu Mincho", "IPAexMincho", "Noto Serif JP", serif',
  gothic: '"MS ゴシック", "MS Gothic", "Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans JP", sans-serif',
};
const COLORS = { black: "#000000", red: "#cc0000", blue: "#0033cc" };

// 組み込みのスタンプ。日付は押した時点の日付になる。
const STAMP_TEMPLATES = [
  { id: "date-numeric", label: "日付(短)", frame: "rect", font: "hanko", fontSize: 13, w: 90, h: 40, text: () => dateText("numeric") },
  { id: "date-kanji", label: "日付(令和)", frame: "rect", font: "hanko", fontSize: 13, w: 130, h: 40, text: () => dateText("kanji") },
  { id: "utsushi", label: "写", frame: "rect", fontSize: 20, text: () => "写" },
  { id: "fukuhon", label: "副本", frame: "rect", fontSize: 20, text: () => "副本" },
  { id: "seihon", label: "正本", frame: "rect", fontSize: 20, text: () => "正本" },
  { id: "in", label: "印", frame: "circle", fontSize: 14, w: 60, h: 60, text: () => "印" },
];

// 登録できる日付印の形式 (アプリ版と同じ 5 形式)。1 桁の数字は「-8」のようにハイフンで桁を埋める。
// spaced は紙の「　年　月　日」欄に数字だけを等間隔で置く形式 (幅を変えて字間を合わせる)。
const DATE_FORMATS = [
  { id: "date-numeric-dash", note: "" },
  { id: "date-numeric-fw", note: "(ピリオド全角)" },
  { id: "date-kanji-dash", note: "" },
  { id: "date-numeric-spaced", note: "(数字だけ。紙の年月日欄に合わせる)", spacing: 3 },
  { id: "date-numeric-spaced-2", note: "(年月だけ。日は手書き)", spacing: 2 },
];

function dateText(kind) {
  const d = new Date();
  const reiwa = d.getFullYear() - 2018; // 令和元年 = 2019 年
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const dp = (n) => (n < 10 ? `-${n}` : String(n));
  switch (kind) {
    case "kanji":
      return `令和${reiwa}年${m}月${day}日`;
    case "numeric":
      return `${reiwa}.${m}.${day}`;
    case "date-numeric-fw":
      return `${dp(reiwa)}\uFF0E${dp(m)}\uFF0E${dp(day)}`; // 全角ピリオド
    case "date-kanji-dash":
      return `令和${dp(reiwa)}年${dp(m)}月${dp(day)}日`;
    case "date-numeric-spaced":
      return `${dp(reiwa)} ${dp(m)} ${dp(day)}`;
    case "date-numeric-spaced-2":
      return `${dp(reiwa)} ${dp(m)}`;
    default:
      return `${dp(reiwa)}.${dp(m)}.${dp(day)}`;
  }
}

// 自分で登録したスタンプ (日付印・文字)。小さいので localStorage に置く。
function loadPresets() {
  try {
    const list = JSON.parse(localStorage.getItem("kpdf3web.stampPresets") || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function savePresets(list) {
  try {
    localStorage.setItem("kpdf3web.stampPresets", JSON.stringify(list));
  } catch {
    api.toast("スタンプを登録できませんでした(端末内に保管できません)。");
  }
}

function presetSpec(p) {
  const text = p.kind === "date" ? dateText(p.format) : p.text;
  const spacing = p.kind === "date" ? DATE_FORMATS.find((f) => f.id === p.format)?.spacing : undefined;
  const size = spacing
    ? { w: p.fontSize * (spacing === 3 ? 7 : 4.6), h: p.fontSize * 2.2 }
    : stampTextSize(text, p.fontSize, p.font || "gothic");
  const props = { kind: "text-frame", text, fontSize: p.fontSize, color: p.color, frame: p.frame, font: p.font || "gothic" };
  if (spacing) props.spacing = spacing;
  return { ...size, props };
}

let api = null;
let overlays = [];
let docKey = null;
let sources = []; // 挿入した PDF [{ name, file, start, count }] (読み込んだ順。再読み込み後の復元に使う)
let selectedId = null;
let editing = null; // { ov, textarea, before, isNew }
let tool = "select"; // "select" | "text" | "stamp" | "redact"
let redactColor = "black";
let stampSpec = null; // これから押すスタンプ { w, h, props }
let undoStack = [];
let redoStack = [];
const defaults = { fontId: "mincho", fontSize: 12, color: "black" };
const stampDefaults = { color: "red", frame: "rect", font: "gothic" };
const measureCtx = document.createElement("canvas").getContext("2d");

export const canEdit = !matchMedia("(pointer: coarse)").matches;

// ---------------------------------------------------------------- 採寸と描画

function fontCss(props, px) {
  return `${px}px ${FONTS[props.fontId] || FONTS.mincho}`;
}
// スタンプの書体。
//   hanko : 半角の数字・記号は日付印用の数字書体 (アプリ版と同じ CrashNumberingSerif)、それ以外は明朝
//   mincho / gothic : 全部その書体
const STAMP_FONT_LABELS = { hanko: "日付印の数字+明朝", mincho: "明朝", gothic: "ゴシック" };
function stampFont(font, px, half) {
  if (font === "hanko") return `bold ${px}px ${half ? '"CrashNumberingSerif", ' : ""}${FONTS.mincho}`;
  return `bold ${px}px ${font === "mincho" ? FONTS.mincho : FONTS.gothic}`;
}

/** 半角と全角で書体を切り替えながら、1 行分の文字を測る。 */
function stampRuns(ctx, text, font, px) {
  const runs = [];
  let total = 0;
  let asc = 0;
  let desc = 0;
  let cur = "";
  let curHalf = null;
  const flush = () => {
    if (!cur) return;
    const f = stampFont(font, px, curHalf);
    ctx.font = f;
    const m = ctx.measureText(cur);
    runs.push({ text: cur, font: f, w: m.width });
    total += m.width;
    asc = Math.max(asc, m.actualBoundingBoxAscent ?? px * 0.8);
    desc = Math.max(desc, m.actualBoundingBoxDescent ?? 0);
    cur = "";
  };
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const half = code >= 0x20 && code <= 0x7e;
    if (half !== curHalf) flush();
    curHalf = half;
    cur += ch;
  }
  flush();
  return { runs, total, asc, desc };
}

function drawRuns(ctx, r, cx, y) {
  let x = cx - r.total / 2;
  ctx.textAlign = "left";
  for (const run of r.runs) {
    ctx.font = run.font;
    ctx.fillText(run.text, x, y);
    x += run.w;
  }
}

function measure(ov) {
  if (ov.type !== "text") return;
  const p = ov.props;
  measureCtx.font = fontCss(p, 100);
  let maxW = 0;
  const lines = p.text.split("\n");
  for (const line of lines) maxW = Math.max(maxW, measureCtx.measureText(line).width);
  const w = (maxW / 100) * p.fontSize + PAD * 2;
  const h = lines.length * LINE_H * p.fontSize + PAD * 2;
  const swap = ov.rot === 90 || ov.rot === 270;
  ov.w = swap ? h : w;
  ov.h = swap ? w : h;
}

/** 文字スタンプの大きさ (幅は文字数に合わせる)。 */
function stampTextSize(text, fontSize, font) {
  const tw = (stampRuns(measureCtx, text, font, 100).total / 100) * fontSize;
  return { w: Math.max(fontSize * 2.4, tw + fontSize * 1.4), h: fontSize * 2.2 };
}

function drawText(ctx, ov) {
  const p = ov.props;
  ctx.font = fontCss(p, p.fontSize);
  ctx.fillStyle = COLORS[p.color] || COLORS.black;
  ctx.textBaseline = "alphabetic";
  const m = ctx.measureText("国");
  const asc = m.fontBoundingBoxAscent ?? p.fontSize * 0.88;
  const desc = m.fontBoundingBoxDescent ?? p.fontSize * 0.12;
  const lineH = LINE_H * p.fontSize;
  p.text.split("\n").forEach((line, i) => {
    ctx.fillText(line, PAD, PAD + i * lineH + (lineH - (asc + desc)) / 2 + asc);
  });
}

function drawTextStamp(ctx, ov) {
  const p = ov.props;
  const color = COLORS[p.color] || COLORS.red;
  const lw = Math.max(0.8, p.fontSize * 0.09);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  if (p.frame === "rect") {
    ctx.strokeRect(lw / 2, lw / 2, ov.w - lw, ov.h - lw);
  } else if (p.frame === "circle") {
    ctx.beginPath();
    ctx.ellipse(ov.w / 2, ov.h / 2, (ov.w - lw) / 2, (ov.h - lw) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.textBaseline = "alphabetic";
  const font = p.font || "gothic"; // 書体の指定がない古い書き込みはゴシック
  // 文字の実際の高さの中央を枠の中央に合わせる
  const whole = stampRuns(ctx, p.text, font, p.fontSize);
  const y = ov.h / 2 + (whole.asc - whole.desc) / 2;
  if (p.spacing) {
    // 数字を枠の幅に等間隔で置く (幅を変えると字間が変わる)
    const tokens = p.text.split(" ");
    tokens.forEach((t, i) => drawRuns(ctx, stampRuns(ctx, t, font, p.fontSize), (ov.w * (i + 0.5)) / tokens.length, y));
  } else {
    drawRuns(ctx, whole, ov.w / 2, y);
  }
}

/**
 * ctx は pt 単位、原点は overlay の左上。
 * ov.rot は「書き込んだ後にページを回した角度」。書き込みは紙に書いたものとして
 * ページと一緒に回るので、中身を回して描く (枠 w, h は回転後の大きさ)。
 */
function drawOverlay(ctx, ov) {
  if (!ov.rot) return drawUpright(ctx, ov);
  const swap = ov.rot === 90 || ov.rot === 270;
  const w0 = swap ? ov.h : ov.w;
  const h0 = swap ? ov.w : ov.h;
  ctx.save();
  if (ov.rot === 90) ctx.translate(h0, 0);
  else if (ov.rot === 180) ctx.translate(w0, h0);
  else ctx.translate(0, w0);
  ctx.rotate((ov.rot * Math.PI) / 180);
  drawUpright(ctx, { ...ov, w: w0, h: h0, rot: 0 });
  ctx.restore();
}

function drawUpright(ctx, ov) {
  if (ov.type === "text") return drawText(ctx, ov);
  if (ov.type === "stamp" && ov.props.kind === "text-frame") return drawTextStamp(ctx, ov);
  if (ov.type === "redaction") {
    ctx.fillStyle = ov.props.color === "white" ? "#ffffff" : "#000000";
    ctx.fillRect(0, 0, ov.w, ov.h);
    return;
  }
  if (ov.type === "stamp" && ov.props.kind === "image") {
    const bmp = assetBitmap(ov.props.assetId);
    if (bmp) {
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bmp, 0, 0, ov.w, ov.h);
    }
  }
}

function renderToCanvas(canvas, ov, scale) {
  canvas.width = Math.max(1, Math.ceil(ov.w * scale));
  canvas.height = Math.max(1, Math.ceil(ov.h * scale));
  const ctx = canvas.getContext("2d");
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawOverlay(ctx, ov);
}

// ---------------------------------------------------------------- 端末内への保管 (IndexedDB)
//   work   : PDF ごとの書き込み途中の内容
//   assets : 登録したスタンプ画像 (全 PDF 共通)

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("kpdf3web", 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("work")) d.createObjectStore("work");
      if (!d.objectStoreNames.contains("assets")) d.createObjectStore("assets", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("別のタブで古い版が開いています"));
  });
  return dbPromise;
}

async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

let persistTimer = 0;
let persistFailed = false;
let persistPending = null;
/** 待っている保管があれば、すぐに済ませる (別の PDF に切り替える前に呼ぶ)。 */
function flushPersist() {
  clearTimeout(persistTimer);
  const run = persistPending;
  persistPending = null;
  run?.();
}
function persistSoon() {
  if (restoring) return; // 復元が済む前の空の状態で、保管してある内容を上書きしない
  flushPersist(); // 別の PDF の分が待っていたら、取り消さずに先に済ませる
  const key = docKey;
  const data = JSON.stringify(overlays);
  const order = orderChanged() ? api.getOrder() : null;
  // 挿入した PDF は、いまの並びで使っているときだけ一緒に保管する
  const mainCount = api.state.doc.mainCount;
  const keep = order && order.some((e) => e.id >= mainCount) ? sources.map((x) => ({ ...x })) : [];
  persistPending = async () => {
    try {
      if (data === "[]" && !order) await idb("work", "readwrite", (s) => s.delete(key));
      else await idb("work", "readwrite", (s) => s.put({ overlays: JSON.parse(data), order, sources: keep, updated: Date.now() }, key));
    } catch {
      if (!persistFailed) {
        persistFailed = true;
        api.toast("書き込みを端末内に保管できませんでした。ページを閉じる前に PDF として保存してください。", 9000);
      }
    }
  };
  persistTimer = setTimeout(flushPersist, 300);
}

// ---------------------------------------------------------------- スタンプ画像

const assets = new Map(); // id -> { id, name, blob, w, h, hidden, bitmap? }
let assetsLoaded = null;

function loadAssets() {
  assetsLoaded ??= (async () => {
    try {
      // 同じ保管場所に、文字埋め込み用の書体 (kind: "font") も入っているので除く
      const list = ((await idb("assets", "readonly", (s) => s.getAll())) || []).filter((a) => a.kind !== "font");
      for (const a of list) assets.set(a.id, a);
      await Promise.all(list.map(decodeAsset));
    } catch {
      /* 保管庫が使えなくても文字入れは使える */
    }
  })();
  return assetsLoaded;
}

async function decodeAsset(a) {
  try {
    a.bitmap = await createImageBitmap(a.blob);
  } catch {
    a.bitmap = null;
  }
}

function assetBitmap(id) {
  return assets.get(id)?.bitmap || null;
}

// 白い紙の部分を透明にする (アプリ版と同じ考え方: 濃い部分は不透明、白は透明、境目だけなだらかに)
function whiteToTransparent(ctx) {
  const img = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    const k = lum <= 0.5 ? 1 : lum >= 0.85 ? 0 : 1 - (lum - 0.5) / 0.35;
    d[i + 3] = Math.round(d[i + 3] * k);
  }
  ctx.putImageData(img, 0, 0);
}

async function registerImage(file, transparent) {
  const src = await createImageBitmap(file);
  const k = Math.min(1, IMAGE_MAX_PX / Math.max(src.width, src.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(src.width * k));
  canvas.height = Math.max(1, Math.round(src.height * k));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
  src.close?.();
  if (transparent) whiteToTransparent(ctx);
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("画像を変換できませんでした"))), "image/png"));
  const a = { id: crypto.randomUUID(), name: file.name || "画像", blob, w: canvas.width, h: canvas.height, hidden: false };
  await idb("assets", "readwrite", (s) => s.put(a));
  await decodeAsset(a);
  assets.set(a.id, a);
  return a;
}

async function hideAsset(id) {
  // すでに押したスタンプが消えないよう、画像そのものは残して一覧から外すだけにする
  const a = assets.get(id);
  if (!a) return;
  a.hidden = true;
  const { bitmap, ...rec } = a;
  await idb("assets", "readwrite", (s) => s.put(rec)).catch(() => {});
}

// ---------------------------------------------------------------- 変更と取り消し

// 取り消し用の控え。書き込みとページの並びをまとめて持つ。
const snapshot = (ovs = overlays) => JSON.stringify({ overlays: ovs, order: api.getOrder() });
function restore(text) {
  const snap = JSON.parse(text);
  overlays = snap.overlays;
  if (JSON.stringify(snap.order) !== JSON.stringify(api.getOrder())) api.setOrder(snap.order);
}

function mutate(fn) {
  undoStack.push(snapshot());
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  fn();
  afterChange();
}

function afterChange() {
  persistSoon();
  refreshAll();
  updateBars();
}

function undo() {
  if (editing || !undoStack.length) return;
  redoStack.push(snapshot());
  restore(undoStack.pop());
  if (!overlays.some((o) => o.id === selectedId)) selectedId = null;
  afterChange();
}

function redo() {
  if (editing || !redoStack.length) return;
  undoStack.push(snapshot());
  restore(redoStack.pop());
  if (!overlays.some((o) => o.id === selectedId)) selectedId = null;
  afterChange();
}

const byId = (id) => overlays.find((o) => o.id === id) || null;

// ov.page は「元の PDF のページ番号」。並べ替えや削除をしても書き込みが付いていくようにするため。
// 画面での位置 (何番目に出ているか) は disp() で引く。削除したページなら -1。
const disp = (ov) => api.displayOf(ov.page);

// ---------------------------------------------------------------- 画面への表示

function buildLayer(i, p) {
  if (!p.ovLayer) {
    p.ovLayer = document.createElement("div");
    p.ovLayer.className = "ov-layer";
    p.el.appendChild(p.ovLayer);
    p.el.dataset.page = String(i);
  }
  const layer = p.ovLayer;
  for (const el of [...layer.children]) if (!el.classList.contains("ov-edit")) el.remove();
  const z = api.pageZoom(i);
  const pid = api.pageId(i);
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  for (const ov of overlays) {
    if (ov.page !== pid) continue;
    const selected = ov.id === selectedId;
    const el = document.createElement("div");
    el.className = "ov" + (selected ? " selected" : "") + (ov.type === "redaction" ? ` redact ${ov.props.color}` : "");
    el.dataset.id = ov.id;
    el.style.left = ov.x * z + "px";
    el.style.top = ov.y * z + "px";
    el.style.width = ov.w * z + "px";
    el.style.height = ov.h * z + "px";
    if (editing && editing.ov.id === ov.id) el.style.visibility = "hidden";
    const canvas = document.createElement("canvas");
    renderToCanvas(canvas, ov, z * dpr);
    el.appendChild(canvas);
    if (selected && (ov.type === "stamp" || ov.type === "redaction")) {
      const handle = document.createElement("div");
      handle.className = "ov-handle";
      handle.title = "ドラッグで大きさを変える";
      el.appendChild(handle);
    }
    layer.appendChild(el);
  }
  if (editing && editing.ov.page === pid) placeTextarea();
}

function refreshAll() {
  if (!api.state.doc) return;
  for (const [i, p] of api.state.pages) buildLayer(i, p);
}

export function pageCreated(i, p) {
  if (canEdit) buildLayer(i, p);
}
export function pagePlaced(i, p) {
  if (canEdit && p.ovLayer) buildLayer(i, p);
}

// ---------------------------------------------------------------- 文字の入力

function placeTextarea() {
  const { ov, textarea } = editing;
  const z = api.pageZoom(disp(ov));
  const p = ov.props;
  const s = textarea.style;
  s.left = ov.x * z + "px";
  s.top = ov.y * z + "px";
  s.font = fontCss(p, p.fontSize * z);
  s.lineHeight = String(LINE_H);
  s.padding = PAD * z + "px";
  s.color = COLORS[p.color] || COLORS.black;
  s.width = (ov.w + p.fontSize * 1.5) * z + "px";
  s.height = ov.h * z + "px";
}

function startEditing(ov, isNew) {
  commitEditing();
  if (!ov || ov.type !== "text") return;
  if (ov.rot) {
    api.toast("ページを回転する前に入れた文字は修正できません。削除して入れ直してください。");
    return;
  }
  const p = api.state.pages.get(disp(ov));
  if (!p) return;
  selectedId = ov.id;
  const textarea = document.createElement("textarea");
  textarea.className = "ov-edit";
  textarea.spellcheck = false;
  textarea.wrap = "off";
  textarea.value = ov.props.text;
  editing = { ov, textarea, before: JSON.stringify(overlays), isNew };
  buildLayer(disp(ov), p);
  p.ovLayer.appendChild(textarea);
  placeTextarea();
  textarea.addEventListener("input", () => {
    ov.props.text = textarea.value;
    measure(ov);
    placeTextarea();
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.isComposing) return; // 日本語変換中の Enter / Esc は変換に使う
    if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      commitEditing();
    }
    // 保存 (Ctrl+S) と印刷 (Ctrl+P) は、入力中でもアプリ側で受ける (止めるとブラウザの
    // 「ページを保存」やこの画面の印刷になってしまう)。入力中の文字は確定してから進む
    const k = (e.key || "").toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === "s" || k === "p")) {
      commitEditing();
      return;
    }
    e.stopPropagation();
  });
  textarea.addEventListener("blur", () => {
    // ツールバーの操作 (書体変更など) で一時的に外れただけなら確定しない
    setTimeout(() => {
      if (editing && editing.textarea === textarea && document.activeElement !== textarea) {
        const a = document.activeElement;
        if (a && a.closest && a.closest("#propbar")) return;
        commitEditing();
      }
    }, 0);
  });
  textarea.focus();
  if (!isNew) textarea.select();
  updateBars();
}

export function commitEditing() {
  if (!editing) return;
  const { ov, textarea, before, isNew } = editing;
  editing = null;
  ov.props.text = textarea.value.replace(/\s+$/, "");
  textarea.remove();
  if (ov.props.text === "") {
    overlays = overlays.filter((o) => o !== ov);
    if (selectedId === ov.id) selectedId = null;
  } else measure(ov);
  const after = JSON.stringify(overlays);
  // 新規作成は「作る前」の状態を、修正は「修正前」の状態を取り消し先にする
  const base = isNew ? JSON.stringify(JSON.parse(before).filter((o) => o.id !== ov.id)) : before;
  if (after !== base) {
    undoStack.push(snapshot(JSON.parse(base)));
    redoStack = [];
  }
  afterChange();
}

function createTextAt(page, x, y) {
  const props = { text: "", fontSize: defaults.fontSize, fontId: defaults.fontId, color: defaults.color };
  const ov = { id: crypto.randomUUID(), page: api.pageId(page), type: "text", x: 0, y: 0, w: 0, h: 0, props };
  measure(ov);
  ov.x = Math.max(0, x - PAD);
  ov.y = Math.max(0, y - ov.h / 2); // クリックした高さが 1 行目の中央になるように
  overlays.push(ov);
  startEditing(ov, true);
}

// ---------------------------------------------------------------- スタンプ

function textStampSpec(tmpl, text) {
  const fontSize = tmpl.fontSize;
  const font = tmpl.font ?? stampDefaults.font;
  const size = tmpl.w ? { w: tmpl.w, h: tmpl.h } : stampTextSize(text, fontSize, font);
  return { ...size, props: { kind: "text-frame", text, fontSize, color: stampDefaults.color, frame: tmpl.frame ?? stampDefaults.frame, font } };
}

function imageStampSpec(a) {
  const k = (a.lastSize || 60) / Math.max(a.w, a.h);
  return { w: a.w * k, h: a.h * k, props: { kind: "image", assetId: a.id } };
}

function armStamp(spec) {
  commitEditing();
  stampSpec = spec;
  setTool("stamp");
  closeStampPop();
  drawGhost();
}

function placeStampAt(page, x, y) {
  const s = stampSpec;
  const ov = {
    id: crypto.randomUUID(),
    page: api.pageId(page),
    type: "stamp",
    x: Math.min(Math.max(0, x - s.w / 2), Math.max(0, api.pageW(page) - s.w)),
    y: Math.min(Math.max(0, y - s.h / 2), Math.max(0, api.pageH(page) - s.h)),
    w: s.w,
    h: s.h,
    props: { ...s.props },
  };
  // 押した直後のスタンプを選択状態にする。スタンプを続けて押せる状態のまま、
  // いま押したものの移動や大きさ・幅の変更ができる。
  mutate(() => {
    overlays.push(ov);
    selectedId = ov.id;
  });
}

// カーソルに付いて動く「これから押すもの」の見本
let ghostZoom = 0;
function drawGhost() {
  const ghost = $("stamp-ghost");
  if (tool !== "stamp" || !stampSpec) {
    ghost.hidden = true;
    return;
  }
  const z = api.pageZoom(api.state.current);
  ghostZoom = z;
  const canvas = ghost.firstElementChild;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  renderToCanvas(canvas, { type: "stamp", w: stampSpec.w, h: stampSpec.h, props: stampSpec.props }, z * dpr);
  canvas.style.width = stampSpec.w * z + "px";
  canvas.style.height = stampSpec.h * z + "px";
}

function moveGhost(e) {
  const ghost = $("stamp-ghost");
  if (tool !== "stamp" || !stampSpec) return;
  const over = e.target.closest && e.target.closest(".page");
  // 直前に押したスタンプの上では見本を消す (そこでは移動・大きさ変更になる)
  if (!over || drag || e.target.closest(".ov.selected")) {
    ghost.hidden = true;
    return;
  }
  const z = api.pageZoom(Number(over.dataset.page));
  if (z !== ghostZoom) {
    ghostZoom = z;
    const canvas = ghost.firstElementChild;
    canvas.style.width = stampSpec.w * z + "px";
    canvas.style.height = stampSpec.h * z + "px";
  }
  ghost.hidden = false;
  ghost.style.left = e.clientX - (stampSpec.w * z) / 2 + "px";
  ghost.style.top = e.clientY - (stampSpec.h * z) / 2 + "px";
}

function closeStampPop() {
  $("stamp-pop").hidden = true;
  $("btn-stamp").classList.toggle("active", tool === "stamp");
}

function thumbButton(label, spec, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "stamp-item";
  const canvas = document.createElement("canvas");
  const boxW = 84;
  const boxH = 46;
  const k = Math.min(boxW / spec.w, boxH / spec.h, 1.2);
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  renderToCanvas(canvas, { type: "stamp", w: spec.w, h: spec.h, props: spec.props }, k * dpr);
  canvas.style.width = spec.w * k + "px";
  canvas.style.height = spec.h * k + "px";
  const box = document.createElement("span");
  box.className = "stamp-thumb";
  box.appendChild(canvas);
  const cap = document.createElement("span");
  cap.className = "stamp-cap";
  cap.textContent = label;
  b.append(box, cap);
  b.addEventListener("click", onClick);
  return b;
}

async function openStampPop() {
  await loadAssets();
  $("stamp-color").value = stampDefaults.color;
  $("stamp-frame").value = stampDefaults.frame;
  $("stamp-font").value = stampDefaults.font;
  const list = $("stamp-list");
  list.textContent = "";
  for (const t of STAMP_TEMPLATES) {
    const spec = textStampSpec(t, t.text());
    list.appendChild(thumbButton(t.label, spec, () => armStamp(textStampSpec(t, t.text()))));
  }
  for (const p of loadPresets()) {
    const wrap = document.createElement("span");
    wrap.className = "stamp-wrap";
    wrap.appendChild(thumbButton(p.label, presetSpec(p), () => armStamp(presetSpec(p))));
    const del = document.createElement("button");
    del.type = "button";
    del.className = "stamp-del";
    del.title = "一覧から外す";
    del.textContent = "×";
    del.addEventListener("click", () => {
      savePresets(loadPresets().filter((q) => q.id !== p.id));
      openStampPop();
    });
    wrap.appendChild(del);
    list.appendChild(wrap);
  }
  for (const a of assets.values()) {
    if (a.hidden || !a.bitmap) continue;
    const wrap = document.createElement("span");
    wrap.className = "stamp-wrap";
    wrap.appendChild(thumbButton(a.name, imageStampSpec(a), () => armStamp(imageStampSpec(a))));
    const del = document.createElement("button");
    del.type = "button";
    del.className = "stamp-del";
    del.title = "一覧から外す";
    del.textContent = "×";
    del.addEventListener("click", async () => {
      await hideAsset(a.id);
      openStampPop();
    });
    wrap.appendChild(del);
    list.appendChild(wrap);
  }
  $("stamp-pop").hidden = false;
  $("btn-stamp").classList.add("active");
}

// ---------------------------------------------------------------- 選択・移動・道具

function setTool(name) {
  tool = name;
  if (name !== "stamp") stampSpec = null;
  document.body.classList.toggle("tool-text", name === "text");
  document.body.classList.toggle("tool-stamp", name === "stamp");
  document.body.classList.toggle("tool-redact", name === "redact");
  $("btn-redact").classList.toggle("active", name === "redact");
  $("btn-text").classList.toggle("active", name === "text");
  $("btn-stamp").classList.toggle("active", name === "stamp");
  if (name !== "stamp") $("stamp-ghost").hidden = true;
  updateBars();
}

function select(id) {
  if (selectedId === id) return;
  selectedId = id;
  refreshAll();
  updateBars();
}

// 「保存していない変更があるか」。最後に PDF として保存した時点の内容と比べる。
// (書き込み自体は端末内に自動で保管しているが、PDF には「保存」するまで入らない)
let savedSnap = null;
function isDirty() {
  if (!api?.state.doc) return false;
  if (!overlays.length && !orderChanged()) return false;
  return snapshot() !== savedSnap;
}

function updateBars() {
  api.setDirty?.(isDirty());
  const ov = byId(selectedId);
  const kind = ov
    ? ov.type === "text"
      ? "text"
      : ov.type === "redaction"
        ? "redact"
        : ov.props.kind === "image"
          ? "image"
          : "stamp"
    : tool === "text"
      ? "text"
      : tool === "stamp"
        ? "placing"
        : tool === "redact"
          ? "redact"
          : "";
  if (kind === "redact") $("prop-redact").value = ov ? ov.props.color : redactColor;
  const bar = $("propbar");
  // 帯はページの右上に浮かせてある (高さを取らない)。何も選んでいないとき (idle) は CSS で隠す
  bar.hidden = !api.state.doc;
  bar.dataset.kind = kind || "idle";
  const src = ov ? ov.props : defaults;
  if (kind === "text") {
    $("prop-font").value = src.fontId;
    $("prop-size").value = String(src.fontSize);
  }
  if (kind === "text" || kind === "stamp") $("prop-color").value = src.color;
  if (kind === "stamp") $("prop-stampfont").value = src.font || "gothic";
  $("btn-delete").disabled = !ov;
  $("btn-undo").disabled = !undoStack.length;
  $("btn-redo").disabled = !redoStack.length;
  $("btn-save").classList.toggle("attention", overlays.length > 0 || orderChanged());
  updatePageOps();
}

function applyProp(key, value) {
  const ov = byId(selectedId);
  if ((!ov || ov.type === "text") && key !== "font") defaults[key] = value;
  if (!ov) return;
  if (editing && editing.ov === ov) {
    ov.props[key] = value;
    measure(ov);
    placeTextarea();
    editing.textarea.focus();
    return;
  }
  if (ov.type === "redaction") return;
  if (ov.type === "stamp" && (ov.props.kind !== "text-frame" || (key !== "color" && key !== "font"))) return;
  mutate(() => {
    ov.props[key] = value;
    measure(ov);
  });
}

function deleteSelected() {
  const ov = byId(selectedId);
  if (!ov) return;
  if (editing) {
    editing.textarea.value = "";
    commitEditing();
    return;
  }
  mutate(() => {
    overlays = overlays.filter((o) => o !== ov);
    selectedId = null;
  });
}

let drag = null;

function onPointerDown(e) {
  if (!api.state.doc || e.button !== 0) return;
  if (e.target.closest(".ov-edit")) return;
  const pageEl = e.target.closest(".page");

  const onSelected = e.target.closest(".ov.selected");
  if (tool === "redact" && !onSelected) {
    if (!pageEl) return;
    e.preventDefault();
    const i = Number(pageEl.dataset.page);
    const rect = pageEl.getBoundingClientRect();
    const z = api.pageZoom(i);
    const box = document.createElement("div");
    box.className = `redact-draft ${redactColor}`;
    pageEl.appendChild(box);
    drag = { mode: "draw", page: i, rect, z, box, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false, ov: null };
    if (selectedId) select(null);
    return;
  }
  if (tool === "stamp" && stampSpec && !onSelected) {
    if (!pageEl) return;
    e.preventDefault();
    const i = Number(pageEl.dataset.page);
    const rect = pageEl.getBoundingClientRect();
    const z = api.pageZoom(i);
    placeStampAt(i, (e.clientX - rect.left) / z, (e.clientY - rect.top) / z);
    return; // 続けて押せるよう、スタンプのままにする (Esc で終了)
  }

  const ovEl = e.target.closest(".ov");
  if (ovEl) {
    const ov = byId(ovEl.dataset.id);
    if (!ov) return;
    commitEditing();
    e.preventDefault();
    const base = { ov, startX: e.clientX, startY: e.clientY, moved: false, pointerId: e.pointerId };
    if (e.target.classList.contains("ov-handle")) {
      drag = { ...base, mode: "resize", w0: ov.w, h0: ov.h };
    } else {
      select(ov.id);
      drag = { ...base, mode: "move", x0: ov.x, y0: ov.y };
    }
    return;
  }

  if (tool === "text" && pageEl) {
    e.preventDefault();
    const i = Number(pageEl.dataset.page);
    const rect = pageEl.getBoundingClientRect();
    const z = api.pageZoom(i);
    createTextAt(i, (e.clientX - rect.left) / z, (e.clientY - rect.top) / z);
    setTool("select");
    return;
  }

  if (editing) commitEditing();
  else if (selectedId) select(null);
}

function onPointerMove(e) {
  moveGhost(e);
  if (!drag || e.pointerId !== drag.pointerId) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.moved && Math.hypot(dx, dy) < 3) return;
  drag.moved = true;
  if (drag.mode === "draw") {
    // ページの中に収めた矩形 (pt)
    const { rect, z, page } = drag;
    const cl = (v, max) => Math.min(Math.max(0, v), max);
    const x1 = cl((drag.startX - rect.left) / z, api.pageW(page));
    const y1 = cl((drag.startY - rect.top) / z, api.pageH(page));
    const x2 = cl((e.clientX - rect.left) / z, api.pageW(page));
    const y2 = cl((e.clientY - rect.top) / z, api.pageH(page));
    drag.r = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
    const s = drag.box.style;
    s.left = drag.r.x * z + "px";
    s.top = drag.r.y * z + "px";
    s.width = drag.r.w * z + "px";
    s.height = drag.r.h * z + "px";
    return;
  }
  const ov = drag.ov;
  const z = api.pageZoom(disp(ov));
  const el = document.querySelector(`.ov[data-id="${ov.id}"]`);
  if (drag.mode === "resize" && ov.type === "redaction") {
    // 墨消しは縦横を自由に変える
    const w = Math.min(Math.max(2, drag.w0 + dx / z), api.pageW(disp(ov)) - ov.x);
    const h = Math.min(Math.max(2, drag.h0 + dy / z), api.pageH(disp(ov)) - ov.y);
    drag.free = { w, h };
    if (el) {
      el.style.width = w * z + "px";
      el.style.height = h * z + "px";
    }
    return;
  }
  if (drag.mode === "resize" && ov.props.spacing && !ov.rot) {
    // 字間を合わせる日付印は、幅だけを変える
    const w = Math.min(Math.max(ov.props.fontSize * 2, drag.w0 + dx / z), api.pageW(disp(ov)) - ov.x);
    drag.k = w / drag.w0;
    drag.widthOnly = true;
    if (el) {
      el.style.width = w * z + "px";
      const canvas = el.firstElementChild;
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      renderToCanvas(canvas, { ...ov, w }, z * dpr);
    }
    return;
  }
  if (drag.mode === "resize") {
    // 縦横比を保ったまま拡大縮小。ページからはみ出さない範囲に収める。
    let k = Math.max((drag.w0 + dx / z) / drag.w0, (drag.h0 + dy / z) / drag.h0);
    k = Math.max(k, STAMP_MIN / Math.min(drag.w0, drag.h0));
    k = Math.min(k, (api.pageW(disp(ov)) - ov.x) / drag.w0, (api.pageH(disp(ov)) - ov.y) / drag.h0);
    drag.k = k;
    if (el) {
      el.style.width = drag.w0 * k * z + "px";
      el.style.height = drag.h0 * k * z + "px";
    }
    return;
  }
  drag.nx = Math.min(Math.max(0, drag.x0 + dx / z), Math.max(0, api.pageW(disp(ov)) - ov.w));
  drag.ny = Math.min(Math.max(0, drag.y0 + dy / z), Math.max(0, api.pageH(disp(ov)) - ov.h));
  if (el) {
    el.style.left = drag.nx * z + "px";
    el.style.top = drag.ny * z + "px";
  }
}

function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  drag = null;
  if (d.mode === "draw") {
    d.box.remove();
    if (!d.moved || !d.r || d.r.w < 2 || d.r.h < 2) return;
    const ov = { id: crypto.randomUUID(), page: api.pageId(d.page), type: "redaction", ...d.r, props: { color: redactColor } };
    mutate(() => {
      overlays.push(ov);
      selectedId = ov.id;
    });
    return;
  }
  if (!d.moved) return;
  if (d.mode === "resize" && d.free) {
    mutate(() => {
      d.ov.w = d.free.w;
      d.ov.h = d.free.h;
    });
    return;
  }
  if (d.mode === "resize") {
    if (!d.k || Math.abs(d.k - 1) < 0.001) return refreshAll();
    mutate(() => {
      d.ov.w = d.w0 * d.k;
      if (d.widthOnly) return;
      d.ov.h = d.h0 * d.k;
      if (d.ov.props.kind === "text-frame") d.ov.props.fontSize *= d.k;
    });
    // スタンプを続けて押している途中なら、次に押す分も同じ大きさ・幅にする
    const sp = stampSpec?.props;
    const op = d.ov.props;
    if (tool === "stamp" && sp && sp.kind === op.kind && sp.text === op.text && sp.assetId === op.assetId) {
      stampSpec = { w: d.ov.w, h: d.ov.h, props: { ...sp, ...(op.fontSize ? { fontSize: op.fontSize } : {}) } };
      drawGhost();
    }
    if (d.ov.props.kind === "image") {
      // 次に同じ画像を押すときも、この大きさで出す
      const a = assets.get(d.ov.props.assetId);
      if (a) {
        a.lastSize = Math.max(d.ov.w, d.ov.h);
        const { bitmap, ...rec } = a;
        idb("assets", "readwrite", (s) => s.put(rec)).catch(() => {});
      }
    }
    return;
  }
  if (d.nx !== d.x0 || d.ny !== d.y0) {
    mutate(() => {
      d.ov.x = d.nx;
      d.ov.y = d.ny;
    });
  }
}

// ---------------------------------------------------------------- ページ操作 (回転・削除・並べ替え)

function orderChanged() {
  const d = api.state.doc;
  if (!d) return false;
  return d.order.length !== d.mainCount || d.order.some((e, i) => e.id !== i || e.rot !== 0);
}

function validOrder(order, srcCount) {
  if (!Array.isArray(order) || !order.length) return false;
  const seen = new Set();
  for (const e of order) {
    if (!Number.isInteger(e?.id) || e.id < 0 || e.id >= srcCount || seen.has(e.id)) return false;
    if (![0, 90, 180, 270].includes(e.rot)) return false;
    seen.add(e.id);
  }
  return true;
}

/** 操作の対象: サムネイルで選んだページ。選んでいなければ、いま見ているページ。画面の順に並べて返す。 */
export function targetIds() {
  const d = api.state.doc;
  const sel = api.state.sel;
  if (sel.size) return d.order.filter((e) => sel.has(e.id)).map((e) => e.id);
  return [api.pageId(api.state.current)];
}

function rotatePages(delta) {
  if (!api.state.doc) return;
  commitEditing();
  const ids = new Set(targetIds());
  mutate(() => {
    const order = api.getOrder();
    for (const e of order) {
      if (!ids.has(e.id)) continue;
      const at = api.displayOf(e.id);
      const W = api.pageW(at);
      const H = api.pageH(at);
      e.rot = (e.rot + delta) % 360;
      // 書き込みは紙に書いたものとして、ページと一緒に回す
      for (const ov of overlays) {
        if (ov.page !== e.id) continue;
        const { x, y, w, h } = ov;
        if (delta === 90) Object.assign(ov, { x: H - y - h, y: x, w: h, h: w });
        else if (delta === 180) Object.assign(ov, { x: W - x - w, y: H - y - h });
        else Object.assign(ov, { x: y, y: W - x - w, w: h, h: w });
        ov.rot = ((ov.rot || 0) + delta) % 360;
      }
    }
    api.setOrder(order);
  });
}

function deletePages() {
  const d = api.state.doc;
  if (!d) return;
  commitEditing();
  const ids = new Set(targetIds());
  if (ids.size >= d.order.length) {
    api.toast("すべてのページを削除することはできません。");
    return;
  }
  mutate(() => {
    api.state.sel.clear();
    selectedId = null;
    api.setOrder(api.getOrder().filter((e) => !ids.has(e.id)));
  });
  api.toast(`${ids.size} ページを削除しました(Ctrl+Z で戻せます)。保存するまで元の PDF は変わりません。`);
}

/** 選んだページを、画面の index 番目の前へまとめて移す。 */
function movePagesTo(ids, index) {
  const order = api.getOrder();
  const set = new Set(ids);
  const moving = order.filter((e) => set.has(e.id));
  if (!moving.length) return;
  const before = order.slice(0, index).filter((e) => !set.has(e.id)).length;
  const rest = order.filter((e) => !set.has(e.id));
  rest.splice(before, 0, ...moving);
  if (rest.every((e, i) => e.id === order[i].id)) return;
  commitEditing();
  mutate(() => api.setOrder(rest));
  api.goToPage(api.displayOf(moving[0].id));
}

export const movePages = (ids, index) => movePagesTo(ids, index);

function movePagesBy(step) {
  const d = api.state.doc;
  if (!d) return;
  const ids = targetIds();
  const first = api.displayOf(ids[0]);
  const last = api.displayOf(ids[ids.length - 1]);
  if (step < 0 && first > 0) movePagesTo(ids, first - 1);
  else if (step > 0 && last < d.order.length - 1) movePagesTo(ids, last + 2);
}

const isImageFile = (f) => /^image\//.test(f.type || "") || /\.(jpe?g|png|gif|bmp|tiff?|webp)$/i.test(f.name || "");

/** JPEG の写真の向き (EXIF Orientation)。分からなければ 1 (そのまま)。 */
function exifOrientation(buf) {
  try {
    const v = new DataView(buf);
    if (v.getUint16(0) !== 0xffd8) return 1;
    let p = 2;
    while (p + 4 <= v.byteLength) {
      const marker = v.getUint16(p);
      const size = v.getUint16(p + 2);
      if (marker === 0xffe1 && v.getUint32(p + 4) === 0x45786966) {
        const t = p + 10; // TIFF ヘッダー
        const le = v.getUint16(t) === 0x4949;
        const ifd = t + v.getUint32(t + 4, le);
        const n = v.getUint16(ifd, le);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
        }
        return 1;
      }
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;
      p += 2 + size;
    }
  } catch {
    /* 読めなければ向きの補正なし */
  }
  return 1;
}

/** 画像ファイルを 1 ページの PDF (File) にする。 */
async function imageToPdfFile(file) {
  const name = (file.name || "画像").replace(/\.[^.]+$/, "") + ".pdf";
  let bytes = await file.arrayBuffer();
  let r;
  try {
    r = await api.call("imageToPdf", { bytes, orient: exifOrientation(bytes) });
  } catch {
    // PDF エンジンが読めない形式 (WebP など) は、ブラウザで読んで PNG に直してから渡す
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch {
      throw new Error("画像として読み込めませんでした");
    }
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close?.();
    bytes = await canvasToPng(canvas);
    canvas.width = canvas.height = 0;
    r = await api.call("imageToPdf", { bytes, orient: 1 });
  }
  return new File([r.bytes], name, { type: "application/pdf", lastModified: file.lastModified || 0 });
}

/** 別の PDF や画像を、選んでいるページ (なければ表示中のページ) の後ろに挿入する。画像は A4 の 1 ページにする。 */
async function insertPdfs(files) {
  const d = api.state.doc;
  if (!d || !files.length) return;
  commitEditing();
  const ids = targetIds();
  const after = api.displayOf(ids[ids.length - 1]);
  const added = [];
  const failed = [];
  api.setBusy?.(true, "挿入しています…");
  try {
    for (const picked of files) {
      try {
        const file = isImageFile(picked) ? await imageToPdfFile(picked) : picked;
        const r = await api.addSource(file);
        sources.push({ name: file.name, file, start: r.start, count: r.count });
        for (let j = 0; j < r.count; j++) added.push({ id: r.start + j, rot: 0 });
      } catch (e) {
        failed.push(`${picked.name}(${e?.message || e})`);
      }
      if (api.state.doc !== d) return;
    }
  } finally {
    api.setBusy?.(false);
  }
  if (added.length) {
    mutate(() => {
      const order = api.getOrder();
      order.splice(after + 1, 0, ...added);
      api.state.sel = new Set(added.map((e) => e.id));
      api.state.selAnchor = added[0].id;
      api.setOrder(order);
    });
    api.goToPage(api.displayOf(added[0].id));
    api.updateThumbCurrent(true);
  }
  const msg = [];
  if (added.length) msg.push(`${after + 1} ページ目の後ろに ${added.length} ページを挿入しました。`);
  if (failed.length) msg.push(`挿入できなかったファイル: ${failed.join("、")}`);
  api.toast(msg.join(" "), failed.length ? 9000 : 4000);
}

function updatePageOps() {
  const d = api.state.doc;
  if (!d) return;
  const n = api.state.sel.size;
  $("page-ops-label").textContent = n > 1 ? `${n} ページを選択中` : "";
}
export function selectionChanged() {
  if (canEdit && api?.state.doc) updatePageOps();
}

// サムネイルをドラッグして並べ替える
function initThumbDrag() {
  const content = $("thumb-content");
  const scroller = $("thumb-scroll");
  const line = document.createElement("div");
  line.id = "thumb-drop-line";
  line.hidden = true;
  let dragging = null;
  const indexAt = (e) => {
    const th = api.state.thumbs;
    const y = e.clientY - content.getBoundingClientRect().top;
    return Math.min(Math.max(0, Math.round(y / th.cellH)), api.state.doc.order.length);
  };
  content.addEventListener("dragstart", (e) => {
    const el = e.target.closest(".thumb");
    if (!el || !api.state.doc) return;
    const id = api.pageId(Number(el.dataset.page));
    if (!api.state.sel.has(id)) {
      api.state.sel = new Set([id]);
      api.state.selAnchor = id;
      api.updateThumbCurrent(false);
      updatePageOps();
    }
    dragging = targetIds();
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", "kpdf3web-pages");
    content.appendChild(line);
  });
  scroller.addEventListener("dragover", (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    line.hidden = false;
    line.style.top = indexAt(e) * api.state.thumbs.cellH + 2 + "px";
  });
  scroller.addEventListener("drop", (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    const ids = dragging;
    const index = indexAt(e);
    dragging = null;
    line.hidden = true;
    movePagesTo(ids, index);
  });
  content.addEventListener("dragend", () => {
    dragging = null;
    line.hidden = true;
  });
}

// ---------------------------------------------------------------- 文字を「文字のまま」埋め込む
//
// 入れた文字 (明朝) を画像ではなく本物の文字として PDF に埋め込む (アプリ版と同じ方式。
// 印刷が Word と同じ濃さになり、保存した PDF で検索・コピーもできる)。
// 埋め込むには書体のデータが要るので、Chrome / Edge の「この PC の書体を読む」機能で
// MS 明朝を 1 回だけ読み取り、端末内 (IndexedDB) に保管して使い回す。
// 読み取れない環境 (Firefox / Safari、MS 明朝が無い PC) では、これまでどおり画像で入れる。

const VFONT_KEY = "kpdf3web.vfont"; // "1" = 書体を保管済み
const VFONT_ASK_KEY = "kpdf3web.vfontAsk"; // "never" = 案内を出さない
const VFONT_ID = "__vfont";
let vfontSent = false; // この起動中に worker へ渡したか
let vfontSkip = false; // この起動中は「画像のまま」を選んだ
let fontProceed = null;

const isMinchoText = (ov) => ov.type === "text" && (ov.props.fontId || "mincho") === "mincho";

async function storeVectorFont(blob, name, index) {
  const bytes = await blob.arrayBuffer();
  await api.call("setFont", { bytes, name, index }, [bytes]); // 使えない書体ならここで失敗する
  vfontSent = true;
  await idb("assets", "readwrite", (s) => s.put({ id: VFONT_ID, kind: "font", name, index, blob }));
  localStorage.setItem(VFONT_KEY, "1");
}

/** 保管してある書体を worker に渡す。使える状態なら true。 */
async function ensureVectorFont() {
  if (vfontSent) return true;
  if (localStorage.getItem(VFONT_KEY) !== "1") return false;
  try {
    const rec = await idb("assets", "readonly", (s) => s.get(VFONT_ID));
    if (!rec?.blob) throw new Error("no font");
    const bytes = await rec.blob.arrayBuffer();
    await api.call("setFont", { bytes, name: rec.name, index: rec.index || 0 }, [bytes]);
    vfontSent = true;
    return true;
  } catch {
    localStorage.removeItem(VFONT_KEY); // 保管が消えていた。次の保存でもう一度案内する
    return false;
  }
}

function shouldAskFont() {
  return (
    !!window.queryLocalFonts &&
    !vfontSkip &&
    localStorage.getItem(VFONT_KEY) !== "1" &&
    localStorage.getItem(VFONT_ASK_KEY) !== "never" &&
    overlays.some((ov) => isMinchoText(ov) && disp(ov) >= 0)
  );
}

function askFont(proceed) {
  fontProceed = proceed;
  $("font-error").hidden = true;
  $("font-step1").hidden = false;
  $("font-step2").hidden = true;
  $("font-never").checked = false;
  $("font-load").disabled = false;
  $("font-dialog").showModal();
}

function initFontDialog() {
  const dlg = $("font-dialog");
  const go = () => {
    dlg.close();
    const f = fontProceed;
    fontProceed = null;
    f?.();
  };
  $("font-load").addEventListener("click", async () => {
    $("font-load").disabled = true;
    $("font-error").hidden = true;
    try {
      const fonts = await window.queryLocalFonts({ postscriptNames: ["MS-Mincho"] });
      const f = fonts.find((x) => x.postscriptName === "MS-Mincho");
      if (!f) throw new Error("この PC で MS 明朝を読み取れませんでした(許可されなかったか、MS 明朝が入っていません)。");
      await storeVectorFont(await f.blob(), "MS-Mincho", 0); // msmincho.ttc の 1 つ目が MS 明朝
      $("font-step1").hidden = true;
      $("font-step2").hidden = false;
    } catch (e) {
      $("font-error").textContent = e?.name === "NotAllowedError" || e?.name === "SecurityError" ? "書体の読み取りが許可されませんでした。" : String(e?.message || e);
      $("font-error").hidden = false;
      $("font-load").disabled = false;
    }
  });
  $("font-go").addEventListener("click", go);
  $("font-skip").addEventListener("click", () => {
    vfontSkip = true;
    if ($("font-never").checked) localStorage.setItem(VFONT_ASK_KEY, "never");
    go();
  });
  $("font-cancel").addEventListener("click", () => {
    fontProceed = null;
    dlg.close();
  });

  // 動作確認用: ?vfont=同じサイト内の TTF で、書体の読み取りを代用する (画面の明朝もその書体にする)
  const test = new URLSearchParams(location.search).get("vfont");
  if (test) {
    const url = new URL(test, location.href);
    if (url.origin === location.origin) {
      fetch(url)
        .then((r) => r.blob())
        .then(async (blob) => {
          const face = new FontFace("MS Mincho", await blob.arrayBuffer());
          document.fonts.add(await face.load());
          await storeVectorFont(blob, "TestMincho", 0);
          for (const ov of overlays) measure(ov);
          refreshAll();
          document.body.dataset.vfont = "ready";
        })
        .catch((e) => {
          document.body.dataset.vfont = "error: " + (e?.message || e);
        });
    }
  }
}

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

/** 文字の書き込み 1 件を、1 行ずつの「文字のまま」の指示にする (位置は drawText と同じ計算)。 */
function vectorTextItems(ov, at) {
  const p = ov.props;
  measureCtx.font = fontCss(p, p.fontSize);
  const m = measureCtx.measureText("国");
  const asc = m.fontBoundingBoxAscent ?? p.fontSize * 0.88;
  const desc = m.fontBoundingBoxDescent ?? p.fontSize * 0.12;
  const lineH = LINE_H * p.fontSize;
  const rot = ov.rot || 0;
  const swap = rot === 90 || rot === 270;
  const w0 = swap ? ov.h : ov.w;
  const h0 = swap ? ov.w : ov.h;
  const color = hexRgb(COLORS[p.color] || COLORS.black);
  const out = [];
  p.text.split("\n").forEach((line, i) => {
    if (!line) return;
    const lx = PAD;
    const ly = PAD + i * lineH + (lineH - (asc + desc)) / 2 + asc;
    // ページを回した後の書き込みは、drawOverlay と同じ向きに回す
    let x = lx;
    let y = ly;
    if (rot === 90) [x, y] = [h0 - ly, lx];
    else if (rot === 180) [x, y] = [w0 - lx, h0 - ly];
    else if (rot === 270) [x, y] = [ly, w0 - lx];
    out.push({ page: at, vtext: true, text: line, x: ov.x + x, y: ov.y + y, size: p.fontSize, color, rot });
  });
  return out;
}

// ---------------------------------------------------------------- PDF として保存

// 保存時に、作成者などの見た目に出ない情報を消すか。提出物を作るのが主な用途なので、既定は「消す」。
const SECURE_KEY = "kpdf3web.secure";
const secureOn = () => localStorage.getItem(SECURE_KEY) !== "0";

const canvasToPng = (canvas) =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob.arrayBuffer()) : reject(new Error("画像化に失敗しました"))), "image/png");
  });

async function save(opts) {
  commitEditing();
  const d = api.state.doc;
  if (!d) return;
  if (!overlays.length && !orderChanged() && !secureOn()) {
    api.toast("書き込みもページの変更もないので、保存する変更はありません。");
    return;
  }
  // 初回だけ: 文字を「文字のまま」埋め込むための書体を読み取るか尋ねる
  if (opts?.asked !== true && shouldAskFont()) return askFont(() => save({ asked: true }));

  // 保存先はボタンを押した直後に聞く (ブラウザの決まり)。使えないブラウザではダウンロードにする。
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: d.name,
        types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }],
      });
    } catch (e) {
      if (e.name === "AbortError") return;
      handle = null;
    }
  }

  api.setBusy(true, "保存しています…");
  try {
    const { bytes, redactCount, vectorCount, secure, decrypted } = await exportPdf(api.getOrder());
    const blob = new Blob([bytes], { type: "application/pdf" });
    const notes =
      (redactCount ? `(墨消し ${redactCount} か所の中身を削除済み)` : "") +
      (vectorCount ? `(文字 ${vectorCount} 件は文字のまま埋め込み)` : "") +
      (secure ? "(作成者などの情報を消去済み)" : "") +
      (decrypted ? "(パスワード・制限は外して保存)" : "");

    if (handle) {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      savedSnap = snapshot();
      updateBars();
      api.toast(`保存しました: ${handle.name}` + notes, 7000);
      // 開いている PDF 自身に上書きした場合は、読み取り元が変わるので開き直す
      let readable = true;
      try {
        await d.file.slice(0, 1).arrayBuffer();
      } catch {
        readable = false;
      }
      if (!readable) api.openFile(await handle.getFile());
    } else {
      download(blob, d.name);
      savedSnap = snapshot();
      updateBars();
      api.toast("書き込み済みの PDF をダウンロードしました。" + notes, 7000);
    }
  } catch (e) {
    api.toast("保存できませんでした: " + (e?.message || e), 9000);
  } finally {
    api.setBusy(false);
  }
}

/**
 * 印刷。保存するときと同じ内容の PDF を作り、ブラウザの印刷画面に渡す。
 * サムネイルで 2 ページ以上選んでいれば、そのページだけを印刷する。
 * 濃さや用紙の扱いはブラウザ任せなので、提出用の印刷は「保存 → Adobe Reader で印刷」を勧める。
 */
let printUrl = null;
let printCancel = null;

async function printPdf() {
  commitEditing();
  const d = api.state.doc;
  if (!d) return;
  const sel = api.state.sel;
  const order = sel.size > 1 ? api.getOrder().filter((e) => sel.has(e.id)) : api.getOrder();
  api.setBusy(true, "印刷の準備をしています…");
  let blob;
  try {
    const { bytes } = await exportPdf(order);
    blob = new Blob([bytes], { type: "application/pdf" });
  } catch (e) {
    api.toast("印刷の準備ができませんでした: " + (e?.message || e), 9000);
    return;
  } finally {
    api.setBusy(false);
  }
  if (printUrl) URL.revokeObjectURL(printUrl);
  printUrl = URL.createObjectURL(blob);
  const what = sel.size > 1 ? `選択中の ${order.length} ページ` : `全 ${order.length} ページ`;

  // 印刷画面を出せなかったときは、印刷用の PDF を渡して利用者に開いてもらう
  const fallback = () => {
    download(blob, d.name.replace(/\.pdf$/i, "") + "_印刷用.pdf");
    api.toast("このブラウザでは印刷画面を直接出せませんでした。印刷用の PDF をダウンロードしたので、開いて印刷してください。", 10000);
  };
  $("print-frame")?.remove();
  printCancel?.(); // 前の印刷の待ち時間が残っていたら止める (後から「出せませんでした」と出ないように)
  const frame = document.createElement("iframe");
  frame.id = "print-frame";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  let done = false;
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    fallback();
  }, 15000);
  printCancel = () => {
    done = true;
    clearTimeout(timer);
  };
  frame.addEventListener("load", () => {
    if (done) return;
    // PDF の表示部品の準備が終わるのを少し待ってから印刷画面を出す
    setTimeout(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
        api.toast(`${what}を印刷画面に渡しました。`, 5000);
      } catch {
        fallback();
      }
    }, 400);
  });
  frame.src = printUrl;
  document.body.appendChild(frame);
}

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/**
 * order = [{ id, rot }] のページだけで PDF を作る (書き込み・墨消し・回転を反映)。
 * 全体の保存にも、パートごとの分割保存にも使う。
 */
async function exportPdf(order) {
  {
    await loadAssets();
    const indexOfId = new Map(order.map((e, i) => [e.id, i]));
    const items = [];
    const images = []; // 同じ画像スタンプを何回押しても、PDF に入れる画像は 1 つ
    const imageIndex = new Map();
    const canvas = document.createElement("canvas");
    let redactCount = 0;
    let vectorCount = 0;

    // 文字のまま埋め込めるか。書体に無い字を含む書き込みだけは画像のまま入れる
    const inExport = (ov) => indexOfId.has(ov.page);
    let missing = null;
    if (overlays.some((ov) => isMinchoText(ov) && inExport(ov)) && (await ensureVectorFont())) {
      const text = overlays.filter((ov) => isMinchoText(ov) && inExport(ov)).map((ov) => ov.props.text).join("");
      const r = await api.call("probeFont", { text });
      if (r.available) missing = new Set(r.missing);
    }

    for (const ov of overlays) {
      const at = indexOfId.get(ov.page) ?? -1;
      if (at < 0) continue; // 削除したページ・このパートに入らないページの書き込み
      if (missing && isMinchoText(ov) && ![...ov.props.text].some((ch) => missing.has(ch))) {
        items.push(...vectorTextItems(ov, at));
        vectorCount++;
        continue;
      }
      let img;
      if (ov.type === "redaction") {
        redactCount++;
        const fill = ov.props.color === "white" ? [1, 1, 1] : [0, 0, 0];
        items.push({ page: at, x: ov.x, y: ov.y, w: ov.w, h: ov.h, fill, redact: true });
        continue;
      }
      const asset = ov.type === "stamp" && ov.props.kind === "image" ? assets.get(ov.props.assetId) : null;
      if (ov.type === "stamp" && ov.props.kind === "image" && !asset) {
        throw new Error("スタンプ画像が見つかりません(この端末の保管内容が消えた可能性があります)");
      }
      // 画像スタンプは元の画像のまま入れる。ただし押した後でページを回したものは、
      // 画面と同じ向きになるよう、下の経路で回した絵にして入れる
      if (asset && !(ov.rot && asset.bitmap)) {
        const a = asset;
        if (!imageIndex.has(a.id)) {
          imageIndex.set(a.id, images.length);
          images.push(await a.blob.arrayBuffer());
        }
        img = imageIndex.get(a.id);
      } else {
        const scale = Math.min(EXPORT_DPI / 72, EXPORT_MAX_PX / Math.max(ov.w, ov.h));
        renderToCanvas(canvas, ov, scale);
        img = images.length;
        images.push(await canvasToPng(canvas));
      }
      items.push({ page: at, x: ov.x, y: ov.y, w: ov.w, h: ov.h, img });
    }
    canvas.width = canvas.height = 0;
    const secure = secureOn();
    const r = await api.call("export", { items, images, pages: order, secure }, images);
    return { bytes: r.bytes, redactCount, vectorCount, secure, decrypted: !!r.decrypted };
  }
}

/**
 * 分割保存: parts = [{ name, order }] をそれぞれ別の PDF として保存する。
 * フォルダを選べるブラウザ (Chrome / Edge) ではそのフォルダへ、そうでなければ順にダウンロードする。
 * 開いている PDF と作業中の内容は変えない。
 */
export async function splitSave(parts, opts) {
  commitEditing();
  const d = api.state.doc;
  if (!d || !parts.length) return;
  if (opts?.asked !== true && shouldAskFont()) return askFont(() => splitSave(parts, { asked: true }));

  let dir = null;
  if (window.showDirectoryPicker) {
    try {
      dir = await window.showDirectoryPicker({ mode: "readwrite" });
    } catch (e) {
      if (e.name === "AbortError") return;
      dir = null;
    }
  }

  const saved = [];
  let redactTotal = 0;
  let secured = false;
  try {
    for (let k = 0; k < parts.length; k++) {
      api.setBusy(true, `分割して保存しています… ${k + 1} / ${parts.length}`);
      const { bytes, redactCount, secure } = await exportPdf(parts[k].order);
      redactTotal += redactCount;
      secured = secure;
      const blob = new Blob([bytes], { type: "application/pdf" });
      let name = parts[k].name;
      if (dir) {
        // 同じ名前のファイルが既にあれば、上書きせず番号を付ける
        const stem = name.replace(/\.pdf$/i, "");
        for (let n = 2; await exists(dir, name); n++) name = `${stem} (${n}).pdf`;
        const handle = await dir.getFileHandle(name, { create: true });
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
      } else {
        download(blob, name);
        await new Promise((r) => setTimeout(r, 500)); // 続けて出すとブラウザが取りこぼすことがある
      }
      saved.push(name);
    }
    api.toast(
      (dir ? `${saved.length} 個の PDF を「${dir.name}」に保存しました。` : `${saved.length} 個の PDF をダウンロードしました。`) +
        (redactTotal ? `(墨消し ${redactTotal} か所の中身を削除済み)` : "") +
        (secured ? "(作成者などの情報を消去済み)" : ""),
      8000,
    );
  } catch (e) {
    api.toast(`分割保存が途中で止まりました(${saved.length} / ${parts.length} 個は保存済み): ` + (e?.message || e), 10000);
  } finally {
    api.setBusy(false);
  }
}

async function exists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e) {
    if (e.name === "NotFoundError") return false;
    throw e;
  }
}

// ---------------------------------------------------------------- 文書の開閉

/**
 * タブを離れるときに、続きから再開するための内容をまとめて返す (docOpened に渡すと元に戻る)。
 * 端末内への保管もここで済ませる。
 */
export function stash() {
  if (!canEdit || !api?.state.doc) return null;
  // 開いた直後でまだ復元が済んでいないときは、空の内容で控えを上書きしない
  // (受け取った控えをそのまま返す。無ければ次に開いたとき端末内の保管から戻す)
  if (restoring) return restoring.stashed;
  commitEditing();
  flushPersist();
  return { overlays, order: api.getOrder(), sources: sources.slice(), undoStack, redoStack, savedSnap };
}

let restoring = null; // 復元の途中だけ { stashed }

export async function docOpened(stashed) {
  if (!canEdit) return;
  const token = (restoring = { stashed: stashed || null });
  try {
    await restoreDoc(stashed);
  } finally {
    if (restoring === token) restoring = null;
  }
}

async function restoreDoc(stashed) {
  const d = api.state.doc;
  docKey = d.posKey;
  overlays = [];
  sources = [];
  selectedId = null;
  undoStack = [];
  redoStack = [];
  savedSnap = null;
  setTool("select");
  const gen = d.gen;
  if (stashed) {
    // タブに戻ってきた: 控えておいた内容から再開する (元に戻す履歴も続きから使える)
    await loadAssets().catch(() => {});
    if (!api.state.doc || api.state.doc.gen !== gen) return;
    let ok = true;
    for (const x of stashed.sources) {
      try {
        const r = await api.addSource(x.file);
        if (r.start !== x.start || r.count !== x.count) throw new Error("mismatch");
        sources.push({ name: x.name, file: x.file, start: r.start, count: r.count });
      } catch {
        ok = false;
        break;
      }
      if (!api.state.doc || api.state.doc.gen !== gen) return;
    }
    if (!api.state.doc || api.state.doc.gen !== gen) return;
    if (ok && validOrder(stashed.order, d.srcCount)) {
      overlays = stashed.overlays.filter((o) => o.page < d.srcCount);
      savedSnap = stashed.savedSnap;
      undoStack = stashed.undoStack;
      redoStack = stashed.redoStack;
      if (JSON.stringify(stashed.order) !== JSON.stringify(api.getOrder())) api.setOrder(stashed.order, { restore: true });
      refreshAll();
      updateBars();
      return;
    }
    sources = []; // 控えから戻せなかったときは、下の端末内の保管から戻す
  }
  let saved = null;
  try {
    saved = await idb("work", "readonly", (s) => s.get(docKey));
    await loadAssets();
  } catch {
    saved = null;
  }
  if (!api.state.doc || api.state.doc.gen !== gen) return;
  // 挿入していた PDF を同じ順で読み込み直す (通し番号が前回と同じになる)
  let sourcesOk = true;
  for (const x of saved?.sources || []) {
    try {
      const r = await api.addSource(x.file);
      if (r.start !== x.start || r.count !== x.count) throw new Error("mismatch");
      sources.push({ name: x.name, file: x.file, start: r.start, count: r.count });
    } catch {
      sourcesOk = false;
      break;
    }
    if (!api.state.doc || api.state.doc.gen !== gen) return;
  }
  if (!api.state.doc || api.state.doc.gen !== gen) return;
  if (!sourcesOk) api.toast("前回挿入した PDF を読み込み直せなかったため、ページの並びは復元していません。", 8000);
  const savedOrder = sourcesOk && validOrder(saved?.order, d.srcCount) ? saved.order : null;
  if (saved?.overlays?.length || savedOrder) {
    overlays = (saved.overlays || []).filter((o) => o.page < d.srcCount);
    for (const ov of overlays) measure(ov); // 端末の書体に合わせて文字の大きさを取り直す
    if (savedOrder) api.setOrder(savedOrder, { restore: true });
    refreshAll();
    const parts = [];
    if (overlays.length) parts.push(`書き込み ${overlays.length} 件`);
    if (savedOrder) parts.push("ページの変更(回転・削除・並べ替え・挿入)");
    api.toast(`前回の${parts.join("と")}を復元しました。`);
  }
  updateBars();
}

export function docClosed() {
  if (!canEdit) return;
  if (editing) {
    editing.textarea.remove();
    editing = null;
  }
  overlays = [];
  selectedId = null;
  undoStack = [];
  redoStack = [];
  if (api) {
    setTool("select");
    closeStampPop();
    $("propbar").hidden = true;
  }
}

// 「保存」の右の ▾: 保存時に情報を消すかどうかの設定を出す
function initSavePop() {
  const pop = $("save-pop");
  const btn = $("btn-save-opt");
  const close = () => {
    pop.hidden = true;
    btn.classList.remove("active");
    btn.setAttribute("aria-expanded", "false");
  };
  btn.addEventListener("click", () => {
    if (!pop.hidden) return close();
    closeStampPop();
    pop.hidden = false;
    const r = btn.getBoundingClientRect();
    pop.style.top = r.bottom + 8 + "px";
    pop.style.left = Math.max(12, Math.min(r.right - pop.offsetWidth, window.innerWidth - pop.offsetWidth - 12)) + "px";
    btn.classList.add("active");
    btn.setAttribute("aria-expanded", "true");
  });
  document.addEventListener("pointerdown", (e) => {
    if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) close();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) close();
  }, true);
  window.addEventListener("resize", close);
}

// ---------------------------------------------------------------- 初期化

export function init(a) {
  api = a;
  if (!canEdit) return;
  document.body.classList.add("can-edit");
  const content = $("content");
  content.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  content.addEventListener("dblclick", (e) => {
    const ovEl = e.target.closest(".ov");
    const ov = ovEl && byId(ovEl.dataset.id);
    if (ov) startEditing(ov, false);
  });

  $("btn-text").addEventListener("click", () => {
    commitEditing();
    closeStampPop();
    setTool(tool === "text" ? "select" : "text");
  });
  $("btn-redact").addEventListener("click", () => {
    commitEditing();
    closeStampPop();
    setTool(tool === "redact" ? "select" : "redact");
  });
  $("prop-redact").addEventListener("change", (e) => {
    const ov = byId(selectedId);
    if (ov && ov.type === "redaction") {
      mutate(() => {
        ov.props.color = e.target.value;
      });
    }
    redactColor = e.target.value;
  });
  $("btn-stamp").addEventListener("click", () => {
    commitEditing();
    if (!$("stamp-pop").hidden) return closeStampPop();
    if (tool === "stamp") return setTool("select");
    openStampPop();
  });
  document.addEventListener("pointerdown", (e) => {
    if ($("stamp-pop").hidden) return;
    if (e.target.closest("#stamp-pop") || e.target.closest("#btn-stamp")) return;
    closeStampPop();
  });
  $("stamp-color").addEventListener("change", (e) => {
    stampDefaults.color = e.target.value;
    openStampPop();
  });
  $("stamp-frame").addEventListener("change", (e) => {
    stampDefaults.frame = e.target.value;
  });
  $("stamp-font").addEventListener("change", (e) => {
    stampDefaults.font = e.target.value;
  });
  for (const id of ["stamp-font", "date-font", "prop-stampfont"]) {
    for (const [value, label] of Object.entries(STAMP_FONT_LABELS)) $(id).add(new Option(label, value));
  }
  $("date-font").value = "hanko";
  $("prop-stampfont").addEventListener("change", (e) => applyProp("font", e.target.value));
  // 日付印用の数字書体は読み込みに少し時間がかかるので、読み込めたら描き直す
  document.fonts?.load('bold 20px "CrashNumberingSerif"', "0123456789").then(() => refreshAll()).catch(() => {});
  $("stamp-custom-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("stamp-custom").value.trim();
    if (!text) return;
    if ($("stamp-custom-keep").checked) {
      const preset = { id: crypto.randomUUID(), kind: "text", label: text, text, fontSize: 20, color: stampDefaults.color, frame: stampDefaults.frame, font: stampDefaults.font };
      savePresets([...loadPresets(), preset]);
    }
    armStamp(textStampSpec({ fontSize: 20, frame: stampDefaults.frame }, text));
  });

  // 日付印の登録
  const dateDlg = $("date-dialog");
  const readDateForm = () => ({
    kind: "date",
    format: dateDlg.querySelector('input[name="date-format"]:checked')?.value || "date-numeric-dash",
    fontSize: Math.min(72, Math.max(6, Number($("date-size").value) || 14)),
    color: $("date-color").value,
    frame: $("date-frame").value,
    font: $("date-font").value,
  });
  const drawDatePreview = () => {
    const spec = presetSpec(readDateForm());
    const canvas = $("date-preview");
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const k = Math.min(2, 300 / spec.w, 70 / spec.h);
    renderToCanvas(canvas, { type: "stamp", w: spec.w, h: spec.h, props: spec.props }, k * dpr);
    canvas.style.width = spec.w * k + "px";
    canvas.style.height = spec.h * k + "px";
  };
  $("stamp-date-btn").addEventListener("click", () => {
    closeStampPop();
    const box = $("date-formats");
    box.textContent = "";
    DATE_FORMATS.forEach((f, i) => {
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "date-format";
      radio.value = f.id;
      radio.checked = i === 0;
      label.append(radio, ` ${dateText(f.id)} ${f.note}`);
      box.appendChild(label);
    });
    $("date-label").value = "";
    dateDlg.showModal();
    drawDatePreview();
  });
  dateDlg.addEventListener("input", drawDatePreview);
  dateDlg.addEventListener("change", drawDatePreview);
  $("date-cancel").addEventListener("click", () => dateDlg.close());
  $("date-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const p = readDateForm();
    p.id = crypto.randomUUID();
    p.label = $("date-label").value.trim() || "日付印";
    savePresets([...loadPresets(), p]);
    dateDlg.close();
    armStamp(presetSpec(p));
  });
  $("stamp-image-btn").addEventListener("click", () => {
    $("stamp-image-input").value = "";
    $("stamp-image-input").click();
  });
  $("stamp-image-input").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const asset = await registerImage(file, $("stamp-transparent").checked);
      armStamp(imageStampSpec(asset));
    } catch (err) {
      api.toast("この画像は登録できませんでした: " + (err?.message || err));
    }
  });

  $("op-rot-left").addEventListener("click", () => rotatePages(270));
  $("op-rot-right").addEventListener("click", () => rotatePages(90));
  $("op-delete").addEventListener("click", deletePages);
  $("op-up").addEventListener("click", () => movePagesBy(-1));
  $("op-down").addEventListener("click", () => movePagesBy(1));
  $("op-insert").addEventListener("click", () => {
    if (api.state.doc) $("insert-input").click();
  });
  $("insert-input").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    insertPdfs(files);
  });
  initThumbDrag();
  initFontDialog();
  $("secure-toggle").checked = secureOn();
  $("secure-toggle").addEventListener("change", (e) => localStorage.setItem(SECURE_KEY, e.target.checked ? "1" : "0"));
  initSavePop();

  $("btn-undo").addEventListener("click", undo);
  $("btn-redo").addEventListener("click", redo);
  $("btn-save").addEventListener("click", save);
  $("btn-print").addEventListener("click", printPdf);
  $("btn-delete").addEventListener("click", deleteSelected);
  $("prop-font").addEventListener("change", (e) => applyProp("fontId", e.target.value));
  $("prop-size").addEventListener("change", (e) => applyProp("fontSize", Number(e.target.value)));
  $("prop-color").addEventListener("change", (e) => applyProp("color", e.target.value));

  document.addEventListener("keydown", (e) => {
    if (!api.state.doc) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = (e.key || "").toLowerCase();
    if (mod && key === "s") {
      e.preventDefault();
      save();
      return;
    }
    if (mod && key === "p") {
      // そのままだとブラウザがこの画面 (ボタンなど) を印刷してしまうので、PDF の印刷に差し替える
      e.preventDefault();
      printPdf();
      return;
    }
    if ($("date-dialog").open || $("font-dialog").open) return;
    if (key === "escape" && !$("stamp-pop").hidden) return closeStampPop();
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (mod && key === "z" && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if (mod && (key === "y" || (key === "z" && e.shiftKey))) {
      e.preventDefault();
      redo();
    } else if ((key === "delete" || key === "backspace") && selectedId) {
      e.preventDefault();
      deleteSelected();
    } else if (key === "escape") {
      if (tool !== "select") setTool("select");
      else if (selectedId) select(null);
    } else if (key === "enter" && selectedId) {
      e.preventDefault();
      startEditing(byId(selectedId), false);
    }
  });
}
