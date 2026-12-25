// TAF tab: hourly forecast table that scrolls sideways, cloud and wind pop-ups, nearby-TAF drop-down, original TAF, sources.
// Loaded after metar.js and before app.js. It uses helpers from metar.js (mt*, MT_*), airport.js (maps, wind) and app.js (current, ...)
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
const TF_CAT_HINT = {
  VFR: "VFR: visual flight rules. Ceiling above 3,000 ft and visibility over 8 km.",
  MVFR: "MVFR: marginal visual flight rules. Ceiling 1,000 to 3,000 ft, or visibility 5 to 8 km.",
  IFR: "IFR: instrument flight rules. Ceiling 500 to under 1,000 ft, or visibility 1.6 to under 5 km.",
  LIFR: "LIFR: low instrument flight rules. Ceiling under 500 ft, or visibility under 1.6 km.",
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
// kind: a key of TF_SVG, which is also the name of a hand-drawn file that can replace it
const tfIcon = (kind) => sketch(`weather/${kind}`, `<svg viewBox="0 0 40 38" class="tf-ico" aria-hidden="true">${TF_SVG[kind] || TF_SVG.cloud}</svg>`);
const TF_SUNRISE = '<svg viewBox="0 0 20 20" class="tf-sunico" aria-hidden="true"><path d="M3 14a7 7 0 0 1 14 0z" fill="#f5c518"/><path d="M1 17h18" stroke="#f5c518" stroke-width="1.6" stroke-linecap="round"/><path d="M10 1.5v5M7.6 4L10 1.5 12.4 4" fill="none" stroke="#f5c518" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TF_SUNSET = '<svg viewBox="0 0 20 20" class="tf-sunico" aria-hidden="true"><path d="M3 14a7 7 0 0 1 14 0z" fill="#ff9d4d"/><path d="M1 17h18" stroke="#ff9d4d" stroke-width="1.6" stroke-linecap="round"/><path d="M10 1.5v5M7.6 4L10 6.5 12.4 4" fill="none" stroke="#ff9d4d" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ---------- small helpers ----------
const tfShort = (o) => (o.label.indexOf("PROB") === 0 ? o.label.split(" ")[0] : o.label);
const tfHint = (o) => o.label.split(" ").map((k) => TF_HINT[k]).filter(Boolean).join(" ");
const tfBadgeCls = (o) => (o.label.indexOf("PROB") === 0 ? "prob" : o.label === "TEMPO" ? "tempo" : "becmg");

// The time zone for all times on the tab: local or UTC
function tfZone() {
  const z = mtTz();
  return tafState.utc || !z ? "UTC" : z.name;
}
// Hour, weekday and date in that time zone
const tfHour = (ms) => mtClockStr(ms, tfZone());
const tfDay = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: tfZone(), weekday: "short" }).format(new Date(ms));
function tfDate(ms) {
  const d = new Intl.DateTimeFormat("en-GB", { timeZone: tfZone(), weekday: "short", day: "numeric", month: "short" }).format(new Date(ms));
  return `${d} ${tfHour(ms)}`;
}

// The most cloud cover of all layers
function tfTopCover(st) {
  const rank = { OVC: 4, BKN: 3, SCT: 2, FEW: 1 };
  let best = null;
  (st.clouds || []).forEach((c) => { if (rank[c.cover] && (!best || rank[c.cover] > rank[best])) best = c.cover; });
  return best;
}
// The sky in words
function tfSky(st) {
  if (st.cavok) return "CAVOK";
  if (st.vv_ft != null) return "Sky obscured";
  const top = tfTopCover(st);
  return top ? TF_COVER[top] : "Clear sky";
}
// The weather in words, or the sky if there is none
function tfWxLine(st) {
  const w = (st.weather || []).map((x) => x.text);
  return w.length ? w.map((t, i) => (i ? t.charAt(0).toLowerCase() + t.slice(1) : t)).join(", ") : tfSky(st);
}
// Which icon suits the conditions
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
// Texts for the table
const tfWindText = (w) => (!w ? "—" : w.calm ? "Calm" : w.variable ? "VRB" : fmtDeg(w.dir));
const tfSpeedText = (w) => (!w || w.speed_kt == null ? "—" : `${w.speed_kt} kt`);
const tfGustText = (w) => (w && w.gust_kt ? `${w.gust_kt} kt` : "—");
const tfCeilText = (s) => (s.ceiling_ft != null ? `${fmtNum(s.ceiling_ft)}\u00a0ft` : "None");

// The arrow above the wind direction
function tfWindArrow(w) {
  if (!w || w.calm || w.dir == null) return "";
  const rot = (w.dir + 180) % 360;      // the arrow points where the wind is blowing to
  return `<svg class="tf-arrow" viewBox="0 0 24 24" style="transform:rotate(${rot}deg)" aria-hidden="true"><path d="M12 2L19 13H14V22H10V13H5Z"/></svg>`;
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
// Sunrise and sunset on the local day of a time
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
// Is this hour mostly at night?
function tfNight(b) {
  const mid = (b.start + b.end) / 2;
  const s = tfSunDay(mid);
  if (!s) return false;
  if (s.polar) return s.polar === "night";
  return mid < s.rise || mid >= s.set;
}
// Sunrise and sunset, if they are in this hour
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

// A coloured flight category
function tfChip(category, group) {
  const hint = [TF_CAT_HINT[category], group && tfHint(group)].filter(Boolean).join(" ");
  return `<span class="tf-chip${group ? " ov" : ""}" style="background:${MT_CAT[category].color}" title="${esc(hint)}">${esc(category)}</span>`;
}

// The table: a column for each hour
function tfTable(bins, now) {
  const cls = (b) => [b.end <= now ? "past" : "", b.start <= now && now < b.end ? "now" : "", tfNight(b) ? "night" : ""].filter(Boolean).join(" ");
  // One line for each TEMPO, PROB or BECMG group in this hour that passes the test
  const groups = (b, test, text) => b.overlays.filter(test)
    .map((o) => `<div class="tf-ov" title="${esc(tfHint(o))}"><b>${esc(tfShort(o))}</b> ${esc(text(o.state))}</div>`).join("");
  const row = (label, cell, extra = "") => `<tr${extra}><th class="tf-lbl" scope="row">${label}</th>${bins.map((b) => `<td class="${cls(b)}">${cell(b)}</td>`).join("")}</tr>`;
  // A row whose cells open a pop-up
  const popRow = (label, kind, title, cell) => `<tr><th class="tf-lbl" scope="row">${label}</th>${bins.map((b) =>
    `<td class="tf-open ${cls(b)}" data-tf-pop="${kind}" data-tf-bin="${b.idx}" title="${title}">${cell(b)}</td>`).join("")}</tr>`;
  const value = (text) => `<span class="tf-cv">${esc(text)}</span>`;
  const given = (key) => (o) => o.given[key];

  return `<div class="tf-scroll"><table class="tf-table"><tbody>
    ${row("Time", (b) => `<div class="tf-day">${esc(tfDay(b.start))}</div><div class="tf-hr">${esc(tfHour(b.start))}</div>${tfBadges(b)}`, ' class="tf-times"')}
    ${row("Code", (b) => {
      const cat = b.state.flight_category;
      return tfChip(cat) + b.overlays.filter((o) => o.state.flight_category !== cat).map((o) => `<div>${tfChip(o.state.flight_category, o)}</div>`).join("");
    })}
    ${row("Weather", (b) => `${tfIcon(tfIconKind(b.state))}<div class="tf-wx">${esc(tfWxLine(b.state))}</div>${groups(b, (o) => o.given.weather || o.given.clouds, tfWxLine)}`)}
    ${row("Visibility", (b) => esc(mtVis(b.state)) + groups(b, given("visibility"), mtVis))}
    ${popRow("Ceiling", "clouds", "Show the clouds", (b) => value(tfCeilText(b.state)) + groups(b, given("clouds"), tfCeilText))}
    ${popRow("Wind", "wind", "Show the wind on the map", (b) => tfWindArrow(b.state.wind) + value(tfWindText(b.state.wind)) + groups(b, given("wind"), (s) => tfWindText(s.wind)))}
    ${popRow("Speed", "wind", "Show the wind on the map", (b) => value(tfSpeedText(b.state.wind)) + groups(b, given("wind"), (s) => tfSpeedText(s.wind)))}
    ${popRow("Gusts", "gusts", "Show the gusts on the map", (b) => {
      const gusting = (s) => !!(s.wind && s.wind.gust_kt);
      return value(tfGustText(b.state.wind)) + groups(b, (o) => o.given.wind && (gusting(o.state) || gusting(b.state)), (s) => tfGustText(s.wind));
    })}
    ${row("Sun", (b) => tfSunEvents(b).map((ev) => `<div class="tf-sun">${ev.kind === "rise" ? sketch("weather/sunrise", TF_SUNRISE) : sketch("weather/sunset", TF_SUNSET)}<span>${esc(tfHour(ev.ms))}</span></div>`).join(""))}
  </tbody></table></div>`;
}

// ---------- pop-ups: clouds, and wind on the airport map ----------
// {kind: "clouds" | "wind", title, items: [{title, state}], sel, mapEl, map} while one is open
let tfPop = null;
const tfAirportCache = {};

// Open the pop-up of one hour. what: "clouds" or "wind"
function tfOpenPop(what, idx) {
  const t = tafState.data && tafState.data.taf;
  const b = t && t.bins[idx];
  if (!b) return;
  const kind = what === "clouds" ? "clouds" : "wind";
  const items = [{ title: "Prevailing", state: b.state }].concat(
    b.overlays.filter((o) => o.given[kind]).map((o) => ({ title: `${tfShort(o)} ${tfHour(o.from)}–${tfHour(o.to)}`, state: o.state })));
  // From the gusts row, start with the first forecast that has gusts
  const gusty = what === "gusts" ? items.findIndex((x) => x.state.wind && x.state.wind.gust_kt) : 0;
  tfPop = { kind, items, sel: Math.max(0, gusty), title: `${tafState.station} · ${tfDay(b.start)} ${tfHour(b.start)} · ${kind === "clouds" ? "Clouds" : "Wind"}` };
  if (kind === "wind") {
    tfPop.mapEl = document.createElement("div");
    tfPop.mapEl.className = "tf-windmap";
  }
  tfRenderPop();
  $("#taf-dialog").showModal();
  if (kind === "wind") tfWindMap(tfPop);
}

// Draw the pop-up for the chosen group
function tfRenderPop() {
  const { kind, items, sel, title, mapEl } = tfPop;
  const box = $("#taf-dialog");
  const tabs = items.length > 1
    ? `<div class="tf-seg">${items.map((x, i) => `<button type="button" class="${i === sel ? "active" : ""}" data-tf-mtab="${i}">${esc(x.title)}</button>`).join("")}</div>`
    : "";
  box.innerHTML = `
    <div class="tf-pop-card">
      <div class="card-head"><b>${esc(title)}</b><button type="button" class="dialog-x" data-tf-close aria-label="Close">&times;</button></div>
      ${tabs}
      ${kind === "clouds" ? tfCloudPop(items[sel].state) : tfWindPop(items)}
    </div>`;
  if (mapEl) {                                            // the same map stays while you switch between forecasts
    box.querySelector(".tf-mapslot").replaceWith(mapEl);
    tfAnimate(tfPop);
  }
}

// The content for clouds
function tfCloudPop(st) {
  const ceil = st.ceiling_ft != null ? `Ceiling ${fmtNum(st.ceiling_ft)} ft` : "No ceiling";
  return `
    <p class="tf-pop-sum">${esc(mtCloudSummary(st))} · ${esc(ceil)} · ${esc(st.flight_category)}</p>
    ${mtClouds(st)}`;
}

// The content for wind
function tfWindPop(items) {
  const w = items[tfPop.sel].state.wind;
  const summary = !w ? "No wind forecast" : w.calm ? "Calm"
    : `${w.variable ? "Variable direction" : `From ${fmtDeg(w.dir)}`} at ${tfSpeedText(w)}`;
  const gust = w && w.gust_kt ? ` · <span class="tf-gust">gusts ${esc(tfGustText(w))}</span>` : "";
  return `
    <p class="tf-pop-sum">${esc(summary)}${gust}</p>
    <div class="tf-mapslot"></div>
    ${tfVariableNote(items, w)}`;
}

// A short message when there is no single wind direction
function tfVariableNote(items, w) {
  let text = "";
  if (w && w.variable) text = "Variable wind: it can come from several directions.";
  else {
    const winds = items.filter((x) => x.state.wind && x.state.wind.dir != null);
    const dirs = [...new Set(winds.map((x) => fmtDeg(x.state.wind.dir)))];
    if (dirs.length > 1) text = `Several wind directions are forecast around this hour: ${dirs.join(", ")}.`;
  }
  return text ? `<p class="tf-pop-note">${esc(text)}</p>` : "";
}

// The moving wind on the pop-up's map, with gusts in red
function tfAnimate(pop) {
  if (!pop.map) return;
  const w = pop.items[pop.sel].state.wind;
  if (!w || w.calm || !w.speed_kt) { clearWind(pop.mapEl); return; }
  const dir = w.variable ? null : w.dir;
  const winds = [{ dir, speed_kt: w.speed_kt, rgb: WIND_BLUE }];
  if (w.gust_kt) winds.push({ dir, speed_kt: w.gust_kt, rgb: GUST_RED, gust: true });
  animateWind(pop.mapEl, winds);
}

// Runways and position of the airport whose TAF is shown, which can be a nearby one
async function tfAirport(icao) {
  if (icao === currentIcao()) return current;
  if (!tfAirportCache[icao]) {
    tfAirportCache[icao] = await getJson(`/api/airports/${encodeURIComponent(icao)}`);
  }
  return tfAirportCache[icao];
}

// The pop-up's map with the runways
async function tfWindMap(pop) {
  const station = tafState.data.station || {};
  let data;
  try { data = await tfAirport(tafState.station); } catch (e) {      // no runways, but the TAF has a position
    data = { airport: { latitude_deg: station.lat, longitude_deg: station.lon }, runways: [] };
  }
  if (tfPop !== pop) return;                              // closed in the meantime
  if (typeof L === "undefined" || data.airport.latitude_deg == null || data.airport.longitude_deg == null) {
    pop.mapEl.innerHTML = "<p class='pad'>The map could not be loaded.</p>";
    return;
  }
  pop.map = fixedMap(pop.mapEl, data.airport);
  addRunways(pop.map, data);
  tfAnimate(pop);
}

// Close the pop-up
function tfClosePop() {
  const box = $("#taf-dialog");
  if (box.open) box.close();                              // the close event tidies up
}
// Tidy up after closing
function tfPopClosed() {
  if (tfPop && tfPop.map) tfPop.map.remove();
  tfPop = null;
  $("#taf-dialog").innerHTML = "";
}

// ---------- nearby TAFs: drop-down and notice ----------
function tfDist(s) {
  const km = s.distance_km;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km · ${Math.round(km / 1.852)} NM · ${s.direction}`;
}
// An airport in the drop-down
function tfStationLabel(s) {
  const name = s.name ? ` ${s.name}` : "";
  if (s.origin) return `${s.icao}${name} — this airport`;
  if (s.distance_km == null) return `${s.icao}${name}`;
  return `${s.icao}${name} — ${tfDist(s)}`;
}
// The drop-down with nearby airports
function tfStationSelect(st) {
  const list = st.nearby.slice();
  if (st.station && !list.some((s) => s.icao === st.station)) list.unshift({ icao: st.station, name: "", distance_km: null });
  if (list.length < 2 && (!list.length || list[0].icao === st.origin)) return "";    // nothing else to choose from
  const opts = list.map((s) => `<option value="${esc(s.icao)}"${s.icao === st.station ? " selected" : ""}>${esc(tfStationLabel(s))}</option>`).join("");
  return `<select id="tf-station" class="tf-station" aria-label="Airport whose TAF is shown">${opts}</select>`;
}
// The line that says whose TAF this is, when it is not the airport's own
function tfNotice(st) {
  if (!st.station || !st.origin || st.station === st.origin || !current) return "";
  const s = st.nearby.find((x) => x.icao === st.station);
  const me = current.airport.icao_code || current.airport.ident;
  const own = st.originHasTaf ? "" : `${esc(me)} has no TAF of its own. `;
  const where = s && s.distance_km != null ? `, ${esc(tfDist(s))} from ${esc(me)}` : "";
  return `<p class="tf-notice">${own}Showing the TAF for <b>${esc(st.station)}</b>${s && s.name ? ` (${esc(s.name)})` : ""}${where}.</p>`;
}

// ---------- page ----------
const tfIssued = (t) => `Issued ${tfDay(t.issue_ms)} ${tfHour(t.issue_ms)} · ${mtAge({ obs_epoch: t.issue_ms / 1000 })}`;

// The title card with the drop-down and the local/UTC switch
function tfHeader(a, st) {
  if (st.status !== "ok") return airportHeader(a);
  const zone = (id, label) => `<button type="button" data-tf-zone="${id}" class="${st.utc === (id === "utc") ? "active" : ""}">${label}</button>`;
  return airportHeader(a, `<div class="mt-obs">
      <span id="tf-age" class="mt-age">${esc(tfIssued(st.data.taf))}</span>
      <div class="tf-seg">${zone("local", "Local")}${zone("utc", "UTC")}</div>
    </div>`);
}

// Everything below the title card
function tfBody(st) {
  const t = st.data.taf;
  const now = Date.now();
  let bins = t.bins.filter((b) => st.showPast || b.end > now);
  const expired = !bins.length;
  if (expired) bins = t.bins;
  return `
    <div class="tf-valid">
      <div>Valid <b>${esc(tfDate(t.valid_from))}</b> to <b>${esc(tfDate(t.valid_to))}</b>
        <span class="muted">${t.amended ? "· AMENDED" : ""}${t.corrected ? " · CORRECTED" : ""}</span></div>
      <div class="tf-ctl">
        ${expired ? "" : `<button type="button" class="tf-pastbtn" data-tf-past="1">${st.showPast ? "Hide past" : "Show past"}</button>`}
        ${tfStationSelect(st)}
      </div>
    </div>
    ${tfNotice(st)}
    ${expired ? `<p class="error note">This TAF has expired.</p>` : ""}
    ${tfTable(bins, now)}
    <div class="card"><h2>Original TAF · ${esc(st.station)}</h2><pre class="tf-raw">${esc(t.raw_formatted)}</pre></div>`;
}

// Where the data comes from
function tfSources() {
  const src = tafState.data && tafState.data.source;
  const when = src && src.retrieved_at ? `, retrieved ${mtClockStr(Date.parse(src.retrieved_at))}Z` : "";
  return `
    <div class="card sources">
      <h2>Sources</h2>
      <ul>
        <li><a href="https://aviationweather.gov/data/api/" target="_blank" rel="noopener">NOAA Aviation Weather Center, Data API</a> <span class="muted">— TAF${esc(when)}</span></li>
        <li><a href="https://ourairports.com/data/" target="_blank" rel="noopener">OurAirports</a> <span class="muted">— airport details, runways and coordinates</span></li>
        <li><a href="https://github.com/mourner/suncalc" target="_blank" rel="noopener">SunCalc algorithm</a> <span class="muted">— sunrise and sunset</span></li>
      </ul>
      <p class="disclaimer">Learning and planning aid only. Wind shear, icing and temperature groups appear only in the original TAF. Always read the official TAF, METAR and NOTAMs before flying.</p>
    </div>`;
}

// Draw the tab in its current state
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
  if (activeTab === "taf") renderTaf();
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

// The TAF of an airport, from the cache if it is recent. force: skip the cache and wait for the newest.
// onNewer is called later if the answer was an outdated one (see getWeather)
async function tfFetchTaf(icao, force, onNewer) {
  if (!/^[A-Z0-9]{4}$/.test(icao)) return { available: false, taf: null, raw: null };   // no ICAO code: no TAF of its own
  const hit = tafCache[icao];
  if (!force && hit && Date.now() - hit.at < TAF_TTL_MS) return hit.data;
  const keep = (data) => { tafCache[icao] = { at: Date.now(), data }; return data; };
  return keep(await getWeather(`/api/taf/${encodeURIComponent(icao)}`, force, (data) => { keep(data); onNewer(); }));
}

// The nearest airports with a TAF
async function tfFetchNear(origin) {
  const hit = nearCache[origin];
  if (hit && Date.now() - hit.at < NEAR_TTL_MS) return hit.data;
  const body = await getJson(`/api/taf/near/${encodeURIComponent(origin)}?limit=12`);
  nearCache[origin] = { at: Date.now(), data: body };
  return body;
}

// Load the TAF for the origin airport and the list of nearby airports with a TAF.
// If the origin has no TAF, move on to the nearest airport that does.
async function tfBegin(origin, force, quiet) {
  const st = tafState;
  const seq = ++st.seq;
  const stale = () => tafState !== st || st.seq !== seq;
  const newer = () => { if (!stale()) tfBegin(origin, false, true); };      // draw again, from the cache
  if (!quiet) { st.status = "loading"; tfRender(); }

  const nearP = tfFetchNear(origin).catch((e) => { st.nearError = e.message; return null; });
  let station = quiet && st.picked && st.station ? st.station : origin;   // a refresh keeps the airport you picked
  let data = null;
  let err = null;
  try { data = await tfFetchTaf(station, force, newer); } catch (e) { err = e; }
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
      try { data = await tfFetchTaf(station, force, newer); } catch (e) { err = e; }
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
    const data = await tfFetchTaf(icao, false, () => { if (!stale()) tfBegin(st.origin, false, true); });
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
  const origin = currentIcao();
  tfClosePop();
  tafState = {
    origin, station: null, status: origin ? "idle" : "unavailable", error: null, data: null, fetchedAt: 0,
    nearby: [], nearError: null, originHasTaf: false, picked: false, seq: tafState.seq + 1,
    utc: tafState.utc, showPast: tafState.showPast, renderedHour: 0,
  };
  if (origin && activeTab === "taf") tfBegin(origin, false, false);
  else tfRender();
}

// app.js calls this when the TAF tab is opened
function tafShown() {
  if (current && tafState.status === "idle") tafAirportChanged();
  renderTaf();
  if (tafState.origin && tafState.status === "ok" && Date.now() - tafState.fetchedAt > 10 * 60000) tfBegin(tafState.origin, true, true);
}

// Every so often: a new hour, the age of the TAF, and a new TAF
function tafTick() {
  if (activeTab !== "taf" || tafState.status !== "ok") return;
  if (Math.floor(Date.now() / 3600000) !== tafState.renderedHour) renderTaf();     // a new hour: "now" moves along
  else $("#tf-age").textContent = tfIssued(tafState.data.taf);
  if (Date.now() - tafState.fetchedAt > 10 * 60000) tfBegin(tafState.origin, true, true);
}
setInterval(tafTick, 60000);

document.addEventListener("click", (e) => {
  const cell = e.target.closest("[data-tf-pop]");
  if (cell) { tfOpenPop(cell.dataset.tfPop, Number(cell.dataset.tfBin)); return; }
  const mtab = e.target.closest("[data-tf-mtab]");
  if (mtab) { tfPop.sel = Number(mtab.dataset.tfMtab); tfRenderPop(); return; }
  if (e.target.closest("[data-tf-close]") || e.target.id === "taf-dialog") { tfClosePop(); return; }      // the dialog itself: its backdrop
  const zone = e.target.closest("[data-tf-zone]");
  if (zone) { tafState.utc = zone.dataset.tfZone === "utc"; renderTaf(); return; }
  if (e.target.closest("[data-tf-past]")) { tafState.showPast = !tafState.showPast; renderTaf(); return; }
  if (e.target.closest("[data-tf-retry]") && tafState.origin) tfBegin(tafState.origin, true, false);
});
document.addEventListener("change", (e) => {
  if (e.target.id === "tf-station") tfPick(e.target.value);
});
document.getElementById("taf-dialog").addEventListener("close", tfPopClosed);     // also after Escape
