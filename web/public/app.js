const $ = (sel) => document.querySelector(sel);

// Escape text before putting it into HTML (data comes from CSV/OSM, never trust it)
const esc = (s) =>
  String(s ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---- State ----
let current = null;      // last /api/airports response
let selectedRwy = 0;     // index into current.runways
let wind = null;         // {dir, speed}; phase 3 will fill this from the METAR
let clockTimer = null;
let lmap = null;         // Leaflet map
let rwyLines = [];       // Leaflet polylines, same order as current.runways
let windLayer = null;
let taxi = { status: "idle" };   // taxiway data: idle | loading | ok | error

// ---- Tabs ----
function showTab(name) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  if (name === "airport" && lmap) setTimeout(() => lmap.invalidateSize(), 0);
}
document.querySelectorAll("#tabs button").forEach((btn) => btn.addEventListener("click", () => showTab(btn.dataset.tab)));

// Preview wind from the console too:  setWind(270, 12)   /   setWind(null)
window.setWind = (dir, speed = 0) => {
  wind = dir == null ? null : { dir: ((dir % 360) + 360) % 360, speed: Number(speed) || 0 };
  updateWindReadout();
  drawWind();
};

// ---- Formatting helpers ----
const hdgStr = (h) => {
  if (h == null) return "—";
  const n = Math.round(h) % 360;
  return String(n === 0 ? 360 : n).padStart(3, "0") + "°";
};

function dms(deg, pos, neg) {
  if (deg == null) return "—";
  const total = Math.round(Math.abs(deg) * 3600);
  const d = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${d}°${String(m).padStart(2, "0")}′${String(s).padStart(2, "0")}″${deg >= 0 ? pos : neg}`;
}

function fmtOffset(min) {
  const a = Math.abs(min);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `UTC${min < 0 ? "−" : "+"}${h}${m ? ":" + String(m).padStart(2, "0") : ""}`;
}

function diffText(min) {
  const d = min - -new Date().getTimezoneOffset(); // difference to the viewer's own clock
  if (d === 0) return "same as your clock";
  const a = Math.abs(d);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `${d > 0 ? "+" : "−"}${h}${m ? ":" + String(m).padStart(2, "0") : ""} h vs your clock`;
}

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

// ---- Loading ----
async function loadAirport(code) {
  const out = $("#airport-result");
  out.innerHTML = "<p class='soon'>Loading…</p>";
  try {
    const res = await fetch(`/api/airports/${encodeURIComponent(code)}`);
    if (!res.ok) {
      const err = await res.json();
      out.innerHTML = `<p class="error">${esc(err.detail)}</p>`;
      return;
    }
    renderAirport(await res.json());
  } catch (e) {
    out.innerHTML = `<p class="error">Request failed: ${esc(e.message)}</p>`;
  }
}

async function loadTaxiways(ident) {
  taxi = { status: "loading" };
  renderDiagram();
  let next;
  try {
    const res = await fetch(`/api/airports/${encodeURIComponent(ident)}/taxiways`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.detail || res.statusText);
    next = { status: "ok", data: body };
  } catch (e) {
    next = { status: "error", error: e.message };
  }
  if (!current || current.airport.ident !== ident) return; // user looked up another airport meanwhile
  taxi = next;
  renderDiagram();
}

// ---- Page ----
function renderAirport(data) {
  if (lmap) { lmap.remove(); lmap = null; }
  windLayer = null;
  rwyLines = [];
  wind = null;
  current = data;
  selectedRwy = 0;
  window.selectedAirport = data.airport.icao_code || data.airport.ident; // phase 3 will read this

  const a = data.airport;
  const tz = a.timezone;
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="sep">|</span><span class="code">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  const fir = a.fir
    ? `${esc(a.fir)} <small>${esc(a.fir_name || "")}</small>`
    : `— <small>not in data yet</small>`;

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
        <span class="muted">— map tiles and taxiway positions (ODbL)</span></li>
    <li><a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a> <span class="muted">— map library</span></li>`;

  $("#airport-result").innerHTML = `
    <div class="card ap-head">
      <span class="airport-name">${esc(a.name)}</span>
      ${codes}
      <span class="sep">|</span><span class="place">${esc(place)}</span>
    </div>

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

        <div class="card">
          <h2>Runway info</h2>
          <div id="rwy-table"></div>
          <p class="muted note">Click a row to select a runway. Headings are true, not magnetic.</p>
        </div>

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
          <div class="ap-map" id="ap-map"></div>
          <div class="wind-readout" id="wind-readout"></div>
          <form id="wind-test" class="wind-test">
            <span>Test wind:</span>
            <input id="wt-dir" type="number" min="0" max="360" placeholder="from °">
            <input id="wt-spd" type="number" min="0" max="99" placeholder="kt">
            <button type="submit">Preview</button>
            <button type="button" id="wt-clear">Clear</button>
          </form>
          <p class="muted note">Arrows show the reported wind, drawn uniformly. Not a wind model. Click a runway to select it.</p>
          <button type="button" class="link-btn" id="open-metar">Open METAR →</button>
        </div>

        <div class="card">
          <h2>Runway diagram</h2>
          <div id="rwy-diagram"></div>
        </div>
      </div>
    </div>

    <div class="card sources">
      <h2>Sources</h2>
      <ul>${sources}</ul>
      <p class="disclaimer">Community-maintained data for learning and planning only. Not for navigation. Always check the official AIP and current charts.</p>
    </div>`;

  renderRunwayTable();
  initMap();
  updateWindReadout();
  renderDiagram();

  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);
  tickClock();

  loadTaxiways(a.ident);
}

// ---- Clock ----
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

// ---- Runway table ----
function renderRunwayTable() {
  const host = $("#rwy-table");
  if (!host) return;
  const rows = current.runways.map((r, i) => `
    <tr data-rwy="${i}" class="${i === selectedRwy ? "active" : ""}">
      <td><b>${esc(r.le_ident)} / ${esc(r.he_ident)}</b></td>
      <td>${hdgStr(r.le_heading_deg_true)} / ${hdgStr(r.he_heading_deg_true)}</td>
      <td>${esc(r.length_m)} m</td>
      <td>${esc(r.width_m)} m</td>
      <td>${esc(surfaceName(r.surface))}</td>
    </tr>`).join("");
  host.innerHTML = rows
    ? `<table class="rwy-table"><tr><th>Runway</th><th>Heading</th><th>Length</th><th>Width</th><th>Surface</th></tr>${rows}</table>`
    : "<p class='muted'>No runway data.</p>";
}

function selectRunway(i) {
  selectedRwy = i;
  renderRunwayTable();
  styleRunways();
  renderDiagram();
}

// ---- Leaflet map ----
function beyond(a, b, m) {
  // point m metres beyond a, on the line from b through a
  const kx = 111320 * Math.cos((a[0] * Math.PI) / 180), ky = 110540;
  const dx = (a[1] - b[1]) * kx, dy = (a[0] - b[0]) * ky;
  const d = Math.hypot(dx, dy) || 1;
  return [a[0] + ((dy / d) * m) / ky, a[1] + ((dx / d) * m) / kx];
}

function initMap() {
  const el = $("#ap-map");
  const a = current.airport;
  if (typeof L === "undefined") {
    el.innerHTML = "<p class='muted pad'>Leaflet did not load. Check that web/public/vendor/leaflet.js exists.</p>";
    return;
  }
  if (a.latitude_deg == null || a.longitude_deg == null) {
    el.innerHTML = "<p class='muted pad'>No coordinates in the data for this airport.</p>";
    return;
  }

  // minZoom 10 is roughly 50-60 km across in this box at German latitudes
  lmap = L.map(el, { minZoom: 10, maxZoom: 18 }).setView([a.latitude_deg, a.longitude_deg], 13);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(lmap);
  L.control.scale({ metric: true, imperial: true }).addTo(lmap);

  const bounds = [];
  current.runways.forEach((r, i) => {
    const ok = [r.le_latitude_deg, r.le_longitude_deg, r.he_latitude_deg, r.he_longitude_deg].every((v) => v != null);
    if (!ok) { rwyLines[i] = null; return; }
    const p1 = [r.le_latitude_deg, r.le_longitude_deg];
    const p2 = [r.he_latitude_deg, r.he_longitude_deg];
    bounds.push(p1, p2);
    const line = L.polyline([p1, p2], { color: "#222", weight: 6, opacity: 0.9 }).addTo(lmap);
    line.on("click", () => selectRunway(i));
    line.bindTooltip(`${r.le_ident} / ${r.he_ident}`, { sticky: true });
    rwyLines[i] = line;
    [[p1, p2, r.le_ident], [p2, p1, r.he_ident]].forEach(([end, other, ident]) => {
      L.marker(beyond(end, other, 220), {
        icon: L.divIcon({ className: "rwy-lbl", html: `<span>${esc(ident)}</span>`, iconSize: [44, 16], iconAnchor: [22, 8] }),
        interactive: false,
        keyboard: false,
      }).addTo(lmap);
    });
  });

  if (bounds.length) lmap.fitBounds(bounds, { padding: [50, 50], maxZoom: 15 });
  styleRunways();
  lmap.on("moveend zoomend resize", drawWind);
  drawWind();
}

function styleRunways() {
  rwyLines.forEach((l, i) => {
    if (l) l.setStyle({ color: i === selectedRwy ? "#0b6bcb" : "#222" });
  });
}

// ---- Wind arrows ----
function updateWindReadout() {
  const el = $("#wind-readout");
  if (!el) return;
  if (!wind) {
    el.innerHTML = "<span class='muted'>No wind data yet. Live wind arrives with the METAR in phase 3. Use the test boxes to preview.</span>";
  } else if (wind.speed < 1) {
    el.textContent = "Wind: calm";
  } else {
    el.textContent = `Wind ${hdgStr(wind.dir)} at ${wind.speed} kt — blowing toward ${hdgStr((wind.dir + 180) % 360)}`;
  }
}

function drawWind() {
  if (!lmap) return;
  if (windLayer) { windLayer.remove(); windLayer = null; }
  if (!wind || wind.speed < 1) return;
  windLayer = L.layerGroup().addTo(lmap);

  const size = lmap.getSize();
  const step = 66;
  const rot = (wind.dir + 180) % 360;                 // arrows point where the wind is going
  const px = Math.round(16 + Math.min(wind.speed, 40) * 0.35);
  const svg = `<svg width="${px}" height="${px}" viewBox="0 0 24 24" style="transform:rotate(${rot}deg)"><path d="M12 2 L19 21 L12 16.5 L5 21 Z"/></svg>`;
  const icon = L.divIcon({ className: "warrow", html: svg, iconSize: [px, px], iconAnchor: [px / 2, px / 2] });

  let row = 0;
  for (let y = step / 2; y < size.y; y += step, row++) {
    for (let x = step / 2 + (row % 2 ? step / 2 : 0); x < size.x; x += step) {
      L.marker(lmap.containerPointToLatLng([x, y]), { icon, interactive: false, keyboard: false }).addTo(windLayer);
    }
  }
}

// ---- Runway diagram with taxiways ----
function renderDiagram() {
  const host = $("#rwy-diagram");
  if (!host || !current) return;
  const rs = current.runways;
  if (!rs.length) {
    host.innerHTML = "<p class='muted'>No runway data.</p>";
    return;
  }
  const r = rs[selectedRwy];
  const jn = taxi.status === "ok"
    ? taxi.data.runways.find((x) => x.le_ident === r.le_ident && x.he_ident === r.he_ident)
    : null;

  const tabs = rs.map((x, i) =>
    `<button class="rtab${i === selectedRwy ? " active" : ""}" data-rwy="${i}">${esc(x.le_ident)}/${esc(x.he_ident)}</button>`).join("");

  let status = "";
  if (taxi.status === "loading") {
    status = `<p class="muted note">Loading taxiways from OpenStreetMap… the first lookup for an airport can take 10–30 s; later ones are cached.</p>`;
  } else if (taxi.status === "error") {
    status = `<p class="error note">Taxiway data unavailable: ${esc(taxi.error)}</p>`;
  } else if (taxi.status === "ok") {
    const when = taxi.data.source.retrieved_at ? new Date(taxi.data.source.retrieved_at).toLocaleDateString("en-GB") : "";
    status = `<p class="muted note">Taxiways: OpenStreetMap contributors, retrieved ${esc(when)}. Positions are approximate. ${jn && jn.note ? esc(jn.note) : ""}</p>`;
  }

  host.innerHTML = `
    <div class="rtabs">${tabs}</div>
    ${diagramSvg(r, jn)}
    ${status}
    <p class="muted note">${esc(r.length_m)} m × ${esc(r.width_m)} m · ${esc(surfaceName(r.surface))} · ${r.lighted ? "lit" : "unlit"}.
       Diagram runs ${esc(r.le_ident)} (left) → ${esc(r.he_ident)} (right); top is the left side travelling ${esc(r.le_ident)} → ${esc(r.he_ident)}.</p>
    <div class="thr-grid">${thrInfo(r, "le")}${thrInfo(r, "he")}</div>
    ${junctionTable(r, jn)}`;
}

function diagramSvg(r, jn) {
  const X0 = 70, X1 = 550, L = X1 - X0, RH = 34, STUB = 16, GAP = 26;

  // One item per label; a taxiway that crosses the runway gets a label on both sides
  const items = [];
  if (jn && jn.length_m) {
    jn.junctions.forEach((j) => {
      const x = X0 + Math.max(0, Math.min(1, j.distance_from_le_m / jn.length_m)) * L;
      const sides = j.side === "both" ? ["top", "bottom"] : [j.side === "left" ? "top" : "bottom"];
      sides.forEach((side) => items.push({ ref: j.ref, x, side }));
    });
  }

  // Stack labels on extra rows when they would overlap
  const assign = (list) => {
    list.sort((a, b) => a.x - b.x);
    const edge = [];
    list.forEach((it) => {
      it.w = Math.max(26, it.ref.length * 8 + 12);
      let k = 0;
      while (edge[k] !== undefined && it.x - it.w / 2 < edge[k] + 4) k++;
      it.level = k;
      edge[k] = it.x + it.w / 2;
    });
    return Math.max(edge.length, 1);
  };
  const top = items.filter((i) => i.side === "top");
  const bot = items.filter((i) => i.side === "bottom");
  const nT = assign(top), nB = assign(bot);

  const Ry = 44 + STUB + 24 + (nT - 1) * GAP;      // runway top edge
  const By = Ry + RH;                              // runway bottom edge
  const H = By + STUB + 24 + (nB - 1) * GAP + 24;
  const mid = Ry + RH / 2;

  const label = (it) => {
    const cy = it.side === "top" ? Ry - STUB - 12 - it.level * GAP : By + STUB + 12 + it.level * GAP;
    const edgeY = it.side === "top" ? Ry : By;
    const lineEnd = it.side === "top" ? cy + 12 : cy - 12;
    return `
      <line class="t-stub" x1="${it.x.toFixed(1)}" y1="${edgeY}" x2="${it.x.toFixed(1)}" y2="${lineEnd}"/>
      <rect class="t-box" x="${(it.x - it.w / 2).toFixed(1)}" y="${cy - 12}" width="${it.w}" height="24" rx="4"/>
      <text class="t-txt" x="${it.x.toFixed(1)}" y="${cy}">${esc(it.ref)}</text>`;
  };

  // North arrow, rotated into the diagram's frame (runway axis points right)
  let north = "";
  if (r.le_heading_deg_true != null) {
    const h = (r.le_heading_deg_true * Math.PI) / 180;
    const nx = Math.cos(h), ny = -Math.sin(h);
    const cx = 596, cy = mid;
    north = `
      <line class="d-n" x1="${(cx - nx * 12).toFixed(1)}" y1="${(cy - ny * 12).toFixed(1)}" x2="${(cx + nx * 12).toFixed(1)}" y2="${(cy + ny * 12).toFixed(1)}" marker-end="url(#d-ah)"/>
      <text class="d-n-t" x="${(cx + nx * 24).toFixed(1)}" y="${(cy + ny * 24).toFixed(1)}">N</text>`;
  }

  return `
    <svg viewBox="0 0 620 ${H}" class="d-svg" role="img" aria-label="Runway diagram with taxiways">
      <defs><marker id="d-ah" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="#8aa0b3"/></marker></defs>
      <line class="d-dim" x1="${X0}" y1="22" x2="${X1}" y2="22"/>
      <line class="d-dim" x1="${X0}" y1="16" x2="${X0}" y2="28"/>
      <line class="d-dim" x1="${X1}" y1="16" x2="${X1}" y2="28"/>
      <text class="d-dim-t" x="${(X0 + X1) / 2}" y="14">${esc(r.length_m)} m (${esc(r.length_ft)} ft)</text>

      <rect class="d-rwy" x="${X0}" y="${Ry}" width="${L}" height="${RH}"/>
      <line class="d-cl" x1="${X0 + 70}" y1="${mid}" x2="${X1 - 70}" y2="${mid}"/>
      <text class="d-num" x="${X0 + 10}" y="${mid}" text-anchor="start" dominant-baseline="central">${esc(r.le_ident)}</text>
      <text class="d-num" x="${X1 - 10}" y="${mid}" text-anchor="end" dominant-baseline="central">${esc(r.he_ident)}</text>

      ${items.map(label).join("")}
      ${north}
    </svg>`;
}

function thrInfo(r, end) {
  const elevFt = r[`${end}_elevation_ft`];
  const disp = r[`${end}_displaced_threshold_m`];
  const lat = r[`${end}_latitude_deg`], lon = r[`${end}_longitude_deg`];
  return `
    <div class="thr">
      <b>Threshold ${esc(r[`${end}_ident`])}</b> <span class="muted">· ${hdgStr(r[`${end}_heading_deg_true`])} true</span><br>
      Elevation ${elevFt != null ? `${esc(elevFt)} ft (${esc(r[`${end}_elevation_m`])} m)` : "—"}<br>
      Displaced threshold: ${disp ? `${esc(disp)} m` : "none"}<br>
      <span class="muted">${lat != null && lon != null ? `${lat.toFixed(5)}, ${lon.toFixed(5)}` : "no coordinates"}</span>
    </div>`;
}

function junctionTable(r, jn) {
  if (!jn) return "";
  if (!jn.junctions.length) {
    return `<p class="muted note">No named taxiways found touching this runway in OpenStreetMap.</p>`;
  }
  const rows = jn.junctions.map((j) => `
    <tr><td><b>${esc(j.ref)}</b></td>
        <td>${j.side === "both" ? "crosses" : esc(j.side)}</td>
        <td class="num">${esc(j.distance_from_le_m)} m</td>
        <td class="num">${esc(j.distance_to_he_m)} m</td></tr>`).join("");
  return `
    <div class="table-scroll short">
      <table>
        <thead><tr><th>Taxiway</th><th>Side</th><th class="num">From ${esc(r.le_ident)} threshold</th><th class="num">To ${esc(r.he_ident)} end</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note">Left/right as seen travelling ${esc(r.le_ident)} → ${esc(r.he_ident)}. Distances are measured from OSM geometry, not declared distances. Use the AIP for TORA/LDA.</p>`;
}

// ---- Events ----
$("#airport-result").addEventListener("click", (e) => {
  const rw = e.target.closest("[data-rwy]");
  if (rw && current) { selectRunway(Number(rw.dataset.rwy)); return; }
  if (e.target.closest("#open-metar")) { showTab("metar"); return; }
  if (e.target.closest("#wt-clear")) window.setWind(null);
});

$("#airport-result").addEventListener("submit", (e) => {
  if (e.target.id !== "wind-test") return;
  e.preventDefault();
  const dir = parseInt($("#wt-dir").value, 10);
  const spd = parseInt($("#wt-spd").value, 10);
  if (!Number.isNaN(dir)) window.setWind(dir, Number.isNaN(spd) ? 10 : spd);
});

$("#airport-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("#airport-code").value.trim();
  if (code) loadAirport(code);
});

loadAirport("EDDM");
