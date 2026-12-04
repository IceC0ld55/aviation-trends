const $ = (sel) => document.querySelector(sel);

// Escape text before putting it into HTML (data comes from CSV/OSM, never trust it)
const esc = (s) =>
  String(s ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const CFG = window.APP_CONFIG || {};

// ---- State ----
let current = null;      // last /api/airports response
let selectedRwy = 0;     // index into current.runways
let wind = null;         // {dir, speed}; phase 3 will fill this from the METAR
let clockTimer = null;
let lmap = null;         // airport Leaflet map
let bigMap = null;       // Map tab
let rwyLines = [];       // Leaflet polylines, same order as current.runways
let windLayer = null;
let rwyLayer = null;     // runway lines + labels on the airport map
let mapFitted = false;   // has the map been fitted around the runways yet?
let taxi = { status: "idle" };   // taxiway data: idle | loading | ok | error
let diagZoom = 1;        // runway diagram zoom: 1 (fit) or 2
let check = { open: false, status: "idle", data: null, error: null, q: "" };

// ---- Tabs, URLs and page chrome ----
const AIRPORT_TABS = new Set(["airport", "metar", "taf", "notams"]);   // tabs that belong to one airport
const FIXED_PATHS = { map: "/map", saved: "/saved", radar: "/radar", history: "/radar/history", settings: "/settings" };
const TAB_TITLES = { map: "Map", airport: "Airport", metar: "METAR", taf: "TAF", notams: "NOTAMs", radar: "Radar", history: "Radar history", saved: "Saved airports", settings: "Settings" };
let activeTab = "airport";
const DEFAULT_AIRPORT = "EDDM";   // opened when an airport page has nothing loaded yet
let loadSeq = 0;         // lets a newer airport lookup win over an older one still in flight

const currentIcao = () => (current ? current.airport.icao_code || current.airport.ident : null);

function hasCode(code) {
  if (!current) return false;
  const a = current.airport;
  return [a.icao_code, a.ident, a.iata_code].filter(Boolean).some((c) => c.toUpperCase() === code.toUpperCase());
}

function pathFor(tab) {
  if (AIRPORT_TABS.has(tab)) {
    const c = currentIcao();
    return c ? `/${tab}/${encodeURIComponent(c)}` : `/${tab}`;
  }
  return FIXED_PATHS[tab] || "/map";
}

function parsePath(pathname) {
  const seg = pathname.split("/").filter(Boolean).map((x) => {
    try { return decodeURIComponent(x); } catch (e) { return x; }
  });
  const [a, b] = seg;
  if (!a) return { tab: "airport", code: null };
  if (a === "radar" && b === "history") return { tab: "history", code: null };
  if (AIRPORT_TABS.has(a)) return { tab: a, code: b ? b.toUpperCase() : null };
  if (FIXED_PATHS[a] === `/${a}`) return { tab: a, code: null };
  return { tab: "airport", code: null };
}

function setUrl(path, replace) {
  if (location.pathname === path) return;
  try { history[replace ? "replaceState" : "pushState"](null, "", path); } catch (e) { /* ignore */ }
}

// Favicons: a rounded blue square with a white symbol (the globe is full colour)
const FAV = {
  plane: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b6bcb"/><path fill="#fff" d="M16 4c1.1 0 1.8 1.2 1.8 2.6V12l9.2 5.6v2.4l-9.2-2.6v5.3l2.8 2v2.2L16 26l-4.6 1v-2.2l2.8-2v-5.3L5 20v-2.4l9.2-5.6V6.6C14.2 5.2 14.9 4 16 4z"/></svg>',
  windsock: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b6bcb"/><rect x="6" y="5" width="2.2" height="23" rx="1" fill="#fff"/><path fill="#fff" d="M8.2 7.5L27 10.6V14L8.2 16.6z"/><path fill="#0b6bcb" d="M14 8.5L16 8.8V15.5L14 15.8zM20 9.5L22 9.8V14.7L20 15z"/></svg>',
  globe: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14.5" fill="#2d7fd6" stroke="#fff" stroke-width="1.5"/><path fill="#5cb85c" d="M8 9c3-2.2 6.5-2.4 8-.4 1 1.4-.4 3.2-2.4 3.6-1.8.4-2 2.2-3.6 3C8.2 15.8 5.8 11.4 8 9z"/><path fill="#5cb85c" d="M18.4 17.4c2.8-1 6.2.2 6 3.2-.2 3-2.4 5.6-4.6 5.4-2-.2-2.2-2.6-2.4-4.4-.2-1.8-.2-3.4 1-4.2z"/></svg>',
};

function setFavicon(kind) {
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.type = "image/svg+xml";
  link.href = "data:image/svg+xml," + encodeURIComponent(FAV[kind] || FAV.plane);
}

// Brand text (top left), tab title and favicon follow the current page
function updateChrome() {
  const icao = AIRPORT_TABS.has(activeTab) ? currentIcao() : null;
  const brand = $("#brand-text");
  if (brand) brand.textContent = icao || "Aviation";
  document.title = [icao, TAB_TITLES[activeTab]].filter(Boolean).join(" ") + " · Aviation";
  const kind = activeTab === "map" ? "globe"
    : (activeTab === "metar" || activeTab === "taf" || activeTab === "notams") ? "windsock" : "plane";
  setFavicon(kind);
}

function showTab(name) {
  activeTab = name;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll("#tabs .nav-item").forEach((item) =>
    item.classList.toggle("has-active", !!item.querySelector(`button[data-tab="${name}"]`)));
  const cog = $("#settings-btn");
  if (cog) cog.classList.toggle("active", name === "settings");
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  if (name === "airport" && lmap) setTimeout(() => lmap.invalidateSize(), 0);
  if (name === "map") initBigMap();
  if (name === "settings") renderSettings();
  if (name === "metar" && typeof metarShown === "function") metarShown();
  if (name === "taf" && typeof tafShown === "function") tafShown();
  if (name === "notams" && typeof notamShown === "function") notamShown();
  updateChrome();
}

function navTo(tab) {
  showTab(tab);
  setUrl(pathFor(tab), false);
  ensureAirport();
}

// An airport page (Airport, METAR, TAF, NOTAMs) with nothing loaded yet starts with the default airport
async function ensureAirport() {
  if (current || !AIRPORT_TABS.has(activeTab)) return;
  if ((await loadAirport(DEFAULT_AIRPORT)) && AIRPORT_TABS.has(activeTab)) setUrl(pathFor(activeTab), true);
}

document.querySelectorAll("#tabs button").forEach((btn) =>
  btn.addEventListener("click", () => {
    navTo(btn.dataset.tab);
    if (btn.closest(".menu")) {
      btn.blur();
      btn.closest(".nav-item").classList.add("suppress");
    }
  }));
document.querySelectorAll("#tabs .nav-item").forEach((item) =>
  item.addEventListener("mouseleave", () => item.classList.remove("suppress")));
$("#brand").addEventListener("click", (e) => {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;   // let "open in new tab" work
  e.preventDefault();
  navTo("airport");
});
$("#settings-btn").addEventListener("click", () => navTo("settings"));

// ---- Settings (kept in this browser's localStorage) ----
const SETTINGS_KEY = "aviation.settings.v1";
const THEME_DEFAULT = { accent: "#4cc2ff", bg: "#0f1720", panel: "#182430", text: "#e6edf3" };
const SAFE_MODE = new URLSearchParams(location.search).has("nocss");   // /settings?nocss switches colours and CSS off
const COUNTRIES = [
  ["AT", "Austria"], ["AU", "Australia"], ["BE", "Belgium"], ["BG", "Bulgaria"], ["CA", "Canada"], ["CH", "Switzerland"],
  ["CZ", "Czechia"], ["DE", "Germany"], ["DK", "Denmark"], ["EE", "Estonia"], ["ES", "Spain"], ["FI", "Finland"],
  ["FR", "France"], ["GB", "United Kingdom"], ["GR", "Greece"], ["HR", "Croatia"], ["HU", "Hungary"], ["IE", "Ireland"],
  ["IS", "Iceland"], ["IT", "Italy"], ["LT", "Lithuania"], ["LU", "Luxembourg"], ["LV", "Latvia"], ["NL", "Netherlands"],
  ["NO", "Norway"], ["NZ", "New Zealand"], ["PL", "Poland"], ["PT", "Portugal"], ["RO", "Romania"], ["SE", "Sweden"],
  ["SI", "Slovenia"], ["SK", "Slovakia"], ["US", "United States"], ["ZA", "South Africa"],
];
const COUNTRY_NAME = Object.fromEntries(COUNTRIES);
let settings = { airspaceKm: null, theme: {}, css: "" };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); } catch (e) { /* use defaults */ }

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* private mode */ }
}

// Widest map view (km) while the airspace layer is on: Settings, then config.js, then 50
function airspaceKm() {
  const v = Number(settings.airspaceKm);
  return v >= 5 && v <= 1500 ? v : Number(CFG.airspaceKm) || 50;
}

function applyAppearance() {
  const root = document.documentElement.style;
  ["--accent", "--bg", "--panel", "--text", "--line", "--muted"].forEach((p) => root.removeProperty(p));
  if (!SAFE_MODE) {
    const theme = settings.theme || {};
    const keys = Object.keys(theme).filter((k) => /^#[0-9a-f]{6}$/i.test(theme[k] || ""));
    keys.forEach((k) => root.setProperty(`--${k}`, theme[k]));
    if (keys.length) {   // keep borders and secondary text readable against whatever colours were picked
      root.setProperty("--line", "color-mix(in srgb, var(--text) 16%, var(--panel))");
      root.setProperty("--muted", "color-mix(in srgb, var(--text) 58%, var(--bg))");
    }
  }
  let el = document.getElementById("user-css");
  if (!el) {
    el = document.createElement("style");
    el.id = "user-css";
    document.head.appendChild(el);
  }
  el.textContent = SAFE_MODE ? "" : settings.css || "";
}

function renderSettings() {
  const host = $("#settings-root");
  if (!host) return;
  const t = { ...THEME_DEFAULT, ...(settings.theme || {}) };
  const pickers = [["accent", "Accent"], ["bg", "Page background"], ["panel", "Cards and header"], ["text", "Text"]]
    .map(([k, label]) => `<label class="set-row"><span>${label}</span><input type="color" data-theme="${k}" value="${esc(t[k])}"></label>`).join("");
  const options = COUNTRIES.map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join("");
  host.innerHTML = `
    <div class="set-grid">
      <div class="card">
        <h2>Map</h2>
        <label class="set-row"><span>Widest map view with airspace on (km)</span>
          <input type="number" id="set-km" min="5" max="500" step="5" value="${airspaceKm()}"></label>
        <p class="muted note">About how many km wide the Map tab may show while the controlled-airspace layer is on. Bigger values load more airspace and look busier.</p>
      </div>

      <div class="card">
        <h2>Colours</h2>
        ${pickers}
        <div class="set-actions"><button type="button" data-act="reset-theme">Reset colours</button></div>
        <p class="muted note">Changes the main page colours and applies instantly. Map tiles and the runway diagram keep their own colours.${SAFE_MODE ? " Safe mode (?nocss) is on: your colours and CSS are switched off for this visit." : ""}</p>
      </div>

      <div class="card set-wide">
        <h2>Airspace data</h2>
        <div id="set-countries" class="table-scroll set-table"><p class="muted pad">Loading…</p></div>
        <p class="muted note" id="set-imported"></p>
        <div class="set-actions">
          <input id="set-cc" list="cc-list" maxlength="2" placeholder="Country, e.g. AT" autocomplete="off">
          <datalist id="cc-list">${options}</datalist>
          <button type="button" data-act="cc-add">Download country</button>
        </div>
        <p class="note muted" id="set-msg">Enter a two-letter country code. Not every country has a file on openAIP.</p>
        <p class="muted note">Data: openAIP, licensed CC BY-NC 4.0. Planning aid only, not for navigation.</p>
      </div>

      <div class="card set-wide">
        <h2>Custom CSS</h2>
        <textarea id="set-css" spellcheck="false" placeholder="/* example:  .card { border-radius: 4px; } */">${esc(settings.css || "")}</textarea>
        <div class="set-actions"><button type="button" data-act="apply-css">Apply</button><button type="button" data-act="clear-css">Clear</button></div>
        <p class="muted note">Saved in this browser only. If the page ever becomes unusable, open <b>/settings?nocss</b> to switch your colours and CSS off, then clear them here.</p>
      </div>
    </div>`;
  loadCountries();
}

async function loadCountries() {
  const el = $("#set-countries");
  if (!el) return;
  try {
    const res = await fetch("/api/airspace/countries");
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || res.statusText);
    el.innerHTML = d.countries.length
      ? `<table><thead><tr><th>Country</th><th class="num">Airspaces</th><th class="num">Waypoints</th><th></th></tr></thead><tbody>${d.countries.map((c) => `
          <tr><td>${esc(COUNTRY_NAME[c.code] || c.code)} <span class="muted">${esc(c.code)}</span></td><td class="num">${esc(c.count)}</td><td class="num">${esc(c.waypoints ?? 0)}</td>
              <td class="num"><button type="button" data-act="cc-update" data-cc="${esc(c.code)}">Update</button>
                              <button type="button" data-act="cc-remove" data-cc="${esc(c.code)}">Remove</button></td></tr>`).join("")}</tbody></table>`
      : "<p class='muted pad'>No airspace data installed yet.</p>";
    const when = d.imported_at ? new Date(d.imported_at).toLocaleDateString("en-GB") : null;
    const note = $("#set-imported");
    if (note) note.textContent = when ? `Last import: ${when}. openAIP publishes new data about every 4 weeks.` : "";
  } catch (e) {
    el.innerHTML = `<p class="error pad">${esc(e.message)}</p>`;
  }
}

async function airspaceAction(kind, cc) {
  const msg = $("#set-msg");
  const say = (text, bad) => {
    if (msg) { msg.textContent = text; msg.className = "note " + (bad ? "error" : "muted"); }
  };
  if (!/^[A-Za-z]{2}$/.test(cc)) { say("Enter a two-letter country code, e.g. AT.", true); return; }
  const code = cc.toUpperCase();
  say(kind === "remove" ? `Removing ${code}…` : `Downloading ${code}… this can take a few seconds.`);
  try {
    const url = kind === "remove" ? `/api/airspace/${code.toLowerCase()}` : `/api/airspace/import/${code.toLowerCase()}`;
    const res = await fetch(url, { method: kind === "remove" ? "DELETE" : "POST" });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || res.statusText);
    say(kind === "remove" ? `${code} removed.` : `${code}: ${d.count} airspaces and ${d.waypoints ?? 0} waypoints imported.`);
    loadCountries();
    if (airOn) loadAirspace();
  } catch (e) {
    say(e.message, true);
  }
}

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
  const d = min - -new Date().getTimezoneOffset();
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

// ---- Map basics (shared by the airport map and the Map tab) ----
// With a CARTO key (web/public/config.js): CARTO basemap, greyed by the .tiles-grey CSS filter.
// Without one, or if CARTO's tiles keep failing: standard OpenStreetMap tiles, greyed the same way.
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

function osmTiles(grey) {
  return L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    className: grey ? "tiles-grey" : "",
    attribution: OSM_ATTR,
  });
}

// grey = true: the clean grey look (airport map). grey = false: full colour (Map tab).
function baseTiles(grey = true) {
  const key = (CFG.cartoKey || "").trim();
  if (!key) {
    console.info("Basemap: OpenStreetMap (no cartoKey found in config.js)");
    return osmTiles(grey);
  }
  const path = grey ? (CFG.cartoPath || "rastertiles/voyager") : "rastertiles/voyager";
  console.info(`Basemap: CARTO ${path}, key length ${key.length}`);

  const carto = L.tileLayer(
    `https://{s}.basemaps.cartocdn.com/${path}/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}`,
    {
      subdomains: "abcd",
      maxNativeZoom: 18,
      maxZoom: 20,
      className: grey ? "tiles-grey" : "",
      attribution: OSM_ATTR + ' &copy; <a href="https://carto.com/attributions">CARTO</a>',
    }
  );

  // If CARTO keeps refusing tiles (bad key, restrictions), switch to OpenStreetMap so the map still works
  let errors = 0;
  carto.on("tileerror", () => {
    if (++errors === 4 && carto._map) {
      console.warn("CARTO tiles are failing. Check the key and restrictions. Falling back to OpenStreetMap.");
      const map = carto._map;
      map.removeLayer(carto);
      osmTiles(grey).addTo(map);
    }
  });
  return carto;
}

function addFullscreenControl(map, el) {
  const Ctl = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const btn = L.DomUtil.create("a", "leaflet-control fs-btn");
      btn.href = "#";
      btn.title = "Fullscreen";
      btn.innerHTML = "&#x26F6;";
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, "click", (e) => {
        L.DomEvent.preventDefault(e);
        if (document.fullscreenElement) document.exitFullscreen();
        else if (el.requestFullscreen) el.requestFullscreen();
      });
      return btn;
    },
  });
  new Ctl().addTo(map);
  document.addEventListener("fullscreenchange", () => setTimeout(() => map.invalidateSize(), 100));
}

// ---- Map tab: colourful map with the airports in view, filtered by zoom ----
let bigLayer = null, bigAbort = null, bigTimer = null;
let bigAirports = [];

function initBigMap() {
  const el = $("#big-map");
  if (!el || typeof L === "undefined") return;
  if (bigMap) { setTimeout(() => bigMap.invalidateSize(), 0); return; }
  bigMap = L.map(el, {
    minZoom: 3,
    maxZoom: 18,
    maxBounds: [[-85, -180], [85, 180]],
    zoomSnap: 0.25,
    maxBoundsViscosity: 1.0,
  }).setView([50.5, 10.5], 6);
  baseTiles(false).addTo(bigMap);
  L.control.scale({ metric: true, imperial: true }).addTo(bigMap);
  addFullscreenControl(bigMap, el);
  initAirspace(el);
  bigLayer = L.layerGroup().addTo(bigMap);
  bigMap.on("moveend", () => {
    clearTimeout(bigTimer);
    bigTimer = setTimeout(loadBigAirports, 250);
  });
  loadBigAirports();
}

async function loadBigAirports() {
  if (!bigMap) return;
  const b = bigMap.getBounds();
  const q = new URLSearchParams({
    south: b.getSouth().toFixed(4), north: b.getNorth().toFixed(4),
    west: b.getWest().toFixed(4), east: b.getEast().toFixed(4),
    zoom: Math.round(bigMap.getZoom()),
  });
  if (bigAbort) bigAbort.abort();
  bigAbort = new AbortController();
  try {
    const res = await fetch(`/api/map/airports?${q}`, { signal: bigAbort.signal });
    if (!res.ok) return;
    bigAirports = (await res.json()).airports;
    drawBigAirports();
  } catch (e) {
    /* aborted by a newer request, or offline: keep what is on screen */
  }
}

function drawBigAirports() {
  if (!bigMap || !bigLayer) return;
  bigLayer.clearLayers();
  const placed = [];
  const hit = (a, b) => a.x < b.x + b.w + 3 && b.x < a.x + a.w + 3 && a.y < b.y + b.h + 3 && b.y < a.y + a.h + 3;
  bigAirports.forEach((ap) => {            // already ordered large -> medium -> small
    const tier = ap.type === "large_airport" ? "large" : ap.type === "medium_airport" ? "medium" : "small";
    const label = ap.iata || ap.icao || ap.ident;
    const w = label.length * 8 + 18, h = tier === "large" ? 24 : 21;
    const pt = bigMap.latLngToContainerPoint([ap.lat, ap.lon]);
    const box = { x: pt.x - w / 2, y: pt.y - h / 2, w, h };
    if (placed.some((p) => hit(box, p))) return;   // would overlap a bigger airport: shown when you zoom in
    placed.push(box);
    const code = ap.icao || ap.ident;
    const place = [ap.city, ap.country].filter(Boolean).join(", ");
    const popup = `<div class="apt-pop"><b>${esc(ap.name)}</b><br>${esc([ap.iata, ap.icao].filter(Boolean).join(" / "))}<br>
      <span class="apt-sub">${esc(place)}</span><br>
      <button type="button" data-open-airport="${esc(code)}">Open airport →</button></div>`;
    L.marker([ap.lat, ap.lon], {
      icon: L.divIcon({ className: "apt-wrap", html: `<div class="apt apt-${tier}">${esc(label)}</div>`, iconSize: [w, h], iconAnchor: [w / 2, h / 2] }),
      zIndexOffset: tier === "large" ? 300 : tier === "medium" ? 200 : 100,
      title: ap.name,
    }).bindPopup(popup).addTo(bigLayer);
  });
}

// ---- Map tab: controlled airspace layer (data: openAIP, CC BY-NC 4.0) ----
const AIR_ATTR = 'Airspace &copy; <a href="https://www.openaip.net">openAIP</a> (CC BY-NC 4.0)';

const AIR_CLASS = {
  A: { color: "#7b1fa2", fill: 0.16, w: 2,   text: "IFR only · ATC clearance, all traffic separated" },
  B: { color: "#3949ab", fill: 0.16, w: 2,   text: "IFR + VFR · clearance, all traffic separated" },
  C: { color: "#d81b60", fill: 0.15, w: 2,   text: "IFR + VFR · clearance; VFR gets traffic info on VFR" },
  D: { color: "#1e88e5", fill: 0.15, w: 2.2, text: "IFR + VFR · clearance; traffic info between IFR and VFR" },
  E: { color: "#00897b", fill: 0.07, w: 1.5, text: "IFR controlled · VFR needs no clearance" },
  F: { color: "#6d4c41", fill: 0.10, w: 1.5, text: "Advisory service only (rare)" },
};

const AIR_ICONS = {
  parachute: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11a9 9 0 0 1 18 0z" fill="currentColor"/><path d="M3 11l9 8M21 11l-9 8M12 11v8"/><circle cx="12" cy="20.6" r="1.4" fill="currentColor"/></svg>',
  glider: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M2 11.2L11 10.4V6Q12 3 13 6V10.4L22 11.2V12.4L13 12V17.5L15.5 19V20L12 19.2L8.5 20V19L11 17.5V12L2 12.4Z"/></svg>',
  kite: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M12 2l6 7-6 9-6-9z"/><path d="M12 18c0 2.2-2 2.2-2 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};
const AIR_TOWER = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="11.2" y="0.8" width="1.6" height="3.6" rx="0.4"/><path d="M6.2 5H17.8L19.6 8.6H4.4Z"/><rect x="4.4" y="9" width="15.2" height="3.4" rx="0.8"/><path d="M9.6 12.8H14.4L15.4 21.6H8.6Z"/><rect x="5.5" y="21.2" width="13" height="2.2" rx="0.6"/></svg>';

// Special-use areas, by OpenAIP type code (colours avoid the class colours above)
const AIR_PARA = { kind: "para", label: "Parachuting area", color: "#e65100", dash: "2 4", fill: 0.08, icon: "parachute", chip: "PARA" };
const AIR_SPECIAL = {
  1:  { kind: "R",    label: "Restricted area (R)",              color: "#d32f2f", dash: "8 5", fill: 0.10, badge: "R" },
  2:  { kind: "D",    label: "Danger area (D)",                  color: "#f57c00", dash: "8 5", fill: 0.10, badge: "D" },
  3:  { kind: "P",    label: "Prohibited area (P)",              color: "#b71c1c", dash: null,  fill: 0.22, badge: "P" },
  5:  { kind: "TMZ",  label: "Transponder mandatory zone (TMZ)", color: "#546e7a", dash: "2 5", fill: 0,    badge: "TMZ" },
  6:  { kind: "RMZ",  label: "Radio mandatory zone (RMZ)",       color: "#546e7a", dash: "7 5", fill: 0,    badge: "RMZ" },
  8:  { kind: "TRA",  label: "Temporary reserved area (TRA)",    color: "#d32f2f", dash: "3 4", fill: 0.08, badge: "TRA" },
  9:  { kind: "TSA",  label: "Temporary segregated area (TSA)",  color: "#d32f2f", dash: "3 4", fill: 0.08, badge: "TSA" },
  13: { kind: "ATZ",  label: "Aerodrome traffic zone (ATZ)",     color: "#5c6bc0", dash: "5 4", fill: 0.05, badge: "ATZ" },
  14: { kind: "MATZ", label: "Military ATZ (MATZ)",              color: "#5c6bc0", dash: "5 4", fill: 0.05, badge: "MATZ" },
  18: { kind: "WARN", label: "Warning area",                     color: "#ef6c00", dash: "8 5", fill: 0.08, badge: "W" },
  20: { kind: "HTZ",  label: "Helicopter traffic zone (HTZ)",    color: "#5c6bc0", dash: "5 4", fill: 0.05, badge: "HTZ" },
  21: { kind: "glide", label: "Gliding sector",                  color: "#43a047", dash: "6 4", fill: 0.07, icon: "glider", chip: "GLD" },
  25: { kind: "MIL",  label: "Military training area",           color: "#78909c", dash: "1 5", fill: 0.04, badge: "MIL" },
  28: { kind: "rec",  label: "Other recreational activity area", color: "#fb8c00", dash: "2 4", fill: 0.06, icon: "kite", chip: "REC" },
};
const AIR_BADGE_ORDER = ["P", "R", "D", "WARN", "para", "glide", "TRA", "TSA", "rec", "ATZ", "MATZ", "HTZ", "MIL", "RMZ", "TMZ"];
const AIR_LEGEND = [3, 1, 2, "para", 21, 28, 13, 6, 5, 8, 25];

let airOn = false, airBtn = null, airPanel = null, airLayer = null, airBadges = null;
let airMenu = null, wpLayer = null, wpAbort = null, wpData = [];

// What the dropdown under the tower button switches on and off (remembered in this browser)
const AIRFILTER_KEY = "aviation.airfilter.v1";
const airFilter = { classes: { A: true, B: true, C: true, D: true, E: true, F: true, G: false }, special: true, waypoints: true };
try {
  const saved = JSON.parse(localStorage.getItem(AIRFILTER_KEY) || "{}");
  Object.assign(airFilter.classes, saved.classes || {});
  if ("special" in saved) airFilter.special = !!saved.special;
  if ("waypoints" in saved) airFilter.waypoints = !!saved.waypoints;
} catch (e) { /* use defaults */ }
function saveAirFilter() {
  try { localStorage.setItem(AIRFILTER_KEY, JSON.stringify(airFilter)); } catch (e) { /* private mode */ }
}

const AIR_G = { color: "#78909c", w: 1.2, dash: "3 5" };      // class G: faint outline only, and only when ticked

// Waypoint symbols: VFR reporting points (triangle) and navaids (VOR hexagon, NDB circle, DME/TACAN square)
const WP_RPP = "#37474f", WP_NAV = "#0d47a1";
function wpSymbol(kind, compulsory) {
  const open = `<svg viewBox="0 0 16 16" width="14" height="14">`;
  if (kind === "rpp") {
    return `${open}<path d="M8 2L14 13H2Z" fill="${compulsory ? WP_RPP : "#fff"}" stroke="${WP_RPP}" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
  }
  if (kind === "vor") {
    return `${open}<path d="M8 1.5L13.5 4.7V11.3L8 14.5L2.5 11.3V4.7Z" fill="#fff" stroke="${WP_NAV}" stroke-width="1.8"/><circle cx="8" cy="8" r="1.6" fill="${WP_NAV}"/></svg>`;
  }
  if (kind === "ndb") {
    return `${open}<circle cx="8" cy="8" r="5.5" fill="#fff" stroke="${WP_NAV}" stroke-width="1.8" stroke-dasharray="2 2"/><circle cx="8" cy="8" r="1.6" fill="${WP_NAV}"/></svg>`;
  }
  return `${open}<rect x="3" y="3" width="10" height="10" fill="#fff" stroke="${WP_NAV}" stroke-width="1.8"/><circle cx="8" cy="8" r="1.4" fill="${WP_NAV}"/></svg>`;
}
const navClass = (sub) => (sub === 2 ? "ndb" : sub >= 3 && sub <= 8 ? "vor" : "dme");

function wpLegend() {
  const row = (sym, text) => `<div class="lg-row"><span class="lg-badge">${sym}</span><span class="lg-t">${text}</span></div>`;
  return row(wpSymbol("rpp", true), "VFR reporting point (compulsory)")
    + row(wpSymbol("rpp", false), "VFR reporting point (on request)")
    + row(wpSymbol("vor"), "VOR, VOR-DME, VORTAC")
    + row(wpSymbol("ndb"), "NDB")
    + row(wpSymbol("dme"), "DME, TACAN");
}

function airMenuHtml() {
  const classes = ["A", "B", "C", "D", "E", "F", "G"].map((k) => {
    const c = AIR_CLASS[k];
    const sw = c ? `<span class="lg-sw" style="background:${c.color}33;border-color:${c.color}"></span>` : `<span class="lg-sw lg-none"></span>`;
    return `<label class="am-row"><input type="checkbox" data-aclass="${k}"${airFilter.classes[k] ? " checked" : ""}>${sw}<b>${k}</b></label>`;
  }).join("");
  return `<div class="am-title">Airspace class</div>${classes}
    <div class="am-sep"></div>
    <label class="am-row"><input type="checkbox" data-aspecial="1"${airFilter.special ? " checked" : ""}><span class="am-sym">${airBadgeHtml(AIR_SPECIAL[1])}</span><span>Special areas</span></label>
    <label class="am-row"><input type="checkbox" data-awp="1"${airFilter.waypoints ? " checked" : ""}><span class="am-sym">${wpSymbol("rpp", true)}</span><span>Waypoints</span></label>`;
}

function onAirMenuChange(e) {
  const d = e.target.dataset || {};
  if (d.aclass) airFilter.classes[d.aclass] = e.target.checked;
  else if (d.aspecial) airFilter.special = e.target.checked;
  else if (d.awp) airFilter.waypoints = e.target.checked;
  else return;
  saveAirFilter();
  drawAirspace();                                  // classes and special areas: redraw what is already loaded
  if (d.awp) loadWaypoints();
}

async function loadWaypoints() {
  if (!bigMap || !airOn) return;
  if (!airFilter.waypoints) {
    wpData = [];
    if (wpLayer) wpLayer.clearLayers();
    return;
  }
  const b = bigMap.getBounds().pad(0.15);
  const q = new URLSearchParams({
    south: b.getSouth().toFixed(4), north: b.getNorth().toFixed(4),
    west: b.getWest().toFixed(4), east: b.getEast().toFixed(4),
  });
  if (wpAbort) wpAbort.abort();
  wpAbort = new AbortController();
  try {
    const res = await fetch(`/api/map/waypoints?${q}`, { signal: wpAbort.signal });
    if (!res.ok) return;
    const body = await res.json();
    if (!airOn) return;
    wpData = body.waypoints;
    drawWaypoints();
  } catch (e) {
    /* aborted by a newer request, or offline: keep what is on screen */
  }
}

function drawWaypoints() {
  if (!bigMap || !wpLayer) return;
  wpLayer.clearLayers();
  if (!airOn || !airFilter.waypoints) return;
  const view = bigMap.getBounds();
  const placed = [];
  const hit = (p, q) => p.x < q.x + q.w + 2 && q.x < p.x + p.w + 2 && p.y < q.y + q.h + 2 && q.y < p.y + p.h + 2;
  const order = (w) => (w.kind === "nav" ? 0 : w.compulsory ? 1 : 2);   // navaids get their label first
  [...wpData].sort((a, b) => order(a) - order(b)).forEach((w) => {
    const ll = L.latLng(w.lat, w.lon);
    if (!view.contains(ll)) return;
    const kind = w.kind === "nav" ? navClass(w.subtype) : "rpp";
    const text = w.kind === "nav" ? (w.ident || w.name) : w.name;
    const pt = bigMap.latLngToContainerPoint(ll);
    const box = { x: pt.x - 7, y: pt.y - 8, w: 18 + Math.round((text || "").length * 6.3) + 6, h: 16 };
    const showLabel = !!text && !placed.some((p) => hit(box, p));     // the symbol always shows; the label only if it fits
    if (showLabel) placed.push(box);
    const elev = w.elevation_m != null ? `Elevation ${esc(Math.round(w.elevation_m))} m` : "";
    const popup = w.kind === "nav"
      ? `<div class="apt-pop"><b>${esc(w.ident || "")}${w.ident ? " · " : ""}${esc(w.name)}</b><br>${esc(w.subtype_name || "Navaid")}${w.freq ? " · " + esc(w.freq) : ""}<br><span class="apt-sub">${w.range_nm ? "Range " + esc(Math.round(w.range_nm)) + " NM · " : ""}${elev}</span></div>`
      : `<div class="apt-pop"><b>${esc(w.name)}</b><br>VFR reporting point · ${w.compulsory ? "compulsory" : "on request"}<br><span class="apt-sub">${elev}</span></div>`;
    L.marker(ll, {
      icon: L.divIcon({
        className: "wp-wrap",
        html: `<div class="wp">${wpSymbol(kind, w.compulsory)}${showLabel ? `<span class="wp-l">${esc(text)}</span>` : ""}</div>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      }),
      zIndexOffset: w.kind === "nav" ? 50 : 0,
      title: text || "",
    }).bindPopup(popup).addTo(wpLayer);
  });
}
let airData = [], airAbort = null, airTimer = null;

function airKind(a) {
  const sp = AIR_SPECIAL[a.type];
  if (sp && sp.kind === "rec" && (a.activity === 1 || /\bPARA(CHUTE|\.|\b)/i.test(a.name || ""))) return AIR_PARA;
  return sp || null;
}

function airStyle(a) {
  const sp = airKind(a);
  if (sp) {
    if (!airFilter.special) return null;
    return { color: sp.color, weight: 1.6, opacity: 0.9, dashArray: sp.dash, fillColor: sp.color, fillOpacity: sp.fill };
  }
  if (!a.class || !airFilter.classes[a.class]) return null;
  const c = AIR_CLASS[a.class];
  if (c) return { color: c.color, weight: c.w, opacity: 0.9, fillColor: c.color, fillOpacity: c.fill };
  if (a.class === "G") return { color: AIR_G.color, weight: AIR_G.w, opacity: 0.8, dashArray: AIR_G.dash, fillColor: AIR_G.color, fillOpacity: 0.02 };
  return null;
}

function airBadgeHtml(sp) {
  return sp.icon
    ? `<div class="asp-badge asp-ico" style="background:${sp.color}">${AIR_ICONS[sp.icon]}</div>`
    : `<div class="asp-badge" style="background:${sp.color}">${esc(sp.badge)}</div>`;
}

function airPanelHtml() {
  const classes = Object.keys(AIR_CLASS).map((k) => `
    <div class="lg-row"><span class="lg-sw" style="background:${AIR_CLASS[k].color}33;border-color:${AIR_CLASS[k].color}"></span>
      <b>${k}</b><span class="lg-t">${esc(AIR_CLASS[k].text)}</span></div>`).join("") + `
    <div class="lg-row"><span class="lg-sw lg-none"></span><b>G</b><span class="lg-t">Uncontrolled · left uncoloured</span></div>`;
  const special = AIR_LEGEND.map((k) => {
    const sp = k === "para" ? AIR_PARA : AIR_SPECIAL[k];
    return `<div class="lg-row"><span class="lg-badge">${airBadgeHtml(sp)}</span><span class="lg-t">${esc(sp.label)}</span></div>`;
  }).join("");
  return `
    <div class="air-head"><b>Controlled airspace</b><button type="button" class="air-x" aria-label="Close">&times;</button></div>
    <div class="air-body">
      <h4>ICAO class</h4>${classes}
      <h4>Special areas</h4>${special}
      <h4>Waypoints</h4>${wpLegend()}
      <p class="air-note">Click the map to list every airspace at that point, lowest first. Heights are AGL, AMSL or flight level as published.</p>
      <p class="air-note" id="air-status"></p>
      <p class="air-note">Countries: add more in Settings (cog, top right). Data: openAIP (CC BY-NC 4.0). Planning aid only, not for navigation.</p>
    </div>`;
}

function initAirspace(el) {
  bigMap.createPane("airspace");
  bigMap.getPane("airspace").style.zIndex = 350;      // above the tiles, below the airport markers
  airLayer = L.layerGroup().addTo(bigMap);
  airBadges = L.layerGroup().addTo(bigMap);
  wpLayer = L.layerGroup().addTo(bigMap);

  const Ctl = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const wrap = L.DomUtil.create("div", "air-ctl");
      const btn = L.DomUtil.create("a", "air-btn", wrap);
      btn.href = "#";
      btn.title = "Controlled airspace";
      btn.setAttribute("role", "button");
      btn.setAttribute("aria-pressed", "false");
      btn.innerHTML = AIR_TOWER;
      airBtn = btn;
      airMenu = L.DomUtil.create("div", "air-menu", wrap);
      airMenu.innerHTML = airMenuHtml();
      L.DomEvent.disableClickPropagation(wrap);
      L.DomEvent.disableScrollPropagation(wrap);
      L.DomEvent.on(btn, "click", (e) => { L.DomEvent.preventDefault(e); setAirspace(!airOn); });
      airMenu.addEventListener("change", onAirMenuChange);
      return wrap;
    },
  });
  new Ctl().addTo(bigMap);                              // added after zoom + fullscreen, so it sits below them

  airPanel = L.DomUtil.create("div", "air-panel", bigMap.getContainer());
  airPanel.innerHTML = airPanelHtml();
  L.DomEvent.disableClickPropagation(airPanel);
  L.DomEvent.disableScrollPropagation(airPanel);
  airPanel.addEventListener("click", (e) => { if (e.target.closest(".air-x")) setAirspace(false); });

  bigMap.on("moveend", () => {
    if (!airOn) return;
    clearTimeout(airTimer);
    airTimer = setTimeout(() => { loadAirspace(); loadWaypoints(); }, 300);
  });
  bigMap.on("resize", () => { if (airOn) updateAirMinZoom(); });
  bigMap.on("click", onAirClick);
}

// Zoom-out limit: the whole map width shows about 50 km
function updateAirMinZoom() {
  const size = bigMap.getSize();
  const lat = bigMap.getCenter().lat;
  const z = Math.log2((156543.03 * Math.cos((lat * Math.PI) / 180) * size.x) / (airspaceKm() * 1000));
  bigMap.setMinZoom(Math.max(Math.ceil(z * 4) / 4, 3));   // zooms in automatically if currently further out
}

function setAirspace(on) {
  airOn = on;
  airBtn.classList.toggle("on", on);
  airBtn.setAttribute("aria-pressed", String(on));
  airPanel.classList.toggle("open", on);
  airMenu.classList.toggle("open", on);
  if (on) {
    bigMap.attributionControl.addAttribution(AIR_ATTR);
    const a = current && current.airport;
    if (bigMap.getZoom() < 9 && a && a.latitude_deg != null) {
      bigMap.setView([a.latitude_deg, a.longitude_deg], 11.5, { animate: false });   // start at the airport you looked up
    }
    updateAirMinZoom();
    loadAirspace();
    loadWaypoints();
  } else {
    bigMap.attributionControl.removeAttribution(AIR_ATTR);
    bigMap.setMinZoom(3);
    airLayer.clearLayers();
    airBadges.clearLayers();
    airData = [];
    wpData = [];
    wpLayer.clearLayers();
    bigMap.closePopup();
  }
}

function setAirStatus(text) {
  const el = $("#air-status");
  if (el) el.textContent = text;
}

async function loadAirspace() {
  if (!bigMap || !airOn) return;
  const b = bigMap.getBounds().pad(0.15);
  const q = new URLSearchParams({
    south: b.getSouth().toFixed(4), north: b.getNorth().toFixed(4),
    west: b.getWest().toFixed(4), east: b.getEast().toFixed(4),
  });
  if (airAbort) airAbort.abort();
  airAbort = new AbortController();
  try {
    const res = await fetch(`/api/map/airspace?${q}`, { signal: airAbort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!airOn) return;
    airData = body.airspaces;
    drawAirspace();
    const when = body.imported_at ? new Date(body.imported_at).toLocaleDateString("en-GB") : "?";
    setAirStatus(body.count === 0
      ? "No airspace data for this area. Add the country in Settings (cog, top right)."
      : `${body.count} airspace${body.count === 1 ? "" : "s"} loaded${body.truncated ? " (limit reached: zoom in)" : ""}. Data imported ${when}.`);
  } catch (e) {
    if (e.name !== "AbortError") setAirStatus(`Could not load airspace: ${e.message}`);
  }
}

function drawAirspace() {
  if (!bigMap || !airOn) return;
  airLayer.clearLayers();
  airBadges.clearLayers();
  const items = airData.map((a) => ({ a, st: airStyle(a), sp: airKind(a) })).filter((x) => x.st);
  const rank = (x) => (x.sp ? 6 : { G: -1, E: 0, F: 1, A: 2, B: 3, C: 4, D: 5 }[x.a.class]);
  items.sort((p, q) => rank(p) - rank(q) || q.a.upper_ft - p.a.upper_ft);   // low floors end up on top
  items.forEach(({ a, st }) => {
    L.geoJSON({ type: "Feature", geometry: a.geometry }, { style: () => st, interactive: false, pane: "airspace" }).addTo(airLayer);
  });

  // small markers for the special areas; overlapping ones are skipped until you zoom in
  const placed = [];
  const hit = (p, q) => p.x < q.x + q.w + 3 && q.x < p.x + p.w + 3 && p.y < q.y + q.h + 3 && q.y < p.y + p.h + 3;
  const view = bigMap.getBounds();
  items
    .filter((x) => x.sp && x.a.label)
    .sort((p, q) => AIR_BADGE_ORDER.indexOf(p.sp.kind) - AIR_BADGE_ORDER.indexOf(q.sp.kind))
    .forEach(({ a, sp }) => {
      const ll = L.latLng(a.label[0], a.label[1]);
      if (!view.contains(ll)) return;
      const pt = bigMap.latLngToContainerPoint(ll);
      const w = sp.icon ? 24 : Math.max(22, sp.badge.length * 7 + 12), h = 22;
      const box = { x: pt.x - w / 2, y: pt.y - h / 2, w, h };
      if (placed.some((p) => hit(box, p))) return;
      placed.push(box);
      L.marker(ll, {
        icon: L.divIcon({ className: "asp-wrap", html: airBadgeHtml(sp), iconSize: [w, h], iconAnchor: [w / 2, h / 2] }),
        interactive: false,
        keyboard: false,
      }).addTo(airBadges);
    });
}

// ---- click: everything at this point ----
function ptInRing(pt, ring) {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function ptInGeom(pt, g) {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
  return polys.some((poly) => ptInRing(pt, poly[0]) && !poly.slice(1).some((hole) => ptInRing(pt, hole)));
}

function onAirClick(e) {
  if (!airOn) return;
  const pt = [e.latlng.lng, e.latlng.lat];
  const hits = airData.filter((a) => airStyle(a) && ptInGeom(pt, a.geometry));
  if (!hits.length) return;
  hits.sort((p, q) => p.lower_ft - q.lower_ft || p.upper_ft - q.upper_ft);
  const rows = hits.slice(0, 14).map((a) => {
    const sp = airKind(a);
    const color = sp ? sp.color : (AIR_CLASS[a.class] || AIR_G).color;
    const chip = sp ? (sp.badge || sp.chip) : a.class;
    const f = a.freq && a.freq[0] ? `<br><span class="asp-sub">${esc(a.freq[0].name || "")} ${esc(a.freq[0].value || "")}</span>` : "";
    const flags = `${a.notam ? " · by NOTAM" : ""}${a.on_request ? " · on request" : ""}`;
    return `<tr>
      <td><span class="asp-chip" style="background:${color}">${esc(chip)}</span></td>
      <td><b>${esc(a.name)}</b><br><span class="asp-sub">${esc(a.type_name)}${esc(flags)}</span>${f}</td>
      <td class="asp-lim">${esc(a.lower ?? "?")}<br>to ${esc(a.upper ?? "?")}</td>
    </tr>`;
  }).join("");
  const more = hits.length > 14 ? `<div class="asp-sub">+ ${hits.length - 14} more</div>` : "";
  L.popup({ maxWidth: 380 })
    .setLatLng(e.latlng)
    .setContent(`<div class="asp-pop"><div class="asp-ph">Airspace at this point, lowest first</div><div class="asp-scroll"><table>${rows}</table></div>${more}</div>`)
    .openOn(bigMap);
}

// ---- Loading ----
async function loadAirport(code) {
  const my = ++loadSeq;
  const out = $("#airport-result");
  out.innerHTML = "<p class='soon'>Loading…</p>";
  const fail = (msg) => {
    current = null;
    $("#ap-title").innerHTML = "<span class='airport-name muted'>No airport</span>";
    out.innerHTML = `<p class="error">${esc(msg)}</p>`;
    updateChrome();
    if (typeof metarAirportChanged === "function") metarAirportChanged();
    if (typeof tafAirportChanged === "function") tafAirportChanged();
    if (typeof notamAirportChanged === "function") notamAirportChanged();
    return false;
  };
  try {
    const res = await fetch(`/api/airports/${encodeURIComponent(code)}`);
    const body = await res.json();
    if (my !== loadSeq) return false;               // a newer lookup has taken over
    if (!res.ok) return fail(body.detail || res.statusText);
    renderAirport(body);
    updateChrome();
    if (typeof metarAirportChanged === "function") metarAirportChanged();
    if (typeof tafAirportChanged === "function") tafAirportChanged();
    if (typeof notamAirportChanged === "function") notamAirportChanged();
    return true;
  } catch (e) {
    return my === loadSeq ? fail(`Request failed: ${e.message}`) : false;
  }
}

// Show a tab, look the airport up, then put /<tab>/<ICAO> in the address bar
async function openAirport(code, tab = "airport") {
  showTab(tab);
  const ok = await loadAirport(code);
  if (ok) setUrl(pathFor(activeTab), false);
  return ok;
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
  if (!current || current.airport.ident !== ident) return;
  taxi = next;
  if (lmap) {                                   // the OSM runway line may now be available for the map
    const b = drawRunways();
    if (!mapFitted && b.length) { lmap.fitBounds(b, { padding: [50, 50], maxZoom: 15 }); mapFitted = true; }
  }
  renderDiagram();
}

async function loadCheck(ident) {
  check.status = "loading";
  renderDiagram();
  let next;
  try {
    const res = await fetch(`/api/airports/${encodeURIComponent(ident)}/taxiways/check`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.detail || res.statusText);
    next = { status: "ok", data: body, error: null };
  } catch (e) {
    next = { status: "error", data: null, error: e.message };
  }
  if (!current || current.airport.ident !== ident) return;
  Object.assign(check, next);
  renderDiagram();
}

// ---- Page ----
function renderAirport(data) {
  if (lmap) { lmap.remove(); lmap = null; }
  windLayer = null;
  rwyLines = [];
  rwyLayer = null;
  mapFitted = false;
  wind = null;
  taxi = { status: "idle" };
  check = { open: false, status: "idle", data: null, error: null, q: "" };
  diagZoom = 1;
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

  $("#ap-title").innerHTML = `
    <span class="airport-name">${esc(a.name)}</span>${codes}
    <span class="sep">|</span><span class="place">${esc(place)}</span>`;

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
        <span class="muted">— taxiways, aprons and map data (ODbL)</span></li>
    <li><a href="https://carto.com/attributions" target="_blank" rel="noopener">CARTO</a>
        <span class="muted">— basemap tiles (when a key is configured)</span></li>
    <li><a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a> <span class="muted">— map library</span></li>`;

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

  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);
  tickClock();

  loadTaxiways(a.ident);   // also draws the runway diagram (first in a "loading" state)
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

// ---- Airport map (Leaflet) ----
function beyond(a, b, m) {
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

  const lat = a.latitude_deg, lon = a.longitude_deg;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const width = Math.max(el.clientWidth, 300);
  // Zoom-out limit: the whole box shows about 30 km across. Panning is limited to about ±20 km.
  const minZoom = Math.ceil(Math.log2((156543.03 * cosLat * width) / 30000) * 4) / 4;
  const dLat = 20000 / 110540, dLon = 20000 / (111320 * cosLat);

  lmap = L.map(el, {
    zoomSnap: 0.25,
    minZoom,
    maxZoom: 18,
    maxBounds: [[lat - dLat, lon - dLon], [lat + dLat, lon + dLon]],
    maxBoundsViscosity: 1.0,
  }).setView([lat, lon], Math.max(13, minZoom));
  baseTiles().addTo(lmap);
  L.control.scale({ metric: true, imperial: true }).addTo(lmap);

  const bounds = drawRunways();
  if (bounds.length) { lmap.fitBounds(bounds, { padding: [50, 50], maxZoom: 15 }); mapFitted = true; }
  lmap.on("moveend zoomend resize", drawWind);
  drawWind();
}

// Where to draw a runway on the airport map. Returns {le, he, approx} or null.
function runwayEnds(r) {
  // 1. threshold coordinates from OurAirports
  if ([r.le_latitude_deg, r.le_longitude_deg, r.he_latitude_deg, r.he_longitude_deg].every((v) => v != null)) {
    return { le: [r.le_latitude_deg, r.le_longitude_deg], he: [r.he_latitude_deg, r.he_longitude_deg], approx: false };
  }
  // 2. the runway line from OpenStreetMap (arrives with the taxiway data)
  if (taxi.status === "ok") {
    const jn = taxi.data.runways.find((x) => x.le_ident === r.le_ident && x.he_ident === r.he_ident);
    if (jn && jn.axis) return { le: jn.axis.le, he: jn.axis.he, approx: false };
  }
  // 3. last resort: centred on the airport point, using the runway's heading and length
  const a = current.airport;
  if (a.latitude_deg == null || a.longitude_deg == null) return null;
  let hdg = r.le_heading_deg_true;
  if (hdg == null) {
    const m = /^(\d{1,2})/.exec(r.le_ident || "");
    if (m) hdg = Number(m[1]) * 10;
  }
  if (hdg == null) return null;
  const half = (r.length_m || 400) / 2;
  const rad = (hdg * Math.PI) / 180;
  const dLat = (Math.cos(rad) * half) / 110540;
  const dLon = (Math.sin(rad) * half) / (111320 * Math.cos((a.latitude_deg * Math.PI) / 180));
  return {
    le: [a.latitude_deg - dLat, a.longitude_deg - dLon],
    he: [a.latitude_deg + dLat, a.longitude_deg + dLon],
    approx: true,
  };
}

// (Re)draw all runway lines and end labels; returns the points to fit the map around.
function drawRunways() {
  const bounds = [];
  if (!lmap) return bounds;
  if (rwyLayer) rwyLayer.remove();
  rwyLayer = L.layerGroup().addTo(lmap);
  rwyLines = [];
  current.runways.forEach((r, i) => {
    const ends = runwayEnds(r);
    if (!ends) { rwyLines[i] = null; return; }
    const p1 = ends.le, p2 = ends.he;
    bounds.push(p1, p2);
    const line = L.polyline([p1, p2], { color: "#2b3948", weight: 7, opacity: 0.95, dashArray: ends.approx ? "10 8" : null }).addTo(rwyLayer);
    line.on("click", () => selectRunway(i));
    line.bindTooltip(`${r.le_ident} / ${r.he_ident}${ends.approx ? " (approximate position)" : ""}`, { sticky: true });
    rwyLines[i] = line;
    [[p1, p2, r.le_ident], [p2, p1, r.he_ident]].forEach(([end, other, ident]) => {
      L.marker(beyond(end, other, 220), {
        icon: L.divIcon({ className: "rwy-lbl", html: `<span>${esc(ident)}</span>`, iconSize: [44, 16], iconAnchor: [22, 8] }),
        interactive: false,
        keyboard: false,
      }).addTo(rwyLayer);
    });
  });
  styleRunways();
  return bounds;
}

function styleRunways() {
  rwyLines.forEach((l, i) => {
    if (l) l.setStyle({ color: i === selectedRwy ? "#0b6bcb" : "#2b3948" });
  });
}

// ---- Wind arrows ----
function updateWindReadout() {
  const el = $("#wind-readout");
  if (!el) return;
  if (!wind) {
    el.innerHTML = "<span class='muted'>No METAR wind for this airport. Use the test boxes to preview.</span>";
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
  const rot = (wind.dir + 180) % 360;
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

// ---- Runway diagram ----
function northArrow(r) {
  if (r.le_heading_deg_true == null) return "";
  const rot = 90 - r.le_heading_deg_true;   // the diagram has the runway axis pointing right
  const a = (rot * Math.PI) / 180;
  const tx = Math.sin(a) * 17, ty = -Math.cos(a) * 17;
  return `<svg class="north" width="34" height="34" viewBox="-20 -20 40 40" role="img" aria-label="North">
    <title>North</title>
    <circle r="12" class="n-ring"/>
    <g transform="rotate(${rot.toFixed(1)})"><path d="M0 -9 L4 5 L0 2.5 L-4 5 Z" class="n-arrow"/></g>
    <text class="n-txt" x="${tx.toFixed(1)}" y="${ty.toFixed(1)}">N</text>
  </svg>`;
}

function renderDiagram() {
  const host = $("#rwy-diagram");
  if (!host || !current) return;
  const rs = current.runways;
  if (!rs.length) {
    host.innerHTML = "<p class='muted'>No runway data.</p>";
    return;
  }
  const r = rs[selectedRwy];
  const ok = taxi.status === "ok";
  const jn = ok ? taxi.data.runways.find((x) => x.le_ident === r.le_ident && x.he_ident === r.he_ident) : null;
  const af = ok ? taxi.data.airfield : null;

  const tabs = rs.map((x, i) =>
    `<button class="rtab${i === selectedRwy ? " active" : ""}" data-rwy="${i}">${esc(x.le_ident)}/${esc(x.he_ident)}</button>`).join("");
  const zooms = [1, 2].map((z) =>
    `<button class="rtab${z === diagZoom ? " active" : ""}" data-zoom="${z}">${z === 1 ? "Fit" : z + "×"}</button>`).join("");

  let svgHtml, notes = "";
  if (af) {
    const res = airfieldSvg(r, af, host.clientWidth);
    svgHtml = res.svg;
    if (res.hidden) notes += `<p class="muted note">${res.hidden} sign${res.hidden > 1 ? "s" : ""} hidden to avoid overlaps. Try 2×.</p>`;
  } else {
    svgHtml = exitsSvg(r, jn, host.clientWidth);
    if (ok && jn && jn.note) notes += `<p class="muted note">${esc(jn.note)}</p>`;
    else if (ok && (!jn || !jn.junctions.length)) notes += `<p class="muted note">No named taxiways found touching this runway in OpenStreetMap.</p>`;
  }
  if (taxi.status === "loading") notes += `<p class="muted note">Loading taxiways from OpenStreetMap… the first lookup for an airport can take 10–30 s; later ones are cached.</p>`;
  if (taxi.status === "error") notes += `<p class="error note">Taxiway data unavailable: ${esc(taxi.error)}</p>`;

  host.innerHTML = `
    <div class="rtabs">
      <div class="rtab-group">${tabs}</div>
      <div class="rtab-group">${northArrow(r)}${zooms}<button class="rtab${check.open ? " active" : ""}" data-check="1">Check</button></div>
    </div>
    <div class="d-scroll">${svgHtml}</div>
    ${notes}
    ${checkPanel()}`;
}

// ---- Double-check panel ----
function explainTaxiway(q) {
  const d = check.data;
  const want = q.trim().toUpperCase();
  const label = d.osm.labels.find((l) => l.toUpperCase() === want);
  if (!label) {
    return `No taxiway “${esc(q)}” exists in the OpenStreetMap data around this airport, or it has no designator tag. If it exists in real life, it can be added on openstreetmap.org.`;
  }
  const lines = [`OpenStreetMap has ${esc(d.osm.ways_per_label[label])} segment(s) tagged “${esc(label)}”.`];
  if (d.airfield_labels) {
    lines.push(d.airfield_labels.includes(label)
      ? "It is drawn in the airfield view. If you can't see its sign, it was hidden to avoid overlapping others: try 2×."
      : "It lies outside the area drawn (more than about 600 m from the runway).");
  }
  d.runways.forEach((rw) => {
    const t = rw.touching.find((x) => x.ref === label);
    if (t) { lines.push(`It joins runway ${esc(rw.runway)} ${esc(t.distance_from_le_m)} m from the ${esc(rw.le_ident)} end.`); return; }
    const rej = rw.rejected.filter((x) => x.ref === label);
    if (rej.length) { lines.push(`It is near runway ${esc(rw.runway)} but not counted as an exit: ${esc(rej[0].why)}.`); return; }
    const dist = rw.nearest[label];
    lines.push(`Closest approach to runway ${esc(rw.runway)}: ${dist != null ? esc(dist) + " m" : "unknown"}. It doesn't touch the runway directly, so it connects via another taxiway.`);
  });
  return lines.join(" ");
}

function checkPanel() {
  if (!check.open) return "";
  if (check.status === "loading") return `<div class="check"><p class="muted note">Checking…</p></div>`;
  if (check.status === "error") return `<div class="check"><p class="error note">${esc(check.error)}</p></div>`;
  const d = check.data;
  if (!d) return "";
  const o = d.osm;
  const answer = check.q ? `<p class="check-answer">${explainTaxiway(check.q)}</p>` : "";
  return `
    <div class="check">
      <p class="note">OpenStreetMap has ${esc(o.named_ways)} named and ${esc(o.unnamed_ways)} unnamed taxiway segments here (${esc(o.labels.length)} different designators). Unnamed ones can't be labelled.</p>
      <p class="note muted">Designators found: ${o.labels.length ? o.labels.map(esc).join(", ") : "none"}</p>
      <form id="check-form" class="check-form">
        <input id="check-ref" value="${esc(check.q || "")}" placeholder="Taxiway, e.g. F" autocomplete="off">
        <button type="submit">Why isn't it shown?</button>
      </form>
      ${answer}
    </div>`;
}

// ---- Airfield view (single-runway airports): true-scale map with signs ----
function airfieldSvg(r, af, hostW) {
  const ext = af.extent;
  const spanS = ext.s_max - ext.s_min, spanC = ext.c_max - ext.c_min;
  const PAD = 12;
  const k = Math.min(Math.max(((hostW || 600) - 2 * PAD) / spanS, 0.04), 1.2) * diagZoom;   // px per metre, both axes
  const X = (s) => PAD + (s - ext.s_min) * k;
  const Y = (c) => PAD + (ext.c_max - c) * k;          // c > 0 (left of travel) is drawn upwards
  const W = Math.ceil(PAD * 2 + spanS * k), H = Math.ceil(PAD * 2 + spanC * k);
  const f = (n) => n.toFixed(1);
  const twW = Math.max(6, 24 * k), laneW = Math.max(3, 11 * k);
  const rwyW = Math.max(12, (af.width_m || 45) * k);
  const rwyY = Y(0), LEN = af.length_m;
  const pts = (run) => run.map(([s, c]) => `${f(X(s))},${f(Y(c))}`).join(" ");

  const aprons = af.aprons.map((p) => `<polygon class="af-apron" points="${pts(p)}"/>`).join("");
  const lanes = af.taxiways.filter((t) => t.kind === "taxilane").flatMap((t) => t.runs)
    .map((run) => `<polyline class="af-road" style="stroke-width:${f(laneW)}px" points="${pts(run)}"/>`).join("");
  const twRuns = af.taxiways.filter((t) => t.kind === "taxiway").flatMap((t) => t.runs);
  const roads = twRuns.map((run) => `<polyline class="af-road" style="stroke-width:${f(twW)}px" points="${pts(run)}"/>`).join("");
  const centre = twRuns.map((run) => `<polyline class="rd-cl" points="${pts(run)}"/>`).join("");

  const x0 = X(0), x1 = X(LEN), y0 = rwyY - rwyW / 2;
  const fs = Math.min(15, Math.max(9, rwyW * 0.75));
  const runway = `
    <rect class="d-rwy" x="${f(x0)}" y="${f(y0)}" width="${f(x1 - x0)}" height="${f(rwyW)}"/>
    <line class="d-cl" x1="${f(x0 + fs * 3)}" y1="${f(rwyY)}" x2="${f(x1 - fs * 3)}" y2="${f(rwyY)}"/>
    <text class="d-len" x="${f((x0 + x1) / 2)}" y="${f(rwyY)}">${esc(r.length_m)} m</text>
    <text class="d-num" style="font-size:${f(fs)}px" x="${f(x0 + 4)}" y="${f(rwyY)}" text-anchor="start" dominant-baseline="central">${esc(r.le_ident)}</text>
    <text class="d-num" style="font-size:${f(fs)}px" x="${f(x1 - 4)}" y="${f(rwyY)}" text-anchor="end" dominant-baseline="central">${esc(r.he_ident)}</text>`;

  // ---- signs: one per taxiway segment, on the left of the direction of travel ----
  const cands = [];
  af.taxiways.forEach((t) => {
    if (t.kind !== "taxiway" || !t.label) return;
    t.runs.forEach((run) => {
      const p = run.map(([s, c]) => [X(s), Y(c)]);
      const seg = [];
      let total = 0;
      for (let i = 1; i < p.length; i++) {
        const d = Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        seg.push(d);
        total += d;
      }
      if (total < 14) return;                         // too short to carry a sign
      let target = total * 0.4, i = 0;
      while (i < seg.length - 1 && target > seg[i]) { target -= seg[i]; i++; }
      const t0 = seg[i] ? target / seg[i] : 0;
      const ax = p[i][0] + (p[i + 1][0] - p[i][0]) * t0;
      const ay = p[i][1] + (p[i + 1][1] - p[i][1]) * t0;
      let dx = p[i + 1][0] - p[i][0], dy = p[i + 1][1] - p[i][1];
      const dl = Math.hypot(dx, dy) || 1;
      dx /= dl; dy /= dl;
      if (Math.abs(dx) >= 0.7) {                      // runs along the runway: direction = left to right
        if (dx < 0) { dx = -dx; dy = -dy; }
      } else {                                        // runs across it: direction = away from the runway
        const away = ay < rwyY ? -1 : 1;
        if (dy * away < 0) { dx = -dx; dy = -dy; }
      }
      cands.push({ label: t.label, ax, ay, dx, dy, near: Math.abs(ay - rwyY) });
    });
  });

  // same designator at most once per ~400 m, nearest-to-runway first
  cands.sort((a, b) => a.near - b.near);
  const kept = [];
  cands.forEach((c) => {
    if (!kept.some((o) => o.label === c.label && Math.hypot(o.ax - c.ax, o.ay - c.ay) < 400 * k)) kept.push(c);
  });

  const SH = 15, placed = [];
  let hidden = 0, signs = "";
  const hits = (a, b) => a.x < b.x + b.w + 2 && b.x < a.x + a.w + 2 && a.y < b.y + b.h + 2 && b.y < a.y + a.h + 2;
  const rwyBox = { x: x0 - 2, y: y0 - 2, w: x1 - x0 + 4, h: rwyW + 4 };
  kept.forEach((c) => {
    const w = Math.max(18, c.label.length * 7 + 8);
    const lx = c.dy, ly = -c.dx;                      // left of the direction of travel (screen coordinates)
    const clearance = Math.abs(lx) * (w / 2) + Math.abs(ly) * (SH / 2);
    const tries = [[1, 0], [1, 10], [1, 20], [-1, 0], [-1, 10], [-1, 20]];
    for (const [side, extra] of tries) {
      const off = twW / 2 + clearance + 2 + extra;
      const cx = c.ax + side * lx * off, cy = c.ay + side * ly * off;
      const box = { x: cx - w / 2, y: cy - SH / 2, w, h: SH };
      if (box.x < 0 || box.y < 0 || box.x + w > W || box.y + SH > H) continue;
      if (hits(box, rwyBox) || placed.some((p) => hits(box, p))) continue;
      placed.push(box);
      signs += `<rect class="t-box" x="${f(box.x)}" y="${f(box.y)}" width="${f(w)}" height="${SH}" rx="3"/>
                <text class="t-txt" style="font-size:10.5px" x="${f(cx)}" y="${f(cy)}">${esc(c.label)}</text>`;
      return;
    }
    hidden++;
  });

  const svg = `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="d-svg" role="img" aria-label="Airfield diagram">
      ${aprons}${lanes}${roads}${centre}${runway}${signs}
    </svg>`;
  return { svg, hidden };
}

// ---- Exits view (multi-runway airports): runway with its exits drawn as roads ----
function exitsSvg(r, jn, hostW) {
  const lenM = (jn && jn.length_m) || r.length_m || 3000;
  const PADL = 28, PADR = 28, KY = 0.5, MAXC = 140, TOP = 34, BOTTOM = 16;
  const scale = Math.min(Math.max(((hostW || 600) - PADL - PADR) / lenM, 0.05), 0.9) * diagZoom;
  const Lpx = lenM * scale;
  const RH = Math.min(Math.max((r.width_m || 45) * KY, 22), 40);   // vertical scale is exaggerated
  const f = (n) => n.toFixed(1);

  const clip = (pts) => {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const [s, c] = pts[i];
      if (Math.abs(c) <= MAXC) { out.push([s, c]); continue; }
      if (i > 0) {
        const [s0, c0] = pts[i - 1];
        const lim = Math.sign(c) * MAXC;
        const t = (lim - c0) / (c - c0);
        out.push([s0 + t * (s - s0), lim]);
      }
      break;
    }
    return out;
  };

  const roads = [];
  ((jn && jn.junctions) || []).forEach((j) => {
    (j.arms || []).forEach((arm) => {
      const pts = clip(arm).map(([s, c]) => [PADL + s * scale, -c * KY]);
      if (pts.length < 2) return;
      const end = pts[pts.length - 1];
      roads.push({ ref: j.ref, pts, end, dir: end[1] < 0 ? -1 : 1 });
    });
  });

  const placed = [];
  const minOff = RH / 2 + 17;
  roads.sort((a, b) => a.end[0] - b.end[0]).forEach((rd) => {
    const w = Math.max(26, rd.ref.length * 8 + 12), h = 22;
    const off = Math.max(Math.abs(rd.end[1]) + 14, minOff);
    let box;
    for (let k = 0; k < 8; k++) {
      box = { x: rd.end[0], y: rd.dir * (off + k * 25), w, h };
      const clash = placed.some((p) => Math.abs(p.x - box.x) < (p.w + w) / 2 + 3 && Math.abs(p.y - box.y) < (p.h + h) / 2 + 2);
      if (!clash) break;
    }
    placed.push(box);
    rd.box = box;
  });

  let yMin = -RH / 2, yMax = RH / 2;
  roads.forEach((rd) => {
    rd.pts.forEach(([, y]) => { yMin = Math.min(yMin, y); yMax = Math.max(yMax, y); });
    yMin = Math.min(yMin, rd.box.y - rd.box.h / 2);
    yMax = Math.max(yMax, rd.box.y + rd.box.h / 2);
  });
  const mid = TOP - yMin;
  const H = Math.ceil(mid + yMax + BOTTOM);
  const W = Math.ceil(PADL + Lpx + PADR);

  const roadSvg = roads.map((rd) => {
    const pts = rd.pts.map(([x, y]) => `${f(x)},${f(mid + y)}`).join(" ");
    return `<polyline class="rd-road" points="${pts}"/><polyline class="rd-cl" points="${pts}"/>`;
  }).join("");

  const labelSvg = roads.map((rd) => {
    const b = rd.box;
    const cy = mid + b.y;
    const edge = cy - rd.dir * (b.h / 2);
    const endY = mid + rd.end[1];
    const leader = Math.abs(edge - endY) > 2
      ? `<line class="t-stub" x1="${f(rd.end[0])}" y1="${f(endY)}" x2="${f(b.x)}" y2="${f(edge)}"/>` : "";
    return `${leader}
      <rect class="t-box" x="${f(b.x - b.w / 2)}" y="${f(cy - b.h / 2)}" width="${b.w}" height="${b.h}" rx="4"/>
      <text class="t-txt" x="${f(b.x)}" y="${f(cy)}">${esc(rd.ref)}</text>`;
  }).join("");

  const Y0 = mid - RH / 2;
  return `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="d-svg" role="img" aria-label="Runway diagram with exits">
      <line class="d-dim" x1="${PADL}" y1="20" x2="${f(PADL + Lpx)}" y2="20"/>
      <line class="d-dim" x1="${PADL}" y1="14" x2="${PADL}" y2="26"/>
      <line class="d-dim" x1="${f(PADL + Lpx)}" y1="14" x2="${f(PADL + Lpx)}" y2="26"/>
      <text class="d-dim-t" x="${f(PADL + Lpx / 2)}" y="11">${esc(r.length_m)} m (${esc(r.length_ft)} ft)</text>

      ${roadSvg}

      <rect class="d-rwy" x="${PADL}" y="${f(Y0)}" width="${f(Lpx)}" height="${f(RH)}"/>
      ${Lpx > 260 ? `<line class="d-cl" x1="${PADL + 70}" y1="${f(mid)}" x2="${f(PADL + Lpx - 70)}" y2="${f(mid)}"/>` : ""}
      <text class="d-num" x="${PADL + 10}" y="${f(mid)}" text-anchor="start" dominant-baseline="central">${esc(r.le_ident)}</text>
      <text class="d-num" x="${f(PADL + Lpx - 10)}" y="${f(mid)}" text-anchor="end" dominant-baseline="central">${esc(r.he_ident)}</text>

      ${labelSvg}
    </svg>`;
}

// ---- Events ----
$("#airport-result").addEventListener("click", (e) => {
  const z = e.target.closest("[data-zoom]");
  if (z) { diagZoom = Number(z.dataset.zoom); renderDiagram(); return; }
  if (e.target.closest("[data-check]")) {
    check.open = !check.open;
    if (check.open && check.status === "idle") loadCheck(current.airport.ident);
    else renderDiagram();
    return;
  }
  const rw = e.target.closest("[data-rwy]");
  if (rw && current) { selectRunway(Number(rw.dataset.rwy)); return; }
  if (e.target.closest("#open-metar")) { navTo("metar"); return; }
  if (e.target.closest("#wt-clear")) window.setWind(null);
});

$("#airport-result").addEventListener("submit", (e) => {
  if (e.target.id === "wind-test") {
    e.preventDefault();
    const dir = parseInt($("#wt-dir").value, 10);
    const spd = parseInt($("#wt-spd").value, 10);
    if (!Number.isNaN(dir)) window.setWind(dir, Number.isNaN(spd) ? 10 : spd);
  } else if (e.target.id === "check-form") {
    e.preventDefault();
    check.q = $("#check-ref").value.trim();
    renderDiagram();
  }
});

$("#airport-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#airport-code");
  const code = input.value.trim();
  if (!code) return;
  const tab = AIRPORT_TABS.has(activeTab) ? activeTab : "airport";
  if (await openAirport(code, tab)) {      // found: clear the box; not found: keep the text so it can be corrected
    input.value = "";
    input.blur();
  }
});

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (current) renderDiagram(); }, 150);
});

// ---- Events: Map popup button, settings page, routing ----
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-open-airport]");
  if (!b) return;
  openAirport(b.dataset.openAirport, "airport");
});

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t && t.dataset && t.dataset.theme) {
    settings.theme = { ...(settings.theme || {}), [t.dataset.theme]: t.value };
    saveSettings();
    applyAppearance();
  }
});

document.addEventListener("change", (e) => {
  if (e.target.id !== "set-km") return;
  const v = Math.round(Number(e.target.value));
  settings.airspaceKm = v >= 5 && v <= 500 ? v : null;
  saveSettings();
  e.target.value = airspaceKm();
  if (bigMap && airOn) updateAirMinZoom();
});

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  switch (b.dataset.act) {
    case "reset-theme": settings.theme = {}; saveSettings(); applyAppearance(); renderSettings(); break;
    case "apply-css": settings.css = $("#set-css").value; saveSettings(); applyAppearance(); break;
    case "clear-css": settings.css = ""; saveSettings(); applyAppearance(); renderSettings(); break;
    case "cc-add": airspaceAction("import", $("#set-cc").value.trim()); break;
    case "cc-update": airspaceAction("import", b.dataset.cc); break;
    case "cc-remove":
      if (confirm(`Remove all airspace data for ${b.dataset.cc}? You can download it again later.`)) airspaceAction("remove", b.dataset.cc);
      break;
  }
});

// Work out what the address bar asks for: page first, then (for airport pages) the airport
async function applyRoute() {
  const r = parsePath(location.pathname);
  showTab(r.tab);
  if (!AIRPORT_TABS.has(r.tab)) return;
  const code = r.code || (current ? currentIcao() : DEFAULT_AIRPORT);
  if (!hasCode(code)) {
    if (!(await loadAirport(code))) return;          // unknown airport: leave the URL as typed
  }
  setUrl(pathFor(r.tab), true);                      // tidy up: "/" or an IATA code becomes /airport/EDDM
}
window.addEventListener("popstate", applyRoute);

applyAppearance();
applyRoute();
