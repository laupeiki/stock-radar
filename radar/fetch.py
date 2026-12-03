# -*- coding: utf-8 -*-
"""数据抓取层：只用 Python 标准库，免安装依赖。

数据源（均为公开接口，免注册）：
  腾讯  qt.gtimg.cn        —— 批量实时行情 / 分时
  新浪   vip.stock.finance.sina.com.cn —— 当日四档资金流（特大/大/中/小单）、近N日资金流
  东财  datacenter-web.eastmoney.com   —— 龙虎榜个股记录、买卖席位明细、席位活跃度
  东财  push2ex.eastmoney.com          —— 涨跌停家数（市场情绪）
"""
from __future__ import annotations

import json
import re
import ssl
import threading
import time
import urllib.parse
import urllib.request

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

_CTX = ssl.create_default_context()
try:  # 部分环境根证书缺失时退化为不校验，保证可用性
    _CTX.load_default_certs()
except Exception:
    pass

_CACHE: dict[str, tuple[float, object]] = {}
_CACHE_LOCK = threading.Lock()


def _decode(raw: bytes) -> str:
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def _text(url: str, referer: str, timeout: float = 10.0, retries: int = 1) -> str:
    """带重试的 GET，返回文本。"""
    last: Exception | None = None
    for i in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA,
                "Referer": referer,
                "Accept": "*/*",
                "Accept-Language": "zh-CN,zh;q=0.9",
                "Accept-Encoding": "identity",
                "Connection": "close",
            })
            with urllib.request.urlopen(req, timeout=timeout, context=_CTX) as r:
                return _decode(r.read())
        except Exception as e:  # noqa: BLE001
            last = e
            if i < retries:
                time.sleep(0.4 * (i + 1))
    raise last if last else RuntimeError("request failed")


def _json(url: str, referer: str, timeout: float = 10.0, retries: int = 1):
    return json.loads(_text(url, referer, timeout, retries))


def _cached(key: str, ttl: float, fn):
    """简单的进程内 TTL 缓存，避免盘中重复打接口。"""
    now = time.time()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and hit[0] > now:
            return hit[1]
    val = fn()
    with _CACHE_LOCK:
        _CACHE[key] = (now + ttl, val)
    return val


# --------------------------------------------------------------------------
# 代码与市场
# --------------------------------------------------------------------------
def market_of(code: str) -> str:
    """600519 -> sh / 000001 -> sz / 835185 -> bj"""
    code = code.strip()
    if code[:2] in ("43", "83", "87", "88", "92"):
        return "bj"
    if code[0] in ("6", "9"):
        return "sh"
    return "sz"


def norm_code(code: str) -> str:
    """接受 600519 / sh600519 / 600519.SH 等形式，返回 6 位代码。"""
    s = re.sub(r"[^0-9]", "", code or "")
    return s[-6:] if len(s) >= 6 else s


def sina_symbol(code: str) -> str:
    return market_of(code) + norm_code(code)


# --------------------------------------------------------------------------
# 腾讯：批量实时行情
# --------------------------------------------------------------------------
def _f(v, default=0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def batch_quote(codes: list[str]) -> dict[str, dict]:
    """一次请求拿到多只股票行情。返回 {code: {...}}"""
    codes = [norm_code(c) for c in codes if norm_code(c)]
    if not codes:
        return {}
    out: dict[str, dict] = {}
    for i in range(0, len(codes), 60):
        chunk = codes[i:i + 60]
        q = ",".join(sina_symbol(c) for c in chunk)
        try:
            txt = _text(f"https://qt.gtimg.cn/q={q}", "https://gu.qq.com/", 10, 1)
        except Exception:
            continue
        for m in re.finditer(r'v_([a-z]{2})(\d{6})="([^"]*)"', txt):
            f = m.group(3).split("~")
            if len(f) < 50:
                continue
            code = m.group(2)
            price = _f(f[3])
            prev = _f(f[4])
            pct = _f(f[32])
            if not pct and prev > 0 and price > 0:
                pct = (price - prev) / prev * 100
            lim_up, lim_dn = _f(f[47]), _f(f[48])
            # 涨跌停必须以"限价显著高于昨收"为前提，否则部分板块（如北交所）
            # 字段缺失会把现价当成涨停价，造成误报
            is_up = bool(lim_up > 0 and prev > 0 and lim_up > prev * 1.02
                         and price >= lim_up - 1e-6)
            is_dn = bool(lim_dn > 0 and prev > 0 and lim_dn < prev * 0.98
                         and price <= lim_dn + 1e-6)
            # 外盘=主动买量, 内盘=主动卖量（手）
            outer_vol = _f(f[7])
            inner_vol = _f(f[8])
            # 五档委买 / 委卖（手）
            bid_vol = sum(_f(f[i]) for i in (10, 12, 14, 16, 18) if i < len(f))
            ask_vol = sum(_f(f[i]) for i in (20, 22, 24, 26, 28) if i < len(f))
            weibi = ((bid_vol - ask_vol) / (bid_vol + ask_vol) * 100
                     if (bid_vol + ask_vol) > 0 else 0.0)
            out[code] = {
                "code": code,
                "name": f[1],
                "market": m.group(1),
                "price": price,
                "prev_close": prev,
                "open": _f(f[5]),
                "high": _f(f[33]) or _f(f[41]),
                "low": _f(f[34]) or _f(f[42]),
                "change": _f(f[31]),
                "pct": pct,
                "volume_hand": _f(f[36]) or _f(f[6]),          # 手
                "amount_wan": _f(f[37]) or _f(f[57]),           # 万元
                "turnover": _f(f[38]),                          # 换手率 %
                "vol_ratio": _f(f[49]),                         # 量比
                "amplitude": _f(f[43]),                         # 振幅 %
                "float_cap_yi": _f(f[44]),                      # 流通市值 亿
                "total_cap_yi": _f(f[45]),                      # 总市值 亿
                "pe": _f(f[39]),
                "pb": _f(f[46]),
                "limit_up": lim_up,
                "limit_down": lim_dn,
                "avg_price": _f(f[51]),
                "outer_vol": outer_vol,      # 外盘（主动买，手）
                "inner_vol": inner_vol,      # 内盘（主动卖，手）
                "bid_vol": bid_vol,          # 五档委买量（手）
                "ask_vol": ask_vol,          # 五档委卖量（手）
                "weibi": weibi,              # 委比 %
                "quote_time": f[30] if len(f) > 30 else "",
            }
            out[code]["is_limit_up"] = is_up
            out[code]["is_limit_down"] = is_dn
    return out


def minute_line(code: str) -> list[dict]:
    """当日分时：每分钟 {t:'HH:MM', price, avg, vol_hand, amt}"""
    code = norm_code(code)
    sym = sina_symbol(code)

    def run():
        j = _json(f"https://web.ifzq.gtimg.cn/appstock/app/minute/query?code={sym}",
                  "https://gu.qq.com/", 12, 0)
        node = (j.get("data") or {}).get(sym) or {}
        raw = ((node.get("data") or {}).get("data")) or []
        rows, out = [], []
        prev_vol = 0.0
        for line in raw:
            p = line.split()
            if len(p) < 3:
                continue
            hhmm = p[0]
            if len(hhmm) != 4 or not hhmm.isdigit():
                continue
            if hhmm > "1500" or hhmm < "0925":
                continue
            price = _f(p[1])
            cum_vol = _f(p[2])          # 手
            cum_amt = _f(p[3]) if len(p) > 3 else 0.0  # 元
            avg = (cum_amt / (cum_vol * 100)) if cum_vol > 0 and cum_amt > 0 else price
            out.append({
                "t": f"{hhmm[:2]}:{hhmm[2:]}",
                "price": price,
                "avg": round(avg, 3),
                "vol_hand": round(cum_vol - prev_vol, 2),
                "cum_vol": cum_vol,
            })
            prev_vol = cum_vol
        return out

    try:
        return _cached(f"min:{code}", 20, run)
    except Exception:
        return []


# --------------------------------------------------------------------------
# 新浪：当日四档资金流
# --------------------------------------------------------------------------
def fund_flow(code: str) -> dict | None:
    """当日四档资金流（单位：元），带**买入/卖出拆分**。

    r0=特大单(>100万) r1=大单(20-100万) r2=中单(4-20万) r3=小单(<4万)
    主力 = 特大单 + 大单；散户 = 中单 + 小单
    每档 total = 该档成交额，in/out = 主动买 / 主动卖
    """
    code = norm_code(code)
    sym = sina_symbol(code)

    def run():
        url = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
               f"MoneyFlow.ssi_ssfx_flzjtj?daima={sym}")
        j = _json(url, "https://finance.sina.com.cn/", 10, 1)
        if not isinstance(j, dict):
            return None
        g = lambda k: _f(j.get(k))  # noqa: E731

        tiers = {}
        for key, pfx in (("super", "r0"), ("large", "r1"), ("medium", "r2"), ("small", "r3")):
            tin, tout = g(pfx + "_in"), g(pfx + "_out")
            tiers[key] = {
                "in": tin,
                "out": tout,
                "net": tin - tout,
                "total": g(pfx),
            }
        total = sum(t["total"] for t in tiers.values())
        if total <= 0:      # 北交所等无分档数据
            return None

        def agg(*keys):
            d = {
                "in": sum(tiers[k]["in"] for k in keys),
                "out": sum(tiers[k]["out"] for k in keys),
                "net": sum(tiers[k]["net"] for k in keys),
                "total": sum(tiers[k]["total"] for k in keys),
            }
            d["ratio"] = d["net"] / total * 100 if total else 0.0
            return d

        main = agg("super", "large")
        retail = agg("medium", "small")
        for t in tiers.values():
            t["ratio"] = t["net"] / total * 100 if total else 0.0

        return {
            "tiers": tiers,
            "main": main,
            "retail": retail,
            "total": total,
            "main_net": main["net"],
            "main_ratio": main["ratio"],
            "ts": time.time(),
        }

    try:
        return _cached(f"ff:{code}", 15, run)
    except Exception:
        return None


def flow_history(code: str, days: int = 5) -> list[dict]:
    """近 N 个交易日资金流（日频，与盘中同一口径：主力 = 特大单 + 大单）。

    用「历史成交分布」接口：每日给出各档成交额 rN 与净额 rN_net。
    """
    code = norm_code(code)
    sym = sina_symbol(code)

    def run():
        url = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
               f"MoneyFlow.ssl_qsfx_lscjfb?daima={sym}&page=1&num={max(days, 5)}"
               "&sort=opendate&asc=0")
        arr = _json(url, "https://finance.sina.com.cn/", 10, 1)
        if not isinstance(arr, list):
            return []
        out = []
        for it in arr[:days]:
            r0 = _f(it.get("r0"))
            r1 = _f(it.get("r1"))
            n0 = _f(it.get("r0_net"))
            n1 = _f(it.get("r1_net"))
            main_amt = r0 + r1
            main_net = n0 + n1
            out.append({
                "date": (it.get("opendate") or "")[:10],
                "close": _f(it.get("trade")),
                "pct": _f(it.get("changeratio")) * 100,
                "turnover": _f(it.get("turnover")),
                "main_net": main_net,
                "main_amt": main_amt,
                "main_ratio": (main_net / main_amt * 100) if main_amt else 0.0,
                "super_net": n0,
                "large_net": n1,
                "mid_net": _f(it.get("r2_net")),
                "small_net": _f(it.get("r3_net")),
                "net_all": _f(it.get("netamount")),
            })
        return out

    try:
        return _cached(f"ffh:{code}:{days}", 300, run)
    except Exception:
        return []


def flow_streak(hist: list[dict]) -> dict:
    """从日频序列算连续净流入/流出天数与累计。"""
    if not hist:
        return {"streak": 0, "sum3": 0.0, "sum5": 0.0, "sum10": 0.0}
    streak = 0
    sign = 0
    for h in hist:
        v = h["main_net"]
        s = 1 if v > 0 else (-1 if v < 0 else 0)
        if s == 0:
            break
        if sign == 0:
            sign = s
        if s != sign:
            break
        streak += 1
    return {
        "streak": streak * sign,
        "sum3": sum(h["main_net"] for h in hist[:3]),
        "sum5": sum(h["main_net"] for h in hist[:5]),
        "sum10": sum(h["main_net"] for h in hist[:10]),
    }


# --------------------------------------------------------------------------
# 腾讯：逐笔成交（盘中实时最细粒度）
# --------------------------------------------------------------------------
def tick_timeline(code: str) -> dict:
    """当日分笔的页数信息。腾讯把一天的分笔切成若干页，每页约 70 笔。"""
    sym = sina_symbol(code)
    txt = _text(f"https://stock.gtimg.cn/data/index.php?appn=detail&action=timeline&c={sym}",
                "https://gu.qq.com/", 10, 1)
    m = re.search(r'\[(\d{8}),"([^"]*)"\]', txt)
    if not m:
        return {"day": "", "pages": 0}
    day = m.group(1)
    pages = len([x for x in m.group(2).split("|") if x.strip()])
    return {"day": day, "pages": pages}


def tick_page(code: str, p: int) -> list[dict]:
    """第 p 页分笔：{i,t,price,vol,amt,dir}，dir: B=主动买 S=主动卖 M=中性"""
    sym = sina_symbol(code)
    txt = _text(f"https://stock.gtimg.cn/data/index.php?appn=detail&action=data&c={sym}&p={p}",
                "https://gu.qq.com/", 10, 0)
    m = re.search(r'=\[(?:-?\d+)?,"([^"]*)"\]', txt)
    if not m:
        return []
    out = []
    for item in m.group(1).split("|"):
        f = item.split("/")
        if len(f) < 7:
            continue
        try:
            out.append({
                "i": int(f[0]),
                "t": f[1],
                "price": float(f[2]),
                "vol": float(f[4]),    # 手
                "amt": float(f[5]),    # 元
                "dir": f[6],
            })
        except ValueError:
            continue
    return out


def tick_pages(code: str, pages: list[int]) -> list[dict]:
    """并发抓多页，控制总耗时。"""
    out: list[dict] = []
    if not pages:
        return out
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=8) as ex:
        for rows in ex.map(lambda p: tick_page(code, p), pages):
            out.extend(rows)
    return out


# --------------------------------------------------------------------------
# 东财：龙虎榜
# --------------------------------------------------------------------------
def _dc_full(report: str, columns: str, filter_: str, sort: str = "TRADE_DATE",
             order: str = "-1", size: int = 20) -> dict:
    url = ("https://datacenter-web.eastmoney.com/api/data/v1/get"
           f"?reportName={report}&columns={urllib.parse.quote(columns)}"
           f"&filter={urllib.parse.quote(filter_)}"
           f"&pageNumber=1&pageSize={size}"
           f"&sortColumns={sort}&sortTypes={order}&source=WEB&client=WEB")
    j = _json(url, "https://data.eastmoney.com/", 12, 1)
    return j.get("result") or {}


def _dc(report: str, columns: str, filter_: str, sort: str = "TRADE_DATE",
        order: str = "-1", size: int = 20) -> list:
    return _dc_full(report, columns, filter_, sort, order, size).get("data") or []


def lhb_records(code: str, days: int = 45) -> list[dict]:
    """个股龙虎榜上榜记录（近 days 天）。"""
    code = norm_code(code)
    since = time.strftime("%Y-%m-%d", time.localtime(time.time() - days * 86400))

    def run():
        cols = ("SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,"
                "BILLBOARD_NET_AMT,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT,"
                "CHANGE_RATE,TURNOVERRATE,ACCUM_AMOUNT")
        rows = _dc("RPT_DAILYBILLBOARD_DETAILSNEW", cols,
                   f"(SECURITY_CODE=\"{code}\")(TRADE_DATE>='{since}')", size=10)
        out = []
        for r in rows:
            out.append({
                "date": (r.get("TRADE_DATE") or "")[:10],
                "reason": r.get("EXPLANATION") or "",
                "net": _f(r.get("BILLBOARD_NET_AMT")),
                "buy": _f(r.get("BILLBOARD_BUY_AMT")),
                "sell": _f(r.get("BILLBOARD_SELL_AMT")),
                "pct": _f(r.get("CHANGE_RATE")),
                "turnover": _f(r.get("TURNOVERRATE")),
            })
        return out

    try:
        return _cached(f"lhb:{code}", 900, run)
    except Exception:
        return []


def lhb_seats(code: str, date: str) -> dict:
    """某日某股的买卖前五席位。date: 'YYYY-MM-DD'"""
    code = norm_code(code)

    def run():
        cols = "SECURITY_CODE,TRADE_DATE,OPERATEDEPT_NAME,BUY,SELL,NET"
        f = f"(TRADE_DATE='{date}')(SECURITY_CODE=\"{code}\")"
        res = {"buy": [], "sell": []}
        for side, rpt in (("buy", "RPT_BILLBOARD_DAILYDETAILSBUY"),
                          ("sell", "RPT_BILLBOARD_DAILYDETAILSSELL")):
            try:
                rows = _dc(rpt, cols, f, sort="BUY" if side == "buy" else "SELL", size=30)
            except Exception:
                rows = []
            seen, items = set(), []
            for r in rows:
                name = (r.get("OPERATEDEPT_NAME") or "").strip()
                key = (name, round(_f(r.get("BUY")), 2), round(_f(r.get("SELL")), 2))
                if key in seen:
                    continue
                seen.add(key)
                items.append({
                    "name": name,
                    "buy": _f(r.get("BUY")),
                    "sell": _f(r.get("SELL")),
                    "net": _f(r.get("NET")),
                })
            res[side] = items
        return res

    try:
        return _cached(f"seats:{code}:{date}", 1800, run)
    except Exception:
        return {"buy": [], "sell": []}


def seat_activity(name: str, days: int = 30) -> int:
    """该营业部近 days 天上榜次数（真实活跃度证据）。"""
    if not name or name in ("机构专用", "深股通专用", "沪股通专用"):
        return 0
    since = time.strftime("%Y-%m-%d", time.localtime(time.time() - days * 86400))

    def run():
        try:
            res = _dc_full("RPT_BILLBOARD_DAILYDETAILSBUY",
                           "SECURITY_CODE,TRADE_DATE,OPERATEDEPT_NAME",
                           f"(OPERATEDEPT_NAME=\"{name}\")(TRADE_DATE>='{since}')",
                           size=1)
        except Exception:
            return 0
        return int(res.get("count") or 0)

    try:
        return _cached(f"seat:{name}:{days}", 3600, run)
    except Exception:
        return 0


# --------------------------------------------------------------------------
# 市场情绪：涨跌停家数
# --------------------------------------------------------------------------
def market_pools() -> dict:
    """全市场涨停家数（市场情绪）。跌停/炸板接口当前不可用，不做展示。"""
    def run():
        today = time.strftime("%Y%m%d", time.localtime())
        try:
            u = ("https://push2ex.eastmoney.com/getTopicZTPool?"
                 "ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt"
                 f"&Pageindex=0&pagesize=1&sort=fbt:asc&date={today}")
            j = _json(u, "https://quote.eastmoney.com/", 10, 0)
            return {"zt": int(((j.get("data") or {}).get("tc")) or 0)}
        except Exception:
            return {}

    try:
        return _cached("pools", 120, run)
    except Exception:
        return {}


# --------------------------------------------------------------------------
# 搜索
# --------------------------------------------------------------------------
def search(q: str, limit: int = 8) -> list[dict]:
    q = (q or "").strip()
    if not q:
        return []
    out: list[dict] = []
    try:
        txt = _text("https://smartbox.gtimg.cn/s3/?q=" + urllib.parse.quote(q) + "&t=all",
                    "https://gu.qq.com/", 8, 0)
        m = re.search(r'v_hint="([^"]*)"', txt)
        if m and m.group(1) not in ("N", ""):
            raw = m.group(1)
            if "\\u" in raw:  # 腾讯返回 \\uXXXX 转义
                try:
                    raw = json.loads('"' + raw.replace('"', '\\"') + '"')
                except Exception:
                    pass
            for item in raw.split("^"):
                p = item.split("~")
                if len(p) < 3:
                    continue
                mk, cd, nm = p[0], p[1], p[2]
                if mk not in ("sh", "sz", "bj") or not cd.isdigit():
                    continue
                out.append({"code": cd, "name": nm, "market": mk})
                if len(out) >= limit:
                    break
    except Exception:
        pass
    if not out and re.fullmatch(r"\d{6}", q):
        quote = batch_quote([q]).get(q)
        out.append({"code": q, "name": quote["name"] if quote else q, "market": market_of(q)})
    return out
