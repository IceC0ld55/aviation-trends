// Map tab: airports, controlled airspace, waypoints and SIGMETs on one full-height map.
// Loaded after notam.js and before app.js. It only defines things: helpers from app.js (current, baseTiles, ...)
// and notam.js (nfNow, nfT) are used inside functions, which run once every file has loaded.

// ---------- State ----------
let bigMap = null;
const MAP_MIN_ZOOM = 3;          // the day and night layer goes further out
const mapLayers = {};            // Leaflet layer groups: airports, airspace, badges, waypoints, sigmet
const mapTimers = {};
const mapRequests = {};          // newest request per kind of data, so an older one can be cancelled

let bigAirports = [];
let aptWeather = {};             // {ICAO code: [flight category, time of observation]} of the airports with a METAR
let airOn = false, airBtn = null, airStrip = null, airData = [];
let wpData = [];
let sigOn = false, sigBtn = null, sigItems = [], sigTimer = null;

// ---------- Shared helpers ----------
// The visible area as query parameters; pad = 0.15 also fetches 15% beyond each edge
function boundsQuery(pad = 0) {
  const b = bigMap.getBounds().pad(pad);
  return new URLSearchParams({
    south: b.getSouth().toFixed(4), north: b.getNorth().toFixed(4),
    west: b.getWest().toFixed(4), east: b.getEast().toFixed(4),
  });
}

// Fetch JSON, cancelling an earlier request of the same kind that is still running.
// A cancelled request rejects with an AbortError, which callers ignore.
async function fetchLatest(kind, url) {
  if (mapRequests[kind]) mapRequests[kind].abort();
  mapRequests[kind] = new AbortController();
  return getJson(url, { signal: mapRequests[kind].signal });
}

// Keeps labels from covering each other: returns claim(box), which is true if the space was still free
function labelSpace(gap) {
  const placed = [];
  return (box) => {
    const clash = placed.some((p) =>
      box.x < p.x + p.w + gap && p.x < box.x + box.w + gap && box.y < p.y + p.h + gap && p.y < box.y + box.h + gap);
    if (!clash) placed.push(box);
    return !clash;
  };
}

// Short messages at the top of the map. Each layer has its own line; empty text removes it.
const mapNotes = { point: "", journey: "", waypoints: "", day: "", fir: "", airspace: "", sigmet: "" };
function setMapNote(kind, text) {
  mapNotes[kind] = text;
  const el = $("#map-note");
  if (!el) return;
  const lines = Object.values(mapNotes).filter(Boolean);
  el.innerHTML = lines.map((t) => `<div>${esc(t)}</div>`).join("");
  el.hidden = !lines.length;
}

// ---------- Map setup ----------
function initBigMap() {
  const el = $("#big-map");
  if (!el || typeof L === "undefined") return;
  if (bigMap) { setTimeout(() => bigMap.invalidateSize(), 0); return; }
  bigMap = L.map(el, {
    minZoom: MAP_MIN_ZOOM,
    maxZoom: 18,
    maxBounds: [[-85, -180], [85, 180]],
    zoomSnap: 0.25,
    maxBoundsViscosity: 1.0,
    zoomControl: false,                    // added below, with the other buttons
  }).setView([50.5, 10.5], 6);
  baseTiles().addTo(bigMap);

  // Panes set the stacking order: tiles (200) < day and night < FIRs < SIGMET < airspace < markers (600)
  bigMap.createPane("daylight").style.zIndex = 320;
  bigMap.createPane("firs").style.zIndex = 330;
  bigMap.createPane("firLabels").style.zIndex = 360;
  ["daylight", "firs", "firLabels"].forEach((k) => { bigMap.getPane(k).style.pointerEvents = "none"; });
  bigMap.createPane("sigmet").style.zIndex = 340;
  bigMap.createPane("airspace").style.zIndex = 350;
  ["firs", "firLabels", "sigmet", "airspace", "badges", "waypoints", "fields", "airports", "journey"].forEach((k) => { mapLayers[k] = L.layerGroup().addTo(bigMap); });
  mapLayers.firRenderer = L.canvas({ pane: "firs", padding: 0.3 });

  // Leaflet stacks the top-left controls in this order
  L.control.zoom().addTo(bigMap);
  addFullscreenControl(bigMap, el);
  addAirspaceControl();
  const pair = L.DomUtil.create("div", "map-pair");      // both are about places you pick, so they share one block
  addPointControl(pair);
  addJourneyControl(pair);
  addMapControl(pair, "topleft");
  addSigmetControl();
  addFirControl();
  addDayControl();
  addLegendControl();
  L.control.scale({ metric: true, imperial: true }).addTo(bigMap);

  const note = L.DomUtil.create("div", "map-note", bigMap.getContainer());
  note.id = "map-note";
  note.setAttribute("role", "status");
  note.hidden = true;

  $("#map-legend").innerHTML = mapLegendHtml();

  bigMap.on("moveend", onMapMoved);
  bigMap.on("resize", () => { if (airOn) updateAirMinZoom(); });
  bigMap.on("click", onMapClick);
  bigMap.on("zoomend", drawJourney);                      // which legs have room for a label
  addWorldEvents();
  loadBigAirports();
  loadCategories();
  setInterval(() => { if (!$("#tab-map").hidden) loadCategories(); }, CAT_REFRESH_MS);      // also fades the colours
}

// Open the Map tab, zoomed in on one place (the airport page's map does this when you click it)
function openMapAt(lat, lon) {
  navTo("map");
  if (!bigMap) return;
  bigMap.invalidateSize();
  bigMap.setView([lat, lon], 13.5, { animate: false });
}

// Wait for a short pause in panning or zooming before asking the server for new data
function onMapMoved() {
  clearTimeout(mapTimers.airports);
  mapTimers.airports = setTimeout(loadBigAirports, 250);
  if (airOn) {
    clearTimeout(mapTimers.airspace);
    mapTimers.airspace = setTimeout(() => { loadAirspace(); loadWaypoints(); loadFields(); }, 300);
  } else if (journeyOn) {
    clearTimeout(mapTimers.airspace);
    mapTimers.airspace = setTimeout(loadWaypoints, 300);
  }
  if (sigOn) updateSigmetNote();
}

// A square map button. It is a real <button>, so it also works from the keyboard.
function mapButton(cls, title, html, parent) {
  const btn = L.DomUtil.create("button", cls, parent);
  btn.type = "button";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.innerHTML = html;
  return btn;
}

// Show a map button as on or off
function setPressed(btn, on) {
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
}

// Put an element on the map as a Leaflet control, without its clicks and scrolling reaching the map
function addMapControl(el, position) {
  const ctl = L.control({ position });
  ctl.onAdd = () => {
    L.DomEvent.disableClickPropagation(el);
    L.DomEvent.disableScrollPropagation(el);
    return el;
  };
  ctl.addTo(bigMap);
}

// The wheel zooms the map instead of scrolling the page, so give the legend below the map a button
function addLegendControl() {
  const btn = mapButton("map-legend-btn", "Scroll down to the map legend", "Legend &darr;");
  btn.addEventListener("click", () => $("#map-legend").scrollIntoView({ behavior: "smooth", block: "start" }));
  addMapControl(btn, "bottomleft");
}

// ---------- Airports ----------
async function loadBigAirports() {
  if (!bigMap) return;
  if (bigMap.getZoom() < MAP_MIN_ZOOM) {      // whole world: airport labels would cover it
    if (mapRequests.airports) mapRequests.airports.abort();
    mapLayers.airports.clearLayers();
    return;
  }
  const q = boundsQuery();
  q.set("zoom", Math.round(bigMap.getZoom()));
  try {
    bigAirports = (await fetchLatest("airports", `/api/map/airports?${q}`)).airports;
    drawBigAirports();
  } catch (e) {
    /* aborted by a newer request, or offline: keep what is on screen */
  }
}

// The newest flight category of every airport. The server has them ready and updates them by itself
const CAT_REFRESH_MS = 60000;
async function loadCategories() {
  try {
    const { stations } = await getJson("/api/map/categories");
    Object.entries(aptWeather).forEach(([k, w]) => { if (stations[k] && w[1] > stations[k][1]) stations[k] = w; });
    aptWeather = stations;
  } catch (e) { /* offline: the colours keep fading */ }
  drawBigAirports();
  panelRefresh();
  journeyRefresh();
}

// A newer report that the panel has downloaded also colours the airport on the map
function setAptWeather(code, rep) {
  const old = aptWeather[code];
  if (old && old[1] >= rep.obs_epoch) return;
  aptWeather[code] = [rep.flight_category, rep.obs_epoch];
  drawBigAirports();
}

// Airport markers, in the colour of the flight category. Where they would overlap, the bigger airport wins
function drawBigAirports() {
  mapLayers.airports.clearLayers();
  const claim = labelSpace(3);
  bigAirports.forEach((ap) => {            // already ordered large -> medium -> small
    if (fieldIdents.has(ap.ident)) return;      // a microlight airfield, shown with its own symbol
    const tier = ap.type === "large_airport" ? "large" : ap.type === "medium_airport" ? "medium" : "small";
    const label = ap.iata || ap.icao || ap.ident;
    const wx = aptWeather[ap.icao || ap.ident];
    const look = wx ? mtLook(...wx).style : "";
    const w = label.length * 8 + 18, h = tier === "large" ? 24 : 21;
    const pt = bigMap.latLngToContainerPoint([ap.lat, ap.lon]);
    if (!claim({ x: pt.x - w / 2, y: pt.y - h / 2, w, h })) return;   // would overlap a bigger airport: shown when you zoom in
    L.marker([ap.lat, ap.lon], {
      icon: L.divIcon({ className: "apt-wrap", html: `<div data-ident="${esc(ap.ident)}" class="apt apt-${tier}" style="${look}">${esc(label)}</div>`, iconSize: [w, h], iconAnchor: [w / 2, h / 2] }),
      zIndexOffset: tier === "large" ? 300 : tier === "medium" ? 200 : 100,
      title: wx ? `${ap.name} · ${wx[0] || "METAR"} · ${mtAge({ obs_epoch: wx[1] })}` : ap.name,
    }).on("click", () => openPanel(ap)).addTo(mapLayers.airports);
  });
  markSelected();
}

// ---------- Airspace: classes, special areas and symbols (data: openAIP, CC BY-NC 4.0) ----------
const AIR_ATTR = 'Airspace &copy; <a href="https://www.openaip.net">openAIP</a> (CC BY-NC 4.0)';

// text: for the legend. vfr: what it means for a VFR pilot, for the pop-up.
const AIR_CLASS = {
  A: { color: "#7b1fa2", fill: 0.16, w: 2,   text: "IFR only", vfr: "No VFR flight" },
  B: { color: "#3949ab", fill: 0.16, w: 2,   text: "Clearance, all traffic separated", vfr: "VFR needs a clearance" },
  C: { color: "#d81b60", fill: 0.15, w: 2,   text: "Clearance, VFR separated from IFR", vfr: "VFR needs a clearance" },
  D: { color: "#1e88e5", fill: 0.15, w: 2.2, text: "Clearance, VFR gets traffic info", vfr: "VFR needs a clearance" },
  E: { color: "#00897b", fill: 0.07, w: 1.5, text: "No clearance needed for VFR", vfr: "VFR needs no clearance" },
  F: { color: "#6d4c41", fill: 0.10, w: 1.5, text: "Advisory service only (rare)", vfr: "Advisory service only" },
  G: { color: "#78909c", fill: 0.02, w: 1.2, dash: "3 5", text: "Uncontrolled", vfr: "Uncontrolled" },
};
const AIR_DRAW_ORDER = ["G", "E", "F", "A", "B", "C", "D"];      // first = drawn at the bottom

const AIR_ICONS = {
  parachute: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11a9 9 0 0 1 18 0z" fill="currentColor"/><path d="M3 11l9 8M21 11l-9 8M12 11v8"/><circle cx="12" cy="20.6" r="1.4" fill="currentColor"/></svg>',
  glider: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M2 11.2L11 10.4V6Q12 3 13 6V10.4L22 11.2V12.4L13 12V17.5L15.5 19V20L12 19.2L8.5 20V19L11 17.5V12L2 12.4Z"/></svg>',
  kite: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M12 2l6 7-6 9-6-9z"/><path d="M12 18c0 2.2-2 2.2-2 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};
// name: a key of AIR_ICONS, which is also the name of a hand-drawn file that can replace it
const airIcon = (name) => sketch(`icons/${name}`, AIR_ICONS[name]);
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

// Icons on the last two squares of the filter strip
const AIR_SPECIAL_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>';
const AIR_WAYPOINT_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 2L14.5 13.5H1.5Z"/></svg>';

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
// The symbol for a navaid type (OpenAIP number)
const navClass = (sub) => (sub === 2 ? "ndb" : sub >= 3 && sub <= 8 ? "vor" : "dme");

// ---------- Airspace filter: the strip of squares under the tower button ----------
const AIRFILTER_KEY = "aviation.airfilter.v1";                  // remembered in this browser
const airFilter = { classes: { A: true, B: true, C: true, D: true, E: true, F: true, G: false }, special: true, waypoints: true, fields: false };
const savedFilter = loadStored(AIRFILTER_KEY, {});
Object.assign(airFilter.classes, savedFilter.classes);
if ("special" in savedFilter) airFilter.special = !!savedFilter.special;
if ("waypoints" in savedFilter) airFilter.waypoints = !!savedFilter.waypoints;


const airTiles = [];             // one function per square, which shows whether it is on

// The tower button and its filter strip
function addAirspaceControl() {
  const wrap = L.DomUtil.create("div", "air-ctl");
  airBtn = mapButton("map-btn", "Controlled airspace", sketch("icons/airspace", AIR_TOWER), wrap);
  setPressed(airBtn, false);
  airBtn.addEventListener("click", () => setAirspace(!airOn));

  airStrip = L.DomUtil.create("div", "air-strip", wrap);
  airStrip.hidden = true;
  const tile = (title, html, color, isOn, toggle) => {
    const btn = mapButton("air-tile", title, html, airStrip);
    btn.style.setProperty("--c", color);
    setPressed(btn, isOn());
    airTiles.push(() => setPressed(btn, isOn()));
    btn.addEventListener("click", () => {
      toggle();
      setPressed(btn, isOn());
      saveStored(AIRFILTER_KEY, airFilter);
    });
  };
  Object.entries(AIR_CLASS).forEach(([k, c]) => tile(`Class ${k}: ${c.vfr}`, k, c.color,
    () => airFilter.classes[k],
    () => { airFilter.classes[k] = !airFilter.classes[k]; drawAirspace(); }));
  tile("Special areas: restricted, danger, gliding, ATZ, RMZ, ...", sketch("icons/special", AIR_SPECIAL_ICON), "#d32f2f",
    () => airFilter.special,
    () => { airFilter.special = !airFilter.special; drawAirspace(); });
  tile("Waypoints: VFR reporting points and navaids", sketch("icons/waypoints", AIR_WAYPOINT_ICON), WP_RPP,
    () => airFilter.waypoints,
    () => { airFilter.waypoints = !airFilter.waypoints; loadWaypoints(); });
  tile("Helipads and microlight airfields", "H", "#0d47a1",
    () => airFilter.fields,
    () => { airFilter.fields = !airFilter.fields; loadFields(); });

  addMapControl(wrap, "topleft");
}

// ---------- Airspace: switch on/off, load, draw ----------
function setAirspace(on) {
  if (on) {
    setDaylight(false);                    // it needs the whole world, airspace a close view
    airFilter.classes.G = false;           // these two always start switched off
    airFilter.fields = false;
    airTiles.forEach((show) => show());
  }
  airOn = on;
  setPressed(airBtn, on);
  airStrip.hidden = !on;
  bigMap.getContainer().classList.toggle("air-open", on);      // the buttons below make room for the strip
  if (on) {
    bigMap.attributionControl.addAttribution(AIR_ATTR);
    const a = current && current.airport;
    if (bigMap.getZoom() < 9 && a && a.latitude_deg != null) {
      bigMap.setView([a.latitude_deg, a.longitude_deg], 11.5, { animate: false });   // start at the airport you looked up
    }
    updateAirMinZoom();
    loadAirspace();
    loadWaypoints();
    loadFields();
  } else {
    bigMap.attributionControl.removeAttribution(AIR_ATTR);
    bigMap.setMinZoom(MAP_MIN_ZOOM);
    airData = [];
    ["airspace", "badges"].forEach((k) => mapLayers[k].clearLayers());
    loadWaypoints();                       // clears them, unless the journey planner needs them
    setMapNote("airspace", "");
    bigMap.closePopup();
    clearFields();
    refreshAreas();
  }
}

// Zoom-out limit while airspace is on, so the map is never wider than the distance chosen in Settings.
// 156543 m is the width of one map pixel at the equator at zoom 0; it halves with every zoom level.
function updateAirMinZoom() {
  const width = bigMap.getSize().x;
  const lat = bigMap.getCenter().lat;
  const z = Math.log2((156543.03 * Math.cos(lat * RAD) * width) / (airspaceKm() * 1000));
  bigMap.setMinZoom(Math.max(Math.ceil(z * 4) / 4, 3));   // zooms in automatically if currently further out
}

// Airspaces for the visible area
async function loadAirspace() {
  if (!bigMap || !airOn) return;
  try {
    const body = await fetchLatest("airspace", `/api/map/airspace?${boundsQuery(0.15)}`);
    if (!airOn) return;                                    // switched off while loading
    airData = body.airspaces;
    drawAirspace();
    setMapNote("airspace", body.count === 0 ? "No airspace data here. Add the country in Settings."
      : body.truncated ? `Only ${body.count} airspaces are shown. Zoom in to see them all.` : "");
  } catch (e) {
    if (e.name !== "AbortError" && airOn) setMapNote("airspace", `Could not load airspace: ${e.message}`);
  }
}

// The special area an airspace belongs to, or null for a plain class A-G airspace
function airKind(a) {
  const sp = AIR_SPECIAL[a.type];
  if (sp && sp.kind === "rec" && (a.activity === 1 || /\bPARA(CHUTE|\.|\b)/i.test(a.name || ""))) return AIR_PARA;
  return sp || null;
}

// Leaflet style for an airspace, or null if the filter hides it
function airStyle(a) {
  const sp = airKind(a);
  if (sp) {
    if (!airFilter.special) return null;
    return { color: sp.color, weight: 1.6, opacity: 0.9, dashArray: sp.dash, fillColor: sp.color, fillOpacity: sp.fill };
  }
  const c = AIR_CLASS[a.class];
  if (!c || !airFilter.classes[a.class]) return null;
  return { color: c.color, weight: c.w, opacity: 0.9, dashArray: c.dash, fillColor: c.color, fillOpacity: c.fill };
}

// The marker in the middle of a special area
function airBadgeHtml(sp) {
  return sp.icon
    ? `<div class="asp-badge asp-ico" style="background:${sp.color}">${airIcon(sp.icon)}</div>`
    : `<div class="asp-badge" style="background:${sp.color}">${esc(sp.badge)}</div>`;
}

// Airspaces that pass the filter, with their badges
function drawAirspace() {
  if (!bigMap || !airOn) return;
  mapLayers.airspace.clearLayers();
  mapLayers.badges.clearLayers();
  const items = airData.map((a) => ({ a, style: airStyle(a), sp: airKind(a) })).filter((x) => x.style);
  const rank = (x) => (x.sp ? AIR_DRAW_ORDER.length : AIR_DRAW_ORDER.indexOf(x.a.class));
  items.sort((p, q) => rank(p) - rank(q) || q.a.upper_ft - p.a.upper_ft);   // low ceilings end up on top
  items.forEach(({ a, style }) => {
    L.geoJSON({ type: "Feature", geometry: a.geometry }, { style: () => style, interactive: false, pane: "airspace" })
      .addTo(mapLayers.airspace);
  });

  // Small markers for the special areas; overlapping ones are skipped until you zoom in
  const claim = labelSpace(3);
  const view = bigMap.getBounds();
  items
    .filter((x) => x.sp && x.a.label && view.contains(x.a.label))
    .sort((p, q) => AIR_BADGE_ORDER.indexOf(p.sp.kind) - AIR_BADGE_ORDER.indexOf(q.sp.kind))
    .forEach(({ a, sp }) => {
      const pt = bigMap.latLngToContainerPoint(a.label);
      const w = sp.icon ? 24 : Math.max(22, sp.badge.length * 7 + 12), h = 22;
      if (!claim({ x: pt.x - w / 2, y: pt.y - h / 2, w, h })) return;
      L.marker(a.label, {
        icon: L.divIcon({ className: "asp-wrap", html: airBadgeHtml(sp), iconSize: [w, h], iconAnchor: [w / 2, h / 2] }),
        interactive: false,
        keyboard: false,
      }).addTo(mapLayers.badges);
    });
}

// ---------- Waypoints ----------
// With airspace on, the filter strip decides. Otherwise the journey planner shows them, as many as the zoom has room for
const WP_ZOOM_NAV = 6, WP_ZOOM_ALL = 8;
const waypointsOn = () => (airOn ? airFilter.waypoints : journeyOn && bigMap.getZoom() >= WP_ZOOM_NAV);

async function loadWaypoints() {
  if (!bigMap) return;
  const all = airOn || bigMap.getZoom() >= WP_ZOOM_ALL;
  setMapNote("waypoints", journeyOn && !all ? `Zoom in to see ${waypointsOn() ? "VFR points" : "beacons and VFR points"}` : "");
  if (!waypointsOn()) {
    if (mapRequests.waypoints) mapRequests.waypoints.abort();
    wpData = [];
    mapLayers.waypoints.clearLayers();
    return;
  }
  try {
    const body = await fetchLatest("waypoints", `/api/map/waypoints?${boundsQuery(0.15)}${all ? "" : "&nav_only=true"}`);
    wpData = body.waypoints;
    drawWaypoints();
    if (journeyOn && all && !wpData.length) setMapNote("waypoints", "No beacons or VFR points here. Countries can be added in Settings");
  } catch (e) {
    /* aborted by a newer request, or offline: keep what is on screen */
  }
}

// Pop-up text of a reporting point or navaid
function waypointPopup(w) {
  const elev = w.elevation_m != null ? `Elevation ${esc(Math.round(w.elevation_m))} m` : "";
  if (w.kind !== "nav") {
    return `<div class="apt-pop"><b>${esc(w.name)}</b><br>VFR reporting point · ${w.compulsory ? "compulsory" : "on request"}<br><span class="apt-sub">${elev}</span></div>`;
  }
  const title = [w.ident, w.name].filter(Boolean).map(esc).join(" · ");
  const type = [w.subtype_name || "Navaid", w.freq].filter(Boolean).map(esc).join(" · ");
  const range = w.range_nm ? `Range ${esc(Math.round(w.range_nm))} NM` : "";
  return `<div class="apt-pop"><b>${title}</b><br>${type}<br><span class="apt-sub">${[range, elev].filter(Boolean).join(" · ")}</span></div>`;
}

// Reporting points and navaids, with a label where there is room
function drawWaypoints() {
  mapLayers.waypoints.clearLayers();
  if (!waypointsOn()) return;
  const view = bigMap.getBounds();
  const claim = labelSpace(2);
  const order = (w) => (w.kind === "nav" ? 0 : w.compulsory ? 1 : 2);   // navaids get their label first
  [...wpData].sort((a, b) => order(a) - order(b)).forEach((w) => {
    const ll = L.latLng(w.lat, w.lon);
    if (!view.contains(ll)) return;
    const kind = w.kind === "nav" ? navClass(w.subtype) : "rpp";
    const text = (w.kind === "nav" && w.ident) || w.name || "";
    const pt = bigMap.latLngToContainerPoint(ll);
    // The symbol always shows; its label only where there is room
    const showLabel = !!text && claim({ x: pt.x - 7, y: pt.y - 8, w: 24 + Math.round(text.length * 6.3), h: 16 });
    L.marker(ll, {
      icon: L.divIcon({
        className: "wp-wrap",
        html: `<div class="wp">${wpSymbol(kind, w.compulsory)}${showLabel ? `<span class="wp-l">${esc(text)}</span>` : ""}</div>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      }),
      zIndexOffset: w.kind === "nav" ? 50 : 0,
      title: [text, w.subtype_name, w.freq].filter(Boolean).join(" · "),
    }).bindPopup(waypointPopup(w)).on("click", (e) => {
      if (journeyOn) { e.target.closePopup(); addStop(jrWaypoint(w)); }
    }).addTo(mapLayers.waypoints);
  });
}

// ---------- SIGMETs (data: NOAA Aviation Weather Center) ----------
const SIG_REFRESH_MS = 300000;                                  // the server asks the weather service at most this often
const SIG_ICON = '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><g fill="none" stroke="#f5a300" stroke-width="1.8" stroke-linecap="round"><circle cx="9" cy="9" r="3.6" fill="#f5b81f"/><path d="M9 1.8v1.6M1.8 9h1.6M3.9 3.9l1.1 1.1M14.1 3.9L13 5M3.9 14.1L5 13"/></g><path d="M9.5 21a3.7 3.7 0 0 1-.4-7.4 5 5 0 0 1 9.5.6A3.5 3.5 0 0 1 18.5 21z" fill="currentColor" stroke="#fff" stroke-width="1"/></svg>';
const SIG_LEGEND = ["CONV", "TURB", "ICE", "MTW", "VA", "TC", "DS", "RDOACT"];
const SIG_QUALIFIER = { SEV: "Severe", EMBD: "Embedded", OBSC: "Obscured", FRQ: "Frequent", SQL: "Squall line", ISOL: "Isolated", OCNL: "Occasional", HVY: "Heavy" };

const SIG_HAZ = {
  TURB: { label: "Turbulence", color: "#e08a1a", code: "TURB" },
  ICE: { label: "Icing", color: "#3fb6d6", code: "ICE" },
  CONV: { label: "Thunderstorms", color: "#e04a4a", code: "TS" },
  VA: { label: "Volcanic ash", color: "#8d6e63", code: "VA" },
  TC: { label: "Tropical cyclone", color: "#9b6bd8", code: "TC" },
  DS: { label: "Duststorm", color: "#c9a04b", code: "DS" },
  SS: { label: "Sandstorm", color: "#c9a04b", code: "SS" },
  RDOACT: { label: "Radioactive cloud", color: "#d6b400", code: "RAD" },
  MTW: { label: "Mountain wave", color: "#5f8f3a", code: "MTW" },
  MTN: { label: "Mountain obscuration", color: "#78909c", code: "MTN" },
  IFR: { label: "IFR conditions", color: "#2f7de1", code: "IFR" },
  OTHER: { label: "Other hazard", color: "#6c7a89", code: "?" },
};

// An altitude of a SIGMET in words
function sigAlt(ft, top) {
  if (ft == null || ft === "") return top ? "unlimited" : "surface";
  const n = Number(ft);
  if (!Number.isFinite(n)) return String(ft);
  if (n <= 0) return "surface";
  return n >= 18000 ? `FL${pad(Math.round(n / 100), 3)}` : `${fmtNum(n)} ft`;
}
// The direction in which a SIGMET moves
function sigDir(d) {
  if (d == null || d === "") return "";
  return typeof d === "number" ? `${pad(d, 3)}°` : String(d);
}

// Name and colour of the hazard
const sigHazard = (i) => SIG_HAZ[i.hazard] || SIG_HAZ.OTHER;
const sigActive = () => sigItems.filter((i) => !(i.to && nfNow() >= i.to));

// The SIGMET button
function addSigmetControl() {
  sigBtn = mapButton("map-btn", "SIGMET areas (significant weather)", sketch("icons/sigmet", SIG_ICON));
  setPressed(sigBtn, false);
  sigBtn.addEventListener("click", () => setSigmets(!sigOn));
  addMapControl(sigBtn, "topleft");
}

// Switch the SIGMETs on or off
function setSigmets(on) {
  sigOn = on;
  setPressed(sigBtn, on);
  clearInterval(sigTimer);
  if (on) {
    setMapNote("sigmet", "Loading SIGMETs…");
    loadSigmets(false);
    sigTimer = setInterval(() => loadSigmets(true), SIG_REFRESH_MS);
  } else {
    sigItems = [];
    mapLayers.sigmet.clearLayers();
    setMapNote("sigmet", "");
    refreshAreas();
  }
}

// Get the SIGMETs and make their outlines ready for drawing. The server answers at once with its stored list;
// if that is outdated, a second request (fresh) waits for the newest
async function loadSigmets(fresh) {
  const c = bigMap.getCenter();                                 // the API lists worldwide SIGMETs, nearest first
  try {
    const body = await fetchLatest("sigmet", `/api/sigmet?lat=${c.lat.toFixed(3)}&lon=${c.lng.toFixed(3)}${fresh ? "&fresh=true" : ""}`);
    if (!sigOn) return;
    const errors = body.errors || [];
    if (errors.length && !body.items.length) throw new Error("the weather service did not answer");
    sigItems = body.items.map((i) => ({ ...i, shapes: sigmetShapes(i.coords || []) }));
    sigItems.incomplete = errors.length > 0 || body.total > body.items.length;
    sigItems.fetchedAt = body.fetched_at;
    drawSigmets();
    updateSigmetNote();
    if (body.outdated && !fresh) loadSigmets(true);
  } catch (e) {
    if (e.name === "AbortError" || !sigOn) return;
    // Never leave old areas on screen looking current
    sigItems = [];
    mapLayers.sigmet.clearLayers();
    setMapNote("sigmet", `Could not load SIGMETs: ${e.message}`);
  }
}

// An area that crosses the date line jumps from 179 to -179 degrees. Unroll it so it stays in one piece,
// and add a copy shifted by 360 degrees so both edges of the map show their part.
function sigmetShapes(coords) {
  if (!coords.length) return [];
  let prev = coords[0][1];
  const line = coords.map(([lat, lon]) => {
    prev = lon + 360 * Math.round((prev - lon) / 360);
    return [lat, prev];
  });
  const lons = line.map((p) => p[1]);
  const shift = Math.max(...lons) > 180 ? -360 : Math.min(...lons) < -180 ? 360 : 0;
  return shift ? [line, line.map(([lat, lon]) => [lat, lon + shift])] : [line];
}

// Areas in force are solid, upcoming ones dashed
function drawSigmets() {
  mapLayers.sigmet.clearLayers();
  sigActive().forEach((i) => {
    const { color } = sigHazard(i);
    const upcoming = i.from && nfNow() < i.from;
    const style = { pane: "sigmet", color, weight: 2, dashArray: upcoming ? "6 5" : null, fillColor: color, fillOpacity: upcoming ? 0.1 : 0.22 };
    i.shapes.forEach((pts) => {
      if (pts.length >= 3) {                                    // clicks on areas go through onMapClick
        L.polygon(pts, { ...style, interactive: false }).addTo(mapLayers.sigmet);
        return;
      }
      const mark = pts.length === 2 ? L.polyline(pts, { ...style, weight: 4 }) : L.circleMarker(pts[0], { ...style, radius: 8 });
      mark.on("click", (e) => { L.DomEvent.stopPropagation(e); openAreas(e.latlng, { ...areasAt(e.latlng), sigmets: [i] }); }).addTo(mapLayers.sigmet);
    });
  });
}

// The line at the top of the map: how many there are
function updateSigmetNote() {
  const active = sigActive();
  const view = bigMap.getBounds();
  const inView = active.filter((i) => i.shapes.some((s) => view.intersects(L.latLngBounds(s)))).length;
  const noArea = active.filter((i) => !i.shapes.length).length;
  setMapNote("sigmet", [
    `SIGMETs: ${inView || "none"} in view, ${active.length} worldwide`,
    noArea ? `${noArea} without a published area` : "",
    sigItems.incomplete ? "list incomplete" : "",
    sigItems.fetchedAt ? `as of ${mtClockStr(sigItems.fetchedAt * 1000)}Z` : "",
  ].filter(Boolean).join(" · "));
}

// ---------- Click: everything at this point ----------
// Ray casting: a point is inside a ring if a line from it crosses the edge an odd number of times
function ptInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// GeoJSON: the first ring of a polygon is its outline, any others are holes
function ptInGeom(pt, g) {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
  return polys.some((poly) => ptInRing(pt, poly[0]) && !poly.slice(1).some((hole) => ptInRing(pt, hole)));
}

// The SIGMETs, airspaces and FIR at a place, of the layers that are on
function areasAt({ lat, lng }) {
  return {
    sigmets: sigActive().filter((i) => i.shapes.some((s) => s.length >= 3 && ptInRing([lat, lng], s))),
    airspaces: airData
      .filter((a) => airStyle(a) && ptInGeom([lng, lat], a.geometry))
      .sort((p, q) => p.lower_ft - q.lower_ft || p.upper_ft - q.upper_ft),
    fir: firAt({ lat, lng }),
  };
}

// A click on the map picks a point, or opens the sidebar with everything there. Where there is nothing it closes the sidebar
function onMapClick(e) {
  if (journeyOn) { addStop(e.latlng); return; }
  if (pointOn) { openPoint(e.latlng); return; }
  const hits = areasAt(e.latlng);
  if (hits.sigmets.length || hits.airspaces.length || hits.fir) openAreas(e.latlng, hits);
  else closePanel();
}

// One airspace in the sidebar
function airspaceRow(a) {
  const sp = airKind(a);
  const cls = AIR_CLASS[a.class];
  const color = (sp || cls).color;
  const chip = sp ? (sp.icon ? airIcon(sp.icon) : esc(sp.badge)) : esc(a.class);
  // A special area shows what it is; a class A-G airspace shows its type and what it means for VFR
  const type = a.type_name === "Other" ? "" : a.type_name;
  const sub = (sp ? [sp.label] : [type, cls.vfr]).filter(Boolean).map(esc).join(" · ");
  const tags = [a.notam && "Active by NOTAM", a.on_request && "On request"].filter(Boolean).map((t) => `<span class="mp-tag">${t}</span>`).join("");
  const freq = (a.freq || []).filter((f) => f.value)
    .map((f) => `<div class="mp-freq"><b>${esc(f.value)}</b> ${esc(f.name || "")}</div>`).join("");
  return `
    <div class="mp-row" style="--c:${color}">
      <span class="mp-chip">${chip}</span>
      <div class="mp-main"><b>${esc(a.name)}</b><div class="mp-sub">${sub}</div>${tags}${freq}</div>
      <div class="mp-lim" title="Upper and lower limit"><span>${esc(a.upper ?? "?")}</span><span>${esc(a.lower ?? "?")}</span></div>
    </div>`;
}

// One SIGMET in the sidebar
function sigmetRow(i) {
  const hz = sigHazard(i);
  const upcoming = i.from && nfNow() < i.from;
  const qualifier = SIG_QUALIFIER[i.qualifier];
  const title = qualifier ? `${qualifier} ${hz.label.toLowerCase()}` : hz.label;
  const when = upcoming ? `Starts ${nfT(i.from)}` : i.to ? `Until ${nfT(i.to)}` : "In force";
  const moving = Number(i.spd) > 0 ? `Moving ${sigDir(i.dir)} at ${i.spd} kt` : "";
  // Some SIGMETs come without decoded levels. Say so, rather than guess "surface to unlimited".
  const noLevels = i.base_ft == null && i.top_ft == null;
  const limits = noLevels ? `<span>Levels:</span><span>see text</span>`
    : `<span>${esc(sigAlt(i.top_ft, true))}</span><span>${esc(sigAlt(i.base_ft, false))}</span>`;
  return `
    <div class="mp-row" style="--c:${hz.color}">
      <span class="mp-chip">${esc(hz.code)}</span>
      <div class="mp-main"><b>${esc(title)}</b>
        <div class="mp-sub">${esc(i.fir_name || i.id)}</div>
        <div class="mp-sub">${esc([when, moving].filter(Boolean).join(" · "))}</div></div>
      <div class="mp-lim">${limits}</div>
      ${i.raw ? `<details${noLevels ? " open" : ""}><summary>Original text</summary><pre>${esc(i.raw)}</pre></details>` : ""}
    </div>`;
}

// ---------- Legend card below the map ----------
function mapLegendHtml() {
  const row = (symbol, text) => `<div class="lg-row"><span class="lg-badge">${symbol}</span><span>${text}</span></div>`;
  const chip = (color, text) => `<span class="lg-chip" style="background:${color}">${esc(text)}</span>`;
  const categories = [
    ["VFR", "Visual"], ["MVFR", "Marginal visual"], ["IFR", "Instrument"], ["LIFR", "Low instrument"],
  ].map(([k, text]) => row(chip(MT_CAT[k].color, k), text)).join("") + [
    ['<span class="lg-chip lg-fade"></span>', "Fades until the next METAR"],
    [chip("#7b8794", "2.5 h"), "No update for 2.5 hours"],
    [chip("#11161c", "4 h"), "No update for 4 hours"],
    ['<span class="lg-chip lg-none">–</span>', "No METAR"],
  ].map(([symbol, text]) => row(symbol, text)).join("");
  const classes = Object.entries(AIR_CLASS).map(([k, c]) => row(chip(c.color, k), esc(c.text))).join("");
  const special = AIR_LEGEND.map((k) => {
    const sp = k === "para" ? AIR_PARA : AIR_SPECIAL[k];
    return row(airBadgeHtml(sp), esc(sp.label.replace(/ \([A-Z]+\)$/, "")));      // the badge already shows the abbreviation
  }).join("");
  const waypoints = [
    [wpSymbol("rpp", true), "VFR reporting point (compulsory)"],
    [wpSymbol("rpp", false), "VFR reporting point (on request)"],
    [wpSymbol("vor"), "VOR, VOR-DME, VORTAC"],
    [wpSymbol("ndb"), "NDB"],
    [wpSymbol("dme"), "DME, TACAN"],
    [fieldIcon("heli"), "Helipad"],
    [fieldIcon("ul"), "Microlight airfield"],
  ].map(([symbol, text]) => row(symbol, text)).join("");
  const hazards = SIG_LEGEND.map((k) => row(chip(SIG_HAZ[k].color, SIG_HAZ[k].code), esc(SIG_HAZ[k].label))).join("");
  return `
    <h2>Map legend</h2>
    <div class="lg-grid">
      <div><h3>Airport weather</h3>${categories}</div>
      <div><h3>Airspace class</h3>${classes}</div>
      <div><h3>Special areas</h3>${special}</div>
      <div><h3>Waypoints and airfields</h3>${waypoints}</div>
      <div><h3>SIGMET</h3>${hazards}${row('<span class="lg-dash"></span>', "Not started yet")}</div>
    </div>`;
}
