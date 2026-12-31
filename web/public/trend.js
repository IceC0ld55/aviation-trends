// Trend pop-up of the METAR tab: today's reports as a line, the TAF as a dotted line after it, and for saved airports
// the past seven days. Opened by the cards at the top of the tab. Loaded after saved.js; metar.js calls trReportsChanged().

const TR_HOUR = 3600000, TR_DAY = 24 * TR_HOUR;
const TR_COLORS = ["#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"];      // yesterday first; this order is colour-blind safe
const TR_GAP = 3 * TR_HOUR;                          // no line across a longer gap between reports
const TR_AHEAD = 12 * TR_HOUR;                       // at least this much of the forecast is shown, also in the evening
const TR_HIDDEN_KEY = "aviation.trendhidden.v1", TR_WEEK_KEY = "aviation.trendweek.v2", TR_UNIT_KEY = "aviation.trendunit.v1";
const TR_NONE = Infinity;                            // "no ceiling": drawn above the highest value

let trHidden = loadStored(TR_HIDDEN_KEY, []);        // switched off in the legend: 1 = yesterday ... 7
if (!Array.isArray(trHidden)) trHidden = [];
let trWeek = loadStored(TR_WEEK_KEY, 0) === 1;       // the past seven days, off until asked for
let trUnit = loadStored(TR_UNIT_KEY, "hPa");         // of the pressure graphs, see TR_UNITS
let trend = null;                                    // {kind, icao, name, taf, tafNote, history, histNote, plot} while the pop-up is open

// ---------- What each graph shows ----------
const TR_UNITS = {
  hPa: { of: (hpa) => Math.round(hpa), text: (v) => `${v} hPa`, span: 10 },
  inHg: { of: (hpa) => hpa / 33.8639, text: (v) => `${v.toFixed(2)} inHg`, span: 0.3 },
};
if (!TR_UNITS[trUnit]) trUnit = "hPa";

// A pressure graph in the chosen unit. hpa: the pressure of a report
const trPressure = (name, title, hpa) => ({
  name, title, taf: "A TAF does not forecast pressure.",
  get span() { return TR_UNITS[trUnit].span; },
  value: (r) => { const p = hpa(r); return p == null ? null : TR_UNITS[trUnit].of(p); },
  text: (r) => TR_UNITS[trUnit].text(TR_UNITS[trUnit].of(hpa(r))),
  label: (v) => TR_UNITS[trUnit].text(v),
});

// value: number to draw, null = not reported. text: the same in words. A TAF hour has the same fields as a report.
// taf: why there is no forecast. Scale: min and max are fixed ends, low is a highest lower end, span the least height
const TRENDS = {
  wind: {
    title: "Average Wind Speed", min: 0, span: 10, unit: " kt", forecast: true,
    value: (r) => (r.wind && r.wind.speed_kt != null ? r.wind.speed_kt : null),
    text: (r) => (r.wind.calm ? "Calm" : `${r.wind.speed_kt} kt · ${r.wind.variable ? "variable" : fmtDeg(r.wind.dir)}`),
  },
  visibility: {
    title: "Visibility", min: 0, max: 10, forecast: true,
    value: (r) => (r.visibility_m == null ? null : Math.min(10, r.visibility_m / 1000)),
    text: (r) => mtVis(r), label: (v) => (v === 10 ? "10 km+" : `${v} km`),
  },
  ceiling: {
    title: "Ceiling", min: 0, span: 2000, cap: 10000, unit: " ft", forecast: true,
    // A broken or overcast layer without a height is a ceiling, but nobody knows where
    value: (r) => (r.ceiling_ft != null ? r.ceiling_ft : (r.clouds || []).some((c) => /BKN|OVC/.test(c.cover)) ? null : TR_NONE),
    text: (r) => (r.ceiling_ft != null ? `${fmtNum(r.ceiling_ft)} ft` : "No ceiling"),
  },
  temperature: {
    title: "Temperature", name: "Temperature", span: 6, unit: " °C", taf: "This TAF gives no temperatures. Only some countries include them.",
    value: (r) => r.temp_c ?? null, text: (r) => `${r.temp_c} °C`,
  },
  dewpoint: {
    title: "Dew Point", name: "Dew Point", span: 6, unit: " °C", taf: "A TAF does not forecast the dew point.",
    value: (r) => r.dewpoint_c ?? null, text: (r) => `${r.dewpoint_c} °C`,
  },
  humidity: {
    title: "Humidity", name: "Humidity", low: 60, max: 100, unit: " %", taf: "A TAF does not forecast humidity.",
    value: (r) => (r.temp_c == null || r.dewpoint_c == null ? null : Math.round(mtRH(r.temp_c, r.dewpoint_c))),
    text: (r) => `${Math.round(mtRH(r.temp_c, r.dewpoint_c))} %`,
  },
  qnh: trPressure("QNH", "Pressure (QNH)", (r) => r.qnh_hpa),
  qfe: trPressure("QFE", "Pressure (QFE)", (r) => (mtAtmos(r) || {}).qfe),      // needs the airfield elevation
};
// Graphs that share a pop-up: the title is a drop-down
const TR_GROUPS = [["temperature", "dewpoint", "humidity"], ["qnh", "qfe"]];

// ---------- Times ----------
// All times are local at the airport
const trOffset = () => (mtTz() ? mtTz().offset_minutes * 60000 : 0);
const trClock = (ms) => new Date(ms + trOffset()).toISOString().slice(11, 16);
const trMidnight = () => Math.floor((Date.now() + trOffset()) / TR_DAY) * TR_DAY - trOffset();
// parts: 3 = "Sat 26 Dec", 2 = "Sat 26", 1 = "Sat"
function trDayName(ago, parts = 3) {
  const d = new Date(trMidnight() + trOffset() - ago * TR_DAY);
  return [["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()], d.getUTCDate(), MONTHS[d.getUTCMonth()]].slice(0, parts).join(" ");
}

// ---------- Data ----------
// Reports as points {t, v, r}, oldest first
function trPoints(reports, def, from, to, shift = 0) {
  return reports.map((r) => ({ t: r.obs_epoch * 1000 + shift, v: def.value(r), r }))
    .filter((p) => p.v != null && p.t >= from && p.t < to).sort((a, b) => a.t - b.t);
}

// The forecast after the last report: its prevailing conditions, without TEMPO and PROB groups
function trForecast(def, last) {
  const taf = trend.taf, after = last ? last.t : Date.now(), line = [];
  if (!taf) return line;
  if (trend.kind === "temperature") {                // a TAF only has the highest and lowest temperature, and not everywhere
    (taf.temps || []).forEach((x) => { if (x.at * 1000 > after) line.push({ t: x.at * 1000, v: x.temp_c, r: { temp_c: x.temp_c }, name: `TAF ${x.kind === "max" ? "highest" : "lowest"}` }); });
  } else if (def.forecast) {
    taf.bins.forEach((b) => {
      if (last ? b.start <= after : b.end <= after) return;      // from the last report, slope to the next whole hour
      const t = Math.max(b.start, after), v = def.value(b.state);
      if (v != null) line.push({ t, v, r: b.state, name: "TAF" });
    });
    const end = taf.bins[taf.bins.length - 1];
    if (line.length) line.push({ ...line[line.length - 1], t: end.end });
  }
  if (last && line.length) line.unshift(last);
  return line;
}

// Everything to draw. Past days are moved onto today
function trSeries() {
  const def = TRENDS[trend.kind], t0 = trMidnight();
  const today = trPoints(metarState.reports, def, t0, Infinity);
  const line = trForecast(def, today[today.length - 1]);
  const days = [];
  for (let ago = 1; ago <= 7 && trend.history && trWeek; ago++) {
    const points = trPoints(trend.history, def, t0, t0 + TR_DAY, ago * TR_DAY);
    if (points.length) days.push({ ago, points, color: TR_COLORS[ago - 1], hidden: trHidden.includes(ago) });
  }
  let t1 = t0 + TR_DAY;
  if (line.length) t1 = Math.max(t1, Math.min(line[line.length - 1].t, t0 + Math.ceil((Date.now() + TR_AHEAD - t0) / (3 * TR_HOUR)) * 3 * TR_HOUR));
  return { def, t0, t1, today, line, days };
}

// The vertical scale: {ticks: [[value, label]], pos(value) from 0 (bottom) to 1 (top)}
function trScale(def, values, height) {
  const real = values.filter((v) => v !== TR_NONE).map((v) => Math.min(v, def.cap ?? v)), none = values.includes(TR_NONE);
  let lo = def.min ?? (real.length ? Math.min(...real, def.low ?? Infinity) : 0), hi = def.max ?? (real.length ? Math.max(...real) : 0);
  if (def.max == null && hi - lo < def.span) {
    if (def.min == null) lo -= (def.span - (hi - lo)) / 2;
    hi = lo + def.span;
  }
  const steps = [...(def.span < 1 ? [0.05, 0.1, 0.2, 0.5] : []), 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000], most = Math.max(3, Math.floor(height / 45));
  const step = steps.find((s) => Math.ceil(hi / s) - Math.floor(lo / s) <= most) || 5000;
  const first = Math.floor(lo / step), count = Math.ceil(hi / step) - first;
  lo = first * step;
  hi = (first + count) * step;
  const top = none ? 0.88 : 1, ticks = [];
  for (let i = 0; i <= count; i++) {
    const v = (first + i) * step;
    ticks.push([v, def.label ? def.label(v) : `${fmtNum(v)}${def.unit}${v === def.cap ? "+" : ""}`]);
  }
  if (none) ticks.push([TR_NONE, "None"]);
  return { ticks, pos: (v) => (v === TR_NONE ? 1 : ((Math.min(v, hi) - lo) / (hi - lo)) * top) };
}

// ---------- Drawing ----------
function trPlot(width) {
  const s = trSeries(), { def, t0, t1 } = s;
  const phone = width < 600, W = width, H = phone ? 270 : 360, L = 78, R = 24, T = 22, B = 26;
  const shown = s.days.filter((d) => !d.hidden);
  const inView = [...s.today, ...s.line.filter((p) => p.t <= t1), ...shown.flatMap((d) => d.points)];
  if (!inView.length) return null;
  const scale = trScale(def, inView.map((p) => p.v), H - T - B);
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R), y = (v) => H - B - scale.pos(v) * (H - T - B);
  const f = (n) => n.toFixed(1);
  const path = (points, gap) => points.map((p, i) => `${i && p.t - points[i - 1].t <= gap ? "L" : "M"}${f(x(p.t))} ${f(y(p.v))}`).join("");
  const vline = (t, cls) => `<line x1="${f(x(t))}" y1="${T}" x2="${f(x(t))}" y2="${H - B}" class="${cls}"/>`;

  let grid = scale.ticks.map(([v, label]) => `<line x1="${L}" y1="${f(y(v))}" x2="${W - R}" y2="${f(y(v))}" class="tr-grid"/>
    <text x="${L - 9}" y="${f(y(v) + 4)}" class="tr-lbl" text-anchor="end">${esc(label)}</text>`).join("");
  const every = phone ? 6 : 3;
  for (let h = 0; h * TR_HOUR <= t1 - t0; h += every) {
    const t = t0 + h * TR_HOUR;
    grid += `${h ? vline(t, h === 24 ? "tr-axis" : "tr-grid") : ""}<text x="${f(x(t))}" y="${H - 7}" class="tr-lbl" text-anchor="middle">${h === 24 && t1 - t0 === TR_DAY ? "24:00" : `${pad(h % 24)}:00`}</text>`;
  }
  if (t1 > t0 + TR_DAY) grid += `<text x="${f(x(t0 + TR_DAY) + 5)}" y="${T - 8}" class="tr-lbl">${esc(trDayName(-1))}</text>`;
  const now = Date.now(), last = s.today[s.today.length - 1];
  const svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" tabindex="0" role="img" aria-label="${esc(def.title)} today. Use the left and right arrow keys to read the values.">
    <defs><clipPath id="tr-clip"><rect x="${L}" y="${T - 6}" width="${W - L - R}" height="${H - T - B + 12}"/></clipPath></defs>
    ${grid}<line x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}" class="tr-axis"/>
    ${vline(now, "tr-now")}<text x="${f(x(now))}" y="${T - 8}" class="tr-lbl" text-anchor="middle">Now</text>
    <g clip-path="url(#tr-clip)">
      ${shown.map((d) => `<path d="${path(d.points, TR_GAP)}" class="tr-line past" data-ago="${d.ago}" stroke="${d.color}"/>`).join("")}
      <path d="${path(s.line, Infinity)}" class="tr-line taf"/>
      <path d="${path(s.today, TR_GAP)}" class="tr-line today"/>
      ${trend.kind === "temperature" ? s.line.slice(1).map((p) => `<circle cx="${f(x(p.t))}" cy="${f(y(p.v))}" r="4.5" class="tr-dot"/>`).join("") : ""}
    </g>
    ${last ? `<circle cx="${f(x(last.t))}" cy="${f(y(last.v))}" r="5.5" class="tr-dot"/>` : ""}
    <line class="tr-cross" y1="${T}" y2="${H - B}" visibility="hidden"/>
  </svg>`;
  return { ...s, svg, W, L, R, x, at: null };
}

// The keys below the graph. The past days are buttons that switch their line on and off
function trLegend(p, parts) {
  const key = (cls, text) => `<span><i class="tr-key ${cls}"></i>${text}</span>`;
  return `${key("today", "Today")}${p.line.length ? key("taf", parts === 3 ? "TAF forecast" : "TAF") : ""}${p.days.map((d) =>
    `<button type="button" data-tr-day="${d.ago}" aria-pressed="${!d.hidden}" title="Show or hide ${esc(trDayName(d.ago))}"><i class="tr-key" style="color:${d.color}"></i>${esc(trDayName(d.ago, parts))}</button>`).join("")}`;
}

// Keep the legend on one line: size the text to fit, and shorten the dates before it becomes too small to read
function trFitLegend(el, p) {
  const MAX = 16, MIN = 11;
  for (let parts = 3; parts >= 1; parts--) {
    el.style.fontSize = `${MAX}px`;
    el.innerHTML = trLegend(p, parts);
    el.classList.toggle("tight", parts === 1);                 // phone: the marks go above the names
    const wide = [...el.children].reduce((sum, c) => sum + c.getBoundingClientRect().width, 0) + (el.children.length - 1) * parseFloat(getComputedStyle(el).columnGap);
    const size = Math.min(MAX, (MAX * (el.clientWidth - 12)) / wide);
    el.style.fontSize = `${size.toFixed(2)}px`;
    if (size >= MIN) return;
  }
}

// What the forecast does not cover
function trNotes(p) {
  const { def } = p || { def: TRENDS[trend.kind] }, notes = [];
  if (def.taf && !(p && p.line.length)) notes.push(def.taf);
  else if (trend.tafNote) notes.push(trend.tafNote);
  if (trend.histNote && trWeek) notes.push(trend.histNote);
  const week = isSaved(current.airport.ident)
    ? `<button type="button" class="tr-week" data-tr-week aria-pressed="${trWeek}">${trWeek ? "Hide" : "Show"} past 7 days</button>`
    : `<span class="muted">Save this airport to compare with the past 7 days</span>${starButton(current.airport)}`;
  return `<div class="tr-foot">${week}</div>${notes.length ? `<p class="tf-pop-note">${notes.map(esc).join(" ")}</p>` : ""}`;
}

function trRender() {
  const box = $("#trend-dialog");
  if (!trend || !box.open) return;
  const group = (TR_GROUPS.find((g) => g.includes(trend.kind)) || []).filter((k) => k !== "qfe" || current.airport.elevation_ft != null);
  const title = group.length > 1
    ? `<select id="tr-kind" aria-label="Graph" title="Choose another graph">${group.map((k) => `<option value="${k}"${k === trend.kind ? " selected" : ""}>${TRENDS[k].name}</option>`).join("")}</select>`
    : `<b>${TRENDS[trend.kind].title}</b>`;
  const units = group.includes("qnh") ? `<div class="tf-seg">${Object.keys(TR_UNITS).map((u) =>
    `<button type="button" class="${u === trUnit ? "active" : ""}" data-tr-unit="${u}" aria-pressed="${u === trUnit}">${u}</button>`).join("")}</div>` : "";
  const rep = metarState.reports[metarState.selected] || metarState.reports[0];
  box.innerHTML = `
    <div class="tr-bar" style="background:${mtCardColor(rep, trend.kind)}">${title}<span class="tr-pipe" aria-hidden="true">|</span><span class="tr-icao">${esc(trend.icao)}</span>${units}
      <button type="button" class="dialog-x" data-tr-close aria-label="Close">&times;</button></div>
    <div class="tf-pop-card"><div class="tr-plot"></div></div>`;
  const slot = box.querySelector(".tr-plot");
  const p = trend.plot = trPlot(slot.clientWidth);
  slot.innerHTML = p ? `${p.svg}<div class="tr-tip" hidden></div>` : `<p class="muted">Nothing reported yet today.</p>`;
  slot.insertAdjacentHTML("afterend", `${p ? '<div class="tr-legend"></div>' : ""}${trNotes(p)}`);
  if (p) trFitLegend(box.querySelector(".tr-legend"), p);
}

// The cross-hair and the values at a time; null hides them
function trPoint(t) {
  const p = trend && trend.plot, slot = $("#trend-dialog .tr-plot");
  if (!p || !slot) return;
  const cross = slot.querySelector(".tr-cross"), tip = slot.querySelector(".tr-tip");
  p.at = t == null ? null : Math.max(p.t0, Math.min(p.t1, Math.round(t / (TR_HOUR / 2)) * (TR_HOUR / 2)));
  tip.hidden = p.at == null;
  cross.setAttribute("visibility", p.at == null ? "hidden" : "visible");
  if (p.at == null) return;
  const near = (points, within) => points.reduce((best, q) => {
    const d = Math.abs(q.t - p.at);
    return d <= within && (!best || d < Math.abs(best.t - p.at)) ? q : best;
  }, null);
  const row = (cls, style, q, name) => (q ? `<div><i class="tr-key ${cls}" style="${style}"></i><b>${esc(p.def.text(q.r))}</b><span>${esc(name)}</span></div>` : "");
  const last = p.today[p.today.length - 1], ahead = !last || p.at > last.t;
  // A TAF hour counts from its start; the two TAF temperatures only near their own time
  const taf = !ahead ? null : trend.kind === "temperature" ? near(p.line.slice(1), 45 * 60000) : p.line.slice(last ? 1 : 0).filter((q) => q.t <= p.at + 1).pop();
  const rows = [
    row("today", "", near(p.today, 40 * 60000), "Today"),
    row("taf", "", taf, taf && taf.name),
    ...p.days.filter((d) => !d.hidden).map((d) => row("", `color:${d.color}`, near(d.points, 40 * 60000), trDayName(d.ago))),
  ].join("");
  tip.innerHTML = `<b>${trClock(p.at)}${!trOffset() ? "Z" : ` <span class="muted">${new Date(p.at).toISOString().slice(11, 16)}Z</span>`}</b>${rows || `<br><span class="muted">No report</span>`}`;
  const x = p.x(p.at), right = x < p.W / 2;
  cross.setAttribute("x1", x);
  cross.setAttribute("x2", x);
  tip.style.left = right ? `${x + 12}px` : "auto";
  tip.style.right = right ? "auto" : `${p.W - x + 12}px`;
}

// ---------- Open, load, update ----------
function trOpen(kind) {
  const mine = trend = { kind, icao: metarState.icao, taf: null, tafNote: "", history: null, histNote: "", plot: null };
  $("#trend-dialog").showModal();
  trRender();
  const showTaf = (data) => {
    if (trend !== mine) return;
    tfNormalise(data);
    mine.taf = data.available ? data.taf : null;
    mine.tafNote = mine.taf ? "" : "No TAF for this airport, so there is no forecast.";
    trRender();
  };
  tfFetchTaf(mine.icao, false, () => showTaf(tafCache[mine.icao].data)).then(showTaf, (e) => {
    if (trend !== mine) return;
    mine.tafNote = `Could not load the TAF: ${e.message}`;
    trRender();
  });
  trLoadHistory();
}

// The past week, for saved airports only
async function trLoadHistory() {
  const mine = trend;
  if (!isSaved(current.airport.ident)) { mine.history = null; mine.histNote = ""; trRender(); return; }
  mine.histNote = "Loading the past days…";
  trRender();
  try {
    mine.history = (await getJson(`/api/metar/${encodeURIComponent(mine.icao)}/history`)).reports;
    mine.histNote = "";
  } catch (e) {
    mine.histNote = `Could not load the past days: ${e.message}`;
  }
  if (trend === mine) trRender();
}

// metar.js calls this when there are new reports
function trReportsChanged() {
  if (trend && trend.icao === metarState.icao) trRender();
}

document.addEventListener("click", (e) => {
  const card = e.target.closest("[data-trend]");
  if (card) { trOpen(card.dataset.trend); return; }
  if (!trend) return;
  if (e.target.closest("[data-tr-close]") || e.target.id === "trend-dialog") { $("#trend-dialog").close(); return; }      // the dialog itself: its backdrop
  if (e.target.closest("[data-tr-week]")) {
    trWeek = !trWeek;
    saveStored(TR_WEEK_KEY, trWeek ? 1 : 0);
    trRender();
    $("#trend-dialog [data-tr-week]").focus();
    return;
  }
  const unit = e.target.closest("[data-tr-unit]");
  if (unit) { trUnit = unit.dataset.trUnit; saveStored(TR_UNIT_KEY, trUnit); trRender(); $(`#trend-dialog [data-tr-unit="${trUnit}"]`).focus(); return; }
  const day = e.target.closest("[data-tr-day]");
  if (day) {
    const ago = Number(day.dataset.trDay);
    trHidden = trHidden.includes(ago) ? trHidden.filter((d) => d !== ago) : [...trHidden, ago];
    saveStored(TR_HIDDEN_KEY, trHidden);
    trRender();
    $(`#trend-dialog [data-tr-day="${ago}"]`).focus();
    return;
  }
  if (e.target.closest("[data-star]")) trLoadHistory();      // saved.js has just saved or removed it
});

const trBox = $("#trend-dialog");
trBox.addEventListener("close", () => { trend = null; });
trBox.addEventListener("change", (e) => {
  if (e.target.id !== "tr-kind") return;
  trend.kind = e.target.value;
  trRender();
  $("#tr-kind").focus();
});
trBox.addEventListener("pointermove", (e) => {
  const slot = e.target.closest(".tr-plot"), p = trend && trend.plot;
  if (!slot || !p) { trPoint(null); return; }
  const x = e.clientX - slot.getBoundingClientRect().left;
  trPoint(x < p.L - 5 ? null : p.t0 + ((x - p.L) / (p.W - p.L - p.R)) * (p.t1 - p.t0));
});
trBox.addEventListener("pointerleave", () => trPoint(null));
trBox.addEventListener("keydown", (e) => {
  const p = trend && trend.plot, dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!p || !dir || !e.target.closest(".tr-plot")) return;
  e.preventDefault();
  trPoint((p.at ?? Date.now()) + (dir * TR_HOUR) / 2);
});
// Pointing at a day in the legend brings out its line
function trLight(e) {
  const slot = trBox.querySelector(".tr-plot"), day = e.type === "pointerover" || e.type === "focusin" ? e.target.closest("[data-tr-day]") : null;
  if (!slot) return;
  const line = day && slot.querySelector(`[data-ago="${day.dataset.trDay}"]`);
  slot.classList.toggle("lit", !!line);
  slot.querySelectorAll(".tr-line.past").forEach((l) => l.classList.toggle("on", l === line));
}
["pointerover", "pointerout", "focusin", "focusout"].forEach((type) => trBox.addEventListener(type, trLight));
window.addEventListener("resize", trRender);
