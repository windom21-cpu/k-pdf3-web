// K-PDF3 Web — 編集機能 (PC 向け、試作)。
//
// いまあるのは「文字入れ」と「書き込みを焼き込んだ PDF の保存」。
// タブレット (指で操作する端末) では編集機能そのものを出さない。
//
// 書き込み (overlay) の持ち方はアプリ版 K-PDF3 に合わせている:
//   { id, page, type: "text", x, y, w, h, props: { text, fontSize, fontId, color } }
//   座標は表示どおりのページ左上を原点にした pt (72dpi)。
//
// 画面に出す文字と保存する文字は、同じ関数 (drawText) で canvas に描く。
// 画面と保存結果で位置や改行がずれないようにするため。

const $ = (id) => document.getElementById(id);

const PAD = 2; // 枠と文字の間 (pt)
const LINE_H = 1.3;
const EXPORT_DPI = 900; // アプリ版と同じ解像度で焼き込む
const EXPORT_MAX_PX = 8192;

const FONTS = {
  mincho: '"MS 明朝", "MS Mincho", "Hiragino Mincho ProN", "Yu Mincho", "IPAexMincho", "Noto Serif JP", serif',
  gothic: '"MS ゴシック", "MS Gothic", "Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans JP", sans-serif',
};
const COLORS = { black: "#000000", red: "#d00000", blue: "#0033cc" };

let api = null;
let overlays = [];
let docKey = null;
let selectedId = null;
let editing = null; // { ov, textarea, before }
let tool = "select";
let undoStack = [];
let redoStack = [];
const defaults = { fontId: "mincho", fontSize: 12, color: "black" };
const measureCtx = document.createElement("canvas").getContext("2d");

export const canEdit = !matchMedia("(pointer: coarse)").matches;

// ---------------------------------------------------------------- 文字の採寸と描画

function fontCss(props, px) {
  return `${px}px ${FONTS[props.fontId] || FONTS.mincho}`;
}

function measure(ov) {
  const p = ov.props;
  measureCtx.font = fontCss(p, 100);
  let maxW = 0;
  const lines = p.text.split("\n");
  for (const line of lines) maxW = Math.max(maxW, measureCtx.measureText(line).width);
  ov.w = (maxW / 100) * p.fontSize + PAD * 2;
  ov.h = lines.length * LINE_H * p.fontSize + PAD * 2;
}

/** ctx は pt 単位、原点は overlay の左上。 */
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

function renderToCanvas(canvas, ov, scale) {
  canvas.width = Math.max(1, Math.ceil(ov.w * scale));
  canvas.height = Math.max(1, Math.ceil(ov.h * scale));
  const ctx = canvas.getContext("2d");
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawText(ctx, ov);
}

// ---------------------------------------------------------------- 端末内への保管 (IndexedDB)

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("kpdf3web", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("work");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function loadWork(key) {
  try {
    const d = await db();
    return await new Promise((resolve) => {
      const req = d.transaction("work").objectStore("work").get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

let persistTimer = 0;
let persistFailed = false;
function persistSoon() {
  clearTimeout(persistTimer);
  const key = docKey;
  const data = JSON.stringify(overlays);
  persistTimer = setTimeout(async () => {
    try {
      const d = await db();
      const store = d.transaction("work", "readwrite").objectStore("work");
      if (data === "[]") store.delete(key);
      else store.put({ overlays: JSON.parse(data), updated: Date.now() }, key);
    } catch {
      if (!persistFailed) {
        persistFailed = true;
        api.toast("書き込みを端末内に保管できませんでした。ページを閉じる前に PDF として保存してください。", 9000);
      }
    }
  }, 300);
}

// ---------------------------------------------------------------- 変更と取り消し

function mutate(fn) {
  undoStack.push(JSON.stringify(overlays));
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
  if (editing) return;
  if (!undoStack.length) return;
  redoStack.push(JSON.stringify(overlays));
  overlays = JSON.parse(undoStack.pop());
  if (!overlays.some((o) => o.id === selectedId)) selectedId = null;
  afterChange();
}

function redo() {
  if (editing) return;
  if (!redoStack.length) return;
  undoStack.push(JSON.stringify(overlays));
  overlays = JSON.parse(redoStack.pop());
  if (!overlays.some((o) => o.id === selectedId)) selectedId = null;
  afterChange();
}

const byId = (id) => overlays.find((o) => o.id === id) || null;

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
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  for (const ov of overlays) {
    if (ov.page !== i) continue;
    const el = document.createElement("div");
    el.className = "ov" + (ov.id === selectedId ? " selected" : "");
    el.dataset.id = ov.id;
    el.style.left = ov.x * z + "px";
    el.style.top = ov.y * z + "px";
    el.style.width = ov.w * z + "px";
    el.style.height = ov.h * z + "px";
    if (editing && editing.ov.id === ov.id) el.style.visibility = "hidden";
    const canvas = document.createElement("canvas");
    renderToCanvas(canvas, ov, z * dpr);
    el.appendChild(canvas);
    layer.appendChild(el);
  }
  if (editing && editing.ov.page === i) placeTextarea();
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
  const z = api.pageZoom(ov.page);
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
  const p = api.state.pages.get(ov.page);
  if (!p) return;
  selectedId = ov.id;
  const textarea = document.createElement("textarea");
  textarea.className = "ov-edit";
  textarea.spellcheck = false;
  textarea.wrap = "off";
  textarea.value = ov.props.text;
  editing = { ov, textarea, before: JSON.stringify(overlays), isNew };
  buildLayer(ov.page, p);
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
  const empty = ov.props.text === "";
  if (empty) {
    overlays = overlays.filter((o) => o !== ov);
    if (selectedId === ov.id) selectedId = null;
  } else measure(ov);
  const after = JSON.stringify(overlays);
  // 新規作成は「作る前」の状態を、編集は「編集前」の状態を取り消し先にする
  const base = isNew ? JSON.stringify(JSON.parse(before).filter((o) => o.id !== ov.id)) : before;
  if (after !== base) {
    undoStack.push(base);
    redoStack = [];
  }
  afterChange();
}

function createTextAt(page, x, y) {
  const props = { text: "", fontSize: defaults.fontSize, fontId: defaults.fontId, color: defaults.color };
  const ov = { id: crypto.randomUUID(), page, type: "text", x: 0, y: 0, w: 0, h: 0, props };
  measure(ov);
  ov.x = Math.max(0, x - PAD);
  ov.y = Math.max(0, y - ov.h / 2); // クリックした高さが 1 行目の中央になるように
  overlays.push(ov);
  startEditing(ov, true);
}

// ---------------------------------------------------------------- 選択・移動・道具

function setTool(name) {
  tool = name;
  document.body.classList.toggle("tool-text", name === "text");
  $("btn-text").classList.toggle("active", name === "text");
  updateBars();
}

function select(id) {
  if (selectedId === id) return;
  selectedId = id;
  refreshAll();
  updateBars();
}

function updateBars() {
  const ov = byId(selectedId);
  const show = !!api.state.doc && (tool === "text" || !!ov);
  $("propbar").hidden = !show;
  const src = ov ? ov.props : defaults;
  $("prop-font").value = src.fontId;
  $("prop-size").value = String(src.fontSize);
  $("prop-color").value = src.color;
  $("btn-delete").disabled = !ov;
  $("btn-undo").disabled = !undoStack.length;
  $("btn-redo").disabled = !redoStack.length;
  $("btn-save").classList.toggle("attention", overlays.length > 0);
}

function applyProp(key, value) {
  defaults[key] = value;
  const ov = byId(selectedId);
  if (!ov) return;
  if (editing && editing.ov === ov) {
    ov.props[key] = value;
    measure(ov);
    placeTextarea();
    editing.textarea.focus();
    return;
  }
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
  const ovEl = e.target.closest(".ov");
  const pageEl = e.target.closest(".page");

  if (ovEl) {
    const ov = byId(ovEl.dataset.id);
    if (!ov) return;
    commitEditing();
    select(ov.id);
    e.preventDefault();
    drag = { ov, startX: e.clientX, startY: e.clientY, x0: ov.x, y0: ov.y, moved: false, pointerId: e.pointerId };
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
  if (!drag || e.pointerId !== drag.pointerId) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.moved && Math.hypot(dx, dy) < 3) return;
  drag.moved = true;
  const ov = drag.ov;
  const z = api.pageZoom(ov.page);
  const nx = Math.min(Math.max(0, drag.x0 + dx / z), Math.max(0, api.pageW(ov.page) - ov.w));
  const ny = Math.min(Math.max(0, drag.y0 + dy / z), Math.max(0, api.pageH(ov.page) - ov.h));
  drag.nx = nx;
  drag.ny = ny;
  const el = document.querySelector(`.ov[data-id="${ov.id}"]`);
  if (el) {
    el.style.left = nx * z + "px";
    el.style.top = ny * z + "px";
  }
}

function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  drag = null;
  if (d.moved && (d.nx !== d.x0 || d.ny !== d.y0)) {
    mutate(() => {
      d.ov.x = d.nx;
      d.ov.y = d.ny;
    });
  }
}

// ---------------------------------------------------------------- PDF として保存

const canvasToPng = (canvas) =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob.arrayBuffer()) : reject(new Error("画像化に失敗しました"))), "image/png");
  });

async function save() {
  commitEditing();
  const d = api.state.doc;
  if (!d) return;
  if (!overlays.length) {
    api.toast("書き込みがないので、保存する変更はありません。");
    return;
  }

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
    const items = [];
    const transfer = [];
    const canvas = document.createElement("canvas");
    for (const ov of overlays) {
      const scale = Math.min(EXPORT_DPI / 72, EXPORT_MAX_PX / Math.max(ov.w, ov.h));
      renderToCanvas(canvas, ov, scale);
      const png = await canvasToPng(canvas);
      items.push({ page: ov.page, x: ov.x, y: ov.y, w: ov.w, h: ov.h, png });
      transfer.push(png);
    }
    canvas.width = canvas.height = 0;
    const r = await api.call("export", { items }, transfer);
    const blob = new Blob([r.bytes], { type: "application/pdf" });

    if (handle) {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      api.toast(`保存しました: ${handle.name}`);
      // 開いている PDF 自身に上書きした場合は、読み取り元が変わるので開き直す
      let readable = true;
      try {
        await d.file.slice(0, 1).arrayBuffer();
      } catch {
        readable = false;
      }
      if (!readable) api.openFile(await handle.getFile());
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = d.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      api.toast("書き込み済みの PDF をダウンロードしました。");
    }
  } catch (e) {
    api.toast("保存できませんでした: " + (e?.message || e), 9000);
  } finally {
    api.setBusy(false);
  }
}

// ---------------------------------------------------------------- 文書の開閉

export async function docOpened() {
  if (!canEdit) return;
  const d = api.state.doc;
  docKey = d.posKey;
  overlays = [];
  selectedId = null;
  undoStack = [];
  redoStack = [];
  setTool("select");
  const gen = d.gen;
  const saved = await loadWork(docKey);
  if (!api.state.doc || api.state.doc.gen !== gen) return;
  if (saved?.overlays?.length) {
    overlays = saved.overlays.filter((o) => o.page < d.pageCount);
    for (const ov of overlays) measure(ov); // 端末の書体に合わせて大きさを取り直す
    refreshAll();
    api.toast(`前回の書き込み ${overlays.length} 件を復元しました。`);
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
    document.body.classList.remove("tool-text");
    $("propbar").hidden = true;
  }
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
    setTool(tool === "text" ? "select" : "text");
  });
  $("btn-undo").addEventListener("click", undo);
  $("btn-redo").addEventListener("click", redo);
  $("btn-save").addEventListener("click", save);
  $("btn-delete").addEventListener("click", deleteSelected);
  $("prop-font").addEventListener("change", (e) => applyProp("fontId", e.target.value));
  $("prop-size").addEventListener("change", (e) => applyProp("fontSize", Number(e.target.value)));
  $("prop-color").addEventListener("change", (e) => applyProp("color", e.target.value));

  document.addEventListener("keydown", (e) => {
    if (!api.state.doc) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === "s") {
      e.preventDefault();
      save();
      return;
    }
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
      if (tool === "text") setTool("select");
      else if (selectedId) select(null);
    } else if (key === "enter" && selectedId) {
      e.preventDefault();
      startEditing(byId(selectedId), false);
    }
  });
}
