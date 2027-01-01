// Map tab: two worldwide layers, the flight information regions (FIRs) and day and night with city lights.
// Loaded after map.js and before app.js. Like map.js it only defines things.

// ---------- FIRs (outlines: VATSIM VAT-Spy Data Project, not official) ----------
const FIR_COLOR = "#00695c", FIR_COLOR_NIGHT = "#35b8a8";      // lighter lines while the night shading is on
const FIR_ATTR = 'FIRs &copy; <a href="https://github.com/vatsimnetwork/vatspy-data-project">VATSIM</a> (CC BY-SA 4.0)';
const FIR_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 5l7-2 5 2.5L21 4v14.5l-6 2-5-2.5-7 2z"/><path d="M10 3v5.5l5 3.5v8.5M3 12.5l7-4M15 12l6-2"/></svg>';
let firOn = false, firBtn = null, firs = null, firHover = null;
let firOnly = null;                       // the code of the only FIR to show, or null for all of them

// The FIR button
function addFirControl() {
  firBtn = mapButton("map-btn", "Flight information regions (FIRs)", sketch("icons/fir", FIR_ICON));
  setPressed(firBtn, false);
  firBtn.addEventListener("click", () => setFirs(!firOn || !!firOnly));      // from a single FIR to all of them
  addMapControl(firBtn, "topleft");
}

// Zoom out until the scale bar reads 300 km, unless the map already shows more than that. The bar is at most 100 pixels
// long; 156.543 km is the width of one pixel at the equator at zoom 0.
const FIR_SCALE_KM = 300;
function zoomOutForFirs() {
  const km = 156.543 * 100 * Math.cos(bigMap.getCenter().lat * RAD);
  const zoom = Math.max(MAP_MIN_ZOOM, Math.floor(Math.log2(km / FIR_SCALE_KM) * 4) / 4);
  if (bigMap.getZoom() > zoom) bigMap.setZoom(zoom);
}

// Zoom to one FIR, beside the panel. Of a FIR on both sides of the date line only the part with the point
function zoomToFir(f, at) {
  const all = f.boxes.reduce((b, x) => b.extend(x), L.latLngBounds(f.boxes[0].getSouthWest(), f.boxes[0].getNorthEast()));
  const box = all.getEast() - all.getWest() > 180 ? f.boxes.find((b) => b.contains(at)) || f.boxes[0] : all;
  const panel = $("#ap-panel.open"), x = bigMap.getSize().x;
  bigMap.fitBounds(box, { paddingTopLeft: [60, 20], paddingBottomRight: [panel && x > 700 ? panel.offsetWidth + 30 : 20, 20] });
}

// Switch the FIRs on or off. They are loaded once. only: the code of a single FIR, the one around the point at
async function setFirs(on, only = null, at = null) {
  if (on !== firOn) bigMap.attributionControl[on ? "addAttribution" : "removeAttribution"](FIR_ATTR);
  firOn = on;
  firOnly = on ? only : null;
  setPressed(firBtn, on && !only);
  document.querySelectorAll("[data-point-fir]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.pointFir === firOnly)));
  highlightFir(null);
  setMapNote("fir", "");
  if (!on) {
    mapLayers.firs.clearLayers();
    mapLayers.firLabels.clearLayers();
    bigMap.closePopup();
    return;
  }
  if (airOn) setAirspace(false);          // airspace limits how far you can zoom out
  if (!only) zoomOutForFirs();
  try {
    if (!firs) firs = prepareFirs(await fetchLatest("firs", "/api/map/firs"));
    if (!firOn || firOnly !== only) return;                      // changed while loading
    drawFirs();
    if (only) zoomToFir(firs.find((f) => f.code === only), at);
  } catch (e) {
    if (e.name !== "AbortError" && firOn) setMapNote("fir", `Could not load FIRs: ${e.message}`);
  }
}

// Outlines as Leaflet needs them, with a box around each part so that searching is quick
function prepareFirs(body) {
  return body.firs.map((f) => ({
    ...f,
    geometry: { type: "MultiPolygon", coordinates: f.polygons },
    boxes: f.polygons.map((p) => L.latLngBounds(p[0].map(([x, y]) => [y, x]))),
  }));
}

// Those that are switched on
const firsShown = () => (firOnly ? firs.filter((f) => f.code === firOnly) : firs);

// The FIR outlines and their names
function drawFirs() {
  mapLayers.firs.clearLayers();
  const style = { renderer: mapLayers.firRenderer, interactive: false, color: dayOn ? FIR_COLOR_NIGHT : FIR_COLOR, weight: 1.4, opacity: 0.85, fillColor: FIR_COLOR, fillOpacity: 0.06 };
  firsShown().forEach((f) => L.geoJSON(f.geometry, style).addTo(mapLayers.firs));
  drawFirLabels();
}

// The code always, the name once there is room for it
function drawFirLabels() {
  mapLayers.firLabels.clearLayers();
  if (!firOn || !firs) return;
  const view = bigMap.getBounds(), named = bigMap.getZoom() >= 4.5;
  const claim = labelSpace(4);
  [...firsShown()].reverse().filter((f) => view.contains(f.label)).forEach((f) => {      // largest first
    const pt = bigMap.latLngToContainerPoint(f.label);
    const w = named ? Math.max(38, f.name.length * 7) : 38, h = named ? 30 : 15;
    if (!claim({ x: pt.x - w / 2, y: pt.y - h / 2, w, h })) return;
    L.marker(f.label, {
      icon: L.divIcon({ className: "fir-lbl", html: `<b>${esc(f.code)}</b>${named ? `<br>${esc(f.name)}` : ""}`, iconSize: [w, h] }),
      pane: "firLabels", interactive: false, keyboard: false,
    }).addTo(mapLayers.firLabels);
  });
}

// The FIR at a position, or null
const firAt = ({ lat, lng }) => (firOn && firs
  ? firsShown().find((f) => f.boxes.some((b) => b.contains([lat, lng])) && ptInGeom([lng, lat], f.geometry)) : null) || null;

// Shade the FIR under the mouse and show its name
function highlightFir(f, latlng) {
  if (firHover && firHover.fir !== f) {
    firHover.shape.remove();
    firHover.tip.remove();
    firHover = null;
  }
  if (!f) return;
  if (!firHover) {
    firHover = {
      fir: f,
      shape: L.geoJSON(f.geometry, { renderer: mapLayers.firRenderer, interactive: false, color: dayOn ? FIR_COLOR_NIGHT : FIR_COLOR, weight: 2.5, fillOpacity: 0.18 }).addTo(bigMap),
      tip: L.tooltip({ direction: "top", offset: [0, -8] }).setContent(`<b>${esc(f.code)}</b> ${esc(f.name)}`).setLatLng(latlng).addTo(bigMap),
    };
  }
  firHover.tip.setLatLng(latlng);
}

// The FIR in the map's pop-up
function firRow(f) {
  return `
    <div class="mp-row" style="--c:${FIR_COLOR}">
      <span class="mp-chip">FIR</span>
      <div class="mp-main"><b>${esc(f.code)}</b><div class="mp-sub">${esc(f.name)}</div></div>
    </div>`;
}

// ---------- Day and night ----------
const DAY_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/></svg>';
const DAY_CELL = 4;                       // pixels per step of the shading, which is then smoothed
let dayOn = false, dayBtn = null, dayCanvas = null, dayTimer = null, dayView = null;
let cities = null;                        // [lat, lon, million people], biggest first

// The day and night button
function addDayControl() {
  dayBtn = mapButton("map-btn", "Day and night around the world", sketch("icons/daynight", DAY_ICON));
  setPressed(dayBtn, false);
  dayBtn.addEventListener("click", () => setDaylight(!dayOn));
  addMapControl(dayBtn, "topleft");
}

// Switch day and night on or off
function setDaylight(on) {
  if (on === dayOn) return;
  if (on && airOn) setAirspace(false);    // airspace limits how far you can zoom out
  dayOn = on;
  setPressed(dayBtn, on);
  bigMap.getContainer().classList.toggle("world", on);
  clearInterval(dayTimer);
  if (firOn && firs) drawFirs();
  if (!on) {
    dayCanvas.remove();
    setMapNote("day", "");
    if (bigMap.getZoom() < MAP_MIN_ZOOM) bigMap.setView(dayView.center, dayView.zoom, { animate: false });
    bigMap.setMinZoom(MAP_MIN_ZOOM);
    return;
  }
  dayView = { center: bigMap.getCenter(), zoom: bigMap.getZoom() };
  dayCanvas = L.DomUtil.create("canvas", "leaflet-zoom-hide", bigMap.getPane("daylight"));
  showWholeWorld();
  drawDaylight();
  dayTimer = setInterval(drawDaylight, 60000);
  if (!cities) {
    fetch("/cities.json").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((list) => { cities = list; drawDaylight(); })
      .catch(() => { /* no city lights, the shading still works */ });
  }
}

// Fits all longitudes, and the latitudes where people live (about 56% of the height of the square world map)
function showWholeWorld() {
  const { x, y } = bigMap.getSize();
  const zoom = Math.max(0, Math.floor(Math.log2(Math.min(x, y / 0.56) / 256) * 4) / 4);
  bigMap.setMinZoom(Math.min(zoom, MAP_MIN_ZOOM));
  bigMap.setView([30, 0], zoom, { animate: false });
}

// Where the sun is straight overhead (degrees), good to about 0.01 degrees
function subsolarPoint(date) {
  const d = date / 86400000 - 10957.5;                                      // days since noon on 1 January 2000
  const g = (357.529 + 0.98560028 * d) * RAD;
  const lon = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const tilt = 23.439 * RAD;
  const ra = Math.atan2(Math.cos(tilt) * Math.sin(lon), Math.cos(lon)) / RAD;
  const lng = ra - (280.46062 + 360.98564737 * d);
  return { lat: Math.asin(Math.sin(tilt) * Math.sin(lon)) / RAD, lng: ((((lng + 180) % 360) + 360) % 360) - 180 };
}

// Sine of the sun's height above the horizon at a place
const sinSunHeight = (sun, lat, lng) => Math.sin(sun.lat * RAD) * Math.sin(lat * RAD)
  + Math.cos(sun.lat * RAD) * Math.cos(lat * RAD) * Math.cos((lng - sun.lng) * RAD);

// The shading, the city lights and the sun
function drawDaylight() {
  const { x: w, y: h } = bigMap.getSize();
  if (!dayOn || !w || !h) return;                                           // the Map tab is hidden
  const now = new Date(), sun = subsolarPoint(now.getTime());
  const ratio = window.devicePixelRatio || 1;
  if (dayCanvas.width !== Math.round(w * ratio) || dayCanvas.height !== Math.round(h * ratio)) {
    dayCanvas.width = Math.round(w * ratio);
    dayCanvas.height = Math.round(h * ratio);
    dayCanvas.style.width = `${w}px`;
    dayCanvas.style.height = `${h}px`;
  }
  L.DomUtil.setPosition(dayCanvas, bigMap.containerPointToLayerPoint([0, 0]));
  const ctx = dayCanvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Shading: worked out on a coarse grid, darker until the sun is 18 degrees below the horizon
  const cols = Math.ceil(w / DAY_CELL), rows = Math.ceil(h / DAY_CELL);
  const small = document.createElement("canvas");
  small.width = cols;
  small.height = rows;
  const sctx = small.getContext("2d"), img = sctx.createImageData(cols, rows);
  const at = (i, j) => bigMap.containerPointToLatLng([(i + 0.5) * DAY_CELL, (j + 0.5) * DAY_CELL]);
  const cosHour = Array.from({ length: cols }, (_, i) => Math.cos((at(i, 0).lng - sun.lng) * RAD));
  for (let j = 0; j < rows; j++) {
    const lat = at(0, j).lat * RAD;
    const a = Math.sin(sun.lat * RAD) * Math.sin(lat), b = Math.cos(sun.lat * RAD) * Math.cos(lat);
    for (let i = 0; i < cols; i++) {
      const below = -Math.asin(Math.max(-1, Math.min(1, a + b * cosHour[i]))) / RAD;
      if (below <= -0.8) continue;
      const k = 4 * (j * cols + i);
      const edge = Math.min(1, (below + 0.8) / 1.6), deep = Math.min(1, Math.max(0, below) / 18);
      img.data[k] = 5; img.data[k + 1] = 12; img.data[k + 2] = 34;
      img.data[k + 3] = 255 * (0.25 * edge + 0.5 * deep);
    }
  }
  sctx.putImageData(img, 0, 0);
  ctx.drawImage(small, 0, 0, cols * DAY_CELL, rows * DAY_CELL);

  drawCityLights(ctx, sun, w, h);
  drawSun(ctx, sun, w);
  setMapNote("day", `Day and night at ${now.toISOString().slice(11, 16)} UTC`);
}

// Dots for cities where it is dark
function drawCityLights(ctx, sun, w, h) {
  const zoom = bigMap.getZoom();
  const smallest = zoom < 3 ? 0.8 : zoom < 4 ? 0.5 : 0;                     // million people: fewer dots when zoomed out
  const taken = new Set();                                                  // one dot per 8-pixel square: the biggest city there
  (cities || []).forEach(([lat, lng, pop]) => {
    if (pop < smallest) return;
    const below = -Math.asin(sinSunHeight(sun, lat, lng)) / RAD;
    if (below < 2) return;
    const p = bigMap.latLngToContainerPoint([lat, lng]);
    if (p.x < -10 || p.y < -10 || p.x > w + 10 || p.y > h + 10) return;
    const world = bigMap.project([lat, lng]), square = `${Math.floor(world.x / 8)},${Math.floor(world.y / 8)}`;
    if (taken.has(square)) return;
    taken.add(square);
    const core = Math.min(1.9, 0.7 + 0.25 * Math.sqrt(pop)) * (zoom < 1.5 ? 0.6 : zoom < 3 ? 1 : 1.3), glow = core * 3.5;
    ctx.globalAlpha = Math.min(1, below / 8);
    const light = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glow);
    light.addColorStop(0, "rgba(255,214,130,0.75)");
    light.addColorStop(1, "rgba(255,190,90,0)");
    ctx.fillStyle = light;
    ctx.fillRect(p.x - glow, p.y - glow, 2 * glow, 2 * glow);
    ctx.fillStyle = "#fff0c4";
    ctx.beginPath();
    ctx.arc(p.x, p.y, core, 0, 2 * Math.PI);
    ctx.fill();
  });
  ctx.globalAlpha = 1;
}

// The sun, where it is overhead
function drawSun(ctx, sun, w) {
  const p = bigMap.latLngToContainerPoint([sun.lat, sun.lng]);
  if (p.x < 0 || p.x > w) return;
  const glow = ctx.createRadialGradient(p.x, p.y, 4, p.x, p.y, 26);
  glow.addColorStop(0, "rgba(255,200,40,0.7)");
  glow.addColorStop(1, "rgba(255,200,40,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(p.x - 26, p.y - 26, 52, 52);
  ctx.fillStyle = "#ffc928";
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(p.x, p.y, 8, 0, 2 * Math.PI);
  ctx.fill();
  ctx.stroke();
}

// ---------- Map events ----------
function addWorldEvents() {
  bigMap.on("move resize", () => { if (dayOn) drawDaylight(); });
  bigMap.on("moveend", drawFirLabels);
  bigMap.on("mousemove", (e) => { if (firOn) highlightFir(firAt(e.latlng), e.latlng); });
  bigMap.on("mouseout", () => highlightFir(null));
}
