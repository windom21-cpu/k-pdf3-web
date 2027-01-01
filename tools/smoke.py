"""K-PDF3 Web のひととおりの動作確認 (Python 標準ライブラリだけで動く)。

使い方:
    python tools/smoke.py                 # Chrome / Edge / Brave を自動で探す
    python tools/smoke.py --browser "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"

やること:
    1. テスト用 PDF を tools/.tmp/ に作る
    2. このリポジトリを http://127.0.0.1:8765/ で配信する
    3. ブラウザを画面なしで起動して操作し、結果を表示する
       (開く / 文字入れ / 回転 / 削除 / 別 PDF の挿入 / 墨消し / 保存 / 保存した PDF の検証 / タブ / 一覧)

終了コード 0 = すべて OK。確認できるのは「動くこと」までで、印刷の濃さ・実機のタッチ操作・
MS 明朝の読み取りなどは、人が実機で見る必要がある (HANDOVER.md の「未確認」参照)。
"""
import argparse, base64, json, os, re, shutil, subprocess, sys, tempfile, time, zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TMP = os.path.join(HERE, ".tmp")
sys.path.insert(0, HERE)
from cdp import CDP  # noqa: E402

PORT = 8765
DEBUG_PORT = 9333
BASE = "http://127.0.0.1:%d/" % PORT

CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
]

results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("  OK  " if ok else "  NG  ") + name + (("  -- " + str(detail)) if detail and not ok else ""))


def main(run_fn=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--browser")
    args = ap.parse_args()
    browser = args.browser or next((p for p in CANDIDATES if os.path.exists(p)), None)
    if not browser:
        sys.exit("ブラウザが見つかりません。--browser で Chrome か Edge の場所を指定してください。")

    os.makedirs(TMP, exist_ok=True)
    mk = os.path.join(HERE, "mkpdf.py")
    subprocess.check_call([sys.executable, mk, "40", os.path.join(TMP, "sample40.pdf")])
    subprocess.check_call([sys.executable, mk, "9", os.path.join(TMP, "ins9.pdf")])
    subprocess.check_call([sys.executable, mk, "3", os.path.join(TMP, "sample3.pdf")])

    profile = tempfile.mkdtemp(prefix="kpdf3web-smoke-")
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"], cwd=ROOT,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    chrome = subprocess.Popen([browser, "--headless=new", "--disable-gpu", "--no-first-run", "--user-data-dir=" + profile,
                               "--remote-debugging-port=%d" % DEBUG_PORT, "--window-size=1280,860", "about:blank"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        c = None
        for _ in range(40):
            time.sleep(0.5)
            try:
                c = CDP(DEBUG_PORT)
                break
            except Exception:
                pass
        if not c:
            sys.exit("ブラウザに接続できませんでした。")
        (run_fn or run)(c)
    finally:
        chrome.terminate()
        server.terminate()
        time.sleep(1)
        shutil.rmtree(profile, ignore_errors=True)
    print("\n%d 件中 %d 件 OK" % (len(results), sum(results)))
    sys.exit(0 if all(results) else 1)


def run(c):
    c.start()
    c.size(1280, 860)
    c.call("Emulation.setFocusEmulationEnabled", enabled=True)

    def mouse(t, x, y, **k):
        c.call("Input.dispatchMouseEvent", type=t, x=x, y=y, **k)

    def click(x, y):
        mouse("mouseMoved", x, y)
        mouse("mousePressed", x, y, button="left", clickCount=1)
        mouse("mouseReleased", x, y, button="left", clickCount=1)

    def drag(x1, y1, x2, y2):
        mouse("mouseMoved", x1, y1)
        mouse("mousePressed", x1, y1, button="left", clickCount=1)
        for i in range(1, 6):
            mouse("mouseMoved", x1 + (x2 - x1) * i / 5, y1 + (y2 - y1) * i / 5, button="left")
        mouse("mouseReleased", x2, y2, button="left", clickCount=1)

    def esc():
        c.call("Input.dispatchKeyEvent", type="keyDown", key="Escape", code="Escape", windowsVirtualKeyCode=27)
        time.sleep(0.15)

    def goto(n):
        c.ev("(()=>{const i=document.getElementById('page-input'); i.value='%d'; i.dispatchEvent(new Event('change'));})()" % n)
        time.sleep(1.0)

    def total():
        return c.ev("document.getElementById('page-total').textContent")

    def toast():
        return c.ev("document.getElementById('toast').textContent")

    def search(q):
        c.ev("(()=>{document.getElementById('btn-search').click(); const i=document.getElementById('search-input'); i.value=%s; document.getElementById('search-form').requestSubmit();})()" % json.dumps(q))
        c.wait("/件/.test(document.getElementById('search-status').textContent) && !/検索中/.test(document.getElementById('search-status').textContent)", 30)
        time.sleep(0.3)
        return c.ev("document.getElementById('search-status').textContent")

    def feed(input_id, names):
        c.ev("(async()=>{const dt=new DataTransfer(); for (const n of %s){const b=await (await fetch(n)).blob(); dt.items.add(new File([b], n.split('/').pop(), {type:'application/pdf', lastModified: 0}));} const i=document.getElementById('%s'); i.files=dt.files; i.dispatchEvent(new Event('change')); return 1})()" % (json.dumps(names), input_id))
        time.sleep(3)

    # ---- 開く
    c.go(BASE + "index.html?src=tools/.tmp/sample40.pdf&tab=thumbs")
    c.wait("document.querySelectorAll('.page.rendered').length>0", 40)
    time.sleep(1)
    check("PDF を開いて 1 ページ目が描かれる", total() == "/ 40", total())
    check("サムネイルが描かれる", c.ev("document.querySelectorAll('.thumb canvas').length") > 0)
    check("しおりが読める", c.ev("(()=>{document.querySelector('.panel-tab[data-tab=outline]').click(); return document.querySelectorAll('.ol-row').length})()") > 0)
    c.ev("document.querySelector('.panel-tab[data-tab=thumbs]').click()")
    check("検索できる", search("Page 7 of 40").startswith("1 / 1"), c.ev("document.getElementById('search-status').textContent"))
    c.ev("document.getElementById('search-input').value=''; document.getElementById('search-form').requestSubmit(); document.querySelector('.panel-tab[data-tab=thumbs]').click()")

    # ---- 編集
    goto(1)
    c.ev("document.getElementById('btn-text').click()")
    click(620, 300)
    time.sleep(0.3)
    c.call("Input.insertText", text="動作確認 ABC123")
    esc(); esc()
    check("文字を入れられる", c.ev("document.querySelectorAll('.ov').length") == 1)

    r = json.loads(c.ev("(()=>{const b=document.querySelector('.page').getBoundingClientRect(); return JSON.stringify([b.left,b.top,b.width])})()"))
    c.ev("document.getElementById('btn-redact').click()")
    time.sleep(0.3)
    # 1 ページ目の "Line 10" の行を覆う (ページの幅が 1040px のときの位置を、いまの幅に合わせる)
    k = r[2] / 1040
    drag(r[0] + 90 * k, r[1] + 522 * k, r[0] + 900 * k, r[1] + 548 * k)
    esc(); esc()
    check("墨消しの範囲を置ける", c.ev("document.querySelectorAll('.ov').length") == 2)

    # ---- 図形・吹き出し
    check("編集の道具の列が出ている", c.ev("getComputedStyle(document.getElementById('toolrail')).display") == "flex")
    c.ev("document.getElementById('btn-shape').click()")
    c.ev("document.querySelector('.shape-item[data-shape=arrow]').click()")
    time.sleep(0.2)
    drag(r[0] + 200 * k, r[1] + 700 * k, r[0] + 400 * k, r[1] + 760 * k)
    esc(); esc()
    check("図形(矢印)を描ける", c.ev("document.querySelectorAll('.ov.shape').length") == 1)
    c.ev("document.getElementById('btn-callout').click()")
    time.sleep(0.2)
    drag(r[0] + 500 * k, r[1] + 700 * k, r[0] + 620 * k, r[1] + 760 * k)
    time.sleep(0.3)
    c.call("Input.insertText", text="吹き出し TEST")
    esc(); esc()
    check("吹き出しを置ける", c.ev("document.querySelectorAll('.ov.callout').length") == 1)
    time.sleep(0.3)
    check("サムネイルに書き込みが映る", c.ev("document.querySelectorAll('.thumb[data-page=\"0\"] canvas.ov-mini').length") == 1)

    # ---- ページ操作
    goto(2)
    c.ev("document.querySelector('.thumb[data-page=\"1\"]').dispatchEvent(new MouseEvent('click',{bubbles:true}))")
    time.sleep(0.5)
    c.ev("document.getElementById('op-rot-right').click()")
    time.sleep(1.0)
    check("回転できる", c.ev("(()=>{const p=[...document.querySelectorAll('.page')].find(e=>e.querySelector('.page-no').textContent==='2'); return p.offsetWidth > p.offsetHeight})()"))
    c.ev("(()=>{const t=(i)=>document.querySelector('.thumb[data-page=\"'+i+'\"]'); t(2).dispatchEvent(new MouseEvent('click',{bubbles:true})); t(3).dispatchEvent(new MouseEvent('click',{bubbles:true, ctrlKey:true}));})()")
    time.sleep(0.6)
    c.ev("document.getElementById('op-delete').click()")
    time.sleep(1.0)
    check("2 ページ削除できる", total() == "/ 38", total())
    c.ev("document.getElementById('btn-undo').click()")
    time.sleep(1.0)
    check("元に戻せる", total() == "/ 40", total())
    c.ev("document.getElementById('btn-redo').click()")
    time.sleep(1.0)
    feed("insert-input", ["tools/.tmp/ins9.pdf"])
    check("別の PDF を挿入できる", total() == "/ 47", total() + " " + toast())

    # ---- 一覧
    c.ev("document.getElementById('btn-grid').click()")
    time.sleep(2.5)
    check("ページ一覧が出る", c.ev("document.querySelectorAll('.gbox canvas').length") > 5)
    c.ev("document.getElementById('btn-grid').click()")

    # ---- 保存 (保存先を選べない場合と同じ、ダウンロードの経路で確かめる)
    c.ev("window.showSaveFilePicker = undefined; window.queryLocalFonts = undefined; window.__blobs=[]; const o=URL.createObjectURL; URL.createObjectURL=(b)=>{window.__blobs.push(b); return o.call(URL,b)}; HTMLAnchorElement.prototype.click=function(){}; 1")
    c.ev("document.getElementById('btn-save').click()")
    c.wait("window.__blobs.length>0", 60)
    time.sleep(0.5)
    check("保存できる", "ダウンロードしました" in toast(), toast())
    check("墨消しと情報の消去が報告される", "墨消し 1 か所" in toast() and "情報を消去済み" in toast(), toast())
    b64 = c.ev("window.__blobs[0].arrayBuffer().then(b=>{let s=''; const u=new Uint8Array(b); for(let i=0;i<u.length;i+=32768) s+=String.fromCharCode.apply(null,u.subarray(i,i+32768)); return btoa(s)})")
    data = base64.b64decode(b64)
    open(os.path.join(TMP, "saved.pdf"), "wb").write(data)
    text = b""
    for m in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.S):
        try:
            text += zlib.decompress(m.group(1))
        except Exception:
            pass
    # 挿入した ins9.pdf の 1 ページ目にも同じ文言があるので、回数で確かめる (元は 2 回ずつ)
    count = lambda n: len(re.findall(rb"Line %d: \w+ ipsum dolor sit amet, page 1 sample" % n, text))
    check("墨消しした行が保存ファイルから消えている", count(10) == 1, count(10))
    check("図形と吹き出しの枠が線のまま保存されている", text.count(b"1 j 1 J") == 2, text.count(b"1 j 1 J"))
    check("離れた行は残っている", count(5) == 2 and count(20) == 2, (count(5), count(20)))
    check("削除したページの中身が残っていない", b"Page 3 of 40" not in text and b"Page 4 of 40" not in text)

    # ---- 保存した PDF を開き直す (タブが増える)
    c.ev("(()=>{const f=new File([window.__blobs[0]], 'saved.pdf', {type:'application/pdf'}); const dt=new DataTransfer(); dt.items.add(f); const i=document.getElementById('file-input'); i.files=dt.files; i.dispatchEvent(new Event('change'));})()")
    time.sleep(3)
    check("保存した PDF を開ける", total() == "/ 47", total())
    check("タブが 2 つになる", c.ev("document.querySelectorAll('.doc-tab').length") == 2)
    check("挿入したページが入っている", search("Page 1 of 9").startswith("1 / 1"))
    check("削除したページは検索に出ない", search("Page 3 of 40").startswith("0"))
    c.ev("document.querySelectorAll('.doc-tab-name')[0].click()")
    time.sleep(2.5)
    check("元のタブに戻ると書き込みと並びが残っている", total() == "/ 47" and c.ev("!document.getElementById('btn-undo').disabled"), total())

    problems = c.problems()
    check("ブラウザのエラーが出ていない", not problems, problems[:3])


if __name__ == "__main__":
    main()
