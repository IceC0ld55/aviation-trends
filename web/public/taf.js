// TAF tab: hourly forecast table that scrolls sideways, cloud-chart pop-up, nearby-TAF drop-down, original TAF, sources.
// Loaded after metar.js and before app.js. It uses helpers from metar.js (mt*, MT_*) and app.js ($, esc, current, ...)
// only when its functions run, which is always after all the files have loaded.

const TAF_TTL_MS = 300000;
const NEAR_TTL_MS = 1800000;
const tafCache = {};
const nearCache = {};
// origin  = the airport the page is about (from the toolbar search)
// station = the airport whose TAF is on screen: the origin, or a nearby airport
let tafState = {
  origin: null, station: null, status: "idle", error: null, data: null, fetchedAt: 0,
  nearby: [], nearError: null, originHasTaf: false, picked: false, seq: 0,
  utc: false, showPast: false, renderedHour: 0,
};

const TF_HINT = {
  TEMPO: "TEMPO: temporary fluctuations, each lasting under an hour and covering less than half of the period.",
  BECMG: "BECMG: conditions change gradually during this period, then stay changed.",
  PROB30: "PROB30: a 30% chance of these conditions.",
  PROB40: "PROB40: a 40% chance of these conditions.",
  FM: "FM: from this time the forecast changes to the conditions shown in this column.",
};
const TF_COVER = { OVC: "Overcast", BKN: "Broken clouds", SCT: "Scattered clouds", FEW: "Few clouds" };

// ---------- icons ----------
const TF_CLOUD = '<circle cx="12" cy="20" r="7"/><circle cx="21" cy="15" r="9"/><circle cx="30" cy="20" r="7"/><rect x="6" y="19" width="30" height="8" rx="4"/>';
const TF_SVG = {
  cloud: `<g fill="#e9eef3">${TF_CLOUD}</g>`,
  rain: `<g fill="#e9eef3">${TF_CLOUD}</g><path d="M12 30l-2 5M20 30l-2 5M28 30l-2 5" stroke="#6ab7ff" stroke-width="2.2" stroke-linecap="round"/>`,
  snow: `<g fill="#e9eef3">${TF_CLOUD}</g><g fill="#fff"><circle cx="12" cy="32" r="1.9"/><circle cx="21" cy="35" r="1.9"/><circle cx="30" cy="32" r="1.9"/></g>`,
  storm: `<g fill="#cfd8e3">${TF_CLOUD}</g><path d="M23 25L17 33h4l-2 5 8-9h-4z" fill="#ffcb3d"/>`,
  fog: `<path d="M6 12h28M9 19h24M6 26h28M11 33h20" stroke="#b8c4cf" stroke-width="3" stroke-linecap="round" fill="none"/>`,
  partly: `<circle cx="27" cy="12" r="6" fill="#f5c518"/><g fill="#e9eef3"><circle cx="11" cy="25" r="6"/><circle cx="19" cy="21" r="8"/><circle cx="27" cy="25" r="6"/><rect x="5" y="24" width="28" height="7" rx="3.5"/></g>`,
  clear: `<circle cx="20" cy="19" r="7" fill="#f5c518"/><path d="M31 19h4M27.8 26.8l2.8 2.8M20 30v4M12.2 26.8l-2.8 2.8M9 19H5M12.2 11.2L9.4 8.4M20 8V4M27.8 11.2l2.8-2.8" stroke="#f5c518" stroke-width="2.4" stroke-linecap="round" fill="none"/>`,
};
const tfIcon = (kind) => `<svg viewBox="0 0 40 38" class="tf-ico" aria-hidden="true">${TF_SVG[kind] || TF_SVG.cloud}</svg>`;
const TF_SUNRISE = '<svg viewBox="0 0 20 20" class="tf-sunico" aria-hidden="true"><path d="M3 14a7 7 0 0 1 14 0z" fill="#f5c518"/><path d="M1 17h18" stroke="#f5c518" stroke-width="1.6" stroke-linecap="round"/><path d="M10 1.5v5M7.6 4L10 1.5 12.4 4" fill="none" stroke="#f5c518" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TF_SUNSET = '<svg viewBox="0 0 20 20" class="tf-sunico" aria-hidden="true"><path d="M3 14a7 7 0 0 1 14 0z" fill="#ff9d4d"/><path d="M1 17h18" stroke="#ff9d4d" stroke-width="1.6" stroke-linecap="round"/><path d="M10 1.5v5M7.6 4L10 6.5 12.4 4" fill="none" stroke="#ff9d4d" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ---------- small helpers ----------
const tfShort = (o) => (o.label.indexOf("PROB") === 0 ? o.label.split(" ")[0] : o.label);
const tfHint = (o) => o.label.split(" ").map((k) => TF_HINT[k]).filter(Boolean).join(" ");
const tfBadgeCls = (o) => (o.label.indexOf("PROB") === 0 ? "prob" : o.label === "TEMPO" ? "tempo" : "becmg");

function tfZone() {
  const z = mtTz();
  return tafState.utc || !z ? "UTC" : z.name;
}
function tfZoneLabel() {
  const z = tfZone();
  return z === "UTC" ? "UTC" : `${z.replace(/_/g, " ")} local time`;
}
const tfHour = (ms) => mtClockStr(ms, tfZone());
const tfDay = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: tfZone(), weekday: "short" }).format(new Date(ms));
function tfDate(ms) {
  const d = new Intl.DateTimeFormat("en-GB", { timeZone: tfZone(), weekday: "short", day: "numeric", month: "short" }).format(new Date(ms));
  return `${d} ${tfHour(ms)}`;
}

function tfTopCover(st) {
  const rank = { OVC: 4, BKN: 3, SCT: 2, FEW: 1 };
  let best = null;
  (st.clouds || []).forEach((c) => { if (rank[c.cover] && (!best || rank[c.cover] > rank[best])) best = c.cover; });
  return best;
}
function tfSky(st) {
  if (st.cavok) return "CAVOK";
  if (st.vv_ft != null) return "Sky obscured";
  const top = tfTopCover(st);
  return top ? TF_COVER[top] : "Clear sky";
}
function tfWxLine(st) {
  const w = (st.weather || []).map((x) => x.text);
  return w.length ? w.map((t, i) => (i ? t.charAt(0).toLowerCase() + t.slice(1) : t)).join(", ") : tfSky(st);
}
function tfIconKind(st) {
  const codes = (st.weather || []).map((w) => w.code).join(" ");
  if (/TS/.test(codes)) return "storm";
  if (/SN|SG|PL|GR|GS|IC/.test(codes)) return "snow";
  if (/RA|DZ|SH|UP/.test(codes)) return "rain";
  if (/FG|BR|HZ|FU|DU|SA|VA/.test(codes)) return "fog";
  const top = tfTopCover(st);
  if (top === "OVC" || top === "BKN" || st.vv_ft != null) return "cloud";
  if (top === "SCT" || top === "FEW") return "partly";
  return "clear";
}
function tfWindCell(w) {
  if (!w) return "—";
  if (w.calm) return `<span class="tf-calm">Calm</span>`;
  if (w.variable) return `<span class="tf-vrb">VRB</span>`;
  if (w.dir == null) return "—";
  const rot = (w.dir + 180) % 360;      // the arrow points where the wind is blowing to
  return `<svg class="tf-arrow" viewBox="0 0 24 24" style="transform:rotate(${rot}deg)" aria-hidden="true"><path d="M12 2L19 13H14V22H10V13H5Z"/></svg><div>${mtDeg(w.dir)}</div>`;
}

// ---------- sun (at the airport whose TAF is shown) ----------
const tfSunCache = {};
function tfSunPlace() {
  const s = tafState.data && tafState.data.station;
  if (s && s.lat != null && s.lon != null) return { lat: s.lat, lon: s.lon, key: s.icao };
  const a = current && current.airport;
  if (a && a.latitude_deg != null && a.longitude_deg != null) return { lat: a.latitude_deg, lon: a.longitude_deg, key: a.ident };
  return null;
}
function tfSunDay(ms) {
  const p = tfSunPlace();
  if (!p) return null;
  const tz = mtTz();
  const off = tz ? tz.offset_minutes : 0;
  const dayStart = Math.floor((ms + off * 60000) / 86400000) * 86400000 - off * 60000;
  const key = `${p.key}|${dayStart}`;
  if (!tfSunCache[key]) tfSunCache[key] = MT_SUN.times(dayStart + 12 * 3600000, p.lat, p.lon, -0.833);
  return tfSunCache[key];
}
function tfNight(b) {
  const mid = (b.start + b.end) / 2;
  const s = tfSunDay(mid);
  if (!s) return false;
  if (s.polar) return s.polar === "night";
  return mid < s.rise || mid >= s.set;
}
function tfSunEvents(b) {
  const ev = [];
  [b.start, b.end - 1].forEach((t) => {
    const s = tfSunDay(t);
    if (!s || s.polar) return;
    if (s.rise >= b.start && s.rise < b.end && !ev.some((x) => x.kind === "rise" && x.ms === s.rise)) ev.push({ kind: "rise", ms: s.rise });
    if (s.set >= b.start && s.set < b.end && !ev.some((x) => x.kind === "set" && x.ms === s.set)) ev.push({ kind: "set", ms: s.set });
  });
  return ev;
}

// ---------- table ----------
function tfBadges(b) {
  let s = b.fm ? `<span class="tf-badge fm" title="${esc(TF_HINT.FM)}">FM</span>` : "";
  b.overlays.forEach((o) => {
    s += `<span class="tf-badge ${tfBadgeCls(o)}" title="${esc(tfHint(o))}">${esc(o.label)}</span>`;
  });
  return s;
}

function tfTable(bins, now) {
  const cls = (b) => [b.end <= now ? "past" : "", b.start <= now && now < b.end ? "now" : "", tfNight(b) ? "night" : ""].filter(Boolean).join(" ");
  const row = (label, fn) => `<tr><th class="tf-lbl" scope="row">${label}</th>${bins.map((b) => fn(b, cls(b))).join("")}</tr>`;
  const ov = (b, keys, fmt) => b.overlays
    .filter((o) => keys.some((k) => o.given[k]))
    .map((o) => `<div class="tf-ov" title="${esc(tfHint(o))}"><b>${esc(tfShort(o))}</b> ${fmt(o.state)}</div>`).join("");
  const ceilText = (s) => (s.ceiling_ft != null ? `${mtNum(s.ceiling_ft)} ft` : "None");
  const windText = (s) => (!s.wind ? "—" : s.wind.calm ? "Calm" : s.wind.variable ? "VRB" : mtDeg(s.wind.dir));
  const speed = (s) => (!s.wind || s.wind.speed_kt == null ? "—" : `${s.wind.speed_kt} kt`);
  const gust = (s) => (s.wind && s.wind.gust_kt ? `${s.wind.gust_kt} kt` : "—");

  return `<div class="tf-scroll"><table class="tf-table"><tbody>
    ${row("Time", (b, c) => `<td class="tf-time ${c}"><div class="tf-day">${esc(tfDay(b.start))}</div><div class="tf-hr">${esc(tfHour(b.start))}</div>${tfBadges(b)}</td>`)}
    ${row("Code", (b, c) => {
      const cat = b.state.flight_category;
      const extra = b.overlays.filter((o) => o.state.flight_category !== cat)
        .map((o) => `<div><span class="tf-chip ov" style="background:${MT_CAT[o.state.flight_category].color}" title="${esc(tfHint(o))}">${esc(o.state.flight_category)}</span></div>`).join("");
      return `<td class="${c}"><span class="tf-chip" style="background:${MT_CAT[cat].color}">${esc(cat)}</span>${extra}</td>`;
    })}
    ${row("Weather", (b, c) => {
      const extra = b.overlays.filter((o) => o.given.weather || o.given.clouds)
        .map((o) => `<div class="tf-ov" title="${esc(tfHint(o))}"><b>${esc(tfShort(o))}</b> ${esc(tfWxLine(o.state))}</div>`).join("");
      return `<td class="${c}">${tfIcon(tfIconKind(b.state))}<div class="tf-wx">${esc(tfWxLine(b.state))}</div>${extra}</td>`;
    })}
    ${row("Visibility", (b, c) => `<td class="${c}">${esc(mtVis(b.state))}${ov(b, ["visibility"], (s) => esc(mtVis(s)))}</td>`)}
    ${row("Ceiling", (b, c) => `<td class="tf-ceil ${c}" data-tf-bin="${b.idx}" title="Click for the cloud chart"><span class="tf-cv">${esc(ceilText(b.state))}</span>${ov(b, ["clouds"], (s) => esc(ceilText(s)))}</td>`)}
    ${row("Wind", (b, c) => `<td class="${c}">${tfWindCell(b.state.wind)}${ov(b, ["wind"], (s) => esc(windText(s)))}</td>`)}
    ${row("Speed", (b, c) => `<td class="${c}">${esc(speed(b.state))}${ov(b, ["wind"], (s) => esc(speed(s)))}</td>`)}
    ${row("Gusts", (b, c) => `<td class="${c}">${esc(gust(b.state))}${ov(b, ["wind"], (s) => esc(gust(s)))}</td>`)}
    ${row("Sun", (b, c) => `<td class="${c}">${tfSunEvents(b).map((ev) => `<div class="tf-sun">${ev.kind === "rise" ? TF_SUNRISE : TF_SUNSET}<span>${esc(tfHour(ev.ms))}</span></div>`).join("")}</td>`)}
  </tbody></table></div>`;
}

// ---------- cloud pop-up ----------
let tfModal = null;
let tfItems = [];
let tfSel = 0;
let tfModalHead = "";

const tfLegend = () => [["FEW", "1–2"], ["SCT", "3–4"], ["BKN", "5–7"], ["OVC", "8"]]
  .map(([k, v]) => `<span class="mt-leg"><i style="background:${MT_CLOUD[k]}"></i>${k} · ${v} oktas</span>`).join("");

function tfRenderModal() {
  if (!tfModal) {
    tfModal = document.createElement("div");
    tfModal.className = "tf-modal";
    document.body.appendChild(tfModal);
  }
  const it = tfItems[tfSel];
  const st = it.state;
  const tabs = tfItems.length > 1
    ? `<div class="tf-seg">${tfItems.map((x, i) => `<button type="button" class="${i === tfSel ? "active" : ""}" data-tf-mtab="${i}">${esc(x.title)}</button>`).join("")}</div>`
    : "";
  const ceil = st.ceiling_ft != null ? `Ceiling ${mtNum(st.ceiling_ft)} ft` : "No ceiling";
  tfModal.innerHTML = `
    <div class="tf-modal-card" role="dialog" aria-label="Cloud forecast">
      <div class="tf-modal-head"><b>${esc(tfModalHead)}</b><button type="button" class="tf-x" data-tf-close="1" aria-label="Close">&times;</button></div>
      ${tabs}
      <p class="tf-modal-sum">${esc(mtCloudSummary(st))} · ${esc(ceil)} · ${esc(st.flight_category)}</p>
      ${mtCloudChart(st)}
      <div class="mt-legend">${tfLegend()}</div>
      <p class="muted note">One cloud is one okta. Faint clouds are the part of a range that may or may not be there. Heights are above the airfield.</p>
    </div>`;
  tfModal.style.display = "flex";
}

function tfCloseModal() {
  if (tfModal) tfModal.style.display = "none";
}

function tfOpenCeil(idx) {
  const t = tafState.data && tafState.data.taf;
  const b = t && t.bins[idx];
  if (!b) return;
  tfItems = [{ title: "Prevailing", state: b.state }].concat(
    b.overlays.filter((o) => o.given.clouds).map((o) => ({ title: `${tfShort(o)} ${tfHour(o.from)}–${tfHour(o.to)}`, state: o.state })));
  tfSel = 0;
  tfModalHead = `${tafState.station || ""} · ${tfDay(b.start)} ${tfHour(b.start)} · cloud forecast`;
  tfRenderModal();
}

// ---------- nearby TAFs: drop-down and notice ----------
function tfDist(s) {
  const km = s.distance_km;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km · ${Math.round(km / 1.852)} NM · ${s.direction}`;
}
function tfStationLabel(s) {
  const name = s.name ? ` ${s.name}` : "";
  if (s.origin) return `${s.icao}${name} — this airport`;
  if (s.distance_km == null) return `${s.icao}${name}`;
  return `${s.icao}${name} — ${tfDist(s)}`;
}
function tfStationSelect(st) {
  const list = st.nearby.slice();
  if (st.station && !list.some((s) => s.icao === st.station)) list.unshift({ icao: st.station, name: "", distance_km: null });
  if (list.length < 2 && (!list.length || list[0].icao === st.origin)) return "";    // nothing else to choose from
  const opts = list.map((s) => `<option value="${esc(s.icao)}"${s.icao === st.station ? " selected" : ""}>${esc(tfStationLabel(s))}</option>`).join("");
  return `<select id="tf-station" class="tf-station" aria-label="Airport whose TAF is shown" title="TAF shown for this airport. Pick another nearby airport to compare.">${opts}</select>`;
}
function tfNotice(st) {
  if (!st.station || !st.origin || st.station === st.origin || !current) return "";
  const s = st.nearby.find((x) => x.icao === st.station);
  const me = current.airport.icao_code || current.airport.ident;
  const own = st.originHasTaf ? "" : `${esc(me)} has no TAF of its own. `;
  const where = s && s.distance_km != null ? `, ${esc(tfDist(s))} from ${esc(me)}` : "";
  return `<p class="tf-notice">${own}Showing the TAF for <b>${esc(st.station)}</b>${s && s.name ? ` (${esc(s.name)})` : ""}${where}. Use the list to look at other nearby airports.</p>`;
}

// ---------- page ----------
function tfHeader(a, st) {
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="sep">|</span><span class="code">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  let right = "";
  if (st.status === "ok") {
    const t = st.data.taf;
    right = `<div class="mt-obs">
      <span id="tf-age" class="mt-age">Issued ${esc(tfDate(t.issue_ms))} · ${esc(mtAge({ obs_epoch: t.issue_ms / 1000 }))}</span>
      <div class="tf-seg"><button type="button" data-tf-zone="local" class="${st.utc ? "" : "active"}">Local</button><button type="button" data-tf-zone="utc" class="${st.utc ? "active" : ""}">UTC</button></div>
    </div>`;
  }
  return `<div class="card ap-head"><div class="ap-title"><span class="airport-name">${esc(a.name)}</span>${codes}<span class="sep">|</span><span class="place">${esc(place)}</span></div>${right}</div>`;
}

function tfBody(st) {
  const t = st.data.taf;
  const now = Date.now();
  let bins = t.bins.filter((b) => st.showPast || b.end > now);
  let expired = false;
  if (!bins.length) { bins = t.bins; expired = true; }
  return `
    <div class="tf-valid">
      <div>Valid from <b>${esc(tfDate(t.valid_from))}</b> to <b>${esc(tfDate(t.valid_to))}</b>
        <span class="muted">· ${esc(tfZoneLabel())}${t.amended ? " · AMENDED" : ""}${t.corrected ? " · CORRECTED" : ""}</span></div>
      <div class="tf-ctl">
        <button type="button" class="tf-pastbtn" data-tf-past="1">${st.showPast ? "Hide past" : "Show past"}</button>
        ${tfStationSelect(st)}
      </div>
    </div>
    ${tfNotice(st)}
    ${expired ? `<p class="error note">This TAF has expired. Showing it anyway.</p>` : ""}
    ${tfTable(bins, now)}
    <p class="muted note">Scroll sideways for later hours. Dashed labels mark TEMPO, PROB and BECMG groups (hover for what they mean), with their conditions on an extra line. Click a ceiling to see its clouds.</p>
    <div class="tf-two">
      <div class="card"><h2>Original · ${esc(st.station)}</h2><pre class="tf-raw">${esc(t.raw_formatted)}</pre></div>
      <div class="card tf-more">
        <h2>More weather</h2>
        <button type="button" class="tf-btn" data-tf-go="notams" data-tf-view="notams">NOTAMs <small>open</small></button>
        <button type="button" class="tf-btn" data-tf-go="notams" data-tf-view="sigmet">SIGMET <small>open</small></button>
        <button type="button" class="tf-btn" data-tf-go="notams" data-tf-view="airmet">AIRMET <small>open</small></button>
      </div>
    </div>`;
}

function tfSources() {
  const st = tafState;
  const when = st.data && st.data.source && st.data.source.retrieved_at
    ? ` (retrieved ${new Date(st.data.source.retrieved_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })}Z)`
    : "";
  return `
    <div class="card sources">
      <h2>Sources</h2>
      <ul>
        <li><a href="https://aviationweather.gov/data/api/" target="_blank" rel="noopener">NOAA Aviation Weather Center, Data API</a> <span class="muted">— the TAF text${esc(when)}, decoded here from the raw text. Their file of all current TAFs tells us which airports have one.</span></li>
        <li><a href="https://ourairports.com/data/" target="_blank" rel="noopener">OurAirports</a> <span class="muted">— airport details and coordinates. Distances in the drop-down are straight-line distances from the airport you looked up.</span></li>
        <li><a href="https://github.com/mourner/suncalc" target="_blank" rel="noopener">SunCalc algorithm</a> <span class="muted">— sunrise and sunset, calculated in your browser for the airport whose TAF is shown.</span></li>
        <li><span class="muted">Calculated here: flight category (FAA VFR/MVFR/IFR/LIFR limits). Each hour shows the forecast in force at the middle of that hour. A BECMG becomes the main forecast once its period has ended, and shows as an overlay while it is happening. Temperature, wind shear and icing groups in the TAF are not shown.</span></li>
      </ul>
      <p class="disclaimer">Learning and planning aid only. A TAF for a nearby airport is not the forecast for your airfield: distance, coast and terrain all matter. Always read the official TAF, METAR and NOTAMs before flying.</p>
    </div>`;
}

function renderTaf() {
  const root = $("#taf-root");
  if (!root) return;
  const a = current ? current.airport : null;
  if (!a) {
    root.innerHTML = `<div class="card"><p class="soon">No airport loaded yet. Use the search box in the toolbar.</p></div>`;
    return;
  }
  const st = tafState;
  const prev = root.querySelector(".tf-scroll");
  const keep = prev ? prev.scrollLeft : 0;
  const who = st.station || st.origin;
  let body;
  if (st.status === "ok") body = tfBody(st);
  else if (st.status === "error") {
    body = `<div class="card"><p class="error">${esc(st.error)}</p><button type="button" class="link-btn" data-tf-retry="1">Try again</button></div>`;
  } else if (st.status === "none") {
    const d = st.data || {};
    const msg = d.available
      ? `A TAF exists for <b>${esc(who)}</b> but it could not be decoded.`
      : `No TAF was found for <b>${esc(who)}</b>${st.nearby.length ? "" : ", and no airports with a TAF were found nearby"}.`;
    body = `<div class="tf-valid"><div>${msg}</div><div class="tf-ctl">${tfStationSelect(st)}</div></div>${tfNotice(st)}
      ${d.available ? `<pre class="tf-raw">${esc(d.raw || "")}</pre>` : ""}
      ${st.nearError ? `<p class="muted note">Could not look up nearby TAFs: ${esc(st.nearError)}</p>` : ""}`;
  } else if (st.status === "unavailable") body = `<div class="card"><p>No airport is selected.</p></div>`;
  else body = `<div class="card"><p class="soon">Loading TAF…</p></div>`;
  root.innerHTML = tfHeader(a, st) + body + tfSources();
  const cur = root.querySelector(".tf-scroll");
  if (cur && keep) cur.scrollLeft = keep;
  st.renderedHour = Math.floor(Date.now() / 3600000);
}

// ---------- loading ----------
function tfRender() {
  if (typeof activeTab !== "undefined" && activeTab === "taf") renderTaf();
}

// All times from the server are seconds: convert once to milliseconds
function tfNormalise(data) {
  if (!data || data._ms || !data.taf) return;
  const t = data.taf;
  t.valid_from *= 1000;
  t.valid_to *= 1000;
  t.issue_ms = (t.issue_epoch || t.valid_from / 1000) * 1000;
  t.bins.forEach((b, i) => {
    b.idx = i;
    b.start *= 1000;
    b.end *= 1000;
    b.overlays.forEach((o) => { o.from *= 1000; o.to *= 1000; });
  });
  data._ms = true;
}

async function tfFetchTaf(icao, force) {
  if (!/^[A-Z0-9]{4}$/.test(icao)) return { available: false, taf: null, raw: null };   // no ICAO code: no TAF of its own
  const hit = tafCache[icao];
  if (!force && hit && Date.now() - hit.at < TAF_TTL_MS) return hit.data;
  const res = await fetch(`/api/taf/${encodeURIComponent(icao)}`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.detail || res.statusText);
  tafCache[icao] = { at: Date.now(), data: body };
  return body;
}

async function tfFetchNear(origin) {
  const hit = nearCache[origin];
  if (hit && Date.now() - hit.at < NEAR_TTL_MS) return hit.data;
  const res = await fetch(`/api/taf/near/${encodeURIComponent(origin)}?limit=12`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.detail || res.statusText);
  nearCache[origin] = { at: Date.now(), data: body };
  return body;
}

// Load the TAF for the origin airport and the list of nearby airports with a TAF.
// If the origin has no TAF, move on to the nearest airport that does.
async function tfBegin(origin, force, quiet) {
  const st = tafState;
  const seq = ++st.seq;
  const stale = () => tafState !== st || st.seq !== seq;
  if (!quiet) { st.status = "loading"; tfRender(); }

  const nearP = tfFetchNear(origin).catch((e) => { st.nearError = e.message; return null; });
  let station = quiet && st.picked && st.station ? st.station : origin;   // a refresh keeps the airport you picked
  let data = null;
  let err = null;
  try { data = await tfFetchTaf(station, force); } catch (e) { err = e; }
  if (stale()) return;

  const near = await nearP;
  if (stale()) return;
  st.nearby = near ? near.stations : [];
  if (near) st.nearError = null;
  st.originHasTaf = near && near.origin ? !!near.origin.has_taf : station === origin && !err && !!(data && data.available && data.taf);

  if (!err && !(data.available && data.taf) && station === origin) {
    const first = st.nearby.find((s) => !s.origin && s.icao !== origin);
    if (first) {
      station = first.icao;
      try { data = await tfFetchTaf(station, force); } catch (e) { err = e; }
      if (stale()) return;
    }
  }
  st.station = station;
  if (err) {
    st.status = "error";
    st.error = `Could not load the TAF: ${err.message}`;
  } else {
    tfNormalise(data);
    st.data = data;
    st.fetchedAt = Date.now();
    st.status = data.available && data.taf ? "ok" : "none";
    st.error = null;
  }
  tfRender();
}

// The user picked another airport in the drop-down
async function tfPick(icao) {
  const st = tafState;
  const seq = ++st.seq;
  const stale = () => tafState !== st || st.seq !== seq;
  st.picked = true;
  st.station = icao;
  st.status = "loading";
  tfRender();
  try {
    const data = await tfFetchTaf(icao, false);
    if (stale()) return;
    tfNormalise(data);
    st.data = data;
    st.fetchedAt = Date.now();
    st.status = data.available && data.taf ? "ok" : "none";
    st.error = null;
  } catch (e) {
    if (stale()) return;
    st.status = "error";
    st.error = `Could not load the TAF: ${e.message}`;
  }
  tfRender();
}

// app.js calls this whenever a new airport has been loaded. The TAF is only fetched while the TAF tab is open.
function tafAirportChanged() {
  const origin = typeof currentIcao === "function" ? currentIcao() : null;
  tafState = {
    origin, station: null, status: origin ? "idle" : "unavailable", error: null, data: null, fetchedAt: 0,
    nearby: [], nearError: null, originHasTaf: false, picked: false, seq: tafState.seq + 1,
    utc: tafState.utc, showPast: tafState.showPast, renderedHour: 0,
  };
  if (origin && typeof activeTab !== "undefined" && activeTab === "taf") tfBegin(origin, false, false);
  else tfRender();
}

// app.js calls this when the TAF tab is opened
function tafShown() {
  if (current && tafState.status === "idle") tafAirportChanged();
  renderTaf();
  if (tafState.origin && tafState.status === "ok" && Date.now() - tafState.fetchedAt > 10 * 60000) tfBegin(tafState.origin, true, true);
}

function tafTick() {
  if (typeof activeTab === "undefined" || activeTab !== "taf" || tafState.status !== "ok") return;
  if (Math.floor(Date.now() / 3600000) !== tafState.renderedHour) renderTaf();     // a new hour: "now" moves along
  if (Date.now() - tafState.fetchedAt > 10 * 60000) tfBegin(tafState.origin, true, true);
}
setInterval(tafTick, 60000);

document.addEventListener("click", (e) => {
  const cell = e.target.closest("[data-tf-bin]");
  if (cell) { tfOpenCeil(Number(cell.dataset.tfBin)); return; }
  const mtab = e.target.closest("[data-tf-mtab]");
  if (mtab) { tfSel = Number(mtab.dataset.tfMtab) || 0; tfRenderModal(); return; }
  if (e.target.closest("[data-tf-close]") || e.target.classList.contains("tf-modal")) { tfCloseModal(); return; }
  const zone = e.target.closest("[data-tf-zone]");
  if (zone) { tafState.utc = zone.dataset.tfZone === "utc"; renderTaf(); return; }
  if (e.target.closest("[data-tf-past]")) { tafState.showPast = !tafState.showPast; renderTaf(); return; }
  if (e.target.closest("[data-tf-retry]") && tafState.origin) { tfBegin(tafState.origin, true, false); return; }
  const go = e.target.closest("[data-tf-go]");
  if (go) {
    if (go.dataset.tfView && typeof notamSetView === "function") notamSetView(go.dataset.tfView);
    if (typeof navTo === "function") navTo(go.dataset.tfGo);
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id === "tf-station") tfPick(e.target.value);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") tfCloseModal();
});
