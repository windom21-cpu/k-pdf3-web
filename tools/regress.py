"""見直しで見つけて直した不具合が、再発していないかを確かめる (smoke.py と同じ仕組み)。

使い方:
    python tools/regress.py
"""
import base64, json, os, re, time, zlib

import smoke
from smoke import check, BASE, TMP


def annot_pdf(path):
    """本文・注釈 (テキストボックス)・フォームの入力欄が、上 (消す) と下 (残す) にある 1 ページの PDF。"""
    content = b"BT /F1 14 Tf 72 700 Td (BODYSECRET) Tj ET BT /F1 14 Tf 72 400 Td (BODYKEEP) Tj ET"
    ap = b"BT /F1 10 Tf 2 8 Td (SECRETNOTE) Tj ET"
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [8 0 R] /DA (/F1 10 Tf 0 g) /DR << /Font << /F1 5 0 R >> >> >> >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 7 0 R 8 0 R] >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Annot /Subtype /FreeText /Rect [60 690 300 720] /Contents (SECRETNOTE) /DA (/F1 10 Tf 0 g) /AP << /N 9 0 R >> >>",
        b"<< /Type /Annot /Subtype /FreeText /Rect [60 390 300 420] /Contents (KEEPNOTE) /DA (/F1 10 Tf 0 g) >>",
        b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (f1) /V (SECRETFIELD) /DV (SECRETFIELD) /Rect [320 690 500 720] /P 3 0 R /DA (/F1 10 Tf 0 g) >>",
        b"<< /Type /XObject /Subtype /Form /BBox [0 0 240 30] /Resources << /Font << /F1 5 0 R >> >> /Length %d >>\nstream\n" % len(ap) + ap + b"\nendstream",
    ]
    buf = bytearray(b"%PDF-1.6\n")
    offs = []
    for i, o in enumerate(objs):
        offs.append(len(buf))
        buf += b"%d 0 obj\n" % (i + 1) + o + b"\nendobj\n"
    xref = len(buf)
    buf += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for o in offs:
        buf += b"%010d 00000 n \n" % o
    buf += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    open(path, "wb").write(buf)


def inflate(data):
    out = data
    for m in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.S):
        try:
            out += zlib.decompress(m.group(1))
        except Exception:
            pass
    return out


# ページの中で Worker を直接呼ぶための小さな関数 (画面を通さずに保存の中身を確かめる)
WORKER = """
window.__w = async (steps) => {
  const w = new Worker('js/pdf-worker.js', {type:'module'});
  await new Promise(r => w.addEventListener('message', function f(e){ if (e.data.type==='ready'){ w.removeEventListener('message', f); r(); } }));
  let id = 0, out = null;
  const call = (cmd, args) => new Promise((res, rej) => { const reqId = ++id;
    w.addEventListener('message', function f(e){ if (e.data.type==='reply' && e.data.reqId===reqId){ w.removeEventListener('message', f); e.data.ok ? res(e.data.result) : rej(new Error(e.data.error)); } });
    w.postMessage({reqId, cmd, args}); });
  try { for (const [cmd, args] of steps) out = await call(cmd, args); } finally { w.terminate(); }
  return out;
};
window.__b64 = (u) => { let s=''; for (let i=0;i<u.length;i+=32768) s+=String.fromCharCode.apply(null,u.subarray(i,i+32768)); return btoa(s); };
window.__file = async (url, name) => new File([await (await fetch(url)).blob()], name || url.split('/').pop(), {type:'application/pdf', lastModified: 0});
1
"""


def run(c):
    c.start()
    c.size(1280, 860)
    c.call("Emulation.setFocusEmulationEnabled", enabled=True)
    annot_pdf(os.path.join(TMP, "annot.pdf"))

    def mouse(t, x, y, **k):
        c.call("Input.dispatchMouseEvent", type=t, x=x, y=y, **k)

    def click(x, y):
        mouse("mouseMoved", x, y)
        mouse("mousePressed", x, y, button="left", clickCount=1)
        mouse("mouseReleased", x, y, button="left", clickCount=1)

    def esc():
        c.call("Input.dispatchKeyEvent", type="keyDown", key="Escape", code="Escape", windowsVirtualKeyCode=27)
        time.sleep(0.15)

    def total():
        return c.ev("document.getElementById('page-total').textContent")

    def toast():
        return c.ev("document.getElementById('toast').textContent")

    def goto(n):
        c.ev("(()=>{const i=document.getElementById('page-input'); i.value='%d'; i.dispatchEvent(new Event('change'));})()" % n)
        time.sleep(1.0)

    def thumb_click(i, ctrl=False):
        c.ev("document.querySelector('.thumb[data-page=\"%d\"]').dispatchEvent(new MouseEvent('click',{bubbles:true, ctrlKey:%s}))" % (i, "true" if ctrl else "false"))
        time.sleep(0.4)

    def hook_save():
        c.ev("window.showSaveFilePicker = undefined; window.queryLocalFonts = undefined; window.__blobs=[]; if(!window.__o){window.__o=URL.createObjectURL; URL.createObjectURL=(b)=>{window.__blobs.push(b); return window.__o.call(URL,b)}; HTMLAnchorElement.prototype.click=function(){};} 1")

    def save():
        hook_save()
        c.ev("document.getElementById('btn-save').click()")
        c.wait("window.__blobs.length>0", 60)
        c.wait("!document.body.classList.contains('busy')", 30)
        time.sleep(0.4)
        return base64.b64decode(c.ev("window.__blobs[0].arrayBuffer().then(b=>window.__b64(new Uint8Array(b)))"))

    def open_blob(name):
        c.ev("(()=>{const f=new File([window.__blobs[0]], '%s', {type:'application/pdf'}); const dt=new DataTransfer(); dt.items.add(f); const i=document.getElementById('file-input'); i.files=dt.files; i.dispatchEvent(new Event('change'));})()" % name)
        time.sleep(3)

    def page_box():
        return json.loads(c.ev("(()=>{const b=document.querySelector('.page').getBoundingClientRect(); return JSON.stringify([b.left,b.top,b.width,b.height])})()"))

    # ---- 1. ページ数の少ない PDF でページを削除しても内部エラーにならない
    c.go(BASE + "index.html?src=tools/.tmp/sample3.pdf&tab=thumbs")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    c.ev(WORKER)
    thumb_click(1)
    c.ev("document.getElementById('op-delete').click()")
    time.sleep(1.2)
    check("3 ページの PDF から 1 ページ削除できる", total() == "/ 2" and c.ev("document.querySelectorAll('.thumb').length") == 2, total())
    check("削除のあと未保存の印が付く (途中で止まっていない)", c.ev("!document.getElementById('btn-undo').disabled"))
    check("削除でエラーが出ていない", not c.problems())

    # ---- 2. 保存した PDF にもう一度書き込んで保存しても、前の書き込みが置き換わらない
    c.go(BASE + "index.html?src=tools/.tmp/sample40.pdf&tab=thumbs")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    c.ev(WORKER)
    c.ev("document.getElementById('btn-text').click()")
    click(620, 300)
    time.sleep(0.3)
    c.call("Input.insertText", text="ichi")
    esc(); esc()
    first = save()
    check("1 回目の保存で画像が 1 つ入る", len(re.findall(rb"/KpW1 Do", inflate(first))) == 1)
    open_blob("first.pdf")
    c.ev("document.getElementById('btn-text').click()")
    click(620, 420)
    time.sleep(0.3)
    c.call("Input.insertText", text="ni")
    esc(); esc()
    c.ev("window.__blobs=[]")
    second = inflate(save())
    names = set(re.findall(rb"/(KpW\d+) Do", second))
    check("2 回目の保存で、前の書き込みと別の名前で入る", names == {b"KpW1", b"KpW2"}, names)

    # ---- 3. 保存中は画面の操作を受け付けない / 入力中の Ctrl+S
    c.ev("window.__blobs=[]")
    c.ev("document.getElementById('btn-text').click()")
    click(620, 520)
    time.sleep(0.3)
    c.call("Input.insertText", text="san")
    r = json.loads(c.ev("(()=>{const t=document.querySelector('.ov-edit, textarea'); const e=new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}); t.dispatchEvent(e); return JSON.stringify([e.defaultPrevented, document.body.classList.contains('busy')])})()"))
    check("文字の入力中でも Ctrl+S で保存が始まる", r[0] and r[1], r)
    c.wait("window.__blobs.length>0", 60)
    c.wait("!document.body.classList.contains('busy')", 30)
    check("保存が終わると操作できる状態に戻る", "ダウンロードしました" in toast(), toast())

    # ---- 4. タブを行き来しても、見ていたページに戻る (ページを削除・挿入していても)
    c.go(BASE + "index.html?src=tools/.tmp/sample40.pdf&tab=thumbs")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    c.ev(WORKER)
    thumb_click(0); thumb_click(1, True); thumb_click(2, True)
    c.ev("document.getElementById('op-delete').click()")
    time.sleep(1.0)
    goto(10)
    c.ev("(async()=>{const dt=new DataTransfer(); dt.items.add(await window.__file('tools/.tmp/ins9.pdf')); const i=document.getElementById('file-input'); i.files=dt.files; i.dispatchEvent(new Event('change'));})()")
    time.sleep(3)
    check("別の PDF がタブで開く", total() == "/ 9", total())
    c.ev("document.querySelectorAll('.doc-tab-name')[0].click()")
    time.sleep(3)
    cur = c.ev("document.getElementById('page-input').value")
    check("元のタブに戻ると 10 ページ目のまま", cur == "10" and total() == "/ 37", (cur, total()))
    check("そのページの中身も同じ (元の 13 ページ目)", c.ev("1") == 1 and search_count(c, "Page 13 of 40").startswith("1 / 1"))

    # ---- 5. 回したページの画像スタンプが、画面と同じ向きで保存される
    c.go(BASE + "index.html?src=tools/.tmp/ins9.pdf&tab=thumbs")  # 前の確認の続きが復元されない、別の PDF で
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    c.ev(WORKER)
    c.ev("""(async()=>{const cv=document.createElement('canvas'); cv.width=240; cv.height=80; const g=cv.getContext('2d');
      g.fillStyle='#ff0000'; g.fillRect(0,0,120,80); g.fillStyle='#0000ff'; g.fillRect(120,0,120,80);
      const blob=await new Promise(r=>cv.toBlob(r,'image/png')); const dt=new DataTransfer(); dt.items.add(new File([blob],'rb.png',{type:'image/png'}));
      document.getElementById('btn-stamp').click(); const t=document.getElementById('stamp-transparent'); if (t) t.checked=false;
      const i=document.getElementById('stamp-image-input'); i.files=dt.files; i.dispatchEvent(new Event('change')); return 1})()""")
    time.sleep(1.5)
    click(620, 400)
    time.sleep(0.5)
    esc(); esc()
    check("画像スタンプを押せる", c.ev("document.querySelectorAll('.ov').length") == 1)
    c.ev("document.querySelector('.panel-tab[data-tab=thumbs]').click()")
    c.wait("!!document.querySelector('.thumb[data-page=\"0\"]')", 10)
    thumb_click(0)
    c.ev("document.getElementById('op-rot-right').click()")
    time.sleep(1.5)
    rel = json.loads(c.ev("(()=>{const p=document.querySelector('.page').getBoundingClientRect(); const o=document.querySelector('.ov').getBoundingClientRect(); return JSON.stringify([(o.left-p.left)/p.width,(o.top-p.top)/p.height,o.width/p.width,o.height/p.height])})()"))
    check("回すとスタンプは縦長になる", rel[3] * 1 > 0 and c.ev("(()=>{const o=document.querySelector('.ov').getBoundingClientRect(); return o.height>o.width})()"))
    save()
    # 保存した PDF の 1 ページ目を描いて、スタンプの上の方と下の方の色を見る
    # (右に 90 度回したので、画像の左半分の赤が上、右半分の青が下に来る)
    px = json.loads(c.ev("""(async()=>{
      const f = new File([window.__blobs[0]], 'rot.pdf');
      const r = await window.__w([['open', {file: f}], ['render', {page: 0, scale: 1, rotate: 0}]]);
      const rel = %s;
      const at = (fx, fy) => { const x = Math.round((rel[0] + rel[2] * fx) * r.width), y = Math.round((rel[1] + rel[3] * fy) * r.height); const i = (y * r.width + x) * 4; return [r.pixels[i], r.pixels[i + 1], r.pixels[i + 2]]; };
      return JSON.stringify([at(0.5, 0.2), at(0.5, 0.8)]);
    })()""" % json.dumps(rel)))
    red = lambda p: p[0] > 180 and p[2] < 80
    blue = lambda p: p[2] > 180 and p[0] < 80
    check("保存した PDF でも、スタンプが画面と同じ向き", red(px[0]) and blue(px[1]), px)

    # ---- 6. 墨消しの範囲に掛かる注釈・フォームの入力欄も、保存ファイルから消える
    out = base64.b64decode(c.ev("""(async()=>{
      const f = await window.__file('tools/.tmp/annot.pdf');
      const r = await window.__w([['open', {file: f}], ['export', {items: [{page: 0, x: 50, y: 67, w: 470, h: 40, fill: [0, 0, 0], redact: true}], images: [], pages: [{id: 0, rot: 0}], secure: true}]]);
      return window.__b64(r.bytes);
    })()"""))
    t = inflate(out)
    check("墨消し: 本文の文字が消える", b"BODYSECRET" not in t)
    check("墨消し: 範囲内の注釈の文字が消える", b"SECRETNOTE" not in t)
    check("墨消し: 範囲内の入力欄の値が消える", b"SECRETFIELD" not in t)
    check("墨消し: 範囲外の本文と注釈は残る", b"BODYKEEP" in t and b"KEEPNOTE" in t)

    # ---- 7. パスワード付きの PDF は、パスワードを外して保存される
    r = json.loads(c.ev("""(async()=>{
      const mupdf = await import('./vendor/mupdf/mupdf.js');
      const src = new Uint8Array(await (await fetch('tools/.tmp/sample3.pdf')).arrayBuffer());
      const d = mupdf.Document.openDocument(src, 'application/pdf').asPDF();
      const enc = d.saveToBuffer('encrypt=aes-256,user-password=himitsu,owner-password=himitsu').asUint8Array().slice();
      const f = new File([enc], 'enc.pdf');
      const hasEnc = (u) => new TextDecoder('latin1').decode(u).includes('/Encrypt');
      const first = await window.__w([['open', {file: f}]]);
      const r = await window.__w([['open', {file: f}], ['password', {password: 'himitsu'}], ['export', {items: [], images: [], pages: null, secure: true}]]);
      const again = await window.__w([['open', {file: new File([r.bytes], 'dec.pdf')}]]);
      return JSON.stringify({srcEnc: hasEnc(enc), needs: first.needsPassword, decrypted: r.decrypted, outEnc: hasEnc(r.bytes), againNeeds: again.needsPassword, pages: again.pageCount});
    })()"""))
    check("(準備) パスワード付きの PDF を作れた", r["srcEnc"] and r["needs"], r)
    check("保存すると、パスワードなしで開ける PDF になる", r["decrypted"] and not r["outEnc"] and not r["againNeeds"] and r["pages"] == 3, r)

    # ---- 図形・吹き出しまわり (2027-01-02 の見直しで直したもの)
    import shutil
    shutil.copy(os.path.join(TMP, "sample3.pdf"), os.path.join(TMP, "rev_shape.pdf"))
    c.go(BASE + "index.html?src=tools/.tmp/rev_shape.pdf&tab=thumbs")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    c.ev(WORKER)
    bx = page_box()
    P = lambda fx, fy: (bx[0] + bx[2] * fx, bx[1] + bx[2] * 842 / 595 * fy)

    def drag(a, b):
        mouse("mouseMoved", *a)
        mouse("mousePressed", *a, button="left", clickCount=1)
        for i in range(1, 6):
            mouse("mouseMoved", a[0] + (b[0] - a[0]) * i / 5, a[1] + (b[1] - a[1]) * i / 5, button="left")
        mouse("mouseReleased", *b, button="left", clickCount=1)

    # 四角で囲んだ中の文字を、ダブルクリックで直せる
    c.ev("document.getElementById('btn-text').click()")
    click(*P(0.65, 0.09))
    time.sleep(0.3)
    c.call("Input.insertText", text="INSIDE")
    esc(); esc()
    c.ev("document.getElementById('btn-shape').click()")
    c.ev("document.querySelector('.shape-item[data-shape=rect]').click()")
    time.sleep(0.2)
    drag(P(0.6, 0.06), P(0.92, 0.125))
    esc(); esc()
    q = P(0.66, 0.09)
    mouse("mouseMoved", *q)
    for n in (1, 2):
        mouse("mousePressed", *q, button="left", clickCount=n)
        mouse("mouseReleased", *q, button="left", clickCount=n)
    time.sleep(0.3)
    check("四角で囲んだ中の文字を、ダブルクリックで直せる", c.ev("document.querySelector('.ov-edit')?.value") == "INSIDE", c.ev("document.querySelector('.ov-edit')?.value"))
    esc(); esc()

    # 小窓を Esc で閉じても、使っている道具は解除されない
    c.ev("document.getElementById('btn-redact').click()")
    c.ev("document.getElementById('btn-save-opt').click()")
    time.sleep(0.2)
    esc()
    check("保存の設定の小窓を Esc で閉じても、墨消しの道具はそのまま", c.ev("document.getElementById('save-pop').hidden && document.body.classList.contains('tool-redact')"))
    esc()

    # 吹き出しの上から墨消しをしたら、保存しても黒が上 (画面と同じ重なり)
    c.ev("document.getElementById('btn-callout').click()")
    time.sleep(0.2)
    drag(P(0.9, 0.3), P(0.78, 0.2))
    time.sleep(0.3)
    c.call("Input.insertText", text="CALL")
    esc(); esc()
    c.ev("document.getElementById('btn-redact').click()")
    time.sleep(0.2)
    drag(P(0.74, 0.17), P(0.95, 0.24))
    esc(); esc()
    # 後から置いた墨消しに完全に隠れた書き込みは、保存しない
    c.ev("document.getElementById('btn-text').click()")
    click(*P(0.13, 0.128))
    time.sleep(0.3)
    c.call("Input.insertText", text="HIDEME")
    esc(); esc()
    c.ev("document.getElementById('btn-redact').click()")
    time.sleep(0.2)
    drag(P(0.1, 0.113), P(0.45, 0.143))
    esc(); esc()
    box = json.loads(c.ev("(()=>{const e=document.querySelector('.ov.callout').getBoundingClientRect(), p=document.querySelector('.page').getBoundingClientRect(); return JSON.stringify([(e.left+e.width/2-p.left)/p.width, (e.top+e.height/2-p.top)/p.height])})()"))
    data = save()
    note = toast()
    streams = b""
    for m in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.S):
        try:
            streams += zlib.decompress(m.group(1))
        except Exception:
            pass
    # 画像として入るのは "INSIDE" と吹き出しの文字の 2 つ。隠した "HIDEME" の分は入らない
    n_img = len(re.findall(rb"/KpW\d+ Do", streams))
    check("墨消しに完全に隠れた書き込みは保存されない", n_img == 2 and "隠れた書き込み 1 個" in note, (n_img, note))
    open_blob("rev_shape_saved.pdf")
    goto(1)
    time.sleep(0.8)
    px = json.loads(c.ev("(()=>{const cv=document.querySelector('.page.rendered canvas'); const d=cv.getContext('2d').getImageData(Math.round(cv.width*%f), Math.round(cv.height*%f), 1, 1).data; return JSON.stringify([d[0],d[1],d[2]])})()" % (box[0], box[1])))
    check("吹き出しの上から墨消しをすると、保存した PDF でも黒が上に来る", max(px) < 60, px)

    # ---- タブレット: ページを 1 回タップで上の帯を消す / 出す。ダブルタップ (拡大) では切り替わらない
    problems = c.problems()
    c.size(1024, 768, dpr=2, mobile=True)
    c.go(BASE + "index.html?src=tools/.tmp/sample40.pdf&tablet=1")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)

    def tap(x, y):
        c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])

    bars = lambda: c.ev("document.body.classList.contains('bars-hidden')")
    page_top = lambda: c.ev("Math.round(document.querySelector('.page').getBoundingClientRect().top)")
    c.ev("document.getElementById('viewer').scrollTop = 400")
    time.sleep(0.5)
    top0 = page_top()
    tap(600, 400)
    time.sleep(0.7)
    check("タブレット: タップで上の帯が消え、ページは動かない", bars() and page_top() == top0 and c.ev("getComputedStyle(document.getElementById('toolbar')).display") == "none", (bars(), top0, page_top()))
    tap(600, 400)
    time.sleep(0.7)
    check("タブレット: もう一度タップで帯が戻る", not bars() and page_top() == top0)
    tap(600, 400)
    time.sleep(0.1)
    tap(600, 400)
    time.sleep(0.9)
    check("タブレット: ダブルタップでは帯は切り替わらず、拡大する", not bars() and c.ev("document.getElementById('btn-fit').textContent") != "幅")
    # ---- タブレットの横向き: 見開き (2 ページを左右に並べる)。縦向きでは 1 ページ
    c.go(BASE + "index.html?src=tools/.tmp/sample40.pdf&tablet=2")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1.5)

    def shown():
        return json.loads(c.ev("JSON.stringify([...document.querySelectorAll('.page')].filter(e=>{const r=e.getBoundingClientRect(); return r.bottom>120&&r.top<700}).map(e=>[Number(e.querySelector('.page-no').textContent), Math.round(e.getBoundingClientRect().left), Math.round(e.getBoundingClientRect().top)]))"))

    cur = lambda: c.ev("document.getElementById('page-input').value")
    goto(1)  # (同じ PDF を上で開いているので、前回の続きの位置から始まっている)
    p = shown()
    check("横向きでは 1・2 ページが左右に並ぶ", len(p) >= 2 and p[0][0] == 1 and p[1][0] == 2 and p[0][2] == p[1][2] and p[0][1] < p[1][1], p)
    c.ev("document.getElementById('btn-next').click()")
    time.sleep(0.8)
    check("「次のページ」で 2 ページ進む", cur() == "3", cur())
    at = c.ev("document.elementFromPoint(760, 250).closest('.page').querySelector('.page-no').textContent")
    tap(760, 250)
    time.sleep(0.1)
    tap(760, 250)
    time.sleep(1.0)
    after = c.ev("document.elementFromPoint(760, 250).closest('.page')?.querySelector('.page-no').textContent")
    check("見開きでダブルタップしても、指の下のページは変わらない", at == after, (at, after))
    c.ev("document.getElementById('btn-fit').click()")
    time.sleep(0.8)
    c.ev("document.getElementById('btn-spread').click()")
    time.sleep(0.8)
    p = shown()
    check("ボタンで 1 ページ表示に切り替えられ、見ていたページのまま", len({q[2] for q in p}) == len(p) and cur() == "3", (p, cur()))
    c.ev("document.getElementById('btn-spread').click()")
    time.sleep(0.8)
    c.size(768, 1024, dpr=2, mobile=True)
    time.sleep(1.2)
    p = shown()
    check("縦向きでは 1 ページ表示になり、見開きのボタンは出ない", len({q[2] for q in p}) == len(p) and c.ev("document.getElementById('btn-spread').hidden"), p)
    problems += c.problems()
    check("ブラウザのエラーが出ていない", not problems, problems[:3])


def search_count(c, q):
    c.ev("(()=>{document.getElementById('btn-search').click(); const i=document.getElementById('search-input'); i.value=%s; document.getElementById('search-form').requestSubmit();})()" % json.dumps(q))
    c.wait("/件/.test(document.getElementById('search-status').textContent) && !/検索中/.test(document.getElementById('search-status').textContent)", 30)
    time.sleep(0.3)
    return c.ev("document.getElementById('search-status').textContent")


if __name__ == "__main__":
    smoke.main(run)
