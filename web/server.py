"""Local bridge between the web board (static/) and the KataGo analysis engine.

Runs katago.exe in JSON "analysis" mode, forwards queries from the page
(POST /api/send) and streams every engine response back (GET /api/events, SSE).
Python standard library only.
"""
import json
import os
import queue
import re
import time
import subprocess
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, "static")
DATA = os.path.join(BASE, "data")          # saved games + their analyses
KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
DATA_LOCK = threading.Lock()
CONFIG_PATH = os.path.join(BASE, "config.json")
if not os.path.isfile(CONFIG_PATH):
    # First run: start from the example and ask the user to fill in their paths.
    import shutil
    shutil.copyfile(os.path.join(BASE, "config.example.json"), CONFIG_PATH)
    print("已建立 web\\config.json（從 config.example.json 複製）。", flush=True)
    print("請用記事本打開它，把 katago 和 modelsDir 改成你電腦上的路徑，然後重新啟動。", flush=True)
    sys.exit(1)
with open(CONFIG_PATH, encoding="utf-8") as f:
    CFG = json.load(f)

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}
MODEL_EXTS = (".bin.gz", ".txt.gz", ".bin", ".onnx")


def _make_kill_on_close_job():
    """Windows: put KataGo in a job that dies with this process, so closing the
    console window never leaves katago.exe running on the GPU."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [(n, ctypes.c_ulonglong) for n in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class BASIC(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class EXTENDED(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BASIC),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        k32.CreateJobObjectW.restype = wintypes.HANDLE
        job = k32.CreateJobObjectW(None, None)
        info = EXTENDED()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = k32.SetInformationJobObject(wintypes.HANDLE(job), 9, ctypes.byref(info), ctypes.sizeof(info))
        if not ok:
            return None

        def assign(proc):
            k32.AssignProcessToJobObject(wintypes.HANDLE(job), wintypes.HANDLE(int(proc._handle)))

        return assign
    except Exception:
        return None


ASSIGN_TO_JOB = _make_kill_on_close_job()


# ---- saved games ---------------------------------------------------------
def _index_path():
    return os.path.join(DATA, "index.json")


def _load_index():
    try:
        with open(_index_path(), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def list_games():
    with DATA_LOCK:
        idx = _load_index()
    games = [dict(meta, key=k) for k, meta in idx.items()]
    return sorted(games, key=lambda g: -g.get("updated", 0))


def save_game(key, meta, record):
    os.makedirs(DATA, exist_ok=True)
    with DATA_LOCK:
        _write_json(os.path.join(DATA, key + ".json"), record)
        idx = _load_index()
        idx[key] = {
            "title": str(meta.get("title", ""))[:120],
            "moves": int(meta.get("moves", 0)),
            "updated": int(time.time()),
        }
        _write_json(_index_path(), idx)


def load_game(key):
    try:
        with open(os.path.join(DATA, key + ".json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def delete_game(key):
    with DATA_LOCK:
        try:
            os.remove(os.path.join(DATA, key + ".json"))
        except OSError:
            pass
        idx = _load_index()
        if idx.pop(key, None) is not None:
            _write_json(_index_path(), idx)


# ---- live sync (星陣 userscript -> here -> page) --------------------------
LIVE = {}                 # liveId -> latest state
LIVE_LOCK = threading.Lock()
LIVE_ID_RE = re.compile(r"^\d{1,20}$")
LIVE_MOVES_RE = re.compile(r"^-?\d+(,-?\d+)*$|^$")


def update_live(data):
    """Validate a payload forwarded by golaxy-bridge.user.js and publish it."""
    if data.get("source") != "golaxy":
        raise ValueError("unknown source")
    live_id = str(data.get("liveId", ""))
    moves = data.get("moves", "")
    info = data.get("info") or {}
    if not LIVE_ID_RE.match(live_id) or not isinstance(moves, str) or len(moves) > 5000 \
            or not LIVE_MOVES_RE.match(moves) or not isinstance(info, dict):
        raise ValueError("bad live payload")
    keep = ("name", "pb", "pw", "boardSize", "handicap", "rule", "komi", "moveNum",
            "gameResult", "liveStatus", "startTime")
    publish_live({
        "source": "golaxy", "liveId": live_id, "moves": moves,
        "info": {k: info.get(k) for k in keep},
        "updated": time.time(),
    })


def publish_live(state):
    """Store and relay a live-game state (from the 星陣 userscript or screen sync)."""
    with LIVE_LOCK:
        LIVE[state["liveId"]] = state
    HUB.broadcast("live", state)


def latest_live(max_age=6 * 3600):
    with LIVE_LOCK:
        states = sorted(LIVE.values(), key=lambda s: -s["updated"])
    return states[0] if states and time.time() - states[0]["updated"] < max_age else None


def list_models():
    d = CFG["modelsDir"]
    try:
        names = [n for n in os.listdir(d) if n.lower().endswith(MODEL_EXTS)]
    except OSError:
        return []
    return sorted(names, key=lambda n: -os.path.getsize(os.path.join(d, n)))


class Hub:
    """Server-sent-event subscribers shared by both engines."""

    def __init__(self):
        self.subs = set()
        self.lock = threading.Lock()

    def subscribe(self):
        q = queue.Queue(maxsize=4000)
        with self.lock:
            self.subs.add(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.subs.discard(q)
            left = len(self.subs)
        if left == 0:
            # Nobody is watching: stop burning the GPU.
            for eng in (ENGINE, PRE):
                try:
                    if eng.proc:
                        eng.send({"id": "_page_closed", "action": "terminate_all"})
                except Exception:
                    pass

    def broadcast(self, event, data):
        msg = "event: %s\ndata: %s\n\n" % (event, json.dumps(data, ensure_ascii=False))
        with self.lock:
            for q in list(self.subs):
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    pass


HUB = Hub()


class Engine:
    """One katago.exe analysis process.

    primary=True : the main engine (live analysis, model picked in the page);
                   its status drives the page's status chip.
    primary=False: the pre-pass engine (whole-game preliminary analysis with a
                   small fast model). Started on first use, queues requests until
                   ready, and shuts itself down after being idle for a while.
    """

    IDLE_SECONDS = 300

    def __init__(self, primary):
        self.primary = primary
        self.proc = None
        self.write_lock = threading.Lock()
        self.status = "stopped"
        self.detail = ""
        self.model = None
        self.pending = []
        self.last_active = time.time()

    def broadcast(self, event, data):
        HUB.broadcast(event, data)

    def status_payload(self):
        return {"status": self.status, "detail": self.detail, "model": self.model}

    def set_status(self, status, detail=""):
        if status == self.status and detail == self.detail:
            return
        self.status, self.detail = status, detail
        if self.primary:
            self.broadcast("status", self.status_payload())
        else:
            self.broadcast("prestatus", self.status_payload())
        if status == "ready":
            with self.write_lock:
                pending, self.pending = self.pending, []
            for obj in pending:
                self.send(obj)

    # ---- process -------------------------------------------------------
    def start(self, model):
        self.stop()
        path = os.path.join(CFG["modelsDir"], model)
        if not os.path.isfile(path):
            self.model = model
            self.set_status("error", "找不到模型檔：" + path)
            return
        cmd = [
            CFG["katago"], "analysis",
            "-model", path,
            "-config", os.path.join(BASE, CFG["analysisConfig"]),
        ]
        overrides = []
        threads = CFG.get("searchThreads", {})
        n = threads.get(model, threads.get("default"))
        if isinstance(n, int) and n > 0:
            overrides.append("numSearchThreadsPerAnalysisThread=%d" % n)
        if not self.primary:
            overrides.append("nnCacheSizePowerOfTwo=17")   # keep the helper engine's memory small
        if overrides:
            cmd += ["-override-config", ",".join(overrides)]
        self.model = model
        self.pending = []
        self.last_active = time.time()
        self.set_status("starting", "載入模型中…")
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            p = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=os.path.dirname(CFG["katago"]),
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                creationflags=flags,
            )
        except OSError as e:
            self.set_status("error", "無法啟動 KataGo：%s" % e)
            return
        if ASSIGN_TO_JOB:
            ASSIGN_TO_JOB(p)
        self.proc = p
        threading.Thread(target=self._read_out, args=(p,), daemon=True).start()
        threading.Thread(target=self._read_err, args=(p,), daemon=True).start()

    def stop(self):
        p, self.proc = self.proc, None
        if p and p.poll() is None:
            try:
                p.stdin.close()
                p.wait(5)
            except Exception:
                p.kill()

    def send(self, obj):
        self.last_active = time.time()
        if not self.primary:
            # Lazy start; hold requests until the engine is ready.
            if not self.proc or self.proc.poll() is not None:
                model = CFG.get("prepassModel")
                if not model:
                    raise RuntimeError("config.json 沒有設定 prepassModel")
                self.start(model)
            if self.status != "ready":
                with self.write_lock:
                    if self.status != "ready":
                        self.pending.append(obj)
                        return
        with self.write_lock:
            p = self.proc
            if not p or p.poll() is not None:
                raise RuntimeError("KataGo 尚未啟動")
            p.stdin.write(json.dumps(obj, separators=(",", ":")) + "\n")
            p.stdin.flush()

    def idle_watch(self):
        while True:
            time.sleep(30)
            if self.proc and time.time() - self.last_active > self.IDLE_SECONDS:
                print("[prepass] idle, shutting down", flush=True)
                self.stop()
                self.set_status("stopped", "")

    def _read_out(self, p):
        for line in p.stdout:
            line = line.strip()
            if not line:
                continue
            self.last_active = time.time()
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            self.broadcast("analysis", obj)
        if self.proc is p:
            self.set_status("stopped", "KataGo 已結束（代碼 %s）" % p.poll())

    def _read_err(self, p):
        tag = "[katago]" if self.primary else "[prepass]"
        for line in p.stderr:
            line = line.rstrip()
            if self.proc is not p or not line:
                continue
            print(tag, line, flush=True)
            if "ready to begin handling requests" in line:
                self.set_status("ready", "")
            elif self.status == "starting" and "uning" in line:
                self.set_status("starting", "首次使用此模型：正在調校 OpenCL，可能需要數分鐘…")


ENGINE = Engine(primary=True)    # live analysis (model chosen in the page)
PRE = Engine(primary=False)      # whole-game preliminary pass (fast small model)

try:   # screen sync (Windows only)
    import screensync
    SCREEN = screensync.ScreenSync(DATA, publish_live)
except Exception as _e:   # pragma: no cover
    SCREEN = None
    print("[screen] 畫面同步無法使用：", _e, flush=True)


# Several board pages can analyse at once. Query ids look like "<page>:q12", so the
# server knows which page owns which running query and can stop them when that page
# goes away (tab closed, crashed, reloaded) -- otherwise an endless live query would
# keep one of KataGo's analysis slots busy for nobody.
ACTIVE = {}                 # page id -> {query id: engine}
ACTIVE_LOCK = threading.Lock()


def _page_of(qid):
    return qid.split(":", 1)[0] if isinstance(qid, str) and ":" in qid else None


def track_query(eng, data):
    if data.get("action") == "terminate":
        tid = data.get("terminateId")
        page = _page_of(tid)
        if page:
            with ACTIVE_LOCK:
                ACTIVE.get(page, {}).pop(tid, None)
    elif "action" not in data:
        qid = data.get("id")
        page = _page_of(qid)
        if page:
            with ACTIVE_LOCK:
                ACTIVE.setdefault(page, {})[qid] = eng


def drop_page(page):
    with ACTIVE_LOCK:
        running = ACTIVE.pop(page, {})
    for qid, eng in running.items():
        try:
            if eng.proc:
                eng.send({"id": page + ":t-gone", "action": "terminate", "terminateId": qid})
        except Exception:
            pass


def engine_for(which):
    """Pre-pass requests go to the helper engine, unless the main engine already
    runs the same model (then there is no point in a second process)."""
    if which == "pre" and ENGINE.model != CFG.get("prepassModel"):
        return PRE
    return ENGINE


class Handler(BaseHTTPRequestHandler):
    server_version = "KataGoWeb/1.0"

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    # ---- helpers -------------------------------------------------------
    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        # Requiring application/json blocks cross-site "simple" form posts.
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            raise ValueError("Content-Type must be application/json")
        n = int(self.headers.get("Content-Length") or 0)
        if n > 30_000_000:
            raise ValueError("request too large")
        return json.loads(self.rfile.read(n).decode("utf-8"))

    # ---- routes --------------------------------------------------------
    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/state":
            return self._json(200, dict(ENGINE.status_payload(), models=list_models(),
                                        prepassModel=CFG.get("prepassModel")))
        if path == "/api/events":
            return self._events()
        if path == "/api/games":
            return self._json(200, list_games())
        if path == "/api/screen/state":
            return self._json(200, SCREEN.state() if SCREEN else {"status": "unavailable"})
        if path == "/api/screen/preview":   # the last capture of the 野狐 window (local only)
            png = SCREEN.preview_png() if SCREEN else None
            if not png:
                return self._json(404, {"error": "no preview"})
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(png)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(png)
            return
        if path.startswith("/api/games/"):
            key = path[len("/api/games/"):]
            rec = load_game(key) if KEY_RE.match(key) else None
            return self._json(200, rec) if rec is not None else self._json(404, {"error": "not found"})
        if path == "/":
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            return self._json(404, {"error": "not found"})
        with open(full, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(os.path.splitext(full)[1], "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            data = self._read_json()
        except Exception as e:
            return self._json(400, {"error": str(e)})
        if path == "/api/send":
            which = "pre" if "engine=pre" in urlparse(self.path).query else "main"
            try:
                eng = engine_for(which)
                eng.send(data)
                track_query(eng, data)
            except Exception as e:
                return self._json(503, {"error": str(e)})
            return self._json(200, {"ok": True})
        if path.startswith("/api/screen/"):
            if not SCREEN:
                return self._json(503, {"error": "畫面同步無法使用"})
            action = path[len("/api/screen/"):]
            try:
                if action == "detect":
                    size = int(data.get("size", 19))
                    hwnd = data.get("hwnd")
                    if size not in (9, 13, 19) or (hwnd is not None and not isinstance(hwnd, int)):
                        raise ValueError("bad detect request")
                    return self._json(200, SCREEN.detect(hwnd, size))
                if action == "calibrate":
                    box = data.get("box")
                    size = int(data.get("size", 19))
                    if not (isinstance(box, list) and len(box) == 4) or size not in (9, 13, 19):
                        raise ValueError("bad calibrate request")
                    return self._json(200, SCREEN.calibrate(box, size))
                if action == "start":
                    SCREEN.start(replay=bool(data.get("replay", True)))
                    return self._json(200, SCREEN.state())
                if action == "stop":
                    SCREEN.stop()
                    return self._json(200, SCREEN.state())
            except (ValueError, RuntimeError) as e:
                return self._json(400, {"error": str(e)})
            return self._json(404, {"error": "not found"})
        if path == "/api/live":
            try:
                update_live(data)
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            return self._json(200, {"ok": True})
        if path.startswith("/api/games/"):
            rest = path[len("/api/games/"):]
            key, _, action = rest.partition("/")
            if not KEY_RE.match(key):
                return self._json(400, {"error": "bad key"})
            if action == "delete":
                delete_game(key)
                return self._json(200, {"ok": True})
            try:
                save_game(key, data.get("meta", {}), data.get("record", {}))
            except Exception as e:
                return self._json(500, {"error": str(e)})
            return self._json(200, {"ok": True})
        if path == "/api/model":
            model = str(data.get("model", ""))
            if model not in list_models():
                return self._json(400, {"error": "unknown model"})
            threading.Thread(target=ENGINE.start, args=(model,), daemon=True).start()
            return self._json(200, {"ok": True})
        return self._json(404, {"error": "not found"})

    def _events(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        page = (parse_qs(urlparse(self.path).query).get("page") or [None])[0]
        if page is not None and not re.fullmatch(r"[a-z0-9]{1,16}", page):
            page = None
        q = HUB.subscribe()
        try:
            first = "event: status\ndata: %s\n\n" % json.dumps(ENGINE.status_payload(), ensure_ascii=False)
            live = latest_live()
            if live:
                first += "event: live\ndata: %s\n\n" % json.dumps(live, ensure_ascii=False)
            self.wfile.write(first.encode("utf-8"))
            self.wfile.flush()
            while True:
                try:
                    msg = q.get(timeout=15)
                except queue.Empty:
                    msg = ": keepalive\n\n"
                self.wfile.write(msg.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            HUB.unsubscribe(q)
            if page:
                drop_page(page)   # that page is gone (or will re-request after reconnecting)


class Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second copy bind the same port silently.
    allow_reuse_address = os.name != "nt"
    daemon_threads = True


def main():
    host, port = CFG.get("host", "127.0.0.1"), int(CFG.get("port", 8765))
    if "--port" in sys.argv:
        port = int(sys.argv[sys.argv.index("--port") + 1])
    url = "http://%s:%d/" % (host, port)
    try:
        httpd = Server((host, port), Handler)
    except OSError:
        print("KataGo 網頁棋盤已經在執行中，直接開啟：", url, flush=True)
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        return

    models = list_models()
    model = CFG.get("defaultModel")
    if model not in models and models:
        model = models[0]
    if model:
        ENGINE.start(model)
    else:
        ENGINE.set_status("error", "模型資料夾裡沒有模型：" + CFG["modelsDir"])
    threading.Thread(target=PRE.idle_watch, daemon=True).start()

    print("KataGo 網頁棋盤：", url, flush=True)
    print("關閉這個視窗即可結束。", flush=True)
    if "--no-browser" not in sys.argv:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        ENGINE.stop()
        PRE.stop()


if __name__ == "__main__":
    main()
