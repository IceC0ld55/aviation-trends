// Map tab: the panel that slides in from the right when an airport is selected, with its current weather.
// Loaded after map.js, metar.js and saved.js, and before app.js. It only defines things.

let panelIdent = null;      // the airport in the panel, or null when it is closed

// The panel itself, made once and kept inside the map so that it also works in fullscreen
function panelElement() {
  let el = $("#ap-panel");
  if (el) { el.classList.remove("journey"); return el; }
  el = L.DomUtil.create("aside", "ap-panel", bigMap.getContainer());
  el.id = "ap-panel";
  el.inert = true;
  L.DomEvent.disableClickPropagation(el);
  L.DomEvent.disableScrollPropagation(el);
  el.addEventListener("click", (e) => { if (e.target.closest("[data-panel-close]")) closePanel(); });
  return el;
}

// The newest report in the panel: {code, rep, draw}. draw(rep) shows a newer one
let panelShown = null;

// ap: an airport marker's data. The details and the METAR follow as soon as they have been loaded.
// The panel has two halves, each covered by a button: the airport leads to its page, the weather to the METAR tab.
// The star and the cross lie above the button
async function openPanel(ap) {
  if (journeyOn) { addStop(ap); return; }
  const el = panelElement(), code = ap.icao || ap.ident;
  resetPanel();
  panelIdent = ap.ident;
  el.setAttribute("aria-label", "Selected airport");
  markSelected();
  const go = (tab, label) => `<button type="button" class="pn-go" data-open-airport="${esc(code)}" data-open-tab="${tab}" title="${label}" aria-label="${label}: ${esc(code)}"></button>`;
  const head = (star, place, fir) => `
    <div class="pn-top"><b class="pn-code">${esc(code)}</b>${ap.iata ? `<span class="muted">${esc(ap.iata)}</span>` : ""}${star}
      <button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div>
    <div class="pn-name">${esc(ap.name)}</div>
    <div class="muted">${esc(place) || "&nbsp;"}</div>
    <div class="muted">${esc(fir) || "&nbsp;"}</div>`;
  el.innerHTML = `
    <section class="pn-sec">${go("airport", "Open the airport page")}<div class="pn-head">${head("", ap.city || "", "")}</div></section>
    <section class="pn-sec pn-wx">${go("metar", "Open the METAR")}<div class="pn-body"><p class="muted note">Loading…</p></div></section>`;
  // Without a METAR in the last day only the airport itself is left. The map usually knows that already
  const known = Object.keys(aptWeather).length > 0;
  el.classList.toggle("small", known && !aptWeather[code]);
  el.classList.add("open");
  el.inert = false;
  uncover(ap, el);

  let runways = [], rep = null, entry = null;
  const draw = (newer) => {
    if (panelIdent !== ap.ident) return;                      // closed, or another airport was selected
    rep = newer;
    el.classList.toggle("small", Date.now() / 1000 - rep.obs_epoch > 86400);
    panelShown = { code, rep, draw };
    const star = $("#ap-panel .pn-head .star");
    if (star && entry) star.outerHTML = minStar(entry, rep, runways);
    $("#ap-panel .pn-body").innerHTML = panelWeather(rep, runways);
    setAptWeather(code, rep);
  };
  mtLatest(code, draw).then((first) => { if (!rep || first.obs_epoch > rep.obs_epoch) draw(first); }, (err) => {
    if (panelIdent !== ap.ident) return;
    if (err.noMetar) el.classList.add("small");
    $("#ap-panel .pn-body").innerHTML = `<p class="muted note">${esc(err.message)}</p>`;
  });
  const details = await getJson(`/api/airports/${encodeURIComponent(ap.ident)}`).catch(() => null);
  if (panelIdent !== ap.ident || !details) return;
  const a = details.airport, fir = a.fir_name || a.fir || "";
  const place = [a.municipality, a.country_name].filter(Boolean).join(", ");
  $("#ap-panel .pn-head").innerHTML = head(starButton(a), place, fir && !/\bFIR\b/i.test(fir) ? `${fir} FIR` : fir);
  runways = details.runways;
  entry = savedEntry(a);
  if (rep) draw(rep);
}

// map.js calls this every minute: the report gets older, and the server may have a newer one
function panelRefresh() {
  if (!panelShown) return;
  const { code, rep, draw } = panelShown, known = aptWeather[code];
  draw(rep);
  if (known && known[1] > rep.obs_epoch) mtFetch(code, true).then(({ data }) => { if (data.reports[0]) draw(data.reports[0]); }, () => { /* next time */ });
}

// Conditions, the wind on a compass with north at the top, and how old the report is
function panelWeather(rep, runways) {
  const w = rep.wind || {};
  const { end } = mtPickEnd(mtRunwayEnds(runways), rep);
  const min = (Date.now() / 1000 - rep.obs_epoch) / 60;
  return `
    <div class="pn-now${min >= MT_DOWN ? " down" : ""}">
      ${mtConditions(rep)}
      ${mtCompass(w, end, true)}
      <div class="pn-wind">${esc(mtWindText(w))}</div>
    </div>
    ${panelAge(rep, min)}`;
}

// The time of the METAR, next to a small clock. It stands out once the report is an hour and a half old
function panelAge(rep, min) {
  const hour = (rep.hour % 12) * 30 + rep.minute / 2, minute = rep.minute * 6;
  const clock = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 12V7.5" transform="rotate(${hour} 12 12)"/><path d="M12 12V5" transform="rotate(${minute} 12 12)"/></svg>`;
  const at = `${pad(rep.hour)}:${pad(rep.minute)}Z`;
  return min >= MT_OLD
    ? `<div class="pn-age old">${clock}<span><b>Old data</b> · last METAR ${esc(mtAge(rep))}</span></div>`
    : `<div class="pn-age">${clock}<span>${at} · ${esc(mtAge(rep))}</span></div>`;
}

// Forget what the panel was showing: an airport, a picked point or the areas at a place
function resetPanel() {
  clearPoint();
  clearAreas();
  panelIdent = null;
  panelShown = null;
}

function closePanel() {
  if (journeyOn) { setJourneyMode(false); return; }         // which comes back here
  resetPanel();
  const el = $("#ap-panel");
  if (el) { el.classList.remove("open"); el.inert = true; }
  markSelected();
}

// Highlight the marker of the airport in the panel. map.js calls this too, after drawing the markers
function markSelected() {
  document.querySelectorAll(".apt").forEach((m) => m.classList.toggle("selected", m.dataset.ident === panelIdent));
}

// Move the map if the panel would cover the selected airport (not on a phone, where the panel takes the full width)
function uncover(ap, el) {
  const x = bigMap.latLngToContainerPoint([ap.lat, ap.lon]).x, free = bigMap.getSize().x - el.offsetWidth - 60;
  if (free > 200 && x > free) bigMap.panBy([x - free, 0]);
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#ap-panel.open") && activeTab === "map") closePanel();
});
