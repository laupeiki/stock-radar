# -*- coding: utf-8 -*-
"""盯盘引擎：后台轮询、状态维护、异动判定、龙虎榜机构/游资识别。"""
from __future__ import annotations

import json
import os
import threading
import time
import traceback
from datetime import datetime

from . import fetch
from .hotmoney import SeatBook
from .store import Store
from .tick import TickEngine

MAX_SERIES = 1500
MAX_ALERTS_MEM = 400


def _now_str(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts or time.time()).strftime("%H:%M:%S")


def _date_str(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts or time.time()).strftime("%Y%m%d")


def wan(v: float) -> str:
    """元 -> 中文金额（亿/万）。"""
    a = abs(v)
    if a >= 1e8:
        return f"{v / 1e8:.2f}亿"
    if a >= 1e4:
        return f"{v / 1e4:.0f}万"
    return f"{v:.0f}"


class Monitor:
    def __init__(self, store: Store):
        self.store = store
        self.lock = threading.RLock()
        self.states: dict[str, dict] = {}
        # 重启后把历史提醒读回来，面板不至于一片空白（按最新在前）
        try:
            hist = store.load_alerts(80)
        except Exception:
            hist = []
        self.alerts = [a for a in reversed(hist) if isinstance(a, dict) and "id" in a][:MAX_ALERTS_MEM]
        self.alert_seq = max([a["id"] for a in self.alerts], default=0)
        self._cooldown: dict[tuple, float] = {}
        # 已提醒过的龙虎榜上榜日（持久化，避免每次重启重复推送同一榜单）
        self._seen_lhb_path = _data_file("lhb_seen.json")
        self._seen_lhb: dict[str, str] = self._load_lhb_seen()
        self._lhb_ts: dict[str, float] = {}
        self._stop = threading.Event()
        self.thread: threading.Thread | None = None
        self.last_poll = 0.0
        self.last_error = ""
        self.session = "unknown"
        self.trade_date = ""
        self.market: dict = {}
        self.quote_lag: float | None = None
        self.seatbook = SeatBook(_seat_file())
        self.ticks = TickEngine()
        self._series_path = _data_file("series.json")
        self._series_dirty = 0.0
        self._load_series()

    # ------------------------------------------------------------------
    # 生命周期
    # ------------------------------------------------------------------
    def start(self):
        if self.thread and self.thread.is_alive():
            return
        self._stop.clear()
        self.thread = threading.Thread(target=self._loop, name="poll", daemon=True)
        self.thread.start()

    def stop(self):
        self._stop.set()

    def _loop(self):
        while not self._stop.is_set():
            started = time.time()
            try:
                self.poll_once()
            except Exception:
                self.last_error = traceback.format_exc(limit=2)
            interval = self._sleep_interval()
            self._stop.wait(max(1.0, interval - (time.time() - started)))

    def _sleep_interval(self) -> float:
        iv = float(self.store.settings.get("interval", 20))
        if self.session in ("open", "lunch"):
            return iv
        return max(60.0, iv * 3)

    # ------------------------------------------------------------------
    # 交易时段
    # ------------------------------------------------------------------
    @staticmethod
    def _clock_session() -> str:
        now = datetime.now()
        if now.weekday() >= 5:
            return "weekend"
        t = now.hour * 100 + now.minute
        if 925 <= t <= 1130:
            return "open"
        if 1130 < t < 1300:
            return "lunch"
        if 1300 <= t <= 1500:
            return "open"
        if t < 925:
            return "pre"
        return "closed"

    def session_label(self) -> str:
        return {
            "open": "交易中",
            "lunch": "午间休市",
            "pre": "盘前",
            "closed": "已收盘",
            "weekend": "周末休市",
            "unknown": "—",
            "holiday": "休市",
            "stale": "数据延迟",
        }.get(self.session, self.session)

    @property
    def trading(self) -> bool:
        return self.session in ("open", "lunch")

    # ------------------------------------------------------------------
    # 主轮询
    # ------------------------------------------------------------------
    def poll_once(self):
        codes = [s["code"] for s in list(self.store.watchlist)]
        if not codes:
            with self.lock:
                self.session = self._clock_session()
                self.last_poll = time.time()
            return

        quotes = fetch.batch_quote(codes)

        # 用行情时间戳校准交易状态
        clock = self._clock_session()
        quote_date = ""
        newest_ts = None
        for q in quotes.values():
            qt = q.get("quote_time") or ""
            if not qt:
                continue
            if not quote_date and len(qt) >= 8:
                quote_date = qt[:8]
            if len(qt) >= 14:
                try:
                    ts = datetime.strptime(qt[:14], "%Y%m%d%H%M%S")
                except ValueError:
                    continue
                if newest_ts is None or ts > newest_ts:
                    newest_ts = ts
        quote_ts = newest_ts
        today = _date_str()
        if clock in ("open", "lunch") and quote_date and quote_date != today:
            clock = "holiday"
        if quote_date and quote_date != today:
            clock = "holiday"

        # 交易时段内，行情时间戳明显落后于本机时间 → 判定为数据延迟
        lag = None
        if quote_ts is not None:
            lag = (datetime.now() - quote_ts).total_seconds()
        if clock == "open" and lag is not None and lag > 180:
            clock = "stale"

        with self.lock:
            self.session = clock
            self.trade_date = quote_date or today
            self.quote_lag = lag
            self.last_poll = time.time()

        for code in codes:
            q = quotes.get(code)
            if not q:
                continue
            flow = fetch.fund_flow(code)
            self._update_state(code, q, flow)
            fired = self._evaluate(code, q, flow)
            fired += self._maybe_lhb(code)
            self.store.append_alerts(fired)

        self.store.trim_alerts(3000)
        self._save_series()

        if self.session in ("open", "lunch", "closed"):
            self.market = fetch.market_pools()

    def _update_state(self, code: str, quote: dict, flow: dict | None):
        now = time.time()
        with self.lock:
            st = self.states.get(code)
            if st is None:
                st = {"code": code, "series": [], "prev_main": None, "day": _date_str()}
                self.states[code] = st
            day = _date_str()
            if st.get("day") != day:
                st["series"] = []
                st["prev_main"] = None
                st["day"] = day

            prev_main = st.get("prev_main")
            st["quote"] = quote
            st["flow"] = flow
            st["updated"] = now

            if flow:
                main = flow["main_net"]
                series = st["series"]
                # 只在交易时段积累盘中曲线：收盘后采样会把点全挤在时间轴末端
                if self.trading:
                    series.append([round(now, 1), round(main, 2)])
                    if len(series) > MAX_SERIES:
                        del series[: len(series) - MAX_SERIES]
                st["delta5"] = self._delta(series, 300)
                st["delta1"] = self._delta(series, 60)
                st["prev_main"] = main
            else:
                st["prev_main"] = prev_main
                st.setdefault("delta5", None)
                st.setdefault("delta1", None)

    @staticmethod
    def _delta(series: list, span: float):
        if len(series) < 2:
            return None
        now_ts, now_v = series[-1]
        target = now_ts - span
        base = None
        for ts, v in series:
            if ts >= target:
                base = v
                break
        if base is None:
            base = series[0][1]
        return now_v - base

    # ---------------- 采样曲线持久化（重启不丢） ----------------
    def _load_series(self):
        try:
            with open(self._series_path, "r", encoding="utf-8-sig") as f:
                blob = json.load(f)
        except Exception:
            return
        if blob.get("date") != _date_str():
            return
        for code, pts in (blob.get("stocks") or {}).items():
            if not isinstance(pts, list) or not pts:
                continue
            clean = []
            for t, v in pts:
                try:
                    t, v = float(t), float(v)
                except (TypeError, ValueError):
                    continue
                dt = datetime.fromtimestamp(t)
                # 只保留交易时段的采样点（本地时间 09:25-15:00）
                if (9, 25) <= (dt.hour, dt.minute) <= (15, 0):
                    clean.append([t, v])
            if not clean:
                continue
            self.states[code] = {
                "code": code,
                "series": clean[-MAX_SERIES:],
                "prev_main": float(clean[-1][1]),
                "day": _date_str(),
            }

    def _load_lhb_seen(self) -> dict[str, str]:
        try:
            with open(self._seen_lhb_path, "r", encoding="utf-8-sig") as f:
                data = json.load(f)
            return {str(k): str(v) for k, v in (data or {}).items()}
        except Exception:
            return {}

    def _save_lhb_seen(self):
        try:
            tmp = self._seen_lhb_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._seen_lhb, f, ensure_ascii=False)
            os.replace(tmp, self._seen_lhb_path)
        except Exception:
            pass

    def _save_series(self):
        now = time.time()
        if now - self._series_dirty < 30:
            return
        self._series_dirty = now
        with self.lock:
            blob = {"date": _date_str(),
                    "stocks": {c: st.get("series", []) for c, st in self.states.items()
                               if st.get("series")}}
        try:
            tmp = self._series_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(blob, f, separators=(",", ":"))
            os.replace(tmp, self._series_path)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # 异动判定
    # ------------------------------------------------------------------
    def _evaluate(self, code: str, quote: dict, flow: dict | None) -> list[dict]:
        rules = self.store.settings.get("rules", {})
        name = quote.get("name") or code
        fired: list[dict] = []

        def add(atype: str, level: str, title: str, text: str):
            if self._in_cooldown(code, atype, rules):
                return
            self._fire(code, name, atype, level, title, text, fired)

        # 涨跌停 / 涨跌幅
        if quote.get("is_limit_up"):
            add("LIMIT_UP", "good", "涨停", f"{name} 触及涨停 {quote['price']:.2f}")
        elif quote.get("is_limit_down"):
            add("LIMIT_DOWN", "danger", "跌停", f"{name} 触及跌停 {quote['price']:.2f}")
        else:
            pct = quote.get("pct", 0.0)
            if pct >= rules.get("pct_up", 5):
                add("UP", "good", "快速拉升", f"{name} 涨幅 {pct:.2f}%，现价 {quote['price']:.2f}")
            elif pct <= rules.get("pct_down", -5):
                add("DOWN", "danger", "快速下挫", f"{name} 跌幅 {pct:.2f}%，现价 {quote['price']:.2f}")

        if not flow:
            return fired

        st = self.states.get(code, {})
        main_wan = flow["main_net"] / 1e4
        ratio = flow["main_ratio"]
        prev = st.get("prev_main")
        d5 = st.get("delta5") or 0.0
        # 采样点不足时（刚启动 / 收盘后不采样）不报资金类提醒，避免开机就刷一屏
        samples = len(st.get("series") or [])

        # 主力方向翻转 / 大幅流入流出
        if samples >= 3:
            if prev is not None and (prev > 0) != (flow["main_net"] > 0):
                if abs(flow["main_net"] - prev) >= rules.get("flip_wan", 3000) * 1e4:
                    if flow["main_net"] > 0:
                        add("FLIP_IN", "good", "主力转为净流入",
                            f"{name} 主力由 {wan(prev)} 转为 {wan(flow['main_net'])}")
                    else:
                        add("FLIP_OUT", "danger", "主力转为净流出",
                            f"{name} 主力由 {wan(prev)} 转为 {wan(flow['main_net'])}")

            if abs(main_wan) >= rules.get("main_abs_wan", 5000):
                m = flow["main"]
                side = f"买 {wan(m['in'])} / 卖 {wan(m['out'])}"
                if main_wan > 0:
                    add("FLOW_IN", "good", "主力大幅流入",
                        f"{name} 主力净流入 {wan(flow['main_net'])}（{side}，占成交 {ratio:.1f}%）")
                else:
                    add("FLOW_OUT", "danger", "主力大幅流出",
                        f"{name} 主力净流出 {wan(flow['main_net'])}（{side}，占成交 {ratio:.1f}%）")

            if abs(d5) >= rules.get("delta5_wan", 3000) * 1e4:
                if d5 > 0:
                    add("SURGE", "good", "主力加速流入",
                        f"{name} 近5分钟主力净增 {wan(d5)}，当前 {wan(flow['main_net'])}")
                else:
                    add("DUMP", "danger", "主力加速流出",
                        f"{name} 近5分钟主力净减 {wan(d5)}，当前 {wan(flow['main_net'])}")

        if abs(ratio) >= rules.get("main_ratio_pct", 15):
            if ratio > 0:
                add("RATIO_IN", "good", "主力高度控盘",
                    f"{name} 主力净占比 {ratio:.1f}%，净流入 {wan(flow['main_net'])}")
            else:
                add("RATIO_OUT", "danger", "主力大额出逃",
                    f"{name} 主力净占比 {ratio:.1f}%，净流出 {wan(flow['main_net'])}")

        return fired

    def _in_cooldown(self, code: str, atype: str, rules: dict) -> bool:
        cd = float(rules.get("cooldown", 300))
        key = (code, atype)
        last = self._cooldown.get(key, 0.0)
        if time.time() - last < cd:
            return True
        self._cooldown[key] = time.time()
        return False

    def _fire(self, code: str, name: str, atype: str, level: str,
              title: str, text: str, bucket: list[dict]):
        ts = time.time()
        with self.lock:
            self.alert_seq += 1
            a = {
                "id": self.alert_seq,
                "ts": ts,
                "time": _now_str(ts),
                "code": code,
                "name": name,
                "type": atype,
                "level": level,
                "title": title,
                "text": text,
            }
            self.alerts.insert(0, a)
            del self.alerts[MAX_ALERTS_MEM:]
        bucket.append(a)

    # ------------------------------------------------------------------
    # 龙虎榜 / 机构 / 游资
    # ------------------------------------------------------------------
    def _maybe_lhb(self, code: str) -> list[dict]:
        if not self.store.settings.get("rules", {}).get("lhb", True):
            return []
        now = time.time()
        if now - self._lhb_ts.get(code, 0) < 600:
            return []
        self._lhb_ts[code] = now
        records = fetch.lhb_records(code)
        if not records:
            with self.lock:
                st = self.states.get(code)
                if st is not None:
                    st["lhb"] = {"records": [], "latest": None}
            return []

        latest = records[0]
        seats = fetch.lhb_seats(code, latest["date"])
        seatbook = self.seatbook
        inst_rows: list[dict] = []
        by_name: dict[str, dict] = {}   # 同一营业部可能同时在买入榜和卖出榜，按名称合并
        seen_inst = set()

        for side in ("buy", "sell"):
            for s in seats.get(side, []):
                cls = seatbook.classify(s["name"])
                row = {**s, **cls, "side": side}
                if cls["kind"] == "institution":
                    key = (round(s["buy"], 2), round(s["sell"], 2))
                    if key in seen_inst:      # 完全相同的机构行只计一次
                        continue
                    seen_inst.add(key)
                    inst_rows.append(row)
                    continue
                prev = by_name.get(s["name"])
                if prev is None or abs(s["net"]) > abs(prev["net"]):
                    by_name[s["name"]] = row

        rows = inst_rows + list(by_name.values())

        def bundle(kinds):
            sel = [r for r in rows if r["kind"] in kinds]
            return {
                "buy": sum(r["buy"] for r in sel),
                "sell": sum(r["sell"] for r in sel),
                "net": sum(r["net"] for r in sel),
                "count": len(sel),
                "seats": sel,
            }

        inst = bundle(("institution",))
        # 龙虎榜上的营业部席位本身就是游资/大户，不能只算认出昵称的那几个
        hot = bundle(("hotmoney", "retail", "seat", "quant"))
        north = bundle(("north",))

        # 只对净买入靠前的游资席位查活跃度，控制请求量
        hot["seats"].sort(key=lambda r: -r["net"])
        for r in hot["seats"][:3]:
            r["activity"] = fetch.seat_activity(r["name"], 30)

        payload = {
            "records": records,
            "latest": {**latest, "inst": inst, "hot": hot, "north": north, "seats": rows},
        }
        with self.lock:
            st = self.states.get(code)
            if st is not None:
                st["lhb"] = payload

        # 新上榜提醒（同一上榜日只提醒一次，跨重启也不重复）
        key = latest["date"]
        if self._seen_lhb.get(code) != key:
            self._seen_lhb[code] = key
            self._save_lhb_seen()
            name = (self.states.get(code, {}).get("quote") or {}).get("name") or code
            fired: list[dict] = []
            reason = latest["reason"] or ""
            if len(reason) > 24:
                reason = reason[:24] + "…"
            parts = [f"{latest['date']} 上榜（{reason}）",
                     f"龙虎榜净买 {wan(latest['net'])}"]
            if inst["count"]:
                parts.append(f"机构 {inst['count']} 席：买 {wan(inst['buy'])} / 卖 {wan(inst['sell'])} / 净 {wan(inst['net'])}")
            if hot["count"]:
                parts.append(f"游资 {hot['count']} 席：买 {wan(hot['buy'])} / 卖 {wan(hot['sell'])} / 净 {wan(hot['net'])}")
            self._fire(code, name, "LHB", "info", "新上龙虎榜", "；".join(parts), fired)
            return fired
        return []

    # ------------------------------------------------------------------
    # 对外快照
    # ------------------------------------------------------------------
    def snapshot(self) -> dict:
        with self.lock:
            stocks = []
            total_main = 0.0
            n_in = n_out = 0
            for item in self.store.watchlist:
                code = item["code"]
                st = self.states.get(code) or {}
                q = st.get("quote") or {}
                flow = st.get("flow") or {}
                main = flow.get("main_net", 0.0)
                if flow:
                    total_main += main
                    if main > 0:
                        n_in += 1
                    elif main < 0:
                        n_out += 1
                lhb = st.get("lhb") or {}
                latest = lhb.get("latest") or None
                stocks.append({
                    "code": code,
                    "name": q.get("name") or item.get("name") or code,
                    "price": q.get("price"),
                    "pct": q.get("pct"),
                    "change": q.get("change"),
                    "prev_close": q.get("prev_close"),
                    "turnover": q.get("turnover"),
                    "vol_ratio": q.get("vol_ratio"),
                    "amount_wan": q.get("amount_wan"),
                    "float_cap_yi": q.get("float_cap_yi"),
                    "is_limit_up": q.get("is_limit_up"),
                    "is_limit_down": q.get("is_limit_down"),
                    "outer_vol": q.get("outer_vol"),
                    "inner_vol": q.get("inner_vol"),
                    "weibi": q.get("weibi"),
                    "avg_price": q.get("avg_price"),
                    "amplitude": q.get("amplitude"),
                    "flow": {
                        "main": flow.get("main"),
                        "retail": flow.get("retail"),
                        "tiers": flow.get("tiers"),
                        "main_net": flow.get("main_net"),
                        "main_ratio": flow.get("main_ratio"),
                        "total": flow.get("total"),
                        "strength": (flow["main_net"] / (q["float_cap_yi"] * 1e8) * 100
                                     if q.get("float_cap_yi") else None),
                    } if flow else None,
                    "delta5": st.get("delta5"),
                    "delta1": st.get("delta1"),
                    "updated": st.get("updated"),
                    "lhb": {
                        "date": latest["date"],
                        "net": latest["net"],
                        "buy": latest.get("buy"),
                        "sell": latest.get("sell"),
                        "reason": latest["reason"],
                        "inst": latest.get("inst"),
                        "hot": {**latest.get("hot", {}),
                                "seats": [{k: s.get(k) for k in
                                           ("label", "name", "net", "buy", "sell", "kind", "kind_label", "activity")}
                                          for s in (latest.get("hot") or {}).get("seats", [])[:6]]},
                        "north": latest.get("north"),
                        "count": len(lhb.get("records") or []),
                    } if latest else None,
                    "error": None if (q and flow) else ("无分档资金数据" if q else "行情获取失败"),
                })
            return {
                "now": time.time(),
                "time": _now_str(),
                "session": self.session,
                "session_label": self.session_label(),
                "trading": self.trading,
                "interval": self.store.settings.get("interval", 20),
                "last_poll": self.last_poll,
                "last_poll_str": _now_str(self.last_poll) if self.last_poll else "—",
                "trade_date": self.trade_date,
                "quote_lag": round(self.quote_lag, 1) if self.quote_lag is not None else None,
                "market": self.market,
                "summary": {
                    "total_main": total_main,
                    "n_in": n_in,
                    "n_out": n_out,
                    "n": len(stocks),
                },
                "stocks": stocks,
                "alerts": self.alerts[:120],
                "settings": self.store.settings,
                "error": self.last_error[-400:] if self.last_error else "",
            }

    def detail(self, code: str) -> dict:
        code = fetch.norm_code(code)
        with self.lock:
            st = self.states.get(code) or {}
            series = list(st.get("series") or [])
            lhb = st.get("lhb") or {}
            flow = st.get("flow") or {}
            quote = st.get("quote") or {}
        minute = fetch.minute_line(code)
        hist = fetch.flow_history(code, 10)
        tick = None
        try:
            tick = self.ticks.snapshot(
                code, limit_up=quote.get("limit_up"),
                min_interval=5.0 if self.trading else 60.0)
        except Exception:
            tick = None
        return {
            "code": code,
            "name": quote.get("name") or code,
            "quote": quote,
            "flow": flow,
            "minute": minute,
            "tick": tick,
            "flow_history": hist[:5],
            "flow_trend": hist,
            "streak": fetch.flow_streak(hist),
            "series": [[t, v] for t, v in series],
            "lhb": lhb,
        }


def _seat_file() -> str:
    return _data_file("hotmoney.json")


def _data_file(name: str) -> str:
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    d = os.path.join(base, "data")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, name)
