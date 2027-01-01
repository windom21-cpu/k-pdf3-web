// K-PDF3 Web — 閲覧版 (試作) の画面側。
//
// PDF の解析と描画は pdf-worker.js (mupdf) が行う。ここでは
//   - 見えているページだけを並べる (仮想スクロール)
//   - サムネイル / しおり / 検索のパネル
//   - 拡大縮小 (ボタン・ピンチ・Ctrl+ホイール)
// を受け持つ。編集機能は持たない。

import * as edit from "./edit.js";
import * as grid from "./grid.js";

const $ = (id) => document.getElementById(id);

const PT_TO_CSS = 96 / 72; // 100% 表示のときの 1pt あたり CSS px
const GAP = 10;
const PAD = 10;
const COARSE = matchMedia("(pointer: coarse)").matches;
const MAX_PAGE_PIXELS = COARSE ? 12e6 : 20e6; // 1 ページの描画ピクセル上限
const MAX_CONTENT_HEIGHT = 14e6; // ブラウザの要素高さ上限への安全域
const THUMB_CACHE_MAX = 300;
const narrowQuery = matchMedia("(max-width: 899px)");

const viewer = $("viewer");
const content = $("content");
const thumbScroll = $("thumb-scroll");
const thumbContent = $("thumb-content");

const state = {
  doc: null, // { name, posKey, gen, pageCount, sizes, tops, totalH, contentW, sumH }
  zoom: PT_TO_CSS, // 倍率指定時の倍率。「幅」「全体」のときは現在ページの倍率を写したもの
  fitMode: "width", // "width" | "page" | "custom"
  fitCap: 1,
  spread: false, // 見開き (2 ページを左右に並べる)。タブレットの横向きのときだけ。current は左のページ
  current: 0,
  pages: new Map(), // index -> { el, canvas, hitsEl, scale, failed }
  rendering: false,
  zoomSettleAt: 0,
  thumbs: { boxW: 0, boxH: 0, cellH: 0, els: new Map(), cache: new Map(), failed: new Set() },
  outlineRows: [],
  search: null, // { id, query, hits: Map, list: [], cur, done, rows: Map }
  tab: "thumbs",
  sel: new Set(), // サムネイルで選んでいるページ (元ページ番号)。ページ操作の対象
  selAnchor: null,
};

// ---------------------------------------------------------------- worker

const worker = new Worker(new URL("./pdf-worker.js", import.meta.url), { type: "module" });
const pending = new Map();
let reqSeq = 0;
let readyResolve;
let readyReject;
const workerReady = new Promise((res, rej) => {
  readyResolve = res;
  readyReject = rej;
});

worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === "ready") return readyResolve();
  if (m.type === "reply") {
    const p = pending.get(m.reqId);
    if (!p) return;
    pending.delete(m.reqId);
    if (m.ok) p.resolve(m.result);
    else p.reject(new Error(m.error));
    return;
  }
  if (m.type === "sizes") return onSizes(m);
  if (m.type === "search") return onSearchResults(m);
};
worker.onerror = (e) => {
  const err = new Error(e.message || "PDF エンジンを読み込めませんでした");
  readyReject(err);
  // 返事を待っている処理があれば失敗として返す (待ったまま画面が固まらないように)
  for (const p of pending.values()) p.reject(err);
  pending.clear();
};

async function call(cmd, args, transfer) {
  await workerReady;
  return new Promise((resolve, reject) => {
    const reqId = ++reqSeq;
    pending.set(reqId, { resolve, reject });
    worker.postMessage({ reqId, cmd, args }, transfer || []);
  });
}

// ---------------------------------------------------------------- 小物

let toastTimer = 0;
function toast(msg, ms = 5000) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

let busy = false;
function setBusy(on, text) {
  if (text) $("busy-text").textContent = text;
  $("busy").hidden = !on;
  // 処理中は画面の操作を受け付けない (保存の途中でタブを替えたり別の PDF を開いたりすると、
  // 別の PDF の内容で保存してしまうため)。マウスは CSS の覆いで、キーは下で止める。
  busy = !!on;
  document.body.classList.toggle("busy", busy);
}
window.addEventListener(
  "keydown",
  (e) => {
    if (!busy) return;
    e.stopImmediatePropagation();
    if (e.ctrlKey || e.metaKey || e.key === "Tab" || e.key === "Enter" || e.key === " ") e.preventDefault();
  },
  true,
);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function hashKey(s) {
  // ファイル名そのものを端末に残さないため、短いハッシュにして使う
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 + c, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

function loadPositions() {
  try {
    return JSON.parse(localStorage.getItem("kpdf3web.pos") || "{}");
  } catch {
    return {};
  }
}

let savePosTimer = 0;
function savePositionSoon() {
  clearTimeout(savePosTimer);
  savePosTimer = setTimeout(() => {
    const d = state.doc;
    if (!d) return;
    try {
      const all = loadPositions();
      all[d.posKey] = [state.current, Date.now()];
      const keys = Object.keys(all);
      if (keys.length > 200) {
        keys.sort((a, b) => all[a][1] - all[b][1]);
        for (const k of keys.slice(0, keys.length - 200)) delete all[k];
      }
      localStorage.setItem("kpdf3web.pos", JSON.stringify(all));
    } catch {
      /* 保存できなくても閲覧は続ける */
    }
  }, 600);
}

// ---------------------------------------------------------------- 開く

// タブ。開いた PDF を 1 つずつタブとして並べ、切り替えて使う。
// 実際に読み込んでいるのは表示中の 1 つだけ (数を開いてもメモリは増えない)。
// 切り替えるときは、表示位置・書き込み・ページの並び・元に戻す履歴をタブに控えておき、
// 戻ってきたときにそこから再開する。
const tabs = []; // { id, file, name, key, password, view, stash }
let activeTab = null;
let tabSeq = 0;
let switching = false;

const isPdf = (f) => f && (f.type === "application/pdf" || /\.pdf$/i.test(f.name || ""));
const fileKey = (f) => `${f.name}|${f.size}|${f.lastModified || 0}`;

/** PDF を開く。複数渡されたら、それぞれを別のタブにして最初の 1 つを表示する。 */
async function openFiles(files, opts = {}) {
  if (busy) {
    toast("処理が終わってから開いてください。");
    return;
  }
  const list = [...(files || [])];
  const pdfs = list.filter(isPdf);
  if (!pdfs.length) {
    if (list.length) toast("PDF ファイルを選んでください。");
    return;
  }
  if (pdfs.length < list.length) toast(`PDF ではないファイル ${list.length - pdfs.length} 個は開きませんでした。`);
  let first = null;
  for (const file of pdfs) {
    let tab = tabs.find((t) => t.key === fileKey(file)); // 同じ PDF が既にあれば、そのタブを使う
    if (!tab) {
      tab = { id: ++tabSeq, file, name: file.name || "PDF", key: fileKey(file), password: null, view: null, stash: null };
      tabs.push(tab);
    }
    first ??= tab;
  }
  renderTabs();
  await activateTab(first, opts);
}
const openFile = (file, opts) => openFiles(file ? [file] : [], opts);

/** 表示中の PDF の中身が入れ替わった (元のファイルに上書き保存した) とき、同じタブで開き直す。 */
async function reopenActive(file) {
  const tab = activeTab;
  if (!tab) return openFile(file);
  tab.file = file;
  tab.name = file.name || tab.name;
  tab.key = fileKey(file);
  tab.stash = null;
  tab.view = state.doc ? { page: state.current, fitMode: state.fitMode, zoom: state.zoom } : tab.view;
  activeTab = null;
  await activateTab(tab);
}

/** いまのタブを離れる前に、続きから再開するための内容を控える。 */
function leaveTab() {
  if (!activeTab || !state.doc) return;
  activeTab.view = { page: state.current, fitMode: state.fitMode, zoom: state.zoom };
  activeTab.stash = edit.stash();
}

async function activateTab(tab, opts = {}) {
  if (!tab || switching) return;
  if (tab === activeTab && state.doc) return;
  switching = true;
  try {
    leaveTab();
    activeTab = tab;
    renderTabs();
    const ok = await loadTab(tab, opts);
    if (!ok) {
      // 開けなかった (壊れている、パスワードを入れなかった): タブを消して、残りがあればそちらを表示
      const at = tabs.indexOf(tab);
      if (at >= 0) tabs.splice(at, 1);
      activeTab = null;
      const next = tabs[Math.min(at, tabs.length - 1)];
      renderTabs();
      if (next) await loadTabOrDrop(next);
    }
  } finally {
    switching = false;
    renderTabs();
  }
}

async function loadTabOrDrop(tab) {
  for (let t = tab; t; t = tabs[0]) {
    activeTab = t;
    if (await loadTab(t, {})) return;
    tabs.splice(tabs.indexOf(t), 1);
    activeTab = null;
  }
}

async function closeTab(tab) {
  if (switching) return;
  const at = tabs.indexOf(tab);
  if (at < 0) return;
  if (tab.dirty) toast("保存していない変更は端末内に残してあります。同じ PDF を開くと、続きから再開できます。", 7000);
  if (tab !== activeTab) {
    tabs.splice(at, 1);
    renderTabs();
    return;
  }
  switching = true;
  try {
    edit.stash(); // 書き込みの端末内への保管を済ませる
    tabs.splice(at, 1);
    activeTab = null;
    const next = tabs[Math.min(at, tabs.length - 1)];
    if (next) await loadTabOrDrop(next);
    if (!activeTab) {
      closeDoc();
      await call("close").catch(() => {});
    }
  } finally {
    switching = false;
    renderTabs();
  }
}

/** 表示中の PDF に、保存していない変更があるか (edit.js から呼ばれる)。タブと題名に ● を付ける。 */
function setDirty(dirty) {
  const title = $("doc-title");
  const was = title.classList.contains("dirty");
  if (activeTab) activeTab.dirty = dirty;
  if (was === dirty) return;
  title.classList.toggle("dirty", dirty);
  if (state.doc) document.title = `${dirty ? "● " : ""}${state.doc.name} — K-PDF3 Web`;
  renderTabs();
}

function renderTabs() {
  const bar = $("tabbar");
  bar.hidden = tabs.length < 2;
  bar.textContent = "";
  for (const tab of tabs) {
    const el = document.createElement("div");
    el.className = "doc-tab" + (tab === activeTab ? " active" : "") + (tab.dirty ? " dirty" : "");
    el.title = tab.name + (tab.dirty ? "(保存していない変更があります)" : "");
    const name = document.createElement("button");
    name.type = "button";
    name.className = "doc-tab-name";
    name.textContent = tab.name.replace(/\.pdf$/i, "");
    name.addEventListener("click", () => activateTab(tab));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "doc-tab-close";
    close.textContent = "×";
    close.title = "このタブを閉じる";
    close.setAttribute("aria-label", `${tab.name} を閉じる`);
    close.addEventListener("click", () => closeTab(tab));
    el.append(name, close);
    bar.appendChild(el);
    if (tab === activeTab) requestAnimationFrame(() => el.scrollIntoView({ block: "nearest", inline: "nearest" }));
  }
}

/** タブの PDF を実際に読み込んで表示する。開けたら true。 */
async function loadTab(tab, opts) {
  const file = tab.file;
  setBusy(true, "開いています…");
  try {
    closeDoc();
    let info = await call("open", { file });
    if (info.needsPassword) {
      // 一度入力したパスワードは、タブを開いている間は覚えておく
      let r = tab.password != null ? await call("password", { password: tab.password }) : null;
      if (!r?.ok) {
        setBusy(false);
        r = await askPassword();
        if (!r) {
          await call("close");
          return false;
        }
        tab.password = r.password;
      }
      info = r;
    }
    if (!info.pageCount) {
      await call("close");
      toast("この PDF にはページがありません。");
      return false;
    }
    initDoc(file, info, { ...opts, view: tab.view, stash: tab.stash });
    tab.stash = null;
    return true;
  } catch (e) {
    closeDoc();
    toast(`「${tab.name}」を開けませんでした: ` + (e?.message || e));
    return false;
  } finally {
    setBusy(false);
  }
}

function askPassword() {
  const dlg = $("password-dialog");
  const input = $("password-input");
  const msg = $("password-msg");
  msg.textContent = "この PDF を開くためのパスワードを入力してください。";
  msg.classList.remove("error");
  input.value = "";
  return new Promise((resolve) => {
    const form = $("password-form");
    const cancelBtn = $("password-cancel");
    const finish = (value) => {
      form.removeEventListener("submit", onSubmit);
      cancelBtn.removeEventListener("click", onCancel);
      dlg.removeEventListener("cancel", onCancel);
      dlg.close();
      resolve(value);
    };
    const onCancel = (e) => {
      e?.preventDefault();
      finish(null);
    };
    const onSubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await call("password", { password: input.value });
        if (r.ok) return finish({ ...r, password: input.value });
        msg.textContent = "パスワードが違います。もう一度入力してください。";
        msg.classList.add("error");
        input.select();
      } catch (err) {
        finish(null);
        toast("この PDF を開けませんでした: " + (err?.message || err));
      }
    };
    form.addEventListener("submit", onSubmit);
    cancelBtn.addEventListener("click", onCancel);
    dlg.addEventListener("cancel", onCancel);
    dlg.showModal();
    input.focus();
  });
}

function closeDoc() {
  edit.docClosed();
  grid.docClosed();
  for (const [i, p] of state.pages) removePage(i, p);
  state.doc = null;
  state.current = 0;
  state.search = null;
  state.outlineRows = [];
  state.sel = new Set();
  state.selAnchor = null;
  const th = state.thumbs;
  th.els.clear();
  th.cache.clear();
  th.failed.clear();
  thumbContent.textContent = "";
  $("outline-scroll").textContent = "";
  $("search-results").textContent = "";
  $("search-status").textContent = "";
  $("search-input").value = "";
  $("btn-hit-prev").disabled = true;
  $("btn-hit-next").disabled = true;
  content.style.width = content.style.height = "";
  document.body.classList.remove("has-doc");
  setBarsHidden(false);
  document.title = "K-PDF3 Web";
  $("doc-title").textContent = "";
  $("doc-title").title = "";
  $("doc-title").classList.remove("dirty");
  $("page-input").value = "";
  $("page-total").textContent = "/ 0";
}

function initDoc(file, info, opts) {
  const n = info.pageCount;
  const sizes = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    sizes[i * 2] = info.firstSize[0];
    sizes[i * 2 + 1] = info.firstSize[1];
  }
  state.doc = {
    name: file.name || "PDF",
    file,
    posKey: hashKey(`${file.name}|${file.size}|${file.lastModified || 0}`),
    gen: info.gen,
    // ページ操作 (回転・削除・並べ替え) のための対応表。
    //   order[i] = { id, rot } : 画面の i 番目に出すのは元の PDF の id ページ目、rot は追加の回転 (0/90/180/270)
    //   srcSizes は元の PDF の寸法、sizes は画面に出す順・回転後の寸法。
    mainCount: n, // 開いた PDF 自体のページ数
    srcCount: n, // 挿入した PDF も含めた通し番号の総数
    srcSizes: sizes.slice(),
    order: Array.from({ length: n }, (_, i) => ({ id: i, rot: 0 })),
    idToDisp: new Map(Array.from({ length: n }, (_, i) => [i, i])),
    pageCount: n,
    sizes,
    tops: new Float64Array(n + 1),
    totalH: 0,
    contentW: 0,
    sumH: 0,
  };
  document.body.classList.add("has-doc");
  if (COARSE && !localStorage.getItem("kpdf3web.barsTip")) {
    // タブレットで最初に PDF を開いたときに 1 回だけ案内する
    localStorage.setItem("kpdf3web.barsTip", "1");
    toast("ページをタップすると、上の帯を消したり出したりできます。", 7000);
  }
  $("doc-title").textContent = state.doc.name;
  $("doc-title").title = state.doc.name;
  document.title = `${state.doc.name} — K-PDF3 Web`;
  $("page-total").textContent = `/ ${n}`;

  buildOutline(info.outline, info.outlineError);
  if (!opts.tab && !narrowQuery.matches && info.outline.length && !localStorage.getItem("kpdf3web.tab")) {
    setTab("outline");
  }

  state.fitMode = opts.view?.fitMode || "width";
  if (state.fitMode === "custom" && opts.view.zoom > 0) state.zoom = opts.view.zoom;
  state.current = 0;
  layout();

  let start = 0;
  if (Number.isInteger(opts.page)) start = opts.page;
  else if (opts.view) start = opts.view.page; // タブに戻ってきた
  else {
    const saved = loadPositions()[state.doc.posKey];
    if (saved) start = saved[0];
  }
  // 控えてある位置は「編集後の並びでの何ページ目か」。このあと edit.docOpened が並び (削除・挿入・
  // 並べ替え) を戻すので、そのときに改めてこの位置へ合わせる (setOrder の restore)。
  state.doc.restorePage = Number.isInteger(opts.page) ? null : start;
  start = clamp(start, 0, n - 1);
  state.current = -1;
  viewer.scrollLeft = 0;
  viewer.scrollTop = start === 0 ? 0 : state.doc.tops[start] - PAD / 2;
  updateZoomLabel();
  updateVisible();
  layoutThumbs();
  viewer.focus({ preventScroll: true });
  grid.docOpened();
  edit.docOpened(opts.stash || null);
}

// ---------------------------------------------------------------- 配置

function pageW(i) {
  return state.doc.sizes[i * 2];
}
function pageH(i) {
  return state.doc.sizes[i * 2 + 1];
}
/**
 * ページ i の表示倍率 (1pt あたり CSS px)。
 * 「幅」「全体」のときはページごとに画面へ合わせる (A4 と A3 が混ざった記録でも
 * どのページも横にはみ出さない)。倍率を指定したときは全ページ共通。
 */
function pageZoom(i) {
  if (state.fitMode === "custom") return state.zoom;
  if (state.spread) {
    // 見開き: 左右の 2 ページを 1 組として画面に合わせる (組の 2 ページは同じ倍率)。
    // 相手のいない最後の 1 ページは、同じ大きさの相手がいるものとして合わせる
    const j = mate(i);
    const w = pageW(i) + pageW(j < 0 ? i : j);
    const h = Math.max(pageH(i), j < 0 ? 0 : pageH(j));
    const zw = (viewer.clientWidth - 2 * PAD - GAP) / w;
    const z = state.fitMode === "width" ? zw : Math.min(zw, (viewer.clientHeight - 2 * PAD) / h);
    return Math.max(z, 0.01) * state.fitCap;
  }
  const zw = (viewer.clientWidth - 2 * PAD) / pageW(i);
  const z = state.fitMode === "width" ? zw : Math.min(zw, (viewer.clientHeight - 2 * PAD) / pageH(i));
  return Math.max(z, 0.01) * state.fitCap;
}
function pageLeft(i) {
  if (state.spread) {
    const z = pageZoom(i);
    const a = rowStart(i);
    const b = mate(a);
    const wa = pageW(a) * z;
    const start = (state.doc.contentW - (wa + GAP + pageW(b < 0 ? a : b) * z)) / 2;
    return i === a ? start : start + wa + GAP;
  }
  return (state.doc.contentW - pageW(i) * pageZoom(i)) / 2;
}
/** 見開きのときの、組の左のページ / 相手のページ (いなければ -1)。見開きでなければ自分自身 / -1。 */
function rowStart(i) {
  return state.spread ? i & ~1 : i;
}
function mate(i) {
  if (!state.spread) return -1;
  const j = i ^ 1;
  return j < state.doc.pageCount ? j : -1;
}

function pageAtY(y) {
  const d = state.doc;
  let lo = 0;
  let hi = d.pageCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (d.tops[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function clampZoom(z) {
  const d = state.doc;
  let max = 6 * PT_TO_CSS;
  if (d && d.sumH > 0) max = Math.min(max, MAX_CONTENT_HEIGHT / d.sumH);
  return clamp(z, Math.min(0.1 * PT_TO_CSS, max), max);
}

function layout() {
  const d = state.doc;
  const n = d.pageCount;
  const fit = state.fitMode !== "custom";
  state.fitCap = 1;
  let y = 0;
  let maxW = 0;
  let sumH = 0;
  for (let pass = 0; pass < 2; pass++) {
    y = PAD;
    maxW = 0;
    sumH = 0;
    for (let i = 0; i < n; i++) {
      d.tops[i] = y;
      const z = pageZoom(i);
      if (state.spread) {
        // 見開き: 2 ページで 1 段。右のページも同じ高さ (tops) に置く
        const j = i + 1 < n ? i + 1 : -1;
        const h = Math.max(d.sizes[i * 2 + 1], j < 0 ? 0 : d.sizes[j * 2 + 1]);
        const w = (d.sizes[i * 2] + d.sizes[(j < 0 ? i : j) * 2]) * z + GAP;
        if (j >= 0) d.tops[++i] = y;
        y += h * z + GAP;
        sumH += h;
        if (w > maxW) maxW = w;
        continue;
      }
      y += d.sizes[i * 2 + 1] * z + GAP;
      sumH += d.sizes[i * 2 + 1];
      if (d.sizes[i * 2] * z > maxW) maxW = d.sizes[i * 2] * z;
    }
    // ページ数が非常に多いとき、全体の高さがブラウザの上限を超えないよう縮める
    if (pass === 0 && fit && y > MAX_CONTENT_HEIGHT) state.fitCap = MAX_CONTENT_HEIGHT / y;
    else break;
  }
  d.tops[n] = y;
  d.totalH = y - GAP + PAD;
  d.sumH = sumH;
  d.contentW = Math.max(viewer.clientWidth, maxW + 2 * PAD);
  if (fit) state.zoom = pageZoom(clamp(state.current, 0, n - 1));
  content.style.width = d.contentW + "px";
  content.style.height = d.totalH + "px";
  for (const [i, p] of state.pages) placePage(i, p);
}

function placePage(i, p) {
  const z = pageZoom(i);
  const s = p.el.style;
  s.left = pageLeft(i) + "px";
  s.top = state.doc.tops[i] + "px";
  s.width = pageW(i) * z + "px";
  s.height = pageH(i) * z + "px";
  edit.pagePlaced(i, p);
}

/** 画面上の点 (viewer 左上からの vx, vy) が指している文書内の位置を覚える。 */
function captureAnchor(vx, vy) {
  const docX = viewer.scrollLeft + vx;
  const docY = viewer.scrollTop + vy;
  let i = pageAtY(docY); // (見開きでは、その段の右のページが返る)
  const z = pageZoom(i);
  if (state.spread && i !== rowStart(i) && docX < pageLeft(i) - GAP / 2) i = rowStart(i); // 左のページの上だった
  return {
    i,
    fx: (docX - pageLeft(i)) / (pageW(i) * z),
    fy: (docY - state.doc.tops[i]) / (pageH(i) * z),
    vx,
    vy,
  };
}

function restoreAnchor(a) {
  const z = pageZoom(a.i);
  viewer.scrollLeft = pageLeft(a.i) + a.fx * pageW(a.i) * z - a.vx;
  viewer.scrollTop = state.doc.tops[a.i] + a.fy * pageH(a.i) * z - a.vy;
}

function setZoom(newZoom, clientX, clientY, mode = "custom") {
  if (!state.doc) return;
  const rect = viewer.getBoundingClientRect();
  const vx = clientX == null ? viewer.clientWidth / 2 : clientX - rect.left;
  const vy = clientY == null ? (mode === "custom" ? viewer.clientHeight / 2 : 0) : clientY - rect.top;
  const a = captureAnchor(vx, vy);
  state.fitMode = mode;
  if (mode === "custom") state.zoom = clampZoom(newZoom);
  state.zoomSettleAt = performance.now() + 180;
  layout();
  restoreAnchor(a);
  updateZoomLabel();
  updateVisible();
}

function applyFit(mode) {
  setZoom(0, null, null, mode);
}

function updateZoomLabel() {
  const b = $("btn-fit");
  if (state.fitMode === "width") b.textContent = "幅";
  else if (state.fitMode === "page") b.textContent = "全体";
  else b.textContent = Math.round((state.zoom / PT_TO_CSS) * 100) + "%";
  b.classList.toggle("active", state.fitMode !== "custom");
}

function goToPage(i) {
  const d = state.doc;
  if (!d) return;
  i = clamp(i, 0, d.pageCount - 1);
  viewer.scrollTop = i === 0 ? 0 : d.tops[i] - PAD / 2;
  updateVisible();
}

// ---- 見開き (タブレットの横向きのとき、2 ページを左右に並べる)
// 横向きでは見開きが既定。ボタンで 1 ページ表示に切り替えられ、その選択は覚えておく。縦向きでは常に 1 ページ。
const landscapeQuery = matchMedia("(orientation: landscape)");
const SPREAD_KEY = "kpdf3web.spread";
const pageStep = () => (state.spread ? 2 : 1);

function applySpread() {
  const can = COARSE && landscapeQuery.matches;
  const on = can && localStorage.getItem(SPREAD_KEY) !== "0";
  const b = $("btn-spread");
  b.hidden = !can;
  b.classList.toggle("active", on);
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? "見開き(2 ページ)で表示中。押すと 1 ページ表示にします" : "1 ページで表示中。押すと見開き(2 ページ)にします";
  if (on === state.spread) return;
  const keep = state.current;
  state.spread = on;
  if (!state.doc) return;
  layout();
  goToPage(keep); // 見ていたページ (の組) を先頭に出す
  state.current = -1; // ページ番号とボタンの状態を付け直させる
  updateVisible();
}
$("btn-spread").addEventListener("click", () => {
  localStorage.setItem(SPREAD_KEY, state.spread ? "0" : "1");
  applySpread();
});
landscapeQuery.addEventListener("change", applySpread);

let resizeRaf = 0;
function onViewerResize() {
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    if (!state.doc || viewer.clientWidth === 0) return;
    const a = captureAnchor(0, 0);
    layout();
    restoreAnchor(a);
    updateVisible();
    layoutThumbs();
    grid.resized();
  });
}

/** worker から届くページ寸法を反映する (最初は全ページを 1 ページ目と同寸と仮定している)。 */
function onSizes(m) {
  const d = state.doc;
  if (!d || m.gen !== d.gen) return;
  let changed = false;
  for (let k = 0; k < m.sizes.length / 2; k++) {
    const i = m.start + k;
    const w = m.sizes[k * 2];
    const h = m.sizes[k * 2 + 1];
    if (!(w > 0 && h > 0)) continue;
    if (Math.abs(d.srcSizes[i * 2] - w) > 0.01 || Math.abs(d.srcSizes[i * 2 + 1] - h) > 0.01) {
      d.srcSizes[i * 2] = w;
      d.srcSizes[i * 2 + 1] = h;
      changed = true;
    }
  }
  if (!changed) return;
  const a = captureAnchor(0, 0);
  rebuildSizes();
  layout();
  restoreAnchor(a);
  updateVisible();
}

// ---------------------------------------------------------------- ページの並び (回転・削除・並べ替え)

function rebuildSizes() {
  const d = state.doc;
  if (d.order.length * 2 > d.sizes.length) {
    d.sizes = new Float32Array(d.order.length * 2);
    d.tops = new Float64Array(d.order.length + 1);
  }
  d.order.forEach((e, i) => {
    const w = d.srcSizes[e.id * 2];
    const h = d.srcSizes[e.id * 2 + 1];
    const swap = e.rot === 90 || e.rot === 270;
    d.sizes[i * 2] = swap ? h : w;
    d.sizes[i * 2 + 1] = swap ? w : h;
  });
}

/** 別の PDF を挿入用に読み込む。返り値 { start, count } は通し番号での範囲。 */
async function addSource(file) {
  const d = state.doc;
  const r = await call("addSource", { file });
  if (state.doc !== d) throw new Error("文書が切り替わりました");
  const grown = new Float32Array((r.start + r.count) * 2);
  grown.set(d.srcSizes.subarray(0, r.start * 2));
  grown.set(r.sizes, r.start * 2);
  d.srcSizes = grown;
  d.srcCount = r.start + r.count;
  return { start: r.start, count: r.count };
}

const pageId = (i) => state.doc.order[i].id;
const displayOf = (id) => state.doc.idToDisp.get(id) ?? -1;
const getOrder = () => state.doc.order.map((e) => ({ id: e.id, rot: e.rot }));
const pageKey = (i) => `${state.doc.order[i].id}:${state.doc.order[i].rot}`;

/** 元ページの座標で表した矩形 [x, y, w, h] を、rot だけ回した後の座標に直す。 */
function rotateRect(r, rot, W, H) {
  if (rot === 90) return [H - r[1] - r[3], r[0], r[3], r[2]];
  if (rot === 180) return [W - r[0] - r[2], H - r[1] - r[3], r[2], r[3]];
  if (rot === 270) return [r[1], W - r[0] - r[2], r[3], r[2]];
  return r;
}

/** ページの並びを入れ替える。表示・サムネイル・しおり・検索をすべて作り直す。 */
function setOrder(order, opts = {}) {
  const d = state.doc;
  if (!d) return;
  const restore = opts.restore && Number.isInteger(d.restorePage) ? d.restorePage : null;
  d.restorePage = null;
  const keepId = d.order[clamp(state.current, 0, d.order.length - 1)]?.id;
  const oldIndex = clamp(state.current, 0, d.order.length - 1);
  for (const [i, p] of state.pages) removePage(i, p);
  d.order = order.map((e) => ({ id: e.id, rot: e.rot }));
  d.pageCount = d.order.length;
  d.idToDisp = new Map(d.order.map((e, i) => [e.id, i]));
  for (const id of [...state.sel]) if (!d.idToDisp.has(id)) state.sel.delete(id);
  rebuildSizes();
  $("page-total").textContent = `/ ${d.pageCount}`;
  state.current = clamp(restore ?? (displayOf(keepId) >= 0 ? displayOf(keepId) : oldIndex), 0, d.pageCount - 1);
  // 古い並びで作ったサムネイルを先に片付ける (ページが減ったとき、無くなった番号を参照しないように)
  for (const el of state.thumbs.els.values()) el.remove();
  state.thumbs.els.clear();
  layout();
  const target = state.current;
  state.current = -1;
  viewer.scrollTop = target === 0 ? 0 : d.tops[target] - PAD / 2;
  updateVisible();
  layoutThumbs();
  refreshOutlineNumbers();
  grid.orderChanged();
  if (state.search) startSearch(state.search.query, true);
}

// ---------------------------------------------------------------- ページ表示

function createPage(i) {
  const el = document.createElement("div");
  el.className = "page";
  const no = document.createElement("div");
  no.className = "page-no";
  no.textContent = String(i + 1);
  const hitsEl = document.createElement("div");
  hitsEl.className = "hits";
  el.append(no, hitsEl);
  const p = { el, canvas: null, hitsEl, scale: 0, failed: 0, key: pageKey(i) };
  state.pages.set(i, p);
  placePage(i, p);
  renderHits(i, p);
  content.appendChild(el);
  edit.pageCreated(i, p);
}

function removePage(i, p) {
  if (p.canvas) p.canvas.width = p.canvas.height = 0; // iOS でメモリを確実に返す
  p.el.remove();
  state.pages.delete(i);
}

function targetScale(i) {
  let s = pageZoom(i) * Math.min(window.devicePixelRatio || 1, 3);
  const area = pageW(i) * pageH(i) * s * s;
  if (area > MAX_PAGE_PIXELS) s = Math.sqrt(MAX_PAGE_PIXELS / (pageW(i) * pageH(i)));
  return s;
}

let visRaf = 0;
function scheduleVisible() {
  if (visRaf) return;
  visRaf = requestAnimationFrame(() => {
    visRaf = 0;
    updateVisible();
  });
}

function updateVisible() {
  const d = state.doc;
  if (!d) return;
  const top = viewer.scrollTop;
  const vh = viewer.clientHeight;
  const over = vh * 0.75;
  const first = rowStart(pageAtY(top - over));
  const last = pageAtY(top + vh + over);
  for (const [i, p] of state.pages) if (i < first || i > last) removePage(i, p);
  for (let i = first; i <= last; i++) if (!state.pages.has(i)) createPage(i);

  const cur = rowStart(pageAtY(top + vh * 0.4));
  if (cur !== state.current) {
    state.current = cur;
    if (state.fitMode !== "custom") state.zoom = pageZoom(cur);
    const input = $("page-input");
    if (document.activeElement !== input) input.value = String(cur + 1);
    $("btn-prev").disabled = cur <= 0;
    $("btn-next").disabled = cur + pageStep() > d.pageCount - 1;
    updateThumbCurrent(true);
    updateOutlineCurrent();
    savePositionSoon();
  }
  pump();
}

// ---------------------------------------------------------------- 描画の順番待ち

let settleTimer = 0;

function pickTask() {
  const d = state.doc;
  const now = performance.now();
  let best = null;
  let bestDist = Infinity;
  let waiting = false;
  for (const [i, p] of state.pages) {
    const t = targetScale(i);
    if (p.failed === t) continue;
    if (p.scale && Math.abs(p.scale - t) / t <= 0.02) continue;
    if (p.scale && now < state.zoomSettleAt) {
      waiting = true; // 拡大縮小の途中は、落ち着くまで描き直さない
      continue;
    }
    const dist = Math.abs(i - state.current);
    if (dist < bestDist) {
      bestDist = dist;
      best = { kind: "page", page: i, scale: t, key: pageKey(i) };
    }
  }
  if (waiting) {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(pump, Math.max(20, state.zoomSettleAt - now + 10));
  }
  if (best) return best;

  // ページ一覧を開いている間は、その中のサムネイルを先に描く
  const g = grid.pickTask();
  if (g) return g;

  const th = state.thumbs;
  if (th.cellH && thumbScroll.clientWidth > 0) {
    const center = (thumbScroll.scrollTop + thumbScroll.clientHeight / 2) / th.cellH;
    for (const i of th.els.keys()) {
      if (th.cache.has(pageKey(i)) || th.failed.has(pageKey(i))) continue;
      const dist = Math.abs(i + 0.5 - center);
      if (dist < bestDist) {
        bestDist = dist;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const scale = Math.min(th.boxW / pageW(i), th.boxH / pageH(i)) * dpr;
        best = { kind: "thumb", page: i, scale, key: pageKey(i) };
      }
    }
  }
  return best && d ? best : null;
}

function pump() {
  if (state.rendering || !state.doc) return;
  const task = pickTask();
  if (!task) return;
  state.rendering = true;
  const gen = state.doc.gen;
  const entry = state.doc.order[task.page];
  call("render", { page: entry.id, scale: task.scale, rotate: entry.rot })
    .then(
      (r) => {
        if (state.doc && state.doc.gen === gen) applyRender(task, r);
      },
      () => {
        if (!state.doc || state.doc.gen !== gen) return;
        if (task.kind === "page") {
          const p = state.pages.get(task.page);
          if (p) p.failed = task.scale;
        } else if (task.kind === "grid") grid.renderFailed(task);
        else state.thumbs.failed.add(task.key);
      },
    )
    .finally(() => {
      state.rendering = false;
      pump();
    });
}

function paint(canvas, r) {
  canvas.width = r.width;
  canvas.height = r.height;
  canvas.getContext("2d").putImageData(new ImageData(r.pixels, r.width, r.height), 0, 0);
}

function applyRender(task, r) {
  // 描いている間にページの並びが変わっていたら、その結果は使わない
  if (task.kind === "page") {
    const p = state.pages.get(task.page);
    if (!p || p.key !== task.key) return; // 頼んだ時点と同じページ・同じ向きのままか
    if (!p.canvas) {
      p.canvas = document.createElement("canvas");
      p.el.insertBefore(p.canvas, p.hitsEl);
    }
    paint(p.canvas, r);
    p.scale = task.scale;
    p.el.classList.add("rendered");
    return;
  }
  const th = state.thumbs;
  const canvas = document.createElement("canvas");
  paint(canvas, r);
  if (task.kind === "grid") return grid.applyRender(task, canvas);
  th.cache.set(task.key, canvas);
  if (th.cache.size > THUMB_CACHE_MAX) {
    const shown = new Set([...th.els.keys()].map(pageKey));
    for (const k of th.cache.keys()) {
      if (shown.has(k)) continue;
      th.cache.delete(k);
      if (th.cache.size <= THUMB_CACHE_MAX) break;
    }
  }
  for (const [i, el] of th.els) if (pageKey(i) === task.key) fillThumb(i, el);
}

// ---------------------------------------------------------------- サムネイル

function layoutThumbs() {
  const d = state.doc;
  const th = state.thumbs;
  const paneW = thumbScroll.clientWidth;
  if (!d || paneW === 0) return;
  const boxW = Math.round(Math.min(150, paneW - 48));
  if (boxW !== th.boxW) {
    th.cache.clear(); // 大きさが変わったら描き直す
    th.failed.clear();
  }
  th.boxW = boxW;
  th.boxH = Math.round(boxW * 1.42);
  th.cellH = th.boxH + 8 + 28;
  for (const el of th.els.values()) el.remove();
  th.els.clear();
  thumbContent.style.height = d.pageCount * th.cellH + 8 + "px";
  updateThumbs();
  updateThumbCurrent(true);
}

function fitBox(w, h, boxW, boxH) {
  const k = Math.min(boxW / w, boxH / h);
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

function fillThumb(i, el) {
  const th = state.thumbs;
  const box = el.firstChild;
  box.textContent = "";
  const canvas = th.cache.get(pageKey(i));
  if (canvas) {
    const [w, h] = fitBox(canvas.width, canvas.height, th.boxW, th.boxH);
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    box.appendChild(edit.withOverlays(canvas, i, w, h));
  } else {
    const blank = document.createElement("div");
    blank.className = "thumb-blank";
    const [w, h] = fitBox(pageW(i), pageH(i), th.boxW, th.boxH);
    blank.style.width = w + "px";
    blank.style.height = h + "px";
    box.appendChild(blank);
  }
}

function updateThumbs() {
  const d = state.doc;
  const th = state.thumbs;
  if (!d || !th.cellH || thumbScroll.clientWidth === 0) return;
  const top = thumbScroll.scrollTop;
  const first = Math.max(0, Math.floor(top / th.cellH) - 2);
  const last = Math.min(d.pageCount - 1, Math.ceil((top + thumbScroll.clientHeight) / th.cellH) + 2);
  for (const [i, el] of th.els) {
    if (i < first || i > last) {
      el.remove();
      th.els.delete(i);
    }
  }
  for (let i = first; i <= last; i++) {
    if (th.els.has(i)) continue;
    const el = document.createElement("div");
    el.className = "thumb" + (i === state.current ? " current" : "") + (state.sel.has(pageId(i)) ? " selected" : "");
    if (edit.canEdit) el.draggable = true;
    el.style.top = i * th.cellH + "px";
    el.style.height = th.cellH + "px";
    el.dataset.page = String(i);
    const box = document.createElement("div");
    box.className = "thumb-box";
    box.style.width = th.boxW + "px";
    box.style.height = th.boxH + "px";
    const label = document.createElement("div");
    label.className = "thumb-label";
    label.textContent = String(i + 1);
    el.append(box, label);
    fillThumb(i, el);
    th.els.set(i, el);
    thumbContent.appendChild(el);
  }
  pump();
}

function updateThumbCurrent(reveal) {
  const th = state.thumbs;
  const count = state.doc ? state.doc.order.length : 0;
  for (const [i, el] of th.els) {
    if (i >= count) continue;
    el.classList.toggle("current", i === state.current);
    el.classList.toggle("selected", state.sel.has(pageId(i)));
  }
  if (!reveal || !th.cellH || thumbScroll.clientWidth === 0) return;
  const y = state.current * th.cellH;
  const top = thumbScroll.scrollTop;
  const ch = thumbScroll.clientHeight;
  if (y < top || y + th.cellH > top + ch) {
    thumbScroll.scrollTop = y - ch / 2 + th.cellH / 2;
    updateThumbs();
  }
}

let thumbRaf = 0;
thumbScroll.addEventListener(
  "scroll",
  () => {
    if (thumbRaf) return;
    thumbRaf = requestAnimationFrame(() => {
      thumbRaf = 0;
      updateThumbs();
    });
  },
  { passive: true },
);
thumbContent.addEventListener("click", (e) => {
  const el = e.target.closest(".thumb");
  if (!el) return;
  const i = Number(el.dataset.page);
  if (edit.canEdit && selectByClick(i, e)) return;
  goToPage(i);
  closePanelIfOverlay();
});

/**
 * ページ操作の対象を選ぶ: クリックで 1 枚、Ctrl(⌘)+クリックで追加、Shift+クリックで範囲。
 * 左のサムネイル欄とページ一覧で共通。追加・範囲の選択だったときは true を返す。
 */
function selectByClick(i, e) {
  const id = pageId(i);
  if (e.shiftKey && state.selAnchor != null && displayOf(state.selAnchor) >= 0) {
    const a = displayOf(state.selAnchor);
    state.sel = new Set();
    for (let k = Math.min(a, i); k <= Math.max(a, i); k++) state.sel.add(pageId(k));
  } else if (e.ctrlKey || e.metaKey) {
    if (state.sel.has(id)) state.sel.delete(id);
    else state.sel.add(id);
    state.selAnchor = id;
  } else {
    state.sel = new Set([id]);
    state.selAnchor = id;
  }
  updateThumbCurrent(false);
  edit.selectionChanged();
  grid.selectionChanged();
  return !!(e.shiftKey || e.ctrlKey || e.metaKey);
}

// ---------------------------------------------------------------- しおり

function buildOutline(items, error) {
  const root = $("outline-scroll");
  root.textContent = "";
  state.outlineRows = [];
  if (!items.length) {
    const div = document.createElement("div");
    div.className = "ol-empty";
    div.textContent = error ? "しおりを読み取れませんでした。" : "この PDF にはしおりがありません。";
    root.appendChild(div);
    return;
  }
  const build = (list, parent, depth) => {
    for (const it of list) {
      const row = document.createElement("div");
      row.className = "ol-row";
      row.style.paddingLeft = depth * 14 + "px";
      const toggle = document.createElement("button");
      toggle.className = "ol-toggle" + (it.down.length ? "" : " leaf");
      toggle.type = "button";
      const btn = document.createElement("button");
      btn.className = "ol-item";
      btn.type = "button";
      const title = document.createElement("span");
      title.className = "ol-title";
      title.textContent = it.title;
      const pg = document.createElement("span");
      pg.className = "ol-page";
      pg.textContent = it.page >= 0 ? String(it.page + 1) : "";
      btn.append(title, pg);
      row.append(toggle, btn);
      parent.appendChild(row);
      if (it.page >= 0) {
        btn.addEventListener("click", () => {
          const i = displayOf(it.page);
          if (i < 0) return toast("このしおりのページは削除されています。");
          goToPage(i);
          closePanelIfOverlay();
        });
        state.outlineRows.push({ row, page: it.page, pg });
      }
      if (it.down.length) {
        const kids = document.createElement("div");
        kids.className = "ol-children" + (it.open ? "" : " collapsed");
        toggle.textContent = it.open ? "▼" : "▶";
        toggle.setAttribute("aria-label", "下位のしおりを開閉");
        toggle.addEventListener("click", () => {
          const collapsed = kids.classList.toggle("collapsed");
          toggle.textContent = collapsed ? "▶" : "▼";
        });
        parent.appendChild(kids);
        build(it.down, kids, depth + 1);
      }
    }
  };
  build(items, root, 0);
  updateOutlineCurrent();
}

/** ページの並びが変わったとき、しおりのページ番号を付け直す (削除されたページは薄く表示)。 */
function refreshOutlineNumbers() {
  for (const r of state.outlineRows) {
    const i = displayOf(r.page);
    r.pg.textContent = i >= 0 ? String(i + 1) : "削除";
    r.row.classList.toggle("gone", i < 0);
  }
  outlineCurrentRow?.classList.remove("current");
  outlineCurrentRow = null;
  updateOutlineCurrent();
}

let outlineCurrentRow = null;
function updateOutlineCurrent() {
  let best = null;
  let bestAt = -1;
  for (const r of state.outlineRows) {
    const at = displayOf(r.page);
    if (at >= 0 && at <= state.current && at > bestAt) {
      best = r;
      bestAt = at;
    }
  }
  const row = best ? best.row : null;
  if (row === outlineCurrentRow) return;
  outlineCurrentRow?.classList.remove("current");
  row?.classList.add("current");
  outlineCurrentRow = row;
  if (row && state.tab === "outline" && row.offsetParent) {
    const sc = $("outline-scroll");
    const rt = row.offsetTop - sc.offsetTop;
    if (rt < sc.scrollTop || rt + row.offsetHeight > sc.scrollTop + sc.clientHeight) {
      sc.scrollTop = rt - sc.clientHeight / 2;
    }
  }
}

// ---------------------------------------------------------------- 検索

let searchSeq = 0;

function startSearch(query, quiet = false) {
  query = query.trim();
  const results = $("search-results");
  results.textContent = "";
  call("cancelSearch").catch(() => {});
  const old = state.search;
  state.search = null;
  if (old) for (const [i, p] of state.pages) renderHits(i, p);
  $("btn-hit-prev").disabled = true;
  $("btn-hit-next").disabled = true;
  if (!state.doc || !query) {
    $("search-status").textContent = "";
    return;
  }
  state.search = { id: ++searchSeq, query, hits: new Map(), list: [], cur: -1, done: false, rows: new Map(), quiet };
  $("search-status").textContent = "検索中…";
  call("search", { id: state.search.id, query }).catch((e) => toast("検索できませんでした: " + e.message));
}

function onSearchResults(m) {
  const s = state.search;
  if (!s || m.id !== s.id) return;
  const results = $("search-results");
  for (const found of m.results) {
    // worker は元の PDF のページ番号・回転前の座標で返すので、いまの並びと回転に直す
    const at = displayOf(found.page);
    if (at < 0) continue; // 削除したページ
    const e = state.doc.order[at];
    const W = state.doc.srcSizes[e.id * 2];
    const H = state.doc.srcSizes[e.id * 2 + 1];
    const r = { page: at, hits: found.hits.map((g) => g.map((rc) => rotateRect(rc, e.rot, W, H))) };
    s.hits.set(r.page, r.hits);
    // 並べ替えた文書では届く順と画面の順が違うので、画面の順に保つ
    const curHit = s.cur >= 0 ? s.list[s.cur] : null;
    r.hits.forEach((_, k) => s.list.push({ page: r.page, k }));
    s.list.sort((x, y) => x.page - y.page || x.k - y.k);
    if (curHit) s.cur = s.list.indexOf(curHit);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "sr-row";
    const a = document.createElement("span");
    a.textContent = `${r.page + 1} ページ`;
    const b = document.createElement("span");
    b.className = "sr-count";
    b.textContent = `${r.hits.length} 件`;
    row.append(a, b);
    row.dataset.page = String(r.page);
    row.addEventListener("click", () => {
      gotoHit(s.list.findIndex((h) => h.page === r.page));
      closePanelIfOverlay();
    });
    const after = [...results.children].find((el) => Number(el.dataset.page) > r.page);
    results.insertBefore(row, after || null);
    s.rows.set(r.page, row);
    const p = state.pages.get(r.page);
    if (p) renderHits(r.page, p);
  }
  s.done = m.done;
  if (s.done && !s.list.length) {
    const div = document.createElement("div");
    div.className = "sr-empty";
    div.textContent = "一致する箇所はありません。スキャンしただけの PDF(文字情報なし)は検索できません。";
    results.appendChild(div);
  }
  // quiet = ページ操作に伴う検索のやり直し。表示位置は動かさない
  if (s.done && s.list.length && s.cur < 0 && !s.quiet) {
    let k = s.list.findIndex((h) => h.page >= state.current);
    if (k < 0) k = 0;
    gotoHit(k);
  }
  updateSearchStatus(m);
}

function updateSearchStatus(m) {
  const s = state.search;
  if (!s) return;
  let text = s.cur >= 0 ? `${s.cur + 1} / ${s.list.length} 件` : `${s.list.length} 件`;
  if (!s.done && m) text += `(検索中 ${m.scanned}/${m.total} ページ)`;
  $("search-status").textContent = text;
  $("btn-hit-prev").disabled = $("btn-hit-next").disabled = s.list.length === 0;
}

function gotoHit(k) {
  const s = state.search;
  const d = state.doc;
  if (!s || !d || !s.list.length) return;
  k = ((k % s.list.length) + s.list.length) % s.list.length;
  const prev = s.cur >= 0 ? s.list[s.cur] : null;
  s.cur = k;
  const h = s.list[k];
  const rect = s.hits.get(h.page)[h.k][0];
  const z = pageZoom(h.page);
  viewer.scrollTop = Math.max(0, d.tops[h.page] + rect[1] * z - viewer.clientHeight * 0.3);
  const x = pageLeft(h.page) + rect[0] * z;
  if (x < viewer.scrollLeft || x + rect[2] * z > viewer.scrollLeft + viewer.clientWidth) {
    viewer.scrollLeft = Math.max(0, x - viewer.clientWidth * 0.3);
  }
  updateVisible();
  for (const pg of new Set([prev?.page, h.page])) {
    const p = pg == null ? null : state.pages.get(pg);
    if (p) renderHits(pg, p);
  }
  if (prev) s.rows.get(prev.page)?.classList.remove("current");
  const row = s.rows.get(h.page);
  if (row) {
    row.classList.add("current");
    row.scrollIntoView({ block: "nearest" });
  }
  updateSearchStatus(null);
}

function renderHits(i, p) {
  p.hitsEl.textContent = "";
  const s = state.search;
  const groups = s?.hits.get(i);
  if (!groups) return;
  const w = pageW(i);
  const h = pageH(i);
  const cur = s.cur >= 0 ? s.list[s.cur] : null;
  groups.forEach((group, k) => {
    for (const r of group) {
      const div = document.createElement("div");
      div.className = "hit" + (cur && cur.page === i && cur.k === k ? " current" : "");
      div.style.left = (r[0] / w) * 100 + "%";
      div.style.top = (r[1] / h) * 100 + "%";
      div.style.width = (r[2] / w) * 100 + "%";
      div.style.height = (r[3] / h) * 100 + "%";
      p.hitsEl.appendChild(div);
    }
  });
}

// ---------------------------------------------------------------- パネル

function setPanelOpen(open) {
  document.body.classList.toggle("panel-open", open);
  $("backdrop").hidden = !(open && narrowQuery.matches);
  $("btn-panel").classList.toggle("active", open);
  if (!narrowQuery.matches) {
    try {
      localStorage.setItem("kpdf3web.panel", open ? "1" : "0");
    } catch {
      /* ignore */
    }
  }
  if (open) {
    layoutThumbs();
    updateOutlineCurrent();
  }
}

function closePanelIfOverlay() {
  if (narrowQuery.matches) setPanelOpen(false);
}

function setTab(name, remember = false) {
  state.tab = name;
  for (const b of document.querySelectorAll(".panel-tab")) b.classList.toggle("active", b.dataset.tab === name);
  for (const p of document.querySelectorAll(".pane")) p.hidden = p.dataset.pane !== name;
  if (remember && name !== "search") {
    try {
      localStorage.setItem("kpdf3web.tab", name);
    } catch {
      /* ignore */
    }
  }
  if (name === "thumbs") layoutThumbs();
  if (name === "outline") {
    outlineCurrentRow?.classList.remove("current");
    outlineCurrentRow = null;
    updateOutlineCurrent();
  }
}

function openSearch() {
  if (!state.doc) return;
  setPanelOpen(true);
  setTab("search");
  const input = $("search-input");
  input.focus();
  input.select();
}

// ---------------------------------------------------------------- 操作の受け付け

$("btn-panel").addEventListener("click", () => setPanelOpen(!document.body.classList.contains("panel-open")));
$("backdrop").addEventListener("click", () => setPanelOpen(false));
for (const b of document.querySelectorAll(".panel-tab")) b.addEventListener("click", () => setTab(b.dataset.tab, true));
narrowQuery.addEventListener("change", () => {
  setPanelOpen(!narrowQuery.matches && localStorage.getItem("kpdf3web.panel") !== "0");
});

const fileInput = $("file-input");
const pickFile = () => {
  fileInput.value = "";
  fileInput.click();
};
$("btn-open").addEventListener("click", pickFile);
$("btn-open-big").addEventListener("click", pickFile);
fileInput.addEventListener("change", () => openFiles(fileInput.files));

$("btn-prev").addEventListener("click", () => goToPage(state.current - pageStep()));
$("btn-next").addEventListener("click", () => goToPage(state.current + pageStep()));
$("btn-zoom-in").addEventListener("click", () => setZoom(state.zoom * 1.25));
$("btn-zoom-out").addEventListener("click", () => setZoom(state.zoom / 1.25));
$("btn-fit").addEventListener("click", () => applyFit(state.fitMode === "width" ? "page" : "width"));
$("btn-search").addEventListener("click", openSearch);

const pageInput = $("page-input");
pageInput.addEventListener("focus", () => pageInput.select());
pageInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") pageInput.blur();
});
const commitPageInput = () => {
  // 全角数字で入力されても受け付ける
  const text = pageInput.value.replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const n = parseInt(text, 10);
  if (state.doc && Number.isFinite(n) && n - 1 !== state.current) goToPage(n - 1);
  pageInput.value = state.doc ? String(state.current + 1) : "";
};
pageInput.addEventListener("change", commitPageInput);
pageInput.addEventListener("blur", commitPageInput);

$("search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("search-input").value;
  if (state.search && state.search.query === q.trim() && state.search.list.length) gotoHit(state.search.cur + 1);
  else startSearch(q);
});
$("search-input").addEventListener("input", (e) => {
  if (!e.target.value) startSearch("");
});
$("btn-hit-prev").addEventListener("click", () => gotoHit((state.search?.cur ?? 0) - 1));
$("btn-hit-next").addEventListener("click", () => gotoHit((state.search?.cur ?? -1) + 1));

viewer.addEventListener("scroll", scheduleVisible, { passive: true });
new ResizeObserver(onViewerResize).observe(viewer);

// Ctrl + ホイール / トラックパッドのピンチ
viewer.addEventListener(
  "wheel",
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || !state.doc) return;
    e.preventDefault();
    const dy = clamp(e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY, -100, 100);
    setZoom(state.zoom * Math.exp(-dy * 0.0022), e.clientX, e.clientY);
  },
  { passive: false },
);

// 指 2 本のピンチ。動かしている間は拡大表示だけ行い、指を離したときに描き直す。
let pinch = null;
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

viewer.addEventListener(
  "touchstart",
  (e) => {
    if (!state.doc) return;
    if (e.touches.length === 2) {
      e.preventDefault();
      const rect = viewer.getBoundingClientRect();
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      pinch = { start: touchDist(e.touches), ratio: 1, cx, cy };
      content.style.transformOrigin = `${viewer.scrollLeft + cx - rect.left}px ${viewer.scrollTop + cy - rect.top}px`;
      tap = null;
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      // 惰性で流れているスクロールを止めるためのタップは、帯の出し入れに数えない
      tapStart = { x: t.clientX, y: t.clientY, time: performance.now(), scrolling: performance.now() - lastScrollAt < 200 };
    }
  },
  { passive: false },
);
viewer.addEventListener(
  "touchmove",
  (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const want = (touchDist(e.touches) / pinch.start) * state.zoom;
    pinch.ratio = clampZoom(want) / state.zoom;
    content.style.transform = `scale(${pinch.ratio})`;
  },
  { passive: false },
);
const endPinch = (e) => {
  if (pinch && e.touches.length < 2) {
    const p = pinch;
    pinch = null;
    content.style.transform = "";
    content.style.transformOrigin = "";
    if (Math.abs(p.ratio - 1) > 0.01) {
      setZoom(state.zoom * p.ratio, p.cx, p.cy);
      state.zoomSettleAt = 0;
      pump();
    }
    tapStart = null;
    return;
  }
  // ダブルタップ: 幅に合わせる ⇔ 2 倍に拡大
  if (e.type === "touchend" && tapStart && e.touches.length === 0 && state.doc) {
    const t = e.changedTouches[0];
    const now = performance.now();
    const still = Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) < 12 && now - tapStart.time < 300;
    clearTimeout(barsTimer);
    if (still && tap && now - tap.time < 350 && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) < 40) {
      e.preventDefault();
      tap = null;
      if (state.fitMode === "custom") applyFit("width");
      else setZoom(state.zoom * 2, t.clientX, t.clientY);
    } else {
      tap = still ? { x: t.clientX, y: t.clientY, time: now } : null;
      // 1 回だけのタップ: 上の帯 (ツールバーとタブ) を消す / 出す。タブレットのみ。
      // ダブルタップ (拡大) と区別するため、2 回目が来ないのを少し待ってから切り替える
      if (tap && COARSE && !tapStart.scrolling && e.target.closest?.("#content")) {
        barsTimer = setTimeout(() => setBarsHidden(!document.body.classList.contains("bars-hidden")), 360);
      }
    }
    tapStart = null;
  }
};
let tap = null;
let tapStart = null;
let barsTimer = 0;
let lastScrollAt = 0;
viewer.addEventListener("scroll", () => (lastScrollAt = performance.now()), { passive: true });

/** 上の帯を消す / 出す。表示が広がった (狭まった) 分だけ送りを直して、ページが動いて見えないようにする。 */
function setBarsHidden(hidden) {
  if (document.body.classList.contains("bars-hidden") === hidden) return;
  const before = viewer.getBoundingClientRect().top;
  document.body.classList.toggle("bars-hidden", hidden);
  viewer.scrollTop += viewer.getBoundingClientRect().top - before;
}
viewer.addEventListener("touchend", endPinch, { passive: false });
viewer.addEventListener("touchcancel", endPinch, { passive: false });

// Safari: ページ全体が拡大されるのを防ぐ。Mac のトラックパッドではこれで拡大縮小する。
let gestureBase = 0;
const isTouchDevice = "ontouchstart" in window;
document.addEventListener("gesturestart", (e) => {
  e.preventDefault();
  gestureBase = state.zoom;
});
document.addEventListener("gesturechange", (e) => {
  e.preventDefault();
  if (!isTouchDevice && state.doc && gestureBase) setZoom(gestureBase * e.scale, e.clientX, e.clientY);
});
document.addEventListener("gestureend", (e) => e.preventDefault());

// キーボード
document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const key = (e.key || "").toLowerCase();
  // 案内やパスワードの画面が出ている間は、後ろの文書を動かさない
  if (document.querySelector("dialog[open]")) return;
  if (mod && key === "o") {
    e.preventDefault();
    pickFile();
    return;
  }
  if (!state.doc) return;
  if (mod && key === "f") {
    e.preventDefault();
    openSearch();
    return;
  }
  if (mod && (key === "+" || key === "=" || key === ";")) {
    e.preventDefault();
    setZoom(state.zoom * 1.25);
    return;
  }
  if (mod && key === "-") {
    e.preventDefault();
    setZoom(state.zoom / 1.25);
    return;
  }
  if (mod && key === "0") {
    e.preventDefault();
    applyFit("width");
    return;
  }
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || $("password-dialog").open) return;
  if (grid.isOpen()) {
    // 一覧を開いている間は、表示側のキー操作 (ページ送りなど) を止める
    if (key === "escape") grid.setOpen(false);
    return;
  }
  if (key === "escape" && narrowQuery.matches) setPanelOpen(false);
  else if (key === "arrowleft") goToPage(state.current - pageStep());
  else if (key === "arrowright") goToPage(state.current + pageStep());
  else if (key === "home") goToPage(0);
  else if (key === "end") goToPage(state.doc.pageCount - 1);
  else if (document.activeElement !== viewer && ["arrowup", "arrowdown", "pageup", "pagedown", " "].includes(key)) {
    viewer.focus({ preventScroll: true }); // 次のキーから表示部がスクロールする
  }
});

// ドラッグ & ドロップ
let dragDepth = 0;
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  $("drop-overlay").hidden = false;
});
window.addEventListener("dragover", (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("drop-overlay").hidden = true;
});
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("drop-overlay").hidden = true;
  if (document.querySelector("dialog[open]")) return;
  openFiles(e.dataTransfer.files); // 複数まとめて放したら、それぞれ別のタブで開く
});

// アプリとして入れた場合に、PDF を「このアプリで開く」から受け取る (Chrome / Edge)
if ("launchQueue" in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (params.files?.length) openFiles(await Promise.all(params.files.map((h) => h.getFile())));
  });
}

// ---------------------------------------------------------------- ほかの端末で開く (アドレスの配布)
//
// アドレスを手で打たずに済むよう、QR コード・コピー・端末の共有機能を出す。
// QR コードはこの端末の中で作る (外部のサービスには何も送らない)。

let qrLoading = null;
function loadQrLib() {
  qrLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/qrcode/qrcode.js";
    s.onload = () => (window.qrcode ? resolve(window.qrcode) : reject(new Error("QR コードの部品を読み込めませんでした")));
    s.onerror = () => reject(new Error("QR コードの部品を読み込めませんでした"));
    document.head.appendChild(s);
  });
  return qrLoading;
}

/** このアプリのアドレス (開いている PDF や検索語などは含めない)。 */
function appUrl() {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  u.pathname = u.pathname.replace(/index\.html$/, "");
  return u.href;
}

async function openShare() {
  const url = appUrl();
  $("share-url").value = url;
  $("share-send").hidden = !navigator.share;
  $("share-copy").textContent = "コピー";
  $("share-dialog").showModal();
  try {
    const make = await loadQrLib();
    const qr = make(0, "M"); // 大きさは自動、誤り訂正は中くらい
    qr.addData(url);
    qr.make();
    const n = qr.getModuleCount();
    const cell = 6;
    const margin = 4 * cell; // 読み取りに必要な白い余白
    const canvas = $("share-qr");
    canvas.width = canvas.height = n * cell + margin * 2;
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = "#000";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect(margin + c * cell, margin + r * cell, cell, cell);
    }
  } catch (e) {
    toast(e.message);
  }
}

$("btn-share").addEventListener("click", openShare);
$("share-close").addEventListener("click", () => $("share-dialog").close());
$("share-url").addEventListener("focus", (e) => e.target.select());
$("share-copy").addEventListener("click", async () => {
  const input = $("share-url");
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand("copy");
  }
  $("share-copy").textContent = "コピーしました";
});
$("share-send").addEventListener("click", () => {
  navigator.share({ title: "K-PDF3 Web", url: $("share-url").value }).catch(() => {});
});

// ---------------------------------------------------------------- 起動

// 書き込みが変わったら、サムネイルと一覧に重ねている分を描き直す
function refreshThumbOverlays() {
  for (const [i, el] of state.thumbs.els) fillThumb(i, el);
  grid.overlaysChanged();
}

edit.init({ refreshThumbOverlays, state, pageZoom, pageW, pageH, call, toast, setBusy, setDirty, openFile: reopenActive, pageId, displayOf, getOrder, setOrder, goToPage, updateThumbCurrent, addSource });
grid.init({ state, pageW, pageH, pageId, pageKey, displayOf, goToPage, pump, toast, selectByClick });
applySpread();
setTab(localStorage.getItem("kpdf3web.tab") === "outline" ? "outline" : "thumbs");
setPanelOpen(!narrowQuery.matches && localStorage.getItem("kpdf3web.panel") !== "0");

workerReady.catch((e) => toast("PDF エンジンを読み込めませんでした: " + e.message, 15000));

// 同じ場所に置いた PDF を ?src= で開く (動作確認用)。&page= &tab= &q= も指定できる。
{
  const q = new URLSearchParams(location.search);
  const src = q.get("src");
  if (src) {
    const url = new URL(src, location.href);
    if (url.origin === location.origin) {
      setBusy(true, "開いています…");
      fetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.blob();
        })
        .then(async (blob) => {
          const name = decodeURIComponent(url.pathname.split("/").pop() || "PDF");
          const page = parseInt(q.get("page") || "", 10);
          const tab = q.get("tab");
          setBusy(false); // 取得は済んだ。ここからは通常の「開く」と同じ
          await openFile(new File([blob], name, { type: "application/pdf", lastModified: 0 }), {
            page: Number.isFinite(page) ? page - 1 : undefined,
            tab,
          });
          if (tab && state.doc) {
            setPanelOpen(true);
            setTab(tab);
          }
          if (q.get("q") && state.doc) {
            $("search-input").value = q.get("q");
            startSearch(q.get("q"));
          }
        })
        .catch((e) => {
          setBusy(false);
          toast("PDF を読み込めませんでした: " + e.message);
        });
    }
  }
}

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
