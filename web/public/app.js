const $ = (sel) => document.querySelector(sel);

// Escape text before putting it into HTML (data comes from a CSV, never trust it)
const esc = (s) =>
  String(s ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---- Tabs ----
function showTab(name) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
}
document.querySelectorAll("#tabs button").forEach((btn) => btn.addEventListener("click", () => showTab(btn.dataset.tab)));

// ---- State ----
let current = null;     // last API response
let selectedRwy = 0;    // index into current.runways
let wind = null;        // {dir, speed}, will be filled by the METAR code in phase 3
let clockTimer = null;

// Test the wind overlay from the browser console, e.g.  setWind(270, 12)   /   setWind(null)
window.setWind = (dir, speed = 0) => {
  wind = dir == null ? null : { dir: ((dir % 360) + 360) % 360, speed };
  if (current) renderMap();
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

// ---- Page skeleton ----
function freqTile(f) {
  const label = FREQ_NAMES[f.type] || f.type || "Other";
  const desc = f.description && f.description.toUpperCase() !== (f.type || "").toUpperCase() ? f.description : "";
  return `
    <div class="freq">
      <div class="freq-label">${esc(label)}</div>
      <div class="freq-mhz">${f.frequency_mhz != null ? f.frequency_mhz.toFixed(3) : "—"}</div>
      <div class="freq-desc">${esc(desc)}</div>
    </div>`;
}

function renderAirport(data) {
  current = data;
  selectedRwy = 0;
  window.selectedAirport = data.airport.icao_code || data.airport.ident; // phase 3 will read this

  const a = data.airport;
  const tz = a.timezone;
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="chip">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  const fir = a.fir
    ? `${esc(a.fir)} <small>${esc(a.fir_name || "")}</small>`
    : `— <small>not in data yet</small>`;
  const freqs = [...data.frequencies].sort(
    (x, y) => freqRank(x.type) - freqRank(y.type) || (x.frequency_mhz ?? 0) - (y.frequency_mhz ?? 0)
  );
  const sources = (data.sources || []).map((s) => {
    const when = s.retrieved_at ? ` · retrieved ${new Date(s.retrieved_at).toLocaleDateString("en-GB")}` : "";
    const name = /^https?:\/\//.test(s.url || "")
      ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a>`
      : esc(s.name);
    return `<li>${name} <span class="muted">— ${esc(s.used_for)}${when}</span></li>`;
  }).join("");

  $("#airport-result").innerHTML = `
    <div class="card ap-head">
      <span class="airport-name">${esc(a.name)}</span>
      <span class="sep">|</span>
      <span>${codes}</span>
      <span class="place">${esc(place)}</span>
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

        <div class="card">
          <h2>Frequencies</h2>
          <div class="freq-grid">${freqs.length ? freqs.map(freqTile).join("") : "<p class='muted'>No frequency data.</p>"}</div>
        </div>
      </div>

      <div class="ap-col">
        <div class="card">
          <h2>Airport map</h2>
          <div class="ap-map" id="ap-map"></div>
          <p class="muted note">Schematic, north up, runways to scale. Not a chart.</p>
          <button class="link-btn" id="open-metar">Open METAR →</button>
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
  renderMap();
  renderDiagram();

  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);
  tickClock();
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

// ---- Airport map (SVG schematic) ----
function renderMap() {
  const host = $("#ap-map");
  if (!host) return;
  const a = current.airport;
  const items = current.runways
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => [r.le_latitude_deg, r.le_longitude_deg, r.he_latitude_deg, r.he_longitude_deg].every((v) => v != null));
  if (!items.length) {
    host.innerHTML = "<p class='muted pad'>No runway coordinates in the data for this airport.</p>";
    return;
  }

  // Local flat projection around the airport: metres east (x) and south (y)
  const lat0 = a.latitude_deg ?? items[0].r.le_latitude_deg;
  const lon0 = a.longitude_deg ?? items[0].r.le_longitude_deg;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const proj = (lat, lon) => ({ x: (lon - lon0) * kx, y: -(lat - lat0) * ky });

  const segs = items.map(({ r, i }) => ({
    r, i,
    p1: proj(r.le_latitude_deg, r.le_longitude_deg),
    p2: proj(r.he_latitude_deg, r.he_longitude_deg),
  }));
  const xs = segs.flatMap((s) => [s.p1.x, s.p2.x]);
  const ys = segs.flatMap((s) => [s.p1.y, s.p2.y]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 600);
  const S = 400, pad = 80, scale = (S - 2 * pad) / span;
  const sc = (p) => ({ x: S / 2 + (p.x - cx) * scale, y: S / 2 + (p.y - cy) * scale });
  const f = (n) => n.toFixed(1);

  const lines = segs.map(({ r, i, p1, p2 }) => {
    const s1 = sc(p1), s2 = sc(p2);
    const len = Math.hypot(s2.x - s1.x, s2.y - s1.y) || 1;
    const ux = (s2.x - s1.x) / len, uy = (s2.y - s1.y) / len;
    const cls = i === selectedRwy ? " active" : "";
    const l1 = { x: s1.x - ux * 16, y: s1.y - uy * 16 };
    const l2 = { x: s2.x + ux * 16, y: s2.y + uy * 16 };
    return `
      <g data-rwy="${i}">
        <line class="map-hit" x1="${f(s1.x)}" y1="${f(s1.y)}" x2="${f(s2.x)}" y2="${f(s2.y)}"/>
        <line class="map-rwy${cls}" x1="${f(s1.x)}" y1="${f(s1.y)}" x2="${f(s2.x)}" y2="${f(s2.y)}"/>
        <text class="map-lbl${cls}" x="${f(l1.x)}" y="${f(l1.y)}" text-anchor="middle" dominant-baseline="middle">${esc(r.le_ident)}</text>
        <text class="map-lbl${cls}" x="${f(l2.x)}" y="${f(l2.y)}" text-anchor="middle" dominant-baseline="middle">${esc(r.he_ident)}</text>
      </g>`;
  }).join("");

  // Wind arrow: wind is reported as the direction it blows FROM, so the arrow starts upwind and points to the centre.
  let windSvg = "";
  if (wind) {
    const rad = (wind.dir * Math.PI) / 180;
    const at = (rr) => ({ x: S / 2 + rr * Math.sin(rad), y: S / 2 - rr * Math.cos(rad) });
    const w0 = at(180), w1 = at(130), wt = at(196);
    windSvg = `
      <line class="wind-line" x1="${f(w0.x)}" y1="${f(w0.y)}" x2="${f(w1.x)}" y2="${f(w1.y)}" marker-end="url(#ah-w)"/>
      <text class="wind-txt" x="${f(wt.x)}" y="${f(wt.y)}" text-anchor="middle" dominant-baseline="middle">${hdgStr(wind.dir)} / ${esc(wind.speed)} kt</text>`;
  }

  host.innerHTML = `
    <svg viewBox="-30 -10 460 420" role="img" aria-label="Runway layout">
      <defs>
        <marker id="ah-n" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" class="ah-n"/></marker>
        <marker id="ah-w" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" class="ah-w"/></marker>
      </defs>
      <line class="map-n" x1="12" y1="52" x2="12" y2="16" marker-end="url(#ah-n)"/>
      <text class="map-lbl" x="12" y="4" text-anchor="middle">N</text>
      ${lines}
      ${windSvg}
    </svg>`;
}

// ---- Runway diagram ----
function renderDiagram() {
  const host = $("#rwy-diagram");
  if (!host) return;
  const rs = current.runways;
  if (!rs.length) {
    host.innerHTML = "<p class='muted'>No runway data.</p>";
    return;
  }
  const r = rs[selectedRwy];
  const tabs = rs.map((x, i) =>
    `<button class="rtab${i === selectedRwy ? " active" : ""}" data-rwy="${i}">${esc(x.le_ident)}/${esc(x.he_ident)}</button>`).join("");
  host.innerHTML = `<div class="rtabs">${tabs}</div>${diagramSvg(r)}${endInfo(r, "le", "A")}${endInfo(r, "he", "B")}${runwayInfo(r)}`;
}

function diagramSvg(r) {
  const X0 = 50, X1 = 540, Y0 = 70, H = 44, L = X1 - X0;
  const len = r.length_m || 0;
  const px = (m) => (len && m ? Math.min(m / len, 0.4) * L : 0);
  const dl = px(r.le_displaced_threshold_m), dh = px(r.he_displaced_threshold_m);
  const mid = Y0 + H / 2, bottom = Y0 + H;
  const ax = X0 + dl + 30, bx = X1 - dh - 30;
  const badge = (x, y, t) =>
    `<circle class="d-badge" cx="${x}" cy="${y}" r="12"/><text class="d-badge-t" x="${x}" y="${y}" dominant-baseline="central">${t}</text>`;

  return `
    <svg viewBox="0 0 620 200" class="d-svg" role="img" aria-label="Runway diagram">
      <line class="d-dim" x1="${X0}" y1="${Y0 - 24}" x2="${X1}" y2="${Y0 - 24}"/>
      <line class="d-dim" x1="${X0}" y1="${Y0 - 30}" x2="${X0}" y2="${Y0 - 18}"/>
      <line class="d-dim" x1="${X1}" y1="${Y0 - 30}" x2="${X1}" y2="${Y0 - 18}"/>
      <text class="d-dim-t" x="${(X0 + X1) / 2}" y="${Y0 - 32}">${esc(r.length_m)} m (${esc(r.length_ft)} ft)</text>

      <rect class="d-rwy" x="${X0}" y="${Y0}" width="${L}" height="${H}"/>
      ${dl ? `<rect class="d-disp" x="${X0}" y="${Y0}" width="${dl}" height="${H}"/>` : ""}
      ${dh ? `<rect class="d-disp" x="${X1 - dh}" y="${Y0}" width="${dh}" height="${H}"/>` : ""}
      <line class="d-cl" x1="${X0 + dl + 60}" y1="${mid}" x2="${X1 - dh - 60}" y2="${mid}"/>
      <line class="d-thr" x1="${X0 + dl}" y1="${Y0}" x2="${X0 + dl}" y2="${bottom}"/>
      <line class="d-thr" x1="${X1 - dh}" y1="${Y0}" x2="${X1 - dh}" y2="${bottom}"/>
      <text class="d-num" x="${X0 + dl + 14}" y="${mid}" text-anchor="start" dominant-baseline="central">${esc(r.le_ident)}</text>
      <text class="d-num" x="${X1 - dh - 14}" y="${mid}" text-anchor="end" dominant-baseline="central">${esc(r.he_ident)}</text>

      <line class="d-lead" x1="${ax}" y1="${bottom + 30}" x2="${ax}" y2="${bottom}"/><circle class="d-dot" cx="${ax}" cy="${bottom}" r="3"/>${badge(ax, bottom + 42, "A")}
      <line class="d-lead" x1="${bx}" y1="${bottom + 30}" x2="${bx}" y2="${bottom}"/><circle class="d-dot" cx="${bx}" cy="${bottom}" r="3"/>${badge(bx, bottom + 42, "B")}
      <line class="d-lead" x1="${X1 + 30}" y1="${mid}" x2="${X1}" y2="${mid}"/><circle class="d-dot" cx="${X1}" cy="${mid}" r="3"/>${badge(X1 + 42, mid, "C")}
    </svg>`;
}

function endInfo(r, end, letter) {
  const elevFt = r[`${end}_elevation_ft`];
  const disp = r[`${end}_displaced_threshold_m`];
  const lat = r[`${end}_latitude_deg`], lon = r[`${end}_longitude_deg`];
  return `
    <div class="leg"><span class="badge">${letter}</span><div>
      <b>Threshold ${esc(r[`${end}_ident`])}</b> <span class="muted">· heading ${hdgStr(r[`${end}_heading_deg_true`])} true</span><br>
      Elevation ${elevFt != null ? `${esc(elevFt)} ft (${esc(r[`${end}_elevation_m`])} m)` : "—"} · Displaced threshold ${disp ? `${esc(disp)} m` : "none"}<br>
      <span class="muted">${lat != null && lon != null ? `${lat.toFixed(5)}, ${lon.toFixed(5)}` : "no coordinates"}</span>
    </div></div>`;
}

function runwayInfo(r) {
  return `
    <div class="leg"><span class="badge">C</span><div>
      <b>Runway</b><br>
      ${esc(r.length_m)} m × ${esc(r.width_m)} m · ${esc(surfaceName(r.surface))} · ${r.lighted ? "lit" : "unlit"}<br>
      <span class="muted">Diagram not to scale. Declared distances (TORA/LDA) are not in this data set.</span>
    </div></div>`;
}

// ---- Events ----
$("#airport-result").addEventListener("click", (e) => {
  const rw = e.target.closest("[data-rwy]");
  if (rw && current) {
    selectedRwy = Number(rw.dataset.rwy);
    renderRunwayTable();
    renderMap();
    renderDiagram();
    return;
  }
  if (e.target.closest("#open-metar")) showTab("metar");
});

$("#airport-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("#airport-code").value.trim();
  if (code) loadAirport(code);
});

loadAirport("EDDM");
