# -*- coding: utf-8 -*-
"""逐笔大单引擎。

盘中能拿到的**最细粒度**是逐笔成交（每笔的时间/价格/手数/金额/主动买卖标志）。
这里把当日分笔重建出来，统计「大单结构」——这是盘中唯一的客观资金证据。

必须说明：逐笔数据里**没有席位信息**，所以无法区分"机构专用"还是某个游资营业部。
能看到的只有：多大金额的单子在买、在卖、集中还是分散。
"""
from __future__ import annotations

import threading
import time

from . import fetch

SUPER_MIN = 1_000_000     # 超大单：单笔 ≥ 100 万
LARGE_MIN = 200_000       # 大单：单笔 20 万 ~ 100 万
HUGE_MIN = 5_000_000      # 大额单：单笔 ≥ 500 万


class TickEngine:
    def __init__(self):
        self._mu = threading.Lock()
        self._cache: dict[str, dict] = {}   # code -> {day, ticks, full, ts, data}
        self._busy: set[str] = set()

    # ---------------- 对外 ----------------
    def snapshot(self, code: str, limit_up: float | None = None,
                 min_interval: float = 5.0) -> dict | None:
        code = fetch.norm_code(code)
        now = time.time()
        with self._mu:
            hit = self._cache.get(code)
            if hit and now - hit["ts"] < min_interval:
                return hit["data"]
            if code in self._busy:      # 有人在拉，别重复打接口
                return hit["data"] if hit else None
            self._busy.add(code)
        data = None
        try:
            data = self._refresh(code, limit_up)
        except Exception:
            data = None
        finally:
            with self._mu:
                self._busy.discard(code)
                if data is not None:
                    hit = self._cache.get(code)
                    if hit:
                        hit["ts"] = time.time()
                        hit["data"] = data
        return data if data is not None else (hit["data"] if hit else None)

    # ---------------- 内部 ----------------
    def _refresh(self, code: str, limit_up):
        tl = fetch.tick_timeline(code)
        day, pages = tl["day"], tl["pages"]
        if not day or pages <= 0:
            return None

        with self._mu:
            st = self._cache.get(code)
            if not st or st["day"] != day:
                st = {"day": day, "ticks": {}, "full": False, "ts": 0.0, "data": None}
                self._cache[code] = st

        if not st["full"]:
            want = list(range(min(pages, 130)))
            st["ticks"] = {}
        else:
            # 增量：只补最后几页
            want = sorted({max(0, pages - 3), max(0, pages - 2), max(0, pages - 1)})

        rows = fetch.tick_pages(code, want)
        for r in rows:
            st["ticks"][r["i"]] = r
        st["full"] = True

        ticks = [st["ticks"][k] for k in sorted(st["ticks"])]
        data = analyze(ticks, limit_up)
        data["day"] = day
        data["pages"] = pages
        self._trim()
        return data

    def _trim(self, keep: int = 12):
        """盯的股票多了以后别把逐笔全留在内存里。"""
        with self._mu:
            if len(self._cache) <= keep:
                return
            old = sorted(self._cache.items(), key=lambda kv: kv[1]["ts"])[: len(self._cache) - keep]
            for code, _ in old:
                self._cache.pop(code, None)


def _is_auction(t: str) -> bool:
    """集合竞价成交是撮合汇总，不是单笔委托，会污染"最大单笔/大单流"这类结构指标。"""
    return t <= "09:25:00" or t >= "14:57:00"


def analyze(ticks: list[dict], limit_up: float | None = None) -> dict:
    """把逐笔算成「大单结构」。金额单位：元。"""
    n = len(ticks)
    if not n:
        return {"n": 0, "ok": False}

    total_amt = sum(t["amt"] for t in ticks)
    # 结构指标只看盘中连续竞价
    cont = [t for t in ticks if not _is_auction(t["t"])]
    if not cont:
        cont = ticks
    avg_all = sum(t["amt"] for t in cont) / len(cont)

    supers = [t for t in cont if t["amt"] >= SUPER_MIN]
    huges = [t for t in cont if t["amt"] >= HUGE_MIN]
    big_amt = sum(t["amt"] for t in supers)
    huge_amt = sum(t["amt"] for t in huges)
    sup_buy_cnt = sum(1 for t in supers if t["dir"] == "B")
    sup_sell_cnt = sum(1 for t in supers if t["dir"] == "S")

    avg_sup = big_amt / len(supers) if supers else 0.0
    ratio = (avg_sup / avg_all) if avg_all else 0.0    # 单笔放大倍数（跨股价可比）
    huge_share = (len(huges) / len(supers)) if supers else 0.0

    peak = max(cont, key=lambda t: t["amt"]) if cont else None

    # 涨停价附近成交（打板资金）
    seal_amt = seal_cnt = 0
    if limit_up and limit_up > 0:
        near = [t for t in cont if t["price"] >= limit_up - 0.005]
        seal_cnt = len(near)
        seal_amt = sum(t["amt"] for t in near)

    recent = [t for t in cont if t["amt"] >= SUPER_MIN][-14:]

    # 形态倾向：只用相对指标，避免高价股天然"单笔大"
    style = None
    if len(supers) >= 5:
        if ratio >= 4.5 and huge_share >= 0.25:
            style = "大额集中扫单"
        elif ratio <= 2.8 and len(supers) >= 20:
            style = "拆单分散成交"
        else:
            style = "混合"

    return {
        "ok": True,
        "n": n,
        "total": total_amt,
        "avg_all": avg_all,
        "sup_cnt": len(supers),
        "sup_amt": big_amt,
        "sup_share": (big_amt / total_amt) if total_amt else 0.0,
        "sup_buy_cnt": sup_buy_cnt,
        "sup_sell_cnt": sup_sell_cnt,
        "avg_sup": avg_sup,
        "ratio": ratio,
        "huge_cnt": len(huges),
        "huge_amt": huge_amt,
        "huge_share": huge_share,
        "peak": peak,
        "seal_cnt": seal_cnt,
        "seal_amt": seal_amt,
        "recent": recent,
        "style": style,
    }
