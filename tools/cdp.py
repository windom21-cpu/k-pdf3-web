# Minimal Chrome DevTools Protocol client (stdlib only) for local verification.
import socket, json, os, base64, struct, time, urllib.request

class CDP:
    def __init__(self, port=9333):
        tabs = json.load(urllib.request.urlopen("http://127.0.0.1:%d/json" % port))
        page = [t for t in tabs if t["type"] == "page"][0]
        url = page["webSocketDebuggerUrl"]
        path = url.split("%d" % port, 1)[1]
        self.s = socket.create_connection(("127.0.0.1", port))
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(("GET %s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (path, port, key)).encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(4096)
        self.buf = buf.split(b"\r\n\r\n", 1)[1]
        self.id = 0
        self.events = []
    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk: raise EOFError
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out
    def _recv(self):
        data = b""
        while True:
            b1, b2 = self._read(2)
            ln = b2 & 0x7f
            if ln == 126: ln = struct.unpack(">H", self._read(2))[0]
            elif ln == 127: ln = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(ln)
            op = b1 & 0x0f
            if op in (0, 1, 2): data += payload
            if op == 8: raise EOFError
            if (b1 & 0x80) and op in (0, 1, 2): return json.loads(data)
    def _send(self, obj):
        p = json.dumps(obj).encode()
        hdr = bytes([0x81])
        if len(p) < 126: hdr += bytes([0x80 | len(p)])
        elif len(p) < 65536: hdr += bytes([0x80 | 126]) + struct.pack(">H", len(p))
        else: hdr += bytes([0x80 | 127]) + struct.pack(">Q", len(p))
        mask = os.urandom(4)
        self.s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(p)))
    def call(self, method, **params):
        self.id += 1
        mid = self.id
        self._send({"id": mid, "method": method, "params": params})
        while True:
            m = self._recv()
            if m.get("id") == mid:
                if "error" in m: raise RuntimeError(m["error"])
                return m["result"]
            self.events.append(m)
    def ev(self, expr, await_promise=True):
        r = self.call("Runtime.evaluate", expression=expr, awaitPromise=await_promise, returnByValue=True)
        if "exceptionDetails" in r: raise RuntimeError(json.dumps(r["exceptionDetails"])[:600])
        return r["result"].get("value")
    def wait(self, expr, timeout=20):
        t = time.time()
        while time.time() - t < timeout:
            if self.ev(expr): return True
            time.sleep(0.15)
        raise TimeoutError(expr)
    def shot(self, path):
        d = self.call("Page.captureScreenshot", format="png")
        open(path, "wb").write(base64.b64decode(d["data"]))
    def problems(self):
        out = []
        for e in self.events:
            m = e.get("method")
            if m == "Runtime.exceptionThrown":
                out.append("EXC " + json.dumps(e["params"]["exceptionDetails"])[:500])
            elif m == "Runtime.consoleAPICalled" and e["params"]["type"] in ("error", "warning"):
                out.append("CON " + " ".join(str(a.get("value", a.get("description"))) for a in e["params"]["args"])[:400])
            elif m == "Log.entryAdded" and e["params"]["entry"]["level"] in ("error",):
                out.append("LOG " + e["params"]["entry"]["text"][:300] + " " + e["params"]["entry"].get("url", ""))
        self.events = []
        return out
    def start(self):
        self.call("Page.enable"); self.call("Runtime.enable"); self.call("Log.enable")
    def size(self, w, h, dpr=1, mobile=False):
        self.call("Emulation.setDeviceMetricsOverride", width=w, height=h, deviceScaleFactor=dpr, mobile=mobile)
        self.call("Emulation.setTouchEmulationEnabled", enabled=mobile)
    def go(self, url):
        self.call("Page.navigate", url=url)
