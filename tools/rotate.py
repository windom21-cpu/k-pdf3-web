"""図形・吹き出しと回転の組み合わせの確認。

ページの種類 (縦 / 横長 / もともと回転つき / 原点がずれている / 表示範囲が切り取られている) ごとに、
  A: 描いてから 90°・180°・270° 回す
  B: 先に回してから描き、さらに 90° 回す
を行い、「保存前の画面」と「保存した PDF を開き直した画面」で、赤い線の位置が一致するかを画素で比べる。

使い方: python tools/rotate.py   (smoke.py と同じ。終了コード 0 = すべて OK)
"""
import json, os, subprocess, sys, time

import smoke
from smoke import BASE, TMP, check

GRID = 8

STATS = r"""
(async (withOv) => {
  const cur = Number(document.getElementById('page-input').value) - 1;
  const el = [...document.querySelectorAll('.page.rendered')].find((e) => e.querySelector('.page-no')?.textContent === String(cur + 1));
  if (!el) return null;
  const pc = el.querySelector('canvas');
  const pr = el.getBoundingClientRect();
  const k = pc.width / pr.width;
  const c = document.createElement('canvas');
  c.width = pc.width; c.height = pc.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(pc, 0, 0);
  if (withOv) for (const cv of el.querySelectorAll('.ov canvas')) {
    const r = cv.getBoundingClientRect();
    g.drawImage(cv, (r.left - pr.left) * k, (r.top - pr.top) * k, r.width * k, r.height * k);
  }
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const N = %d;
  const mask = new Uint8Array(c.width * c.height);
  const cells = new Array(N * N).fill(0);
  let total = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    const i = (y * c.width + x) * 4;
    if (d[i] - d[i + 1] > 50 && d[i] - d[i + 2] > 50) { // 赤みのある画素 (細い線は薄い赤になるので、それも拾う)
      total++;
      mask[y * c.width + x] = 1;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      cells[Math.min(N - 1, Math.floor(y * N / c.height)) * N + Math.min(N - 1, Math.floor(x * N / c.width))]++;
    }
  }
  // 保存前 (withOv) の赤い画素を覚えておき、保存後と 1 画素ずつ突き合わせる。
  // 相手側の 3px 以内に赤が無い画素の割合 (miss) が、ずれ・欠け・余分の量になる
  let miss = null;
  const A = window.__maskA;
  if (withOv) window.__maskA = { w: c.width, h: c.height, mask, total };
  else if (A && A.w === c.width && A.h === c.height) {
    const R = 3;
    const lone = (p, q) => {
      let n = 0;
      for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
        if (!p[y * c.width + x]) continue;
        let hit = false;
        for (let dy = -R; dy <= R && !hit; dy++) for (let dx = -R; dx <= R; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < c.width && yy < c.height && q[yy * c.width + xx]) { hit = true; break; }
        }
        if (!hit) n++;
      }
      return n;
    };
    miss = (lone(A.mask, mask) + lone(mask, A.mask)) / Math.max(1, A.total + total);
  }
  return JSON.stringify({ w: c.width, h: c.height, total, cells, box: [x0, y0, x1, y1], miss });
})(%s)
""" % (GRID, "%s")


def run(c):
    c.start()
    c.size(1280, 860)
    c.call("Emulation.setFocusEmulationEnabled", enabled=True)

    def mouse(t, x, y, **k):
        c.call("Input.dispatchMouseEvent", type=t, x=x, y=y, **k)

    def drag(x1, y1, x2, y2):
        mouse("mouseMoved", x1, y1)
        mouse("mousePressed", x1, y1, button="left", clickCount=1)
        for i in range(1, 6):
            mouse("mouseMoved", x1 + (x2 - x1) * i / 5, y1 + (y2 - y1) * i / 5, button="left")
        mouse("mouseReleased", x2, y2, button="left", clickCount=1)

    def esc():
        c.call("Input.dispatchKeyEvent", type="keyDown", key="Escape", code="Escape", windowsVirtualKeyCode=27)
        time.sleep(0.12)

    def goto(n):
        c.ev("(()=>{const i=document.getElementById('page-input'); i.value='%d'; i.dispatchEvent(new Event('change'));})()" % n)
        time.sleep(0.8)

    def rect():
        return json.loads(c.ev("(()=>{const cur=document.getElementById('page-input').value; const el=[...document.querySelectorAll('.page')].find(e=>e.querySelector('.page-no')?.textContent===cur); const b=el.getBoundingClientRect(); return JSON.stringify([b.left,b.top,b.width,b.height])})()"))

    def rotate(deg):
        for _ in range(deg // 90):
            c.ev("document.getElementById('op-rot-right').click()")
            time.sleep(0.7)

    def draw():
        x, y, w, h = rect()
        h = min(h, 780 - y)  # 幅表示ではページが画面より長いので、見えている範囲に描く
        P = lambda fx, fy: (x + w * fx, y + h * fy)
        def shape(kind, a, b):
            c.ev("document.getElementById('btn-shape').click()")
            c.ev("document.querySelector('.shape-item[data-shape=%s]').click()" % kind)
            time.sleep(0.15)
            drag(*P(*a), *P(*b))
            esc(); esc()
        shape("arrow", (0.2, 0.2), (0.5, 0.3))
        shape("rect", (0.55, 0.15), (0.85, 0.3))
        shape("ellipse", (0.15, 0.45), (0.4, 0.6))
        shape("line", (0.5, 0.5), (0.8, 0.7))
        c.ev("document.getElementById('btn-callout').click()")
        time.sleep(0.15)
        drag(*P(0.3, 0.75), *P(0.55, 0.85))
        time.sleep(0.25)
        c.call("Input.insertText", text="AB\nC")
        esc(); esc()
        return c.ev("document.querySelectorAll('.ov').length")

    def stats(with_ov):
        for _ in range(20):
            s = c.ev(STATS % ("true" if with_ov else "false"))
            if s:
                return json.loads(s)
            time.sleep(0.3)
        return None

    def compare(a, b):
        if not a or not b or not a["total"] or not b["total"]:
            return False, "赤い線が見つからない %s / %s" % (a and a["total"], b and b["total"])
        if (a["w"], a["h"]) != (b["w"], b["h"]) or b["miss"] is None:
            return False, "ページの大きさが違う %sx%s / %sx%s" % (a["w"], a["h"], b["w"], b["h"])
        k = 1
        ratio = b["total"] / a["total"]
        diff = max(abs(p / a["total"] - q / b["total"]) for p, q in zip(a["cells"], b["cells"]))
        # 枠 (赤い線全体を囲む四角) のずれ。画面と mupdf で線のにじみ方が違うので、2px までは同じとみなす
        off = max(abs(p - q * k) for p, q in zip(a["box"], b["box"]))
        return (b["miss"] < 0.02 and off <= 3), "食い違う画素 %.1f%% / 枠のずれ %.1fpx" % (b["miss"] * 100, off)

    def norm(st):
        x0, y0, x1, y1 = st["box"]
        return {"box": [x0 / st["w"], y0 / st["h"], (x1 + 1) / st["w"], (y1 + 1) / st["h"]], "cells": [v / st["total"] for v in st["cells"]]}

    def turned(n, deg):
        """紙を時計回りに deg 度回したら、赤い線はどこに来るはずか。"""
        box, cells = n["box"], n["cells"]
        for _ in range(deg // 90):
            x0, y0, x1, y1 = box
            box = [1 - y1, x0, 1 - y0, x1]
            new = [0] * (GRID * GRID)
            for r in range(GRID):
                for col in range(GRID):
                    new[col * GRID + (GRID - 1 - r)] = cells[r * GRID + col]
            cells = new
        return {"box": box, "cells": cells}

    def same_place(expect, got):
        off = max(abs(p - q) for p, q in zip(expect["box"], got["box"]))
        diff = max(abs(p - q) for p, q in zip(expect["cells"], got["cells"]))
        return (off < 0.008 and diff < 0.05), "枠のずれ %.2f%% / 配置の差 %.3f" % (off * 100, diff)

    case_no = [0]

    only = os.environ.get("ROT_ONLY")  # 調べたい番号だけ回す (例: ROT_ONLY=3)。画面の写真と数値も残す

    def case(label, src, page, before, after):
        case_no[0] += 1
        if only and str(case_no[0]) not in only.split(","):
            return
        name = "rot_%02d.pdf" % case_no[0]
        data = open(os.path.join(TMP, src), "rb").read()
        open(os.path.join(TMP, name), "wb").write(data)
        c.go(BASE + "index.html?src=tools/.tmp/%s&tab=thumbs&case=%d" % (name, case_no[0]))
        c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
        time.sleep(0.8)
        if c.ev("document.getElementById('btn-fit').textContent") != "幅":
            c.ev("document.getElementById('btn-fit').click()")
            time.sleep(0.6)
        goto(page)
        rotate(before)
        n = draw()
        a0 = stats(True)
        rotate(after)
        time.sleep(0.6)
        a = stats(True)
        if after and a0 and a and a0["total"] and a["total"]:
            ok0, detail0 = same_place(turned(norm(a0), after), norm(a))
            check("%s: 先に %d° → 描く → %d° 回すと、紙と一緒に回る" % (label, before, after), ok0, detail0)
        if only:
            c.shot(os.path.join(TMP, "rot_%02d_a.png" % case_no[0]))
        c.ev("window.showSaveFilePicker = undefined; window.queryLocalFonts = undefined; window.__blobs=[]; const o=URL.createObjectURL; URL.createObjectURL=(b)=>{window.__blobs.push(b); return o.call(URL,b)}; HTMLAnchorElement.prototype.click=function(){}; 1")
        c.ev("document.getElementById('btn-save').click()")
        c.wait("window.__blobs.length>0", 60)
        time.sleep(0.3)
        c.ev("(()=>{const f=new File([window.__blobs[0]], 'saved_%s', {type:'application/pdf'}); const dt=new DataTransfer(); dt.items.add(f); const i=document.getElementById('file-input'); i.files=dt.files; i.dispatchEvent(new Event('change'));})()" % name)
        c.wait("document.querySelectorAll('.doc-tab').length==2", 30)
        time.sleep(1.0)
        if c.ev("document.getElementById('btn-fit').textContent") != "幅":
            c.ev("document.getElementById('btn-fit').click()")
            time.sleep(0.6)
        goto(page)
        time.sleep(0.5)
        b = stats(False)
        ok, detail = compare(a, b)
        if only:
            c.shot(os.path.join(TMP, "rot_%02d_b.png" % case_no[0]))
            print("   a", a["w"], a["h"], a["total"], a["box"], "\n   b", b["w"], b["h"], b["total"], b["box"], b["miss"])
        check("%s: 先に %d° → 描く → %d° 回す" % (label, before, after), ok and n == 5, "%s (書き込み %s 個)" % (detail, n))
        probs = [x for x in c.problems() if "xref" not in x and "repair" not in x]  # (CropBox の試験用 PDF は、わざと位置の表がずれている)
        if probs:
            check("%s: ブラウザのエラーなし" % label, False, probs[:2])

    mk = os.path.join(smoke.HERE, "mkpdf.py")
    subprocess.check_call([sys.executable, mk, "13", os.path.join(TMP, "rot13.pdf")])
    base = open(os.path.join(TMP, "rot13.pdf"), "rb").read()
    # 原点がずれたページ / 表示範囲 (CropBox) を切り取ったページ。どちらも 1 ページ目だけ書き換える
    # (CropBox の方は位置の表がずれるが、mupdf が読み直して開く)
    open(os.path.join(TMP, "rot_origin.pdf"), "wb").write(base.replace(b"/MediaBox [0 0 595 842]", b"/MediaBox [9 9 595 842]", 1))
    open(os.path.join(TMP, "rot_crop.pdf"), "wb").write(base.replace(b"/MediaBox [0 0 595 842]", b"/MediaBox [0 0 595 842] /CropBox [30 50 560 800]", 1))

    kinds = [("縦のページ", "rot13.pdf", 1), ("横長のページ", "rot13.pdf", 4), ("もともと回転つきのページ", "rot13.pdf", 9),
             ("原点がずれたページ", "rot_origin.pdf", 1), ("表示範囲を切り取ったページ", "rot_crop.pdf", 1)]
    for label, src, page in kinds:
        for deg in (0, 90, 180, 270):
            case(label, src, page, 0, deg)
        for deg in (90, 180, 270):
            case(label, src, page, deg, 90)


if __name__ == "__main__":
    smoke.main(run)
