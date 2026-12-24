// NOTAMs tab: decoded NOTAMs, SIGMETs and AIRMETs.
// Loaded after metar.js and taf.js, before app.js. It uses helpers from metar.js (mt*) and app.js ($, esc, current, dms, ...)
// only when its functions run, which is always after all the files have loaded.

const NF_NEAR_KM = 500;
const NF_TTL = { notam: 600000, sigmet: 300000, airmet: 300000 };
const nfCache = { notam: {}, sigmet: {}, airmet: {} };

const NF_SEV = {
  closed: { label: "Closed", color: "#e04a4a" },
  unserviceable: { label: "Unserviceable", color: "#e08a1a" },
  limited: { label: "Limited", color: "#c9a300" },
  activity: { label: "Activity", color: "#9b6bd8" },
  work: { label: "Work", color: "#2f7de1" },
  info: { label: "Information", color: "#6c7a89" },
};
const NF_HAZ = {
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

function nfBlank(icao, view) {
  return {
    icao, view,
    notam: { status: "idle", data: null, error: null, sev: "all", when: "current", shown: 30, msg: "" },
    sigmet: { status: "idle", data: null, error: null, all: false, range: 600 },
    airmet: { status: "idle", data: null, error: null, range: 600 },
  };
}
let notamState = nfBlank(null, "notams");

// ---------- helpers ----------
const nfKind = (view) => (view === "notams" ? "notam" : view);
const nfNow = () => Date.now() / 1000;
const nfPad = (n) => String(n).padStart(2, "0");
const nfE = (v) => (v == null || v === "" ? "" : esc(v));

function nfT(sec) {
  const d = new Date(sec * 1000);
  return `${nfPad(d.getUTCDate())} ${MT_MONTHS[d.getUTCMonth()]} ${nfPad(d.getUTCHours())}:${nfPad(d.getUTCMinutes())}Z`;
}
function nfTL(sec) {                       // UTC time with the airport's local time beside it
  const tz = mtTz();
  return tz ? `${nfT(sec)} (${mtClockStr(sec * 1000, tz.name)} local)` : nfT(sec);
}
function nfDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${nfPad(m % 60)} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
function nfAge(sec) {
  const m = Math.round((nfNow() - sec) / 60);
  return m < 1 ? "just now" : `${nfDur(m * 60000)} ago`;
}
function nfStatus(x, now) {
  if (x.from && now < x.from) return "upcoming";
  if (x.to && !x.permanent && now >= x.to) return "expired";
  return "active";
}
function nfAbbr(text) {                    // abbreviations get a hover explanation; the text itself is not changed
  return String(text || "").split(/(\b[A-Z][A-Z\/]{1,6}\b)/g)
    .map((part, i) => (i % 2 && NF_ABBR[part] ? `<abbr title="${esc(NF_ABBR[part])}">${esc(part)}</abbr>` : esc(part))).join("");
}
function nfAlt(ft, top) {
  if (ft == null || ft === "") return top ? "unlimited" : "surface";
  const n = Number(ft);
  if (!Number.isFinite(n)) return String(ft);
  if (n <= 0) return "surface";
  return n >= 18000 ? `FL${mtPad(Math.round(n / 100), 3)}` : `${mtNum(Math.round(n))} ft`;
}
function nfDir(d) {
  if (d == null || d === "") return "";
  return typeof d === "number" ? `${mtPad(d, 3)}°` : String(d);
}

// ---------- NOTAM cards ----------
function nfTimeline(n, now) {
  if (!n.from) return "";
  const to = n.permanent ? null : n.to;
  const lo = Math.min(n.from, now);
  const hi = Math.max(to || Math.max(now, n.from) + 14 * 86400, now);
  const span = hi - lo || 1;
  const pct = (t) => Math.max(0, Math.min(100, ((t - lo) / span) * 100));
  const s = pct(n.from), e = to ? pct(to) : 100;
  const endTxt = n.permanent ? "permanent" : to ? `${n.estimated ? "~" : ""}${nfT(to)}` : "no end given";
  return `<div class="nf-tl">
    <div class="nf-track"><div class="nf-bar ${n.st}${n.permanent ? " perm" : ""}" style="left:${s.toFixed(1)}%;width:${Math.max(e - s, 1).toFixed(1)}%"></div><div class="nf-now" style="left:${pct(now).toFixed(1)}%" title="now"></div></div>
    <div class="nf-tl-l"><span>${esc(nfT(n.from))}</span><span>${esc(endTxt)}</span></div></div>`;
}

function nfNotamCard(n, now) {
  const sev = NF_SEV[n.severity] || NF_SEV.info;
  let stTxt;
  if (n.st === "upcoming") stTxt = `Starts in ${nfDur((n.from - now) * 1000)}`;
  else if (n.st === "expired") stTxt = n.to ? `Expired ${nfDur((now - n.to) * 1000)} ago` : "Expired";
  else if (n.permanent) stTxt = "In force · permanent";
  else if (n.to) stTxt = `${n.estimated ? "Estimated end" : "Ends"} in ${nfDur((n.to - now) * 1000)}`;
  else stTxt = "In force";
  const typeChip = n.type === "REPLACE" ? `Replaces ${esc(n.replaces || "an earlier NOTAM")}`
    : n.type === "CANCEL" ? `Cancels ${esc(n.replaces || "an earlier NOTAM")}` : n.type === "NEW" ? "New" : "";
  const meta = [];
  const add = (k, v) => { if (v) meta.push(`<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`); };
  add("Location", nfE(n.location));
  add("FIR", nfE(n.fir));
  add("Subject", n.qcode ? `${nfE(n.group_label)} · ${esc(n.qcode)}` : nfE(n.group_label));
  add("Applies to", nfE([n.traffic, n.scope].filter(Boolean).join(" · ")));
  add("Purpose", nfE(n.purpose));
  if (n.lower_fl != null && n.upper_fl != null) {
    add("Levels", n.lower_fl === 0 && n.upper_fl >= 999 ? "Surface to unlimited" : `FL${mtPad(n.lower_fl, 3)} to FL${mtPad(n.upper_fl, 3)}`);
  }
  if (n.lat != null && n.lon != null) {
    add("Area", n.radius_nm >= 999 ? "Whole FIR" : `${esc(dms(n.lat, "N", "S"))} ${esc(dms(n.lon, "E", "W"))}${n.radius_nm ? `, radius ${n.radius_nm} NM` : ""}`);
  }
  add("Schedule", nfE(n.schedule));
  add("Limits (F/G)", nfE([n.lower_text, n.upper_text].filter(Boolean).join(" to ")));
  const pub = n.published ? `Published ${esc(nfTL(n.published))}` : "Publication time not given";
  const age = n.published ? `Age ${esc(nfAge(n.published))}` : "";
  return `
    <div class="nf-card" style="--sev:${sev.color}">
      <div class="nf-head">
        <span class="nf-sev" style="background:${sev.color}">${esc(sev.label)}</span>
        <b class="nf-title">${esc(n.title)}</b>
        <span class="nf-id">${esc(n.id || "")}</span>
        ${typeChip ? `<span class="nf-type">${typeChip}</span>` : ""}
        <span class="nf-st ${n.st}">${esc(stTxt)}</span>
      </div>
      <div class="nf-text">${n.text ? nfAbbr(n.text) : "<span class='muted'>(no text)</span>"}</div>
      ${nfTimeline(n, now)}
      ${meta.length ? `<dl class="nf-meta">${meta.join("")}</dl>` : ""}
      <div class="nf-foot"><span>${pub}</span>${age ? `<span>${age}</span>` : ""}</div>
      <details class="nf-raw"><summary>Original NOTAM</summary><pre>${esc(n.raw || "")}</pre></details>
    </div>`;
}

function nfKeyCard(s) {
  return `
    <div class="card">
      <h2>NOTAM data needs a free key</h2>
      <p>NOTAMs come from the ICAO API Data Service, which relays the FAA's feed and needs a free API key: <b>100 free calls</b>, then paid booster packs. Each airport you open uses one call, and results are kept for 3 hours.</p>
      <p><a href="https://applications.icao.int/dataservices" target="_blank" rel="noopener">Request a key at the ICAO API Data Service</a>, then paste it below. It is stored on your server only (data/icao_api_key.txt) and is never sent to the browser.</p>
      <form id="nf-keyform" class="nf-keyform" autocomplete="off">
        <input id="nf-key" type="password" placeholder="ICAO API key" autocomplete="off" spellcheck="false">
        <button type="submit" class="tf-pastbtn">Save key</button>
      </form>
      ${s.msg ? `<p class="error note">${esc(s.msg)}</p>` : ""}
    </div>`;
}

function nfNotamBody(a) {
  const s = notamState.notam;
  const icao = notamState.icao || a.ident;
  if (s.status === "nokey") return nfKeyCard(s);
  if (s.status === "unavailable") return `<div class="card"><p>This airport has no four-letter ICAO code, so no NOTAMs can be looked up for it.</p></div>`;
  if (s.status === "error") {
    return `<div class="card"><p class="error">${esc(s.error)}</p><button type="button" class="link-btn" data-nf-retry="1">Try again</button></div>`
      + (/key|quota|refused/i.test(s.error || "") ? nfKeyCard(s) : "");
  }
  if (s.status !== "ok" || !s.data) return `<div class="card"><p class="soon">Loading NOTAMs…</p></div>`;
  const d = s.data;
  const now = nfNow();
  const checked = d.fetched_at ? Date.parse(d.fetched_at) / 1000 : null;
  if (!d.notams || !d.notams.length) {
    return `<div class="card nf-none"><p><b>No NOTAMs are published for ${esc(icao)}.</b></p>
      <p class="muted">${checked ? `Checked ${esc(nfTL(checked))} (${esc(nfAge(checked))}).` : ""} FIR-level NOTAMs (airspace restrictions and warnings) are not included.</p></div>`;
  }
  const all = d.notams.map((n) => ({ ...n, st: nfStatus(n, now) }));
  const byWhen = all.filter((n) => s.when === "all" || (s.when === "current" ? n.st !== "expired" : n.st === s.when));
  const sevCounts = {};
  byWhen.forEach((n) => { sevCounts[n.severity] = (sevCounts[n.severity] || 0) + 1; });
  const list = byWhen
    .filter((n) => s.sev === "all" || n.severity === s.sev)
    .sort((p, q) => Object.keys(NF_SEV).indexOf(p.severity) - Object.keys(NF_SEV).indexOf(q.severity) || (p.from || 0) - (q.from || 0));
  const cur = all.filter((n) => n.st !== "expired").length;
  const whenBtn = (k, label, count) => `<button type="button" class="${s.when === k ? "active" : ""}" data-nf-when="${k}">${label} ${count}</button>`;
  const chips = Object.keys(NF_SEV).filter((k) => sevCounts[k])
    .map((k) => `<button type="button" class="nf-chip${s.sev === k ? " active" : ""}" style="--c:${NF_SEV[k].color}" data-nf-sev="${k}">${esc(NF_SEV[k].label)} <b>${sevCounts[k]}</b></button>`).join("");
  const shown = list.slice(0, s.shown);
  return `
    <div class="nf-filters">
      <div class="tf-seg">${whenBtn("current", "Current", cur)}${whenBtn("expired", "Expired", all.length - cur)}${whenBtn("all", "All", all.length)}</div>
      <div class="nf-chips"><button type="button" class="nf-chip${s.sev === "all" ? " active" : ""}" data-nf-sev="all">All <b>${byWhen.length}</b></button>${chips}</div>
    </div>
    ${shown.length ? `<div class="nf-list">${shown.map((n) => nfNotamCard(n, now)).join("")}</div>` : `<div class="card"><p class="muted">No NOTAMs match this filter.</p></div>`}
    ${list.length > shown.length ? `<button type="button" class="tf-pastbtn" data-nf-more="1">Show more (${list.length - shown.length} left)</button>` : ""}`;
}

// ---------- SIGMET and AIRMET ----------
function nfMiniMap(items, a, rangeKm) {
  const S = 360, c = S / 2, R = c - 14, k = R / rangeKm;
  const lat0 = a.latitude_deg, lon0 = a.longitude_deg;
  const kx = 111.32 * Math.cos((lat0 * Math.PI) / 180), ky = 110.54;
  const proj = (la, lo) => [c + (((lo - lon0 + 540) % 360) - 180) * kx * k, c - (la - lat0) * ky * k];
  let s = `<svg viewBox="0 0 ${S} ${S}" class="nf-map" role="img" aria-label="Hazard areas around the airport"><rect width="${S}" height="${S}" class="nf-map-bg"/>`;
  [1 / 3, 2 / 3, 1].forEach((f) => {
    s += `<circle cx="${c}" cy="${c}" r="${(R * f).toFixed(1)}" class="nf-ring"/><text x="${c + 4}" y="${(c - R * f + 11).toFixed(1)}" class="nf-ringl">${Math.round(rangeKm * f)} km</text>`;
  });
  s += `<line x1="${c}" y1="${c - R}" x2="${c}" y2="${c + R}" class="nf-axis"/><line x1="${c - R}" y1="${c}" x2="${c + R}" y2="${c}" class="nf-axis"/><text x="${c}" y="10" class="nf-n" text-anchor="middle">N</text>`;
  items.forEach((i) => {
    if (!i.coords || !i.coords.length) return;
    const col = (NF_HAZ[i.hazard] || NF_HAZ.OTHER).color;
    const pts = i.coords.map(([la, lo]) => proj(la, lo).map((v) => v.toFixed(1)).join(",")).join(" ");
    const tip = `<title>${esc(i.id)} · ${esc((NF_HAZ[i.hazard] || NF_HAZ.OTHER).label)}</title>`;
    s += i.coords.length >= 3
      ? `<polygon points="${pts}" fill="${col}" fill-opacity="0.22" stroke="${col}" stroke-width="1.6">${tip}</polygon>`
      : `<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2.6">${tip}</polyline>`;
  });
  return s + `<circle cx="${c}" cy="${c}" r="4.5" class="nf-apt"/><text x="${c + 8}" y="${c + 4}" class="nf-aptl">${esc(notamState.icao || a.ident)}</text></svg>`;
}

function nfBand(base, top) {
  const max = 50000;
  const lo = base != null && Number.isFinite(Number(base)) ? Math.max(0, Number(base)) : 0;
  const hi = top != null && Number.isFinite(Number(top)) ? Number(top) : max;
  const l = Math.min(98, (lo / max) * 100);
  const w = Math.max(2, Math.min(100 - l, ((hi - lo) / max) * 100));
  return `<div class="nf-band" title="Base to top, 0 to 50,000 ft"><div style="left:${l.toFixed(1)}%;width:${w.toFixed(1)}%"></div></div>`;
}

function nfAlertCard(i, now, a) {
  const hz = NF_HAZ[i.hazard] || NF_HAZ.OTHER;
  const st = nfStatus(i, now);
  const stTxt = st === "upcoming" ? `Starts in ${nfDur((i.from - now) * 1000)}` : st === "expired" ? "Expired" : i.to ? `Ends in ${nfDur((i.to - now) * 1000)}` : "In force";
  const me = notamState.icao || a.ident;
  const where = i.inside ? "Inside this area" : i.distance_km != null ? `${Math.round(i.distance_km)} km ${i.direction || ""} of ${me}`.replace(/\s+/g, " ") : "Position not given";
  const levels = i.kind === "sigmet"
    ? `${nfAlt(i.base_ft, false)} to ${nfAlt(i.top_ft, true)}`
    : [i.base_ft, i.top_ft].some((v) => v != null && v !== "") ? `${nfE(i.base_ft) || "surface"} to ${nfE(i.top_ft) || "unlimited"} (as published)` : "";
  const move = i.spd ? `Moving ${nfDir(i.dir) || "—"} at ${i.spd} kt` : "";
  const meta = [];
  const add = (k, v) => { if (v) meta.push(`<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`); };
  add("Where", esc(where));
  add("Levels", levels && i.kind === "sigmet" ? esc(levels) : levels);
  add("Movement", esc(move));
  add("Caused by", nfE(i.due_to));
  add("Issued by", nfE(i.issuer));
  const from = i.from ? `Valid ${esc(nfTL(i.from))}` : "";
  const to = i.to ? ` to ${esc(nfT(i.to))}` : "";
  const issued = i.issued ? `Issued ${esc(nfTL(i.issued))} (${esc(nfAge(i.issued))})` : i.from ? `Valid since ${esc(nfAge(i.from).replace(" ago", ""))}` : "";
  return `
    <div class="nf-card" style="--sev:${hz.color}">
      <div class="nf-head">
        <span class="nf-haz" style="background:${hz.color}">${esc(hz.code)}</span>
        <b class="nf-title">${esc(hz.label)}${i.qualifier ? ` · ${esc(i.qualifier)}` : ""}</b>
        <span class="nf-id">${esc(i.id)}${i.fir_name ? ` · ${esc(i.fir_name)}` : ""}</span>
        <span class="nf-st ${st}">${esc(stTxt)}</span>
      </div>
      ${i.kind === "sigmet" ? nfBand(i.base_ft, i.top_ft) : ""}
      <dl class="nf-meta">${meta.join("")}</dl>
      <div class="nf-foot"><span>${from}${to}</span>${issued ? `<span>${issued}</span>` : ""}</div>
      ${i.raw ? `<details class="nf-raw"><summary>Original text</summary><pre>${esc(i.raw)}</pre></details>` : ""}
    </div>`;
}

function nfAlertBody(kind, a) {
  const s = notamState[kind];
  const label = kind === "sigmet" ? "SIGMET" : "AIRMET";
  const me = notamState.icao || a.ident;
  if (s.status === "unavailable") return `<div class="card"><p>This airport has no coordinates in the data, so ${label}s cannot be matched to it.</p></div>`;
  if (s.status === "error") return `<div class="card"><p class="error">${esc(s.error)}</p><button type="button" class="link-btn" data-nf-retry="1">Try again</button></div>`;
  if (s.status !== "ok" || !s.data) return `<div class="card"><p class="soon">Loading ${label}s…</p></div>`;
  const d = s.data;
  const now = nfNow();
  const live = (d.items || []).filter((i) => !(i.to && now >= i.to));
  const relevant = live.filter((i) => i.inside || (i.distance_km != null && i.distance_km <= NF_NEAR_KM));
  const errs = d.errors && d.errors.length ? `<p class="muted note">Some data could not be loaded: ${esc(d.errors.join("; "))}</p>` : "";

  if (kind === "airmet" && !d.coverage) {
    return `<div class="card nf-none"><p><b>No AIRMET data for this region.</b></p>
      <p class="muted">The Aviation Weather Center publishes AIRMETs for the United States only (G-AIRMETs for the contiguous US, plus Alaska). ${live.length} are active there now. Outside the US, low-level warnings are usually given in GAMET or in national forecasts, which this site does not have a source for yet.</p>${errs}</div>`;
  }
  const show = kind === "sigmet" && s.all ? live : relevant;
  const inside = show.filter((i) => i.inside).length;
  const toggle = kind === "sigmet"
    ? `<label class="nf-toggle"><input type="checkbox" data-nf-all="1"${s.all ? " checked" : ""}> Show all ${live.length} active SIGMETs worldwide</label>` : "";
  const ranges = [300, 600, 1200, 2500].map((r) => `<button type="button" class="${s.range === r ? "active" : ""}" data-nf-range="${r}">±${r} km</button>`).join("");
  const present = [...new Set(show.map((i) => i.hazard))];
  const legend = present.map((h) => `<span class="mt-leg"><i style="background:${(NF_HAZ[h] || NF_HAZ.OTHER).color}"></i>${esc((NF_HAZ[h] || NF_HAZ.OTHER).label)}</span>`).join("");
  const summary = `<b>${live.length} active ${label}${live.length === 1 ? "" : "s"}</b> · ${inside} affect${inside === 1 ? "s" : ""} ${esc(me)} · ${relevant.length - inside} more within ${NF_NEAR_KM} km`;
  if (!show.length) {
    return `<div class="card nf-none"><p><b>No active ${label}s affect or lie within ${NF_NEAR_KM} km of ${esc(me)}.</b></p>
      <p class="muted">${live.length} ${label}${live.length === 1 ? " is" : "s are"} active ${kind === "airmet" ? "in the US" : "worldwide"}.</p>${toggle}${errs}</div>`;
  }
  return `
    <div class="nf-mapwrap">
      <div class="card nf-mapcard">
        <div class="tf-seg">${ranges}</div>
        ${nfMiniMap(show, a, s.range)}
        <div class="mt-legend">${legend}</div>
      </div>
      <div class="nf-side"><p class="nf-sum">${summary}</p>${toggle}${errs}
        <p class="muted note">Areas are drawn flat around ${esc(me)}, with no coastlines. Hover an area for its name. Heights are feet as published.</p></div>
    </div>
    <div class="nf-list">${show.map((i) => nfAlertCard(i, now, a)).join("")}</div>`;
}

// ---------- page ----------
function nfHeader(a) {
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="sep">|</span><span class="code">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  const kind = nfKind(notamState.view);
  const s = notamState[kind];
  let right = "";
  if (s.status === "ok" && s.data && s.data.fetched_at) {
    const at = Date.parse(s.data.fetched_at) / 1000;
    const calls = kind === "notam" && s.data.calls_used != null
      ? ` · <span title="Calls made by this server. The free quota is 100.">${s.data.calls_used} API calls used</span>` : "";
    right = `<div class="mt-obs"><span class="mt-age">${kind === "notam" ? "Checked" : "Updated"} ${esc(nfAge(at))}${calls}</span>
      <button type="button" class="tf-pastbtn" data-nf-refresh="1" title="${kind === "notam" ? "Uses one ICAO API call" : "Fetch the latest data"}">Refresh</button></div>`;
  }
  return `<div class="card ap-head"><div class="ap-title"><span class="airport-name">${esc(a.name)}</span>${codes}<span class="sep">|</span><span class="place">${esc(place)}</span></div>${right}</div>`;
}

function nfViews() {
  const st = notamState;
  const now = nfNow();
  const count = (k) => {
    const s = st[k];
    if (s.status !== "ok" || !s.data) return "";
    let n = 0;
    if (k === "notam") n = (s.data.notams || []).filter((x) => nfStatus(x, now) !== "expired").length;
    else if (k === "airmet" && !s.data.coverage) n = 0;
    else n = (s.data.items || []).filter((i) => !(i.to && now >= i.to) && (i.inside || (i.distance_km != null && i.distance_km <= NF_NEAR_KM))).length;
    return n ? `<b>${n}</b>` : "";
  };
  const btn = (v, label, k) => `<button type="button" class="${st.view === v ? "active" : ""}" data-nf-view="${v}">${label}${count(k)}</button>`;
  return `<div class="nf-views"><div class="tf-seg">${btn("notams", "NOTAMs", "notam")}${btn("sigmet", "SIGMET", "sigmet")}${btn("airmet", "AIRMET", "airmet")}</div></div>`;
}

function nfSources() {
  return `
    <div class="card sources">
      <h2>Sources</h2>
      <ul>
        <li><a href="https://icao.int/safety/iStars/Pages/Get-NOTAM-Data.aspx" target="_blank" rel="noopener">ICAO API Data Service</a> <span class="muted">— NOTAMs, relayed from the FAA's Defense Internet NOTAM Service. Needs a free key (100 free calls). Results are kept for 3 hours on your server. The Q-code decoding here covers the common subjects and conditions only.</span></li>
        <li><a href="https://aviationweather.gov/data/api/" target="_blank" rel="noopener">NOAA Aviation Weather Center, Data API</a> <span class="muted">— SIGMETs (international and US domestic) and AIRMETs. AIRMETs exist for the United States only.</span></li>
        <li><span class="muted">Calculated here: NOTAM severity (from the Q-code condition, or keywords in the text), validity, age, and the distance and direction from the airport to each SIGMET or AIRMET area.</span></li>
      </ul>
      <p class="disclaimer">Learning and planning aid only. A missing NOTAM, SIGMET or AIRMET here does not mean there is none: always get an official briefing before flying.</p>
    </div>`;
}

function renderNotam() {
  const root = $("#notam-root");
  if (!root) return;
  const a = current ? current.airport : null;
  if (!a) {
    root.innerHTML = `<div class="card"><p class="soon">No airport loaded yet. Use the search box in the toolbar.</p></div>`;
    return;
  }
  const kind = nfKind(notamState.view);
  const body = kind === "notam" ? nfNotamBody(a) : nfAlertBody(kind, a);
  root.innerHTML = nfHeader(a) + nfViews() + body + nfSources();
}
function nfRender() {
  if (typeof activeTab !== "undefined" && activeTab === "notams") renderNotam();
}

// ---------- loading ----------
async function nfLoad(kind, force) {
  const root = notamState;
  const s = root[kind];
  const a = current && current.airport;
  if (!a) return;
  if (kind === "notam" && !root.icao) { s.status = "unavailable"; nfRender(); return; }
  if (kind !== "notam" && (a.latitude_deg == null || a.longitude_deg == null)) { s.status = "unavailable"; nfRender(); return; }
  const ckey = kind === "notam" ? root.icao : `${a.latitude_deg.toFixed(2)},${a.longitude_deg.toFixed(2)}`;
  const hit = nfCache[kind][ckey];
  if (!force && hit && Date.now() - hit.at < NF_TTL[kind]) { s.data = hit.data; s.status = "ok"; nfRender(); return; }
  s.status = "loading";
  nfRender();
  const url = kind === "notam"
    ? `/api/notams/${encodeURIComponent(root.icao)}${force ? "?refresh=true" : ""}`
    : `/api/${kind}?lat=${a.latitude_deg}&lon=${a.longitude_deg}`;
  try {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok) throw new Error(body.detail || res.statusText);
    if (notamState !== root) return;                  // another airport was opened meanwhile
    s.data = body;
    s.error = null;
    if (body.needs_key) s.status = "nokey";
    else { s.status = "ok"; nfCache[kind][ckey] = { at: Date.now(), data: body }; }
  } catch (e) {
    if (notamState !== root) return;
    s.status = "error";
    s.error = e.message;
  }
  nfRender();
}

function nfEnsure(kind, force) {
  if (!force && notamState[kind].status !== "idle") return;
  nfLoad(kind, force);
}

function nfCodeFor(code) {
  return code && /^[A-Z0-9]{4}$/.test(code.toUpperCase()) ? code.toUpperCase() : null;
}

// app.js calls this whenever a new airport has been loaded
function notamAirportChanged() {
  const icao = nfCodeFor(typeof currentIcao === "function" ? currentIcao() : null);
  notamState = nfBlank(icao, notamState.view);
  if (typeof activeTab !== "undefined" && activeTab === "notams") nfEnsure(nfKind(notamState.view), false);
  else nfRender();
}

// app.js calls this when the NOTAMs tab is opened
function notamShown() {
  const icao = nfCodeFor(typeof currentIcao === "function" ? currentIcao() : null);
  if (current && notamState.icao !== icao) notamAirportChanged();
  if (current) nfEnsure(nfKind(notamState.view), false);
  renderNotam();
}

// The TAF page's SIGMET and AIRMET buttons call this before opening the tab
function notamSetView(view) {
  notamState.view = view;
  if (current && typeof activeTab !== "undefined" && activeTab === "notams") nfEnsure(nfKind(view), false);
  nfRender();
}

async function nfSaveKey(key) {
  const s = notamState.notam;
  s.msg = "Saving…";
  nfRender();
  try {
    const res = await fetch("/api/notam-key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || res.statusText);
    s.msg = "";
    s.status = "idle";
    nfLoad("notam", false);
  } catch (e) {
    s.msg = e.message;
    nfRender();
  }
}

document.addEventListener("click", (e) => {
  const st = notamState;
  const view = e.target.closest("[data-nf-view]");
  if (view) { notamSetView(view.dataset.nfView); return; }
  const kind = nfKind(st.view);
  const sev = e.target.closest("[data-nf-sev]");
  if (sev) { st.notam.sev = sev.dataset.nfSev; st.notam.shown = 30; nfRender(); return; }
  const when = e.target.closest("[data-nf-when]");
  if (when) { st.notam.when = when.dataset.nfWhen; st.notam.sev = "all"; st.notam.shown = 30; nfRender(); return; }
  if (e.target.closest("[data-nf-more]")) { st.notam.shown += 30; nfRender(); return; }
  const range = e.target.closest("[data-nf-range]");
  if (range && kind !== "notam") { st[kind].range = Number(range.dataset.nfRange); nfRender(); return; }
  if (e.target.closest("[data-nf-refresh]")) { nfLoad(kind, true); return; }
  if (e.target.closest("[data-nf-retry]")) { nfLoad(kind, true); }
});
document.addEventListener("change", (e) => {
  if (e.target.matches && e.target.matches("[data-nf-all]")) { notamState.sigmet.all = e.target.checked; nfRender(); }
});
document.addEventListener("submit", (e) => {
  if (e.target.id !== "nf-keyform") return;
  e.preventDefault();
  const v = ($("#nf-key").value || "").trim();
  if (v) nfSaveKey(v);
});
