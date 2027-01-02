// Map tab: the journey planner. Airports and points on the map become the stops of a route, with track, distance,
// time and fuel for every leg. Loaded after point.js and minimums.js, and before app.js. It only defines things.

const JOURNEY_KEY = "aviation.journey.v1";        // the route is kept in this browser
const JR_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="5" cy="19" r="2.6" fill="currentColor"/><circle cx="19" cy="5" r="2.6" fill="currentColor"/><path d="M8.5 19H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h6.5" stroke-dasharray="3.2 3.4"/></svg>';
const JR_MAX = 30;                                // stops
const JR_SNAP = 18;                               // a pin dropped this close to an airport, in pixels, lands on it
const EARTH_NM = 3440.065;
// The numbers that can be filled in below the list. An empty wind or fuel field is left out of the sums
const JR_INPUTS = [
  { key: "speed", label: "Airspeed", unit: "kt", title: "True airspeed in knots", min: 20, max: 700 },
  { key: "windDir", label: "Wind from", unit: "°", title: "Direction the wind comes from, in degrees true", min: 0, max: 360 },
  { key: "windKt", label: "Wind", unit: "kt", title: "Wind speed at your cruising level in knots", min: 0, max: 250 },
  { key: "fuel", label: "Fuel Burn", unit: "L/h", title: "Fuel burn per hour", min: 0.1, max: 20000 },
];

// The units to choose from. Speeds are always in knots, and the fuel burn is always stored in litres
const JR_UNITS = {
  km: { text: "km", perNm: 1.852, fuel: "L", litres: 1 },
  nm: { text: "nm", perNm: 1, fuel: "L", litres: 1 },
  mi: { text: "mi", perNm: 1.150779, fuel: "gal", litres: 3.785412 },      // US gallons
};
const jrUnit = () => JR_UNITS[journey.unit];

let journeyOn = false, journeyBtn = null;
let journey = loadJourney();                      // {stops: [{lat, lon, name, code, ident, freq}], unit, speed, windDir, windKt, fuel}
const jrWeather = {};                             // {ICAO code: {rep, runways}}, for the personal minimums

// What was saved, without anything that does not belong there
function loadJourney() {
  const old = loadStored(JOURNEY_KEY, {});
  const stops = (Array.isArray(old.stops) ? old.stops : []).filter((s) => s && Math.abs(s.lat) <= 90 && Math.abs(s.lon) <= 180).slice(0, JR_MAX);
  const numbers = Object.fromEntries(JR_INPUTS.map((i) => [i.key, jrNumber(i, old[i.key])]));
  return { ...numbers, speed: numbers.speed ?? 100, unit: old.unit in JR_UNITS ? old.unit : "nm", stops };
}
function jrNumber(input, value) {
  const n = value === "" || value == null ? NaN : Number(value);
  return n >= input.min && n <= input.max ? n : null;
}

// ---------- Distances, tracks and wind ----------
function jrDistance(a, b) {
  const h = Math.sin(((b.lat - a.lat) * RAD) / 2) ** 2
    + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(((b.lon - a.lon) * RAD) / 2) ** 2;
  return 2 * EARTH_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// The true direction from a to b
function jrBearing(a, b) {
  const d = (b.lon - a.lon) * RAD;
  const y = Math.sin(d) * Math.cos(b.lat * RAD);
  const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos(d);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

// The point at part f (0 to 1) of the shortest way from a to b
function jrBetween(a, b, f) {
  const d = jrDistance(a, b) / EARTH_NM;
  if (d < 1e-9) return { lat: a.lat, lon: a.lon };
  const p = Math.sin((1 - f) * d) / Math.sin(d), q = Math.sin(f * d) / Math.sin(d);
  const x = p * Math.cos(a.lat * RAD) * Math.cos(a.lon * RAD) + q * Math.cos(b.lat * RAD) * Math.cos(b.lon * RAD);
  const y = p * Math.cos(a.lat * RAD) * Math.sin(a.lon * RAD) + q * Math.cos(b.lat * RAD) * Math.sin(b.lon * RAD);
  const z = p * Math.sin(a.lat * RAD) + q * Math.sin(b.lat * RAD);
  return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lon: Math.atan2(y, x) / RAD };
}

// One leg: {nm, track, heading, hours}. The track is measured halfway, as with a protractor on a chart.
// heading is null without a wind; hours is null when the wind is too strong to fly the leg
function jrLeg(a, b) {
  const nm = jrDistance(a, b), track = jrBearing(jrBetween(a, b, 0.5), b), tas = journey.speed;
  if (!journey.windKt || journey.windDir == null) return { nm, track, heading: null, hours: nm / tas };
  const from = (journey.windDir - track) * RAD;
  const side = (journey.windKt * Math.sin(from)) / tas;
  const ground = Math.abs(side) < 1 ? tas * Math.sqrt(1 - side * side) - journey.windKt * Math.cos(from) : 0;
  if (ground < 1) return { nm, track, heading: null, hours: null };
  return { nm, track, heading: (track + Math.asin(side) / RAD + 360) % 360, hours: nm / ground };
}
const jrLegs = () => journey.stops.slice(1).map((b, i) => jrLeg(journey.stops[i], b));

// A distance in the chosen unit
function jrFar(nm) {
  const d = nm * jrUnit().perNm;
  return `${d < 99.95 ? d.toFixed(1) : fmtNum(d)} ${jrUnit().text}`;
}
// What a field shows for a stored number: only the fuel burn depends on the unit
function jrShown(key) {
  const n = journey[key];
  return n == null ? "" : key === "fuel" ? String(Number((n / jrUnit().litres).toFixed(1))) : String(n);
}
function jrTime(hours) {
  const min = Math.round(hours * 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${pad(min % 60)} min`;
}

// ---------- Switching it on and off ----------
function addJourneyControl(parent) {
  journeyBtn = mapButton("map-btn", "Journey planner", sketch("icons/journey", JR_ICON), parent);
  setPressed(journeyBtn, false);
  journeyBtn.addEventListener("click", () => setJourneyMode(!journeyOn));
}

// While it is on, a click on the map or on an airport adds a stop. The other layers stay available, except Waypoint
function setJourneyMode(on) {
  if (on === journeyOn) return;
  if (on) {
    if (pointOn) setPointMode(false);
    closePanel();
  }
  setDaylight(false);                        // the night needs the whole world, a route a close view
  dayBtn.disabled = on;
  journeyOn = on;
  bigMap.attributionControl[on ? "addAttribution" : "removeAttribution"](AIR_ATTR);      // for the waypoints
  setPressed(journeyBtn, on);
  bigMap.getContainer().classList.toggle("picking", on);
  bigMap.closePopup();
  if (on) {
    openJourneyPanel();
    drawJourney();
    fitJourney();
    loadWaypoints();
  } else {
    mapLayers.journey.clearLayers();
    setMapNote("journey", "");
    loadWaypoints();                         // takes them off the map, unless airspace shows them
    closePanel();
  }
}

// Take over the speed and fuel burn of the chosen aircraft. One without any keeps what is filled in
function journeyAircraft({ cruise, burn }) {
  if (cruise == null && burn == null) return;
  if (cruise != null) journey.speed = cruise;
  journey.fuel = burn;                            // also when it is not known: another aircraft's burn would be wrong
  saveStored(JOURNEY_KEY, journey);
  document.querySelectorAll("[data-jr-in]").forEach((i) => { i.value = jrShown(i.dataset.jrIn); });
}

// ---------- Changing the route ----------
// Every change ends here: save, and draw the map and the list again
function journeyChanged() {
  saveStored(JOURNEY_KEY, journey);
  drawJourney();
  journeyRefresh();
}

// place: an airport marker's data, a waypoint, or just a position. at: where in the route, otherwise at the end
function addStop(place, at = journey.stops.length) {
  const { stops } = journey, last = stops[stops.length - 1];
  if (stops.length >= JR_MAX) { jrSay(`A route can have ${JR_MAX} stops.`); return; }
  const stop = jrStop(place);
  if (at === stops.length && last && last.lat === stop.lat && last.lon === stop.lon) return;      // a double click
  jrSay("");
  stops.splice(at, 0, stop);
  journeyChanged();
  if (!stop.name) jrFindName(stop);
}

const jrStop = (p) => ({
  lat: Math.max(-90, Math.min(90, p.lat)), lon: Math.max(-180, Math.min(180, p.lon ?? p.lng)),
  name: p.name || "", code: p.ident ? p.icao || p.ident : "", ident: p.ident || "", freq: p.freq || "",
});
// A beacon or VFR point as a stop
const jrWaypoint = (w) => ({ lat: w.lat, lon: w.lon, name: [w.ident, w.name].filter(Boolean).join(" ") || "Waypoint", freq: w.freq });

// The name of the place at a point on the map
function jrFindName(stop) {
  const { lat, lon } = stop;
  getJson(`/api/point/place?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`).then((p) => p.name || "Open water", () => "").then((name) => {
    if (!name || !journey.stops.includes(stop) || stop.lat !== lat || stop.lon !== lon) return;      // moved or removed meanwhile
    stop.name = name;
    saveStored(JOURNEY_KEY, journey);
    journeyRefresh();
  });
}

// A pin was dropped: on an airport, a beacon or VFR point, or somewhere else
function jrDropped(i) {
  const old = journey.stops[i], pt = bigMap.latLngToContainerPoint([old.lat, old.lon]);
  const near = [...bigAirports, ...wpData.map(jrWaypoint)].map((to) => ({ to, px: pt.distanceTo(bigMap.latLngToContainerPoint([to.lat, to.lon])) }))
    .filter((x) => x.px <= JR_SNAP).sort((a, b) => a.px - b.px)[0];
  const stop = journey.stops[i] = jrStop(near ? near.to : { lat: old.lat, lon: old.lon });
  journeyChanged();
  if (!stop.name) jrFindName(stop);
}

// ---------- On the map ----------
function drawJourney() {
  const layer = mapLayers.journey;
  layer.clearLayers();
  if (!journeyOn) return;
  const lines = L.layerGroup().addTo(layer);
  jrDrawLines(lines);
  journey.stops.forEach((s, i) => {
    // The tip of the pin points at the place, or at the top edge of an airport's tag
    const html = `<svg viewBox="0 0 26 34" width="26" height="34" aria-hidden="true"><path d="M13 33S25 20.5 25 12.5a12 12 0 0 0-24 0C1 20.5 13 33 13 33z" fill="#f5c518" stroke="#14202b" stroke-width="1.3"/><text x="13" y="17.3" text-anchor="middle">${i + 1}</text></svg>`;
    L.marker([s.lat, s.lon], {
      icon: L.divIcon({ className: "jr-pin", html, iconSize: [26, 34], iconAnchor: [13, s.ident ? 45 : 33] }),
      draggable: true, zIndexOffset: 1000, title: `${s.code || s.name || "Point"}: drag to move`,
    }).on("drag", (e) => {
      const p = e.target.getLatLng();
      Object.assign(s, jrStop({ lat: p.lat, lon: p.lng }));
      lines.clearLayers();
      jrDrawLines(lines);
      jrDrawList();
    }).on("dragend", () => jrDropped(i)).addTo(layer);
  });
  setMapNote("journey", journey.stops.length < 2 ? "Click airports or places on the map to add stops" : "");
}

// The route along the shortest way, with track and distance on every leg that is long enough on screen
function jrDrawLines(group) {
  jrLegs().forEach((leg, i) => {
    const a = journey.stops[i], b = journey.stops[i + 1], parts = Math.max(1, Math.ceil(leg.nm / 50)), path = [];
    for (let k = 0; k <= parts; k++) {
      const p = jrBetween(a, b, k / parts), before = path[k - 1];
      if (before) p.lon += 360 * Math.round((before[1] - p.lon) / 360);      // no jump at the date line
      path.push([p.lat, p.lon]);
    }
    L.polyline(path, { color: "#14202b", weight: 6, opacity: 0.55, interactive: false }).addTo(group);
    L.polyline(path, { color: "#f5c518", weight: 3, interactive: false }).addTo(group);
    L.polyline(path, { weight: 18, opacity: 0, bubblingMouseEvents: false })      // wide and invisible: easy to hit
      .on("click", (e) => addStop(e.latlng, i + 1)).addTo(group);
    const px = (s) => bigMap.latLngToContainerPoint([s.lat, s.lon]);
    if (px(a).distanceTo(px(b)) < 130) return;
    const mid = jrBetween(a, b, 0.5);
    L.marker([mid.lat, mid.lon], { icon: L.divIcon({ className: "jr-leg", html: `<span>${fmtDeg(leg.track)} · ${jrFar(leg.nm)}</span>`, iconSize: [0, 0] }), interactive: false, keyboard: false, zIndexOffset: 900 }).addTo(group);
  });
}

// Bring the whole route into view, unless it is already there
function fitJourney() {
  if (!journey.stops.length) return;
  const box = L.latLngBounds(journey.stops.map((s) => [s.lat, s.lon]));
  if (bigMap.getBounds().contains(box)) return;
  const size = bigMap.getSize(), phone = size.x <= 700;
  bigMap.fitBounds(box, { paddingTopLeft: [60, 60], paddingBottomRight: phone ? [30, size.y * 0.5] : [370, 40], maxZoom: 11 });
}

// ---------- In the sidebar ----------
function openJourneyPanel() {
  const el = panelElement();
  el.setAttribute("aria-label", "Journey planner");
  el.classList.add("journey", "open");
  el.inert = false;
  el.innerHTML = `
    <section class="pn-sec jr-head"><div class="pn-top"><b class="pt-name">Journey</b>
      <div class="tf-seg jr-units" role="group" aria-label="Unit of distance">${Object.entries(JR_UNITS).map(([k, u]) => `<button type="button" data-jr-unit="${k}">${u.text}</button>`).join("")}</div><button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div></section>
    <div class="jr-list"></div>
    <div class="jr-bar"><form class="jr-add" autocomplete="off" hidden><input name="code" maxlength="10" placeholder="Add airport, e.g. EGLL" aria-label="Add an airport by its code" spellcheck="false"><button type="submit" class="set-btn">Add</button></form>
      <button type="button" class="jr-plane" data-jr-add aria-expanded="false" title="Add an airport by its code" aria-label="Add an airport by its code"><svg viewBox="0 0 32 32" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="${PLANE_PATH}"/></svg></button></div>
    <div class="jr-say" role="status" hidden></div>
    <div class="jr-in">${JR_INPUTS.map((i) => `<label title="${i.title}"><span>${i.label}</span><span class="jr-box"><input type="number" inputmode="decimal" step="any" min="${i.min}" max="${i.max}" data-jr-in="${i.key}" value="${jrShown(i.key)}" placeholder="–"><i>${i.unit}</i></span></label>`).join("")}</div>
    <div class="jr-total"></div>`;
  // Escape closes the small box first, not the whole planner
  el.querySelector(".jr-add").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); jrAddBox(false); } });
  jrShowUnit();
  journeyRefresh();
}

// Show the chosen unit in the sidebar
function jrShowUnit() {
  document.querySelectorAll("[data-jr-unit]").forEach((b) => {
    b.classList.toggle("active", b.dataset.jrUnit === journey.unit);
    b.setAttribute("aria-pressed", String(b.dataset.jrUnit === journey.unit));
  });
  const fuel = $('[data-jr-in="fuel"]');
  fuel.value = jrShown("fuel");
  fuel.nextElementSibling.textContent = `${jrUnit().fuel}/h`;
}

// The box for airport codes pops up above the small plane
function jrAddBox(open) {
  const form = $("#ap-panel .jr-add"), plane = $("#ap-panel .jr-plane");
  form.hidden = !open;
  plane.setAttribute("aria-expanded", String(open));
  jrSay("");
  (open ? form.elements.code : plane).focus();
}

// A message below the box for airport codes
function jrSay(text) {
  const el = $("#ap-panel .jr-say");
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
}

// Draw the list again, and look up what the minimums need. map.js calls this every minute too
function journeyRefresh() {
  if (!journeyOn) return;
  jrDrawList();
  if (!minAny()) return;
  new Set(journey.stops.map((s) => s.code).filter((c) => aptWeather[c])).forEach((code) => {
    const keep = (rep, runways) => { jrWeather[code] = { rep, runways }; if (journeyOn) jrDrawList(); };
    Promise.all([mtLatest(code), tfAirport(code)]).then(([rep, a]) => keep(rep, a.runways), () => { /* no sign for this stop */ });
  });
}

// The frequency of a beacon, or the flight category of an airport and whether it is within the personal minimums
function jrStopWeather(s) {
  if (s.freq) return `<span class="jr-cat jr-freq">${esc(s.freq)}</span>`;
  const wx = s.code && aptWeather[s.code];
  if (!wx) return "";
  const known = minAny() && jrWeather[s.code];
  const v = known && minVerdict(known.rep, minChecks(known.rep, known.runways));
  return `<span class="jr-cat" style="${mtLook(...wx).style}" title="METAR ${esc(mtAge({ obs_epoch: wx[1] }))}">${esc(wx[0] || "METAR")}</span>
    ${v ? `<i class="min-mark ${v.state}" role="img" title="${esc(v.text)}" aria-label="${esc(v.text)}">${MIN_MARK[v.state]}</i>` : ""}`;
}

function jrDrawList() {
  const list = $("#ap-panel .jr-list"), total = $("#ap-panel .jr-total");
  if (!list) return;
  const { stops, fuel } = journey, legs = jrLegs();
  // Drawing again would lose the keyboard focus
  const held = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  const legRow = (leg) => `<div class="jr-info" title="True track${leg.heading != null ? ", true heading into the wind" : ""}, distance and time">${[
    `TRK ${fmtDeg(leg.track)}`, leg.heading != null ? `HDG ${fmtDeg(leg.heading)}` : "", jrFar(leg.nm),
    leg.hours == null ? "wind too strong" : jrTime(leg.hours)].filter(Boolean).join(" · ")}</div>`;
  list.innerHTML = stops.map((s, i) => `
    ${i ? legRow(legs[i - 1]) : ""}
    <div class="jr-stop"><span class="jr-no">${i + 1}</span>
      ${s.code ? `<button type="button" class="link-plain jr-name" data-open-airport="${esc(s.ident)}" title="Open ${esc(s.name)}"><b>${esc(s.code)}</b> ${esc(s.name)}</button>`
    : `<span class="jr-name" title="${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}">${esc(s.name || `${s.lat.toFixed(3)}, ${s.lon.toFixed(3)}`)}</span>`}
      ${jrStopWeather(s)}
      ${i ? `<button type="button" class="jr-btn" data-jr-up="${i}" title="Move up" aria-label="Move stop ${i + 1} up">↑</button>` : ""}
      <button type="button" class="jr-btn" data-jr-del="${i}" title="Remove" aria-label="Remove stop ${i + 1}">×</button></div>`).join("")
    || '<p class="muted note">Click airports or places on the map. Drag a pin to move it, or click the line to add a stop in between.</p>';
  if (held && (held.jrUp || held.jrDel)) {
    const same = list.querySelector(held.jrUp ? `[data-jr-up="${held.jrUp}"]` : `[data-jr-del="${Math.min(held.jrDel, stops.length - 1)}"]`);
    if (same) same.focus();
  }

  const nm = legs.reduce((sum, l) => sum + l.nm, 0);
  const hours = legs.some((l) => l.hours == null) ? null : legs.reduce((sum, l) => sum + l.hours, 0);
  total.innerHTML = stops.length < 1 ? "" : `
    ${legs.length ? `<div class="jr-sum"><b>${jrFar(nm)}</b><b>${hours == null ? "—" : jrTime(hours)}</b>${fuel && hours != null ? `<b>${fmtNum(Math.ceil((hours * fuel) / jrUnit().litres))} ${jrUnit().fuel}</b>` : ""}</div>` : ""}
    <div class="jr-foot"><span class="muted">${journey.windKt && journey.windDir != null ? "True degrees" : "True degrees, no wind"}${fuel ? ", no reserve" : ""}</span>
      ${legs.length ? '<button type="button" class="set-btn" data-jr-reverse>Reverse</button>' : ""}<button type="button" class="set-btn" data-jr-clear>Clear</button></div>`;
}

// ---------- Buttons and fields ----------
document.addEventListener("click", (e) => {
  const unit = e.target.closest("[data-jr-unit]");
  if (unit) {
    journey.unit = unit.dataset.jrUnit;
    jrShowUnit();
    journeyChanged();
    return;
  }
  if (e.target.closest("[data-jr-add]")) { jrAddBox($("#ap-panel .jr-add").hidden); return; }
  const b = e.target.closest("[data-jr-up], [data-jr-del], [data-jr-reverse], [data-jr-clear]");
  if (!b) return;
  const { stops } = journey, { jrUp, jrDel } = b.dataset;
  if (jrUp) stops.splice(jrUp - 1, 0, ...stops.splice(jrUp, 1));
  else if (jrDel) stops.splice(jrDel, 1);
  else if ("jrReverse" in b.dataset) stops.reverse();
  else journey.stops = [];
  jrSay("");
  journeyChanged();
});

document.addEventListener("input", (e) => {
  const input = JR_INPUTS.find((i) => i.key === e.target.dataset.jrIn);
  if (!input) return;
  const typed = e.target.value, n = jrNumber(input, typed && input.key === "fuel" ? typed * jrUnit().litres : typed);
  if (n == null && input.key === "speed") return;            // the last speed counts until the new one is complete
  journey[input.key] = n;
  saveStored(JOURNEY_KEY, journey);
  jrDrawList();
});
// Leaving a field shows the number that is being used
document.addEventListener("change", (e) => {
  const key = e.target.dataset.jrIn;
  if (key) e.target.value = jrShown(key);
});

document.addEventListener("submit", async (e) => {
  if (!e.target.matches(".jr-add")) return;
  e.preventDefault();
  const input = e.target.elements.code, code = input.value.trim().toUpperCase();
  if (!code) return;
  try {
    const a = (await getJson(`/api/airports/${encodeURIComponent(code)}`)).airport;
    if (!journeyOn) return;
    if (a.latitude_deg == null) throw new Error("This airport has no position.");
    addStop({ ident: a.ident, icao: a.icao_code, name: a.name, lat: a.latitude_deg, lon: a.longitude_deg });
    input.value = "";
    jrAddBox(false);
    fitJourney();
  } catch (err) { jrSay(err.message); }
});
