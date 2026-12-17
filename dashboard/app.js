// The dashboard page: loads /api/data and draws it. Served by worker.js as /app.js; needs d3 (/d3.js).
(function () {
  "use strict";
  const RANGES = [1, 7, 14];
  const C = ["var(--c0)", "var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)"];
  const REFRESH_MS = 5 * 60 * 1000;
  const $ = (id) => document.getElementById(id);
  const fmt = d3.format(",");
  const num = (v) => (v == null || v === "" || isNaN(+v) ? null : +v);
  const pct = (v) => (num(v) == null ? "—" : (+v).toFixed(1) + "%");
  const signed = (v) => (num(v) == null ? "—" : (+v > 0 ? "+" : "") + (+v).toFixed(1) + "%");
  const whole = (v) => fmt(Math.round(v));
  const motion = () => window.matchMedia("(prefers-reduced-motion: no-preference)").matches;

  const state = { days: 7, data: null, loading: false, at: 0, hidden: new Set(), played: new Set(), seq: 0 };
  const fromUrl = Number(new URLSearchParams(location.search).get("days"));
  if (RANGES.includes(fromUrl)) state.days = fromUrl;

  const windowText = (prev) => (state.days === 1 ? (prev ? "previous 24 hours" : "last 24 hours") : (prev ? "previous " : "last ") + state.days + " days");
  // True the first time something is drawn for this range, so entry motion plays once per range.
  const firstPlay = (key) => { const k = key + ":" + state.days; if (state.played.has(k)) return false; state.played.add(k); return motion(); };

  // ------------------------------------------------------------------ loading

  async function load(force) {
    const seq = ++state.seq;
    state.loading = true;
    $("refresh").classList.add("spin");
    if (!state.data || state.data.days !== state.days) skeleton(true);
    try {
      const res = await fetch("/api/data?days=" + state.days, { cache: force ? "no-store" : "default", credentials: "same-origin" });
      const body = await res.json().catch(() => ({ error: "HTTP " + res.status }));
      if (seq !== state.seq) return;
      if (!res.ok || body.error) throw new Error(body.error || "HTTP " + res.status);
      state.data = body;
      state.at = Date.now();
      $("error").hidden = true;
      skeleton(false);
      render();
    } catch (e) {
      if (seq !== state.seq) return;
      $("error").textContent = "Couldn't load the numbers: " + e.message;
      $("error").hidden = false;
      skeleton(false);
    } finally {
      if (seq === state.seq) { state.loading = false; $("refresh").classList.remove("spin"); stamp(); }
    }
  }
  function skeleton(on) {
    ["hero-total", "k-blocked", "k-qchg", "k-rule", "k-enc", "timeline", "rate"].forEach((id) => $(id).classList.toggle("skeleton", on));
  }
  function stamp() {
    if (!state.data) { $("updated").textContent = ""; return; }
    const mins = Math.round((Date.now() - Date.parse(state.data.generated_at)) / 60000);
    $("updated").textContent = mins < 1 ? "Updated just now" : "Updated " + mins + " min ago";
  }

  // ------------------------------------------------------------------ controls

  function syncControls() {
    document.querySelectorAll("#range button").forEach((b) => {
      const on = Number(b.dataset.days) === state.days;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll("[data-text=window]").forEach((el) => { el.textContent = windowText(false); });
    document.querySelectorAll("[data-text=prevwindow]").forEach((el) => { el.textContent = windowText(true); });
  }
  document.querySelectorAll("#range button").forEach((b) => b.addEventListener("click", () => {
    const d = Number(b.dataset.days);
    if (d === state.days) return;
    state.days = d;
    history.replaceState(null, "", d === 7 ? location.pathname : "?days=" + d);
    syncControls();
    load(false);
  }));
  $("refresh").addEventListener("click", () => load(true));
  document.querySelectorAll(".legend button").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.series;
    if (state.hidden.has(k)) state.hidden.delete(k); else if (state.hidden.size < 1) state.hidden.add(k);
    document.querySelectorAll(".legend button").forEach((x) => x.setAttribute("aria-pressed", String(!state.hidden.has(x.dataset.series))));
    if (state.data) drawTimeline(false);
  }));
  document.querySelectorAll(".toggle").forEach((btn) => btn.addEventListener("click", () => {
    const card = btn.closest(".card");
    const open = !card.classList.contains("open");
    card.classList.toggle("open", open);
    btn.textContent = open ? "Show less" : "Show more";
  }));
  setInterval(() => { stamp(); if (!document.hidden && !state.loading && Date.now() - state.at > REFRESH_MS) load(false); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.at && Date.now() - state.at > REFRESH_MS) load(false); });

  // ------------------------------------------------------------------ numbers

  // Counts a number up (or down) to its new value, and always ends on the exact text.
  function countTo(el, v, show) {
    const sel = d3.select(el);
    if (v == null) { sel.interrupt(); el._v = undefined; el.textContent = "—"; return; }
    if (el._v === v) { if (!el._busy) el.textContent = show(v); return; }
    const from = el._v == null ? 0 : el._v;
    el._v = v;
    sel.interrupt();
    if (!motion()) { el.textContent = show(v); return; }
    el._busy = true;
    sel.transition().duration(1100).ease(d3.easeCubicOut)
      .textTween(() => (t) => (t >= 1 ? show(v) : show(Number.isInteger(v) ? Math.round(from + (v - from) * t) : from + (v - from) * t)))
      .on("end interrupt", () => { el._busy = false; el.textContent = show(v); });
  }

  function drawRing(v) {
    const svg = d3.select("#ring");
    const R = 76, th = 14;
    if (svg.select("path.val").empty()) {
      svg.append("circle").attr("r", R - th / 2).style("fill", "none").style("stroke", "var(--grid)").style("stroke-width", th);
      svg.append("path").attr("class", "val").style("fill", C[1]);
    }
    svg.attr("aria-label", v == null ? "Share of queries blocked" : v + "% of queries blocked");
    const arc = d3.arc().innerRadius(R - th).outerRadius(R).cornerRadius(th / 2).startAngle(0);
    const path = svg.select("path.val");
    const to = v == null ? 0 : Math.min(1, v / 100) * 2 * Math.PI;
    const el = svg.node(), from = el._a ?? 0;
    el._a = to;
    path.interrupt();
    if (motion() && from !== to) {
      path.transition().duration(1300).ease(d3.easeCubicOut)
        .attrTween("d", () => { const i = d3.interpolate(from, to); return (t) => arc({ endAngle: i(t) }); });
    } else path.attr("d", arc({ endAngle: to }));
  }

  // ------------------------------------------------------------------ line charts

  const tfShort = () => (state.days <= 1 ? d3.timeFormat("%H:%M") : d3.timeFormat("%b %-d"));
  const tfFull = () => (state.days <= 1 ? d3.timeFormat("%a %H:%M") : d3.timeFormat("%a %b %-d, %H:%M"));
  let uid = 0;
  // Whole days (or whole hours for 24 hours), as many as fit, so no date shows twice.
  function tickEvery(width) {
    const fit = Math.max(2, Math.floor(width / 80));
    if (state.days <= 1) return d3.timeHour.every([1, 2, 3, 4, 6, 12].find((h) => 24 / h <= fit) || 12);
    return d3.timeDay.every(Math.max(1, Math.ceil(state.days / fit)));
  }

  // Gradient-filled lines with a reveal on first draw and a hover crosshair with a tooltip.
  function lineChart(el, cfg) {
    el.replaceChildren();
    const data = cfg.data;
    if (!data.length) { const p = document.createElement("p"); p.className = "empty"; p.textContent = "No queries in this period."; el.append(p); return; }
    const W = Math.max(160, el.clientWidth || 600), H = cfg.height;
    const axes = cfg.axes !== false;
    const svg = d3.select(el).append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("height", H).attr("role", "img").attr("aria-label", cfg.label);
    const shown = cfg.series.filter((s) => cfg.noToggle || !state.hidden.has(s.key));
    const yMax = Math.max(d3.max(data, (d) => d3.max(shown, (s) => d[s.key] ?? 0)) || 0, cfg.ref ? cfg.ref.value : 0) || 1;
    const top = axes ? 12 : 6, bottom = axes ? 28 : 2;
    const y = d3.scaleLinear().domain([0, yMax]).nice().range([H - bottom, top]);
    let left = 0, right = 0;
    if (axes) {
      const ya = svg.append("g").call(d3.axisLeft(y).ticks(4).tickFormat(cfg.yFormat || d3.format("~s")).tickSize(0));
      let w = 0; ya.selectAll("text").each(function () { w = Math.max(w, this.getComputedTextLength()); });
      left = Math.ceil(w) + 14; right = 18;
      ya.attr("transform", `translate(${left - 8},0)`);
      svg.insert("g", ":first-child").attr("class", "grid").selectAll("line").data(y.ticks(4)).join("line")
        .attr("x1", left).attr("x2", W - right).attr("y1", (v) => y(v)).attr("y2", (v) => y(v));
    }
    const x = d3.scaleTime().domain(d3.extent(data, (d) => d.t)).range([left, W - right]);
    if (axes) {
      const xa = svg.append("g").attr("transform", `translate(0,${H - bottom})`)
        .call(d3.axisBottom(x).ticks(tickEvery(W - left)).tickFormat(tfShort()).tickSize(0).tickPadding(10));
      xa.selectAll("text").each(function () {
        const half = this.getComputedTextLength() / 2, cx = x(this.__data__);
        if (cx - half < 0 || cx + half > W) this.remove();
      });
    }
    const id = "c" + ++uid;
    const defs = svg.append("defs");
    const clip = defs.append("clipPath").attr("id", id + "c").append("rect").attr("x", left - 4).attr("y", 0).attr("height", H).attr("width", W - left - right + 8);
    const plot = svg.append("g").attr("clip-path", `url(#${id}c)`);
    shown.forEach((s, i) => {
      const g = defs.append("linearGradient").attr("id", id + "g" + i).attr("x1", 0).attr("x2", 0).attr("y1", 0).attr("y2", 1);
      g.append("stop").attr("offset", "0%").style("stop-color", s.color).style("stop-opacity", cfg.fill ?? 0.32);
      g.append("stop").attr("offset", "100%").style("stop-color", s.color).style("stop-opacity", 0);
      const def = (d) => d[s.key] != null;
      plot.append("path").datum(data).attr("d", d3.area().defined(def).x((d) => x(d.t)).y0(y(0)).y1((d) => y(d[s.key]))).style("fill", `url(#${id}g${i})`);
      plot.append("path").datum(data).attr("d", d3.line().defined(def).x((d) => x(d.t)).y((d) => y(d[s.key])))
        .style("stroke", s.color).style("stroke-width", cfg.stroke || 2.2).style("fill", "none").attr("stroke-linejoin", "round").attr("stroke-linecap", "round");
    });
    if (cfg.ref && cfg.ref.value != null) {
      const r = svg.append("g").attr("class", "ref");
      r.append("line").attr("x1", left).attr("x2", W - right).attr("y1", y(cfg.ref.value)).attr("y2", y(cfg.ref.value));
      const t = r.append("text").attr("y", y(cfg.ref.value) - 6).text(cfg.ref.label);
      t.attr("x", W - right - t.node().getComputedTextLength());
    }
    if (cfg.animate) clip.attr("width", 0).transition().duration(1400).ease(d3.easeCubicInOut).attr("width", W - left - right + 8);

    const cross = svg.append("line").attr("class", "cross").attr("y1", top).attr("y2", H - bottom).style("display", "none");
    const dots = svg.append("g").style("display", "none");
    shown.forEach((s) => dots.append("circle").attr("r", 4.5).style("fill", s.color).style("stroke", "var(--panel)").style("stroke-width", 2).attr("data-k", s.key));
    const tip = document.createElement("div"); tip.className = "tip"; tip.hidden = true; el.append(tip);
    const bis = d3.bisector((d) => d.t).center;
    const move = (event) => {
      const [mx] = d3.pointer(event, svg.node());
      const scale = W / (svg.node().getBoundingClientRect().width || W);
      const d = data[bis(data, x.invert(mx * scale))];
      if (!d) return;
      const cx = x(d.t);
      cross.style("display", null).attr("x1", cx).attr("x2", cx);
      dots.style("display", null).selectAll("circle").attr("cx", cx).attr("cy", function () { const v = d[this.getAttribute("data-k")]; return v == null ? -99 : y(v); });
      const head = document.createElement("div"); head.className = "tip-t"; head.textContent = tfFull()(d.t);
      tip.replaceChildren(head, ...shown.map((s) => {
        const r = document.createElement("div"); r.className = "tip-r";
        const sw = document.createElement("i"); sw.className = "sw"; sw.style.background = s.color;
        const l = document.createElement("span"); l.textContent = s.label;
        const b = document.createElement("b"); b.textContent = (s.show || fmt)(d[s.key]);
        r.append(sw, l, b); return r;
      }));
      tip.hidden = false;
      const box = el.getBoundingClientRect(), px = cx / scale, tw = tip.offsetWidth;
      tip.style.left = Math.max(0, Math.min(box.width - tw, px + 14 + tw > box.width ? px - tw - 14 : px + 14)) + "px";
      tip.style.top = (axes ? 4 : -tip.offsetHeight - 4) + "px";
    };
    svg.append("rect").attr("x", left).attr("y", 0).attr("width", Math.max(0, W - left - right)).attr("height", H).attr("fill", "transparent")
      .on("pointermove", move).on("pointerdown", move)
      .on("pointerleave", () => { tip.hidden = true; cross.style("display", "none"); dots.style("display", "none"); });
  }

  const points = () => state.data.timeline.map((r) => ({ t: new Date(r.time), allowed: r.allowed, blocked: r.blocked, total: r.allowed + r.blocked, blocked_pct: r.blocked_pct }));
  function drawTimeline(animate) {
    lineChart($("timeline"), {
      data: points(), height: 260, label: "Allowed and blocked DNS queries over time", animate,
      series: [{ key: "allowed", label: "Allowed", color: C[0] }, { key: "blocked", label: "Blocked", color: C[1] }],
    });
  }
  function drawCharts(first) {
    drawTimeline(first && firstPlay("timeline"));
    const avg = num(state.data.summary.blocked_pct);
    lineChart($("rate"), {
      data: points(), height: 200, label: "Share of queries blocked over time", yFormat: (v) => v + "%", fill: 0.22, noToggle: true,
      series: [{ key: "blocked_pct", label: "Blocked", color: C[1], show: pct }],
      ref: avg == null ? null : { value: avg, label: "Average " + pct(avg) },
      animate: first && firstPlay("rate"),
    });
    [["spark-blocked", "blocked", "Blocked", 1], ["spark-total", "total", "Queries", 0]].forEach(([id, key, label, c]) => lineChart($(id), {
      data: points(), height: 46, axes: false, stroke: 1.8, fill: 0.28, noToggle: true, label: label + " over time",
      series: [{ key, label, color: C[c] }], animate: first && firstPlay(id),
    }));
  }

  // ------------------------------------------------------------------ tables

  const twoPart = /\.(co|com|net|org|gov|ac|edu|gen|firm|ind|nic|res)\.[a-z]{2}$/;
  const rootOf = (n) => { const s = String(n).toLowerCase().replace(/\.$/, ""); return s.split(".").slice(twoPart.test(s) ? -3 : -2).join("."); };
  const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
  let regions = null;
  try { regions = new Intl.DisplayNames(["en"], { type: "region" }); } catch (e) { regions = null; }
  const flag = (cc) => (/^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : "");
  const companyColor = (company, i) => (company === "Others" ? "var(--cm)" : C[i % C.length]);
  const gafamOrder = (rows) => rows.filter((r) => r.company !== "Others").sort((a, b) => b.queries - a.queries).concat(rows.filter((r) => r.company === "Others"));

  // A site's icon, with its first letter underneath for sites that have none.
  function siteCell(td, domain) {
    const root = rootOf(domain);
    const wrap = document.createElement("span"); wrap.className = "site";
    const fav = document.createElement("span"); fav.className = "fav";
    fav.style.setProperty("--av", C[hash(root) % C.length]);
    fav.textContent = (root.match(/[a-z0-9]/i) || ["?"])[0];
    const img = document.createElement("img");
    img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => img.remove());
    img.src = "/icon/" + encodeURIComponent(root);
    fav.append(img);
    const name = document.createElement("span"); name.textContent = domain; name.title = domain;
    wrap.append(fav, name);
    td.append(wrap);
  }

  function table(id, rows, cols, opts = {}) {
    const tbody = $(id);
    const card = tbody.closest(".card");
    const btn = card.querySelector(".toggle");
    tbody.replaceChildren();
    tbody.classList.toggle("anim", firstPlay(id));
    if (!rows.length) {
      const tr = document.createElement("tr"), td = document.createElement("td");
      td.colSpan = cols.length; td.className = "empty"; td.textContent = opts.empty || "Nothing in this period.";
      tr.append(td); tbody.append(tr);
      if (btn) btn.hidden = true;
      return;
    }
    const list = opts.sort ? opts.sort(rows.slice()) : rows;
    const max = d3.max(list, (r) => Number(r.queries)) || 1;
    list.forEach((r, i) => {
      const tr = document.createElement("tr");
      tr.style.setProperty("--i", String(Math.min(i, 12)));
      if (opts.limit && i >= opts.limit) tr.className = "more";
      cols.forEach((c) => {
        const td = document.createElement("td");
        if (c.cls) td.className = c.cls;
        if (c.bar) {
          const bar = document.createElement("div"); bar.className = "bar";
          bar.style.width = Math.max(1, (Number(r.queries) / max) * 100) + "%";
          bar.style.background = typeof c.bar === "function" ? c.bar(r, i) : C[0];
          td.append(bar);
        } else if (c.site) siteCell(td, r[c.field]);
        else td.textContent = c.show ? c.show(r[c.field], r) : String(r[c.field] ?? "");
        tr.append(td);
      });
      tbody.append(tr);
    });
    if (btn) btn.hidden = !(opts.limit && list.length > opts.limit);
  }

  function drawDonut(rows) {
    const el = $("gafam-donut");
    el.replaceChildren();
    const order = gafamOrder(rows.slice());
    const list = order.filter((r) => r.queries > 0);
    if (!list.length) return;
    const S = 180, R = S / 2 - 4;
    const svg = d3.select(el).append("svg").attr("viewBox", `${-S / 2} ${-S / 2} ${S} ${S}`).attr("role", "img")
      .attr("aria-label", "Share of queries by company: " + list.map((r) => r.company + " " + pct(r.share_pct)).join(", "));
    const pie = d3.pie().sort(null).value((r) => r.queries).padAngle(0.025);
    const arc = d3.arc().innerRadius(R * 0.62).outerRadius(R).cornerRadius(4);
    const big = d3.arc().innerRadius(R * 0.62).outerRadius(R + 3).cornerRadius(4);
    const center = svg.append("text").attr("text-anchor", "middle").attr("dy", "0.35em").style("font", "400 20px var(--serif)").style("fill", "var(--fg)");
    const sub = svg.append("text").attr("text-anchor", "middle").attr("dy", "2.1em").style("font-size", "11px").style("fill", "var(--muted)");
    const showCenter = (r) => { center.text(pct(r.share_pct)); sub.text(r.company); };
    showCenter(list[0]);
    const paths = svg.selectAll("path").data(pie(list)).join("path")
      .style("fill", (a) => companyColor(a.data.company, order.indexOf(a.data))).style("cursor", "pointer")
      .on("pointerenter pointerdown", function (event, a) { d3.select(this).attr("d", big(a)); showCenter(a.data); })
      .on("pointerleave", function (event, a) { d3.select(this).attr("d", arc(a)); showCenter(list[0]); });
    if (firstPlay("gafam-donut")) {
      paths.attr("d", (a) => arc({ ...a, endAngle: a.startAngle }))
        .transition().delay((a, i) => i * 120).duration(800).ease(d3.easeCubicOut)
        .attrTween("d", (a) => { const i = d3.interpolate(a.startAngle, a.endAngle); return (t) => arc({ ...a, endAngle: i(t) }); });
    } else paths.attr("d", arc);
  }

  // ------------------------------------------------------------------ render

  function render() {
    const d = state.data, s = d.summary;
    countTo($("hero-total"), num(s.queries), whole);
    countTo($("lede-blocked"), num(s.blocked), whole);
    countTo($("ring-pct"), num(s.blocked_pct), pct);
    countTo($("k-blocked"), num(s.blocked), whole);
    countTo($("k-qchg"), num(s.queries_change_pct), signed);
    countTo($("k-rule"), num(s.allowed_by_rule), whole);
    countTo($("k-enc"), num(d.encrypted_pct), pct);
    $("k-prevpct").textContent = pct(s.prev_blocked_pct);
    $("k-prevq").textContent = num(s.prev_queries) == null ? "—" : fmt(s.prev_queries);
    $("lede-top").textContent = d.top_blocked.length ? d.top_blocked[0].domain : "nothing";
    drawRing(num(s.blocked_pct));
    drawCharts(true);

    table("t-allowed", d.top_allowed, [{ field: "domain", cls: "name", site: true }, { bar: true, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }], { limit: 10 });
    table("t-blocked", d.top_blocked, [{ field: "domain", cls: "name", site: true }, { bar: () => C[1], cls: "barcell" }, { field: "queries", cls: "num", show: fmt }], { limit: 10, empty: "Nothing was blocked in this period." });
    table("t-roots", d.root_domains, [{ field: "root", cls: "name", site: true }, { bar: true, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "blocked", cls: "num", show: fmt }], { limit: 10 });
    table("t-gafam", d.gafam, [{ field: "company", cls: "name" }, { bar: (r, i) => companyColor(r.company, i), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }], { sort: gafamOrder });
    table("t-reasons", d.reasons, [{ field: "rule", cls: "name" }, { field: "action" }, { field: "queries", cls: "num", show: fmt }], { empty: "No rule acted in this period." });
    table("t-devices", d.devices, [{ field: "device", cls: "name" }, { field: "protocol" }, { field: "queries", cls: "num", show: fmt }, { field: "blocked_pct", cls: "num", show: pct }]);
    table("t-protocols", d.protocols, [{ field: "protocol", cls: "name" }, { bar: (r) => (r.encrypted ? C[0] : "var(--bad)"), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }]);
    table("t-countries", d.countries, [{ field: "country", cls: "name", show: (v) => { const n = regions ? regions.of(v) : v; return (flag(v) + " " + (n || v)).trim(); } }, { field: "country" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }]);
    drawDonut(d.gafam);
  }

  // Redraw the line charts when their width changes (no entry motion then).
  let lastWidth = 0, resizeTimer = 0;
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w === lastWidth) return;
    lastWidth = w;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.data) drawCharts(false); }, 120);
  }).observe($("timeline"));

  syncControls();
  load(false);
})();
