# -*- coding: utf-8 -*-
"""本地持久化：自选股、设置、提醒记录（JSON / JSONL）。"""
from __future__ import annotations

import json
import os
import re
import threading
import time

_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _valid_hex(s: str) -> bool:
    return bool(_HEX_RE.match(s or ""))

DEFAULT_RULES = {
    "main_abs_wan": 5000,      # 主力净流入绝对值达到（万元）就提醒
    "main_ratio_pct": 15,      # 主力净占比绝对值（%）
    "delta5_wan": 3000,        # 近5分钟主力增量（万元）
    "flip_wan": 3000,          # 主力方向翻转且幅度（万元）
    "pct_up": 5.0,             # 涨幅提醒
    "pct_down": -5.0,          # 跌幅提醒
    "limit": True,             # 涨跌停提醒
    "lhb": True,               # 龙虎榜上榜提醒
    "cooldown": 300,           # 同股同类型提醒冷却（秒）
}

DEFAULT_SETTINGS = {
    "interval": 20,            # 轮询间隔（秒）
    "rules": dict(DEFAULT_RULES),
    "sound": True,
    "notify": True,
    "theme": {"bg": "#080b10"},  # 背景色（面板/边框/文字由前端按底色推导）
}

DEFAULT_WATCHLIST = [
    {"code": "600519", "name": "贵州茅台"},
    {"code": "300750", "name": "宁德时代"},
    {"code": "000001", "name": "平安银行"},
]


class Store:
    def __init__(self, base_dir: str):
        self.dir = os.path.join(base_dir, "data")
        os.makedirs(self.dir, exist_ok=True)
        self._lock = threading.RLock()
        self.watchlist_path = os.path.join(self.dir, "watchlist.json")
        self.settings_path = os.path.join(self.dir, "settings.json")
        self.alerts_path = os.path.join(self.dir, "alerts.jsonl")
        self.watchlist = self._load(self.watchlist_path, list(DEFAULT_WATCHLIST))
        self.settings = self._merge(self._load(self.settings_path, {}), DEFAULT_SETTINGS)

    # ---------- io ----------
    @staticmethod
    def _load(path, default):
        try:
            with open(path, "r", encoding="utf-8-sig") as f:
                return json.load(f)
        except Exception:
            return default

    @staticmethod
    def _merge(base: dict, default: dict) -> dict:
        out = dict(default)
        for k, v in (base or {}).items():
            if isinstance(v, dict) and isinstance(out.get(k), dict):
                out[k] = {**out[k], **v}
            else:
                out[k] = v
        return out

    def _save(self, path, obj):
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)

    # ---------- watchlist ----------
    def save_watchlist(self):
        with self._lock:
            self._save(self.watchlist_path, self.watchlist)

    def add_stock(self, code: str, name: str) -> bool:
        with self._lock:
            if any(s["code"] == code for s in self.watchlist):
                return False
            self.watchlist.append({"code": code, "name": name})
            self.save_watchlist()
            return True

    def remove_stock(self, code: str) -> bool:
        with self._lock:
            before = len(self.watchlist)
            self.watchlist = [s for s in self.watchlist if s["code"] != code]
            if len(self.watchlist) != before:
                self.save_watchlist()
                return True
            return False

    def rename(self, code: str, name: str):
        with self._lock:
            for s in self.watchlist:
                if s["code"] == code and name:
                    s["name"] = name

    # ---------- settings ----------
    def save_settings(self):
        with self._lock:
            self._save(self.settings_path, self.settings)

    def update_settings(self, patch: dict) -> dict:
        with self._lock:
            for k, v in (patch or {}).items():
                if k == "rules" and isinstance(v, dict):
                    self.settings["rules"] = {**self.settings.get("rules", {}), **v}
                elif k == "theme" and isinstance(v, dict):
                    bg = str(v.get("bg") or "").strip()
                    if _valid_hex(bg):
                        self.settings["theme"] = {"bg": bg}
                elif k in ("interval", "sound", "notify"):
                    self.settings[k] = v
            self.settings["interval"] = max(5, min(300, int(self.settings.get("interval", 20))))
            self.save_settings()
            return self.settings

    # ---------- alerts ----------
    def append_alerts(self, alerts: list[dict]):
        if not alerts:
            return
        with self._lock:
            with open(self.alerts_path, "a", encoding="utf-8") as f:
                for a in alerts:
                    f.write(json.dumps(a, ensure_ascii=False) + "\n")

    def load_alerts(self, limit: int = 200) -> list[dict]:
        if not os.path.exists(self.alerts_path):
            return []
        try:
            with open(self.alerts_path, "r", encoding="utf-8-sig") as f:
                lines = f.readlines()[-limit:]
            return [json.loads(x) for x in lines if x.strip()]
        except Exception:
            return []

    def trim_alerts(self, keep: int = 3000):
        """提醒文件过大时裁剪，避免无限增长。"""
        try:
            if not os.path.exists(self.alerts_path) or os.path.getsize(self.alerts_path) < 3_000_000:
                return
            with open(self.alerts_path, "r", encoding="utf-8-sig") as f:
                lines = f.readlines()[-keep:]
            with open(self.alerts_path, "w", encoding="utf-8") as f:
                f.writelines(lines)
        except Exception:
            pass
