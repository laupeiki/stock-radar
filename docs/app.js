/* 主力雷达 · 静态版（GitHub Pages 可直接托管，无后端）
 *
 * 数据全部在浏览器里直连：
 *   腾讯 qt.gtimg.cn        行情（CORS）
 *   腾讯 web.ifzq.gtimg.cn  分时（CORS）
 *   腾讯 stock.gtimg.cn     逐笔（script 标签注入，返回可执行 JS）
 *   东财 datacenter-web     龙虎榜（CORS）
 *
 * 新浪的资金流接口没有跨域头也没有 JSONP，浏览器取不到，
 * 所以四档资金改成用腾讯逐笔自己归类——同为「单笔成交金额」口径。
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);

  /* ---------------- 本地存储 ---------------- */
  const LS = {
    get(k, d) {
      try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }
      catch (e) { return d; }
    },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  };

  const DEFAULT_CFG = { interval: 20, mainWan: 5000, pct: 5, sound: true, bg: "#080b10" };
  let CFG = Object.assign({}, DEFAULT_CFG, LS.get("radar_cfg", {}));
  let WATCH = LS.get("radar_watch", [
    { code: "600519", name: "贵州茅台" },
    { code: "300750", name: "宁德时代" },
    { code: "000001", name: "平安银行" },
  ]);

  const S = {
    quotes: {}, ticks: {}, lhb: {}, minute: {},
    selected: null, alerts: [], priceHist: {},
    loadingTick: false, booted: false, timer: null,
  };

  /* ---------------- 小工具 ---------------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
  const fmtNum = (v, d = 2) => (v === null || v === undefined || isNaN(v) ? "—" : Number(v).toFixed(d));
  const fmtPct = (v) => (v === null || v === undefined || isNaN(v) ? "—" : (v > 0 ? "+" : "") + v.toFixed(2) + "%");

  function fmtMoney(v, signed) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    const a = Math.abs(v);
    let s = a >= 1e8 ? (a / 1e8).toFixed(2) + "亿" : a >= 1e4 ? (a / 1e4).toFixed(0) + "万" : a.toFixed(0);
    if (signed) s = (v > 0 ? "+" : v < 0 ? "-" : "") + s;
    return s;
  }

  function toast(msg, ms = 2200) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(t._h);
    t._h = setTimeout(() => t.classList.add("hidden"), ms);
  }

  const normCode = (s) => (String(s || "").match(/\d{6}/) || [""])[0];
  function symOf(code) {
    code = normCode(code);
    if (/^(43|83|87|88|92)/.test(code)) return "bj" + code;
    return (/^[69]/.test(code) ? "sh" : "sz") + code;
  }
  const dayKey = () => {
    const d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  };

  /* ---------------- 主题（与本地版同一套推导） ---------------- */
  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  function rgbToHsl({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (mx === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return { h: h * 360, s, l };
  }
  function hslToHex(h, s, l) {
    h = (((h % 360) + 360) % 360) / 360;
    s = Math.min(1, Math.max(0, s)); l = Math.min(1, Math.max(0, l));
    const f = (n) => {
      const k = (n + h * 12) % 12, a = s * Math.min(l, 1 - l);
      const c = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
      return Math.round(c * 255).toString(16).padStart(2, "0");
    };
    return "#" + f(0) + f(8) + f(4);
  }
  const hexA = (hex, a) => {
    const c = hexToRgb(hex) || { r: 0, g: 0, b: 0 };
    return `rgba(${c.r},${c.g},${c.b},${a})`;
  };

  function buildTheme(bg) {
    const rgb = hexToRgb(bg) || { r: 8, g: 11, b: 16 };
    const { h, s, l } = rgbToHsl(rgb);
    const lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
    const light = lum > 0.55, sch = s < 0.05 ? 0 : s, H = hslToHex;
    const up = light ? "#d92b3f" : "#f6465d";
    const dn = light ? "#0a9e63" : "#0ecb81";
    const v = {
      "--bg": bg, "--up": up, "--down": dn,
      "--up-soft": hexA(up, light ? 0.10 : 0.13),
      "--down-soft": hexA(dn, light ? 0.10 : 0.12),
    };
    if (!light) {
      v["--panel"] = H(h, s * 0.85, Math.min(0.99, l + 0.045));
      v["--panel-2"] = H(h, s * 0.85, Math.min(0.99, l + 0.09));
      v["--line"] = H(h, s * 0.95, Math.min(1, l + 0.15));
      v["--line-soft"] = H(h, s * 0.9, Math.min(1, l + 0.095));
      v["--text"] = "#ccd6e4"; v["--text-2"] = "#93a4b8";
      v["--muted"] = H(h, Math.min(0.16, sch), Math.min(0.62, l + 0.4));
    } else {
      v["--panel"] = H(h, s * 0.55, Math.min(1, l + 0.045));
      v["--panel-2"] = H(h, s * 0.55, Math.max(0, l - 0.03));
      v["--line"] = H(h, s * 0.45, Math.max(0, l - 0.15));
      v["--line-soft"] = H(h, s * 0.45, Math.max(0, l - 0.08));
      v["--text"] = "#1c2430"; v["--text-2"] = "#43505f";
      v["--muted"] = H(h, Math.min(0.1, sch), Math.max(0.22, l - 0.46));
    }
    return v;
  }

  function applyTheme(bg) {
    const valid = hexToRgb(bg) ? bg : "#080b10";
    const v = buildTheme(valid), root = document.documentElement;
    for (const k in v) root.style.setProperty(k, v[k]);
    CFG.bg = valid;
    LS.set("radar_theme", v);
    const sw = $("themeSwatches");
    if (sw) [...sw.children].forEach((el) => el.classList.toggle("active", el.dataset.bg === valid));
    const ci = $("themeColor");
    if (ci) ci.value = valid;
  }

  const PRESETS = [
    { name: "默认深色", bg: "#080b10" }, { name: "纯黑", bg: "#000000" },
    { name: "深蓝", bg: "#0a1626" }, { name: "墨绿", bg: "#07130e" },
    { name: "石板灰", bg: "#171a1f" }, { name: "浅灰", bg: "#eef1f5" },
    { name: "米白", bg: "#f6f2e7" },
  ];

  /* ---------------- 数据：脚本注入（绕开跨域） ---------------- */
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = false;
      s.onload = () => { s.remove(); resolve(); };
      s.onerror = () => { s.remove(); reject(new Error("script failed")); };
      document.head.appendChild(s);
    });
  }

  /* ---------------- 数据：行情（CORS） ---------------- */
  async function quoteBatch(codes) {
    if (!codes.length) return {};
    const q = codes.map(symOf).join(",");
    const r = await fetch(`https://qt.gtimg.cn/q=${q}&_=${Date.now()}`, { cache: "no-store" });
    const buf = await r.arrayBuffer();
    const txt = new TextDecoder("gbk").decode(buf);
    const out = {};
    const re = /v_([a-z]{2})(\d{6})="([^"]*)"/g;
    let m;
    while ((m = re.exec(txt))) {
      const f = m[3].split("~");
      if (f.length < 50) continue;
      const px = +f[3] || 0, prev = +f[4] || 0;
      let pct = +f[32] || 0;
      if (!pct && prev > 0 && px > 0) pct = (px - prev) / prev * 100;
      const lu = +f[47] || 0, ld = +f[48] || 0;
      out[m[2]] = {
        code: m[2], name: f[1], price: px, prev: prev, open: +f[5] || 0,
        high: +f[33] || +f[41] || 0, low: +f[34] || +f[42] || 0,
        pct, chg: +f[31] || 0,
        vol: +f[36] || +f[6] || 0, amountWan: +f[37] || +f[57] || 0,
        turnover: +f[38] || 0, vr: +f[49] || 0, amp: +f[43] || 0,
        fcap: +f[44] || 0, tcap: +f[45] || 0,
        limitUp: lu, limitDown: ld,
        outer: +f[7] || 0, inner: +f[8] || 0,
        isUp: lu > 0 && prev > 0 && lu > prev * 1.02 && px >= lu - 1e-6,
        isDown: ld > 0 && prev > 0 && ld < prev * 0.98 && px <= ld + 1e-6,
        qtime: f[30] || "",
      };
    }
    return out;
  }

  /* ---------------- 数据：分时（CORS） ---------------- */
  async function fetchMinute(code) {
    const sym = symOf(code);
    const r = await fetch(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}&_=${Date.now()}`);
    const j = await r.json();
    const node = ((j.data || {})[sym] || {}).data || {};
    const raw = node.data || [];
    const out = [];
    let prevVol = 0;
    for (const line of raw) {
      const p = line.split(" ");
      if (p.length < 3) continue;
      const hhmm = p[0];
      if (!/^\d{4}$/.test(hhmm) || hhmm > "1500" || hhmm < "0925") continue;
      const price = +p[1] || 0, cumVol = +p[2] || 0, cumAmt = +p[3] || 0;
      if (!price) continue;
      out.push({
        t: hhmm.slice(0, 2) + ":" + hhmm.slice(2),
        price, avg: cumVol > 0 && cumAmt > 0 ? cumAmt / (cumVol * 100) : price,
        vol: cumVol - prevVol,
      });
      prevVol = cumVol;
    }
    return out;
  }

  /* ---------------- 数据：逐笔（script 注入 + 增量 + 本地缓存） ---------------- */
  const SUPER = 1e6, HUGE = 5e6, LARGE = 2e5;

  function emptyAgg(day) {
    return {
      day: day || "", last: -1, n: 0, total: 0, sum: 0,
      tiers: { super: [0, 0, 0], large: [0, 0, 0], medium: [0, 0, 0], small: [0, 0, 0] },
      supCnt: 0, supBuy: 0, supSell: 0, sumSup: 0,
      hugeCnt: 0, hugeAmt: 0, peak: null, recent: [],
    };
  }

  function addTick(agg, t) {
    const a = t.amt;
    const tier = a >= SUPER ? "super" : a >= LARGE ? "large" : a >= 2e4 ? "medium" : "small";
    const k = t.dir === "B" ? 0 : t.dir === "S" ? 1 : 2;
    if (k < 2) agg.tiers[tier][k] += a;
    agg.tiers[tier][2] += a;
    agg.n++; agg.total += a; agg.sum += a;
    // 集合竞价是撮合汇总，不是单笔委托，不参与"最大单笔/大单流"这类结构指标
    const isAuction = t.t <= "09:25:00" || t.t >= "14:57:00";
    if (a >= SUPER && !isAuction) {
      agg.supCnt++; agg.sumSup += a;
      if (t.dir === "B") agg.supBuy++;
      else if (t.dir === "S") agg.supSell++;
      if (!agg.peak || a > agg.peak.amt) agg.peak = { t: t.t, price: t.price, amt: a, dir: t.dir };
      agg.recent.push({ t: t.t, price: t.price, amt: a, vol: t.vol, dir: t.dir });
      if (agg.recent.length > 60) agg.recent = agg.recent.slice(-60);
    }
    if (a >= HUGE && !isAuction) { agg.hugeCnt++; agg.hugeAmt += a; }
  }

  async function loadTicks(code, onProgress) {
    const sym = symOf(code), day = dayKey();
    let agg = LS.get(`radar_tk2_${day}_${code}`, null);
    if (!agg || agg.day !== day) agg = emptyAgg(day);

    // 时间轴：拿到页数
    await loadScript(`https://stock.gtimg.cn/data/index.php?appn=detail&action=timeline&c=${sym}&_=${Date.now()}`);
    const tl = window["v_detail_time_" + sym];
    delete window["v_detail_time_" + sym];
    if (!Array.isArray(tl) || tl[0] !== +day) {
      if (agg.day !== day) return { agg, done: true };
    }
    const ranges = String(tl[1] || "").split("|").filter(Boolean);
    const pages = ranges.length;
    if (!pages) return { agg, done: true };

    // 有缓存就只补最后两页
    const from = agg.last >= 0 ? Math.max(0, pages - 2) : 0;
    for (let p = from; p < pages; p++) {
      await loadScript(`https://stock.gtimg.cn/data/index.php?appn=detail&action=data&c=${sym}&p=${p}&_=${Date.now()}`);
      const arr = window["v_detail_data_" + sym];
      delete window["v_detail_data_" + sym];
      if (!Array.isArray(arr) || typeof arr[1] !== "string") continue;
      for (const item of arr[1].split("|")) {
        const f = item.split("/");
        if (f.length < 7) continue;
        const i = +f[0];
        if (!(i > agg.last)) continue;
        agg.last = i;
        addTick(agg, { t: f[1], price: +f[2] || 0, vol: +f[4] || 0, amt: +f[5] || 0, dir: f[6] });
      }
      if (onProgress) onProgress(p + 1, pages);
    }
    if (agg.n > 0) LS.set(`radar_tk2_${day}_${code}`, agg);
    return { agg, done: true };
  }

  /* ---------------- 数据：龙虎榜（东财，CORS） ---------------- */
  const SEATS = {
    "上海江苏路": ["章盟主"], "绍兴": ["赵老哥"], "上海溧阳路": ["溧阳路"],
    "深圳振华路": ["深圳帮"], "佛山季华六路": ["佛山无影脚"], "南京太平南路": ["南京敢死队"],
    "宁波桑田路": ["宁波桑田路"], "杭州上塘路": ["杭州帮"], "杭州延安路": ["杭州帮"],
    "厦门厦禾路": ["厦门帮"], "北京中关村大街": ["北京帮"], "上海建国西路": ["上海帮"],
    "拉萨东环路": ["拉萨天团"], "拉萨团结路": ["拉萨天团"], "广州临江大道": ["临江大道"],
  };

  function classifySeat(name) {
    const n = String(name || "");
    if (n.includes("机构专用")) return { kind: "inst", label: "机构专用" };
    if (/^(深股通|沪股通|港股通|陆股通)/.test(n)) return { kind: "north", label: "北向资金" };
    for (const k in SEATS) if (n.includes(k)) return { kind: "hot", label: SEATS[k][0] };
    let short = n.replace(/证券营业部|证券股份有限公司|有限公司|证券/g, "");
    return { kind: "seat", label: short.slice(0, 12) || n.slice(0, 12) };
  }

  async function fetchLHB(code) {
    const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
    const cols = "SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,BILLBOARD_NET_AMT,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT";
    const f = encodeURIComponent(`(SECURITY_CODE="${code}")(TRADE_DATE>='${since}')`);
    const u1 = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_DAILYBILLBOARD_DETAILSNEW`
      + `&columns=${cols}&filter=${f}&pageNumber=1&pageSize=10&sortColumns=TRADE_DATE&sortTypes=-1&source=WEB&client=WEB`;
    let recs = [];
    try {
      const j = await (await fetch(u1)).json();
      recs = ((j.result || {}).data) || [];
    } catch (e) { return null; }
    if (!recs.length) return { records: [], latest: null };

    const d = String(recs[0].TRADE_DATE || "").slice(0, 10);
    const sf = encodeURIComponent(`(TRADE_DATE='${d}')(SECURITY_CODE="${code}")`);
    const scols = "SECURITY_CODE,TRADE_DATE,OPERATEDEPT_NAME,BUY,SELL,NET";
    const seats = [];
    for (const rpt of ["RPT_BILLBOARD_DAILYDETAILSBUY", "RPT_BILLBOARD_DAILYDETAILSSELL"]) {
      try {
        const j = await (await fetch(`https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=${rpt}`
          + `&columns=${scols}&filter=${sf}&pageNumber=1&pageSize=30&source=WEB&client=WEB`)).json();
        for (const r of (((j.result || {}).data) || [])) {
          seats.push({
            name: r.OPERATEDEPT_NAME || "", buy: +r.BUY || 0, sell: +r.SELL || 0, net: +r.NET || 0,
            ...classifySeat(r.OPERATEDEPT_NAME),
          });
        }
      } catch (e) {}
    }
    const seen = new Set(), rows = [];
    for (const s of seats) {
      const key = s.kind === "inst" ? `i|${s.buy}|${s.sell}` : `n|${s.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(s);
    }
    const bundle = (kinds) => {
      const sel = rows.filter((r) => kinds.includes(r.kind));
      return {
        buy: sel.reduce((a, r) => a + r.buy, 0),
        sell: sel.reduce((a, r) => a + r.sell, 0),
        net: sel.reduce((a, r) => a + r.net, 0),
        count: sel.length,
        seats: sel,
      };
    };
    return {
      records: recs,
      latest: {
        date: d, reason: recs[0].EXPLANATION || "",
        net: +recs[0].BILLBOARD_NET_AMT || 0,
        buy: +recs[0].BILLBOARD_BUY_AMT || 0,
        sell: +recs[0].BILLBOARD_SELL_AMT || 0,
        inst: bundle(["inst"]), hot: bundle(["hot", "seat"]), north: bundle(["north"]),
      },
    };
  }

  /* ---------------- 数据：搜索（script 注入） ---------------- */
  async function searchStocks(q) {
    await loadScript(`https://smartbox.gtimg.cn/s3/?q=${encodeURIComponent(q)}&t=all&_=${Date.now()}`);
    let raw = window.v_hint;
    delete window.v_hint;
    if (!raw || raw === "N") return [];
    try { if (raw.includes("\\u")) raw = JSON.parse('"' + raw.replace(/"/g, '\\"') + '"'); } catch (e) {}
    const out = [];
    for (const item of String(raw).split("^")) {
      const p = item.split("~");
      if (p.length >= 3 && ["sh", "sz", "bj"].includes(p[0]) && /^\d{6}$/.test(p[1])) {
        out.push({ code: p[1], name: p[2] });
      }
    }
    return out.slice(0, 8);
  }

  /* ---------------- 汇总四档 ---------------- */
  function summarize(agg) {
    if (!agg || !agg.n) return null;
    const t = agg.tiers, sum = agg.total;
    const mk = (k) => {
      const [b, s, tot] = t[k];
      return {
        in: b, out: s, net: b - s, total: tot,
        neu: Math.max(0, tot - b - s),                 // 中性盘（主动买/卖都不算）
        ratio: sum ? (b - s) / sum * 100 : 0,
        neuRatio: tot ? Math.max(0, tot - b - s) / tot * 100 : 0,
      };
    };
    const sup = mk("super"), lg = mk("large"), md = mk("medium"), sm = mk("small");
    const blend = (a, b) => ({
      in: a.in + b.in, out: a.out + b.out, net: a.net + b.net,
      total: a.total + b.total, neu: a.neu + b.neu,
      ratio: sum ? (a.net + b.net) / sum * 100 : 0,
      neuRatio: (a.total + b.total) ? (a.neu + b.neu) / (a.total + b.total) * 100 : 0,
    });
    const main = blend(sup, lg);
    const retail = blend(md, sm);
    return {
      tiers: { super: sup, large: lg, medium: md, small: sm },
      main, retail, total: sum,
      avgSup: agg.supCnt ? agg.sumSup / agg.supCnt : 0,
      avgAll: agg.n ? agg.sum / agg.n : 0,
      tick: agg,
    };
  }

  /* ---------------- 图表 ---------------- */
  function sessMin(ms) {
    const d = new Date(ms);
    const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    if (m <= 11 * 60 + 30) return Math.max(0, m - (9 * 60 + 30));
    if (m >= 13 * 60) return Math.min(240, 120 + (m - 13 * 60));
    return 120;
  }
  function tMin(hhmm) {
    const [h, m] = String(hhmm).split(":").map(Number);
    const v = h * 60 + m;
    if (v <= 11 * 60 + 30) return Math.max(0, v - (9 * 60 + 30));
    if (v < 13 * 60) return 120;
    return Math.min(240, 120 + (v - 13 * 60));
  }

  function drawChart(q, minute, series) {
    const cv = $("chart");
    if (!cv || !q) return;
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth || 600, H = cv.clientHeight || 300;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    else if (cv.height !== Math.round(H * dpr)) { cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    g.font = "10px ui-monospace, Consolas, monospace";
    g.textBaseline = "middle";

    const padL = 46, padR = 64, padT = 8, padB = 24, gap = 14;
    const innerW = W - padL - padR;
    const hasFlow = series && series.length >= 3;
    const bodyH = H - padT - padB - (hasFlow ? gap : 0);
    const priceH = hasFlow ? bodyH * 0.62 : bodyH;
    const flowH = hasFlow ? bodyH * 0.38 : 0;
    const priceTop = padT, priceBot = padT + priceH;
    const flowTop = priceBot + gap, flowBot = flowTop + flowH;

    const cs = getComputedStyle(document.documentElement);
    const V = (n, d) => (cs.getPropertyValue(n) || "").trim() || d;
    const C_UP = V("--up", "#f6465d"), C_DOWN = V("--down", "#0ecb81");
    const MUTED = V("--muted", "#5b6b80"), GRID = hexA(V("--line", "#1c2734"), 0.85);

    for (let i = 0; i <= 4; i++) {
      const y = priceTop + (priceH / 4) * i;
      g.strokeStyle = GRID; g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + innerW, y); g.stroke();
    }
    if (hasFlow) {
      for (let i = 0; i <= 2; i++) {
        const y = flowTop + (flowH / 2) * i;
        g.strokeStyle = GRID; g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + innerW, y); g.stroke();
      }
    }

    const xOf = (mn) => padL + (innerW * Math.max(0, Math.min(240, mn))) / 240;
    const prev = q.prev || (minute.length ? minute[0].price : 0);

    if (!minute.length) {
      g.fillStyle = MUTED; g.textAlign = "center";
      g.fillText("暂无分时数据", padL + innerW / 2, priceTop + priceH / 2);
      return;
    }

    const prices = minute.map((m) => m.price);
    let lo = Math.min(...prices, prev), hi = Math.max(...prices, prev);
    if (hi === lo) { hi += 0.01; lo -= 0.01; }
    const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
    const yOf = (v) => priceBot - ((v - lo) / (hi - lo)) * priceH;

    if (prev > 0) {
      g.strokeStyle = hexA(MUTED, 0.55); g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(padL, yOf(prev)); g.lineTo(padL + innerW, yOf(prev)); g.stroke();
      g.setLineDash([]);
    }

    g.textAlign = "left"; g.fillStyle = MUTED;
    for (let i = 0; i <= 4; i++) {
      const v = hi - ((hi - lo) / 4) * i;
      g.fillText(v.toFixed(2), padL + innerW + 6, priceTop + (priceH / 4) * i);
    }
    g.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const v = hi - ((hi - lo) / 4) * i;
      const pct = prev ? (v - prev) / prev * 100 : 0;
      g.fillStyle = pct > 0.001 ? hexA(C_UP, 0.8) : pct < -0.001 ? hexA(C_DOWN, 0.8) : MUTED;
      g.fillText((Math.abs(pct) < 0.05 ? "0.0" : (pct > 0 ? "+" : "") + pct.toFixed(1)) + "%",
        padL - 6, priceTop + (priceH / 4) * i);
    }

    const up = prices[prices.length - 1] >= prev;
    const lineColor = up ? C_UP : C_DOWN;
    const pts = minute.map((m) => [xOf(tMin(m.t)), yOf(m.price)]);

    const grad = g.createLinearGradient(0, priceTop, 0, priceBot);
    grad.addColorStop(0, hexA(lineColor, 0.26)); grad.addColorStop(1, hexA(lineColor, 0));
    g.beginPath(); g.moveTo(pts[0][0], priceBot);
    pts.forEach((p) => g.lineTo(p[0], p[1]));
    g.lineTo(pts[pts.length - 1][0], priceBot); g.closePath();
    g.fillStyle = grad; g.fill();

    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.strokeStyle = lineColor; g.lineWidth = 1.4; g.lineJoin = "round"; g.stroke();

    const avgPts = minute.filter((m) => m.avg > 0).map((m) => [xOf(tMin(m.t)), yOf(m.avg)]);
    if (avgPts.length > 1) {
      g.beginPath();
      avgPts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.strokeStyle = hexA(V("--warn", "#f0b90b"), 0.7); g.lineWidth = 1; g.stroke();
    }

    const last = pts[pts.length - 1];
    g.fillStyle = lineColor;
    g.beginPath(); g.arc(last[0], last[1], 2.6, 0, Math.PI * 2); g.fill();
    g.textAlign = "left";
    g.fillText(fmtNum(prices[prices.length - 1]), padL + innerW + 6, last[1]);

    g.fillStyle = MUTED; g.textAlign = "center";
    [["09:30", 0], ["10:30", 60], ["11:30/13:00", 120], ["14:00", 180], ["15:00", 240]]
      .forEach(([label, mn], i, arr) => {
        g.textAlign = i === 0 ? "left" : i === arr.length - 1 ? "right" : "center";
        g.fillText(label, xOf(mn), H - 6);
      });

    if (!hasFlow) { $("chartNote").textContent = "主力资金采样中"; return; }
    $("chartNote").textContent = `主力资金采样 ${series.length} 个点`;

    const vals = series.map((p) => p[1]);
    const maxAbs = Math.max(1, ...vals.map(Math.abs));
    const mid = (flowTop + flowBot) / 2;
    const fyOf = (v) => mid - (v / maxAbs) * (flowH / 2 - 4);
    g.strokeStyle = hexA(MUTED, 0.45);
    g.beginPath(); g.moveTo(padL, mid); g.lineTo(padL + innerW, mid); g.stroke();

    const step = series.map((p) => [xOf(sessMin(p[0])), fyOf(p[1])]);
    const fCol = vals[vals.length - 1] >= 0 ? C_UP : C_DOWN;
    g.beginPath(); g.moveTo(step[0][0], mid);
    step.forEach((p) => g.lineTo(p[0], p[1]));
    g.lineTo(step[step.length - 1][0], mid); g.closePath();
    g.fillStyle = hexA(fCol, 0.22); g.fill();
    g.beginPath();
    step.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.strokeStyle = hexA(fCol, 0.95); g.lineWidth = 1.3; g.stroke();

    const lp = step[step.length - 1];
    g.fillStyle = fCol;
    g.beginPath(); g.arc(lp[0], lp[1], 2.4, 0, Math.PI * 2); g.fill();
    g.textAlign = "left";
    g.fillText(fmtMoney(vals[vals.length - 1], true), padL + innerW + 6, lp[1]);
    g.fillStyle = MUTED;
    g.fillText(fmtMoney(maxAbs), padL + innerW + 6, flowTop + 6);
    g.fillText(fmtMoney(-maxAbs), padL + innerW + 6, flowBot - 6);
  }

  /* ---------------- 渲染 ---------------- */
  function sessionInfo() {
    const d = new Date();
    const wd = d.getDay();
    const t = d.getHours() * 100 + d.getMinutes();
    if (wd === 0 || wd === 6) return { label: "周末休市", live: false };
    if (t >= 930 && t <= 1130) return { label: "交易中", live: true };
    if (t > 1130 && t < 1300) return { label: "午间休市", live: false };
    if (t >= 1300 && t <= 1500) return { label: "交易中", live: true };
    if (t < 930) return { label: "盘前", live: false };
    return { label: "已收盘", live: false };
  }

  function renderStatus() {
    const si = sessionInfo();
    const d = new Date();
    const ds = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const pill = $("sessionPill");
    pill.textContent = `${si.label} · ${ds}${si.live ? " ●" : ""}`;
    pill.className = "pill " + (si.live ? "live" : "ghost");
    $("pollPill").textContent = "更新 " + d.toTimeString().slice(0, 8);
  }

  function renderWatchlist() {
    const box = $("watchlist");
    const items = WATCH.map((w) => {
      const q = S.quotes[w.code] || {};
      const f = S.ticks[w.code] ? summarize(S.ticks[w.code]) : null;
      return { w, q, f };
    });
    let totalMain = 0, nIn = 0, nOut = 0;
    items.forEach(({ f }) => {
      if (!f) return;
      totalMain += f.main.net;
      if (f.main.net > 0) nIn++; else if (f.main.net < 0) nOut++;
    });
    const sm = $("sumMain");
    sm.textContent = fmtMoney(totalMain, true);
    sm.className = "v " + cls(totalMain);
    $("sumIn").textContent = nIn;
    $("sumOut").textContent = nOut;
    $("watchCount").textContent = `(${WATCH.length})`;

    box.innerHTML = items.map(({ w, q, f }) => {
      const pct = q.pct || 0;
      const main = f ? f.main.net : null;
      let tags = "";
      if (q.isUp) tags += `<span class="tag up">涨停</span>`;
      if (q.isDown) tags += `<span class="tag down">跌停</span>`;
      return `<div class="stockcard${w.code === S.selected ? " active" : ""}" data-code="${w.code}">
        <div class="row1">
          <span class="nm">${esc(w.name || q.name || w.code)}</span>
          <span class="cd">${w.code}</span>
          <span class="px ${cls(pct)}">${fmtNum(q.price)}</span>
        </div>
        <div class="row2">
          <span class="pct ${cls(pct)} ${pct > 0 ? "bg-up" : pct < 0 ? "bg-down" : ""}">${fmtPct(pct)}</span>
          <span class="tags">${tags}</span>
          <span class="main ${main === null ? "flat" : cls(main)}">${main === null ? "点击加载" : fmtMoney(main, true)}</span>
        </div>
        <div class="sub">
          <span>占比 ${f ? fmtNum(f.main.ratio, 1) + "%" : "—"}</span>
          <span>换手 ${fmtNum(q.turnover)}%</span>
          <span class="del" title="移出自选">✕</span>
        </div>
      </div>`;
    }).join("");

    box.querySelectorAll(".stockcard").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("del")) {
          e.stopPropagation();
          WATCH = WATCH.filter((x) => x.code !== el.dataset.code);
          LS.set("radar_watch", WATCH);
          if (S.selected === el.dataset.code) S.selected = null;
          renderWatchlist(); selectStock(WATCH[0] && WATCH[0].code);
          return;
        }
        selectStock(el.dataset.code);
      });
    });
  }

  function renderDetail() {
    const code = S.selected;
    const q = S.quotes[code];
    if (!code || !q) {
      $("dName").textContent = "—"; $("dCode").textContent = "—";
      return;
    }
    $("dName").textContent = q.name || code;
    $("dCode").textContent = code;
    $("dPrice").textContent = fmtNum(q.price);
    $("dPrice").className = "p " + cls(q.pct);
    $("dChange").textContent = (q.chg > 0 ? "+" : "") + fmtNum(q.chg) + "  " + fmtPct(q.pct);
    $("dChange").className = "c " + cls(q.pct);

    const f = S.ticks[code] ? summarize(S.ticks[code]) : null;
    const tags = [];
    if (q.isUp) tags.push('<span class="tag up">涨停</span>');
    if (q.isDown) tags.push('<span class="tag down">跌停</span>');
    if (f && Math.abs(f.main.ratio) >= 10) {
      tags.push(`<span class="tag ${f.main.ratio > 0 ? "up" : "down"}">主力${f.main.ratio > 0 ? "控盘" : "出逃"}</span>`);
    }
    if (f && f.main.net > 0 && q.pct < 0) tags.push('<span class="tag info">逆势吸筹</span>');
    if (f && f.main.net < 0 && q.pct > 0) tags.push('<span class="tag warn">拉高出货?</span>');
    $("dTags").innerHTML = tags.join("");

    // 主力拆解
    if (!f) {
      $("mainStrip").innerHTML = `<span class="muted small">正在拉取逐笔…</span>`;
      $("flowTable").innerHTML = "";
    } else {
      $("mainStrip").innerHTML = `
        <span class="kv">主动大单净额</span>
        <span class="big ${cls(f.main.net)}">${fmtMoney(f.main.net, true)}</span>
        <span class="kv">主动买 <b>${fmtMoney(f.main.in)}</b></span>
        <span class="kv">主动卖 <b>${fmtMoney(f.main.out)}</b></span>
        <span class="kv">占成交 <b>${fmtNum(f.main.ratio, 1)}%</b></span>
        <span class="kv">中性盘 <b>${fmtMoney(f.main.neu)}</b>（${fmtNum(f.main.neuRatio, 0)}%）</span>`;
      const rows = [
        ["主力合计", f.main, "sum", "#93a4b8"],
        ["超大单", f.tiers.super, "", "var(--up)"],
        ["大单", f.tiers.large, "", "#d4758a"],
        ["中单", f.tiers.medium, "dim", "#4c6a8a"],
        ["小单", f.tiers.small, "dim", "#3c5570"],
      ];
      $("flowTable").innerHTML = `<tr><th>档位</th><th>主动买</th><th>主动卖</th><th>净额</th><th>中性</th></tr>`
        + rows.map(([n, d, k, c]) => `<tr class="${k}">
            <td><span class="tier"><i style="background:${c}"></i>${n}</span></td>
            <td>${fmtMoney(d.in)}</td><td>${fmtMoney(d.out)}</td>
            <td class="${cls(d.net)}">${fmtMoney(d.net, true)}</td>
            <td class="ratio">${fmtMoney(d.neu)}</td></tr>`).join("");
    }

    renderTick(f);
    renderWho(q);
    const series = (S.priceHist[code] || []);
    drawChart(q, S.minute[code] || [], series);
  }

  function renderTick(f) {
    const box = $("tickStats"), flow = $("tickFlow"), note = $("tickNote");
    if (!f) { note.textContent = "加载中…"; box.innerHTML = ""; flow.innerHTML = ""; return; }
    const t = f.tick;
    note.textContent = `当日 ${t.n} 笔 · 超大单 ${t.supCnt} 笔`;
    const ratio = f.avgAll ? f.avgSup / f.avgAll : 0;
    const hugeShare = t.supCnt ? t.hugeCnt / t.supCnt : 0;
    let style = "—";
    if (t.supCnt >= 5) {
      if (ratio >= 4.5 && hugeShare >= 0.25) style = "大额集中扫单";
      else if (ratio <= 2.8 && t.supCnt >= 20) style = "拆单分散成交";
      else style = "混合";
    }
    const cells = [
      ["超大单笔数", `${t.supCnt} 笔`, ""],
      ["超大单占成交", `${((f.main.total + f.retail.total) ? f.tiers.super.total / f.total * 100 : 0).toFixed(1)}%`, ""],
      ["单笔均值", fmtMoney(f.avgSup), ""],
      ["单笔放大", `${ratio.toFixed(1)}×`, ratio >= 4.5 ? "up" : ""],
      ["最大单笔", t.peak ? fmtMoney(t.peak.amt) : "—", ""],
      ["≥500 万", `${t.hugeCnt} 笔`, t.hugeCnt ? "up" : ""],
      ["主动买/卖笔数", `${t.supBuy} / ${t.supSell}`, ""],
      ["成交形态", style, ""],
    ];
    box.innerHTML = cells.map(([k, v, c]) =>
      `<div class="stat"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`).join("");

    const rows = (t.recent || []).slice(-14).reverse();
    flow.innerHTML = rows.length ? rows.map((r) => {
      const vol = r.vol >= 1e4 ? (r.vol / 1e4).toFixed(2) + "万手" : Math.round(r.vol) + "手";
      const d = r.dir === "B" ? "买" : r.dir === "S" ? "卖" : "中";
      return `<div class="tickrow">
        <span class="t">${esc(r.t)}</span>
        <span class="p">${fmtNum(r.price)}</span>
        <span class="a ${r.dir === "B" ? "up" : r.dir === "S" ? "down" : ""}">${fmtMoney(r.amt)}</span>
        <span class="a">${vol}</span>
        <span class="dir ${r.dir}">${d}</span></div>`;
    }).join("") : `<div class="muted small" style="padding:6px 2px">今日暂无 ≥100 万的大单</div>`;
  }

  function renderWho(q) {
    const box = $("whoTable"), tags = $("seatList"), head = $("lhbDate");
    const l = S.lhb[S.selected];
    const today = new Date();
    const td = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const tdShort = td.slice(5);
    if (!l) { head.textContent = "龙虎榜（加载中）"; box.innerHTML = ""; tags.innerHTML = ""; return; }
    if (!l.records.length) {
      head.textContent = "龙虎榜（盘后公布）";
      box.innerHTML = `<tr><td class="muted-cell">近 45 个交易日未上龙虎榜</td></tr>`;
      tags.innerHTML = "";
      return;
    }
    const lt = l.latest;
    const isToday = lt.date === td;
    head.textContent = isToday ? `龙虎榜 ${lt.date} · 今日榜单` : `龙虎榜 ${lt.date} · 今日${tdShort}未公布`;
    const defs = [["机构", lt.inst, "info"], ["游资", lt.hot, "warn"], ["北向", lt.north, ""]];
    box.innerHTML = `<tr><th>类别</th><th>席位</th><th>买入</th><th>卖出</th><th>净额</th></tr>`
      + defs.map(([n, d, c]) => d && d.count
        ? `<tr><td><span class="tag ${c}">${n}</span></td><td class="ratio">${d.count} 席</td>
           <td>${fmtMoney(d.buy)}</td><td>${fmtMoney(d.sell)}</td>
           <td class="${cls(d.net)}">${fmtMoney(d.net, true)}</td></tr>`
        : `<tr class="dim"><td>${n}</td><td class="ratio">—</td><td>—</td><td>—</td><td>—</td></tr>`).join("");

    const hot = (lt.hot.seats || []).slice(0, 3);
    tags.innerHTML = hot.length
      ? `<span class="muted small">游资席位</span>` + hot.map((x) =>
          `<span class="tag warn">${esc(x.label)} <b class="${cls(x.net)}">${fmtMoney(x.net, true)}</b></span>`).join("")
      : "";
  }

  /* ---------------- 选中逻辑 ---------------- */
  async function selectStock(code) {
    if (!code) return;
    S.selected = code;
    renderWatchlist();
    // 先出行情和龙虎榜，逐笔慢慢来
    renderDetail();
    if (!S.quotes[code]) {
      S.quotes = Object.assign(S.quotes, await quoteBatch([code]));
      renderDetail();
    }
    if (!S.minute[code]) {
      try { S.minute[code] = await fetchMinute(code); } catch (e) { S.minute[code] = []; }
      renderDetail();
    }
    if (!S.lhb[code]) {
      fetchLHB(code).then((r) => { S.lhb[code] = r || { records: [], latest: null }; renderDetail(); }).catch(() => {});
    }
    if (!S.ticks[code] || S.ticks[code].last < 0 || S.ticks[code].day !== dayKey()) {
      await loadTicksFor(code);
    }
  }

  async function loadTicksFor(code) {
    const note = $("tickNote");
    try {
      if (note && S.selected === code) note.textContent = "拉取逐笔 0/…";
      const { agg } = await loadTicks(code, (p, total) => {
        if (S.selected === code && note) note.textContent = `拉取逐笔 ${p}/${total}`;
      });
      S.ticks[code] = agg;
      if (S.selected === code) { renderWatchlist(); renderDetail(); }
      pushSample(code, summarize(agg));
    } catch (e) {
      if (note) note.textContent = "逐笔拉取失败（接口限流？稍后自动重试）";
    }
  }

  // 盘中主力累计采样（浏览器没有分时资金接口，只能自己采样）
  function pushSample(code, f) {
    if (!f) return;
    const arr = S.priceHist[code] || (S.priceHist[code] = []);
    const now = Date.now();
    if (arr.length && now - arr[arr.length - 1][0] < 15000) return;
    arr.push([now, f.main.net]);
    if (arr.length > 600) arr.shift();
  }

  /* ---------------- 提醒 ---------------- */
  const lastAlert = {};
  function checkAlerts() {
    const now = Date.now();
    WATCH.forEach(({ code, name }) => {
      const q = S.quotes[code];
      const f = S.ticks[code] ? summarize(S.ticks[code]) : null;
      if (!q) return;
      const fire = (type, level, title, text) => {
        const k = code + type;
        if (now - (lastAlert[k] || 0) < 300000) return;
        lastAlert[k] = now;
        S.alerts.unshift({ id: now + Math.random(), time: new Date().toTimeString().slice(0, 8), code, name: name || q.name, level, title, text });
        if (S.alerts.length > 100) S.alerts.length = 100;
        renderAlerts();
        if (CFG.sound) beep(level);
      };
      if (q.isUp) fire("up", "good", "涨停", `${q.name} 触及涨停 ${q.price}`);
      else if (q.isDown) fire("down", "danger", "跌停", `${q.name} 触及跌停 ${q.price}`);
      else if (Math.abs(q.pct) >= CFG.pct) {
        if (q.pct > 0) fire("pctup", "good", "快速拉升", `${q.name} 涨幅 ${q.pct.toFixed(2)}%`);
        else fire("pctdn", "danger", "快速下挫", `${q.name} 跌幅 ${q.pct.toFixed(2)}%`);
      }
      if (f && Math.abs(f.main.net) >= CFG.mainWan * 1e4) {
        const side = `买 ${fmtMoney(f.main.in)} / 卖 ${fmtMoney(f.main.out)}`;
        if (f.main.net > 0) fire("fin", "good", "主力大幅流入", `${q.name} 净流入 ${fmtMoney(f.main.net)}（${side}）`);
        else fire("fout", "danger", "主力大幅流出", `${q.name} 净流出 ${fmtMoney(f.main.net)}（${side}）`);
      }
    });
  }

  let audioCtx = null;
  function beep(level) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.connect(g); g.connect(audioCtx.destination);
      o.type = "sine";
      o.frequency.value = level === "danger" ? 420 : 880;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.09, audioCtx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.28);
      o.start(); o.stop(audioCtx.currentTime + 0.3);
    } catch (e) {}
  }

  function renderAlerts() {
    const list = $("alertList");
    if (!S.alerts.length) {
      list.innerHTML = `<div class="alertempty">暂无提醒<br/>盘中主力大幅流入/流出、涨跌停时会在这里弹出</div>`;
      return;
    }
    list.innerHTML = S.alerts.map((a) => `
      <div class="alertitem ${a.level}">
        <div class="top"><span class="t">${esc(a.time)}</span>
          <span class="ti ${a.level === "good" ? "up" : a.level === "danger" ? "down" : ""}">${esc(a.title)}</span>
          <span class="code">${esc(a.name)} ${a.code}</span></div>
        <div class="tx">${esc(a.text)}</div>
      </div>`).join("");
  }

  /* ---------------- 主循环 ---------------- */
  async function tick() {
    try {
      const codes = WATCH.map((w) => w.code);
      if (codes.length) {
        const q = await quoteBatch(codes);
        S.quotes = Object.assign(S.quotes, q);
        renderStatus();
        renderWatchlist();
        renderDetail();
        checkAlerts();
      }
      // 选中的票增量刷新逐笔
      if (S.selected && sessionInfo().live) {
        const agg = S.ticks[S.selected];
        if (agg && agg.last >= 0) {
          const { agg: next } = await loadTicks(S.selected, null);
          S.ticks[S.selected] = next;
          pushSample(S.selected, summarize(next));
          if (S.selected) renderDetail();
        }
      }
    } catch (e) {
      /* 网络抖动忽略，下一轮重试 */
    } finally {
      S.timer = setTimeout(tick, Math.max(5, CFG.interval) * 1000);
    }
  }

  /* ---------------- 设置面板 ---------------- */
  function bindSettings() {
    const mask = $("settingsMask");
    const renderSw = () => {
      $("themeSwatches").innerHTML = PRESETS.map((t) =>
        `<div class="swatch" data-bg="${t.bg}" title="${t.name}" style="background:${t.bg}"></div>`).join("");
      [...$("themeSwatches").children].forEach((el) => el.classList.toggle("active", el.dataset.bg === CFG.bg));
    };
    let backup = CFG.bg;
    const open = () => {
      backup = CFG.bg;
      $("r_main").value = CFG.mainWan;
      $("r_pct").value = CFG.pct;
      $("r_interval").value = CFG.interval;
      $("r_sound").checked = !!CFG.sound;
      renderSw();
      applyTheme(CFG.bg);
      mask.classList.remove("hidden");
    };
    const close = () => { mask.classList.add("hidden"); applyTheme(backup); };

    $("btnSettings").addEventListener("click", open);
    $("btnCloseSettings").addEventListener("click", close);
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    $("themeSwatches").addEventListener("click", (e) => {
      const el = e.target.closest(".swatch");
      if (el) applyTheme(el.dataset.bg);
    });
    $("themeColor").addEventListener("input", (e) => applyTheme(e.target.value));
    $("btnSaveSettings").addEventListener("click", () => {
      CFG.mainWan = Math.max(50, +$("r_main").value || 5000);
      CFG.pct = Math.abs(+$("r_pct").value || 5);
      CFG.interval = Math.min(120, Math.max(5, +$("r_interval").value || 20));
      CFG.sound = $("r_sound").checked;
      LS.set("radar_cfg", CFG);
      backup = CFG.bg;
      mask.classList.add("hidden");
      toast("设置已保存");
      clearTimeout(S.timer);
      tick();
    });
  }

  /* ---------------- 搜索 ---------------- */
  function bindSearch() {
    const input = $("searchInput"), drop = $("searchDrop");
    let t = null;
    const run = async () => {
      const q = input.value.trim();
      if (!q) { drop.classList.add("hidden"); return; }
      try {
        const items = await searchStocks(q);
        drop.innerHTML = items.length
          ? items.map((x) => `<div class="item" data-code="${x.code}" data-name="${esc(x.name)}">
              <span>${esc(x.name)}</span><span class="c">${x.code}</span></div>`).join("")
          : `<div class="empty">没有找到「${esc(q)}」</div>`;
        drop.classList.remove("hidden");
      } catch (e) { toast("搜索失败，检查网络"); }
    };
    const add = async (code, name) => {
      if (!code) return;
      if (WATCH.some((w) => w.code === code)) { toast(name + " 已在自选里"); drop.classList.add("hidden"); return; }
      const q = await quoteBatch([code]);
      WATCH.push({ code, name: name || (q[code] && q[code].name) || code });
      LS.set("radar_watch", WATCH);
      S.quotes = Object.assign(S.quotes, q);
      input.value = ""; drop.classList.add("hidden");
      toast("已添加 " + (name || code));
      renderWatchlist();
      selectStock(code);
    };
    input.addEventListener("input", () => { clearTimeout(t); t = setTimeout(run, 250); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const first = drop.querySelector(".item");
        if (first) add(first.dataset.code, first.dataset.name);
        else if (normCode(input.value)) add(normCode(input.value), "");
      }
      if (e.key === "Escape") drop.classList.add("hidden");
    });
    drop.addEventListener("click", (e) => {
      const it = e.target.closest(".item");
      if (it) add(it.dataset.code, it.dataset.name);
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".searchbox")) drop.classList.add("hidden");
    });
  }

  /* ---------------- 启动 ---------------- */
  document.addEventListener("DOMContentLoaded", () => {
    applyTheme(CFG.bg);
    bindSettings();
    bindSearch();
    $("btnRefresh").addEventListener("click", () => { clearTimeout(S.timer); tick(); toast("已刷新"); });
    $("btnAdd").addEventListener("click", () => $("searchInput").focus());
    window.addEventListener("resize", () => { clearTimeout(S._rz); S._rz = setTimeout(renderDetail, 150); });
    renderAlerts();
    tick();
    if (WATCH.length) selectStock(WATCH[0].code);
  });
})();
