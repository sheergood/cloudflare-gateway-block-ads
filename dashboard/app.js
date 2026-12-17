// The dashboard page: loads /api/data and draws it. Served by worker.js as /app.js; needs d3 (/d3.js).
(function () {
  "use strict";
  const RANGES = [1, 7, 14, 30];
  const AURORAS = ["aurora", "sunset", "ocean", "forest"];
  const S = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)"];
  const ALLOWED = S[0], BLOCKED = S[1];
  const REFRESH_MS = 5 * 60 * 1000;
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  const fmt = d3.format(",");
  const num = (v) => (v == null || v === "" || isNaN(+v) ? null : +v);
  const pct = (v) => (num(v) == null ? "—" : (+v).toFixed(1) + "%");
  const signed = (v) => (num(v) == null ? "—" : (+v > 0 ? "+" : "") + (+v).toFixed(1) + "%");
  const whole = (v) => fmt(Math.round(v));
  const motion = () => window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const store = {
    set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode: the choice lasts until the page closes */ } },
  };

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
    playIcon(1500);
    // First load shows placeholders; later loads keep the last picture, dimmed, until the new numbers arrive
    if (!state.data) skeleton(true); else $("wrap").classList.add("loading");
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
      if (seq === state.seq) { state.loading = false; $("refresh").classList.remove("spin"); $("wrap").classList.remove("loading"); stamp(); }
    }
  }
  function skeleton(on) {
    ["hero-total", "now-total", "k-blocked", "k-qchg", "k-sites", "k-enc", "timeline", "rate"].forEach((id) => $(id).classList.toggle("skeleton", on));
  }
  // "Updated n min ago", and the ring around the refresh button that fills until the next automatic load
  function stamp() {
    if (!state.data) { $("updated").textContent = ""; return; }
    const mins = Math.round((Date.now() - Date.parse(state.data.generated_at)) / 60000);
    $("updated").textContent = mins < 1 ? "Updated just now" : "Updated " + mins + " min ago";
    $("countdown").style.strokeDashoffset = String(100 - Math.min(1, (Date.now() - state.at) / REFRESH_MS) * 100);
  }

  // ------------------------------------------------------------------ controls

  // Slides the highlight of a segmented control under its active item.
  function moveThumb(box, active) {
    const thumb = box.querySelector(".thumb");
    if (!active) { thumb.style.width = "0px"; return; }
    thumb.style.left = active.offsetLeft + "px";
    thumb.style.width = active.offsetWidth + "px";
  }
  function syncControls() {
    let active = null;
    document.querySelectorAll("#range button").forEach((b) => {
      const on = Number(b.dataset.days) === state.days;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
      if (on) active = b;
    });
    moveThumb($("range"), active);
    document.querySelectorAll("[data-text=window]").forEach((n) => { n.textContent = windowText(false); });
  }
  document.querySelectorAll("#range button").forEach((b) => b.addEventListener("click", () => {
    const d = Number(b.dataset.days);
    if (d === state.days) return;
    state.days = d;
    history.replaceState(null, "", (d === 7 ? location.pathname : "?days=" + d) + location.hash);
    syncControls();
    load(false);
  }));
  $("refresh").addEventListener("click", () => load(true));
  document.querySelectorAll(".legend button[data-series]").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.series;
    if (state.hidden.has(k)) state.hidden.delete(k); else if (state.hidden.size < 1) state.hidden.add(k);
    document.querySelectorAll(".legend button[data-series]").forEach((x) => x.setAttribute("aria-pressed", String(!state.hidden.has(x.dataset.series))));
    if (state.data) drawTimeline(false);
  }));
  document.querySelectorAll(".toggle").forEach((btn) => btn.addEventListener("click", () => {
    const card = btn.closest(".card");
    const open = !card.classList.contains("open");
    card.classList.toggle("open", open);
    btn.textContent = open ? "Show less" : "Show more";
  }));
  $("table-toggle").addEventListener("click", () => {
    const box = $("timeline-table");
    box.hidden = !box.hidden;
    $("table-toggle").setAttribute("aria-expanded", String(!box.hidden));
    $("table-toggle").textContent = box.hidden ? "Show as a table" : "Hide the table";
  });

  // Theme: automatic, light or dark. Background colours: four palettes. Both are remembered (see /boot.js).
  const THEMES = [null, "light", "dark"];
  function labelTheme() {
    const t = "Theme: " + (root.dataset.theme || "automatic");
    $("theme").title = t;
    $("theme").setAttribute("aria-label", t);
  }
  $("theme").addEventListener("click", () => {
    const next = THEMES[(THEMES.indexOf(root.dataset.theme || null) + 1) % THEMES.length];
    if (next) root.dataset.theme = next; else delete root.dataset.theme;
    store.set("dns-theme", next);
    labelTheme();
    relay();
  });
  $("palette").addEventListener("click", () => {
    const next = AURORAS[(AURORAS.indexOf(root.dataset.aurora || "aurora") + 1) % AURORAS.length];
    root.dataset.aurora = next;
    store.set("dns-aurora", next);
  });
  labelTheme();

  // Signing out ends the Access session for every application, and signing back in needs a new
  // code, so a stray tap should not do it: the first press turns the button red, a second within 4 seconds goes.
  const out = $("signout");
  let armed = 0;
  const label = (t) => { out.title = t; out.setAttribute("aria-label", t); };
  const disarm = () => { clearTimeout(armed); armed = 0; out.classList.remove("armed"); label("Sign out"); };
  out.addEventListener("click", (e) => {
    if (armed) return;
    e.preventDefault();
    out.classList.add("armed");
    label("Press again to sign out");
    armed = setTimeout(disarm, 4000);
  });
  out.addEventListener("keydown", (e) => { if (e.key === "Escape") disarm(); });
  addEventListener("pageshow", disarm);

  const stale = () => !document.hidden && !state.loading && state.at && Date.now() - state.at > REFRESH_MS;
  setInterval(() => { stamp(); if (!tab.timer && state.data && motion()) drawIcon(); if (stale()) load(false); }, 1000);
  document.addEventListener("visibilitychange", () => { if (stale()) load(false); });

  // ------------------------------------------------------------------ page motion

  // Cards rise in as they scroll into view, and what's inside them plays then (see .reveal in the page).
  if (motion() && "IntersectionObserver" in window) {
    root.classList.add("js");
    const seen = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return;
      e.target.classList.add("in");
      setTimeout(() => e.target.classList.add("settled"), 1200);
      seen.unobserve(e.target);
    }), { rootMargin: "0px 0px -6% 0px", threshold: 0.05 });
    document.querySelectorAll(".reveal").forEach((n) => seen.observe(n));
  }
  // A glow follows the pointer across a card, and one of the background lights drifts after the mouse.
  const glow = { x: innerWidth / 2, y: innerHeight * 0.3, tx: 0, ty: 0, raf: 0 };
  function follow() {
    glow.x += (glow.tx - glow.x) * 0.06;
    glow.y += (glow.ty - glow.y) * 0.06;
    root.style.setProperty("--px", glow.x.toFixed(1) + "px");
    root.style.setProperty("--py", glow.y.toFixed(1) + "px");
    glow.raf = Math.abs(glow.tx - glow.x) + Math.abs(glow.ty - glow.y) > 1 ? requestAnimationFrame(follow) : 0;
  }
  document.addEventListener("pointermove", (event) => {
    const card = event.target.closest && event.target.closest(".card");
    if (card) {
      const box = card.getBoundingClientRect();
      card.style.setProperty("--mx", event.clientX - box.left + "px");
      card.style.setProperty("--my", event.clientY - box.top + "px");
    }
    if (event.pointerType === "mouse" && motion()) {
      glow.tx = event.clientX; glow.ty = event.clientY;
      if (!glow.raf) glow.raf = requestAnimationFrame(follow);
    }
  }, { passive: true });

  // The section links follow the scroll.
  const links = [...document.querySelectorAll("#dock a")];
  let section = "overview";
  function setSection(id) {
    section = id;
    let active = null;
    links.forEach((a) => { const on = a.getAttribute("href") === "#" + id; a.setAttribute("aria-current", String(on)); if (on) active = a; });
    moveThumb($("dock"), active);
  }
  if ("IntersectionObserver" in window) {
    const spy = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) setSection(e.target.id); }), { rootMargin: "-35% 0px -60% 0px" });
    document.querySelectorAll(".band").forEach((n) => spy.observe(n));
  }

  // ------------------------------------------------------------------ tooltip

  // One floating tooltip for lines, bars, cells and segments. Names come from the data, so only textContent.
  const tip = el("div", "tip"); tip.hidden = true; document.body.append(tip);
  function showTip(event, title, rows) {
    tip.replaceChildren(el("div", "tip-t", title), ...rows.map((r) => {
      const row = el("div", "tip-r");
      if (r.color) { const k = el("i", "key"); k.style.background = r.color; row.append(k); }
      row.append(el("span", null, r.label), el("b", null, r.value));
      return row;
    }));
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const x = event.clientX + 14 + w > innerWidth ? event.clientX - w - 14 : event.clientX + 14;
    const y = event.clientY - h - 12 < 0 ? event.clientY + 16 : event.clientY - h - 12;
    tip.style.transform = `translate(${Math.max(4, x)}px, ${Math.max(4, y)}px)`;
  }
  const hideTip = () => { tip.hidden = true; };
  // content: () => [title, rows], read when the pointer arrives. A finger lifts as soon as it has
  // tapped, so on a touch screen the tooltip stays until the next tap or a scroll.
  const leave = (event) => { if (event.pointerType !== "touch") hideTip(); };
  function hover(node, content) {
    const show = (event) => showTip(event, ...content());
    node.addEventListener("pointermove", show);
    node.addEventListener("pointerdown", show);
    node.addEventListener("pointerleave", leave);
  }
  addEventListener("scroll", hideTip, { passive: true });
  document.addEventListener("pointerdown", hideTip, true);

  // ------------------------------------------------------------------ numbers

  // Counts a number up (or down) to its new value, and always ends on the exact text.
  function countTo(node, v, show) {
    const sel = d3.select(node);
    if (v == null) { sel.interrupt(); node._v = undefined; node.textContent = "—"; return; }
    if (node._v === v) { if (!node._busy) node.textContent = show(v); return; }
    const from = node._v == null ? 0 : node._v;
    node._v = v;
    sel.interrupt();
    if (!motion()) { node.textContent = show(v); return; }
    node._busy = true;
    sel.transition().duration(1300).ease(d3.easeCubicOut)
      .textTween(() => (t) => (t >= 1 ? show(v) : show(Number.isInteger(v) ? Math.round(from + (v - from) * t) : from + (v - from) * t)))
      .on("end interrupt", () => { node._busy = false; node.textContent = show(v); });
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

  // Lines over a soft wash, drawn in on first show, with a crosshair and a tooltip listing every line.
  function lineChart(box, cfg) {
    box.replaceChildren();
    const data = cfg.data;
    if (!data.length) { box.append(el("p", "empty", "No queries in this period.")); return; }
    const W = Math.max(160, box.clientWidth || 600), H = cfg.height;
    const axes = cfg.axes !== false;
    const svg = d3.select(box).append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("height", H).attr("role", "img").attr("aria-label", cfg.label);
    if (cfg.animate) svg.classed("anim", true);
    const shown = cfg.series.filter((s) => cfg.noToggle || !state.hidden.has(s.key));
    const yMax = Math.max(d3.max(data, (d) => d3.max(shown, (s) => d[s.key] ?? 0)) || 0, cfg.ref ? cfg.ref.value : 0) || 1;
    const top = axes ? 12 : 6, bottom = axes ? 28 : 2;
    const y = d3.scaleLinear().domain([0, yMax]).nice().range([H - bottom, top]);
    let left = 0, right = 0, ya = null;
    if (axes) {
      ya = svg.append("g").call(d3.axisLeft(y).ticks(4).tickFormat(cfg.yFormat || (y.domain()[1] >= 10000 ? d3.format("~s") : fmt)).tickSize(0));
      let w = 0; ya.selectAll("text").each(function () { w = Math.max(w, this.getComputedTextLength()); });
      left = Math.ceil(w) + 14; right = 18;
    }
    // The reference value sits in a tag in the right margin, past the end of its line, so no
    // line or dot can run through it. The full label is used when there is room for it.
    let ref = null;
    if (cfg.ref && cfg.ref.value != null) {
      ref = svg.append("g").attr("class", "ref");
      const t = ref.append("text").text(cfg.ref.label);
      let tw = t.node().getComputedTextLength();
      if (tw + 22 > W * 0.16 && cfg.ref.short) { t.text(cfg.ref.short); tw = t.node().getComputedTextLength(); }
      ref.tw = Math.ceil(tw);
      right = Math.max(right, ref.tw + 22);
    }
    if (axes) {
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
    const washes = svg.append("g");
    shown.forEach((s, i) => {
      const g = defs.append("linearGradient").attr("id", id + "g" + i).attr("x1", 0).attr("x2", 0).attr("y1", 0).attr("y2", 1);
      g.append("stop").attr("offset", "0%").style("stop-color", s.color).style("stop-opacity", cfg.fill ?? 0.2);
      g.append("stop").attr("offset", "100%").style("stop-color", s.color).style("stop-opacity", 0);
      washes.append("path").datum(data).attr("class", "area").style("fill", `url(#${id}g${i})`)
        .attr("d", d3.area().defined((d) => d[s.key] != null).curve(d3.curveMonotoneX).x((d) => x(d.t)).y0(y(0)).y1((d) => y(d[s.key])));
    });
    if (ref) {
      const ry = y(cfg.ref.value), ty = Math.max(top + 10, Math.min(H - bottom - 10, ry)), tx = W - right + 6;
      ref.raise();
      ref.insert("line", "text").attr("x1", left).attr("x2", W - right).attr("y1", ry).attr("y2", ry);
      ref.insert("rect", "text").attr("x", tx).attr("y", ty - 10).attr("width", ref.tw + 14).attr("height", 20).attr("rx", 10);
      ref.select("text").attr("x", tx + 7).attr("y", ty).attr("dy", "0.35em");
    }
    const lines = svg.append("g");
    shown.forEach((s) => {
      lines.append("path").datum(data).attr("class", "line").attr("pathLength", 1)
        .attr("d", d3.line().defined((d) => d[s.key] != null).curve(d3.curveMonotoneX).x((d) => x(d.t)).y((d) => y(d[s.key])))
        .style("stroke", s.color).style("stroke-width", cfg.stroke || 2).style("fill", "none").attr("stroke-linejoin", "round").attr("stroke-linecap", "round")
        .on("animationend", function () { this.style.strokeDasharray = "none"; this.style.animation = "none"; });
    });

    // Stretches with no value are joined by dots, from where the line stops to where it picks up
    // again (or level to the edge when there is no point on that side). For a rate that means
    // periods with no queries, so nothing to divide. bridged: where the dots are at each such point.
    const bridged = new Map();
    if (cfg.gaps) shown.forEach((s) => {
      let first = -1;
      data.forEach((d, i) => {
        const empty = d[s.key] == null;
        if (empty && first < 0) first = i;
        if (first < 0 || (empty && i < data.length - 1)) return;
        const before = first > 0 ? data[first - 1] : null, after = empty ? null : d, last = empty ? i : i - 1;
        if (before || after) {
          const x1 = x((before || data[first]).t), x2 = x((after || data[last]).t), y1 = y((before || after)[s.key]), y2 = y((after || before)[s.key]);
          lines.append("line").attr("class", "gap").attr("x1", x1).attr("x2", x2).attr("y1", y1).attr("y2", y2).style("stroke", s.color);
          for (let k = first; k <= last; k++) bridged.set(s.key + k, x2 === x1 ? y1 : y1 + (y2 - y1) * (x(data[k].t) - x1) / (x2 - x1));
        }
        first = -1;
      });
    });

    const cross = svg.append("line").attr("class", "cross").attr("y1", top).attr("y2", H - bottom).style("display", "none");
    const dots = svg.append("g").style("display", "none");
    shown.forEach((s) => dots.append("circle").attr("r", 4.5).style("fill", s.color).style("stroke", "var(--ring)").style("stroke-width", 2).attr("data-k", s.key));
    const bis = d3.bisector((d) => d.t).center;
    const move = (event) => {
      const [mx] = d3.pointer(event, svg.node());
      const scale = W / (svg.node().getBoundingClientRect().width || W);
      const at = bis(data, x.invert(mx * scale)), d = data[at];
      if (!d) return;
      const cx = x(d.t);
      cross.style("display", null).attr("x1", cx).attr("x2", cx);
      dots.style("display", null).selectAll("circle").attr("cx", cx).attr("cy", function () { const v = d[this.getAttribute("data-k")]; return v == null ? bridged.get(this.getAttribute("data-k") + at) ?? -99 : y(v); });
      showTip(event, tfFull()(d.t), shown.map((s) => ({ color: s.color, label: s.label, value: d[s.key] == null && cfg.gaps ? cfg.gaps : (s.show || fmt)(d[s.key]) })));
    };
    svg.append("rect").attr("x", left).attr("y", 0).attr("width", Math.max(0, W - left - right)).attr("height", H).attr("fill", "transparent")
      .on("pointermove", move).on("pointerdown", move)
      .on("pointerleave", () => { hideTip(); cross.style("display", "none"); dots.style("display", "none"); });
  }

  const points = () => state.data.timeline.map((r) => ({ t: new Date(r.time), allowed: r.allowed, blocked: r.blocked, total: r.allowed + r.blocked, blocked_pct: r.blocked_pct }));
  function drawTimeline(animate) {
    lineChart($("timeline"), {
      data: points(), height: 270, label: "Allowed and blocked DNS queries over time", animate,
      series: [{ key: "allowed", label: "Allowed", color: ALLOWED }, { key: "blocked", label: "Blocked", color: BLOCKED }],
    });
  }
  function drawCharts(first) {
    drawTimeline(first && firstPlay("timeline"));
    const avg = num(state.data.summary.blocked_pct);
    lineChart($("rate"), {
      data: points(), height: 200, label: "Share of queries blocked over time", yFormat: (v) => v + "%", fill: 0.16, noToggle: true, gaps: "No queries",
      series: [{ key: "blocked_pct", label: "Blocked", color: BLOCKED, show: pct }],
      ref: avg == null ? null : { value: avg, label: "Avg " + pct(avg), short: pct(avg) },
      animate: first && firstPlay("rate"),
    });
    [["spark-blocked", "blocked", "Blocked", BLOCKED], ["spark-total", "total", "Queries", ALLOWED]].forEach(([id, key, label, color]) => lineChart($(id), {
      data: points(), height: 46, axes: false, stroke: 1.8, fill: 0.24, noToggle: true, label: label + " over time",
      series: [{ key, label, color }], animate: first && firstPlay(id),
    }));
  }

  // ------------------------------------------------------------------ time of day

  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const DAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const hourText = (h) => { const p = (n) => (n % 12 || 12) + (n % 24 < 12 ? " am" : " pm"); return p(h) + " – " + p(h + 1); };

  // Sorts every hour of the range into weekday × hour of day, in the reader's time zone.
  function clock() {
    const cells = new Map(), byHour = new Map(), byDay = new Map();
    const add = (map, key, total, blocked) => { const c = map.get(key) || { total: 0, blocked: 0, n: 0 }; c.total += total; c.blocked += blocked; c.n++; map.set(key, c); };
    for (const [h, allowed, blocked] of state.data.hourly || []) {
      const t = new Date(h * 36e5), dow = (t.getDay() + 6) % 7, hr = t.getHours();
      add(cells, dow * 24 + hr, allowed + blocked, blocked);
      add(byHour, hr, allowed + blocked, blocked);
      add(byDay, dow, allowed + blocked, blocked);
    }
    return { cells, byHour, byDay };
  }
  const perHour = (c) => (c && c.n ? c.total / c.n : 0);

  function drawHeat(c) {
    const box = $("heat");
    const single = state.days === 1;
    $("heat-title").textContent = single ? "Busiest times of the day" : "Busiest times of the week";
    $("heat-note").textContent = (single ? "Queries in each hour of the last 24" : "Average queries in each hour") + ", in your own time zone.";
    const rows = single ? [["24 h", (hr) => c.byHour.get(hr)]] : DAYS.map((d, i) => [d, (hr) => c.cells.get(i * 24 + hr)]);
    let max = 0;
    rows.forEach(([, get]) => { for (let hr = 0; hr < 24; hr++) max = Math.max(max, perHour(get(hr))); });
    box.replaceChildren();
    box.classList.toggle("anim", firstPlay("heat"));
    rows.forEach(([name, get], r) => {
      box.append(el("span", "rl", name));
      for (let hr = 0; hr < 24; hr++) {
        const cell = get(hr), v = perHour(cell);
        const n = el("i", "cell");
        n.dataset.l = String(v > 0 && max > 0 ? Math.min(5, Math.max(1, Math.ceil((v / max) * 5))) : 0);
        n.style.setProperty("--i", String(r * 3 + hr));
        hover(n, () => [(single ? "" : DAYS_LONG[r] + ", ") + hourText(hr), [
          { label: single ? "Queries" : "Queries an hour", value: whole(v) },
          { label: "Blocked", value: cell && cell.total ? pct((cell.blocked / cell.total) * 100) : "—" },
        ]]);
        box.append(n);
      }
    });
    box.append(el("span", "rl", ""));
    for (let hr = 0; hr < 24; hr += 3) box.append(el("span", "hl", String(hr).padStart(2, "0")));
  }

  function drawFacts(c) {
    const d = state.data;
    const busiest = (map) => [...map].sort((a, b) => perHour(b[1]) - perHour(a[1]))[0];
    const hour = busiest(c.byHour);
    $("f-hour").textContent = hour && hour[1].total ? hourText(hour[0]) : "—";
    $("f-hour-sub").textContent = hour && hour[1].total ? "About " + whole(perHour(hour[1])) + " queries an hour" : "";
    if (state.days === 1) {
      const quiet = [...c.byHour].sort((a, b) => a[1].total - b[1].total)[0];
      $("f-day-label").textContent = "Quietest hour";
      $("f-day").textContent = quiet ? hourText(quiet[0]) : "—";
      $("f-day-sub").textContent = quiet ? whole(quiet[1].total) + " queries" : "";
    } else {
      const day = busiest(c.byDay);
      $("f-day-label").textContent = "Busiest day";
      $("f-day").textContent = day && day[1].total ? DAYS_LONG[day[0]] : "—";
      $("f-day-sub").textContent = day && day[1].total ? "About " + whole(perHour(day[1]) * 24) + " queries a day" : "";
    }
    const app = (d.apps || [])[0];
    $("f-app").textContent = app ? app.app : "—";
    $("f-app-sub").textContent = app ? pct(app.share_pct) + " of all queries" : "No app recognised";
    const site = (d.root_domains || []).filter((r) => r.blocked > 0).sort((a, b) => b.blocked - a.blocked)[0];
    $("f-site").textContent = site ? site.root : "Nothing blocked";
    $("f-site").title = site ? site.root : "";
    $("f-site-sub").textContent = site ? fmt(site.blocked) + " queries blocked" : "";
  }

  // ------------------------------------------------------------------ last hour

  function drawRecent() {
    const r = state.data.recent || { buckets: [], blocked: [] };
    const total = d3.sum(r.buckets, (b) => b.allowed + b.blocked), blocked = d3.sum(r.buckets, (b) => b.blocked);
    countTo($("now-total"), total, whole);
    $("now-blocked").textContent = fmt(blocked);
    const box = $("pulse");
    box.replaceChildren();
    box.classList.toggle("anim", firstPlay("pulse"));
    const max = d3.max(r.buckets, (b) => b.allowed + b.blocked) || 1;
    const tf = d3.timeFormat("%H:%M");
    r.buckets.forEach((b, i) => {
      const col = el("div", "col" + (b.allowed + b.blocked ? "" : " none"));
      [["b", b.blocked], ["a", b.allowed]].forEach(([cls, v]) => {
        if (!v) return;
        const seg = el("i", cls);
        seg.style.height = (v / max) * 100 + "%";
        seg.style.setProperty("--i", String(i));
        col.append(seg);
      });
      const t = new Date(b.time);
      hover(col, () => [tf(t) + " – " + tf(new Date(t.getTime() + 3e5)), [{ color: ALLOWED, label: "Allowed", value: fmt(b.allowed) }, { color: BLOCKED, label: "Blocked", value: fmt(b.blocked) }]]);
      box.append(col);
    });
    $("pulse-from").textContent = r.buckets.length ? tf(new Date(r.buckets[0].time)) : "";

    // Names blocked in the last hour drift past; a list short enough to fit just sits still.
    const track = $("ticker-track"), ticker = $("ticker");
    track.replaceChildren();
    ticker.classList.remove("run");
    if (!r.blocked.length) { track.append(el("span", "pill plain", "Nothing blocked in the last hour")); return; }
    const chips = (hidden) => r.blocked.map((b) => {
      const p = el("span", "pill");
      p.append(favicon(rootOf(b.domain), "sm"), el("span", null, b.domain));
      p.title = b.domain + ": " + fmt(b.queries) + " blocked";
      if (hidden) p.setAttribute("aria-hidden", "true");
      return p;
    });
    track.append(...chips(false));
    if (motion() && track.scrollWidth > ticker.clientWidth - 40) {
      track.append(...chips(true));
      track.style.paddingRight = "8px";
      ticker.style.setProperty("--t", Math.max(18, r.blocked.length * 5) + "s");
      ticker.classList.add("run");
    }
  }

  // ------------------------------------------------------------------ tables

  const twoPart = /\.(co|com|net|org|gov|ac|edu|gen|firm|ind|nic|res)\.[a-z]{2}$/;
  const rootOf = (n) => { const s = String(n).toLowerCase().replace(/\.$/, ""); return s.split(".").slice(twoPart.test(s) ? -3 : -2).join("."); };
  let regions = null;
  try { regions = new Intl.DisplayNames(["en"], { type: "region" }); } catch (e) { regions = null; }
  // Windows has no flag pictures, so its browsers show the two letters instead. A flag drawn in
  // black and again in white comes out the same only where the system paints its own colours;
  // anywhere else the page switches to the flag font it serves (see .flags in the page).
  try {
    const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const drawn = (ink) => { probe.clearRect(0, 0, 24, 24); probe.fillStyle = ink; probe.textBaseline = "top"; probe.font = "16px sans-serif"; probe.fillText("\u{1F1EE}\u{1F1F3}", 0, 2); return probe.getImageData(0, 0, 24, 24).data; };
    const black = drawn("#000"), white = drawn("#fff");
    let painted = false, same = true;
    for (let i = 0; i < black.length; i += 4) { if (black[i + 3]) painted = true; if (black[i] !== white[i] || black[i + 1] !== white[i + 1] || black[i + 2] !== white[i + 2]) same = false; }
    if (!painted || !same) root.classList.add("flags");
  } catch (e) { /* no canvas: leave the system's own rendering */ }
  const flag = (cc) => (/^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : "");
  const country = (cc) => { let n = null; try { n = regions && /^[A-Z]{2}$/.test(cc) ? regions.of(cc) : null; } catch (e) { n = null; } return (flag(cc) + " " + (n || cc)).trim(); };
  // Each company keeps its colour whatever its rank; Others is grey.
  const placeName = (cc) => { try { return (regions && /^[A-Z]{2}$/.test(cc) && regions.of(cc)) || cc; } catch (e) { return cc; } };

  const COMPANIES = ["Google", "Apple", "Meta", "Amazon", "Microsoft"];
  const companyColor = (c) => (COMPANIES.includes(c) ? S[COMPANIES.indexOf(c)] : "var(--sm)");
  // Where to find the icon of an app Cloudflare names
  const APP_SITE = {
    "Facebook": "facebook.com", "Facebook Messenger": "messenger.com", "Instagram": "instagram.com", "WhatsApp": "whatsapp.com", "Amazon": "amazon.com", "YouTube": "youtube.com",
    "Google Play Store": "play.google.com", "Google Drive": "drive.google.com", "Google": "google.com", "Google Search": "google.com", "Gmail": "gmail.com", "Netflix": "netflix.com",
    "Amazon Prime Video": "primevideo.com", "Amazon Web Services": "aws.amazon.com", "GitHub": "github.com", "Google Chat": "chat.google.com", "Cloudflare Dashboard": "cloudflare.com",
    "Google Photos": "photos.google.com", "Google Gemini": "gemini.google.com", "Spotify": "spotify.com", "Telegram": "telegram.org", "LinkedIn": "linkedin.com", "X": "x.com",
    "Twitter": "x.com", "Reddit": "reddit.com", "Discord": "discord.com", "Zoom": "zoom.us", "Slack": "slack.com", "Microsoft Teams": "teams.microsoft.com", "ChatGPT": "chatgpt.com",
    "TikTok": "tiktok.com", "Snapchat": "snapchat.com",
  };
  const ICONS = {
    "Social": "M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19M10 10.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6M20 19v-1.5a3.5 3.5 0 0 0-2.5-3.3M15 4.7a3 3 0 0 1 0 5.6",
    "Messaging": "M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5z",
    "Video & music": "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM10 8.5l5.5 3.5-5.5 3.5z",
    "Shopping & food": "M6 8h12l1 12H5L6 8zM9 8V7a3 3 0 0 1 6 0v1",
    "Search & AI": "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
    "Mail & work": "M4 6h16v12H4zM4 7l8 6 8-6",
    "Developer & cloud": "M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14",
    "Ads & tracking": "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 12h.01",
    "System & updates": "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
    "Finance": "M3 7h18v11H3zM3 11h18M7 15h3",
    "News & reading": "M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4zM5 17a3 3 0 0 1 3-3h10",
    "Gaming": "M7 8h10a4 4 0 0 1 4 4v1a3 3 0 0 1-5.2 2L14.5 14h-5l-1.3 1A3 3 0 0 1 3 13v-1a4 4 0 0 1 4-4zM8 10.5v3M6.5 12h3M16 12h.01",
    "Locked": "M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3",
    "Open": "M6 11h12v9H6zM8 11V8a4 4 0 0 1 7.6-1.7",
    "Other": "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
  };

  // A site's icon, with its first letter underneath for sites that have none.
  function favicon(site, size) {
    const fav = el("span", "fav" + (size ? " " + size : ""), (site.match(/[a-z0-9]/i) || ["?"])[0]);
    const img = document.createElement("img");
    img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => img.remove());
    img.addEventListener("load", () => { fav.style.color = "transparent"; });
    img.src = "/icon/" + encodeURIComponent(site);
    fav.append(img);
    return fav;
  }
  function glyph(name) {
    const fav = el("span", "fav icon");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "i"); svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICONS[name] || ICONS.Other);
    svg.append(path); fav.append(svg);
    return fav;
  }
  // Leading cell: an icon, a name and, for some tables, a second line.
  function nameCell(td, icon, name, sub) {
    const wrap = el("span", "site"), txt = el("span", "txt");
    const first = el("span", null, name); first.title = name;
    txt.append(first);
    if (sub) txt.append(el("span", "sub", sub));
    wrap.append(icon, txt);
    td.append(wrap);
  }

  // cols: { field, cls, show } for text; { name: (row) => [icon, text, second line] } for a leading cell;
  // { bar: (row) => [[value, colour], …] } for a bar measured against the biggest row; { node: (row) => element }.
  function table(id, rows, cols, opts = {}) {
    const tbody = $(id);
    const btn = tbody.closest(".card").querySelector(".toggle");
    tbody.replaceChildren();
    tbody.classList.toggle("anim", !opts.still && firstPlay(id));
    if (!rows.length) {
      const tr = el("tr"), td = el("td", "empty", opts.empty || "Nothing in this period.");
      td.colSpan = cols.length;
      tr.append(td); tbody.append(tr);
      if (btn) btn.hidden = true;
      return;
    }
    const max = d3.max(rows, (r) => Number(r.queries)) || 1;
    rows.forEach((r, i) => {
      const tr = el("tr");
      tr.style.setProperty("--i", String(Math.min(i, 14)));
      if (opts.limit && i >= opts.limit) tr.className = "more";
      cols.forEach((c) => {
        const td = el("td", c.cls);
        if (c.bar) {
          const parts = c.bar(r).filter(([v]) => v > 0);
          const bar = el("div", "bar");
          bar.style.width = Math.max(1, (d3.sum(parts, (p) => p[0]) / max) * 100) + "%";
          parts.forEach(([v, color]) => { const seg = el("i"); seg.style.flex = v + " 1 0"; seg.style.background = color; bar.append(seg); });
          td.append(bar);
        } else if (c.name) nameCell(td, ...c.name(r));
        else if (c.node) td.append(c.node(r));
        else td.textContent = c.show ? c.show(r[c.field], r) : String(r[c.field] ?? "");
        tr.append(td);
      });
      if (opts.tip) hover(tr, () => opts.tip(r));
      tbody.append(tr);
    });
    if (btn) btn.hidden = !(opts.limit && rows.length > opts.limit);
  }
  const one = (color) => (r) => [[r.queries, color]];
  const split = (r) => [[r.queries - r.blocked, ALLOWED], [r.blocked, BLOCKED]];
  const splitTip = (name) => (r) => [name(r), [
    { color: ALLOWED, label: "Allowed", value: fmt(r.queries - r.blocked) },
    { color: BLOCKED, label: "Blocked", value: fmt(r.blocked) + " (" + pct(r.queries ? (r.blocked / r.queries) * 100 : 0) + ")" },
  ]];
  function tag(text, color) {
    const t = el("span", "tag");
    if (color) { const dot = el("i", "dot"); dot.style.background = color; t.append(dot); }
    t.append(el("span", null, text));
    return t;
  }

  // One whole split into its parts, each company in its own colour, with shares printed where they fit.
  function drawSplit(rows) {
    const box = $("gafam-split");
    box.replaceChildren();
    box.classList.toggle("anim", firstPlay("gafam-split"));
    const order = COMPANIES.concat("Others").map((c) => rows.find((r) => r.company === c)).filter((r) => r && r.queries > 0);
    box.setAttribute("aria-label", "Share of queries by company: " + order.map((r) => r.company + " " + pct(r.share_pct)).join(", "));
    order.forEach((r, i) => {
      const seg = el("i", r.company === "Amazon" ? "dark" : "");
      seg.style.flex = r.queries + " 1 0";
      seg.style.background = companyColor(r.company);
      seg.style.setProperty("--i", String(i));
      seg.dataset.label = Math.round(r.share_pct) + "%";
      hover(seg, () => [r.company, [{ label: "Queries", value: fmt(r.queries) }, { label: "Share", value: pct(r.share_pct) }]]);
      box.append(seg);
    });
    requestAnimationFrame(() => box.querySelectorAll("i").forEach((seg) => { seg.textContent = seg.clientWidth >= 48 ? seg.dataset.label : ""; }));
  }

  // ------------------------------------------------------------------ world map

  // The map behind the headline number: where lookups lead, country to country. The dots and the
  // country positions come from /geo.js as fractions of the map, so drawing is plain scaling.
  // Lines are curves on the flat map, not real great circles.
  const GEO = window.GEO && window.GEO.at ? window.GEO : null;
  const TAU = Math.PI * 2, BLEED = 12;   // BLEED: how far the canvas reaches past the card (see .backdrop)
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const smooth = (u) => u * u * (3 - 2 * u);
  const spring = (u) => 1 + 2.70158 * (u - 1) ** 3 + 1.70158 * (u - 1) ** 2;
  const scatter = (n) => { const v = Math.sin(n * 127.1) * 43758.5453; return v - Math.floor(v); };
  const tint = (hex, a) => { const n = parseInt(hex.slice(1), 16) || 0; return `rgba(${n >> 16 & 255}, ${n >> 8 & 255}, ${n & 255}, ${a})`; };
  const world = { canvas: $("world-hero"), ctx: null, bits: null, ink: null, arcs: [], nodes: [], spots: [], paths: [], dots: [], hot: null, raf: 0, last: 0, seen: false, born: -1e9, busiest: 1, reach: 1 };

  // A soft round light, drawn once per colour and stamped wherever something glows.
  function halo(hex) {
    const c = document.createElement("canvas"), g = c.getContext("2d");
    c.width = c.height = 64;
    const fill = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    fill.addColorStop(0, tint(hex, 0.95)); fill.addColorStop(0.22, tint(hex, 0.42)); fill.addColorStop(0.55, tint(hex, 0.1)); fill.addColorStop(1, tint(hex, 0));
    g.fillStyle = fill; g.fillRect(0, 0, 64, 64);
    return c;
  }
  function readInk() {
    const css = getComputedStyle(root), v = (name) => css.getPropertyValue(name).trim();
    world.ink = { fg: v("--fg"), allowed: v("--s1"), blocked: v("--s2"), dark: css.colorScheme.includes("dark") };
    world.ink.light = halo(world.ink.allowed);
    world.ink.ember = halo(world.ink.blocked);
  }
  // Routes and countries from the data. Countries the map has no position for are left off it.
  function plotRoutes(d) {
    const nodes = new Map();
    const node = (cc) => { if (!nodes.has(cc)) nodes.set(cc, { cc, at: GEO.at[cc], got: 0, local: 0, abroad: 0, blocked: 0, from: [] }); return nodes.get(cc); };
    const arcs = [];
    for (const r of d.routes || []) {
      if (!GEO.at[r.from] || !GEO.at[r.to] || !(r.queries > 0)) continue;
      const a = node(r.from), b = node(r.to);
      b.got += r.queries;
      b.from.push(r);
      if (r.from === r.to) a.local += r.queries; else { a.abroad += r.queries; arcs.push({ from: a, to: b, queries: r.queries }); }
    }
    for (const s of d.stopped || []) if (GEO.at[s.country] && s.queries > 0) node(s.country).blocked += s.queries;
    const top = d3.max(arcs, (a) => a.queries) || 1;
    arcs.forEach((a, i) => { a.w = Math.sqrt(a.queries / top); a.phase = (i * 0.618) % 1; });
    world.arcs = arcs.slice(0, 28);
    world.nodes = [...nodes.values()];
    world.nodes.forEach((n) => { n.home = n.local + n.abroad + n.blocked > 0; });
    world.busiest = d3.max(world.nodes, (n) => n.got) || 1;
    world.reach = d3.max(world.nodes, (n) => Math.max(n.local, n.blocked)) || 1;
    if (firstPlay("map")) world.born = performance.now() / 1000;      // lines draw themselves in, once per range
  }
  // Fits the map to the card: the countries that carry nearly all the traffic are spread over
  // the room the card has, which is all of it less the ring when the ring sits beside the words.
  function lay() {
    const m = world, w = m.canvas.offsetWidth, h = m.canvas.offsetHeight;
    if (!w || !h || !m.ink) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    Object.assign(m, { w, h, dpr });
    m.canvas.width = Math.round(w * dpr); m.canvas.height = Math.round(h * dpr);
    const ring = $("meter").parentElement, beside = ring.offsetTop < h * 0.4;
    const room = { x0: w * 0.07, x1: beside ? ring.offsetLeft + BLEED - 22 : w * 0.93, y0: h * 0.17, y1: h * 0.83 };

    const ranked = m.nodes.slice().sort((a, b) => b.home - a.home || b.got - a.got), all = d3.sum(m.nodes, (n) => n.got);
    let run = 0;
    const main = ranked.filter((n) => { const keep = n.home || run < all * 0.97; run += n.got; return keep; });
    const xs = main.length ? main.map((n) => n.at[0] / 1000) : [0.08, 0.92], ys = main.length ? main.map((n) => n.at[1] / 1000) : [0.12, 0.8];
    const bx = d3.extent(xs), by = d3.extent(ys), bw = Math.max(bx[1] - bx[0], 0.2), bh = Math.max(by[1] - by[0], 0.2);
    m.mw = clamp(Math.min((room.x1 - room.x0) / bw, (room.y1 - room.y0) / bh * GEO.ratio), w * 0.85, w * 2.2);
    m.mh = m.mw / GEO.ratio;
    m.ox = (room.x0 + room.x1) / 2 - (bx[0] + bx[1]) / 2 * m.mw;
    m.oy = (room.y0 + room.y1) / 2 - (by[0] + by[1]) / 2 * m.mh;
    m.unit = clamp(m.mw / 1000, 0.62, 1.2);
    const spot = (at) => [m.ox + at[0] / 1000 * m.mw, m.oy + at[1] / 1000 * m.mh];
    const home = ranked[0] && ranked[0].home ? spot(ranked[0].at) : null;

    // the land, drawn once and reused every frame; each dot also remembers how far it is from home
    const layer = m.layer || (m.layer = document.createElement("canvas"));
    layer.width = m.canvas.width; layer.height = m.canvas.height;
    const g = layer.getContext("2d"), gap = m.mw / (GEO.cols + 0.5), skip = gap < 4.2 ? 2 : 1;
    m.dot = clamp(gap * skip * 0.17, 0.7, 1.8);
    m.dots = [];
    m.far = 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = m.ink.fg;
    g.globalAlpha = m.ink.dark ? 0.2 : 0.24;
    g.beginPath();
    for (let r = 0; r < GEO.rows; r += skip) for (let c = 0; c < GEO.cols; c += skip) {
      const bit = r * GEO.cols + c;
      if (!(m.bits[bit >> 3] >> (bit & 7) & 1)) continue;
      const x = m.ox + (c + 0.5 + ((r / skip) % 2) * skip / 2) * gap, y = m.oy + (r + 0.5) / GEO.rows * m.mh;
      if (x < -2 || x > w + 2 || y < -2 || y > h + 2) continue;
      g.moveTo(x + m.dot, y); g.arc(x, y, m.dot, 0, TAU);
      const away = home ? Math.hypot(x - home[0], y - home[1]) : 0;
      m.dots.push(x, y, away);
      if (away > m.far) m.far = away;
    }
    g.fill();

    const order = new Map(m.arcs.map((a, i) => [a.to.cc, i]).reverse());
    m.spots = m.nodes.map((n) => { const [x, y] = spot(n.at); return { n, x, y, r: (n.got ? 2.2 + 4.6 * Math.sqrt(n.got / m.busiest) : 3) * m.unit, wait: n.home ? 0 : 0.95 + (order.get(n.cc) || 0) * 0.05 }; });
    const size = new Map(m.spots.map((s) => [s.n.cc, s.r]));
    // each line bows towards the top of the map, more the further it goes, and fades as it travels
    m.paths = m.arcs.map((a) => {
      const [x0, y0] = spot(a.from.at), [x1, y1] = spot(a.to.at), len = Math.hypot(x1 - x0, y1 - y0) || 1;
      let nx = (y1 - y0) / len, ny = -(x1 - x0) / len;
      if (ny > 0 || (ny === 0 && nx > 0)) { nx = -nx; ny = -ny; }
      const lift = Math.min(len * 0.3, m.mh * 0.3);
      const line = m.ctx.createLinearGradient(x0, y0, x1, y1), bright = m.ctx.createLinearGradient(x0, y0, x1, y1);
      line.addColorStop(0, tint(m.ink.allowed, 0.3 + 0.4 * a.w)); line.addColorStop(1, tint(m.ink.allowed, 0.1 + 0.22 * a.w));
      bright.addColorStop(0, tint(m.ink.allowed, 1)); bright.addColorStop(1, tint(m.ink.allowed, 0.75));
      return { a, x0, y0, x1, y1, len, cx: (x0 + x1) / 2 + nx * lift, cy: (y0 + y1) / 2 + ny * lift, line, bright, end: size.get(a.to.cc) || 3 };
    });
  }
  function drawMap(t) {
    const m = world, x = m.ctx, ink = m.ink, still = !motion(), hot = m.hot;
    if (!m.layer) return;
    const age = still ? 99 : t - m.born;
    const circle = (cx, cy, r) => { x.beginPath(); x.arc(cx, cy, Math.max(0.1, r), 0, TAU); };
    const shine = (image, cx, cy, r, a) => { if (a > 0.01) { x.globalAlpha = Math.min(1, a); x.drawImage(image, cx - r, cy - r, r * 2, r * 2); } };
    const along = (p, u) => { const q = 1 - u; return [q * q * p.x0 + 2 * q * u * p.cx + u * u * p.x1, q * q * p.y0 + 2 * q * u * p.cy + u * u * p.y1]; };
    const joins = (p) => p.a.from.cc === hot || p.a.to.cc === hot;
    x.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
    x.globalCompositeOperation = "source-over";
    x.clearRect(0, 0, m.w, m.h);
    x.globalAlpha = 1;
    x.drawImage(m.layer, 0, 0, m.w, m.h);
    // on a dark card, lights add up where they cross
    const lights = ink.dark ? "lighter" : "source-over";

    // a wave of light spreads over the land from the home country, like a ripple on water
    if (!still && m.far > 1) {
      const u = (t % 7) / 7, front = u * (m.far + 90) - 40, band = 64 * m.unit;
      x.globalCompositeOperation = lights;
      x.fillStyle = ink.allowed;
      for (let i = 0; i < m.dots.length; i += 3) {
        const off = Math.abs(m.dots[i + 2] - front);
        if (off > band) continue;
        x.globalAlpha = (1 - off / band) ** 2 * 0.6 * (1 - u) ** 0.6;
        circle(m.dots[i], m.dots[i + 1], m.dot * (1.2 + 0.5 * (1 - off / band))); x.fill();
      }
    }

    x.globalCompositeOperation = lights;
    x.lineCap = "round";
    m.paths.forEach((p, i) => {
      const grown = smooth(clamp((age - 0.2 - i * 0.05) / 1.1, 0, 1));
      if (!grown) return;
      x.globalAlpha = hot ? (joins(p) ? 1 : 0.22) : 1;
      x.strokeStyle = hot && joins(p) ? p.bright : p.line;
      x.lineWidth = (0.9 + 1.7 * p.a.w) * m.unit;
      const [ex, ey] = along(p, grown);
      x.beginPath(); x.moveTo(p.x0, p.y0);
      x.quadraticCurveTo(p.x0 + (p.cx - p.x0) * grown, p.y0 + (p.cy - p.y0) * grown, ex, ey);
      x.stroke();
    });
    // comets along each line: they ease out of the home country, stretch in mid-flight and land
    // with a small ring. Busier routes carry more of them.
    const flying = clamp((age - 1.1) / 0.8, 0, 1);
    if (!still && flying) for (const p of m.paths) {
      if (hot && !joins(p)) continue;
      const count = 1 + Math.round(2 * p.a.w), period = 2.8 + p.len / m.mw * 5, size = (1.5 + 1.2 * p.a.w) * m.unit;
      for (let j = 0; j < count; j++) {
        const u = (t / period + p.a.phase + j / count) % 1, v = smooth(u), speed = 6 * u * (1 - u);
        const fade = Math.min(1, u / 0.08, (1 - u) / 0.04) * flying;
        x.fillStyle = ink.allowed;
        for (let k = 14; k >= 1; k--) {
          const back = v - k * 0.0085 * (0.25 + speed);
          if (back <= 0) continue;
          const [qx, qy] = along(p, back);
          x.globalAlpha = fade * (1 - k / 15) ** 2 * 0.8;
          circle(qx, qy, size * (1 - k / 18)); x.fill();
        }
        const [px, py] = along(p, v);
        shine(ink.light, px, py, size * 4.6, fade * 0.95);
        x.fillStyle = ink.dark ? "#fff" : ink.allowed; x.globalAlpha = fade; circle(px, py, size * (ink.dark ? 0.6 : 0.95)); x.fill();
        if (u > 0.88) {
          const k = (u - 0.88) / 0.12;
          x.strokeStyle = ink.allowed; x.lineWidth = 1.3 * m.unit; x.globalAlpha = (1 - k) ** 1.5 * 0.8 * flying;
          circle(p.x1, p.y1, p.end + (2 + 13 * k) * m.unit); x.stroke();
        }
      }
    }

    for (const s of m.spots) {
      const n = s.n, pop = still ? 1 : spring(clamp((age - s.wait) / 0.55, 0, 1));
      if (pop <= 0) continue;
      const dim = hot && hot !== n.cc && !m.paths.some((p) => (p.a.from.cc === hot && p.a.to === n) || (p.a.to.cc === hot && p.a.from === n)) ? 0.3 : 1;
      const r = s.r * pop;
      if (n.home) {
        const beat = still ? 0.5 : 0.5 + 0.5 * Math.sin(t * 1.9);
        x.globalCompositeOperation = lights;
        shine(ink.light, s.x, s.y, r * 3.4 + (6 + 5 * beat) * m.unit, (0.55 + 0.35 * beat) * dim);
        // lookups answered inside the country: solid rings that spread and fade
        if (n.local) {
          const far = r + (10 + 18 * Math.sqrt(n.local / m.reach)) * m.unit;
          x.strokeStyle = ink.allowed; x.lineWidth = 1.5 * m.unit;
          for (const shift of still ? [0.55] : [0, 0.5]) {
            const u = still ? shift : (t / 3.4 + shift) % 1;
            x.globalAlpha = (still ? 0.5 : (1 - u) ** 1.5 * 0.8) * dim;
            circle(s.x, s.y, r + (far - r) * u); x.stroke();
          }
        }
        // blocked lookups never leave: sparks fly out, hit a turning dashed ring and die there
        if (n.blocked) {
          const edge = r + (8 + 7 * Math.sqrt(n.blocked / m.reach)) * m.unit;
          x.globalCompositeOperation = "source-over";
          x.strokeStyle = ink.blocked; x.lineWidth = 1.8 * m.unit; x.globalAlpha = 0.9 * dim;
          x.setLineDash([3.2 * m.unit, 3.6 * m.unit]); x.lineDashOffset = still ? 0 : -t * 7 * m.unit;
          circle(s.x, s.y, edge); x.stroke();
          x.setLineDash([]);
          x.globalCompositeOperation = lights;
          const sparks = still ? 0 : clamp(Math.round(4 * n.blocked / (n.blocked + n.local + n.abroad)), 1, 3);
          for (let j = 0; j < sparks; j++) {
            const beatNo = t / 1.5 + j / sparks, u = beatNo % 1, angle = scatter(Math.floor(beatNo) * 3 + j) * TAU;
            const out = r + (edge - r) * smooth(Math.min(1, u / 0.6)), sx = s.x + Math.cos(angle) * out, sy = s.y + Math.sin(angle) * out;
            if (u < 0.6) { x.fillStyle = ink.blocked; x.globalAlpha = dim; circle(sx, sy, 1.5 * m.unit); x.fill(); }
            else {
              const k = (u - 0.6) / 0.4;
              shine(ink.ember, sx, sy, (5 + 9 * k) * m.unit, (1 - k) * dim);
              x.strokeStyle = ink.blocked; x.lineWidth = 2.6 * m.unit; x.globalAlpha = (1 - k) * dim;
              x.beginPath(); x.arc(s.x, s.y, edge, angle - 0.35 - 0.3 * k, angle + 0.35 + 0.3 * k); x.stroke();
            }
          }
        }
      } else {
        x.globalCompositeOperation = lights;
        shine(ink.light, s.x, s.y, r * 2.6 + 3 * m.unit, 0.45 * dim);
      }
      x.globalCompositeOperation = "source-over";
      x.globalAlpha = dim;
      x.fillStyle = ink.allowed; circle(s.x, s.y, r); x.fill();
      if (n.home) { x.fillStyle = "#fff"; circle(s.x, s.y, Math.max(1.2, r * 0.4)); x.fill(); }
      if (hot === n.cc) { x.strokeStyle = ink.fg; x.lineWidth = 1.5; x.globalAlpha = 0.9; circle(s.x, s.y, r + 4.5); x.stroke(); }
    }
    x.globalAlpha = 1;
    x.globalCompositeOperation = "source-over";
  }
  // About 30 pictures a second. It stops while the tab is hidden or the card is off screen, and
  // draws a single still picture when motion is turned off.
  function frame(now) {
    world.raf = 0;
    if (document.hidden || !world.seen) return;
    if (now - world.last >= 32) { world.last = now; drawMap(now / 1000); }
    if (motion()) world.raf = requestAnimationFrame(frame);
  }
  function wake() { world.last = 0; if (GEO && !world.raf) world.raf = requestAnimationFrame(frame); }
  function relay() { if (!GEO) return; readInk(); lay(); wake(); }
  function mapTip(n) {
    const rows = [];
    if (n.got) rows.push({ label: "Lookups that led here", value: fmt(n.got), color: ALLOWED });
    if (n.home) {
      if (n.local) rows.push({ label: "Answered in this country", value: fmt(n.local) });
      if (n.abroad) rows.push({ label: "Answered abroad", value: fmt(n.abroad) });
      rows.push({ label: "Blocked", value: fmt(n.blocked), color: BLOCKED });
    } else n.from.slice(0, 3).forEach((r) => rows.push({ label: "From " + placeName(r.from), value: fmt(r.queries) }));
    return [country(n.cc), rows];
  }
  if (GEO) {
    const hero = world.canvas.parentElement;
    world.ctx = world.canvas.getContext("2d");
    world.bits = Uint8Array.from(atob(GEO.land), (c) => c.charCodeAt(0));
    readInk();
    new ResizeObserver(() => { lay(); wake(); }).observe(world.canvas);
    if ("IntersectionObserver" in window) new IntersectionObserver((entries) => { world.seen = entries[0].isIntersecting; if (world.seen) wake(); }, { rootMargin: "60px" }).observe(hero);
    else world.seen = true;
    // The canvas sits behind the words, so the card listens for the pointer: a country near it
    // shows its numbers, and the map leans a little towards the mouse.
    const calm = () => { hero.style.cursor = ""; if (world.hot) { world.hot = null; wake(); } };
    const point = (event) => {
      const box = world.canvas.getBoundingClientRect(), scale = world.w / (box.width || 1), px = (event.clientX - box.left) * scale, py = (event.clientY - box.top) * scale;
      let best = null, near = 18;
      for (const s of world.spots) { const dist = Math.hypot(s.x - px, s.y - py) - s.r; if (dist < near) { near = dist; best = s; } }
      if (best) showTip(event, ...mapTip(best.n)); else hideTip();
      hero.style.cursor = best ? "pointer" : "";
      if ((best ? best.n.cc : null) !== world.hot) { world.hot = best ? best.n.cc : null; wake(); }
      if (event.pointerType === "mouse" && motion()) {
        world.canvas.style.setProperty("--tx", ((event.clientX - box.left) / box.width - 0.5) * -BLEED + "px");
        world.canvas.style.setProperty("--ty", ((event.clientY - box.top) / box.height - 0.5) * -BLEED + "px");
      }
    };
    hero.addEventListener("pointermove", point);
    hero.addEventListener("pointerdown", point);
    hero.addEventListener("pointerleave", (event) => {
      world.canvas.style.removeProperty("--tx"); world.canvas.style.removeProperty("--ty");
      if (event.pointerType !== "touch") { hideTip(); calm(); }
    });
    document.addEventListener("pointerdown", calm, true);
    addEventListener("scroll", calm, { passive: true });
    document.addEventListener("visibilitychange", wake);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", relay);
    window.matchMedia("(prefers-reduced-motion: no-preference)").addEventListener("change", wake);
  }

  // ------------------------------------------------------------------ tab icon

  // The icon in the browser tab is a small gauge: the orange part of the ring is the share of
  // queries blocked, and a dot steps round it once a second like a clock hand. It turns smoothly
  // while numbers load and for a moment after. Browsers that ignore a changing icon keep the
  // still one from the page.
  const tab = { link: document.querySelector('link[rel="icon"]'), canvas: document.createElement("canvas"), timer: 0, until: 0, from: 0 };
  tab.canvas.width = tab.canvas.height = 64;
  function drawIcon() {
    const x = tab.canvas.getContext("2d"), now = performance.now(), t = now / 1000;
    if (!x || !tab.link) return;
    const share = state.data ? num(state.data.summary.blocked_pct) : null;
    const grown = clamp((now - tab.from) / 900, 0, 1), eased = 1 - (1 - grown) ** 3;
    x.clearRect(0, 0, 64, 64);
    x.lineWidth = 9; x.lineCap = "round";
    x.strokeStyle = "#338ced"; x.beginPath(); x.arc(32, 32, 25, 0, TAU); x.stroke();
    const waiting = state.loading || share == null;
    const start = -Math.PI / 2 + (waiting ? t * 5 : 0), sweep = waiting ? TAU * 0.22 : TAU * clamp(share, 2, 98) / 100 * eased;
    x.strokeStyle = "#f47230"; x.beginPath(); x.arc(32, 32, 25, start, start + Math.max(0.01, sweep)); x.stroke();
    const fill = x.createLinearGradient(21, 21, 43, 43);
    fill.addColorStop(0, "#7c5cff"); fill.addColorStop(1, "#22c7ee");
    x.fillStyle = fill; x.beginPath(); x.arc(32, 32, 11 + (waiting ? Math.sin(t * 6) : 0), 0, TAU); x.fill();
    if (motion()) {
      const turn = (now < tab.until ? t / 1.6 : Math.floor(t) / 24) * TAU - Math.PI / 2;
      x.fillStyle = "#fff"; x.strokeStyle = "#101632"; x.lineWidth = 3;
      x.beginPath(); x.arc(32 + 25 * Math.cos(turn), 32 + 25 * Math.sin(turn), 6, 0, TAU); x.fill(); x.stroke();
    }
    try { tab.link.href = tab.canvas.toDataURL("image/png"); } catch (e) { /* the still icon stays */ }
  }
  // Smooth for a few seconds (while loading, and when new numbers land), then back to one step a second.
  function playIcon(ms) {
    tab.until = performance.now() + ms;
    if (tab.timer || !motion()) { drawIcon(); return; }
    tab.timer = setInterval(() => {
      drawIcon();
      if (performance.now() > tab.until && !state.loading) { clearInterval(tab.timer); tab.timer = 0; }
    }, 100);
  }

  // ------------------------------------------------------------------ render

  function render() {
    const d = state.data, s = d.summary;
    countTo($("hero-total"), num(s.queries), whole);
    countTo($("lede-blocked"), num(s.blocked), whole);
    countTo($("meter-pct"), num(s.blocked_pct), pct);
    countTo($("k-blocked"), num(s.blocked), whole);
    countTo($("k-qchg"), d.compared ? num(s.queries_change_pct) : null, signed);
    countTo($("k-sites"), num(d.unique && d.unique.sites), (v) => whole(v) + (d.unique.at_least ? "+" : ""));
    countTo($("k-enc"), num(d.encrypted_pct), pct);
    $("k-blocked-sub").textContent = pct(s.blocked_pct) + " of all queries" + (d.compared && num(s.prev_blocked_pct) != null ? ", against " + pct(s.prev_blocked_pct) + " in the " + windowText(true) : "");
    $("k-qchg-sub").textContent = !d.compared ? "Cloudflare keeps 31 days of logs, so there's nothing earlier to compare 30 days with"
      : num(s.prev_queries) ? fmt(s.prev_queries) + " queries in the " + windowText(true) : "No queries in the " + windowText(true);
    $("k-sites-sub").textContent = d.unique ? fmt(d.unique.names) + (d.unique.at_least ? "+" : "") + " different names looked up" : "";
    $("k-enc-bar").style.width = (num(d.encrypted_pct) || 0) + "%";
    $("k-sites-icons").replaceChildren(...d.root_domains.slice(0, 7).map((r) => { const f = favicon(r.root); f.title = r.root; return f; }));
    $("lede-top").textContent = d.top_blocked.length ? d.top_blocked[0].domain : "nothing";
    const share = num(s.blocked_pct);
    $("meter-val").style.strokeDasharray = (share == null ? 0 : Math.min(100, share)) + " 100";
    $("meter").setAttribute("aria-label", share == null ? "Share of queries blocked" : share + "% of queries blocked");

    drawCharts(true);
    const c = clock();
    drawHeat(c);
    drawFacts(c);
    drawRecent();

    const tf = tfFull();
    table("t-timeline", d.timeline, [{ field: "time", show: (v) => tf(new Date(v)) }, { field: "allowed", cls: "num", show: fmt }, { field: "blocked", cls: "num", show: fmt }, { field: "blocked_pct", cls: "num", show: pct }], { still: true });
    table("t-allowed", d.top_allowed, [{ cls: "name", name: (r) => [favicon(rootOf(r.domain)), r.domain] }, { bar: one(ALLOWED), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }], { limit: 10 });
    table("t-blocked", d.top_blocked, [{ cls: "name", name: (r) => [favicon(rootOf(r.domain)), r.domain] }, { bar: one(BLOCKED), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }], { limit: 10, empty: "Nothing was blocked in this period." });
    table("t-roots", d.root_domains, [{ cls: "name", name: (r) => [favicon(r.root), r.root] }, { bar: split, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "blocked", cls: "num", show: fmt }], { limit: 10, tip: splitTip((r) => r.root) });
    table("t-categories", d.categories || [], [{ cls: "name", name: (r) => [glyph(r.category), r.category, r.sites.join(", ")] }, { bar: split, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }], { tip: splitTip((r) => r.category) });
    table("t-apps", d.apps || [], [{ cls: "name", name: (r) => [APP_SITE[r.app] ? favicon(APP_SITE[r.app]) : el("span", "fav", r.app.slice(0, 1)), r.app] }, { bar: split, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }],
      { limit: 8, tip: splitTip((r) => r.app), empty: "Cloudflare recognised no app in this period." });
    const companies = d.gafam.slice().sort((a, b) => (a.company === "Others") - (b.company === "Others") || b.queries - a.queries);
    table("t-gafam", companies, [{ cls: "name", node: (r) => tag(r.company, companyColor(r.company)) }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }]);
    drawSplit(d.gafam);
    table("t-devices", d.devices, [{ cls: "name", name: (r) => [el("span", "fav", r.device.slice(0, 1)), r.device, r.protocol] }, { bar: split, cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "blocked_pct", cls: "num", show: pct }], { tip: splitTip((r) => r.device) });
    table("t-reasons", d.reasons, [{ field: "rule", cls: "name" }, { node: (r) => tag(r.action, r.action === "Blocked" ? BLOCKED : ALLOWED) }, { field: "queries", cls: "num", show: fmt }], { empty: "No rule acted in this period." });
    table("t-protocols", d.protocols, [{ cls: "name", name: (r) => [glyph(r.encrypted ? "Locked" : "Open"), r.protocol, r.encrypted ? "Encrypted" : "Not encrypted"] }, { bar: one(ALLOWED), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }]);
    table("t-hosted", d.hosted_in || [], [{ field: "country", cls: "name", show: country }, { bar: one(ALLOWED), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }], { limit: 6 });
    if (GEO) { plotRoutes(d); lay(); wake(); }
    tab.from = performance.now();
    playIcon(3000);
    table("t-countries", d.countries, [{ field: "country", cls: "name", show: country }, { bar: one(ALLOWED), cls: "barcell" }, { field: "queries", cls: "num", show: fmt }, { field: "share_pct", cls: "num", show: pct }]);
  }

  // Redraw what depends on width when it changes (no entry motion then).
  let lastWidth = 0, resizeTimer = 0;
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w === lastWidth) return;
    lastWidth = w;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      syncControls();
      setSection(section);
      if (state.data) { drawCharts(false); drawSplit(state.data.gafam); }
    }, 120);
  }).observe($("timeline"));

  syncControls();
  setSection(section);
  load(false);
})();
