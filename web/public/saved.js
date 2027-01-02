// Saved airports: the star next to an airport's name, which fills the dashboard. Kept in this browser, like the settings.
// Loaded after taf.js and before app.js. It only defines things; helpers from app.js are used inside functions.

const SAVED_KEY = "aviation.saved.v1";
let savedAirports = loadStored(SAVED_KEY, []);      // [{ident, code, iata, name, place}], in the order they were saved
if (!Array.isArray(savedAirports)) savedAirports = [];

const isSaved = (ident) => savedAirports.some((s) => s.ident === ident);

// ---------- The star ----------
const STAR_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2.8l2.8 6 6.5.8-4.8 4.5 1.3 6.5L12 17.4l-5.8 3.2 1.3-6.5L2.7 9.6l6.5-.8z"/></svg>';
const starIcon = (on) => sketch(on ? "icons/starred" : "icons/star", STAR_ICON);

// What is kept of an airport from the API
const savedEntry = (a) => ({
  ident: a.ident, code: a.icao_code || a.ident, iata: a.iata_code, name: a.name,
  place: [a.municipality, a.country_name].filter(Boolean).join(", "),
});

// a: an airport from the API, or an entry of savedAirports
function starButton(a) {
  const entry = a.code ? a : savedEntry(a);
  const on = isSaved(entry.ident), label = on ? "Remove from saved airports" : "Save this airport";
  return `<button type="button" class="star" data-star="${esc(JSON.stringify(entry))}" aria-pressed="${on}" title="${label}" aria-label="${label}">${starIcon(on)}</button>`;
}

// Save or remove an airport, and update every star that is on screen for it
function toggleSaved(entry) {
  savedAirports = isSaved(entry.ident) ? savedAirports.filter((s) => s.ident !== entry.ident) : [...savedAirports, entry];
  saveStored(SAVED_KEY, savedAirports);
  reportSaved();
  document.querySelectorAll("[data-star]").forEach((btn) => {
    const own = JSON.parse(btn.dataset.star);
    if (own.ident === entry.ident) btn.outerHTML = starButton(own);
  });
  if (activeTab === "dashboard") renderDashboard();
  if (activeTab === "map" && panelShown) panelShown.draw(panelShown.rep);      // its star can show the minimums
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-star]");
  if (btn) toggleSaved(JSON.parse(btn.dataset.star));
});

// Tell the server which airports to download the weather for in advance: once per visit, and after every change
function reportSaved() {
  if (!savedAirports.length) return;
  fetch("/api/saved", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes: savedAirports.map((s) => s.code) }) })
    .catch(() => { /* offline: next visit */ });
}
