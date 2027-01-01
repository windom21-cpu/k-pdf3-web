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

    problems = c.problems()
    check("ブラウザのエラーが出ていない", not problems, problems[:3])


def search_count(c, q):
    c.ev("(()=>{document.getElementById('btn-search').click(); const i=document.getElementById('search-input'); i.value=%s; document.getElementById('search-form').requestSubmit();})()" % json.dumps(q))
    c.wait("/件/.test(document.getElementById('search-status').textContent) && !/検索中/.test(document.getElementById('search-status').textContent)", 30)
    time.sleep(0.3)
    return c.ev("document.getElementById('search-status').textContent")


if __name__ == "__main__":
    smoke.main(run)
