# -*- coding: utf-8 -*-
"""主力雷达 · 个股实时盯盘（本地网页看板，无第三方依赖）"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from radar import fetch
from radar.monitor import Monitor
from radar.store import Store

BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, "web")
PORT = int(os.environ.get("RADAR_PORT", "8777"))

store = Store(BASE)
monitor = Monitor(store)

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
}

_detail_cache: dict[str, tuple[float, dict]] = {}
_detail_lock = threading.Lock()


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    server_version = "StockRadar/1.0"
    protocol_version = "HTTP/1.1"

    # ---------------- 基础 ----------------
    def log_message(self, fmt, *args):  # 安静一点
        if os.environ.get("RADAR_DEBUG"):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send(self, code: int, body: bytes, ctype: str, cache: str = "no-store"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, obj, code: int = 200):
        self._send(code, _json_bytes(obj), "application/json; charset=utf-8")

    def _err(self, msg: str, code: int = 400):
        self._json({"ok": False, "error": msg}, code)

    # ---------------- 路由 ----------------
    def do_GET(self):
        u = urlparse(self.path)
        path, qs = u.path, parse_qs(u.query)

        if path in ("/", "/index.html"):
            return self._static("index.html")
        if path.startswith("/web/"):
            return self._static(path[5:])

        if path == "/api/state":
            return self._json(monitor.snapshot())

        if path == "/api/detail":
            code = fetch.norm_code((qs.get("code") or [""])[0])
            if not code:
                return self._err("缺少 code")
            now = time.time()
            with _detail_lock:
                hit = _detail_cache.get(code)
                if hit and now - hit[0] < 5:
                    return self._json(hit[1])
            try:
                data = monitor.detail(code)
            except Exception as e:  # noqa: BLE001
                return self._err(f"获取明细失败：{e}", 500)
            with _detail_lock:
                _detail_cache[code] = (now, data)
            return self._json(data)

        if path == "/api/search":
            q = (qs.get("q") or [""])[0]
            try:
                return self._json({"ok": True, "items": fetch.search(q)})
            except Exception as e:  # noqa: BLE001
                return self._err(f"搜索失败：{e}", 500)

        if path == "/api/refresh":
            threading.Thread(target=monitor.poll_once, daemon=True).start()
            return self._json({"ok": True})

        if path == "/api/quotes":
            codes = [c for c in ((qs.get("codes") or [""])[0]).split(",") if c]
            return self._json({"ok": True, "quotes": fetch.batch_quote(codes)})

        return self._err("not found", 404)

    def do_POST(self):
        u = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            payload = {}

        if u.path == "/api/watchlist":
            action = payload.get("action")
            code = fetch.norm_code(str(payload.get("code") or ""))
            if not code:
                return self._err("缺少 code")
            if action == "add":
                q = fetch.batch_quote([code]).get(code)
                if not q:
                    return self._err("查不到该代码的行情，请确认代码")
                added = store.add_stock(code, q.get("name") or code)
                monitor.poll_once()
                return self._json({"ok": True, "added": added, "name": q.get("name")})
            if action == "remove":
                return self._json({"ok": True, "removed": store.remove_stock(code)})
            return self._err("未知操作")

        if u.path == "/api/settings":
            s = store.update_settings(payload)
            return self._json({"ok": True, "settings": s})

        return self._err("not found", 404)

    # ---------------- 静态文件 ----------------
    def _static(self, rel: str):
        rel = rel.replace("\\", "/").lstrip("/")
        full = os.path.normpath(os.path.join(WEB, rel))
        if not full.startswith(WEB) or not os.path.isfile(full):
            return self._err("not found", 404)
        ext = os.path.splitext(full)[1].lower()
        try:
            with open(full, "rb") as f:
                body = f.read()
        except OSError:
            return self._err("read error", 500)
        self._send(200, body, MIME.get(ext, "application/octet-stream"),
                   cache="no-cache" if ext != ".html" else "no-store")


class RadarServer(ThreadingHTTPServer):
    """Windows 上 SO_REUSEADDR 允许两个进程绑同一端口，必须关掉，
    否则重复双击会启动第二个实例、两个进程抢同一个端口还不报错。"""
    allow_reuse_address = os.name != "nt"
    daemon_threads = True


def _set_title(text: str):
    """设置控制台标题（Windows 下用 Unicode API，避免中文在 GBK 控制台里变乱码）。"""
    try:
        import ctypes
        ctypes.windll.kernel32.SetConsoleTitleW(text)
    except Exception:
        pass


def _open_browser(url: str) -> bool:
    """打开默认浏览器。Windows 上 os.startfile 走 ShellExecute，比 webbrowser 更可靠。"""
    try:
        if sys.platform == "win32":
            os.startfile(url)  # type: ignore[attr-defined]
            return True
    except Exception:
        pass
    try:
        return bool(webbrowser.open(url))
    except Exception:
        return False


def _already_running(url: str) -> bool:
    """端口被占用时，确认占用者是不是本程序，而不是别的软件。"""
    try:
        import urllib.request
        with urllib.request.urlopen(url + "/api/state", timeout=3) as r:
            data = json.loads(r.read().decode("utf-8"))
        return isinstance(data, dict) and "stocks" in data and "session" in data
    except Exception:
        return False


def main():
    _set_title("主力雷达 · 个股资金实时盯盘")
    url = f"http://127.0.0.1:{PORT}"
    monitor.start()
    try:
        srv = RadarServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        monitor.stop()
        if _already_running(url):
            print("=" * 56)
            print("  主力雷达已经在运行了，不用再开一个。")
            print(f"  看板地址：{url}")
            print("  现在为你打开浏览器；要重启的话，先关掉原来那个窗口。")
            print("=" * 56)
            if os.environ.get("RADAR_NO_BROWSER") != "1":
                _open_browser(url)
            sys.exit(0)
        print(f"[错误] 端口 {PORT} 被其他程序占用：{e}")
        print("       换个端口启动：set RADAR_PORT=8888 再运行 启动.bat")
        sys.exit(1)
    srv.daemon_threads = True
    print("=" * 56)
    print("  主力雷达 · 个股资金实时盯盘")
    print(f"  看板地址：{url}")
    print(f"  自选股：{len(store.watchlist)} 只   轮询：{store.settings.get('interval')}s")
    print(f"  若浏览器没有自动打开，请手动访问上面的地址")
    print("  关闭本窗口即停止程序")
    print("=" * 56)

    def _launch():
        if os.environ.get("RADAR_NO_BROWSER") == "1":
            return
        if not _open_browser(url):
            print("  [提示] 自动打开浏览器失败，请手动复制上面的地址访问")

    threading.Timer(0.8, _launch).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已退出")
    finally:
        monitor.stop()
        srv.shutdown()


if __name__ == "__main__":
    main()
