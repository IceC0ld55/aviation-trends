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
  { key: "runway", label: "Runway code", unit: "of 6", most: false, min: 0, max: 6, step: 1 },      // compared in runway-cond.js
];
// What the journey planner takes over from an aircraft. The fuel burn is stored in litres
const MIN_SPECS = [
  { key: "cruise", label: "Cruise speed", unit: "kt", min: 20, max: 700 },
  { key: "burn", label: "Fuel burn", unit: "L/h", min: 0.1, max: 20000 },
];
const MIN_HOURS = 6;                              // how far the forecast row looks ahead

// A number inside the allowed range, or null for "do not check this"
function minNumber(limit, value) {
  const n = value === "" || value == null ? NaN : Number(value);
  return n >= limit.min && n <= limit.max ? n : null;
}

// ---------- Aircraft ----------
// Every aircraft has its own limits. The chosen one counts on the whole site
const AC_MAX = 8;
let aircraft = [];                                // [{id, name, limits: {wind, gust, ...}, specs: {cruise, burn}, demo}], never empty
let aircraftId = null;                            // the chosen one
const minNumbers = (fields, from) => Object.fromEntries(fields.map((l) => [l.key, minNumber(l, (from || {})[l.key])]));
const minLimits = (from) => minNumbers(MIN_LIMITS, from), minSpecs = (from) => minNumbers(MIN_SPECS, from);

(function loadAircraft() {
  const old = loadStored(AC_KEY, {});
  aircraft = (Array.isArray(old.list) ? old.list : []).filter((a) => a && a.id).slice(0, AC_MAX)
    .map((a) => ({ id: String(a.id), name: String(a.name || "Aircraft").slice(0, 12), limits: minLimits(a.limits), specs: minSpecs(a.specs), demo: Number(a.demo) || null }));
  if (!aircraft.length) aircraft = [{ id: "1", name: "My aircraft", limits: minLimits(loadStored(MIN_KEY, {})), specs: minSpecs(), demo: null }];      // the limits from before there were aircraft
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
  return MIN_LIMITS.filter((l) => found[l.key] && limits[l.key] != null).map((l) => {
    const limit = limits[l.key], got = found[l.key]() || { value: null, text: "—", note: "Not Reported" };
    const ok = got.value == null ? null : l.most ? got.value <= limit : got.value >= limit;
    return { key: l.key, label: l.label, limit: `${l.most ? "max" : "min"} ${fmtLimit(limit)} ${l.unit}`, text: got.text, note: got.note || "", ok };
  });
}
const fmtLimit = (n) => (Number.isInteger(n) ? fmtNum(n) : String(n));

// The outcome of a list of checks. One failure is enough; something unknown never counts as good
const minResult = (checks) => (checks.some((c) => c.ok === false) ? "out" : checks.some((c) => c.ok == null) ? "unknown" : "in");
// The mark in a coloured circle. The shapes are drawn, because the characters of a font do not sit in the middle
const MIN_SHAPES = { in: "M6.5 12.6l3.6 3.6 7.4-8.2", out: "M7.6 7.6l8.8 8.8M16.4 7.6l-8.8 8.8", some: "M6 13.6C8 9.6 10 10 12 12s4 2.4 6-1.6",
  none: "M7.5 12h9", info: "M12 11v6M12 7v.01", unknown: "M9.2 9.4a2.8 2.8 0 1 1 4.4 2.3c-1 .7-1.6 1.2-1.6 2.3M12 17.4v.01" };
function minMark(state, label = "") {
  return `<i class="min-mark ${state}"${label ? ` role="img" title="${esc(label)}" aria-label="${esc(label)}"` : ""}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${MIN_SHAPES[state] || MIN_SHAPES.unknown}"/></svg></i>`;
}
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

// The star of a saved airport in the map's sidebar: a check or a cross when its weather can be compared. Clicking it
// still removes the airport, which brings the empty star back
function minStar(entry, rep, runways) {
  const v = rep && minAny() && isSaved(entry.ident) ? minVerdict(rep, minNow(entry.code, rep, runways)) : null;
  if (!v || !["in", "out"].includes(v.state)) return starButton(entry);
  const label = `${v.text}. Saved: click to remove`;
  return starButton(entry).replace(/title="[^"]*" aria-label="[^"]*">.*(?=<\/button>)/s, () => `title="${esc(label)}" aria-label="${esc(label)}">${minMark(v.state)}`);
}

// The button on the METAR tab that leads to the dashboard, with the outcome as a small mark
function minButton(rep, runways) {
  const v = minAny() ? minVerdict(rep, minNow(currentIcao(), rep, runways)) : null;
  return `<button type="button" class="rtab min-btn" data-dash-open title="${esc(v ? `${v.text}. Open the dashboard` : "Set your own limits on the dashboard")}">
    ${v ? minMark(v.state) : ""}Minimums</button>`;
}

// ---------- The parts of the dashboard ----------
const minPill = (v) => `<span class="min-pill ${v.state}">${esc(v.text)}</span>`;

// Every check with its value and limit. old: the report says nothing about now. more: the cell of the runway
function minCells(checks, old, more = "") {
  return `<div class="min-cells">${checks.map((c) => {
    const state = old || c.ok == null ? "unknown" : c.ok ? "in" : "out";
    return `<div class="min-cell ${state}">${minMark(state, { in: "Within", out: "Outside", unknown: "Not known" }[state])}
      <div><span class="muted">${esc(c.label)}${c.note ? ` · ${esc(c.note)}` : ""}</span><div><b>${esc(c.text)}</b> <span class="muted">${esc(c.limit)}</span></div></div></div>`;
  }).join("")}${more}</div>`;
}

// One square for each hour. "some": only a TEMPO, PROB or BECMG group is outside the limits
function minHours(data, runways) {
  const now = Date.now() / 1000;
  const bins = ((data.taf && data.taf.bins) || []).filter((b) => b.end > now).slice(0, MIN_HOURS);
  if (!bins.length) return '<b class="min-taf">TAF</b><span class="muted">None for this airport</span>';
  const word = { in: "within limits", out: "outside limits", some: "possibly outside limits", unknown: "not known" };
  return `<b class="min-taf">TAF</b><div class="min-hours">${bins.map((b) => {
    const checks = minChecks(b.state, runways);
    let state = minResult(checks), why = { out: minNames(checks, false), unknown: `${minNames(checks, null)} not in the TAF` }[state] || "";
    if (state !== "out") {
      const group = b.overlays.map((o) => ({ o, bad: minChecks(o.state, runways).filter((c) => c.ok === false) })).find((x) => x.bad.length);
      if (group) { state = "some"; why = `${minNames(group.bad, false)} (${group.o.label})`; }
    }
    const at = `${pad(new Date(b.start * 1000).getUTCHours())}:00Z`;
    return `<div class="min-hour ${state}" title="${esc(`${at}: ${word[state]}${why ? `, ${why}` : ""}`)}"><span>${at}</span>${minMark(state)}</div>`;
  }).join("")}</div>`;
}

// ---------- The card where an aircraft is set up ----------
let minEditing = null;                            // the id of the aircraft in the card, or null for a new one
let minDemo = null;                               // the crosswind demonstrated with the aircraft in the card
let minTypes = null;                              // aircraft.json: common aircraft, and limits to start with

const minGallons = () => jrUnit().fuel === "gal";      // the planner decides the unit of the fuel burn
const minShown = (key, n) => (n == null ? "" : key === "burn" ? String(Number((n / jrUnit().litres).toFixed(1))) : String(n));

function minEdit(id) {
  minEditing = id;
  const box = $("#min-dialog"), a = id ? minAircraft() : { name: "", limits: {}, specs: {}, demo: null };
  const row = (l, label, unit, value) => `<label class="min-row"><span>${label}</span><span class="min-in"><input type="number" name="${l.key}" min="${l.min}" max="${l.max}" step="any" value="${value}" placeholder="–"><i>${unit}</i></span></label>`;
  box.innerHTML = `
    <form class="min-form" method="dialog" autocomplete="off">
      <div class="min-name"><input type="text" name="name" maxlength="12" required value="${esc(a.name)}" placeholder="Aircraft name" aria-label="Aircraft name" spellcheck="false">
        <button type="button" data-min-types aria-expanded="false" title="Choose a common aircraft" aria-label="Choose a common aircraft">▾</button>
        <div class="min-types" hidden></div></div>
      <div class="ar-tabs min-tabs" role="tablist"><button type="button" role="tab" data-min-tab="limits" aria-selected="true">Limits</button><button type="button" role="tab" data-min-tab="specs" aria-selected="false">Specifics</button></div>
      <div class="min-pages">
        <div data-min-page="limits">${MIN_LIMITS.map((l) => row(l, `${l.most ? "Max" : "Min"} ${l.label.toLowerCase()}`, l.unit, a.limits[l.key] ?? "")).join("")}
          <p class="muted min-hint"></p></div>
        <div data-min-page="specs">${MIN_SPECS.map((l) => row(l, l.label, l.key === "burn" ? `${jrUnit().fuel}/h` : l.unit, minShown(l.key, a.specs[l.key]))).join("")}
          <p class="muted">The journey planner uses these when this aircraft is selected.</p></div>
      </div>
      <div class="min-foot">${id && aircraft.length > 1 ? '<button type="button" class="set-btn min-delete" data-min-delete>Delete</button>' : ""}
        <button type="button" class="set-btn" data-min-close>Cancel</button><button type="submit" class="set-btn min-save">Save</button></div>
    </form>`;
  minShowDemo(a.demo);
  minTab("limits");
  box.showModal();
  if (id) document.activeElement.blur();          // no keyboard on a phone until a field is tapped
  else minShowTypes(true);
}

function minTab(name) {
  document.querySelectorAll("[data-min-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.minTab === name)));
  document.querySelectorAll("[data-min-page]").forEach((p) => p.classList.toggle("off", p.dataset.minPage !== name));
}

// The line below the fields: what was demonstrated, and where the filled-in limits come from
function minShowDemo(demo, start) {
  minDemo = demo || null;
  $("#min-dialog .min-hint").innerHTML = `${start ? "Filled in with the FAA's example for a pilot with little experience. Adjust it to your own. " : ""}
    ${minDemo ? `Demonstrated crosswind of this type: <button type="button" class="link-plain" data-min-demo title="Use this as the limit">${minDemo} kt</button>.` : ""}`;
}

// ---------- Common aircraft ----------
// The list below the name. Typing in the name narrows it down
async function minShowTypes(open) {
  const list = $("#min-dialog .min-types"), button = $("#min-dialog [data-min-types]");
  button.setAttribute("aria-expanded", String(open));
  list.hidden = !open;
  if (!open) return;
  if (!minTypes) {
    list.innerHTML = '<p class="muted">Loading…</p>';
    try { minTypes = await getJson("/aircraft.json"); } catch (e) { list.innerHTML = '<p class="muted">The list is not available right now.</p>'; return; }
  }
  minListTypes("");
}
function minListTypes(typed) {
  const plain = (t) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const found = minTypes.types.filter((t) => plain(t.code + t.name).includes(plain(typed)) || plain(t.name).includes(plain(typed)));
  const list = $("#min-dialog .min-types");
  list.innerHTML = found.map((t) => `<button type="button" data-min-type="${esc(t.code)}"><b>${esc(t.code)}</b><span class="muted">${esc(t.name)}</span></button>`).join("");
  list.hidden = !found.length;
}

// Fill in everything that is known about a type. Nothing is saved before the Save button
function minFill(code) {
  const t = minTypes.types.find((x) => x.code === code), fields = $("#min-dialog form").elements;
  fields.namedItem("name").value = t.code;
  MIN_LIMITS.forEach((l) => { if (l.key in minTypes.start) fields[l.key].value = minTypes.start[l.key]; });
  MIN_SPECS.forEach((l) => { fields[l.key].value = minShown(l.key, t[l.key]); });
  minShowDemo(t.crosswind, true);
  minShowTypes(false);
  $("#min-dialog [data-min-types]").focus();
}

// ---------- Saving and choosing ----------
// Save, and draw again what compares with the limits. fly: the planner takes over speed and fuel burn
function minChanged(fly) {
  saveStored(AC_KEY, { list: aircraft, active: aircraftId });
  if (fly) journeyAircraft(minAircraft().specs);
  minRedraw();
}
function minRedraw() {
  if (activeTab === "metar") renderMetar();
  if (activeTab === "dashboard") renderDashboard();
  if (bigMap) { panelRefresh(); journeyRefresh(); }
}

document.addEventListener("submit", (e) => {
  if (!e.target.matches(".min-form")) return;
  const fields = e.target.elements, values = Object.fromEntries([...MIN_LIMITS, ...MIN_SPECS].map((l) => [l.key, fields[l.key].value]));
  if (values.burn && minGallons()) values.burn = Number(values.burn) * jrUnit().litres;
  const entry = { name: fields.namedItem("name").value.trim() || "Aircraft", limits: minLimits(values), specs: minSpecs(values), demo: minDemo };
  if (minEditing) Object.assign(aircraft.find((a) => a.id === minEditing), entry);
  else {
    const [first] = aircraft, unused = aircraft.length === 1 && !minAny() && MIN_SPECS.every((l) => first.specs[l.key] == null);
    if (unused) aircraft = [];                    // the first real aircraft takes the place of the empty one
    aircraftId = String(Date.now());
    aircraft.push({ id: aircraftId, ...entry });
  }
  minChanged(true);                               // the form closes the window by itself
});

document.addEventListener("click", (e) => {
  const on = (selector) => e.target.closest(selector), dialog = $("#min-dialog");
  const pick = on("[data-aircraft]"), tab = on("[data-min-tab]"), type = on("[data-min-type]");
  if (pick && pick.dataset.aircraft === aircraftId) minEdit(aircraftId);      // the selected one opens its card
  else if (pick) {
    aircraftId = pick.dataset.aircraft;
    minChanged(true);
    $(`[data-aircraft="${aircraftId}"]`).focus();
  } else if (on("[data-min-edit]")) minEdit(aircraftId);
  else if (on("[data-min-new]")) minEdit(null);
  else if (on("[data-min-close]") || e.target.id === "min-dialog") dialog.close();      // the dialog itself: its backdrop
  else if (tab) minTab(tab.dataset.minTab);
  else if (type) minFill(type.dataset.minType);
  else if (on("[data-min-types]")) minShowTypes($("#min-dialog .min-types").hidden);
  else if (on("[data-min-demo]")) { dialog.querySelector("[name=crosswind]").value = minDemo; minTab("limits"); }
  else if (on("[data-min-delete]")) {
    if (!confirm(`Delete ${minAircraft().name} and its limits?`)) return;
    aircraft = aircraft.filter((a) => a.id !== minEditing);
    aircraftId = aircraft[0].id;
    dialog.close();
    minChanged(true);
  } else if (dialog.open && !on(".min-name")) minShowTypes(false);
});

document.addEventListener("input", (e) => {
  if (e.target.matches(".min-form [name=name]") && minTypes) minListTypes(e.target.value);
});
// The list with the keyboard: the arrows move through it, Escape closes only the list
document.addEventListener("keydown", (e) => {
  const list = $("#min-dialog .min-types");
  if (!list || list.hidden || !e.target.closest(".min-name")) return;
  if (e.key === "Escape") {
    e.preventDefault();
    list.hidden = true;
    $("#min-dialog [name=name]").focus();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const all = [...list.querySelectorAll("button")], at = all.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1);
    (all[Math.max(0, Math.min(all.length - 1, at))] || e.target).focus();
  }
});
// A wrong number on the page that is hidden would stop the form without a visible reason
document.addEventListener("invalid", (e) => {
  const page = e.target.closest("[data-min-page]");
  if (page) minTab(page.dataset.minPage);
}, true);
