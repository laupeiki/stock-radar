/* 主力雷达 · 前端看板 */
(() => {
  "use strict";

  const S = {
    state: null,
    selected: null,
    detail: null,
    alertFilter: "all",
    seenAlerts: new Set(),
    lastAlertId: 0,
    booted: false,
    timer: null,
    detailTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  // ---------------- 格式化 ----------------
  function fmtMoney(v, signed) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    const a = Math.abs(v);
    let s;
    if (a >= 1e8) s = (a / 1e8).toFixed(2) + "亿";
    else if (a >= 1e4) s = (a / 1e4).toFixed(0) + "万";
    else s = a.toFixed(0);
    if (signed) s = (v > 0 ? "+" : v < 0 ? "-" : "") + s;
    return s;
  }
  const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
  const fmtPct = (v) => (v === null || v === undefined || isNaN(v) ? "—"
    : (v > 0 ? "+" : "") + v.toFixed(2) + "%");
  const fmtNum = (v, d = 2) => (v === null || v === undefined || isNaN(v) ? "—" : Number(v).toFixed(d));
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function toast(msg, ms = 2200) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(t._h);
    t._h = setTimeout(() => t.classList.add("hidden"), ms);
  }

  // ---------------- 提示音 ----------------
  let audioCtx = null;
  function beep(level) {
    if (!S.state || !S.state.settings.sound) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.connect(g); g.connect(audioCtx.destination);
      o.type = "sine";
      o.frequency.value = level === "danger" ? 420 : level === "good" ? 880 : 660;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.09, audioCtx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.28);
      o.start(); o.stop(audioCtx.currentTime + 0.3);
    } catch (e) { /* 忽略 */ }
  }

  function notify(a) {
    if (!S.state || !S.state.settings.notify) return;
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try { new Notification(`${a.name} ${a.title}`, { body: a.text, tag: "radar-" + a.id }); } catch (e) { /* ignore */ }
  }

  // ---------------- 状态轮询 ----------------
  async function tick() {
    try {
      const r = await fetch("/api/state", { cache: "no-store" });
      const st = await r.json();
      S.state = st;
      if (!S.themeFromServer) {
        const bg = (st.settings && st.settings.theme && st.settings.theme.bg) || "#080b10";
        applyTheme(bg);
        S.themeBackup = bg;
        S.themeFromServer = true;
      }
      renderStatus(st);
      renderSummary(st);
      renderWatchlist(st);
      renderAlerts(st);
      ensureSelection(st);
      renderDetail(st);
      if (!S.booted) { S.booted = true; }
    } catch (e) {
      setPill($("sessionPill"), "连接断开", "off");
    } finally {
      const iv = S.state && S.state.trading ? 3000 : 8000;
      S.timer = setTimeout(tick, iv);
    }
  }

  function setPill(el, text, kind) {
    el.textContent = text;
    el.className = "pill" + (kind ? " " + kind : "");
  }

  function renderStatus(st) {
    const live = st.session === "open";
    const td = st.trade_date || "";
    const tdStr = td.length === 8 ? `${td.slice(4, 6)}-${td.slice(6, 8)}` : "";
    const label = st.session_label + (tdStr ? " · " + tdStr : "");
    setPill($("sessionPill"), label + (live ? " ●" : ""), live ? "live" : "ghost");
    $("sessionPill").title = live
      ? `正在实时抓取，行情日期 ${tdStr}`
      : `行情/资金为 ${tdStr} 的收盘数据（非实时跳动）；龙虎榜为盘后公布`;
    $("pollPill").textContent = "抓取 " + (st.last_poll_str || "—");
    if (st.trading && st.quote_lag !== null && st.quote_lag !== undefined) {
      const lag = Math.max(0, Math.round(st.quote_lag));
      $("pollPill").textContent += ` · 行情延迟 ${lag}s`;
      $("pollPill").className = "pill ghost" + (lag > 120 ? " off" : "");
    } else {
      $("pollPill").className = "pill ghost";
    }
    $("intervalPill").textContent = "轮询 " + st.interval + "s";
    const mk = st.market || {};
    if (mk.zt !== undefined && mk.zt !== null) {
      $("marketPill").textContent = `全市场涨停 ${mk.zt} 家`;
    } else {
      $("marketPill").textContent = "涨停家数 —";
    }
    document.title = (live ? "● " : "") + "主力雷达 · 个股资金实时盯盘";
  }

  function renderSummary(st) {
    const s = st.summary;
    const el = $("sumMain");
    el.textContent = fmtMoney(s.total_main, true);
    el.className = "v " + cls(s.total_main);
    $("sumIn").textContent = s.n_in;
    $("sumOut").textContent = s.n_out;
    $("watchCount").textContent = `(${s.n})`;
  }

  // ---------------- 自选股列表 ----------------
  function renderWatchlist(st) {
    const box = $("watchlist");
    const frag = document.createDocumentFragment();
    const maxAbs = Math.max(1, ...st.stocks.map((x) => Math.abs((x.flow && x.flow.main_net) || 0)));

    st.stocks.forEach((s) => {
      const card = document.createElement("div");
      card.className = "stockcard" + (s.code === S.selected ? " active" : "");
      card.dataset.code = s.code;
      const main = s.flow ? s.flow.main_net : null;
      const ratio = s.flow ? s.flow.main_ratio : null;
      const w = main === null ? 0 : Math.min(100, Math.abs(main) / maxAbs * 100);

      let tags = "";
      if (s.is_limit_up) tags += `<span class="tag up">涨停</span>`;
      if (s.is_limit_down) tags += `<span class="tag down">跌停</span>`;
      if (s.lhb) {
        if (s.lhb.inst && s.lhb.inst.count) {
          tags += `<span class="tag info" title="龙虎榜机构席位">机构${s.lhb.inst.count}</span>`;
        }
        if (s.lhb.hot && s.lhb.hot.count) {
          tags += `<span class="tag warn" title="龙虎榜游资席位">游资${s.lhb.hot.count}</span>`;
        }
      }

      card.innerHTML = `
        <div class="rankbar" style="background:${main === null ? "transparent" : (main > 0 ? "var(--up)" : "var(--down)")};opacity:${w / 140}"></div>
        <div class="row1">
          <span class="nm">${esc(s.name)}</span>
          <span class="cd">${s.code}</span>
          <span class="px ${cls(s.pct)}">${fmtNum(s.price)}</span>
        </div>
        <div class="row2">
          <span class="pct ${cls(s.pct)} ${s.pct > 0 ? "bg-up" : s.pct < 0 ? "bg-down" : ""}">${fmtPct(s.pct)}</span>
          <span class="tags">${tags}</span>
          <span class="main ${main === null ? "flat" : cls(main)}">${main === null ? "无数据" : fmtMoney(main, true)}</span>
        </div>
        <div class="sub">
          <span>占比 ${ratio === null ? "—" : fmtNum(ratio, 1) + "%"}</span>
          <span>5m ${fmtMoney(s.delta5, true)}</span>
          <span>换手 ${fmtNum(s.turnover)}%</span>
        </div>
        <span class="del" title="移出自选">✕</span>`;

      card.querySelector(".del").addEventListener("click", (ev) => {
        ev.stopPropagation();
        removeStock(s.code, s.name);
      });
      card.addEventListener("click", () => selectStock(s.code));
      frag.appendChild(card);
    });

    box.replaceChildren(frag);
  }

  function ensureSelection(st) {
    if (!st.stocks.length) { S.selected = null; return; }
    if (!S.selected || !st.stocks.some((x) => x.code === S.selected)) {
      selectStock(st.stocks[0].code);
    }
  }

  function selectStock(code) {
    if (S.selected === code && S.detail) return;
    S.selected = code;
    S.detail = null;
    if (S.state) renderWatchlist(S.state);
    loadDetail(code);
  }

  async function loadDetail(code) {
    try {
      const r = await fetch("/api/detail?code=" + encodeURIComponent(code), { cache: "no-store" });
      const d = await r.json();
      if (d && d.ok === false) throw new Error(d.error);
      if (S.selected !== code) return;
      S.detail = d;
      renderDetail(S.state);
    } catch (e) { /* 静默，下次重试 */ }
  }

  // ---------------- 详情 ----------------
  function currentStock() {
    if (!S.state || !S.selected) return null;
    return S.state.stocks.find((x) => x.code === S.selected) || null;
  }

  function renderDetail(st) {
    const s = currentStock();
    if (!s) {
      $("dName").textContent = "—";
      $("dCode").textContent = "—";
      return;
    }
    $("dName").textContent = s.name;
    $("dCode").textContent = s.code;
    $("dPrice").textContent = fmtNum(s.price);
    $("dPrice").className = "p " + cls(s.pct);
    $("dChange").textContent = (s.change > 0 ? "+" : "") + fmtNum(s.change) + "  " + fmtPct(s.pct);
    $("dChange").className = "c " + cls(s.pct);

    const tags = [];
    if (s.is_limit_up) tags.push('<span class="tag up">涨停</span>');
    if (s.is_limit_down) tags.push('<span class="tag down">跌停</span>');
    if (s.error) tags.push(`<span class="tag">${esc(s.error)}</span>`);
    const f = s.flow || null;
    if (f && Math.abs(f.main.ratio) >= 10) {
      tags.push(`<span class="tag ${f.main.ratio > 0 ? "up" : "down"}">主力${f.main.ratio > 0 ? "控盘" : "出逃"}</span>`);
    }
    // 价量背离：价格跌但主力净流入 = 逆势吸筹；价格涨但主力净流出 = 拉高出货
    if (f && f.main.net > 0 && s.pct < 0) tags.push('<span class="tag info">逆势吸筹</span>');
    if (f && f.main.net < 0 && s.pct > 0) tags.push('<span class="tag warn">拉高出货?</span>');
    if (f && f.main.net > 0 && f.retail.net < 0) tags.push('<span class="tag info">主力接散户</span>');
    $("dTags").innerHTML = tags.join("");

    renderMainStrip(f);
    renderFlowTable(f);
    renderTick(S.detail ? S.detail.tick : null);
    renderWhoTable(s);
    renderStatGrid(s);
    renderHist(S.detail ? S.detail.flow_trend : null, S.detail ? S.detail.streak : null);
    renderLhb(S.detail ? S.detail.lhb : null);
    drawChart();
  }

  // 主力净额大横幅：净额 + 买入 + 卖出
  function renderMainStrip(f) {
    const box = $("mainStrip");
    if (!f) {
      box.innerHTML = `<span class="muted small">无分档资金数据（北交所等不提供逐笔分档）</span>`;
      return;
    }
    const m = f.main;
    box.innerHTML = `
      <span class="kv">主力净额</span>
      <span class="big ${cls(m.net)}">${fmtMoney(m.net, true)}</span>
      <span class="kv">买入 <b>${fmtMoney(m.in)}</b></span>
      <span class="kv">卖出 <b>${fmtMoney(m.out)}</b></span>
      <span class="kv">占成交 <b>${fmtNum(m.ratio, 1)}%</b></span>
      <span class="kv">散户净 <b class="${cls(f.retail.net)}">${fmtMoney(f.retail.net, true)}</b></span>`;
  }

  // 四档资金表：买入 / 卖出 / 净额 / 净占比
  function renderFlowTable(f) {
    const box = $("flowTable");
    if (!f || !f.tiers) {
      box.innerHTML = `<tr><td class="muted-cell">无分档数据</td></tr>`;
      return;
    }
    const rows = [
      ["主力合计", f.main, "sum", "#93a4b8"],
      ["超大单", f.tiers.super, "", "var(--up)"],
      ["大单", f.tiers.large, "", "#d4758a"],
      ["中单", f.tiers.medium, "dim", "#4c6a8a"],
      ["小单", f.tiers.small, "dim", "#3c5570"],
    ];
    let html = `<tr><th>档位</th><th>买入</th><th>卖出</th><th>净额</th><th>净占比</th></tr>`;
    for (const [name, d, klass, color] of rows) {
      if (!d) continue;
      html += `<tr class="${klass}">
        <td><span class="tier"><i style="background:${color}"></i>${name}</span></td>
        <td>${fmtMoney(d.in)}</td>
        <td>${fmtMoney(d.out)}</td>
        <td class="${cls(d.net)}">${fmtMoney(d.net, true)}</td>
        <td class="ratio">${fmtNum(d.ratio, 1)}%</td>
      </tr>`;
    }
    box.innerHTML = html;
  }

  // 机构 / 游资 / 北向 买卖拆解（龙虎榜口径）
  function renderWhoTable(s) {
    const box = $("whoTable");
    const tags = $("seatList");
    const l = s.lhb;
    // 龙虎榜是盘后数据，当天的一般晚上才公布，必须标清楚是哪一天，否则看着像旧数据
    const td = (S.state && S.state.trade_date) || "";
    const tdDash = td.length === 8 ? `${td.slice(0, 4)}-${td.slice(4, 6)}-${td.slice(6, 8)}` : "";
    const tdShort = td.length === 8 ? `${td.slice(4, 6)}-${td.slice(6, 8)}` : "";
    const isToday = !!(l && tdDash && l.date === tdDash);
    if (l) {
      $("lhbDate").textContent = isToday
        ? `龙虎榜 ${l.date} · 今日榜单`
        : `龙虎榜 ${l.date} · 今日${tdShort}未公布`;
      $("lhbDate").title = isToday
        ? "今日龙虎榜已公布"
        : `交易所当日龙虎榜一般 18:00 后才公布。眼下显示的是最近一次上榜（${l.date}），程序每 10 分钟自动检查，一旦今天的榜单出来会自动更新并提醒。`;
    } else {
      $("lhbDate").textContent = "龙虎榜（盘后公布）";
      $("lhbDate").title = "";
    }
    if (!l) {
      box.innerHTML = `<tr><td class="muted-cell">近 45 个交易日未上龙虎榜，无机构/游资席位数据</td></tr>`;
      tags.innerHTML = "";
      return;
    }
    const defs = [
      ["机构", l.inst, "info"],
      ["游资", l.hot, "warn"],
      ["北向", l.north, ""],
    ];
    let html = `<tr><th>类别</th><th>席位</th><th>买入</th><th>卖出</th><th>净额</th></tr>`;
    let any = false;
    for (const [name, d, tcls] of defs) {
      if (!d || !d.count) {
        html += `<tr class="dim"><td>${name}</td><td class="ratio">—</td><td>—</td><td>—</td><td>—</td></tr>`;
        continue;
      }
      any = true;
      html += `<tr>
        <td><span class="tag ${tcls}" title="${name === "游资" ? "龙虎榜营业部席位（游资/大户/量化），知名席位标注昵称" : ""}">${name}</span></td>
        <td class="ratio">${d.count} 席</td>
        <td>${fmtMoney(d.buy)}</td>
        <td>${fmtMoney(d.sell)}</td>
        <td class="${cls(d.net)}">${fmtMoney(d.net, true)}</td>
      </tr>`;
    }
    box.innerHTML = html;

    const hotSeats = (l.hot && l.hot.seats) || [];
    if (hotSeats.length) {
      const shown = hotSeats.slice(0, 3);
      const rest = hotSeats.length - shown.length;
      tags.innerHTML = `<span class="muted small">游资席位</span>` + shown.map((x) =>
        `<span class="tag warn">${esc(x.label)} <b class="${cls(x.net)}">${fmtMoney(x.net, true)}</b>${
          x.activity ? ` <span class="act">${x.activity}次</span>` : ""}</span>`).join("")
        + (rest > 0 ? `<span class="tag">另 ${rest} 席</span>` : "");
    } else if (any) {
      tags.innerHTML = "";
    }
  }

  // 逐笔大单：盘中唯一的客观资金证据（没有席位信息）
  function renderTick(tick) {
    const box = $("tickStats"), flow = $("tickFlow"), note = $("tickNote");
    if (!tick || !tick.ok) {
      note.textContent = tick === null ? "逐笔获取失败" : "加载中…";
      box.innerHTML = ""; flow.innerHTML = "";
      return;
    }
    note.textContent = `当日 ${tick.n} 笔 · 超大单 ${tick.sup_cnt} 笔`
      + (tick.seal_cnt ? ` · 涨停价附近 ${tick.seal_cnt} 笔 / ${fmtMoney(tick.seal_amt)}` : "");
    const styleTip = "算法：单笔放大 = 超大单平均金额 ÷ 全部成交平均金额；≥500万笔数占比。\n"
      + "大额集中、笔数少 → 偏向扫单式；金额均匀、笔数多 → 偏向拆单式。\n"
      + "这是成交结构推断，不是席位数据。";
    const cells = [
      ["超大单笔数", `${tick.sup_cnt} 笔`, ""],
      ["超大单占成交", `${(tick.sup_share * 100).toFixed(1)}%`, ""],
      ["单笔均值", fmtMoney(tick.avg_sup), ""],
      ["单笔放大", `${tick.ratio.toFixed(1)}×`, tick.ratio >= 4.5 ? "up" : ""],
      ["最大单笔", tick.peak ? fmtMoney(tick.peak.amt) : "—", ""],
      ["≥500 万", `${tick.huge_cnt} 笔`, tick.huge_cnt ? "up" : ""],
      ["主动买/卖笔数", `${tick.sup_buy_cnt} / ${tick.sup_sell_cnt}`, ""],
      ["成交形态", tick.style || "—", ""],
    ];
    box.innerHTML = cells.map(([k, v, c]) =>
      `<div class="stat"><div class="k"${k === "成交形态" ? ` title="${styleTip}"` : ""}>${k}</div>
       <div class="v ${c}">${v}</div></div>`).join("");

    const rows = (tick.recent || []).slice().reverse();
    flow.innerHTML = rows.length ? rows.map((r) => {
      const vol = r.vol >= 1e4 ? (r.vol / 1e4).toFixed(2) + "万手" : Math.round(r.vol) + "手";
      const d = r.dir === "B" ? "买" : r.dir === "S" ? "卖" : "中";
      return `<div class="tickrow">
        <span class="t">${esc(r.t)}</span>
        <span class="p">${fmtNum(r.price)}</span>
        <span class="a ${r.dir === "B" ? "up" : r.dir === "S" ? "down" : ""}">${fmtMoney(r.amt)}</span>
        <span class="a">${vol}</span>
        <span class="dir ${r.dir}">${d}</span>
      </div>`;
    }).join("") : `<div class="muted small" style="padding:6px 2px">今日暂无 ≥100 万的大单</div>`;
  }

  function renderStatGrid(s) {
    const f = s.flow || {};
    const cells = [
      ["换手率", `${fmtNum(s.turnover)}%`, ""],
      ["量比", fmtNum(s.vol_ratio), ""],
      ["成交额", s.amount_wan ? (s.amount_wan / 1e4).toFixed(2) + "亿" : "—", ""],
      ["流通市值", s.float_cap_yi ? s.float_cap_yi.toFixed(0) + "亿" : "—", ""],
      ["主动买（外盘）", s.outer_vol ? fmtNum(s.outer_vol / 1e4, 1) + "万手" : "—", "up"],
      ["主动卖（内盘）", s.inner_vol ? fmtNum(s.inner_vol / 1e4, 1) + "万手" : "—", "down"],
      ["委比", (S.state && S.state.trading && s.weibi !== undefined && s.weibi !== null)
        ? fmtNum(s.weibi, 1) + "%" : "—", (S.state && S.state.trading) ? cls(s.weibi || 0) : ""],
      ["资金强度", f.strength === undefined || f.strength === null ? "—"
        : fmtNum(f.strength, 3) + "%", cls(f.strength || 0)],
    ];
    $("statGrid").innerHTML = cells.map(([k, v, c]) =>
      `<div class="stat"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`).join("");
  }

  function renderHist(hist, streak) {
    const box = $("histBars");
    const stats = $("histStats");
    const tag = $("streakTag");
    if (streak) {
      tag.innerHTML = streak.streak
        ? `<span class="${streak.streak > 0 ? "up" : "down"}">连续 ${Math.abs(streak.streak)} 日净${streak.streak > 0 ? "流入" : "流出"}</span>`
        : "—";
    } else tag.textContent = "";

    if (!hist || !hist.length) {
      box.innerHTML = `<div class="muted small">暂无历史数据</div>`;
      stats.innerHTML = "";
      return;
    }
    const maxAbs = Math.max(1, ...hist.map((h) => Math.abs(h.main_net || 0)));
    box.innerHTML = hist.map((h) => {
      const val = h.main_net || 0;
      const w = Math.abs(val) / maxAbs * 50;
      const color = val > 0 ? "var(--up)" : "var(--down)";
      const style = val >= 0 ? `left:50%;width:${w}%` : `left:${50 - w}%;width:${w}%`;
      return `<div class="hbrow">
        <span class="d">${(h.date || "").slice(5)}</span>
        <span class="t" title="收盘 ${fmtNum(h.close)}  涨跌 ${fmtPct(h.pct)}  换手 ${fmtNum(h.turnover)}%">
          <span class="f" style="${style};background:${color}"></span></span>
        <span class="v2 ${cls(val)}">${fmtMoney(val, true)}</span>
      </div>`;
    }).join("");

    if (streak) {
      stats.innerHTML = [
        ["3日", streak.sum3], ["5日", streak.sum5], ["10日", streak.sum10],
      ].map(([k, v]) => `<span>${k} <b class="${cls(v)}">${fmtMoney(v, true)}</b></span>`).join("");
    } else stats.innerHTML = "";
  }

  function renderLhb(lhb) {
    const box = $("lhbBox");
    const meta = $("lhbMeta");
    if (!lhb) { box.innerHTML = `<div class="none">加载中…</div>`; meta.textContent = ""; return; }
    const records = lhb.records || [];
    if (!records.length) {
      box.innerHTML = `<div class="none">近 45 个交易日未上龙虎榜</div>`;
      meta.textContent = "";
      return;
    }
    const latest = lhb.latest || {};
    meta.textContent = `历史上榜 ${records.length} 次`;
    const _td = (S.state && S.state.trade_date) || "";
    const _tdDash = _td.length === 8 ? `${_td.slice(0, 4)}-${_td.slice(4, 6)}-${_td.slice(6, 8)}` : "";
    const _tdShort = _td.length === 8 ? `${_td.slice(4, 6)}-${_td.slice(6, 8)}` : "";
    const isToday = !!(_tdDash && latest.date === _tdDash);

    const parts = [];
    const inst = latest.inst || {};
    if (inst.count) parts.push([`机构专用 ×${inst.count}`, inst, "info"]);
    ((latest.hot && latest.hot.seats) || []).forEach((x) =>
      parts.push([x.label, { buy: x.buy, sell: x.sell, net: x.net, activity: x.activity }, "warn"]));
    const north = latest.north || {};
    if (north.count) parts.push(["北向资金", north, ""]);

    let rows = `<tr><th>席位</th><th>买入</th><th>卖出</th><th>净额</th></tr>`;
    if (!parts.length) rows += `<tr><td class="muted-cell">无席位明细</td></tr>`;
    for (const [name, d, tcls] of parts) {
      const act = d.activity ? `<span class="act" title="近30日上榜次数">${d.activity}次</span>` : "";
      rows += `<tr>
        <td><span class="tier">${tcls ? `<span class="tag ${tcls}">${tcls === "info" ? "机构" : "游资"}</span>` : ""}
            <span class="nm">${esc(name)}</span>${act}</span></td>
        <td>${fmtMoney(d.buy)}</td>
        <td>${fmtMoney(d.sell)}</td>
        <td class="${cls(d.net)}">${fmtMoney(d.net, true)}</td>
      </tr>`;
    }

    const reasonTxt = (latest.reason || "");
    box.innerHTML = `
      <div class="lhb-sum">
        <span><span class="k">上榜日</span> <span class="v">${esc(latest.date || "")}</span></span>
        <span><span class="k">龙虎榜净买</span> <span class="v ${cls(latest.net)}">${fmtMoney(latest.net, true)}</span></span>
        <span><span class="k">买入</span> <span class="v">${fmtMoney(latest.buy)}</span></span>
        <span><span class="k">卖出</span> <span class="v">${fmtMoney(latest.sell)}</span></span>
      </div>
      <div class="reason">${esc(reasonTxt.length > 46 ? reasonTxt.slice(0, 46) + "…" : reasonTxt)}</div>
      <table class="ftable">${rows}</table>`;
    if (isToday === false && _tdShort) {
      box.insertAdjacentHTML("afterbegin",
        `<div class="stalenote">这是最近一次上榜（${esc(latest.date)}）的席位。今日 ${esc(_tdShort)} 的龙虎榜一般在收盘后 18:00 左右公布，出来后这里会自动更新。</div>`);
    }
  }

  // ---------------- 图表 ----------------
  function sessMin(ms) {
    const d = new Date(ms);
    const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    if (m <= 11 * 60 + 30) return Math.max(0, m - (9 * 60 + 30));
    if (m >= 13 * 60) return Math.min(240, 120 + (m - 13 * 60));
    return 120;
  }

  function tSessMin(hhmm) {
    const parts = String(hhmm).split(":");
    const mins = Number(parts[0]) * 60 + Number(parts[1] || 0);
    const open = 9 * 60 + 30, noon = 11 * 60 + 30;
    if (mins <= noon) return Math.max(0, mins - open);
    if (mins < 13 * 60) return 120;          // 午休
    return Math.min(240, 120 + (mins - 13 * 60));
  }

  function drawChart() {
    const cv = $("chart");
    const d = S.detail;
    const s = currentStock();
    if (!cv || !s) return;

    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth || 600;
    const H = cv.clientHeight || 300;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const padL = 46, padR = 64, padT = 8, padB = 24, gap = 14;
    const innerW = W - padL - padR;

    const minute = (d && d.minute) || [];
    const series = (d && d.series) || [];
    const hasFlow = series.length >= 3;   // 采样不足时不占用下半区，避免畸形图

    const bodyH = H - padT - padB - (hasFlow ? gap : 0);
    const priceH = hasFlow ? bodyH * 0.62 : bodyH;
    const flowH = hasFlow ? bodyH * 0.38 : 0;
    const priceTop = padT, priceBot = padT + priceH;
    const flowTop = priceBot + gap, flowBot = flowTop + flowH;

    const prevClose = s.prev_close || (minute.length ? minute[0].price : 0);

    // 图表颜色跟随主题（Canvas 不会自动继承 CSS 变量）
    const cs = getComputedStyle(document.documentElement);
    const V = (n, dft) => (cs.getPropertyValue(n) || "").trim() || dft;
    const C_UP = V("--up", "#f6465d");
    const C_DOWN = V("--down", "#0ecb81");
    const C_WARN = V("--warn", "#f0b90b");
    const MUTED = V("--muted", "#5b6b80");
    const GRID = hexA(V("--line", "#1c2734"), 0.85);
    g.font = "10px ui-monospace, Consolas, monospace";
    g.textBaseline = "middle";

    // 横向网格
    for (let i = 0; i <= 4; i++) {
      const y = priceTop + (priceH / 4) * i;
      g.strokeStyle = GRID;
      g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + innerW, y); g.stroke();
    }
    for (let i = 0; i <= 2; i++) {
      if (!hasFlow) break;
      const y = flowTop + (flowH / 2) * i;
      g.strokeStyle = GRID;
      g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + innerW, y); g.stroke();
    }

    const xOf = (mn) => padL + (innerW * Math.max(0, Math.min(240, mn))) / 240;

    if (!minute.length) {
      g.fillStyle = MUTED;
      g.textAlign = "center";
      g.fillText("暂无分时数据", padL + innerW / 2, priceTop + priceH / 2);
      return;
    }

    // ---- 价格轴 ----
    const prices = minute.map((m) => m.price).filter((v) => v > 0);
    let lo = Math.min(...prices, prevClose || prices[0]);
    let hi = Math.max(...prices, prevClose || prices[0]);
    if (hi === lo) { hi += 0.01; lo -= 0.01; }
    const pad = (hi - lo) * 0.12;
    lo -= pad; hi += pad;
    const yOf = (v) => priceBot - ((v - lo) / (hi - lo)) * priceH;

    // 昨收线
    if (prevClose > 0) {
      const y = yOf(prevClose);
      g.strokeStyle = hexA(MUTED, 0.55);
      g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + innerW, y); g.stroke();
      g.setLineDash([]);
    }

    // 价格轴标签
    g.textAlign = "left";
    g.fillStyle = MUTED;
    for (let i = 0; i <= 4; i++) {
      const v = hi - ((hi - lo) / 4) * i;
      const y = priceTop + (priceH / 4) * i;
      g.fillText(v.toFixed(2), padL + innerW + 6, y);
    }
    // 涨跌幅刻度（左侧留白区，不压线）
    g.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const v = hi - ((hi - lo) / 4) * i;
      const pct = prevClose ? (v - prevClose) / prevClose * 100 : 0;
      const y = priceTop + (priceH / 4) * i;
      g.fillStyle = pct > 0.001 ? hexA(C_UP, 0.8) : pct < -0.001 ? hexA(C_DOWN, 0.8) : MUTED;
      const txt = Math.abs(pct) < 0.05 ? "0.0%" : (pct > 0 ? "+" : "") + pct.toFixed(1) + "%";
      g.fillText(txt, padL - 6, y);
    }
    g.fillStyle = MUTED;

    // 价格线
    const up = prices[prices.length - 1] >= prevClose;
    const lineColor = up ? C_UP : C_DOWN;
    const pts = minute.map((m) => [xOf(tSessMin(m.t)), yOf(m.price)]);

    const grad = g.createLinearGradient(0, priceTop, 0, priceBot);
    grad.addColorStop(0, hexA(up ? C_UP : C_DOWN, 0.26));
    grad.addColorStop(1, hexA(up ? C_UP : C_DOWN, 0));
    g.beginPath();
    g.moveTo(pts[0][0], priceBot);
    pts.forEach((p) => g.lineTo(p[0], p[1]));
    g.lineTo(pts[pts.length - 1][0], priceBot);
    g.closePath();
    g.fillStyle = grad; g.fill();

    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.strokeStyle = lineColor; g.lineWidth = 1.4; g.lineJoin = "round"; g.stroke();

    // 均价线
    const avgPts = minute.filter((m) => m.avg > 0).map((m) => [xOf(tSessMin(m.t)), yOf(m.avg)]);
    if (avgPts.length > 1) {
      g.beginPath();
      avgPts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.strokeStyle = hexA(C_WARN, 0.7); g.lineWidth = 1; g.stroke();
    }

    // 当前点
    const last = pts[pts.length - 1];
    g.fillStyle = lineColor;
    g.beginPath(); g.arc(last[0], last[1], 2.6, 0, Math.PI * 2); g.fill();
    g.fillStyle = lineColor;
    g.textAlign = "left";
    g.fillText(fmtNum(prices[prices.length - 1]), padL + innerW + 6, last[1]);

    // ---- 时间轴 ----
    g.fillStyle = MUTED; g.textAlign = "center";
    const marks = [
      ["09:30", 0], ["10:30", 60], ["11:30/13:00", 120], ["14:00", 180], ["15:00", 240],
    ];
    marks.forEach(([label, mn], i) => {
      const x = xOf(mn);
      g.textAlign = i === 0 ? "left" : i === marks.length - 1 ? "right" : "center";
      g.fillText(label, x, H - 6);
    });

    // ---- 主力资金累计 ----
    if (!hasFlow) {
      $("chartNote").textContent = series.length ? `已采样 ${series.length} 点，成形后显示` : "等待采样";
      return;
    }
    $("chartNote").textContent = `主力资金采样 ${series.length} 个点`;

    const vals = series.map((p) => p[1]);
    const maxAbs = Math.max(1, ...vals.map(Math.abs));
    const mid = (flowTop + flowBot) / 2;
    const fyOf = (v) => mid - (v / maxAbs) * (flowH / 2 - 4);
    const fxOf = (ts) => xOf(sessMin(ts * 1000));

    // 零轴
    g.strokeStyle = hexA(MUTED, 0.45);
    g.beginPath(); g.moveTo(padL, mid); g.lineTo(padL + innerW, mid); g.stroke();

    const step = series.map((p) => [fxOf(p[0]), fyOf(p[1])]);
    const flowUp = vals[vals.length - 1] >= 0;
    const fCol = flowUp ? C_UP : C_DOWN;

    g.beginPath();
    g.moveTo(step[0][0], mid);
    step.forEach((p) => g.lineTo(p[0], p[1]));
    g.lineTo(step[step.length - 1][0], mid);
    g.closePath();
    g.fillStyle = hexA(fCol, 0.22);
    g.fill();

    g.beginPath();
    step.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.strokeStyle = hexA(fCol, 0.95);
    g.lineWidth = 1.3;
    g.stroke();

    const lastV = vals[vals.length - 1];
    const lp = step[step.length - 1];
    g.fillStyle = fCol;
    g.beginPath(); g.arc(lp[0], lp[1], 2.4, 0, Math.PI * 2); g.fill();
    g.textAlign = "left";
    g.fillText(fmtMoney(lastV, true), padL + innerW + 6, lp[1]);

    // 右侧刻度（中轴上下）
    g.fillStyle = MUTED;
    g.textAlign = "left";
    g.fillText(fmtMoney(maxAbs, true), padL + innerW + 6, flowTop + 6);
    g.fillText(fmtMoney(-maxAbs, true), padL + innerW + 6, flowBot - 6);
  }

  // ---------------- 提醒 ----------------
  function renderAlerts(st) {
    const list = $("alertList");
    const all = st.alerts || [];
    const filtered = all.filter((a) => {
      if (S.alertFilter === "all") return true;
      if (S.alertFilter === "lhb") return a.type === "LHB";
      return a.level === S.alertFilter;
    });

    // 新提醒：动画 / 声音 / 通知
    const fresh = all.filter((a) => !S.seenAlerts.has(a.id));
    if (S.booted && fresh.length) {
      const top = fresh[0];
      beep(top.level);
      notify(top);
    }
    all.forEach((a) => S.seenAlerts.add(a.id));
    if (S.seenAlerts.size > 3000) S.seenAlerts = new Set([...S.seenAlerts].slice(-1500));

    // 内容没变就不重绘，否则每轮刷新都会重播入场动画（闪烁）
    const sig = S.alertFilter + "|" + filtered.map((a) => a.id).join(",");
    if (sig === S._alertSig) return;
    S._alertSig = sig;

    if (!filtered.length) {
      list.innerHTML = `<div class="alertempty">暂无提醒<br/>盘中主力大幅流入/流出、加速、涨跌停、龙虎榜上榜时，会在这里实时弹出</div>`;
      return;
    }
    list.innerHTML = filtered.map((a) => `
      <div class="alertitem ${a.level}">
        <div class="top">
          <span class="t">${esc(a.time)}</span>
          <span class="ti ${a.level === "good" ? "up" : a.level === "danger" ? "down" : ""}">${esc(a.title)}</span>
          <span class="code">${esc(a.name)} ${a.code}</span>
        </div>
        <div class="tx">${esc(a.text)}</div>
      </div>`).join("");
  }

  // ---------------- 交互 ----------------
  async function addStock(code, name) {
    const r = await fetch("/api/watchlist", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "add", code }),
    });
    const j = await r.json();
    if (!j.ok) { toast(j.error || "添加失败"); return; }
    toast(j.added ? `已添加 ${j.name || code}` : `${j.name || code} 已在自选里`);
    $("searchInput").value = "";
    $("searchDrop").classList.add("hidden");
    selectStock(code);
    tick();
  }

  async function removeStock(code, name) {
    if (!confirm(`把 ${name} 移出自选？`)) return;
    await fetch("/api/watchlist", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "remove", code }),
    });
    if (S.selected === code) { S.selected = null; S.detail = null; }
    toast(`已移出 ${name}`);
    tick();
  }

  let searchTimer = null;
  function bindSearch() {
    const input = $("searchInput");
    const drop = $("searchDrop");

    const run = async () => {
      const q = input.value.trim();
      if (!q) { drop.classList.add("hidden"); return; }
      try {
        const r = await fetch("/api/search?q=" + encodeURIComponent(q));
        const j = await r.json();
        const items = (j.items || []).filter((x) => /^\d{6}$/.test(x.code));
        if (!items.length) {
          drop.innerHTML = `<div class="empty">没有找到「${esc(q)}」</div>`;
        } else {
          drop.innerHTML = items.map((x) =>
            `<div class="item" data-code="${x.code}" data-name="${esc(x.name)}">
               <span>${esc(x.name)}</span><span class="c">${x.code} · ${x.market.toUpperCase()}</span>
             </div>`).join("");
        }
        drop.classList.remove("hidden");
      } catch (e) { /* ignore */ }
    };

    input.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(run, 220);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const first = drop.querySelector(".item");
        if (first) addStock(first.dataset.code, first.dataset.name);
        else if (/^\d{6}$/.test(input.value.trim())) addStock(input.value.trim(), "");
      }
      if (e.key === "Escape") drop.classList.add("hidden");
    });
    drop.addEventListener("click", (e) => {
      const it = e.target.closest(".item");
      if (it) addStock(it.dataset.code, it.dataset.name);
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".searchbox")) drop.classList.add("hidden");
    });
  }

  // ---------------- 配色 ----------------
  const THEME_PRESETS = [
    { name: "默认深色", bg: "#080b10" },
    { name: "纯黑", bg: "#000000" },
    { name: "深蓝", bg: "#0a1626" },
    { name: "墨绿", bg: "#07130e" },
    { name: "石板灰", bg: "#171a1f" },
    { name: "浅灰", bg: "#eef1f5" },
    { name: "米白", bg: "#f6f2e7" },
  ];

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgbToHsl({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return { h: h * 360, s, l };
  }

  function hslToHex(h, s, l) {
    h = (((h % 360) + 360) % 360) / 360;
    s = Math.min(1, Math.max(0, s));
    l = Math.min(1, Math.max(0, l));
    const f = (n) => {
      const k = (n + h * 12) % 12;
      const a = s * Math.min(l, 1 - l);
      const c = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
      return Math.round(c * 255).toString(16).padStart(2, "0");
    };
    return "#" + f(0) + f(8) + f(4);
  }

  const hexA = (hex, a) => {
    const c = hexToRgb(hex) || { r: 0, g: 0, b: 0 };
    return `rgba(${c.r},${c.g},${c.b},${a})`;
  };

  /** 只给一个背景色，推导出整套面板/边框/文字配色，浅色底自动转深色文字 */
  function buildTheme(bg) {
    const rgb = hexToRgb(bg) || { r: 8, g: 11, b: 16 };
    const { h, s, l } = rgbToHsl(rgb);
    const lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
    const light = lum > 0.55;
    const sch = s < 0.05 ? 0 : s;   // 纯灰/纯黑底不要凭空生成色相，否则次要文字会泛红
    const H = hslToHex;
    const up = light ? "#d92b3f" : "#f6465d";
    const dn = light ? "#0a9e63" : "#0ecb81";
    const v = {
      "--bg": bg,
      "--up": up,
      "--down": dn,
      "--up-soft": hexA(up, light ? 0.10 : 0.13),
      "--down-soft": hexA(dn, light ? 0.10 : 0.12),
    };
    if (!light) {
      v["--panel"] = H(h, s * 0.85, Math.min(0.99, l + 0.045));
      v["--panel-2"] = H(h, s * 0.85, Math.min(0.99, l + 0.090));
      v["--line"] = H(h, s * 0.95, Math.min(1, l + 0.150));
      v["--line-soft"] = H(h, s * 0.90, Math.min(1, l + 0.095));
      v["--text"] = "#ccd6e4";
      v["--text-2"] = "#93a4b8";
      v["--muted"] = H(h, Math.min(0.16, sch), Math.min(0.62, l + 0.40));
    } else {
      v["--panel"] = H(h, s * 0.55, Math.min(1, l + 0.045));
      v["--panel-2"] = H(h, s * 0.55, Math.max(0, l - 0.030));
      v["--line"] = H(h, s * 0.45, Math.max(0, l - 0.150));
      v["--line-soft"] = H(h, s * 0.45, Math.max(0, l - 0.080));
      v["--text"] = "#1c2430";
      v["--text-2"] = "#43505f";
      v["--muted"] = H(h, Math.min(0.10, sch), Math.max(0.22, l - 0.46));
    }
    return v;
  }

  function applyTheme(bg) {
    const valid = hexToRgb(bg) ? bg : "#080b10";
    const v = buildTheme(valid);
    const root = document.documentElement;
    for (const k in v) root.style.setProperty(k, v[k]);
    S.themeBg = valid;
    try { localStorage.setItem("radar_theme", JSON.stringify(v)); } catch (e) { /* 隐私模式忽略 */ }
    const sw = $("themeSwatches");
    if (sw) [...sw.children].forEach((el) => el.classList.toggle("active", el.dataset.bg === valid));
    const ci = $("themeColor");
    if (ci) ci.value = valid;
  }

  function renderSwatches() {
    const box = $("themeSwatches");
    if (!box) return;
    box.innerHTML = THEME_PRESETS.map((t) =>
      `<div class="swatch" data-bg="${t.bg}" title="${t.name}" style="background:${t.bg}"></div>`).join("");
    [...box.children].forEach((el) => el.classList.toggle("active", el.dataset.bg === S.themeBg));
  }

  function bindSettings() {
    const mask = $("settingsMask");
    const open = () => {
      const s = S.state ? S.state.settings : null;
      if (!s) return;
      $("setInterval").value = s.interval;
      $("setIntervalOut").textContent = s.interval + "s";
      const r = s.rules || {};
      ["main_abs_wan", "main_ratio_pct", "delta5_wan", "flip_wan", "pct_up", "pct_down", "cooldown"].forEach((k) => {
        const el = $("r_" + k);
        if (el) el.value = r[k];
      });
      $("r_limit").checked = !!r.limit;
      $("r_lhb").checked = !!r.lhb;
      $("s_sound").checked = !!s.sound;
      $("s_notify").checked = !!s.notify;
      S.themeBackup = S.themeBg || (s.theme && s.theme.bg) || "#080b10";
      renderSwatches();
      applyTheme(S.themeBg || S.themeBackup);
      mask.classList.remove("hidden");
    };
    const close = () => {
      mask.classList.add("hidden");
      if (S.themeBackup) applyTheme(S.themeBackup);   // 取消就还原，别把预览留下
    };
    $("btnSettings").addEventListener("click", open);
    $("btnCloseSettings").addEventListener("click", close);
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    $("setInterval").addEventListener("input", (e) => {
      $("setIntervalOut").textContent = e.target.value + "s";
    });
    $("themeSwatches").addEventListener("click", (e) => {
      const el = e.target.closest(".swatch");
      if (el) applyTheme(el.dataset.bg);
    });
    $("themeColor").addEventListener("input", (e) => applyTheme(e.target.value));

    $("btnSaveSettings").addEventListener("click", async () => {
      const rules = {};
      ["main_abs_wan", "main_ratio_pct", "delta5_wan", "flip_wan", "pct_up", "pct_down", "cooldown"].forEach((k) => {
        rules[k] = Number($("r_" + k).value);
      });
      rules.limit = $("r_limit").checked;
      rules.lhb = $("r_lhb").checked;
      const payload = {
        interval: Number($("setInterval").value),
        rules,
        sound: $("s_sound").checked,
        notify: $("s_notify").checked,
        theme: { bg: S.themeBg || "#080b10" },
      };
      const r = await fetch("/api/settings", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (j.ok) {
        mask.classList.add("hidden");
        S.themeBackup = S.themeBg;
        toast("设置已保存");
        if (payload.notify && "Notification" in window && Notification.permission === "default") {
          Notification.requestPermission();
        }
        tick();
      } else toast("保存失败");
    });
  }

  function bindFilters() {
    $("alertFilters").addEventListener("click", (e) => {
      const b = e.target.closest(".chip");
      if (!b) return;
      S.alertFilter = b.dataset.f;
      [...$("alertFilters").children].forEach((c) => c.classList.toggle("active", c === b));
      if (S.state) renderAlerts(S.state);
    });
  }

  function bindMisc() {
    $("btnRefresh").addEventListener("click", async () => {
      await fetch("/api/refresh");
      toast("正在抓取…");
      setTimeout(tick, 900);
    });
    $("btnAdd").addEventListener("click", () => $("searchInput").focus());
    window.addEventListener("resize", () => { clearTimeout(S._rz); S._rz = setTimeout(drawChart, 150); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && document.activeElement !== $("searchInput")) {
        e.preventDefault(); $("searchInput").focus();
      }
    });
  }

  // 详情定期刷新（图表/龙虎榜）
  setInterval(() => {
    if (S.selected && S.state && S.state.trading) loadDetail(S.selected);
  }, 20000);

  document.addEventListener("DOMContentLoaded", () => {
    bindSearch();
    bindSettings();
    bindFilters();
    bindMisc();
    tick();
  });

  // 页面关闭时清掉定时器
  window.addEventListener("beforeunload", () => clearTimeout(S.timer));
})();
