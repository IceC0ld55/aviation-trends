// Map tab: the panel that slides in from the right when an airport is selected, with its current weather.
// Loaded after map.js, metar.js and saved.js, and before app.js. It only defines things.

let panelIdent = null;      // the airport in the panel, or null when it is closed

// The panel itself, made once and kept inside the map so that it also works in fullscreen
function panelElement() {
  let el = $("#ap-panel");
  if (el) return el;
  el = L.DomUtil.create("aside", "ap-panel", bigMap.getContainer());
  el.id = "ap-panel";
  el.setAttribute("aria-label", "Selected airport");
  el.inert = true;
  L.DomEvent.disableClickPropagation(el);
  L.DomEvent.disableScrollPropagation(el);
  el.addEventListener("click", (e) => { if (e.target.closest("[data-panel-close]")) closePanel(); });
  return el;
}

// ap: an airport marker's data. The details and the METAR follow as soon as they have been loaded
async function openPanel(ap) {
  const el = panelElement(), code = ap.icao || ap.ident;
  panelIdent = ap.ident;
  markSelected();
  const head = (star, place, fir) => `
    <div class="pn-top"><b class="pn-code">${esc(code)}</b>${ap.iata ? `<span class="muted">${esc(ap.iata)}</span>` : ""}${star}
      <button type="button" class="dialog-x" data-panel-close aria-label="Close">×</button></div>
    <div class="pn-name">${esc(ap.name)}</div>
    <div class="muted">${esc(place)}</div>
    <div class="muted">${esc(fir)}</div>`;
  const draw = (top, weather) => {
    el.innerHTML = `${top}<div class="pn-wx">${weather}</div>
      <button type="button" class="link-btn" data-open-airport="${esc(code)}">Open airport</button>`;
  };
  const loading = `<p class="muted note">Loading…</p>`;
  draw(head("", ap.city || "", ""), loading);
  el.classList.add("open");
  el.inert = false;
  uncover(ap, el);

  // The weather service can be slow, so the airport's details are shown without waiting for it
  let newer = null, drawn = null;                             // newer: the report that replaces an outdated one
  const weather = mtLatest(code, (rep) => { newer = rep; if (drawn) drawn(); }).then((rep) => ({ rep }), (err) => ({ err }));
  const details = await getJson(`/api/airports/${encodeURIComponent(ap.ident)}`).catch(() => null);
  if (panelIdent !== ap.ident) return;                        // closed, or another airport was selected
  if (details) {
    const a = details.airport, fir = a.fir_name || a.fir || "";
    const place = [a.municipality, a.country_name].filter(Boolean).join(", ");
    draw(head(starButton(a), place, fir && !/\bFIR\b/i.test(fir) ? `${fir} FIR` : fir), loading);
  }
  const { rep, err } = await weather;
  if (panelIdent !== ap.ident) return;
  // Only this part changes: the star may have been clicked in the meantime
  drawn = () => {
    if (panelIdent !== ap.ident) return;
    $("#ap-panel .pn-wx").innerHTML = rep ? panelWeather(code, newer || rep, details ? details.runways : []) : `<p class="muted note">${esc(err.message)}</p>`;
  };
  drawn();
}

// Conditions, the wind on a compass with north at the top, and the original METAR
function panelWeather(code, rep, runways) {
  const w = rep.wind || {};
  const { end } = mtPickEnd(mtRunwayEnds(runways), rep);
  return `
    ${mtConditions(rep)}
    ${mtCompass(w, end, true)}
    <div class="pn-wind">${esc(mtWindText(w))}</div>
    <button type="button" class="pn-more" data-open-airport="${esc(code)}" data-open-tab="metar">See full METAR &amp; TAF <span aria-hidden="true">›</span></button>
    <div class="pn-raw"><code>${esc(rep.raw)}</code><span class="muted">${esc(mtAge(rep))}</span></div>`;
}

function closePanel() {
  panelIdent = null;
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
  if (e.key === "Escape" && panelIdent && activeTab === "map") closePanel();
});
