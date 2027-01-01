// Map tab: the sidebar with the SIGMETs and airspaces at the place that was clicked, and the small symbols for helipads
// and microlight airfields. Loaded after point.js and before app.js. It only defines things.

// ---------- Sidebar: everything at one place ----------
let areas = null;            // {latlng, sigmets, airspaces, fir, marker}, or null when the sidebar shows something else
let areaTab = "airspace";    // the tab used last

// Open the sidebar for the areas at a place
function openAreas(latlng, hits) {
  if (journeyOn) { addStop(latlng); return; }
  resetPanel();
  const el = panelElement();
  el.setAttribute("aria-label", "Areas at this place");
  areas = { ...hits, latlng, marker: L.circleMarker(latlng, { radius: 6, color: "#14202b", weight: 2, fillColor: "#f5c518", fillOpacity: 1, interactive: false }).addTo(bigMap) };
  const other = { sigmet: hits.airspaces, airspace: hits.sigmets }[areaTab], own = { sigmet: hits.sigmets, airspace: hits.airspaces }[areaTab];
  if (!own.length && other.length) areaTab = areaTab === "sigmet" ? "airspace" : "sigmet";      // start with the tab that has something
  drawAreas();
  // The FIR, and the airport whose control zone this is, come from the server a moment later
  const mine = areas;
  if (airOn) {
    getJson(`/api/point/control?lat=${latlng.lat.toFixed(4)}&lon=${latlng.lng.toFixed(4)}`).then((d) => {
      if (areas !== mine) return;                        // closed, or another place was clicked
      mine.control = d;
      drawAreas();
    }).catch(() => { /* the airspaces are there without it */ });
  }
  el.classList.add("open");
  el.inert = false;
  uncover({ lat: latlng.lat, lon: latlng.lng }, el);
}

// With both layers on there are two tabs, otherwise one list
function drawAreas() {
  const { latlng, sigmets, airspaces, control } = areas;
  const fir = areas.fir || (airOn && control ? control.fir : null);
  const lists = [
    sigOn && { id: "sigmet", title: "SIGMET", items: sigmets, row: sigmetRow, none: "No SIGMET at this place." },
    airOn && { id: "airspace", title: "Airspace", items: airspaces, row: airspaceRow, none: "No airspace at this place." },
  ].filter(Boolean);
  const shown = lists.find((l) => l.id === areaTab) || lists[0];
  const tabs = lists.length < 2 ? "" : `<div class="ar-tabs" role="tablist">${lists.map((l) => `
    <button type="button" role="tab" data-area-tab="${l.id}" aria-selected="${l === shown}">${l.title} <span>${l.items.length}</span></button>`).join("")}</div>`;
  const title = lists.length === 1 ? `${shown.title} <span class="muted">${shown.items.length}</span>` : lists.length ? "At this place" : "Flight information region";
  const el = panelElement();
  el.classList.add("small");                               // as high as its content, up to the height of the map
  // Only for airspaces in the list: the filter may hide the CTR
  const airports = shown && shown.id === "airspace" && control
    ? control.airports.filter((a) => a.airspaces.some((id) => airspaces.some((s) => s.id === id))) : [];
  el.innerHTML = `
    <section class="pn-sec pt-head">
      <div class="pn-top"><b class="pt-name">${title}</b><button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div>
      <div class="muted">${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)}</div>
      ${fir ? `<div>${esc(firTitle(fir))} <span class="muted">(${esc(fir.code)})</span></div>` : ""}
    </section>${tabs}
    ${airports.length ? `<div class="ar-apts">${airports.map(pointAirport).join("")}</div>` : ""}
    ${shown ? `<div class="ar-list" tabindex="0">${shown.items.map(shown.row).join("") || `<p class="muted note">${shown.none}</p>`}</div>` : ""}`;
}

// A layer was switched off: leave its areas out, or close the sidebar if nothing is left
function refreshAreas() {
  if (!areas) return;
  if (!sigOn) areas.sigmets = [];
  if (!airOn) areas.airspaces = [];
  if (!firOn) areas.fir = null;
  if (areas.sigmets.length || areas.airspaces.length || areas.fir) drawAreas();
  else closePanel();
}

function clearAreas() {
  if (areas) areas.marker.remove();
  areas = null;
}

document.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-area-tab]");
  if (!tab || !areas) return;
  areaTab = tab.dataset.areaTab;
  drawAreas();
  $(`#ap-panel [data-area-tab="${areaTab}"]`).focus();
});

// ---------- Helipads and microlight airfields ----------
const FIELD_ICONS = {
  heli: '<svg class="fld" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#fff" stroke="#0d47a1" stroke-width="2.4"/><path d="M8.5 7v10M15.5 7v10M8.5 12h7" stroke="#0d47a1" stroke-width="2.4" stroke-linecap="round"/></svg>',
  ul: '<svg class="fld" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#fff" stroke="#6a1b9a" stroke-width="2.4"/><path d="M12 6l7 5.5-7-1.5-7 1.500z" fill="#6a1b9a"/><path d="M12 10v5M9.5 17.500L12 13l2.5 4.500z" fill="none" stroke="#6a1b9a" stroke-width="1.5" stroke-linejoin="round"/></svg>',
};
const fieldIcon = (kind) => sketch(kind === "heli" ? "icons/helipad" : "icons/microlight", FIELD_ICONS[kind]);
let fieldIdents = new Set();      // microlight airfields that are also in the airport list: the symbol replaces their tag

async function loadFields() {
  if (!bigMap) return;
  if (!airOn || !airFilter.fields) { clearFields(); return; }
  try {
    const { fields } = await fetchLatest("fields", `/api/map/fields?${boundsQuery(0.15)}`);
    if (airOn && airFilter.fields) drawFields(fields);
  } catch (e) { /* aborted by a newer request, or offline: keep what is on screen */ }
}

function clearFields() {
  if (mapRequests.fields) mapRequests.fields.abort();
  mapLayers.fields.clearLayers();
  fieldIdents = new Set();
  drawBigAirports();
}

function drawFields(fields) {
  mapLayers.fields.clearLayers();
  fieldIdents = new Set(fields.filter((f) => f.kind === "ul" && f.ident).map((f) => f.ident));
  fields.forEach((f) => {
    L.marker([f.lat, f.lon], {
      icon: L.divIcon({ className: "wp-wrap", html: fieldIcon(f.kind), iconSize: [20, 20], iconAnchor: [10, 10] }),
      title: `${f.name} · ${f.kind === "heli" ? "helipad" : "microlight airfield"}`,
    }).on("click", () => (f.ident ? openPanel(f) : openField(f))).addTo(mapLayers.fields);
  });
  drawBigAirports();
}

// A microlight airfield that is not in the airport list: what openAIP knows about it
function openField(f) {
  if (journeyOn) { addStop({ lat: f.lat, lon: f.lon, name: f.name }); return; }
  resetPanel();
  const el = panelElement();
  el.setAttribute("aria-label", "Microlight airfield");
  el.classList.add("small", "open");
  el.inert = false;
  el.innerHTML = `
    <section class="pn-sec pt-head">
      <div class="pn-top"><b class="pt-name">${esc(f.name)}</b><button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div>
      <div class="muted">Microlight airfield</div>
      <div class="muted">${f.lat.toFixed(4)}, ${f.lon.toFixed(4)}${f.elevation_m != null ? ` · ${fmtNum(f.elevation_m / 0.3048)} ft` : ""}</div>
    </section>`;
  uncover(f, el);
}
