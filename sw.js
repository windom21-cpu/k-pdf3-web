// K-PDF3 Web — service worker。
// 一度開けばオフラインでも起動できるように、アプリ本体を端末に保存する。
//   - アプリ本体 (HTML / CSS / JS): 通信できれば常に最新を取り、できなければ保存分を使う
//   - mupdf (約 10MB、版ごとに不変): 保存分を優先する
// 利用者が開いた PDF は保存しない。

const SHELL_CACHE = "kpdf3web-shell-v28";
const VENDOR_CACHE = "kpdf3web-mupdf-1.27.0";
const SHELL = [
  "./",
  "index.html",
  "css/app.css",
  "js/app.js",
  "js/edit.js",
  "js/grid.js",
  "vendor/qrcode/qrcode.js",
  "js/pdf-worker.js",
  "manifest.webmanifest",
  "vendor/fonts/CrashNumberingSerif.ttf",
  "icons/favicon-32.png",
  "icons/favicon-180.png",
  "icons/favicon-192.png",
  "icons/favicon-512.png",
];
const VENDOR = ["vendor/mupdf/mupdf.js", "vendor/mupdf/mupdf-wasm.js", "vendor/mupdf/mupdf-wasm.wasm"];

const abs = (p) => new URL(p, self.registration.scope).href;
const SHELL_URLS = new Set(SHELL.map(abs));
const VENDOR_URLS = new Set(VENDOR.map(abs));

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      // ブラウザの一時保存 (10 分間有効) を通さずに取り直す。通すと、新しい画面に古い見た目が混ざることがある
      await (await caches.open(SHELL_CACHE)).addAll(SHELL.map((p) => new Request(p, { cache: "reload" })));
      const vendor = await caches.open(VENDOR_CACHE);
      for (const path of VENDOR) {
        if (!(await vendor.match(abs(path)))) await vendor.add(path);
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("kpdf3web-") && key !== SHELL_CACHE && key !== VENDOR_CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  url.search = "";
  url.hash = "";
  const key = url.href;

  if (VENDOR_URLS.has(key)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(VENDOR_CACHE);
        const hit = await cache.match(key);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(key, res.clone());
        return res;
      })(),
    );
    return;
  }

  if (SHELL_URLS.has(key)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const res = await fetch(req, { cache: "no-cache" });
          if (res.ok) {
            cache.put(key, res.clone());
            return res;
          }
          // 配信側の一時的な不調 (404 / 5xx) のときは、手元の写しがあればそれを使う
          return (await cache.match(key)) || res;
        } catch (e) {
          const hit = await cache.match(key);
          if (hit) return hit;
          throw e;
        }
      })(),
    );
  }
});
