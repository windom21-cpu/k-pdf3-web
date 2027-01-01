import sys
def build(n_pages, out):
    objs = {}
    def add(num, body): objs[num] = body
    font = 3
    add(font, b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    page_ids = []; nxt = 10
    kids = []
    for i in range(n_pages):
        pid, cid = nxt, nxt+1; nxt += 2
        if i % 7 == 3: w, h = 842, 595      # landscape A4
        elif i % 11 == 5: w, h = 842, 1191  # A3
        else: w, h = 595, 842
        lines = ["BT /F1 28 Tf 60 %d Td (Page %d of %d) Tj ET" % (h-90, i+1, n_pages)]
        y = h-140
        for k in range(30):
            word = "contract" if (k+i) % 9 == 0 else "lorem"
            lines.append("BT /F1 11 Tf 60 %d Td (Line %d: %s ipsum dolor sit amet, page %d sample text for the viewer.) Tj ET" % (y, k+1, word, i+1))
            y -= 18
            if y < 60: break
        lines.append("0.2 0.4 0.8 RG 3 w 40 40 %d %d re S" % (w-80, h-80))
        s = "\n".join(lines).encode()
        add(cid, b"<< /Length %d >>\nstream\n" % len(s) + s + b"\nendstream")
        rot = " /Rotate 90" if i % 13 == 8 else ""
        add(pid, ("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d]%s /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>" % (w,h,rot,font,cid)).encode())
        page_ids.append(pid)
    add(2, ("<< /Type /Pages /Count %d /Kids [%s] >>" % (n_pages, " ".join("%d 0 R" % p for p in page_ids))).encode())
    # outline: chapters every 5 pages, with 2 children each
    chapters = list(range(0, n_pages, 5))
    oroot = nxt; nxt += 1
    ch_ids = []
    for c in chapters:
        ch_ids.append((nxt, [nxt+1, nxt+2])); nxt += 3
    for idx, (cid, subs) in enumerate(ch_ids):
        p = chapters[idx]
        prev = (" /Prev %d 0 R" % ch_ids[idx-1][0]) if idx else ""
        nx = (" /Next %d 0 R" % ch_ids[idx+1][0]) if idx+1 < len(ch_ids) else ""
        add(cid, ("<< /Title (Chapter %d - Exhibit A%d) /Parent %d 0 R%s%s /First %d 0 R /Last %d 0 R /Count 2 /Dest [%d 0 R /XYZ 0 900 0] >>" % (idx+1, idx+1, oroot, prev, nx, subs[0], subs[1], page_ids[p])).encode())
        for j, sid in enumerate(subs):
            sp = min(n_pages-1, p+1+j)
            link = (" /Next %d 0 R" % subs[1]) if j == 0 else (" /Prev %d 0 R" % subs[0])
            add(sid, ("<< /Title (Section %d.%d) /Parent %d 0 R%s /Dest [%d 0 R /Fit] >>" % (idx+1, j+1, cid, link, page_ids[sp])).encode())
    add(oroot, ("<< /Type /Outlines /First %d 0 R /Last %d 0 R /Count %d >>" % (ch_ids[0][0], ch_ids[-1][0], len(ch_ids))).encode())
    add(1, ("<< /Type /Catalog /Pages 2 0 R /Outlines %d 0 R >>" % oroot).encode())
    maxn = max(objs)
    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offs = {}
    for n in sorted(objs):
        offs[n] = len(buf)
        buf += b"%d 0 obj\n" % n + objs[n] + b"\nendobj\n"
    xref = len(buf)
    buf += b"xref\n0 %d\n" % (maxn+1)
    buf += b"0000000000 65535 f \n"
    for n in range(1, maxn+1):
        if n in offs: buf += b"%010d 00000 n \n" % offs[n]
        else: buf += b"0000000000 65535 f \n"
    buf += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (maxn+1, xref)
    open(out, "wb").write(buf)
build(int(sys.argv[1]), sys.argv[2])
