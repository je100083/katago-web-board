"""Screen sync: follow a game shown in another program (e.g. 野狐 / Fox) by
reading the board from the screen.

Everything stays on this computer: the screen is captured into memory, the
19x19 points are classified (black / white / empty), and new moves are worked
out by comparing successive boards. Nothing is saved or sent anywhere except to
the local web page.

Windows only (GDI via ctypes); no third-party packages.
"""
import ctypes
import itertools
import json
import os
import re
import struct
import threading
import time
import zlib
from ctypes import wintypes

# ---------------------------------------------------------------- screen capture
_user32 = ctypes.WinDLL("user32", use_last_error=True)
_gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
try:   # capture in real pixels, not DPI-scaled ones
    ctypes.WinDLL("shcore").SetProcessDpiAwareness(2)
except Exception:
    try:
        _user32.SetProcessDPIAware()
    except Exception:
        pass

for _f in (_user32.GetDC, _gdi32.CreateCompatibleDC, _gdi32.CreateCompatibleBitmap, _gdi32.SelectObject):
    _f.restype = wintypes.HANDLE
_user32.GetDC.argtypes = [wintypes.HWND]
_user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HANDLE]
_gdi32.CreateCompatibleDC.argtypes = [wintypes.HANDLE]
_gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_int]
_gdi32.SelectObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
_gdi32.GetDIBits.argtypes = [wintypes.HANDLE, wintypes.HANDLE, wintypes.UINT, wintypes.UINT,
                             ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
_gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
_gdi32.DeleteDC.argtypes = [wintypes.HANDLE]


class _BMIH(ctypes.Structure):
    _fields_ = [("biSize", wintypes.DWORD), ("biWidth", ctypes.c_long), ("biHeight", ctypes.c_long),
                ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", ctypes.c_long),
                ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", wintypes.DWORD),
                ("biClrImportant", wintypes.DWORD)]


class Image:
    """BGRA pixels, top-down; (left, top) is where the image starts in its coordinate space."""

    def __init__(self, left, top, w, h, data):
        self.left, self.top, self.w, self.h, self.data = left, top, w, h, data

    def rgb(self, x, y):
        """Pixel at (x, y) in the image's coordinate space."""
        x, y = int(x) - self.left, int(y) - self.top
        if not (0 <= x < self.w and 0 <= y < self.h):
            return (0, 0, 0)
        i = (y * self.w + x) * 4
        d = self.data
        return d[i + 2], d[i + 1], d[i]


# ---------------------------------------------------------------- capturing one window (even when covered)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
_user32.EnumWindows.argtypes = [_WNDENUMPROC, wintypes.LPARAM]
_user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
_user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
_user32.IsWindowVisible.argtypes = [wintypes.HWND]
_user32.IsWindow.argtypes = [wintypes.HWND]
_user32.IsIconic.argtypes = [wintypes.HWND]
_user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
_user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
_user32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HANDLE, wintypes.UINT]
_kernel32.OpenProcess.restype = wintypes.HANDLE
_kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                 ctypes.POINTER(wintypes.DWORD)]
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]


def _exe_name(hwnd):
    pid = wintypes.DWORD()
    _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    h = _kernel32.OpenProcess(0x1000, False, pid.value)   # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return ""
    try:
        buf, n = ctypes.create_unicode_buffer(520), wintypes.DWORD(520)
        if _kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
            return os.path.basename(buf.value)
        return ""
    finally:
        _kernel32.CloseHandle(h)


def _client_size(hwnd):
    r = wintypes.RECT()
    _user32.GetClientRect(hwnd, ctypes.byref(r))
    return r.right - r.left, r.bottom - r.top


def list_windows():
    """Visible top-level windows big enough to hold a board: [{hwnd, title, exe, w, h, iconic}]."""
    out = []

    def cb(hwnd, _):
        if _user32.IsWindowVisible(hwnd):
            n = _user32.GetWindowTextLengthW(hwnd)
            if n:
                buf = ctypes.create_unicode_buffer(n + 1)
                _user32.GetWindowTextW(hwnd, buf, n + 1)
                w, h = _client_size(hwnd)
                iconic = bool(_user32.IsIconic(hwnd))
                if iconic or (w >= 300 and h >= 300):
                    out.append({"hwnd": int(hwnd), "title": buf.value, "exe": _exe_name(hwnd),
                                "w": w, "h": h, "iconic": iconic})
        return True

    _user32.EnumWindows(_WNDENUMPROC(cb), 0)
    return out


# 野狐 game-room windows look like "> [高級房1] > 46530號大賽房 觀戰中[第91手] - 大賽".
_FOX_TITLE = re.compile(r"野狐|高[級级]房|[觀观][戰战]中|[對对]局中|[號号](?:大[賽赛]|直播)?房")
_ROOM_TITLE = re.compile(r"[觀观][戰战]中|[對对]局中")
_WATCHING = re.compile(r"[觀观][戰战]中")      # replaying is only done while WATCHING, never while playing
_MOVE_NO = re.compile(r"第\s*(\d{1,3})\s*手")


def is_fox(win):
    return bool(_FOX_TITLE.search(win["title"])) or "fox" in win["exe"].lower()


def fox_rank(win):
    """Prefer: not minimized, an open game room (觀戰中 / 對局中) over the lobby,
    the real 野狐 program (foxwq.exe) over look-alike titles, then the bigger window."""
    return (not win["iconic"], bool(_ROOM_TITLE.search(win["title"])),
            "fox" in win["exe"].lower(), win["w"] * win["h"])


def window_title(hwnd):
    hwnd = wintypes.HWND(hwnd)
    n = _user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    _user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def _room_name(title):
    """"> [高級房1] > 46530號大賽房 觀戰中[第91手] - 大賽" -> "46530號大賽房 - 大賽"."""
    t = re.sub(r"[觀观][戰战]中|[對对]局中|\[?第\s*\d+\s*手\]?|\[[^\]]*\]|^野狐[圍围]棋", "", title or "")
    t = re.sub(r"\s*>\s*", " ", t)
    return re.sub(r"\s+", " ", t).strip(" -")


def title_move(title):
    """The move number 野狐 shows in the title ("第91手"), or None."""
    m = _MOVE_NO.search(title or "")
    return int(m.group(1)) if m else None


_user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
_user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_int, ctypes.c_int, wintypes.UINT]


def restore_behind(hwnd):
    """Un-minimize a window WITHOUT bringing it to the front, and put it behind all
    other windows: it can be read again but does not cover what the user is looking at."""
    h = wintypes.HWND(hwnd)
    _user32.ShowWindow(h, 4)                                       # SW_SHOWNOACTIVATE
    _user32.SetWindowPos(h, wintypes.HWND(1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010)   # HWND_BOTTOM, no move/size/activate
    for _ in range(20):                                            # give it a moment to repaint
        if not _user32.IsIconic(h):
            break
        time.sleep(0.05)
    time.sleep(0.4)


_user32.ChildWindowFromPointEx.restype = wintypes.HWND
_user32.ChildWindowFromPointEx.argtypes = [wintypes.HWND, wintypes.POINT, wintypes.UINT]
_user32.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
_user32.ScreenToClient.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
_user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]


def post_click(hwnd, x, y):
    """Click (x, y) of a window's client area by POSTING mouse messages to the control
    there. The real mouse cursor is not moved, and the window may be covered."""
    top = wintypes.HWND(hwnd)
    cur = top
    while True:   # the deepest visible child under the point
        p = wintypes.POINT(int(x), int(y))
        _user32.ClientToScreen(top, ctypes.byref(p))
        _user32.ScreenToClient(cur, ctypes.byref(p))
        child = _user32.ChildWindowFromPointEx(cur, p, 1 | 4)   # skip invisible / transparent
        if not child or child == cur:
            break
        cur = child
    lp = (p.y << 16) | (p.x & 0xFFFF)
    _user32.PostMessageW(cur, 0x0200, 0, lp)   # WM_MOUSEMOVE
    _user32.PostMessageW(cur, 0x0201, 1, lp)   # WM_LBUTTONDOWN
    _user32.PostMessageW(cur, 0x0202, 0, lp)   # WM_LBUTTONUP


def capture_window(hwnd):
    """Render a window's client area into an Image (window-relative coordinates).
    Works when the window is covered by others; not when it is minimized."""
    hwnd = wintypes.HWND(hwnd)
    if not _user32.IsWindow(hwnd):
        raise RuntimeError("找不到野狐視窗（可能已關閉）")
    if _user32.IsIconic(hwnd):
        raise RuntimeError("野狐視窗被縮小了：請把它還原（可以被這個網頁蓋住，但不能縮小），或按「偵測野狐」自動還原到背景")
    w, h = _client_size(hwnd)
    if w <= 0 or h <= 0:
        raise RuntimeError("野狐視窗大小是 0")
    hdc = _user32.GetDC(None)
    mem = _gdi32.CreateCompatibleDC(hdc)
    bmp = _gdi32.CreateCompatibleBitmap(hdc, w, h)
    old = _gdi32.SelectObject(mem, bmp)
    try:
        # PW_CLIENTONLY | PW_RENDERFULLCONTENT: ask the window to draw itself, even off-screen.
        if not _user32.PrintWindow(hwnd, mem, 1 | 2):
            raise RuntimeError("無法擷取野狐視窗")
        hdr = _BMIH()
        hdr.biSize = ctypes.sizeof(_BMIH)
        hdr.biWidth, hdr.biHeight = w, -h
        hdr.biPlanes, hdr.biBitCount = 1, 32
        buf = ctypes.create_string_buffer(w * h * 4)
        _gdi32.GetDIBits(mem, bmp, 0, h, buf, ctypes.byref(hdr), 0)
        return Image(0, 0, w, h, buf.raw)
    finally:
        _gdi32.SelectObject(mem, old)
        _gdi32.DeleteObject(bmp)
        _gdi32.DeleteDC(mem)
        _user32.ReleaseDC(None, hdc)


def to_png(img, step=1):
    """Encode an Image as PNG (optionally keeping every `step`-th pixel)."""
    w, h, d = img.w, img.h, img.data
    ow = (w + step - 1) // step
    rows = []
    for y in range(0, h, step):
        row = d[y * w * 4:(y + 1) * w * 4]
        b, g, r = row[0::4 * step], row[1::4 * step], row[2::4 * step]
        rgb = bytearray(ow * 3)
        rgb[0::3], rgb[1::3], rgb[2::3] = r, g, b
        rows.append(b"\x00" + bytes(rgb))
    oh = len(rows)

    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", ow, oh, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 1)) + chunk(b"IEND", b""))


# ---------------------------------------------------------------- board recognition
def _lum(c):
    return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]


def detect_grid(img, box, size):
    """Find the outermost grid lines inside a rough box drawn around the board.
    A grid line is a thin dark line with bright board colour just above/below it."""
    x, y, w, h = box

    def dark_thin(c, a, b):
        return _lum(c) < 115 and _lum(a) > 150 and _lum(b) > 150

    rows, cols = [], []
    for yy in range(y + 3, y + h - 3):
        rows.append((yy, sum(1 for xx in range(x, x + w, 2)
                             if dark_thin(img.rgb(xx, yy), img.rgb(xx, yy - 3), img.rgb(xx, yy + 3)))))
    for xx in range(x + 3, x + w - 3):
        cols.append((xx, sum(1 for yy in range(y, y + h, 2)
                             if dark_thin(img.rgb(xx, yy), img.rgb(xx - 3, yy), img.rgb(xx + 3, yy)))))

    def outer(lines):
        best = max(s for _, s in lines) if lines else 0
        strong = [p for p, s in lines if best and s >= 0.35 * best]
        if len(strong) < 2:
            return None
        lo, hi = min(strong), max(strong)
        # A line can be 2px thick: take the centre of each edge band.
        lo_band = [p for p in strong if p <= lo + 2]
        hi_band = [p for p in strong if p >= hi - 2]
        return sum(lo_band) / len(lo_band), sum(hi_band) / len(hi_band)

    r, c = outer(rows), outer(cols)
    if not r or not c:
        raise ValueError("找不到棋盤格線，請把框框畫得剛好包住整個棋盤")
    (y0, y1), (x0, x1) = r, c
    sx, sy = (x1 - x0) / (size - 1), (y1 - y0) / (size - 1)
    if sx < 8 or abs(sx - sy) > 0.06 * sx:
        raise ValueError("偵測到的格線不是正方形棋盤（%.1f × %.1f），請重新框選或確認路數" % (sx, sy))
    return {"x0": x0, "y0": y0, "x1": x1, "y1": y1, "size": size}


def find_board(img, size=19):
    """Locate the board without any help: the largest roughly-square block of
    board-coloured (yellow/wood) pixels, then the grid lines inside it."""
    step = 4
    cw, ch = img.w // step, img.h // step

    def woody(c):
        r, g, b = c
        return r > 170 and g > 130 and b < 175 and r - b > 55

    mask = [[woody(img.rgb(img.left + x * step, img.top + y * step)) for x in range(cw)] for y in range(ch)]
    # Stones and grid lines punch holes in the wood: close them with a 2-cell dilation.
    grow = [[False] * cw for _ in range(ch)]
    for y in range(ch):
        for x in range(cw):
            if mask[y][x]:
                for yy in range(max(0, y - 2), min(ch, y + 3)):
                    row = grow[yy]
                    for xx in range(max(0, x - 2), min(cw, x + 3)):
                        row[xx] = True
    seen = [[False] * cw for _ in range(ch)]
    best = None
    for y in range(ch):
        for x in range(cw):
            if not grow[y][x] or seen[y][x]:
                continue
            stack, x0, x1, y0, y1, cnt = [(x, y)], x, x, y, y, 0
            seen[y][x] = True
            while stack:
                cx, cy = stack.pop()
                cnt += 1
                x0, x1, y0, y1 = min(x0, cx), max(x1, cx), min(y0, cy), max(y1, cy)
                for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                    if 0 <= nx < cw and 0 <= ny < ch and grow[ny][nx] and not seen[ny][nx]:
                        seen[ny][nx] = True
                        stack.append((nx, ny))
            bw, bh = x1 - x0 + 1, y1 - y0 + 1
            # A board is square-ish, big, and mostly filled (wood + stones).
            if bw * step >= 150 and 0.8 <= bw / bh <= 1.25 and cnt >= 0.55 * bw * bh:
                if not best or bw * bh > best[4] * best[5]:
                    best = (x0, y0, x1, y1, bw, bh)
    if not best:
        raise ValueError("在視窗裡找不到棋盤（沒有看到木紋色的方形區域）")
    x0, y0, x1, y1 = best[:4]
    if x0 <= 0 or y0 <= 0 or x1 >= cw - 1 or y1 >= ch - 1:
        raise ValueError("棋盤被野狐視窗的邊緣切到了：請把野狐視窗放大，讓整個棋盤都露出來")
    box = (img.left + x0 * step - step, img.top + y0 * step - step,
           (x1 - x0 + 3) * step, (y1 - y0 + 3) * step)
    return detect_grid(img, box, size)


def find_controls(img, grid):
    """Find 野狐's replay buttons below the board: |◀ ◀◀ ◀ ▶ ▶▶ ▶| and GO all have green
    icons/text. Returns {'first','prev','next','last'} -> (x, y) client points, or None."""
    sp = (grid["x1"] - grid["x0"]) / (grid["size"] - 1)
    y0, y1 = int(grid["y1"] + 0.4 * sp), int(min(img.h - 1, grid["y1"] + 3.5 * sp))
    x0, x1 = int(max(0, grid["x0"] - 4 * sp)), int(min(img.w - 1, grid["x1"]))
    cols = {}
    for y in range(y0, y1):
        for x in range(x0, x1):
            r, g, b = img.rgb(x, y)
            if g > 140 and g - r > 50 and g - b > 50:
                cols.setdefault(x, []).append(y)
    if not cols:
        return None
    blobs, cur = [], [min(cols)]
    for x in sorted(cols)[1:]:
        if x - cur[-1] > 6:          # a gap between icons
            blobs.append(cur)
            cur = []
        cur.append(x)
    blobs.append(cur)
    blobs = [b for b in blobs if sum(len(cols[x]) for x in b) >= 8]   # ignore specks
    if len(blobs) < 6:
        return None
    pts = []
    for b in blobs:
        ys = [y for x in b for y in cols[x]]
        pts.append(((b[0] + b[-1]) / 2.0, sum(ys) / len(ys)))
    first, _ffb, prev, nxt, _fff, last = pts[:6]
    return {"first": first, "prev": prev, "next": nxt, "last": last}


def read_board(img, grid):
    """Classify every point. Returns (board, last_move, unknown_count).
    board: list of 0 empty / 1 black / 2 white, row-major from the top-left."""
    n = grid["size"]
    sp = (grid["x1"] - grid["x0"]) / (n - 1)
    r_in, r_out = 0.13 * sp, 0.33 * sp
    k = int(r_out) + 1
    offs = [(dx, dy) for dx in range(-k, k + 1) for dy in range(-k, k + 1)
            if r_in * r_in <= dx * dx + dy * dy <= r_out * r_out]
    board, last, unknown, last_score = [], None, 0, 0.0
    for r in range(n):
        for c in range(n):
            cx, cy = grid["x0"] + c * sp, grid["y0"] + r * sp
            nb = nw = ny = 0
            for dx, dy in offs:
                R, G, B = img.rgb(cx + dx, cy + dy)
                lum = 0.299 * R + 0.587 * G + 0.114 * B
                sat = max(R, G, B) - min(R, G, B)
                if lum < 100:
                    nb += 1
                elif lum > 165 and sat < 45:
                    nw += 1
                elif sat >= 45 and R > 150:
                    ny += 1
            t = float(len(offs))
            fb, fw, fy = nb / t, nw / t, ny / t
            if fb > 0.5:
                v, odd = 1, fw
            elif fw > 0.5:
                v, odd = 2, fb
            elif fy > 0.5:
                v, odd = 0, 0.0
            else:
                v, odd = 0, 0.0
                unknown += 1
            # The last-move marker shows up as a patch of the opposite colour on a stone.
            if v and odd > 0.12 and odd > last_score:
                last, last_score = r * n + c, odd
            board.append(v)
    return board, last, unknown


# ---------------------------------------------------------------- rules (to explain board changes)
def _neighbors(i, n):
    x, y = i % n, i // n
    if x > 0: yield i - 1
    if x < n - 1: yield i + 1
    if y > 0: yield i - n
    if y < n - 1: yield i + n


def _group(b, i, n):
    col, seen, stack, libs = b[i], {i}, [i], False
    while stack:
        p = stack.pop()
        for q in _neighbors(p, n):
            if b[q] == 0:
                libs = True
            elif b[q] == col and q not in seen:
                seen.add(q)
                stack.append(q)
    return seen, libs


def play(b, i, col, n):
    """Board after `col` plays at i (with captures), or None if illegal."""
    if b[i]:
        return None
    b = list(b)
    b[i] = col
    for q in _neighbors(i, n):
        if b[q] == 3 - col:
            g, libs = _group(b, q, n)
            if not libs:
                for s in g:
                    b[s] = 0
    if not _group(b, i, n)[1]:
        return None
    return b


def explain(prev, cur, n, to_move):
    """Find 1-3 moves that turn `prev` into `cur`. Returns [(colour, index), ...] or None."""
    added = [i for i in range(n * n) if not prev[i] and cur[i]]
    if not added or len(added) > 3:
        return None
    fallback = None
    for order in itertools.permutations(added):
        b, seq = prev, []
        for i in order:
            b = play(b, i, cur[i], n)
            if b is None:
                break
            seq.append((cur[i], i))
        if b is None or b != cur:
            continue
        # Prefer the order that alternates colours starting with the side to move.
        if all(c == (to_move if k % 2 == 0 else 3 - to_move) for k, (c, _) in enumerate(seq)):
            return seq
        if fallback is None:
            fallback = seq
    return fallback


# ---------------------------------------------------------------- replay scan
def replay_scan(hwnd, grid, controls, total, progress, cancelled):
    """Read the whole game so far by replaying it in 野狐: press |◀, then ▶ one move at a
    time, reading the board after each step, and finally ▶| to go back to the live position.
    Returns (start_board, moves) or None if anything looks wrong."""
    n = grid["size"]

    def read():
        return read_board(capture_window(hwnd), grid)[0]

    def press_and_wait(button, before, timeout=2.5):
        post_click(hwnd, *controls[button])
        t = time.time()
        while time.time() - t < timeout:
            time.sleep(0.04)
            b = read()
            if b != before:
                time.sleep(0.05)             # let a half-drawn frame finish
                b2 = read()
                return b2 if b2 == b else read()
        return before

    try:
        live = read()
        board = press_and_wait("first", live)
        start = list(board)
        moves, boards = [], [tuple(board)]
        stones = sum(1 for v in start if v)
        to_move = 2 if stones and start.count(2) == 0 else 1   # handicap stones: white plays first
        misses = 0
        while not cancelled() and (total is None or len(moves) < total):
            nb = press_and_wait("next", board)
            if nb == board:
                misses += 1
                if misses >= 2:              # ▶ no longer changes anything: we are at the end
                    break
                continue
            misses = 0
            seq = explain(board, nb, n, to_move)
            if not seq:
                return None                  # a change we cannot explain: give up safely
            moves.extend(seq)
            to_move = 3 - seq[-1][0]
            board = nb
            boards.append(tuple(nb))
            progress(len(moves), total)
        if cancelled():
            return None
        return start, moves, boards
    finally:
        post_click(hwnd, *controls["last"])  # always return 野狐 to the live position
        time.sleep(0.8)


# ---------------------------------------------------------------- sync loop
class ScreenSync:
    INTERVAL = 1.0

    def __init__(self, data_dir, publish):
        self.path = os.path.join(data_dir, "screensync.json")
        self.publish = publish          # callback(state_dict)
        self.cfg = self._load()
        self.lock = threading.Lock()
        self.thread = None
        self.running = False
        self.status = "idle"
        self.detail = ""
        self.session = None

    # -- settings -------------------------------------------------------
    def _load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def _save(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(self.cfg, f)

    # -- finding the window and the board ------------------------------------
    def detect(self, hwnd=None, size=19):
        """One click: find the 野狐 window (or the one the user picked), capture it,
        locate the board and remember everything. Coordinates are window-relative,
        so moving the window later is fine."""
        wins = list_windows()
        if hwnd is None:
            foxes = [w for w in wins if is_fox(w)]
            if not foxes:
                return {"found": False, "windows": [w for w in wins if not w["iconic"]]}
            win = max(foxes, key=fox_rank)
        else:
            win = next((w for w in wins if w["hwnd"] == int(hwnd)), None)
            if not win:
                raise RuntimeError("找不到這個視窗，請按「重新偵測」")
        restored = False
        if _user32.IsIconic(wintypes.HWND(win["hwnd"])):
            restore_behind(win["hwnd"])     # minimized windows can't be read: bring it back, behind
            restored = True
        img = capture_window(win["hwnd"])
        self.last_img = img
        grid = find_board(img, size)
        self.cfg = {"mode": "window", "exe": win["exe"], "title": win["title"],
                    "client": [img.w, img.h], "size": size, "grid": grid}
        self.hwnd = win["hwnd"]
        self._save()
        result = self._detect_result(img, grid, win)
        result["restored"] = restored
        return result

    def calibrate(self, box, size):
        """Fallback when automatic finding fails: a rough box drawn on the window preview."""
        img = getattr(self, "last_img", None)
        if not img or not self.cfg:
            raise RuntimeError("請先偵測視窗")
        grid = detect_grid(img, tuple(int(v) for v in box), size)
        self.cfg.update({"grid": grid, "size": size, "client": [img.w, img.h]})
        self._save()
        return self._detect_result(img, grid, {"title": self.cfg.get("title"), "exe": self.cfg.get("exe")})

    @staticmethod
    def _detect_result(img, grid, win):
        board, last, unknown = read_board(img, grid)
        return {"found": True, "window": {"title": win.get("title"), "exe": win.get("exe"),
                                          "room": _room_name(win.get("title")), "move": title_move(win.get("title"))},
                "image": {"w": img.w, "h": img.h}, "grid": grid,
                "black": board.count(1), "white": board.count(2), "unknown": unknown, "last": last}

    def preview_png(self):
        img = getattr(self, "last_img", None)
        return to_png(img, 1) if img else None

    # -- reading ----------------------------------------------------------
    def _window(self):
        """The window we follow: the remembered handle, or find it again by program / title."""
        h = getattr(self, "hwnd", None)
        if h and _user32.IsWindow(wintypes.HWND(h)):
            return h
        wins = list_windows()
        same = [w for w in wins if self.cfg.get("exe") and w["exe"] == self.cfg["exe"]] or \
               [w for w in wins if is_fox(w)]
        if not same:
            raise RuntimeError("找不到野狐視窗，請開啟野狐")
        self.hwnd = max(same, key=fox_rank)["hwnd"]
        return self.hwnd

    def _read(self):
        hwnd = self._window()
        self.title_now = window_title(hwnd)   # e.g. "> [高級房1] > 46530號大賽房 觀戰中[第91手] - 大賽"
        img = capture_window(hwnd)
        g, size = self.cfg["grid"], self.cfg.get("size", 19)
        if [img.w, img.h] != self.cfg.get("client"):
            # Window resized: the board moved/scaled, find it again.
            g = find_board(img, size)
            self.cfg.update({"grid": g, "client": [img.w, img.h]})
            self._save()
        result = read_board(img, g)
        if result[2] > 8 and time.time() - getattr(self, "_last_refind", 0) > 10:
            # Many unreadable points: the layout may have changed (another room, panel opened…).
            self._last_refind = time.time()
            try:
                g2 = find_board(img, size)
                if g2 != g:
                    self.cfg["grid"] = g2
                    self._save()
                    result = read_board(img, g2)
            except ValueError:
                pass
        return result

    def state(self):
        cfg = self.cfg if self.cfg and self.cfg.get("mode") == "window" else None
        return {"status": self.status, "detail": self.detail, "calibrated": bool(cfg),
                "running": self.running, "window": cfg and cfg.get("title")}

    def _set(self, status, detail=""):
        self.status, self.detail = status, detail

    # -- control ----------------------------------------------------------
    def start(self, replay=True):
        if not self.cfg or self.cfg.get("mode") != "window":
            raise RuntimeError("請先按「偵測野狐」")
        with self.lock:
            if self.running:
                return
            self.replay = replay
            self.running = True
            self.session = None
            self.gen = getattr(self, "gen", 0) + 1   # an older loop still sleeping will see this and exit
            self.thread = threading.Thread(target=self._loop, args=(self.gen,), daemon=True)
            self.thread.start()

    def stop(self):
        with self.lock:
            self.running = False
            self.gen = getattr(self, "gen", 0) + 1
        self._set("idle", "")

    def _new_session(self, board, last):
        n = self.cfg["grid"]["size"]
        title = getattr(self, "title_now", "")
        start_move = title_move(title)     # moves already played when we start ("第91手")
        if last is not None:               # the last-move marker on the board is the best clue
            to_move = 3 - board[last]
        elif start_move is not None:       # otherwise the title's move number (no handicap assumed)
            to_move = 1 if start_move % 2 == 0 else 2
        else:                              # equal stone counts usually means black to play
            to_move = 1 if board.count(1) <= board.count(2) else 2
        self.session = {
            "id": "screen-%d" % int(time.time() * 1000),
            "size": n, "setup": list(board), "to_move_at_start": to_move,
            "start_move": start_move or 0, "title": title,
            "moves": [], "boards": [tuple(board)], "board": list(board), "to_move": to_move,
        }

    def _begin(self, board, last, gen):
        """Start a session. While WATCHING a game (觀戰中, never while playing), first replay
        it in 野狐 to learn the whole move order; otherwise start from the current position."""
        title = getattr(self, "title_now", "")
        tried = False
        if getattr(self, "replay", False) and _WATCHING.search(title):
            tried = True
            res = self._replay(gen)
            if res:
                start, moves, boards = res
                n = self.cfg["grid"]["size"]
                first = 2 if start.count(1) and not start.count(2) else 1
                self.session = {
                    "id": "screen-%d" % int(time.time() * 1000),
                    "size": n, "setup": list(start), "to_move_at_start": first,
                    "start_move": 0, "title": title,
                    "moves": list(moves), "boards": list(boards), "board": list(boards[-1]),
                    "to_move": 3 - moves[-1][0] if moves else first,
                }
                # Moves played while we were replaying: catch up, or start over if too many.
                cur = self._read()[0]
                s = self.session
                if cur != s["board"]:
                    seq = explain(s["board"], cur, n, s["to_move"])
                    if seq:
                        s["moves"].extend(seq)
                        s["board"], s["to_move"] = list(cur), 3 - seq[-1][0]
                        s["boards"].append(tuple(cur))
                    else:
                        self.session = None
                        self._set("running", "讀取手順期間盤面變化太大，改為從目前盤面開始同步")
                if self.session:
                    self._set("running", "同步中（已讀取完整手順，共 %d 手）" % len(self.session["moves"]))
                    return
        self._new_session(board, last)
        if not tried:                 # after a failed replay, keep its explanation on screen
            self._set("running", "同步中")

    def _replay(self, gen):
        hwnd = self._window()
        g = self.cfg["grid"]
        controls = find_controls(capture_window(hwnd), g)
        if not controls:
            self._set("running", "找不到野狐的重播按鈕，改為從目前盤面開始同步")
            return None
        total = title_move(getattr(self, "title_now", ""))
        self._set("replay", "正在讀取前面的手順…（野狐畫面會快速重播一次）")

        def progress(k, tot):
            self._set("replay", "正在讀取前面的手順：%d / %s（野狐畫面會快速重播一次）" % (k, tot or "?"))

        res = replay_scan(hwnd, g, controls, total, progress, lambda: not self.running or gen != self.gen)
        if not res:
            self._set("running", "讀取前面的手順失敗，改為從目前盤面開始同步")
        return res

    def _publish(self):
        s = self.session
        n = s["size"]
        self.publish({
            "source": "screen", "liveId": s["id"],
            "setup": {"B": [i for i in range(n * n) if s["setup"][i] == 1],
                      "W": [i for i in range(n * n) if s["setup"][i] == 2]},
            "firstColor": "B" if s["to_move_at_start"] == 1 else "W",
            "moves": [["B" if c == 1 else "W", i] for c, i in s["moves"]],
            # startMove: 野狐's move number when sync began, so move numbers can match 野狐.
            "info": {"boardSize": n, "name": _room_name(s["title"]) or "畫面同步",
                     "moveNum": s["start_move"] + len(s["moves"]), "startMove": s["start_move"],
                     "titleMove": title_move(getattr(self, "title_now", ""))},
            "updated": time.time(),
        })

    def _loop(self, gen):
        pending, pending_count = None, 0
        while self.running and gen == self.gen:
            t0 = time.time()
            try:
                board, last, unknown = self._read()
            except (RuntimeError, ValueError) as e:   # minimized, closed, board not found…
                self._set("hidden", str(e))
                pending = None
                time.sleep(2)
                continue
            except Exception as e:   # e.g. screen locked
                self._set("error", "無法擷取野狐視窗：%s" % e)
                time.sleep(2)
                continue
            if unknown > 8:
                self._set("hidden", "看不清楚棋盤：野狐可能切到了別的畫面，回到觀戰棋盤後會繼續")
                pending = None
            elif self.session is None:
                self._begin(board, last, gen)
                if gen != self.gen or not self.running:
                    break
                self._publish()
            elif board != pending:
                pending, pending_count = board, 1     # wait for the same reading twice (no half-drawn frames)
            else:
                pending_count += 1
                s = self.session
                if pending_count == 2 and board != s["board"]:
                    seq = explain(s["board"], board, s["size"], s["to_move"])
                    if seq:
                        s["moves"].extend(seq)
                        s["board"] = list(board)
                        s["boards"].append(tuple(board))
                        s["to_move"] = 3 - seq[-1][0]
                        self._set("running", "同步中")
                        self._publish()
                    elif tuple(board) in s["boards"]:
                        self._set("running", "你正在野狐上翻看前面的棋步，回到最新一手後會繼續同步")
                    else:
                        # Can't be explained by a few moves (new game, jumped far ahead…): start over.
                        self._begin(board, last, gen)
                        if gen != self.gen or not self.running:
                            break
                        if not self.detail.startswith("同步中（已讀取"):
                            self._set("running", "盤面變化太大，已重新開始同步")
                        self._publish()
            time.sleep(max(0.1, self.INTERVAL - (time.time() - t0)))
