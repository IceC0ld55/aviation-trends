// The page itself: tabs, addresses, settings, search and loading an airport. Loaded last; it starts everything at the bottom.

// ---------- State ----------
let current = null;      // last /api/airports response

// ---------- Tabs, URLs and page chrome ----------
const AIRPORT_TABS = new Set(["airport", "metar", "taf"]);   // tabs that belong to one airport
const FIXED_PATHS = { map: "/map", saved: "/saved", radar: "/radar", history: "/radar/history", settings: "/settings" };
const TAB_TITLES = { map: "Map", airport: "Airport", metar: "METAR", taf: "TAF", radar: "Radar", history: "Radar history", aircraft: "Aircraft", saved: "Saved airports", settings: "Settings" };
let activeTab = "airport";
const DEFAULT_AIRPORT = "EDDM";   // opened when an airport page has nothing loaded yet
let loadSeq = 0;         // lets a newer airport lookup win over an older one still in flight

// ICAO code of the airport on screen, or the ident if it has none
const currentIcao = () => (current ? current.airport.icao_code || current.airport.ident : null);

// The title card at the top of the airport pages: name, codes and place, with optional controls on the right
function airportTitle(a) {
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="sep">|</span><span class="code">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  return `<span class="airport-name">${esc(a.name)}</span>${codes}<span class="place"><span class="sep">|</span>${esc(place)}</span>${starButton(a)}`;
}
// The same as a card, for the METAR and TAF tabs
const airportHeader = (a, right = "") => `<div class="card ap-head"><div class="ap-title">${airportTitle(a)}</div>${right}</div>`;

// Is this the airport on screen?
function hasCode(code) {
  if (!current) return false;
  const a = current.airport;
  return [a.icao_code, a.ident, a.iata_code].filter(Boolean).some((c) => c.toUpperCase() === code.toUpperCase());
}

// The address of a tab, for example /metar/EGLL
function pathFor(tab) {
  if (AIRPORT_TABS.has(tab)) {
    const c = currentIcao();
    return c ? `/${tab}/${encodeURIComponent(c)}` : `/${tab}`;
  }
  if (tab === "aircraft") return aircraft ? `/aircraft/${encodeURIComponent(aircraft.registration)}` : "/aircraft";
  return FIXED_PATHS[tab] || "/map";
}

// The opposite: which tab, and which airport or aircraft, an address asks for
function parsePath(pathname) {
  const seg = pathname.split("/").filter(Boolean).map((x) => {
    try { return decodeURIComponent(x); } catch (e) { return x; }
  });
  const [a, b] = seg;
  if (!a) return { tab: "airport", code: null };
  if (a === "radar" && b === "history") return { tab: "history", code: null };
  if (AIRPORT_TABS.has(a) || a === "aircraft") return { tab: a, code: b ? b.toUpperCase() : null };
  if (FIXED_PATHS[a] === `/${a}`) return { tab: a, code: null };
  return { tab: "airport", code: null };
}

// Change the address bar without loading a page
function setUrl(path, replace) {
  if (location.pathname === path) return;
  try { history[replace ? "replaceState" : "pushState"](null, "", path); } catch (e) { /* ignore */ }
}

// Favicons: a rounded blue square with a white symbol (the globe is full colour)
const FAV = {
  plane: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b6bcb"/><path fill="#fff" d="${PLANE_PATH}"/></svg>`,
  windsock: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b6bcb"/><rect x="6" y="5" width="2.2" height="23" rx="1" fill="#fff"/><path fill="#fff" d="M8.2 7.5L27 10.6V14L8.2 16.6z"/><path fill="#0b6bcb" d="M14 8.5L16 8.8V15.5L14 15.8zM20 9.5L22 9.8V14.7L20 15z"/></svg>',
  globe: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14.5" fill="#2d7fd6" stroke="#fff" stroke-width="1.5"/><path fill="#5cb85c" d="M8 9c3-2.2 6.5-2.4 8-.4 1 1.4-.4 3.2-2.4 3.6-1.8.4-2 2.2-3.6 3C8.2 15.8 5.8 11.4 8 9z"/><path fill="#5cb85c" d="M18.4 17.4c2.8-1 6.2.2 6 3.2-.2 3-2.4 5.6-4.6 5.4-2-.2-2.2-2.6-2.4-4.4-.2-1.8-.2-3.4 1-4.2z"/></svg>',
};

// The icon in the browser tab
function setFavicon(kind) {
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  const own = sketchUrl("icons/favicon");            // a hand-drawn one is used on every page
  link.type = own ? "" : "image/svg+xml";
  link.href = own || "data:image/svg+xml," + encodeURIComponent(FAV[kind] || FAV.plane);
}

// Brand text (top left), tab title and favicon follow the current page: the airport or the aircraft it shows
function updateChrome() {
  const code = AIRPORT_TABS.has(activeTab) ? currentIcao() : activeTab === "aircraft" && aircraft ? aircraft.registration : null;
  const brand = $("#brand-text");
  if (brand) brand.textContent = code || "Aviation";
  document.title = [code, TAB_TITLES[activeTab]].filter(Boolean).join(" ") + " · Aviation";
  const kind = activeTab === "map" ? "globe"
    : activeTab === "metar" || activeTab === "taf" ? "windsock" : "plane";
  setFavicon(kind);
}

// Show one tab and hide the others
function showTab(name) {
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  if (name !== "map" && document.fullscreenElement) document.exitFullscreen();     // leaving the fullscreen map
  activeTab = name;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll("#tabs .nav-item").forEach((item) =>
    item.classList.toggle("has-active", !!item.querySelector(`button[data-tab="${name}"]`)));
  const cog = $("#settings-btn");
  if (cog) cog.classList.toggle("active", name === "settings");
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  if (name === "airport") setTimeout(() => [airportMap, circuit.map].forEach((m) => m && m.invalidateSize()), 0);
  if (name === "map") initBigMap();
  if (name === "settings") renderSettings();
  if (name === "metar") metarShown();
  if (name === "taf") tafShown();
  if (name === "aircraft") aircraftShown();
  if (name === "saved") renderSaved();
  updateChrome();
}

// A click in the menu
function navTo(tab) {
  showTab(tab);
  setUrl(pathFor(tab), false);
  ensureAirport();
}

// An airport page (Airport, METAR, TAF) with nothing loaded yet starts with the default airport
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

// ---------- Settings (kept in this browser's localStorage) ----------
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
const EGGP = { code: "EGGP", name: "Liverpool John Lennon Airport" };
// circuits: airports added to the circuit list
const settings = { airspaceKm: null, theme: {}, css: "", circuits: [EGGP], ...loadStored(SETTINGS_KEY, {}) };
if (!Array.isArray(settings.circuits)) settings.circuits = [EGGP];

const saveSettings = () => saveStored(SETTINGS_KEY, settings);

const KM_MIN = 5, KM_MAX = 1500;
// Widest map view (km) while the airspace layer is on: Settings, then config.js, then 50
function airspaceKm() {
  const v = Number(settings.airspaceKm);
  return v >= KM_MIN && v <= KM_MAX ? v : Number(CFG.airspaceKm) || 50;
}

// Use the colours and CSS from Settings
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

// The Settings page
function renderSettings() {
  const host = $("#settings-root");
  if (!host) return;
  const t = { ...THEME_DEFAULT, ...(settings.theme || {}) };
  const pickers = [["accent", "Accent"], ["bg", "Page background"], ["panel", "Cards and header"], ["text", "Text"]]
    .map(([k, label]) => `<label class="set-row"><span>${label}</span><input type="color" data-theme="${k}" value="${esc(t[k])}"></label>`).join("");
  const options = COUNTRIES.map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join("");
  host.innerHTML = `
    ${SAFE_MODE ? `<p class="tf-notice">Safe mode: your colours and CSS are off for this visit.</p>` : ""}
    <div class="set-grid">
      <div class="card">
        <h2>Map</h2>
        <label class="set-row"><span>Widest airspace view (km)</span>
          <input type="number" id="set-km" min="${KM_MIN}" max="${KM_MAX}" step="5" value="${airspaceKm()}"></label>
      </div>

      <div class="card set-colours">
        <div class="card-head"><h2>Colours</h2><button type="button" class="set-btn" data-act="reset-theme">Reset</button></div>
        ${pickers}
      </div>

      <div class="card set-air">
        <div class="card-head"><h2>Airspace</h2><span class="muted" id="set-imported"></span></div>
        <div id="set-countries" class="table-scroll"><p class="muted pad">Loading…</p></div>
        <div class="set-actions">
          <span class="muted" id="set-msg" role="status">Data: openAIP (CC BY-NC 4.0)</span>
          <input id="set-cc" list="cc-list" maxlength="2" placeholder="Country, e.g. AT" aria-label="Country code" autocomplete="off">
          <datalist id="cc-list">${options}</datalist>
          <button type="button" class="set-btn" data-act="cc-add">Add country</button>
        </div>
      </div>

      <div class="card set-circuits">
        <div class="card-head"><h2>Circuits</h2><span class="muted">Small and medium airfields always show one</span></div>
        <div id="set-circuits" class="table-scroll"></div>
        <div class="set-actions">
          <span class="muted" id="set-circuit-msg" role="status"></span>
          <input id="set-circuit" maxlength="8" placeholder="Airport, e.g. EGCC" aria-label="Airport code" autocomplete="off">
          <button type="button" class="set-btn" data-act="circuit-add">Add airport</button>
        </div>
      </div>

      <div class="card set-css">
        <div class="card-head"><h2>Custom CSS</h2>
          <div class="set-actions"><button type="button" class="set-btn" data-act="clear-css">Clear</button><button type="button" class="set-btn" data-act="apply-css">Apply</button></div></div>
        <textarea id="set-css" spellcheck="false" aria-label="Custom CSS" placeholder=".card { border-radius: 4px; }">${esc(settings.css || "")}</textarea>
        <p class="muted note">Saved in this browser. If a style breaks the page, open <b>/settings?nocss</b> to clear it.</p>
      </div>
    </div>`;
  renderCircuitList();
  loadCountries();
}

// The airports that get the circuit card although they are large
function renderCircuitList() {
  $("#set-circuits").innerHTML = settings.circuits.length
    ? `<table><tbody>${settings.circuits.map((c) => `
        <tr><td><button type="button" class="link-plain" data-open-airport="${esc(c.code)}">${esc(c.name)}</button> <span class="muted">${esc(c.code)}</span></td>
            <td class="num"><button type="button" class="set-btn" data-act="circuit-remove" data-code="${esc(c.code)}">Remove</button></td></tr>`).join("")}</tbody></table>`
    : "<p class='muted pad'>No airports added.</p>";
}

// Store the list of circuit airports and redraw what depends on it
function saveCircuits(list) {
  settings.circuits = list;
  saveSettings();
  renderCircuitList();
  if (current) { renderAirport(current); mtPushWind(); }      // the open airport may gain or lose its circuit card
}

// Settings: add an airport to the circuit list
async function addCircuit(input) {
  const say = (text, bad) => {
    const msg = $("#set-circuit-msg");
    if (msg) { msg.textContent = text; msg.className = bad ? "error" : "muted"; }
  };
  const code = input.trim().toUpperCase();
  if (!code) { say("Enter an airport code, e.g. EGCC.", true); return; }
  say(`Looking up ${code}…`);
  try {
    const { airport, runways } = await getJson(`/api/airports/${encodeURIComponent(code)}`);
    const { ident, name } = airport;
    if (settings.circuits.some((c) => c.code === ident)) { say(`${ident} is already on the list.`); return; }
    if (!runways.length) throw new Error(`${ident} has no runways in the data.`);
    saveCircuits([...settings.circuits, { code: ident, name }]);
    $("#set-circuit").value = "";
    say(`${ident} added.`);
  } catch (e) {
    say(e.message, true);
  }
}

// Settings: the table of countries with airspace data
async function loadCountries() {
  const el = $("#set-countries");
  if (!el) return;
  try {
    const d = await getJson("/api/airspace/countries");
    el.innerHTML = d.countries.length
      ? `<table><thead><tr><th>Country</th><th class="num">Airspaces</th><th class="num">Waypoints</th><th></th></tr></thead><tbody>${d.countries.map((c) => `
          <tr><td>${esc(COUNTRY_NAME[c.code] || c.code)} <span class="muted">${esc(c.code)}</span></td><td class="num">${esc(c.count)}</td><td class="num">${esc(c.waypoints ?? 0)}</td>
              <td class="num"><button type="button" class="set-btn" data-act="cc-update" data-cc="${esc(c.code)}">Update</button>
                              <button type="button" class="set-btn" data-act="cc-remove" data-cc="${esc(c.code)}">Remove</button></td></tr>`).join("")}</tbody></table>`
      : "<p class='muted pad'>No airspace data installed yet.</p>";
    const when = d.imported_at ? new Date(d.imported_at).toLocaleDateString("en-GB") : null;
    const note = $("#set-imported");
    if (note) note.textContent = when ? `Updated ${when}` : "";
  } catch (e) {
    el.innerHTML = `<p class="error pad">${esc(e.message)}</p>`;
  }
}

// Settings: download or remove the airspace of a country. kind: "import" or "remove"
async function airspaceAction(kind, cc) {
  const msg = $("#set-msg");
  const say = (text, bad) => {
    if (msg) { msg.textContent = text; msg.className = bad ? "error" : "muted"; }
  };
  if (!/^[A-Za-z]{2}$/.test(cc)) { say("Enter a two-letter country code, e.g. AT.", true); return; }
  const code = cc.toUpperCase();
  say(kind === "remove" ? `Removing ${code}…` : `Downloading ${code}… this can take a few seconds.`);
  try {
    const url = kind === "remove" ? `/api/airspace/${code.toLowerCase()}` : `/api/airspace/import/${code.toLowerCase()}`;
    const d = await getJson(url, { method: kind === "remove" ? "DELETE" : "POST" });
    say(kind === "remove" ? `${code} removed.` : `${code}: ${d.count} airspaces and ${d.waypoints ?? 0} waypoints imported.`);
    loadCountries();
    if (airOn) loadAirspace();
  } catch (e) {
    say(e.message, true);
  }
}

// ---------- Formatting helpers ----------
// 48.3538 -> 48°21′14″N
function dms(deg, pos, neg) {
  if (deg == null) return "—";
  const total = Math.round(Math.abs(deg) * 3600);
  const d = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${d}°${pad(m)}′${pad(s)}″${deg >= 0 ? pos : neg}`;
}

// 120 -> UTC+2
function fmtOffset(min) {
  const a = Math.abs(min);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `UTC${min < 0 ? "−" : "+"}${h}${m ? ":" + pad(m) : ""}`;
}

// Time difference with the user's own clock
function diffText(min) {
  const d = min - -new Date().getTimezoneOffset();
  if (d === 0) return "same as your clock";
  const a = Math.abs(d);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `${d > 0 ? "+" : "−"}${h}${m ? ":" + pad(m) : ""} h vs your clock`;
}

// ---------- Map basics (shared by the Map tab and the airport page) ----------
// CARTO Voyager with a key (web/public/config.js). Without one, or if its tiles keep failing: OpenStreetMap.
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

// The plain OpenStreetMap map
const osmTiles = () => L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM_ATTR });

// The background map to use
function baseTiles() {
  const key = (CFG.cartoKey || "").trim();
  if (!key) return osmTiles();
  const carto = L.tileLayer(
    `https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}`,
    {
      subdomains: "abcd",
      maxNativeZoom: 18,
      maxZoom: 20,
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
      osmTiles().addTo(map);
    }
  });
  return carto;
}

// The fullscreen button on a map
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

// ---------- Loading ----------
async function loadAirport(code) {
  const my = ++loadSeq;
  const out = $("#airport-result");
  out.innerHTML = "<p class='soon'>Loading…</p>";
  const fail = (msg) => {
    current = null;
    $("#ap-title").innerHTML = "<span class='airport-name muted'>No airport</span>";
    out.innerHTML = `<p class="error">${esc(msg)}</p>`;
    updateChrome();
    metarAirportChanged();
    tafAirportChanged();
    return false;
  };
  try {
    const body = await getJson(`/api/airports/${encodeURIComponent(code)}`);
    if (my !== loadSeq) return false;               // a newer lookup has taken over
    renderAirport(body);
    updateChrome();
    metarAirportChanged();
    tafAirportChanged();
    return true;
  } catch (e) {
    return my === loadSeq ? fail(e.message) : false;
  }
}

// Show a tab, look the airport up, then put /<tab>/<ICAO> in the address bar
async function openAirport(code, tab = "airport") {
  showTab(tab);
  const ok = await loadAirport(code);
  if (ok) setUrl(pathFor(activeTab), false);
  return ok;
}

// The same for an aircraft: /aircraft/<registration>
async function openAircraft(reg) {
  showTab("aircraft");
  const found = await loadAircraft(reg);
  if (activeTab !== "aircraft") return found;
  setUrl(found ? pathFor("aircraft") : `/aircraft/${encodeURIComponent(reg)}`, false);
  updateChrome();
  return found;
}

// ---------- Events: toolbar search ----------
// The search box takes airports and aircraft. The server says which one it is.
let searchSeq = 0;
$("#airport-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#airport-code"), text = input.value.trim(), my = ++searchSeq;
  if (!text) return;
  try {
    const hit = await getJson(`/api/search?q=${encodeURIComponent(text)}`);
    if (my !== searchSeq) return;                    // something else was searched meanwhile
    input.value = "";
    input.blur();
    if (hit.kind === "aircraft") openAircraft(hit.code);
    else openAirport(hit.code, AIRPORT_TABS.has(activeTab) ? activeTab : "airport");
  } catch (err) {                                    // keep the text, so it can be corrected
    if (my !== searchSeq) return;
    input.setCustomValidity(err.message);
    input.reportValidity();
  }
});
$("#airport-code").addEventListener("input", (e) => e.target.setCustomValidity(""));

// ---------- Events: buttons that open an airport, settings page, routing ----------
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-open-airport]");
  if (!b) return;
  openAirport(b.dataset.openAirport, b.dataset.openTab || "airport");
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
  settings.airspaceKm = v >= KM_MIN && v <= KM_MAX ? v : null;
  saveSettings();
  e.target.value = airspaceKm();
  if (bigMap && airOn) updateAirMinZoom();
});

// Enter in one of the Settings "add" boxes presses its button
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.target.id === "set-cc" || e.target.id === "set-circuit")) e.target.parentElement.querySelector("[data-act]").click();
});

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  switch (b.dataset.act) {
    case "reset-theme": settings.theme = {}; saveSettings(); applyAppearance(); renderSettings(); break;
    case "apply-css": settings.css = $("#set-css").value; saveSettings(); applyAppearance(); break;
    case "clear-css": settings.css = ""; saveSettings(); applyAppearance(); renderSettings(); break;
    case "circuit-add": addCircuit($("#set-circuit").value); break;
    case "circuit-remove": saveCircuits(settings.circuits.filter((c) => c.code !== b.dataset.code)); break;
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
  if (r.tab === "aircraft") {
    if (r.code && !(aircraft && aircraft.registration === r.code)) await loadAircraft(r.code);
    if (activeTab !== "aircraft") return;            // left in the meantime
    if (aircraft) setUrl(pathFor("aircraft"), true); // "/aircraft/grvrm" becomes /aircraft/G-RVRM
    updateChrome();
    return;
  }
  if (!AIRPORT_TABS.has(r.tab)) return;
  const code = r.code || (current ? currentIcao() : DEFAULT_AIRPORT);
  if (!hasCode(code)) {
    if (!(await loadAirport(code))) return;          // unknown airport: leave the URL as typed
  }
  setUrl(pathFor(r.tab), true);                      // tidy up: "/" or an IATA code becomes /airport/EDDM
}
window.addEventListener("popstate", applyRoute);

// ---------- Start ----------
applyAppearance();
loadSketches().then(() => {
  applyRoute();
  watchFlown();
  reportSaved();
});
