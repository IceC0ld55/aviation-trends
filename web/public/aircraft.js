// Aircraft tab: one aircraft by registration, its last flights, and a pop-up for the flight in progress.
// Loaded before app.js, so it only defines things. Helpers from app.js (baseTiles, ...) and airport.js
// (fixedMap, fitFixed) are used inside functions. The drawings are in aircraft-shapes.js.

// ---------- State ----------
let aircraft = null;                      // the last /api/aircraft response
let acFlights = null;                     // {status, current, flights, history, live}
let acSeq = 0, acTimer = null, acEditing = false;
let flightPop = null;                     // the open pop-up: {map, layer, winds}

const AC_KEY = "aviation.aircraft.v1";    // this browser: {flown: {reg: {type, name, marked}}, edits: {reg: {...}}}
const acStore = { flown: {}, edits: {}, ...loadStored(AC_KEY, {}) };

const acPlaneIcon = (size) => sketch("icons/plane",
  `<svg viewBox="3 2.5 26 26" width="${size}" height="${size}" aria-hidden="true"><path d="${PLANE_PATH}"/></svg>`);
const POLL_FLYING = 15000, POLL_IDLE = 60000;

// ---------- Loading ----------
async function loadAircraft(code) {
  const my = ++acSeq;
  clearTimeout(acTimer);
  aircraft = acFlights = null;
  acEditing = false;
  $("#aircraft-root").innerHTML = `<div class="card"><p class="muted">Loading…</p></div>`;
  try {
    const body = await getJson(`/api/aircraft/${encodeURIComponent(code)}`);
    if (my !== acSeq) return false;                  // another aircraft was opened meanwhile
    aircraft = body;
    acFlights = { status: "loading" };
    renderAircraft();
    loadFlights();
    return true;
  } catch (e) {
    if (my === acSeq) renderAircraftStart(e.message);
    return false;
  }
}

// The last flights and the one in progress. pollFlights asks again after a while
async function loadFlights() {
  const my = acSeq, reg = aircraft.registration;
  clearTimeout(acTimer);
  try {
    const body = await getJson(`/api/aircraft/${encodeURIComponent(reg)}/flights`);
    if (my !== acSeq) return;
    acFlights = { status: "ok", ...body };
  } catch (e) {
    if (my !== acSeq) return;
    if (acFlights.status !== "ok") acFlights = { status: "error", error: e.message };
  }
  renderFlights();
  if (flightPop) updateFlightPop();
  acTimer = setTimeout(pollFlights, acFlights.current ? POLL_FLYING : POLL_IDLE);
}

// Only ask again while somebody is looking
function pollFlights() {
  if (activeTab === "aircraft" && !document.hidden && aircraft) loadFlights();
  else acTimer = setTimeout(pollFlights, 5000);
}

// app.js calls this when the tab is opened
function aircraftShown() {
  if (!aircraft && !$("#aircraft-root").children.length) renderAircraftStart();
}

// Tell the server which aircraft to keep recording flights for, once per visit
function watchFlown() {
  const registrations = Object.keys(acStore.flown);
  if (!registrations.length) return;
  fetch("/api/aircraft/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ registrations }) })
    .catch(() => { /* offline: next visit */ });
}

// ---------- Page ----------
function renderAircraftStart(error) {
  const flown = Object.entries(acStore.flown).sort((a, b) => b[1].marked.localeCompare(a[1].marked));
  $("#aircraft-root").innerHTML = `
    <div class="card">
      ${sketch("pictures/aircraft", '<span class="page-pic"></span>')}
      ${error ? `<p class="error">${esc(error)}</p>` : ""}
      <p class="muted ac-start">Search for a registration, for example <button type="button" class="link-plain ac-link" data-open-aircraft="G-RVRM">G-RVRM</button>.</p>
      ${flown.length ? `<h2>Flown on</h2><div class="rtab-group">${flown.map(([reg, f]) =>
        `<button type="button" class="rtab" data-open-aircraft="${esc(reg)}">${esc(reg)} <span class="muted">${esc(f.name || "")}</span></button>`).join("")}</div>` : ""}
    </div>`;
}

// The page of one aircraft
function renderAircraft() {
  const a = aircraft;
  const picture = aircraftPicture(a);
  $("#aircraft-root").innerHTML = `
    <div class="card ac-hero">
      <div class="ac-id">
        <div class="ac-reg">${esc(a.registration)}</div>
        <div class="ac-type">${esc(a.type_name || "Type not known")}</div>
        <button type="button" class="ac-flown" id="ac-flown"></button>
      </div>
      <figure class="ac-figure${picture && picture.drawn ? " paper" : ""}">${picture ? picture.html : ""}
        ${picture && !picture.exact ? "<figcaption>General shape, not this exact type</figcaption>" : ""}</figure>
    </div>
    <div class="ac-grid">
      <div class="card" id="ac-details"></div>
      <div class="card" id="ac-flights"></div>
    </div>
    <p class="muted note">Aircraft: tar1090-db (Mictronics) and adsbdb. Live data: adsb.lol (ODbL) and adsb.fi. Flights: The OpenSky Network and positions recorded by this site.</p>`;
  renderFlown();
  renderDetails();
  renderFlights();
}

// The button that marks an aircraft as flown on
function renderFlown() {
  const on = !!acStore.flown[aircraft.registration], btn = $("#ac-flown");
  btn.setAttribute("aria-pressed", String(on));
  btn.title = on ? "Remove the mark" : "Mark this aircraft as flown on";
  btn.innerHTML = `${acPlaneIcon(18)}<span>${on ? "Flown on this aircraft" : "Mark as flown on"}</span>`;
}

// Set or remove the mark, saved in this browser
function toggleFlown() {
  const a = aircraft, reg = a.registration;
  if (acStore.flown[reg]) delete acStore.flown[reg];
  else acStore.flown[reg] = { type: a.type_code, name: a.type_name, marked: new Date().toISOString() };
  saveStored(AC_KEY, acStore);
  renderFlown();
  watchFlown();
}

// ---------- Details, with your own corrections ----------
function acAge(year) {
  const age = new Date().getFullYear() - year;
  return `${age < 1 ? "Less than 1 year" : age === 1 ? "1 year" : `${age} years`} <small>built ${esc(year)}</small>`;
}

// Age, country, operator and engines. Values entered by the user go before the ones from the server
function renderDetails() {
  const a = aircraft, mine = acStore.edits[a.registration] || {};
  const own = (k) => (mine[k] ? ' <small title="Entered by you, saved in this browser">yours</small>' : "");
  const none = '<span class="muted ac-none">Not known</span>';
  const year = mine.year || a.year, operator = mine.operator || a.operator, engine = mine.engine || a.engine;
  const count = a.engine_count > 1 ? `${a.engine_count} × ` : "";
  const head = (buttons) => `<div class="card-head"><h2>Details</h2><div class="set-actions">${buttons}</div></div>`;
  if (acEditing) {
    const input = (k, label, value, more) => `<label class="set-row"><span>${label}</span><input id="ac-${k}" value="${esc(mine[k] || "")}" placeholder="${esc(value || "")}" ${more}></label>`;
    $("#ac-details").innerHTML = `
      ${head('<button type="button" class="set-btn" data-ac-edit="cancel">Cancel</button><button type="button" class="set-btn" data-ac-edit="save">Save</button>')}
      ${input("year", "Year built", a.year, 'inputmode="numeric" maxlength="4"')}
      ${input("operator", "Operator", a.operator, 'maxlength="60"')}
      ${input("engine", "Engine type", a.engine, 'maxlength="80"')}
      <p class="note muted" id="ac-edit-msg">Saved in this browser. Leave a box empty to use the found value.${a.registration.startsWith("G-")
        ? ' UK build years: <a href="https://www.caa.co.uk/aircraft-register/g-info/" target="_blank" rel="noopener">CAA G-INFO</a>.' : ""}</p>`;
    return;
  }
  $("#ac-details").innerHTML = `
    ${head('<button type="button" class="set-btn" data-ac-edit="open">Edit</button>')}
    <dl class="kv">
      <dt>Age</dt><dd>${year ? acAge(year) + own("year") : none}</dd>
      <dt>Registered in</dt><dd>${a.country ? esc(a.country) : none}</dd>
      <dt>Operator</dt><dd>${operator ? esc(operator) + own("operator") : none}</dd>
      <dt>Engine type</dt><dd>${engine ? `${mine.engine ? "" : count}${esc(engine)}${own("engine")}${mine.engine || a.engine_exact ? "" : " <small>usual for the type</small>"}` : none}</dd>
      ${a.model ? `<dt>Model</dt><dd>${esc(a.model)}</dd>` : ""}
    </dl>`;
}

// The buttons of the edit form: open, save or cancel
function editDetails(action) {
  if (action === "save") {
    const reg = aircraft.registration, year = $("#ac-year").value.trim();
    if (year && !(/^\d{4}$/.test(year) && Number(year) >= 1903 && Number(year) <= new Date().getFullYear())) {
      const msg = $("#ac-edit-msg");
      msg.textContent = "Enter the year as four digits, e.g. 1979.";
      msg.className = "note error";
      return;
    }
    const mine = Object.fromEntries([["year", year && Number(year)], ["operator", $("#ac-operator").value.trim()], ["engine", $("#ac-engine").value.trim()]].filter(([, v]) => v));
    if (Object.keys(mine).length) acStore.edits[reg] = mine; else delete acStore.edits[reg];
    saveStored(AC_KEY, acStore);
  }
  acEditing = action === "open";
  renderDetails();
}

// ---------- Flights ----------
const acTime = (t) => new Date(t * 1000).toISOString().slice(11, 16) + "Z";
const acDay = (t) => new Date(t * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const acMinutes = (min) => (min < 60 ? `${Math.round(min)} min` : `${Math.floor(Math.round(min) / 60)} h ${pad(Math.round(min) % 60)} min`);

// Distance in km between two {lat, lon} places
function acKm(a, b) {
  const h = Math.sin(((b.lat - a.lat) * RAD) / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(((b.lon - a.lon) * RAD) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// How far a flight in progress is: {done, left (km), part (0-1), minutes left}, or null without both airports
function flightProgress(f) {
  if (!f.dep || !f.arr || f.dep.code === f.arr.code) return null;
  const done = acKm(f.dep, f.state), left = acKm(f.state, f.arr);
  return { done, left, part: done / (done + left || 1), minutes: f.state.gs_kt > 50 ? (left / (f.state.gs_kt * 1.852)) * 60 : null };
}

// An airport in the list of flights; with link it opens the airport page
const acPlace = (p, link) => {
  if (!p) return '<b class="muted">Unknown</b>';
  const code = link ? `<button type="button" class="link-plain" data-open-airport="${esc(p.code)}" title="${esc(p.name)}">${esc(p.code)}</button>` : esc(p.code);
  return `<b>${code}</b><small>${esc(p.city || p.name)}</small>`;
};

// The list of flights
function renderFlights() {
  const el = $("#ac-flights");
  if (!el || !acFlights) return;
  const st = acFlights;
  const note = { no_account: "Only flights recorded by this site are listed: the OpenSky history is not set up yet.", error: "The OpenSky history did not answer. Some flights may be missing." }[st.history] || "";
  let body;
  if (st.status === "loading") body = "<p class='muted'>Loading…</p>";
  else if (st.status === "error") body = `<p class="error">Could not load the flights: ${esc(st.error)}</p>`;
  else {
    const c = st.current, rows = [];
    if (c) {
      const p = flightProgress(c);
      rows.push(`
        <button type="button" class="fl-row fl-live" data-flight-open title="Show the live details">
          <span class="fl-when"><span class="fl-badge">In progress</span><small>${esc(c.callsign || "No callsign")}</small></span>
          <span class="fl-end">${acPlace(c.dep)}</span>
          <span class="fl-mid">${p ? `<span class="fl-bar"><i style="width:${(p.part * 100).toFixed(1)}%"></i></span>` : ""}
            <small>${p && p.minutes != null ? `about ${acMinutes(p.minutes)} left` : `since ${acTime(c.start)}`}</small></span>
          <span class="fl-end">${acPlace(c.arr)}</span>
        </button>`);
    }
    st.flights.forEach((f) => rows.push(`
        <div class="fl-row">
          <span class="fl-when"><b>${acDay(f.start)}</b><small>${esc(f.callsign || "")}</small></span>
          <span class="fl-end">${acPlace(f.dep, true)}</span>
          <span class="fl-mid"><small>${acTime(f.start)} – ${acTime(f.end)}</small><small>${acMinutes((f.end - f.start) / 60)}</small></span>
          <span class="fl-end">${acPlace(f.arr, true)}</span>
        </div>`));
    body = rows.length ? `<div class="fl-list">${rows.join("")}</div>` : `<p class="muted">${st.history === "no_account" ? "No flights recorded yet." : "No flights found in the last two weeks."}</p>`;
  }
  const hadFocus = document.activeElement && document.activeElement.matches("[data-flight-open]");
  el.innerHTML = `<div class="card-head"><h2>Last flights</h2></div>${body}
    ${st.live === "error" ? '<p class="muted note">The live position service did not answer, so a flight in progress may be missing.</p>' : ""}
    ${st.status === "ok" && note ? `<p class="muted note">${note}</p>` : ""}`;
  if (hadFocus && $("[data-flight-open]")) $("[data-flight-open]").focus();
}

// ---------- Pop-up: instruments ----------
const polar = (r, deg) => [r * Math.sin(deg * RAD), -r * Math.cos(deg * RAD)].map((v) => v.toFixed(1)).join(" ");

// A round instrument. ticks: [[value, label], ...]; angle(value) in degrees, 0 = up; from: where the coloured arc starts
function dial({ name, value, text, unit, ticks, angle, from }) {
  const marks = ticks.map(([v, label]) => {
    const a = angle(v), [x, y] = polar(35, a).split(" ");
    return `<path class="di-tick" d="M${polar(43, a)}L${polar(48, a)}"/>${label === "" ? "" : `<text class="di-num" x="${x}" y="${y}" dy="3">${label}</text>`}`;
  }).join("");
  let needle = "";
  if (value != null) {
    const a = angle(value), b = angle(from);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    needle = (hi - lo > 1 && from !== null ? `<path class="di-arc" d="M${polar(48, lo)}A48 48 0 ${hi - lo > 180 ? 1 : 0} 1 ${polar(48, hi)}"/>` : "")
      + `<path class="di-needle" d="M${polar(24, a)}L${polar(45, a)}"/>`;
  }
  return `
    <figure class="dial"><svg viewBox="-52 -52 104 104" role="img" aria-label="${esc(name)}: ${esc(text)} ${esc(unit)}">
      <circle class="di-face" r="50"/>${marks}${needle}
      <text class="di-val" y="4">${esc(text)}</text><text class="di-unit" y="15">${esc(unit)}</text></svg>
      <figcaption>${esc(name)}</figcaption></figure>`;
}

// The scale grows with the highest altitude of the flight
function altitudeDial(f) {
  const s = f.state, highest = Math.max(s.alt_ft || 0, ...f.path.map((p) => p[3] || 0));
  const top = [5000, 10000, 20000, 45000].find((v) => highest <= v) || 60000;
  const step = top <= 5000 ? 1000 : top <= 10000 ? 2000 : top <= 20000 ? 5000 : top <= 45000 ? 10000 : 15000;
  const ticks = Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => [i * step, `${(i * step) / 1000}k`.replace("0k", i ? "0k" : "0")]);
  return dial({ name: "Altitude", value: s.alt_ft, text: s.alt_ft == null ? "—" : fmtNum(s.alt_ft), unit: "ft", ticks, from: 0, angle: (v) => -135 + (270 * v) / top });
}

// Climb or descent in feet per minute
function verticalDial(s) {
  const top = Math.abs(s.vs_fpm || 0) > 2000 ? 6000 : 2000, half = top / 2;
  const angle = (v) => -90 + (150 * Math.max(-top, Math.min(top, v))) / top;                // level is on the left, climb turns up
  const ticks = [-top, -half, 0, half, top].map((v) => [v, String(Math.abs(v) / 1000)]);
  const v = s.vs_fpm;
  return dial({ name: v == null || Math.abs(v) < 150 ? "Vertical speed" : v > 0 ? "Climbing" : "Descending", value: v, text: v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${fmtNum(Math.abs(v))}`, unit: "ft/min", ticks, from: 0, angle });
}

// A compass with the direction of flight
function trackDial(s) {
  const ticks = Array.from({ length: 12 }, (_, i) => [i * 30, { 0: "N", 3: "E", 6: "S", 9: "W" }[i] || ""]);
  return dial({ name: "Track", value: s.track, text: fmtDeg(s.track), unit: "true", ticks, from: null, angle: (v) => v });
}

// Speeds as bars on one common scale, and the Mach number
function speedBars(s) {
  const speeds = [["Ground speed", s.gs_kt], ["True airspeed", s.tas_kt], ["Indicated airspeed", s.ias_kt]];
  const highest = Math.max(...speeds.map(([, v]) => v || 0));
  const top = [150, 300, 600].find((v) => highest <= v) || 800;
  const row = (name, v, max, text) => `
    <div class="sp-row"><span>${name}</span><span class="sp-bar">${v == null ? "" : `<i style="width:${Math.min(100, (v / max) * 100).toFixed(1)}%"></i>`}</span><b>${v == null ? '<span class="muted">Not sent</span>' : text}</b></div>`;
  return speeds.map(([name, v]) => row(name, v, top, `${Math.round(v)} kt`)).join("")
    + row("Mach", s.mach, 1, s.mach == null ? "" : `M ${s.mach.toFixed(2)}`)
    + `<p class="muted sp-scale">Speed bars: 0 to ${top} kt. Mach: 0 to 1.</p>`;
}

const SQUAWK = { 7500: "Unlawful interference", 7600: "Radio failure", 7700: "Emergency", 7000: "VFR, Europe", 1200: "VFR, North America" };

// Squawk, position and wind. The emergency codes 7500, 7600 and 7700 stand out
function flightTiles(s) {
  const alarm = /^7[567]00$/.test(s.squawk || "");
  const pos = (v, a, b) => (v == null ? "—" : `${Math.abs(v).toFixed(4)}° ${v >= 0 ? a : b}`);
  const tile = (name, value, sub = "", cls = "") => `<div class="fl-tile ${cls}"><span>${name}</span><b>${value}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  return tile("Squawk", s.squawk ? esc(s.squawk) : "—", SQUAWK[s.squawk] || "", alarm ? "alarm" : "")
    + tile("Latitude", pos(s.lat, "N", "S")) + tile("Longitude", pos(s.lon, "E", "W"))
    + tile("Wind at the aircraft", s.wind ? `${windArrow(s.wind.dir)} ${fmtDeg(s.wind.dir)} / ${Math.round(s.wind.speed_kt)} kt` : "Not sent");
}

// A small arrow that points where the wind blows to
const windArrow = (dir) => `<svg class="w-arrow" viewBox="-8 -8 16 16" width="14" height="14" aria-hidden="true"><path transform="rotate(${(dir + 180) % 360})" d="M0 -7L4.5 0H1.3V7H-1.3V0H-4.5Z"/></svg>`;

// ---------- Pop-up: altitude along the flight ----------
const PROFILE = { w: 600, h: 120, left: 44, right: 8, top: 8, bottom: 20 };

// Scales for the altitude profile: time to x, altitude to y
function profileScale(f) {
  const pts = f.path.filter((p) => p[3] != null);
  const t0 = pts.length ? pts[0][0] : 0, t1 = pts.length ? pts[pts.length - 1][0] : 1;
  const highest = Math.max(1000, ...pts.map((p) => p[3]));
  const step = [500, 1000, 2000, 5000, 10000, 20000].find((s) => highest / s <= 4) || 20000;
  const top = Math.ceil(highest / step) * step;
  const P = PROFILE;
  return { pts, t0, t1, step, top,
    x: (t) => P.left + ((t - t0) / (t1 - t0 || 1)) * (P.w - P.left - P.right),
    y: (a) => P.h - P.bottom - (a / top) * (P.h - P.bottom - P.top) };
}

// Altitude against time as a line
function altitudeProfile(f) {
  const s = profileScale(f), P = PROFILE;
  if (s.pts.length < 3) return "<p class='muted note'>The altitude profile appears after a few minutes of flight.</p>";
  const grid = [];
  for (let a = 0; a <= s.top; a += s.step) grid.push(`<path class="pr-grid" d="M${P.left} ${s.y(a)}H${P.w - P.right}"/><text class="pr-lab" x="${P.left - 6}" y="${s.y(a) + 3}" text-anchor="end">${fmtNum(a)}</text>`);
  const line = s.pts.map((p, i) => `${i ? "L" : "M"}${s.x(p[0]).toFixed(1)} ${s.y(Math.max(0, p[3])).toFixed(1)}`).join("");
  return `
    <div class="profile" id="fl-profile"><svg viewBox="0 0 ${P.w} ${P.h}" role="img" aria-label="Altitude in feet over time">
      ${grid.join("")}
      <path class="pr-area" d="${line}L${s.x(s.t1)} ${s.y(0)}L${s.x(s.t0)} ${s.y(0)}Z"/><path class="pr-line" d="${line}"/>
      <text class="pr-lab" x="${P.left}" y="${P.h - 5}">${acTime(s.t0)}</text><text class="pr-lab" x="${P.w - P.right}" y="${P.h - 5}" text-anchor="end">${acTime(s.t1)}</text>
      <g id="pr-cross" hidden><path class="pr-cross"/><circle class="pr-dot" r="4"/></g></svg>
      <span class="pr-tip" id="pr-tip" hidden></span></div>`;
}

// The value under the mouse
function profileHover(e) {
  const box = e.target.closest && e.target.closest("#fl-profile");
  const cross = $("#pr-cross"), tip = $("#pr-tip");
  if (!cross) return;
  const f = acFlights && acFlights.current;
  cross.toggleAttribute("hidden", !box || !f);
  tip.hidden = !box || !f;
  if (!box || !f) return;
  const r = box.getBoundingClientRect(), s = profileScale(f);
  const x = ((e.clientX - r.left) / r.width) * PROFILE.w;
  const p = s.pts.reduce((best, q) => (Math.abs(s.x(q[0]) - x) < Math.abs(s.x(best[0]) - x) ? q : best));
  cross.querySelector("path").setAttribute("d", `M${s.x(p[0])} ${PROFILE.top}V${PROFILE.h - PROFILE.bottom}`);
  cross.querySelector("circle").setAttribute("transform", `translate(${s.x(p[0])} ${s.y(p[3])})`);
  tip.textContent = `${acTime(p[0])} · ${fmtNum(p[3])} ft`;
  const at = (s.x(p[0]) / PROFILE.w) * r.width;
  tip.style.left = `${Math.max(68, Math.min(r.width - 68, at))}px`;
}

// ---------- Pop-up: map ----------
// Longitudes that never jump at the date line, so the path stays in one piece
function unroll(points) {
  let prev = points.length ? points[0][1] : 0;
  return points.map(([lat, lon]) => {
    prev = lon + 360 * Math.round((prev - lon) / 360);
    return [lat, prev];
  });
}

// The shortest way over the globe between two points
function greatCircle(a, b, n = 40) {
  const v = ([lat, lon]) => [Math.cos(lat * RAD) * Math.cos(lon * RAD), Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD)];
  const p = v(a), q = v(b), w = Math.acos(Math.max(-1, Math.min(1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2])));
  if (w < 1e-4) return [a, b];
  return Array.from({ length: n + 1 }, (_, i) => {
    const s = Math.sin((1 - i / n) * w) / Math.sin(w), t = Math.sin((i / n) * w) / Math.sin(w);
    const [x, y, z] = [0, 1, 2].map((k) => s * p[k] + t * q[k]);
    return [Math.atan2(z, Math.hypot(x, y)) / RAD, Math.atan2(y, x) / RAD];
  });
}

// The path flown, the way still to go, and the aircraft with the winds
function drawFlightMap(f) {
  const pop = flightPop, s = f.state;
  if (typeof L === "undefined") return;
  if (!pop.map) {
    pop.map = fixedMap($("#fl-map"), { latitude_deg: s.lat, longitude_deg: s.lon });
    pop.layer = L.layerGroup().addTo(pop.map);
  }
  const layer = pop.layer.clearLayers(), still = { interactive: false, keyboard: false };
  const here = [s.lat, s.lon];
  const flown = [...f.path.map((p) => [p[1], p[2]]), here];
  if (f.dep) flown.unshift([f.dep.lat, f.dep.lon]);
  const all = unroll(f.arr ? [...flown, ...greatCircle(here, [f.arr.lat, f.arr.lon]).slice(1)] : flown);
  const done = all.slice(0, flown.length), ahead = all.slice(flown.length - 1);
  L.polyline(done, { ...still, color: "#fff", weight: 6, opacity: 0.85 }).addTo(layer);
  L.polyline(done, { ...still, color: "#0b6bcb", weight: 3 }).addTo(layer);
  if (ahead.length > 1) L.polyline(ahead, { ...still, color: "#0b6bcb", weight: 2.5, dashArray: "3 7" }).addTo(layer);
  const place = (p, at) => {
    const w = pop.winds[p.code];
    const wind = w && w.calm ? "Calm" : w && w.dir != null && w.speed_kt ? `${windArrow(w.dir)} ${fmtDeg(w.dir)} ${w.speed_kt} kt` : "";
    L.circleMarker(at, { ...still, radius: 5, color: "#fff", weight: 2, fillColor: "#0b3d91", fillOpacity: 1 }).addTo(layer);
    L.marker(at, { ...still, icon: L.divIcon({ className: "fl-lbl", html: `<span><b>${esc(p.code)}</b>${wind ? `<em>${wind}</em>` : ""}</span>`, iconSize: [120, 34], iconAnchor: [60, -8] }) }).addTo(layer);
  };
  if (f.dep) place(f.dep, all[0]);
  if (f.arr && !(f.dep && f.arr.code === f.dep.code)) place(f.arr, all[all.length - 1]);
  const at = done[done.length - 1];
  L.marker(at, { ...still, zIndexOffset: 500, icon: L.divIcon({ className: "fl-plane", html: `<div style="transform:rotate(${s.track || 0}deg)">${acPlaneIcon(34)}</div>`, iconSize: [34, 34], iconAnchor: [17, 17] }) }).addTo(layer);
  if (s.wind) {
    L.marker(at, { ...still, zIndexOffset: 400, icon: L.divIcon({ className: "fl-lbl", html: `<span><em>${windArrow(s.wind.dir)} ${fmtDeg(s.wind.dir)} ${Math.round(s.wind.speed_kt)} kt</em></span>`, iconSize: [120, 20], iconAnchor: [60, 42] }) }).addTo(layer);
  }
  fitFixed(pop.map, all, 46);
  if (pop.map.getZoom() > 12) pop.map.setZoom(12, { animate: false });
}

// Surface wind at both airports, from their METARs
function loadFlightWinds(f) {
  const pop = flightPop;
  [f.dep, f.arr].filter((p) => p && !(p.code in pop.winds)).forEach(async (p) => {
    pop.winds[p.code] = null;
    const show = (rep) => {
      if (flightPop !== pop) return;
      pop.winds[p.code] = rep.wind;
      if (acFlights.current) drawFlightMap(acFlights.current);
    };
    try { show(await mtLatest(p.code, show)); } catch (e) { /* no wind for this airport */ }
  });
}

// ---------- Pop-up: open, update, close ----------
function openFlightPop() {
  if (!acFlights || !acFlights.current) return;
  const box = $("#flight-dialog");
  box.innerHTML = `
    <div class="tf-pop-card">
      <div class="card-head"><div class="fl-title" id="fl-title"></div><button type="button" class="dialog-x" data-flight-close aria-label="Close">&times;</button></div>
      <div class="fl-route" id="fl-route"></div>
      <div class="fl-body">
        <div class="fl-left"><div class="fl-map" id="fl-map"></div><h3>Altitude <span class="muted">ft</span></h3><div id="fl-alt"></div></div>
        <div class="fl-right"><div class="dials" id="fl-dials"></div><div class="speeds" id="fl-speeds"></div><div class="fl-tiles" id="fl-tiles"></div></div>
      </div>
      <p class="muted note" id="fl-note"></p>
    </div>`;
  flightPop = { map: null, layer: null, winds: {} };
  box.showModal();
  updateFlightPop();
}

// Fill the open pop-up with the newest values
function updateFlightPop() {
  const f = acFlights.current;
  if (!f) {
    $("#fl-note").textContent = "No signal any more: the aircraft has landed or left the area covered. These are the last values received.";
    return;
  }
  const s = f.state, p = flightProgress(f);
  $("#fl-title").innerHTML = `<b>${esc(f.callsign || aircraft.registration)}</b><span class="muted">${esc([f.callsign && f.callsign !== aircraft.registration.replace("-", "") ? aircraft.registration : "", aircraft.type_name].filter(Boolean).join(" · "))}</span><span class="fl-badge">In progress</span>`;
  $("#fl-route").innerHTML = `
    <span class="fl-end">${acPlace(f.dep)}</span>
    <span class="fl-mid">${p ? `<span class="fl-bar big"><i style="width:${(p.part * 100).toFixed(1)}%"></i><span class="fl-pos" style="left:${(p.part * 100).toFixed(1)}%">${acPlaneIcon(24)}</span></span>` : ""}
      <small>${p ? `${fmtNum(p.done / 1.852)} NM flown · ${fmtNum(p.left / 1.852)} NM${p.minutes != null ? `, about ${acMinutes(p.minutes)}` : ""} to go` : `In the air since ${acTime(f.start)}`}</small></span>
    <span class="fl-end">${acPlace(f.arr)}</span>`;
  $("#fl-dials").innerHTML = altitudeDial(f) + verticalDial(s) + trackDial(s);
  $("#fl-speeds").innerHTML = speedBars(s);
  $("#fl-tiles").innerHTML = flightTiles(s);
  $("#fl-alt").innerHTML = altitudeProfile(f);
  const guess = [f.dep && f.dep_expected ? "departure" : "", f.arr ? "destination" : ""].filter(Boolean).join(" and ");
  $("#fl-note").textContent = `Received at ${new Date(s.time * 1000).toISOString().slice(11, 19)}Z, updated every ${POLL_FLYING / 1000} seconds.`
    + (guess ? ` The ${guess} ${guess.includes(" and ") ? "are" : "is"} the usual one for this callsign, not confirmed.` : "")
    + " Distances are in a straight line. Not for navigation.";
  drawFlightMap(f);
  loadFlightWinds(f);
}

// The dialog's close event: throw the map away
function flightPopClosed() {
  if (flightPop && flightPop.map) flightPop.map.remove();
  flightPop = null;
}

// ---------- Events ----------
document.addEventListener("click", (e) => {
  const t = e.target;
  const open = t.closest("[data-open-aircraft]");
  if (open) { openAircraft(open.dataset.openAircraft); return; }
  if (t.closest("#ac-flown")) { toggleFlown(); return; }
  const edit = t.closest("[data-ac-edit]");
  if (edit) { editDetails(edit.dataset.acEdit); return; }
  if (t.closest("[data-flight-open]")) { openFlightPop(); return; }
  if (t.closest("[data-flight-close]") || t.id === "flight-dialog") document.getElementById("flight-dialog").close();      // the dialog itself: its backdrop
});
document.addEventListener("pointermove", (e) => { if (flightPop) profileHover(e); });
document.getElementById("flight-dialog").addEventListener("close", flightPopClosed);
