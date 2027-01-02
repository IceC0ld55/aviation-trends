// Airport tab: key information, runways, frequencies, the airport map with moving wind, and the suggested circuit.
// Loaded before app.js, so it only defines things. Helpers from app.js (current, baseTiles, ...) are used
// inside functions, which run once every file has loaded. The runway diagram pop-up is in diagram.js.

// ---------- State ----------
let selectedRwy = 0;             // index into current.runways
let clockTimer = null;
let airportMap = null, rwyLayer = null;
let taxi = { status: "idle" };   // taxiway data: idle | loading | ok | error
let circuit = { status: "idle", data: null, note: "", runway: null, map: null, layer: null };

// Wind from the latest METAR: {dir, speed_kt, gust_kt, variable, calm, time} or null. metar.js sets it.
const WIND_KEY = "aviation.wind.v1";
let wind = null;
let windOn = true;
try { windOn = localStorage.getItem(WIND_KEY) !== "off"; } catch (e) { /* private mode: keep it on */ }

const RWY_ICON = '<svg viewBox="0 0 44 24" width="44" height="24" aria-hidden="true"><rect width="44" height="24" rx="4" fill="#5b9a45"/><path d="M12 12V2M30 12V22" stroke="#8a939c" stroke-width="4"/><rect x="2" y="7.5" width="40" height="9" rx="1" fill="#343a41"/><path d="M5 10h4M5 12h4M5 14h4M35 10h4M35 12h4M35 14h4" stroke="#fff"/><path d="M12 12h20" stroke="#fff" stroke-width="1.4" stroke-dasharray="4 3"/></svg>';

// Circuits are unlikely at big airports, so those only get the circuit card if they are on the list in Settings
const hasCircuit = () => current.runways.length > 0
  && (current.airport.type !== "large_airport" || settings.circuits.some((c) => c.code === current.airport.ident));

// ---------- Names ----------
function surfaceName(s) {
  const u = (s || "").toUpperCase();
  if (!u) return "—";
  if (/^ASP/.test(u)) return "Asphalt";
  if (/^CON/.test(u)) return "Concrete";
  if (/^(GRAV|GRV|GVL)/.test(u)) return "Gravel";
  if (/^(GRA|GRS|TURF)/.test(u)) return "Grass";
  return s;
}

const FREQ_NAMES = {
  ATIS: "ATIS", CLD: "Clearance", CLR: "Clearance", GND: "Ground", TWR: "Tower",
  DEP: "Departure", APP: "Approach", ARR: "Arrival", DIR: "Director", ACC: "Area control",
  AFIS: "AFIS", CTAF: "CTAF", UNICOM: "Unicom", FSS: "Flight service", RDO: "Radio",
  RMP: "Ramp", "A/D": "Air/Ground", EMR: "Emergency", OTH: "Other",
};
const FREQ_ORDER = ["ATIS", "CLD", "CLR", "GND", "TWR", "DEP", "APP", "ARR", "DIR", "ACC", "AFIS", "CTAF", "UNICOM", "FSS", "RDO"];
const freqRank = (t) => {
  const i = FREQ_ORDER.indexOf(t);
  return i === -1 ? 99 : i;
};

// ---------- Page ----------
function renderAirport(data) {
  if (airportMap) airportMap.remove();
  if (circuit.map) circuit.map.remove();
  airportMap = rwyLayer = wind = null;
  circuit = { status: "loading", data: null, note: "", runway: null, map: null, layer: null };
  taxi = { status: "idle" };
  selectedRwy = 0;
  current = data;
  resetDiagram();

  const a = data.airport;
  const tz = a.timezone;
  const fir = a.fir
    ? `${esc(a.fir)} <small>${esc(a.fir_name || "")}</small>`
    : `—`;

  $("#ap-title").innerHTML = airportTitle(a);

  const freqs = [...data.frequencies].sort(
    (x, y) => freqRank(x.type) - freqRank(y.type) || (x.frequency_mhz ?? 0) - (y.frequency_mhz ?? 0)
  );
  const freqRows = freqs.map((f) => {
    const typeU = (f.type || "").toUpperCase();
    const desc = f.description && f.description.toUpperCase() !== typeU ? esc(f.description) : "<span class='muted'>—</span>";
    return `<tr><td>${esc(FREQ_NAMES[f.type] || f.type || "Other")}</td><td>${desc}</td>
            <td class="num mhz">${f.frequency_mhz != null ? f.frequency_mhz.toFixed(3) : "—"}</td></tr>`;
  }).join("");

  const sources = (data.sources || []).map((s) => {
    const when = s.retrieved_at ? ` · retrieved ${new Date(s.retrieved_at).toLocaleDateString("en-GB")}` : "";
    const name = /^https?:\/\//.test(s.url || "")
      ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a>`
      : esc(s.name);
    return `<li>${name} <span class="muted">— ${esc(s.used_for)}${when}</span></li>`;
  }).join("") + `
    <li><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>
        <span class="muted">— taxiways, aprons, built-up areas and map data (ODbL)</span></li>
    <li><a href="https://www.openaip.net" target="_blank" rel="noopener">openAIP</a>
        <span class="muted">— circuit directions (CC BY-NC 4.0)</span></li>
    <li><a href="https://carto.com/attributions" target="_blank" rel="noopener">CARTO</a>
        <span class="muted">— basemap tiles</span></li>
    <li><a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a> <span class="muted">— map library</span></li>`;

  const withCircuit = hasCircuit();
  const runwayCard = `
    <div class="card">
      <div class="card-head">
        <h2>Runway info</h2>
        ${data.runways.length ? `<button type="button" id="open-diagram" class="diagram-btn" title="Open the runway diagram" aria-label="Open the runway diagram">${sketch("icons/runway", RWY_ICON)}</button>` : ""}
      </div>
      <div id="rwy-table"></div>
      <p class="muted note">Headings are true, not magnetic.</p>
    </div>`;
  const circuitCard = `
    <div class="card">
      <div class="card-head"><h2>Suggested circuit</h2><div class="rtab-group" id="circuit-tabs"></div></div>
      <div class="circuit-map" id="circuit-map"></div>
      <div id="circuit-info"></div>
    </div>`;

  $("#airport-result").innerHTML = `
    <div class="ap-grid">
      <div class="ap-col">
        <div class="card">
          <h2>Key information</h2>
          <dl class="kv">
            <dt>FIR</dt><dd>${fir}</dd>
            <dt>Country</dt><dd>${esc(a.country_name || a.iso_country)}</dd>
            <dt>Latitude</dt><dd>${dms(a.latitude_deg, "N", "S")} <small>${a.latitude_deg != null ? a.latitude_deg.toFixed(4) : ""}</small></dd>
            <dt>Longitude</dt><dd>${dms(a.longitude_deg, "E", "W")} <small>${a.longitude_deg != null ? a.longitude_deg.toFixed(4) : ""}</small></dd>
            <dt>Elevation</dt><dd>${esc(a.elevation_ft)} ft <small>${esc(a.elevation_m)} m</small></dd>
            <dt>Local time</dt><dd><span id="local-time">${tz ? "--:--:--" : "—"}</span> <small>${tz ? esc(tz.abbr) : ""}</small></dd>
            <dt>UTC / Zulu</dt><dd><span id="utc-time">--:--:--</span> <small>Z</small></dd>
            <dt>Time offset</dt><dd>${tz ? `${fmtOffset(tz.offset_minutes)} <small>${diffText(tz.offset_minutes)}</small>` : "—"}</dd>
          </dl>
        </div>

        ${withCircuit ? runwayCard : ""}

        <div class="card freq-card">
          <h2>Frequencies</h2>
          <div class="table-scroll">
            ${freqs.length
              ? `<table><thead><tr><th>Service</th><th>Name</th><th class="num">MHz</th></tr></thead><tbody>${freqRows}</tbody></table>`
              : "<p class='muted pad'>No frequency data.</p>"}
          </div>
        </div>
      </div>

      <div class="ap-col">
        <div class="card">
          <h2>Airport map</h2>
          <div class="ap-map" id="ap-map" tabindex="0" title="Open this airport on the Map tab"></div>
          <div class="wind-bar">
            <span class="muted">Wind</span> <b id="wind-text"></b>
            <button type="button" id="wind-toggle" class="rtab" title="Show or hide the wind on the map"></button>
          </div>
        </div>

        ${withCircuit ? circuitCard : runwayCard}
      </div>
    </div>

    <div class="card sources">
      <h2>Sources</h2>
      <ul>${sources}</ul>
      <p class="disclaimer">Community-maintained data for learning and planning only. Not for navigation. Always check the official AIP and current charts.</p>
    </div>`;

  renderRunwayTable();
  initAirportMap();
  updateWind();

  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);
  tickClock();

  loadTaxiways(a.ident);
  if (withCircuit) loadCircuit(a.ident);
  renderCircuit();
}

// ---------- Clock ----------
function tickClock() {
  const tz = current && current.airport.timezone;
  const local = $("#local-time");
  const utc = $("#utc-time");
  if (!utc) return;
  const fmt = (zone) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
  utc.textContent = fmt("UTC");
  if (tz && local) local.textContent = fmt(tz.name);
}

// ---------- Runway table ----------
function renderRunwayTable() {
  const host = $("#rwy-table");
  if (!host) return;
  const rows = current.runways.map((r, i) => `
    <tr data-rwy="${i}" class="${i === selectedRwy ? "active" : ""}">
      <td><b>${esc(r.le_ident)} / ${esc(r.he_ident)}</b></td>
      <td>${fmtDeg(r.le_heading_deg_true)} / ${fmtDeg(r.he_heading_deg_true)}</td>
      <td>${esc(r.length_m)} m</td>
      <td>${esc(r.width_m)} m</td>
      <td>${esc(surfaceName(r.surface))}</td>
    </tr>`).join("");
  host.innerHTML = rows
    ? `<table class="rwy-table"><tr><th>Runway</th><th>Heading</th><th>Length</th><th>Width</th><th>Surface</th></tr>${rows}</table>`
    : "<p class='muted'>No runway data.</p>";
}

// Show another runway in the table, on the map and in the diagram
function selectRunway(i) {
  selectedRwy = i;
  renderRunwayTable();
  drawRunways();
  renderDiagram();
}

// ---------- Taxiway data (OpenStreetMap), used by the map and the diagram ----------
async function loadTaxiways(ident) {
  taxi = { status: "loading" };
  renderDiagram();
  let next;
  try {
    next = { status: "ok", data: await getJson(`/api/airports/${encodeURIComponent(ident)}/taxiways`) };
  } catch (e) {
    next = { status: "error", error: e.message };
  }
  if (!current || current.airport.ident !== ident) return;
  taxi = next;
  drawRunways();                                // the OSM runway line may now be available for the map
  renderDiagram();
}

// ---------- Fixed maps (airport map, circuit and the TAF wind pop-up) ----------
// A map without zooming or panning. It always shows the points it was given, also after a resize.
function fixedMap(el, airport = current.airport) {
  const map = L.map(el, {
    zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false,
    touchZoom: false, keyboard: false, zoomSnap: 0.25, maxZoom: 17,
  }).setView([airport.latitude_deg, airport.longitude_deg], 14);
  baseTiles().addTo(map);
  L.control.scale({ metric: true, imperial: true }).addTo(map);
  map.on("resize", () => fitFixed(map));
  return map;
}

// Fit a map to its points. It remembers them, for when the map was hidden or changes size
function fitFixed(map, points, padding) {
  if (points && points.length) map.fixedView = [points, { padding: [padding, padding], animate: false }];
  if (map.fixedView && map.getSize().x) map.fitBounds(...map.fixedView);      // width 0: another tab is open
}

// A runway number on the map
function runwayLabel(ident, at) {
  return L.marker(at, {
    icon: L.divIcon({ className: "rwy-lbl", html: `<span>${esc(ident)}</span>`, iconSize: [44, 16], iconAnchor: [22, 8] }),
    interactive: false,
    keyboard: false,
  });
}

// ---------- Airport map ----------
// The point m metres beyond a, on the line from b through a
function beyond(a, b, m) {
  const kx = 111320 * Math.cos(a[0] * RAD), ky = 110540;
  const dx = (a[1] - b[1]) * kx, dy = (a[0] - b[0]) * ky;
  const d = Math.hypot(dx, dy) || 1;
  return [a[0] + ((dy / d) * m) / ky, a[1] + ((dx / d) * m) / kx];
}

// The map of the airport page
function initAirportMap() {
  const el = $("#ap-map");
  const a = current.airport;
  if (typeof L === "undefined") {
    el.innerHTML = "<p class='muted pad'>The map could not be loaded.</p>";
    return;
  }
  if (a.latitude_deg == null || a.longitude_deg == null) {
    el.innerHTML = "<p class='muted pad'>No coordinates in the data for this airport.</p>";
    return;
  }
  airportMap = fixedMap(el);
  const open = () => openMapAt(a.latitude_deg, a.longitude_deg);
  airportMap.on("click", open);
  el.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  drawRunways();
}

// Where to draw runway r of airport a. Returns {le, he, approx} or null.
function runwayEnds(r, a) {
  // 1. threshold coordinates from OurAirports
  if ([r.le_latitude_deg, r.le_longitude_deg, r.he_latitude_deg, r.he_longitude_deg].every((v) => v != null)) {
    return { le: [r.le_latitude_deg, r.le_longitude_deg], he: [r.he_latitude_deg, r.he_longitude_deg], approx: false };
  }
  // 2. the runway line from OpenStreetMap (arrives with the taxiway data)
  if (a === current.airport && taxi.status === "ok") {
    const jn = taxi.data.runways.find((x) => x.le_ident === r.le_ident && x.he_ident === r.he_ident);
    if (jn && jn.axis) return { le: jn.axis.le, he: jn.axis.he, approx: false };
  }
  // 3. last resort: centred on the airport point, using the runway's heading and length
  if (a.latitude_deg == null || a.longitude_deg == null) return null;
  let hdg = r.le_heading_deg_true;
  if (hdg == null) {
    const m = /^(\d{1,2})/.exec(r.le_ident || "");
    if (m) hdg = Number(m[1]) * 10;
  }
  if (hdg == null) return null;
  const half = (r.length_m || 400) / 2;
  const rad = hdg * RAD;
  const dLat = (Math.cos(rad) * half) / 110540;
  const dLon = (Math.sin(rad) * half) / (111320 * Math.cos(a.latitude_deg * RAD));
  return {
    le: [a.latitude_deg - dLat, a.longitude_deg - dLon],
    he: [a.latitude_deg + dLat, a.longitude_deg + dLon],
    approx: true,
  };
}

// Runways on the airport map, the selected one highlighted
function drawRunways() {
  if (!airportMap) return;
  if (rwyLayer) rwyLayer.remove();
  rwyLayer = addRunways(airportMap, current, selectedRwy);
}

// Draw the runways of an /api/airports response and fit the map to them. The selected one is blue.
function addRunways(map, data, selected) {
  const layer = L.layerGroup().addTo(map);
  const bounds = [];
  // metres between a runway end and its number: in proportion, because the map is fitted to the longest runway
  const gap = Math.max(...data.runways.map((r) => r.length_m || 0), 300) * 0.07;
  data.runways.forEach((r, i) => {
    const ends = runwayEnds(r, data.airport);
    if (!ends) return;
    const labels = [beyond(ends.le, ends.he, gap), beyond(ends.he, ends.le, gap)];
    bounds.push(...labels);
    L.polyline([ends.le, ends.he], {
      color: i === selected ? "#0b6bcb" : "#2b3948", weight: 7, opacity: 0.95, lineCap: "butt",
      dashArray: ends.approx ? "10 8" : null, interactive: false,
    }).addTo(layer);
    runwayLabel(r.le_ident, labels[0]).addTo(layer);
    runwayLabel(r.he_ident, labels[1]).addTo(layer);
  });
  fitFixed(map, bounds, 34);
  return layer;
}

// ---------- Wind on the airport map ----------
// metar.js calls this with the wind of the latest report, or null
function setWind(w) {
  wind = w;
  updateWind();
  if (circuit.status === "ok" && !circuit.runway) renderCircuit();      // the best runway may have changed
}

// The wind in words, below the map
function windText() {
  if (!wind) return metarState.status === "loading" ? "Loading METAR wind…" : "No METAR wind for this airport";
  const gust = wind.gust_kt ? `, gusting ${wind.gust_kt} kt` : "";
  const time = wind.time ? ` · ${wind.time}` : "";
  if (wind.calm) return `Calm${time}`;
  if (wind.dir == null) return `${wind.variable ? "Variable" : "Direction Not Reported"}, ${wind.speed_kt ?? "—"} kt${gust}${time}`;
  return `${fmtDeg(wind.dir)} at ${wind.speed_kt} kt${gust}${time}`;
}

// Wind text, button and moving streaks, after new wind data or a click
function updateWind() {
  const text = $("#wind-text"), btn = $("#wind-toggle"), el = $("#ap-map");
  if (!text || !btn) return;
  const canShow = !!(wind && wind.dir != null && wind.speed_kt);
  text.textContent = windText();
  btn.disabled = !canShow;
  btn.setAttribute("aria-pressed", String(windOn && canShow));
  btn.textContent = windOn && canShow ? "Wind on" : "Wind off";
  clearWind(el);
  if (airportMap && canShow && windOn) animateWind(el, [{ ...wind, rgb: WIND_BLUE }]);
}

const WIND_BLUE = "20,110,230", GUST_RED = "226,48,48";
const GUST_EVERY = 5, GUST_LASTS = 2.4;                         // seconds

// Stop the moving wind on a map
function clearWind(el) {
  const canvas = el.querySelector(".wind-canvas");
  if (canvas) canvas.remove();                                  // this also ends its animation
}

// Translucent streaks that drift the way the air moves. They are uniform: this is one reported wind, not a wind model.
// Each wind is {dir, speed_kt, rgb}. No dir: every streak takes its own direction. gust: it only shows now and then.
function animateWind(el, winds) {
  clearWind(el);
  const canvas = document.createElement("canvas");
  canvas.className = "wind-canvas";
  el.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const layers = winds.map((w) => {
    const kt = Math.min(w.speed_kt, 50);
    return { ...w, speed: 25 + kt * 5, length: 30 + kt * 2.2, streaks: [] };      // pixels per second, pixels
  });
  let W = 0, H = 0, last = 0, clock = GUST_EVERY - 1;           // the first gust comes after a second

  const spawn = (w, age) => {
    const to = (w.dir == null ? Math.random() * 360 : w.dir + 180) * RAD;   // wind is reported as where it comes FROM
    return {
      x: Math.random() * W, y: Math.random() * H, ux: Math.sin(to), uy: -Math.cos(to),
      age, life: 1.6 + Math.random() * 1.8, pace: 0.75 + Math.random() * 0.5,
    };
  };
  const resize = () => {
    W = el.clientWidth; H = el.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layers.forEach((w) => {
      w.streaks = Array.from({ length: Math.round((W * H) / 6500) }, () => spawn(w, Math.random() * 1.6));
    });
  };
  const strength = (w) => {
    if (!w.gust) return 0.6;
    if (still) return 0.4;
    const t = clock % GUST_EVERY;
    return t < GUST_LASTS ? 0.5 * Math.sin((Math.PI * t) / GUST_LASTS) : 0;
  };
  const draw = (w, dt) => {
    const alpha = strength(w);
    w.streaks.forEach((s, i) => {
      s.age += dt;
      if (s.age > s.life) w.streaks[i] = s = spawn(w, 0);
      s.x += s.ux * w.speed * s.pace * dt;
      s.y += s.uy * w.speed * s.pace * dt;
      if (!alpha) return;
      const tx = s.x - s.ux * w.length * s.pace, ty = s.y - s.uy * w.length * s.pace;
      const fade = ctx.createLinearGradient(tx, ty, s.x, s.y);
      fade.addColorStop(0, `rgba(${w.rgb},0)`);
      fade.addColorStop(1, `rgba(${w.rgb},${(alpha * Math.sin((Math.PI * s.age) / s.life)).toFixed(3)})`);
      ctx.strokeStyle = fade;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(s.x, s.y);
      ctx.stroke();
    });
  };
  const frame = (now) => {
    if (!canvas.isConnected) return;                            // the page or the setting has changed
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    if (el.clientWidth) {                                       // 0 while another tab is open
      if (el.clientWidth !== W || el.clientHeight !== H) resize();
      clock += dt;
      ctx.clearRect(0, 0, W, H);
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      layers.forEach((w) => draw(w, dt));
    }
    if (!still) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ---------- Suggested circuit ----------
const CIRCUIT_REASON = {
  file: "direction from the hand-made AIP file",
  site: "this site's own rule",
  aip: "published in the UK AIP",
  varies: "the AIP gives no fixed direction",
  openaip: "direction published in openAIP",
  standard: "no published direction found, so standard left-hand",
  quieter: "no published direction found; right-hand avoids more houses",
};

// First the circuit without noise data, which is instant, then again once OpenStreetMap has answered
async function loadCircuit(ident) {
  const get = (noise) => getJson(`/api/airports/${encodeURIComponent(ident)}/circuit?noise=${noise}`);
  const show = (data, note) => {
    if (!current || current.airport.ident !== ident) return false;     // another airport has been opened
    Object.assign(circuit, { status: "ok", data, note });
    renderCircuit();
    return true;
  };
  try {
    const first = await get(false);
    const ready = first.built_up !== null;
    if (!show(first, ready ? "" : "Looking up built-up areas to avoid… the first time takes up to a minute.") || ready) return;
    const full = await get(true);
    show(full, full.error ? "Built-up areas could not be loaded, so noise is not considered here." : "");
  } catch (e) {
    if (circuit.data) { show(circuit.data, "Built-up areas could not be loaded, so noise is not considered here."); return; }
    if (!current || current.airport.ident !== ident) return;
    circuit.status = "error";
    circuit.note = `Could not load the circuit: ${e.message}`;
    renderCircuit();
  }
}

// The runway you picked, else the one with the most headwind, else the first
function circuitRunway(list) {
  const headwind = (c) => {
    const [a, b] = [c.threshold, c.far_end];
    const hdg = Math.atan2((b[1] - a[1]) * Math.cos(a[0] * RAD), b[0] - a[0]) / RAD;
    return Math.cos((wind.dir - hdg) * RAD);
  };
  const picked = list.find((c) => c.runway === circuit.runway);
  if (picked) return picked;
  return wind && wind.dir != null ? list.reduce((best, c) => (headwind(c) > headwind(best) + 0.01 ? c : best)) : list[0];
}

// The circuit card: runway buttons, map and facts
function renderCircuit() {
  const host = $("#circuit-info");
  if (!host) return;
  const list = circuit.data ? circuit.data.circuits : [];
  if (circuit.status !== "ok" || !list.length) {
    $("#circuit-map").hidden = circuit.status !== "loading";
    host.innerHTML = `<p class="muted note">${esc(circuit.status === "loading" ? "Loading…" : circuit.note || "No runway position or heading in the data, so no circuit can be drawn.")}</p>`;
    return;
  }
  const d = circuit.data, c = circuitRunway(list);
  $("#circuit-tabs").innerHTML = list.map((x) =>
    `<button type="button" class="rtab${x === c ? " active" : ""}" data-circuit="${esc(x.runway)}">${esc(x.runway)}</button>`).join("");
  drawCircuit(d, c);

  const km = (m) => `${(m / 1000).toFixed(1)} km`;
  const saved = c.standard_over_m - c.over_m;
  const noise = d.built_up === null ? "Not checked"
    : c.over_m < 50 ? "Avoids built-up areas"
    : `${km(c.over_m)} over built-up areas${saved >= 100 ? ` (standard shape: ${km(c.standard_over_m)})` : ""}`;
  const height = d.altitude_ft == null ? `${d.height_ft} ft above the airfield`
    : `${fmtNum(d.altitude_ft)} ft AMSL <small>${d.altitude_source === "file" ? "from the hand-made AIP file" : `about ${d.height_ft} ft above the airfield, ${d.altitude_source === "aip" ? "UK AIP" : "usual value"}`}</small>`;
  const reason = d.aip && ["standard", "quieter"].includes(c.side_reason) ? "varies" : c.side_reason;
  const rules = d.aip ? `
      <dt>Rules</dt><dd>${d.aip.rules.length ? `<ul class="circuit-rules">${d.aip.rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
        <a href="${esc(d.aip.url)}" target="_blank" rel="noopener">UK AIP page</a> <small>${esc(d.aip.airac)}</small></dd>` : "";
  host.innerHTML = `
    <dl class="kv circuit-kv">
      <dt>Direction</dt><dd>${c.side === "left" ? "Left-hand" : "Right-hand"} <small>${CIRCUIT_REASON[reason]}</small></dd>
      <dt>Altitude</dt><dd>${height}</dd>
      <dt>Noise</dt><dd>${noise}</dd>${rules}
    </dl>
    ${circuit.note ? `<p class="muted note">${esc(circuit.note)}</p>` : ""}
    <p class="circuit-warn"><b>Suggestion only, not the published circuit.</b> The drawn line does not check airspace, terrain or the local rules. Fly the circuit in the AIP.</p>`;
}

// One circuit on its map. d = the API answer, c = the chosen circuit
function drawCircuit(d, c) {
  const el = $("#circuit-map");
  el.hidden = false;
  if (typeof L === "undefined") return;
  if (!circuit.map) circuit.map = fixedMap(el);
  if (circuit.layer) circuit.layer.remove();
  const layer = circuit.layer = L.layerGroup().addTo(circuit.map);
  const still = { interactive: false };

  (d.built_up || []).forEach((ring) => L.polygon(ring, { ...still, stroke: false, fillColor: "#e8590c", fillOpacity: 0.22 }).addTo(layer));
  L.polyline(c.path, { ...still, color: "#fff", weight: 8, opacity: 0.9 }).addTo(layer);
  L.polyline(c.path, { ...still, color: "#0b6bcb", weight: 4 }).addTo(layer);
  L.polyline([c.threshold, c.far_end], { ...still, color: "#1d252d", weight: 9, lineCap: "butt" }).addTo(layer);

  // Fit every runway direction, so the map stays put when you switch between them
  fitFixed(circuit.map, d.circuits.flatMap((x) => x.path), 26);

  const arrow = (from, to) => {
    const p = circuit.map.latLngToContainerPoint(from), q = circuit.map.latLngToContainerPoint(to);
    const deg = Math.atan2(q.y - p.y, q.x - p.x) / RAD;
    return `<svg viewBox="0 0 14 14" width="14" height="14" style="transform:rotate(${deg.toFixed(0)}deg)"><path d="M2 1.5L12.5 7L2 12.5L4.5 7Z"/></svg>`;
  };
  Object.entries(c.legs).forEach(([name, at]) => {
    // direction of flight at the path point nearest to the label
    const dist = (p) => Math.hypot(p[0] - at[0], (p[1] - at[1]) * Math.cos(at[0] * RAD));
    const i = c.path.reduce((best, p, k) => (k < c.path.length - 1 && dist(p) < dist(c.path[best]) ? k : best), 0);
    L.marker(at, {
      ...still, keyboard: false,
      icon: L.divIcon({ className: "leg", html: `<span>${arrow(c.path[i], c.path[i + 1])}${name}</span>`, iconSize: [96, 22], iconAnchor: [48, 11] }),
    }).addTo(layer);
  });
  runwayLabel(c.runway, beyond(c.threshold, c.legs.Downwind, 300)).addTo(layer);      // on the side away from the circuit
}

// ---------- Events ----------
document.addEventListener("click", (e) => {
  const t = e.target;
  const row = t.closest("[data-rwy]");
  if (row && current) { selectRunway(Number(row.dataset.rwy)); return; }
  const c = t.closest("[data-circuit]");
  if (c) { circuit.runway = c.dataset.circuit; renderCircuit(); return; }
  if (t.closest("#wind-toggle")) {
    windOn = !windOn;
    try { localStorage.setItem(WIND_KEY, windOn ? "on" : "off"); } catch (err) { /* private mode */ }
    updateWind();
  }
});
