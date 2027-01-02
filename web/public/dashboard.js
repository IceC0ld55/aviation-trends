// The dashboard, where the site opens: the saved airports on the left, and beside each one how its weather compares with
// the limits of the chosen aircraft. Loaded after minimums.js and saved.js, and before app.js. It only defines things.

const DASH_KEY = "aviation.dashboard.v1";         // what to show, kept in this browser
const DASH_PARTS = { values: "Values and limits", forecast: "Forecast", links: "Page buttons" };
const dashShow = { values: true, forecast: true, links: true, ...loadStored(DASH_KEY, {}) };
const DASH_AT_ONCE = 3;                           // airports loading at the same time, to go easy on the weather service
const dashData = {};                              // {airport code: {rep, runways, taf, error}}
let dashCustom = false;                           // the customise bar is open
let dashExtra = null, dashNext = null;            // an airport that is not saved, opened from its METAR

// ---------- Opening ----------
// app.js calls this when the tab is opened
function dashboardShown() {
  dashExtra = dashNext;
  dashNext = null;
  renderDashboard();
  dashLoad();
}

// From the METAR tab: open the dashboard at the airport on screen, also when it is not saved
function dashOpen() {
  const entry = savedEntry(current.airport);
  dashNext = entry;
  navTo("dashboard");
  const card = $(`#dash-root [data-dash="${CSS.escape(entry.code)}"]`);
  if (!card) return;
  card.scrollIntoView({ block: "center" });
  card.classList.add("found");
}

const dashAirports = () => (dashExtra && !isSaved(dashExtra.ident) ? [dashExtra, ...savedAirports] : savedAirports);

// ---------- Loading ----------
// Weather, runways and forecast of every airport, drawn one by one as they arrive
async function dashLoad() {
  const waiting = [...dashAirports()];
  const worker = async () => {
    while (waiting.length && activeTab === "dashboard") await dashLoadOne(waiting.shift());
  };
  await Promise.all(Array.from({ length: DASH_AT_ONCE }, worker));
}

async function dashLoadOne(s) {
  const d = dashData[s.code] = dashData[s.code] || {};
  const keep = (part) => { Object.assign(d, part); dashDraw(s); };
  const metar = mtLatest(s.code, (rep) => keep({ rep, error: null })).then((rep) => keep({ rep, error: null }), (err) => keep({ error: err.message, rep: err.noMetar ? null : d.rep }));
  const runways = tfAirport(s.code).then((a) => keep({ runways: a.runways }), () => { /* crosswind stays unknown */ });
  const taf = !/^[A-Z]{4}$/.test(s.code) ? keep({ taf: {} })
    : getWeather(`/api/taf/${s.code}`, false, (data) => keep({ taf: data })).then((data) => keep({ taf: data }), () => keep({ tafFailed: true }));
  await Promise.all([metar, runways, taf]);
}

// Every minute the reports get older, and there may be new ones
setInterval(() => { if (activeTab === "dashboard" && !document.hidden) dashLoad(); }, 60000);

// ---------- Drawing ----------
// There are NOTAMs for UK aerodromes only. The place ends with the country, see savedEntry()
const dashNotam = (s) => (/^EG[A-Z]{2}$/.test(s.code) && s.place.endsWith("United Kingdom")
  ? `<button type="button" class="rtab" data-nf-open="${esc(s.code)}">NOTAM</button>` : "");

function renderDashboard() {
  const list = dashAirports(), any = minAny();
  const typed = $("#dash-root .dash-add input")?.value || "";      // drawing again keeps what was typed
  $("#dash-root").innerHTML = `
    <div class="dash${any ? "" : " no-limits"}">
      <div class="dash-head"><h2>Saved airports</h2>
        <form class="dash-add" autocomplete="off"><input name="code" maxlength="10" value="${esc(typed)}" placeholder="Add, e.g. EGLL" aria-label="Add an airport by its code" spellcheck="false"><button type="submit" class="set-btn">Add</button></form></div>
      <div class="dash-head dash-limits"><h2>Personal minimums</h2>
        <div class="dash-craft" role="group" aria-label="Aircraft">
          ${aircraft.map((a) => `<button type="button" class="rtab${a.id === aircraftId ? " active" : ""}" data-aircraft="${esc(a.id)}" aria-pressed="${a.id === aircraftId}">${esc(a.name)}</button>`).join("")}
          ${aircraft.length < AC_MAX ? '<button type="button" class="rtab" data-min-new title="Add an aircraft" aria-label="Add an aircraft">+</button>' : ""}</div>
        <span class="dash-tools"><button type="button" class="set-btn" data-min-edit>Edit limits</button>
          <button type="button" class="set-btn" data-dash-custom aria-pressed="${dashCustom}">Customise</button></span></div>
      ${dashCustom ? `<div class="card dash-custom"><b>Show</b>${Object.entries(DASH_PARTS).map(([k, text]) => `<label><input type="checkbox" data-dash-part="${k}"${dashShow[k] ? " checked" : ""}> ${text}</label>`).join("")}
        <span class="muted">Use the arrows to change the order of the airports.</span><button type="button" class="set-btn" data-dash-custom>Done</button></div>` : ""}
      <div class="dash-say" role="status" hidden></div>
      ${list.length ? list.map((s) => dashRow(s, any)).join("") : `<div class="card dash-air"><p class="muted">No saved airports yet. Add one by its code above, or press the star next to an airport's name.</p></div>`}
      ${any ? "" : `<div class="card dash-start" style="grid-row: span ${Math.max(1, list.length)}"><b>No limits set for ${esc(minAircraft().name)}</b>
        <p class="muted">Set the most wind, gusts and crosswind, and the least visibility and ceiling you are happy to fly with. Each saved airport is then compared with them, now and for the next ${MIN_HOURS} hours.</p>
        <button type="button" class="link-btn" data-min-edit>Set limits</button></div>`}
    </div>`;
  list.forEach(dashDraw);
}

// One airport: its card, and beside it the card with the minimums
function dashRow(s, any) {
  const i = savedAirports.indexOf(s);
  const link = (tab, text) => `<button type="button" class="rtab" data-open-airport="${esc(s.code)}" data-open-tab="${tab}">${text}</button>`;
  const move = (by, sign, text, off) => `<button type="button" class="jr-btn" data-dash-move="${by}" data-index="${i}" title="${text}" aria-label="${text}: ${esc(s.code)}"${off ? " disabled" : ""}>${sign}</button>`;
  return `
    <div class="card dash-air" data-dash="${esc(s.code)}">
      <div class="pn-top"><button type="button" class="link-plain pn-code" data-open-airport="${esc(s.code)}">${esc(s.code)}</button>${s.iata ? `<span class="muted">${esc(s.iata)}</span>` : ""}
        ${i < 0 ? '<span class="muted note">not saved</span>' : ""}${dashCustom && i >= 0 ? move(-1, "↑", "Move up", !i) + move(1, "↓", "Move down", i === savedAirports.length - 1) : ""}${starButton(s)}</div>
      <div><div class="pn-name">${esc(s.name)}</div><div class="muted">${esc(s.place)}</div></div>
      <div class="dash-wx"></div>
      ${dashShow.links ? `<div class="rtab-group">${link("metar", "METAR")}${link("taf", "TAF")}${dashNotam(s)}</div>` : ""}
    </div>
    ${any ? `<div class="card dash-min" data-dash-min="${esc(s.code)}"></div>` : ""}`;
}

// Fill in what is known about one airport
function dashDraw(s) {
  const at = CSS.escape(s.code), wx = $(`#dash-root [data-dash="${at}"] .dash-wx`), box = $(`#dash-root [data-dash-min="${at}"]`);
  const { rep, runways, taf, tafFailed, error } = dashData[s.code] || {};
  const note = (text) => `<p class="muted note">${esc(text)}</p>`;
  if (!wx) return;                                // another tab, or the airport was removed meanwhile
  wx.innerHTML = rep ? `${mtConditions(rep)}<div class="muted dash-wind">${esc(mtWindText(rep.wind || {}))} · ${esc(mtAge(rep))}</div>` : note(error || "Loading METAR…");
  if (!box) return;
  const checks = rep && minChecks(rep, runways), v = rep && minVerdict(rep, checks);
  const ahead = taf ? minHours(taf, runways) : note(tafFailed ? "The forecast is not available right now." : "Loading the forecast…");
  box.innerHTML = `
    ${rep ? `<div>${minPill(v)}</div>${dashShow.values ? minCells(checks, v.state === "old") : ""}` : note(error ? "There is no METAR to compare." : "Loading…")}
    ${dashShow.forecast ? `<div class="min-fc">${ahead}</div>` : ""}`;
}

// ---------- Buttons and fields ----------
function dashSay(text) {
  const el = $("#dash-root .dash-say");
  el.textContent = text;
  el.hidden = !text;
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-dash-open]")) { dashOpen(); return; }
  if (e.target.closest("[data-dash-custom]")) {
    dashCustom = !dashCustom;
    renderDashboard();
    $("#dash-root .dash-tools [data-dash-custom]").focus();
    return;
  }
  const b = e.target.closest("[data-dash-move]");
  if (!b) return;
  const from = Number(b.dataset.index), to = from + Number(b.dataset.dashMove);
  savedAirports.splice(to, 0, ...savedAirports.splice(from, 1));
  saveStored(SAVED_KEY, savedAirports);
  renderDashboard();
  const again = $(`#dash-root [data-dash-move="${b.dataset.dashMove}"][data-index="${to}"]`);      // the focus moves along
  if (again) again.focus();
});

document.addEventListener("change", (e) => {
  const part = e.target.dataset.dashPart;
  if (!part) return;
  dashShow[part] = e.target.checked;
  saveStored(DASH_KEY, dashShow);
  renderDashboard();
  $(`#dash-root [data-dash-part="${part}"]`).focus();
});

document.addEventListener("submit", async (e) => {
  if (!e.target.matches(".dash-add")) return;
  e.preventDefault();
  const input = e.target.elements.code, code = input.value.trim().toUpperCase();
  if (!code) return;
  try {
    const entry = savedEntry((await getJson(`/api/airports/${encodeURIComponent(code)}`)).airport);
    if (activeTab !== "dashboard") return;
    if (isSaved(entry.ident)) { dashSay(`${entry.code} is already saved.`); return; }
    $("#dash-root .dash-add input").value = "";
    toggleSaved(entry);                           // draws the dashboard again
    $("#dash-root .dash-add input").focus();
    dashLoadOne(entry);
  } catch (err) { if (activeTab === "dashboard") dashSay(err.message); }
});
