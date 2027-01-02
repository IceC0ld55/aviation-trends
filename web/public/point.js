// Map tab: pick any point and see its name, FIR, nearest airports and weather, in the same panel as an airport.
// Loaded after airport-panel.js and before app.js. It only defines things.

const POINT_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 22s7-7.3 7-12.5a7 7 0 0 0-14 0C5 14.7 12 22 12 22z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="9.5" r="2.5" fill="currentColor"/></svg>';
const POINT_PIN = '<svg viewBox="0 0 24 24" width="34" height="34" aria-hidden="true"><path d="M12 23s7.5-7.8 7.5-13.3a7.5 7.5 0 0 0-15 0C4.5 15.2 12 23 12 23z" fill="#f5c518" stroke="#14202b" stroke-width="1.3"/><circle cx="12" cy="9.7" r="2.8" fill="#14202b"/></svg>';
const POINT_MOON = '<svg viewBox="0 0 40 38" class="tf-ico" aria-hidden="true"><path d="M25 7a13 13 0 1 0 8 19A11 11 0 0 1 25 7z" fill="#dfe7ef"/></svg>';
let pointOn = false, pointBtn = null;
let point = null;            // the chosen point: {lat, lng, marker}

// The button, inside the block it shares with the journey planner
function addPointControl(parent) {
  pointBtn = mapButton("map-btn", "Waypoint: pick a point on the map", sketch("icons/point", POINT_ICON), parent);
  setPressed(pointBtn, false);
  pointBtn.addEventListener("click", () => setPointMode(!pointOn));
}

// While it is on, a click on the map picks a point, and the other layers are off and cannot be switched on
function setPointMode(on) {
  if (on) {
    if (journeyOn) setJourneyMode(false);
    if (airOn) setAirspace(false);
    if (sigOn) setSigmets(false);
    if (firOn) setFirs(false);
    setDaylight(false);
    closePanel();
  }
  pointOn = on;
  [airBtn, sigBtn, firBtn, dayBtn].forEach((b) => { b.disabled = on; });
  setPressed(pointBtn, on);
  bigMap.getContainer().classList.toggle("picking", on);
  bigMap.closePopup();
  setMapNote("point", on ? "Click anywhere on the map" : "");
  if (!on && point) closePanel();
}

// Take the pin off the map, and the FIR that was shown for it. The panel calls this when it closes or shows an airport
function clearPoint() {
  if (!point) return;
  point.marker.remove();
  point = null;
  if (firOnly) setFirs(false);
}

// Pick a point: the pin and the panel at once, then each part as soon as it is there
function openPoint(latlng) {
  const lat = Math.max(-90, Math.min(90, latlng.lat)), lng = Math.max(-180, Math.min(180, latlng.lng));
  const keepFir = firOnly;                                   // stays if the new point is in the same FIR
  if (point) point.marker.remove();
  const mine = point = {
    lat, lng,
    marker: L.marker([lat, lng], { icon: L.divIcon({ className: "pt-pin", html: POINT_PIN, iconSize: [34, 34], iconAnchor: [17, 33] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(bigMap),
  };
  clearAreas();
  panelIdent = panelShown = null;
  markSelected();
  setMapNote("point", "");

  const el = panelElement();
  el.setAttribute("aria-label", "Selected point");
  el.classList.remove("small");
  const head = (name, place) => `
    <div class="pn-top"><b class="pt-name">${esc(name)}</b><button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div>
    <div class="muted">${lat.toFixed(4)}, ${lng.toFixed(4)}</div>
    <div class="muted">${esc(place) || "&nbsp;"}</div>`;
  el.innerHTML = `
    <section class="pn-sec pt-head">${head("Selected point", "Looking up the place…")}</section>
    <div class="pt-list"><p class="muted note">Loading…</p></div>
    <section class="pt-wx"><p class="muted note">Loading weather…</p></section>`;
  el.classList.add("open");
  el.inert = false;
  uncover({ lat, lon: lng }, el);

  const q = `lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`;
  const part = (url, selector, html, failed) => getJson(url).then(html, failed).then((text) => {
    if (point === mine) el.querySelector(selector).innerHTML = text;      // not if another point was picked meanwhile
  });
  part(`/api/point/place?${q}`, ".pt-head", (p) => head(p.name || "Open water", p.place), () => head("Selected point", ""));
  part(`/api/point/weather?${q}`, ".pt-wx", pointWeather, () => '<p class="muted note">The weather is not available right now.</p>');
  part(`/api/point?${q}`, ".pt-list", (d) => {
    if (point === mine && keepFir && (!d.fir || d.fir.code !== keepFir)) setFirs(false);
    return pointList(d);
  }, (e) => `<p class="muted note">${esc(e.message)}</p>`);
}

// An airport in the sidebar, with an arrow that points to it. It opens the airport's page
const pointAirport = (a) => `
    <button type="button" class="pt-row" data-open-airport="${esc(a.ident)}" title="${esc(a.name)}: ${esc(a.distance_nm)} NM ${esc(a.direction)}, bearing ${fmtDeg(a.bearing)}">
      <b class="pt-code">${esc(a.code)}</b><span class="pt-text">${esc(a.name)}</span>
      <svg class="pt-dir" viewBox="0 0 24 24" width="18" height="18" role="img" aria-label="${esc(a.direction)}"><path d="M12 2l7 19-7-4.5L5 21z" fill="currentColor" transform="rotate(${Number(a.bearing)} 12 12)"/></svg>
      <span class="pt-nm">${a.distance_nm < 10 ? a.distance_nm.toFixed(1) : Math.round(a.distance_nm)} NM</span></button>`;

const firTitle = (fir) => (/\bFIR\b/i.test(fir.name) ? fir.name : `${fir.name} FIR`);

// The FIR and the nearest airports, each row a button
function pointList({ fir, airports }) {
  return `
    ${fir ? `<button type="button" class="pt-row" data-point-fir="${esc(fir.code)}" aria-pressed="${firOnly === fir.code}" title="Show only this FIR on the map">
      <span class="pt-text">${esc(firTitle(fir))} <span class="muted">(${esc(fir.code)})</span></span><span class="pt-chip">FIR</span></button>`
    : '<div class="pt-row"><span class="pt-text muted">No FIR here</span></div>'}
    ${airports.map(pointAirport).join("")}`;
}

// The general weather at the point
function pointWeather(w) {
  const gust = w.gust_kt - w.wind_kt >= 10 ? `, gusts ${Math.round(w.gust_kt)}` : "";
  const wind = w.wind_kt < 1 ? "Calm" : `${fmtDeg(Math.round(w.wind_dir / 10) * 10)} at ${Math.round(w.wind_kt)}${gust} kt`;
  const icon = w.icon === "clear" && !w.day ? sketch("weather/moon", POINT_MOON) : tfIcon(w.icon);
  return `
    <div class="pt-now"><span class="pt-ico">${icon}</span><div><b>${esc(w.text)}</b><div class="muted">${esc(wind)}</div></div><b class="pt-temp">${Math.round(w.temp_c)} °C</b></div>
    <div class="pt-src">Estimate for ${mtClockStr(w.epoch * 1000)}Z · <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a></div>`;
}

// The FIR row: show only that FIR, or hide it again
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-point-fir]");
  if (!b || !point) return;
  const code = b.dataset.pointFir, on = firOnly !== code;
  setFirs(on, on ? code : null, point);
});
