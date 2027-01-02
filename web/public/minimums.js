// Personal minimums: the pilot's own limits, and how a METAR or TAF compares with them.
// The dashboard shows every check. The METAR tab, the airport panel and the journey planner show only the outcome.
// Loaded after taf.js and before app.js. It only defines things.

const AC_KEY = "aviation.aircraft.v1";            // kept in this browser only
const MIN_KEY = "aviation.minimums.v1";           // where the limits were before
// most: the value may not be higher than the limit. Otherwise it may not be lower
const MIN_LIMITS = [
  { key: "wind", label: "Wind", unit: "kt", most: true, min: 0, max: 99, step: 1 },
  { key: "gust", label: "Gusts", unit: "kt", most: true, min: 0, max: 99, step: 1 },
  { key: "crosswind", label: "Crosswind", unit: "kt", most: true, min: 0, max: 99, step: 1 },
  { key: "visibility", label: "Visibility", unit: "km", most: false, min: 0.1, max: 10, step: 0.1 },
  { key: "ceiling", label: "Ceiling", unit: "ft", most: false, min: 100, max: 20000, step: 100 },
];
const MIN_HOURS = 12;                             // how far the forecast row looks ahead

// A number inside the allowed range, or null for "do not check this"
function minNumber(limit, value) {
  const n = value === "" || value == null ? NaN : Number(value);
  return n >= limit.min && n <= limit.max ? n : null;
}

// ---------- Aircraft ----------
// Every aircraft has its own limits. The chosen one counts on the whole site
const AC_MAX = 8;
let aircraft = [];                                // [{id, name, limits: {wind, gust, ...}}], never empty
let aircraftId = null;                            // the chosen one
const minLimits = (from) => Object.fromEntries(MIN_LIMITS.map((l) => [l.key, minNumber(l, (from || {})[l.key])]));

(function loadAircraft() {
  const old = loadStored(AC_KEY, {});
  aircraft = (Array.isArray(old.list) ? old.list : []).filter((a) => a && a.id).slice(0, AC_MAX)
    .map((a) => ({ id: String(a.id), name: String(a.name || "Aircraft").slice(0, 12), limits: minLimits(a.limits) }));
  if (!aircraft.length) aircraft = [{ id: "1", name: "My aircraft", limits: minLimits(loadStored(MIN_KEY, {})) }];      // the limits from before there were aircraft
  aircraftId = aircraft.some((a) => a.id === old.active) ? old.active : aircraft[0].id;
})();

const minAircraft = () => aircraft.find((a) => a.id === aircraftId);
const minAny = () => MIN_LIMITS.some((l) => minAircraft().limits[l.key] != null);
const minWhose = () => (aircraft.length > 1 ? minAircraft().name : "your");      // "within your limits", "within PA28 limits"

// ---------- Comparing ----------
// The most crosswind to expect on a runway, in knots: gusts count, and so does the whole range of a wind that varies.
// A variable wind can come from the side, so all of it counts
function minCrosswind(w, hdg) {
  const speed = Math.max(w.speed_kt, w.gust_kt || 0);
  if (w.calm || !speed) return 0;
  if (w.dir == null) return speed;
  const dirs = [w.dir];
  if (w.var_from != null && w.var_to != null) {
    const span = (w.var_to - w.var_from + 360) % 360;
    for (let d = 0; d <= span; d += 10) dirs.push(w.var_from + d);
  }
  return Math.round(Math.max(...dirs.map((d) => Math.abs(speed * Math.sin((d - hdg) * RAD)))));
}

// Is the cloud known? An automatic station can leave it out, and that is not the same as a clear sky
function minCeiling(s) {
  if (s.ceiling_ft != null) return { value: s.ceiling_ft, text: `${fmtNum(s.ceiling_ft)} ft` };
  const layers = s.clouds || [];
  const gap = layers.some((c) => c.base_ft == null && !["FEW", "SCT"].includes(c.cover));      // a layer without a height
  return (layers.length || s.sky_code || s.cavok) && !gap ? { value: Infinity, text: "None" } : null;
}

// Compare a report, or one hour of a forecast, with every limit that is set.
// Gives [{key, label, limit, text, note, ok}]. ok is true, false, or null when the report does not say
function minChecks(s, runways) {
  const { limits } = minAircraft();
  const w = s.wind || {}, noWind = !w.calm && w.speed_kt == null;
  const found = {
    wind: () => (noWind ? null : { value: w.calm ? 0 : w.speed_kt, text: w.calm ? "Calm" : `${w.speed_kt} kt` }),
    gust: () => (noWind ? null : { value: w.gust_kt || 0, text: w.gust_kt ? `${w.gust_kt} kt` : "None" }),
    crosswind: () => {
      const { end } = mtPickEnd(mtRunwayEnds((runways || []).filter((r) => !r.closed)), s);
      if (!end) return { value: null, text: "—", note: "no runway data" };
      if (noWind) return null;
      const kt = minCrosswind(w, end.hdg);
      return { value: kt, text: `${kt} kt`, note: `runway ${end.ident}` };
    },
    visibility: () => {
      if (s.visibility_m == null) return null;
      const short = s.visibility_plus && s.visibility_m < limits.visibility * 1000;      // "more than 9.7 km" says nothing about 10
      return { value: short ? null : s.visibility_m / 1000, text: mtVis(s) };
    },
    ceiling: () => minCeiling(s),
  };
  return MIN_LIMITS.filter((l) => limits[l.key] != null).map((l) => {
    const limit = limits[l.key], got = found[l.key]() || { value: null, text: "—", note: "not reported" };
    const ok = got.value == null ? null : l.most ? got.value <= limit : got.value >= limit;
    return { key: l.key, label: l.label, limit: `${l.most ? "max" : "min"} ${fmtLimit(limit)} ${l.unit}`, text: got.text, note: got.note || "", ok };
  });
}
const fmtLimit = (n) => (Number.isInteger(n) ? fmtNum(n) : String(n));

// The outcome of a list of checks. One failure is enough; something unknown never counts as good
const minResult = (checks) => (checks.some((c) => c.ok === false) ? "out" : checks.some((c) => c.ok == null) ? "unknown" : "in");
const MIN_MARK = { in: "✓", out: "✕", some: "~", unknown: "?", old: "?" };
const minNames = (checks, ok) => checks.filter((c) => c.ok === ok).map((c) => c.label.toLowerCase()).join(", ");

// The outcome for a METAR: {state, text}. A report of an hour and a half or older says nothing about now
function minVerdict(rep, checks) {
  if (Date.now() / 1000 - rep.obs_epoch >= MT_OLD * 60) return { state: "old", text: "METAR too old to compare" };
  const state = minResult(checks);
  return { state, text: {
    in: `Within ${minWhose()} limits`,
    out: `Outside ${minWhose()} limits: ${minNames(checks, false)}`,
    unknown: `Not known: ${minNames(checks, null)}`,
  }[state] };
}

// One line for the airport panel, or nothing when no limits are set
function minSign(rep, runways) {
  if (!minAny()) return "";
  const v = minVerdict(rep, minChecks(rep, runways));
  return `<div class="min-sign ${v.state}" title="${esc(v.text)}"><i class="min-mark">${MIN_MARK[v.state]}</i><span>${esc(v.text)}</span></div>`;
}

// The button on the METAR tab that leads to the dashboard, with the outcome as a small mark
function minButton(rep, runways) {
  const v = minAny() ? minVerdict(rep, minChecks(rep, runways)) : null;
  return `<button type="button" class="rtab min-btn" data-dash-open title="${esc(v ? `${v.text}. Open the dashboard` : "Set your own limits on the dashboard")}">
    ${v ? `<i class="min-mark ${v.state}">${MIN_MARK[v.state]}</i>` : ""}Minimums</button>`;
}

// ---------- The parts of the dashboard ----------
const minPill = (v) => `<span class="min-pill ${v.state}">${esc(v.text)}</span>`;

// Every check with its value and limit. old: the report says nothing about now
function minCells(checks, old) {
  return `<div class="min-cells">${checks.map((c) => {
    const state = old || c.ok == null ? "unknown" : c.ok ? "in" : "out";
    return `<div class="min-cell ${state}"><i class="min-mark" title="${{ in: "Within", out: "Outside", unknown: "Not known" }[state]}">${MIN_MARK[state]}</i>
      <div><span class="muted">${esc(c.label)}${c.note ? ` · ${esc(c.note)}` : ""}</span><div><b>${esc(c.text)}</b> <span class="muted">${esc(c.limit)}</span></div></div></div>`;
  }).join("")}</div>`;
}

// One square for each hour. "some": only a TEMPO, PROB or BECMG group is outside the limits
function minHours(data, runways) {
  const now = Date.now() / 1000;
  const bins = ((data.taf && data.taf.bins) || []).filter((b) => b.end > now).slice(0, MIN_HOURS);
  if (!bins.length) return '<p class="muted note">No TAF for this airport, so there is no look ahead.</p>';
  const hours = bins.map((b) => {
    const checks = minChecks(b.state, runways);
    let state = minResult(checks), why = { out: minNames(checks, false), unknown: `${minNames(checks, null)} not in the TAF` }[state] || "";
    if (state !== "out") {
      const group = b.overlays.map((o) => ({ o, bad: minChecks(o.state, runways).filter((c) => c.ok === false) })).find((x) => x.bad.length);
      if (group) { state = "some"; why = `${minNames(group.bad, false)} (${group.o.label})`; }
    }
    return { state, why, at: `${pad(new Date(b.start * 1000).getUTCHours())}Z` };
  });
  const first = hours.find((h) => h.state === "out") || hours.find((h) => h.state === "some") || hours.find((h) => h.state === "unknown");
  const line = !first ? `Within ${minWhose()} limits for the next ${hours.length} hours`
    : `${{ out: "Outside from", some: "Possibly outside from", unknown: "Not known from" }[first.state]} ${first.at}: ${first.why}`;
  const word = { in: "within", out: "outside", some: "possibly outside", unknown: "not known" };
  return `<div class="min-fc-head"><span class="muted">Forecast (TAF)</span><span>${esc(line)}</span></div>
    <div class="min-hours">${hours.map((h) => `
      <div class="min-hour ${h.state}" title="${esc(`${h.at}: ${word[h.state]}${h.why ? `, ${h.why}` : ""}`)}"><span>${h.at}</span><i class="min-mark">${MIN_MARK[h.state]}</i></div>`).join("")}</div>`;
}

// ---------- The window where an aircraft and its limits are set ----------
let minEditing = null;                            // the id of the aircraft in the window, or null for a new one

// A new aircraft starts with the limits of the chosen one, because they are often nearly the same
function minEdit(id) {
  minEditing = id;
  const box = $("#min-dialog"), { name, limits } = minAircraft();
  box.innerHTML = `
    <form class="min-form" method="dialog">
      <div class="card-head"><b>${id ? "Aircraft and limits" : "New aircraft"}</b><button type="button" class="dialog-x" data-min-close aria-label="Close">&times;</button></div>
      <label class="set-row"><span>Aircraft</span><input type="text" name="name" maxlength="12" required value="${id ? esc(name) : ""}" placeholder="e.g. PA28" autocomplete="off"></label>
      <hr>
      ${MIN_LIMITS.map((l) => `<label class="set-row"><span>${l.most ? "Maximum" : "Minimum"} ${l.label.toLowerCase()} (${l.unit})</span>
        <input type="number" name="${l.key}" min="${l.min}" max="${l.max}" step="${l.key === "ceiling" ? "any" : l.step}" value="${limits[l.key] ?? ""}" placeholder="not checked"></label>`).join("")}
      <p class="muted note">Leave a field empty to skip that check. Crosswind includes gusts. Everything stays in this browser. This is a planning aid: the decision to fly is yours.</p>
      <div class="set-actions">${id && aircraft.length > 1 ? '<button type="button" class="set-btn min-delete" data-min-delete>Delete</button>' : ""}
        <button type="button" class="set-btn" data-min-clear>Clear limits</button><button type="submit" class="set-btn min-save">Save</button></div>
    </form>`;
  box.showModal();
  if (!id) box.querySelector("[name=name]").focus();
}

// Save, and draw again what compares with the limits
function minChanged() {
  saveStored(AC_KEY, { list: aircraft, active: aircraftId });
  if (activeTab === "metar") renderMetar();
  if (activeTab === "dashboard") renderDashboard();
  if (bigMap) { panelRefresh(); journeyRefresh(); }
}

document.addEventListener("submit", (e) => {
  if (!e.target.matches(".min-form")) return;
  const fields = e.target.elements, values = Object.fromEntries(MIN_LIMITS.map((l) => [l.key, fields[l.key].value]));
  const name = fields.namedItem("name").value.trim() || "Aircraft", limits = minLimits(values);
  if (minEditing) Object.assign(aircraft.find((a) => a.id === minEditing), { name, limits });
  else {
    aircraftId = String(Date.now());
    aircraft.push({ id: aircraftId, name, limits });
  }
  minChanged();                                   // the form closes the window by itself
});
document.addEventListener("click", (e) => {
  const pick = e.target.closest("[data-aircraft]");
  if (pick) {
    aircraftId = pick.dataset.aircraft;
    minChanged();
    $(`[data-aircraft="${aircraftId}"]`).focus();
  } else if (e.target.closest("[data-min-edit]")) minEdit(aircraftId);
  else if (e.target.closest("[data-min-new]")) minEdit(null);
  else if (e.target.closest("[data-min-close]") || e.target.id === "min-dialog") $("#min-dialog").close();      // the dialog itself: its backdrop
  else if (e.target.closest("[data-min-clear]")) $("#min-dialog").querySelectorAll("input[type=number]").forEach((i) => { i.value = ""; });
  else if (e.target.closest("[data-min-delete]") && confirm(`Delete ${minAircraft().name} and its limits?`)) {
    aircraft = aircraft.filter((a) => a.id !== minEditing);
    aircraftId = aircraft[0].id;
    $("#min-dialog").close();
    minChanged();
  }
});
