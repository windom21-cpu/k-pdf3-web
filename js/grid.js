// K-PDF3 Web — ページ一覧 (サムネイルを画面いっぱいに並べる)。
//
// アプリ版 K-PDF3 の「分割」画面に当たる。
//   - どの端末でも: 一覧から目的のページへ移動する
//   - PC のみ     : ページを選んで回転・削除・並べ替え・挿入、
//                   ページの間を区切って、パートごとに別の PDF として保存 (分割保存)
//
// ページ数が多くても重くならないよう、見えている範囲のサムネイルだけを作る。

import * as edit from "./edit.js";

const $ = (id) => document.getElementById(id);
const SIZE_KEY = "kpdf3web.gridSize";
const DATE_KEY = "kpdf3web.splitDate";
const CACHE_MAX = 400;
// サムネイルの絵に使うメモリの上限 (画素数)。大きく表示すると 1 枚が数 MB になるので、枚数だけでなく
// 合計でも抑える。タブレットはブラウザ全体の上限が低いので控えめに。
const CACHE_PIXELS = matchMedia("(pointer: coarse)").matches ? 24e6 : 64e6;
const HEAD_H = 46;
const SEP_W = 16;

let api = null;
let open = false;
let size = 160;
let lay = null; // { boxW, boxH, cellW, cellH, pos: Float64Array(x, y, ...), parts: [{ start, end }] }
const els = new Map(); // 画面の順番 -> 要素
const cache = new Map(); // "id:rot" -> { canvas, scale }
const failed = new Set();
const starts = new Set(); // ここから新しいパートが始まる、というページ (元ページ番号)
const names = new Map(); // パートの先頭ページ (元ページ番号) -> 利用者が付けた名前
let dragging = null;

export const isOpen = () => open;

function baseName() {
  return (api.state.doc?.name || "PDF").replace(/\.pdf$/i, "");
}

function datePrefix() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getFullYear() % 100)}${p(d.getMonth() + 1)}${p(d.getDate())}_`;
}

/** いまの並びと区切りから、パートの一覧を作る。 */
function computeParts() {
  const order = api.state.doc.order;
  const parts = [];
  let start = 0;
  for (let i = 1; i < order.length; i++) {
    if (edit.canEdit && starts.has(order[i].id)) {
      parts.push({ start, end: i - 1 });
      start = i;
    }
  }
  parts.push({ start, end: order.length - 1 });
  return parts;
}

function partName(part, k) {
  const key = api.state.doc.order[part.start].id;
  return names.get(key) ?? `${baseName()}_${k + 1}`;
}

// ---------------------------------------------------------------- 配置

function layout() {
  const d = api.state.doc;
  const flow = $("grid-flow");
  const content = $("grid-content");
  if (!open || !d) return;
  const W = flow.clientWidth;
  if (!W) return;
  const boxW = size;
  const boxH = Math.round(size * 1.42);
  const cellW = boxW + SEP_W + 8;
  const cellH = boxH + 34;
  const cols = Math.max(1, Math.floor((W - 16) / cellW));
  const left = Math.max(8, Math.floor((W - cols * cellW) / 2));
  const parts = computeParts();
  const pos = new Float64Array(d.order.length * 2);
  for (const el of content.querySelectorAll(".ghead")) el.remove();
  let y = 10;
  parts.forEach((part, k) => {
    if (parts.length > 1) {
      content.appendChild(makeHeader(part, k, y, parts.length));
      y += HEAD_H;
    }
    const n = part.end - part.start + 1;
    for (let j = 0; j < n; j++) {
      pos[(part.start + j) * 2] = left + (j % cols) * cellW;
      pos[(part.start + j) * 2 + 1] = y + Math.floor(j / cols) * cellH;
    }
    y += Math.ceil(n / cols) * cellH + (parts.length > 1 ? 14 : 0);
  });
  content.style.height = y + 10 + "px";
  lay = { boxW, boxH, cellW, cellH, pos, parts };
  for (const el of els.values()) el.remove();
  els.clear();
  update();
  updateFooter();
}

function makeHeader(part, k, y, total) {
  const head = document.createElement("div");
  head.className = "ghead";
  head.style.top = y + "px";
  const label = document.createElement("span");
  label.className = "ghead-label";
  const n = part.end - part.start + 1;
  label.textContent = `パート ${k + 1} / ${total}(${part.start + 1}${n > 1 ? "–" + (part.end + 1) : ""} ページ目・${n} ページ)`;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "ghead-name";
  input.value = partName(part, k);
  input.setAttribute("aria-label", `パート ${k + 1} のファイル名`);
  const key = api.state.doc.order[part.start].id;
  input.addEventListener("input", () => {
    if (input.value.trim()) names.set(key, input.value);
    else names.delete(key);
  });
  const ext = document.createElement("span");
  ext.className = "ghead-ext";
  ext.textContent = ".pdf";
  head.append(label, input, ext);
  if (k > 0) {
    const join = document.createElement("button");
    join.type = "button";
    join.className = "ghead-join";
    join.textContent = "前のパートとつなぐ";
    join.addEventListener("click", () => {
      starts.delete(key);
      names.delete(key);
      layout();
    });
    head.appendChild(join);
  }
  return head;
}

function fitBox(w, h, boxW, boxH) {
  const k = Math.min(boxW / w, boxH / h);
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

function fill(i, el) {
  const box = el.firstChild;
  box.textContent = "";
  const c = cache.get(api.pageKey(i));
  let node;
  let w;
  let h;
  if (c) {
    node = c.canvas;
    [w, h] = fitBox(c.canvas.width, c.canvas.height, lay.boxW, lay.boxH);
  } else {
    node = document.createElement("div");
    node.className = "thumb-blank";
    [w, h] = fitBox(api.pageW(i), api.pageH(i), lay.boxW, lay.boxH);
  }
  node.style.width = w + "px";
  node.style.height = h + "px";
  box.appendChild(c ? edit.withOverlays(node, i, w, h) : node);
}

/** 書き込みが変わった: 出ている分を描き直す。 */
export function overlaysChanged() {
  for (const [i, el] of els) fill(i, el);
}

function update() {
  const d = api.state.doc;
  if (!open || !d || !lay) return;
  const flow = $("grid-flow");
  const content = $("grid-content");
  const top = flow.scrollTop - lay.cellH;
  const bottom = flow.scrollTop + flow.clientHeight + lay.cellH;
  const n = d.order.length;
  // y は順番どおりに増えていくので、見えている最初のページを二分探索する
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lay.pos[mid * 2 + 1] + lay.cellH < top) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  let last = first - 1;
  while (last + 1 < n && lay.pos[(last + 1) * 2 + 1] <= bottom) last++;
  for (const [i, el] of els) {
    if (i < first || i > last) {
      el.remove();
      els.delete(i);
    }
  }
  const lastOfPart = new Set(lay.parts.map((p) => p.end));
  for (let i = first; i <= last; i++) {
    if (els.has(i)) continue;
    const el = document.createElement("div");
    el.className = "gcell";
    el.dataset.page = String(i);
    el.style.left = lay.pos[i * 2] + "px";
    el.style.top = lay.pos[i * 2 + 1] + "px";
    el.style.width = lay.cellW + "px";
    el.style.height = lay.cellH + "px";
    if (edit.canEdit) el.draggable = true;
    const box = document.createElement("div");
    box.className = "gbox";
    box.style.width = lay.boxW + "px";
    box.style.height = lay.boxH + "px";
    const label = document.createElement("div");
    label.className = "glabel";
    label.style.width = lay.boxW + "px";
    label.textContent = String(i + 1);
    el.append(box, label);
    if (edit.canEdit && !lastOfPart.has(i)) {
      const sep = document.createElement("button");
      sep.type = "button";
      sep.className = "gsep";
      sep.style.height = lay.boxH + "px";
      sep.title = `ここで分ける(${i + 1} ページ目と ${i + 2} ページ目の間)`;
      sep.setAttribute("aria-label", sep.title);
      el.appendChild(sep);
    }
    fill(i, el);
    els.set(i, el);
    content.appendChild(el);
  }
  marks();
  api.pump();
}

function marks() {
  for (const [i, el] of els) {
    el.classList.toggle("current", i === api.state.current);
    el.classList.toggle("selected", edit.canEdit && api.state.sel.has(api.pageId(i)));
  }
}

function updateFooter() {
  if (!edit.canEdit || !lay) return;
  const n = lay.parts.length;
  $("grid-split-save").disabled = n < 2;
  $("grid-split-note").textContent =
    n < 2 ? "ページとページの間をクリックすると、そこで分けられます。" : `${n} 個のパートに分けて保存できます(上の欄でファイル名を変えられます)。`;
}

function reveal(i) {
  if (!lay) return;
  const flow = $("grid-flow");
  const y = lay.pos[i * 2 + 1];
  if (y < flow.scrollTop || y + lay.cellH > flow.scrollTop + flow.clientHeight) {
    flow.scrollTop = Math.max(0, y - flow.clientHeight / 2 + lay.cellH / 2);
  }
}

// ---------------------------------------------------------------- サムネイルの描画 (app.js の描画の順番待ちに相乗りする)

const needScale = (i) => Math.min(lay.boxW / api.pageW(i), lay.boxH / api.pageH(i)) * Math.min(window.devicePixelRatio || 1, 2);

/** 次に描くべきサムネイル。なければ null。 */
export function pickTask() {
  if (!open || !lay || !els.size) return null;
  const flow = $("grid-flow");
  const center = flow.scrollTop + flow.clientHeight / 2;
  let best = null;
  let bestDist = Infinity;
  for (const i of els.keys()) {
    const key = api.pageKey(i);
    const scale = needScale(i);
    const c = cache.get(key);
    if (c && c.scale >= scale * 0.9) continue;
    if (failed.has(key)) continue;
    const dist = Math.abs(lay.pos[i * 2 + 1] + lay.cellH / 2 - center) + (c ? 100000 : 0); // まだ何も無いものを先に
    if (dist < bestDist) {
      bestDist = dist;
      best = { kind: "grid", page: i, scale, key };
    }
  }
  return best;
}

export function renderFailed(task) {
  failed.add(task.key);
}

export function applyRender(task, canvas) {
  cache.delete(task.key);
  cache.set(task.key, { canvas, scale: task.scale });
  let pixels = 0;
  for (const c of cache.values()) pixels += c.canvas.width * c.canvas.height;
  if (cache.size > CACHE_MAX || pixels > CACHE_PIXELS) {
    const shown = new Set([...els.keys()].map(api.pageKey));
    for (const [k, c] of cache) {
      if (shown.has(k)) continue;
      pixels -= c.canvas.width * c.canvas.height;
      c.canvas.width = c.canvas.height = 0; // iOS でメモリを確実に返す
      cache.delete(k);
      if (cache.size <= CACHE_MAX && pixels <= CACHE_PIXELS) break;
    }
  }
  if (!open || !lay) return;
  for (const [i, el] of els) if (api.pageKey(i) === task.key) fill(i, el);
}

// ---------------------------------------------------------------- 開閉

export function setOpen(on) {
  on = !!on && !!api.state.doc;
  if (on === open) return;
  open = on;
  const grid = $("grid");
  grid.hidden = !on;
  $("btn-grid").classList.toggle("active", on);
  document.body.classList.toggle("grid-open", on);
  if (on) {
    place();
    layout();
    reveal(api.state.current);
    update();
  } else {
    for (const el of els.values()) el.remove();
    els.clear();
    $("viewer").focus({ preventScroll: true });
  }
}

/** 一覧を、表示部分 (左のパネルを除いた範囲) にぴったり重ねる。 */
function place() {
  const v = $("viewer");
  $("grid").style.left = v.offsetLeft + "px";
  $("grid").style.width = v.offsetWidth + "px";
}

export function resized() {
  if (!open) return;
  place();
  layout();
}

/** ページの並びが変わった (回転・削除・並べ替え・挿入・元に戻す)。 */
export function orderChanged() {
  const d = api.state.doc;
  if (!d) return;
  for (const id of [...starts]) if (api.displayOf(id) < 0) starts.delete(id);
  failed.clear();
  if (open) {
    // 見ていた場所を保つ (表示側の現在ページへ飛ばすと、離れた所を操作するたびに先頭へ戻ってしまう)
    const flow = $("grid-flow");
    const top = flow.scrollTop;
    layout();
    flow.scrollTop = top;
    update();
  }
}

export function selectionChanged() {
  if (open) marks();
}

export function docOpened() {
  cache.clear();
  failed.clear();
  starts.clear();
  names.clear();
  lay = null;
  $("btn-grid").disabled = false;
}

export function docClosed() {
  setOpen(false);
  cache.clear();
  failed.clear();
  starts.clear();
  names.clear();
  lay = null;
  $("btn-grid").disabled = true;
}

// ---------------------------------------------------------------- 分割保存

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\.pdf$/i, "").trim().slice(0, 120);
}

function splitSave() {
  const d = api.state.doc;
  if (!d || !lay || lay.parts.length < 2) return;
  const prefix = $("grid-date").checked ? datePrefix() : "";
  const used = new Set();
  const parts = lay.parts.map((part, k) => {
    let name = prefix + (sanitize(partName(part, k)) || `${baseName()}_${k + 1}`);
    // 同じ名前のパートがあると上書きし合うので、番号を付けて分ける
    let unique = name;
    for (let n = 2; used.has(unique.toLowerCase()); n++) unique = `${name} (${n})`;
    used.add(unique.toLowerCase());
    return { name: unique + ".pdf", order: d.order.slice(part.start, part.end + 1).map((e) => ({ id: e.id, rot: e.rot })) };
  });
  edit.splitSave(parts);
}

// ---------------------------------------------------------------- 初期化

export function init(a) {
  api = a;
  const flow = $("grid-flow");
  const content = $("grid-content");
  document.body.classList.toggle("grid-edit", edit.canEdit);

  const saved = Number(localStorage.getItem(SIZE_KEY));
  if (saved >= 80 && saved <= 320) size = saved;
  else if (window.matchMedia("(max-width: 640px)").matches) size = 120;
  $("grid-size").value = String(size);
  $("grid-size").addEventListener("input", (e) => {
    // 真ん中あたりに見えているページを、大きさを変えた後も見える位置に保つ
    let keep = -1;
    if (lay) {
      const mid = flow.scrollTop + flow.clientHeight / 2;
      for (const i of els.keys()) {
        if (lay.pos[i * 2 + 1] <= mid && (keep < 0 || i > keep)) keep = i;
      }
    }
    size = Number(e.target.value);
    localStorage.setItem(SIZE_KEY, String(size));
    layout();
    if (keep >= 0) {
      flow.scrollTop = Math.max(0, lay.pos[keep * 2 + 1] - flow.clientHeight / 2 + lay.cellH / 2);
      update();
    }
  });

  $("btn-grid").addEventListener("click", () => setOpen(!open));
  $("grid-close").addEventListener("click", () => setOpen(false));

  let raf = 0;
  flow.addEventListener(
    "scroll",
    () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        update();
      });
    },
    { passive: true },
  );

  const openPage = (i) => {
    setOpen(false);
    api.goToPage(i);
  };
  content.addEventListener("click", (e) => {
    const sep = e.target.closest(".gsep");
    const cell = e.target.closest(".gcell");
    if (!cell) return;
    const i = Number(cell.dataset.page);
    if (sep) {
      starts.add(api.pageId(i + 1));
      layout();
      return;
    }
    if (!e.target.closest(".gbox, .glabel")) return;
    if (!edit.canEdit) return openPage(i); // 閲覧だけの端末では、タップでそのページへ
    api.selectByClick(i, e);
  });
  content.addEventListener("dblclick", (e) => {
    const cell = e.target.closest(".gcell");
    if (cell && e.target.closest(".gbox, .glabel")) openPage(Number(cell.dataset.page));
  });

  if (!edit.canEdit) return;

  // ページ操作のボタンは、左のサムネイル欄のものと同じ処理を呼ぶ
  for (const btn of document.querySelectorAll("#grid-ops [data-op]")) {
    const target = $(btn.dataset.op);
    btn.innerHTML = target.innerHTML;
    btn.title = target.title;
    btn.setAttribute("aria-label", target.getAttribute("aria-label") || target.title);
    btn.addEventListener("click", () => target.click());
  }
  $("grid-date").checked = localStorage.getItem(DATE_KEY) === "1";
  $("grid-date-preview").textContent = datePrefix();
  $("grid-date").addEventListener("change", (e) => localStorage.setItem(DATE_KEY, e.target.checked ? "1" : "0"));
  $("grid-split-save").addEventListener("click", splitSave);
  $("grid-split-clear").addEventListener("click", () => {
    starts.clear();
    names.clear();
    layout();
  });

  // ドラッグで並べ替え
  const line = document.createElement("div");
  line.id = "grid-drop-line";
  line.hidden = true;
  const dropIndex = (e) => {
    const cell = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".gcell");
    if (!cell) return null;
    const i = Number(cell.dataset.page);
    const r = cell.firstChild.getBoundingClientRect();
    const afterCell = e.clientX > r.left + r.width / 2;
    return { index: afterCell ? i + 1 : i, i, afterCell };
  };
  content.addEventListener("dragstart", (e) => {
    const cell = e.target.closest?.(".gcell");
    if (!cell || !api.state.doc) return;
    const id = api.pageId(Number(cell.dataset.page));
    if (!api.state.sel.has(id)) api.selectByClick(Number(cell.dataset.page), {});
    dragging = edit.targetIds();
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", "kpdf3web-pages");
    content.appendChild(line);
  });
  flow.addEventListener("dragover", (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const t = dropIndex(e);
    if (!t) {
      line.hidden = true;
      return;
    }
    line.hidden = false;
    line.style.left = lay.pos[t.i * 2] + (t.afterCell ? lay.boxW + 3 : -7) + "px";
    line.style.top = lay.pos[t.i * 2 + 1] + "px";
    line.style.height = lay.boxH + "px";
  });
  flow.addEventListener("drop", (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    const ids = dragging;
    const t = dropIndex(e);
    dragging = null;
    line.hidden = true;
    if (t) edit.movePages(ids, t.index);
  });
  // 掴んだページが画面外へ流れて消えた後でも確実に解除されるよう、文書全体で受ける
  const endDrag = () => {
    dragging = null;
    line.hidden = true;
  };
  content.addEventListener("dragend", endDrag);
  document.addEventListener("dragend", endDrag);
  document.addEventListener("dragenter", (e) => {
    // 外からファイルを持ち込んだとき (ページのドラッグではない) は、残っていた状態を捨てる
    if (dragging && [...(e.dataTransfer?.types || [])].includes("Files")) endDrag();
  });
}
