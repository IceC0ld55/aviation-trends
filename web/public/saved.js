// Saved airports: the star next to an airport's name, and the Saved page. Kept in this browser, like the settings.
// Loaded after taf.js and before app.js. It only defines things; helpers from app.js are used inside functions.

const SAVED_KEY = "aviation.saved.v1";
let savedAirports = loadStored(SAVED_KEY, []);      // [{ident, code, iata, name, place}], in the order they were saved
if (!Array.isArray(savedAirports)) savedAirports = [];

const isSaved = (ident) => savedAirports.some((s) => s.ident === ident);

// ---------- The star ----------
const STAR_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2.8l2.8 6 6.5.8-4.8 4.5 1.3 6.5L12 17.4l-5.8 3.2 1.3-6.5L2.7 9.6l6.5-.8z"/></svg>';
const starIcon = (on) => sketch(on ? "icons/starred" : "icons/star", STAR_ICON);

// a: an airport from the API, or an entry of savedAirports
function starButton(a) {
  const entry = a.code ? a : {
    ident: a.ident, code: a.icao_code || a.ident, iata: a.iata_code, name: a.name,
    place: [a.municipality, a.country_name].filter(Boolean).join(", "),
  };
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
  if (activeTab === "saved") renderSaved();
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

// ---------- The Saved page ----------
// There are NOTAMs for UK aerodromes only. The place ends with the country, see starButton()
const savedNotam = (s) => (/^EG[A-Z]{2}$/.test(s.code) && s.place.endsWith("United Kingdom")
  ? `<button type="button" class="rtab" data-nf-open="${esc(s.code)}">NOTAM</button>` : "");

let savedSeq = 0;      // stops an older round of loading when the page is drawn again

// One card for each airport, with its current weather. app.js calls this when the tab is opened
async function renderSaved() {
  const my = ++savedSeq, root = $("#saved-root");
  if (!savedAirports.length) {
    root.innerHTML = `<div class="card"><p class="soon">No saved airports yet. Use the star next to an airport's name to add it here.</p></div>`;
    return;
  }
  const link = (s, tab, text) => `<button type="button" class="rtab" data-open-airport="${esc(s.code)}" data-open-tab="${tab}">${text}</button>`;
  root.innerHTML = `<div class="saved-grid">${savedAirports.map((s) => `
    <div class="card saved-card">
      <div class="pn-top"><b class="pn-code">${esc(s.code)}</b>${s.iata ? `<span class="muted">${esc(s.iata)}</span>` : ""}${starButton(s)}</div>
      <div><div class="pn-name">${esc(s.name)}</div><div class="muted">${esc(s.place)}</div></div>
      <div class="saved-wx"><p class="muted note">Loading METAR…</p></div>
      <div class="rtab-group">${link(s, "airport", "Airport")}${link(s, "metar", "METAR")}${link(s, "taf", "TAF")}${savedNotam(s)}</div>
    </div>`).join("")}</div>`;
  const boxes = [...root.querySelectorAll(".saved-wx")];
  for (const [i, s] of savedAirports.entries()) {      // one after the other, to go easy on the weather service
    const runways = minAny() ? (await tfAirport(s.code).catch(() => null))?.runways : null;      // for the crosswind
    const show = (rep) => `${mtConditions(rep)}${minSign(rep, runways)}<p class="muted note">METAR ${esc(mtAge(rep))}</p>`;
    const html = await mtLatest(s.code, (rep) => { if (my === savedSeq) boxes[i].innerHTML = show(rep); })
      .then(show, (err) => `<p class="muted note">${esc(err.message)}</p>`);
    if (my !== savedSeq) return;
    boxes[i].innerHTML = html;
  }
}
