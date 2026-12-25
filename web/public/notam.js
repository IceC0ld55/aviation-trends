// UK NOTAMs: a pop-up opened from the METAR tab and from the Saved page. The data is the bulletin that NATS publishes, refreshed every 3 hours.
// Loaded after metar.js and before app.js. Helpers from both ($, esc, current, pad, ...) are used inside functions.

const NF_SEV = {
  closed: { label: "Closed", color: "#e04a4a" },
  unserviceable: { label: "Unserviceable", color: "#e08a1a" },
  limited: { label: "Limited", color: "#c9a300" },
  activity: { label: "Activity", color: "#9b6bd8" },
  work: { label: "Work", color: "#2f7de1" },
  info: { label: "Information", color: "#6c7a89" },
};
const NF_ABBR = {
  ACFT: "aircraft", ACT: "active", AD: "aerodrome", AGL: "above ground level", AIP: "aeronautical information publication",
  AMSL: "above mean sea level", APCH: "approach", APN: "apron", ARR: "arrival", ATC: "air traffic control",
  ATIS: "automatic terminal information service", AVBL: "available", BRG: "bearing", BTN: "between", CLSD: "closed",
  CTN: "caution", CTR: "control zone", DEP: "departure", DISPL: "displaced", DLY: "daily", DME: "distance measuring equipment",
  EXC: "except", FIR: "flight information region", FL: "flight level", FREQ: "frequency", FT: "feet", GND: "ground",
  GP: "glide path", H24: "24 hours", HJ: "sunrise to sunset", HN: "sunset to sunrise", ILS: "instrument landing system",
  INFO: "information", KM: "kilometres", LDG: "landing", LGT: "light", LGTD: "lighted", LOC: "localizer",
  MAINT: "maintenance", MNM: "minimum", MSL: "mean sea level", NDB: "non-directional beacon", NM: "nautical miles",
  OBST: "obstacle", OPS: "operations", PAPI: "precision approach path indicator", PERM: "permanent", PPR: "prior permission required",
  PROC: "procedure", PSN: "position", RDL: "radial", REF: "reference", RMK: "remark", RNAV: "area navigation",
  RSC: "runway surface condition", RVR: "runway visual range", RWY: "runway", SFC: "surface", SID: "standard instrument departure",
  SR: "sunrise", SS: "sunset", STAR: "standard arrival route", SUP: "supplement", TEMPO: "temporary", THR: "threshold",
  TIL: "until", TKOF: "take-off", TMA: "terminal control area", TRA: "temporary reserved area", TSA: "temporary segregated area",
  TWR: "tower", TWY: "taxiway", "U/S": "unserviceable", UNL: "unlimited", UTC: "universal time", VFR: "visual flight rules",
  VIS: "visibility", VOR: "VHF omnidirectional range", WEF: "with effect from", WI: "within", WIP: "work in progress",
};

let nfIcao = "";                 // the aerodrome in the pop-up
let nfData = null;               // the last /api/notams response
let nfView = "notams";           // "notams" (the aerodrome) or "nearby" (airspace warnings)

// The current time in seconds, and a time as text
const nfNow = () => Date.now() / 1000;
function nfT(sec) {
  const d = new Date(sec * 1000);
  return `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z`;
}
// A duration as text
function nfDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${pad(m % 60)} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
function nfAbbr(text) {                    // abbreviations get a hover explanation; the text itself is not changed
  return String(text || "").split(/(\b[A-Z][A-Z\/]{1,6}\b)/g)
    .map((part, i) => (i % 2 && NF_ABBR[part] ? `<abbr title="${esc(NF_ABBR[part])}">${esc(part)}</abbr>` : esc(part))).join("");
}
// There are NOTAMs for UK aerodromes only
const nfAvailable = () => !!current && current.airport.iso_country === "GB" && /^EG[A-Z]{2}$/.test(currentIcao());
const nfButton = () => (nfAvailable()
  ? `<button type="button" class="mt-atis nf-open" data-nf-open="${esc(currentIcao())}"><span>NOTAM</span><b>View</b></button>` : "");

// The period of a NOTAM and where we are in it
function nfWhen(n) {
  const now = nfNow();
  const end = n.permanent ? "permanent" : n.to ? `${nfT(n.to)}${n.estimated ? " (estimated)" : ""}` : "no end given";
  const upcoming = n.from && now < n.from;
  const status = upcoming ? `Starts in ${nfDur((n.from - now) * 1000)}`
    : n.to ? `Ends in ${nfDur((n.to - now) * 1000)}` : "In force";
  return { upcoming, status, period: `${n.from ? nfT(n.from) : "—"} – ${end}` };
}

// One NOTAM
function nfCard(n) {
  const sev = NF_SEV[n.severity];
  const when = nfWhen(n);
  const limits = [n.lower, n.upper].filter(Boolean).join(" to ");
  const facts = [when.period, n.schedule && `Active ${n.schedule}`, limits].filter(Boolean);
  return `
    <article class="nf-card" style="--sev:${sev.color}">
      <div class="nf-head">
        <span class="nf-sev">${esc(sev.label)}</span><b>${esc(n.title)}</b>
        <span class="nf-st${when.upcoming ? " upcoming" : ""}">${esc(when.status)}</span>
      </div>
      <div class="nf-text">${nfAbbr(n.text)}</div>
      <div class="nf-foot"><span>${facts.map(esc).join(" · ")}</span><span class="nf-id">${esc(n.id)}</span></div>
    </article>`;
}

// The pop-up. message: {text, error} to show instead of the list
function nfRender(message) {
  const box = $("#notam-dialog");
  let body = `<p class="${message && message.error ? "error" : "soon"}">${esc(message ? message.text : "")}</p>`;
  if (!message) {
    const d = nfData;
    const list = d[nfView];
    const tab = (view, label) => `<button type="button" class="${nfView === view ? "active" : ""}" data-nf-view="${view}">${label} (${d[view].length})</button>`;
    const none = nfView === "nearby" ? `No airspace warnings within ${d.near_nm} NM.`
      : d.covered ? "No NOTAMs for this airport in the current bulletin." : "This airport is not in the NATS bulletin. That does not mean it has no NOTAMs.";
    const snowtam = nfView === "notams" && d.snowtam.length
      ? `<div class="nf-card"><b>Runway surface report (SNOWTAM)</b><div class="nf-text nf-id">${d.snowtam.map(esc).join("\n")}</div></div>` : "";
    body = `
      <div class="tf-seg">${tab("notams", "Airport")}${tab("nearby", "Nearby airspace")}</div>
      ${d.stale ? `<p class="error note">The bulletin could not be refreshed. This one is out of date.</p>` : ""}
      <div class="nf-list">${snowtam}${list.length ? list.map(nfCard).join("") : `<p class="soon">${none}</p>`}</div>
      <p class="muted note">Source: <a href="https://nats-uk.ead-it.com/" target="_blank" rel="noopener">NATS AIS</a>, issued ${esc(nfT(Date.parse(d.issued) / 1000))}. Nearby means within ${d.near_nm} NM. En-route and FIR-wide NOTAMs are not listed. Always get an official briefing before flying.</p>`;
  }
  box.innerHTML = `
    <div class="tf-pop-card">
      <div class="card-head"><b>${esc(nfIcao)} · NOTAMs</b><button type="button" class="dialog-x" data-nf-close aria-label="Close">&times;</button></div>
      ${body}
    </div>`;
}

// Open the pop-up and load the NOTAMs of an airport
async function nfOpen(icao) {
  const box = $("#notam-dialog");
  nfIcao = icao;
  nfView = "notams";
  nfRender({ text: "Loading NOTAMs…" });
  box.showModal();
  let message, data;
  try {
    data = await getJson(`/api/notams/${encodeURIComponent(icao)}`);
  } catch (e) {
    message = { error: true, text: `Could not load the NOTAMs: ${e.message}` };
  }
  if (!box.open || icao !== nfIcao) return;      // closed, or opened for another airport
  nfData = data;
  nfRender(message);
}

document.addEventListener("click", (e) => {
  const open = e.target.closest("[data-nf-open]");
  if (open) { nfOpen(open.dataset.nfOpen); return; }
  const view = e.target.closest("[data-nf-view]");
  if (view) { nfView = view.dataset.nfView; nfRender(); return; }
  if (e.target.closest("[data-nf-close]") || e.target.id === "notam-dialog") $("#notam-dialog").close();      // the dialog itself: its backdrop
});
