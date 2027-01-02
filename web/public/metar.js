// METAR tab: decoded METAR, runway-aligned wind compass, cloud chart, sun diagram, temperatures.
// Loaded BEFORE app.js, so this file only defines things. It uses app.js helpers (current, currentIcao,
// activeTab) when its functions run, which is always after app.js has started.

const METAR_TTL_MS = 120000;
const metarCache = {};
let metarState = { icao: null, status: "idle", error: null, reports: [], station: null, source: null, fetchedAt: 0, selected: 0, rwy: null };

// Compass style: runway horizontal (false) or north at the top (true). Remembered in this browser.
const MT_NORTH_KEY = "aviation.northup.v1";
let mtNorthUp = loadStored(MT_NORTH_KEY, 0) === 1;

const MT_CAT = { VFR: { color: "#2e9d57" }, MVFR: { color: "#2f7de1" }, IFR: { color: "#e04a4a" }, LIFR: { color: "#a233c6" } };
const MT_NO_CAT = { color: "#6c7a89" };             // the report does not say enough for a category
// Minutes since the last METAR
const MT_FADED = 60, MT_OLD = 90, MT_DOWN = 150, MT_CLOSED = 240;
const MT_CLOUD = { FEW: "#9fd3ff", SCT: "#86d9a0", BKN: "#ffcb6b", OVC: "#ff8f8f", VV: "#c79bff" };
const MT_OKTAS = { FEW: [1, 2], SCT: [3, 4], BKN: [5, 7], OVC: [8, 8] };
const MT_SKY = {
  CAVOK: "CAVOK",
  NSC: "NSC",
  SKC: "Sky clear",
  CLR: "No cloud detected below 12,000 ft",
  NCD: "No cloud detected",
};

// ---------- small helpers ----------
// Relative humidity in percent from temperature and dew point (Magnus formula)
const mtRH = (t, td) => (100 * Math.exp((17.625 * td) / (243.04 + td))) / Math.exp((17.625 * t) / (243.04 + t));

// Flight category from the visibility in metres
function mtVisCat(m) {
  if (m == null) return "VFR";
  return m < 1609 ? "LIFR" : m < 4828 ? "IFR" : m <= 8047 ? "MVFR" : "VFR";
}
// Flight category from the ceiling in feet
function mtCeilCat(ft) {
  if (ft == null) return "VFR";
  return ft < 500 ? "LIFR" : ft < 1000 ? "IFR" : ft <= 3000 ? "MVFR" : "VFR";
}
// Visibility as text
function mtVis(rep) {
  const m = rep.visibility_m;
  if (m == null) return "—";
  if (rep.visibility_plus) return m >= 9999 ? "10 km+" : `${(m / 1000).toFixed(1)} km+`;
  if (m >= 1000) {
    const km = m / 1000;
    return `${Number.isInteger(km) ? km : km.toFixed(1)} km`;
  }
  return `${Math.round(m / 50) * 50} m`;
}
// Time zone of the airport: {name, abbr, offset_minutes}, or null
function mtTz() {
  return current && current.airport.timezone ? current.airport.timezone : null;
}
// A time as HH:MM in a time zone, UTC if none is given
function mtClockStr(ms, tzName) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tzName || "UTC", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}
// A report in the drop-down: 24 Dec 18:20Z · METAR
function mtObsLabel(rep) {
  const d = new Date(rep.obs_epoch * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z · ${rep.type || "METAR"}`;
}
// How old a report is
function mtAge(rep) {
  const min = Math.round((Date.now() - rep.obs_epoch * 1000) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ${pad(min % 60)} min ago`;
  return "old report";
}
// How a flight category looks at the age of its report, on the map, in its panel and on the dashboard: the background
// fades for an hour, then grey means that updates have stopped and black that the airport has probably closed
function mtLook(category, epoch) {
  const min = Math.max(0, (Date.now() / 1000 - epoch) / 60);
  if (min >= MT_CLOSED) return { down: true, style: "background:#11161c;color:#fff" };
  if (min >= MT_DOWN) return { down: true, style: "background:#7b8794;color:#fff" };
  const cat = MT_CAT[category];
  if (!cat) return { down: false, style: "background:#fff;color:#4a5560" };
  const part = Math.round(100 - 55 * Math.min(1, min / MT_FADED));
  return { down: false, style: `background:color-mix(in srgb, ${cat.color} ${part}%, #8d98a4);color:#fff` };      // towards grey, so that white text stays readable
}
// The sky when there are no layers. NSC reads as CAVOK, except when low visibility or weather would make that wrong
function mtSkyText(rep) {
  const good = (rep.visibility_m == null || rep.visibility_m >= 9999) && !(rep.weather || []).length;
  return MT_SKY[rep.sky_code === "NSC" && good ? "CAVOK" : rep.sky_code] || "No cloud reported";
}
// All cloud layers on one line
function mtCloudSummary(rep) {
  const parts = (rep.clouds || []).map((c) => `${c.cover}${c.base_ft != null ? " " + fmtNum(c.base_ft) : ""}`);
  if (rep.vv_ft != null) parts.push(`VV ${fmtNum(rep.vv_ft)}`);
  return parts.length ? parts.join(", ") : mtSkyText(rep);
}

// Airfield pressure and altitudes from QNH and the airfield elevation (ISA formulas)
function mtAtmos(rep) {
  const elevFt = current ? current.airport.elevation_ft : null;
  if (rep.qnh_hpa == null || elevFt == null) return null;
  const qfe = rep.qnh_hpa * Math.pow(1 - 2.25577e-5 * elevFt * 0.3048, 5.25588);
  const pa = 145366.45 * (1 - Math.pow(qfe / 1013.25, 0.190284));
  let da = null;
  if (rep.temp_c != null) da = pa + 120 * (rep.temp_c - (15 - 1.98 * (pa / 1000)));
  return { qfe, pa, da };
}

// Wind chill in °C (Canadian and US formula), or null when it does not apply
function mtWindChill(t, kt) {
  const v = kt * 1.852;
  if (t == null || t > 10 || v <= 4.8) return null;
  return 13.12 + 0.6215 * t - 11.37 * Math.pow(v, 0.16) + 0.3965 * t * Math.pow(v, 0.16);
}

// Simplified carb-icing indication. NOT the official CAA/FAA chart.
function mtCarb(t, td, wxs) {
  if (t == null || td == null) return null;
  const rh = mtRH(t, td);
  let level = 0;
  if (t >= -5 && t <= 25 && rh >= 60) level = 3;
  else if (t >= -10 && t <= 30 && rh >= 45) level = 2;
  else if (t >= -10 && t <= 30 && rh >= 30) level = 1;
  const wet = (wxs || []).some((w) => /rain|drizzle|snow|mist|fog|thunderstorm|hail|ice pellets|shower/i.test(w.text));
  if (wet && t >= -10 && t <= 30 && level < 3) level += 1;
  return [
    { label: "Low", color: "#2e9d57" },
    { label: "Low", color: "#2e9d57" },
    { label: "Medium", color: "#e08a1a" },
    { label: "High", color: "#e04a4a" },
  ][level];
}

// ---------- runways and wind components ----------
// Both ends of every runway: [{ident, opp, hdg, approx}]
function mtRunwayEnds(runways) {
  const out = [];
  runways.forEach((r) => {
    [["le", "he"], ["he", "le"]].forEach(([a, b]) => {
      const ident = r[`${a}_ident`];
      if (!ident) return;
      let hdg = r[`${a}_heading_deg_true`];
      let approx = false;
      if (hdg == null) {
        const m = /^(\d{1,2})/.exec(ident);
        if (!m) return;
        hdg = (Number(m[1]) % 36) * 10;     // no heading in the data: use the runway number
        approx = true;
      }
      out.push({ ident, opp: r[`${b}_ident`] || "", hdg, approx });
    });
  });
  return out;
}

// Head- and crosswind for a runway heading: {rel, hour, side, hw, cw, gust}. A negative hw is a tailwind
function mtComponents(w, hdg) {
  if (!w || w.dir == null || !w.speed_kt) return null;
  const rel = ((w.dir - hdg + 540) % 360) - 180;      // wind direction relative to the nose: + from the right
  const calc = (s) => ({ hw: s * Math.cos(rel * RAD), cw: Math.abs(s * Math.sin(rel * RAD)) });
  const hour = ((Math.round(rel / 30) % 12) + 12) % 12 || 12;
  return { rel, hour, side: rel > 0 ? "right" : "left", ...calc(w.speed_kt), gust: w.gust_kt ? calc(w.gust_kt) : null };
}

// The runway end to show: the one asked for (wanted), else the one with the most headwind (best)
function mtPickEnd(ends, rep, wanted) {
  if (!ends.length) return { end: null, best: null };
  let best = null;
  const w = rep.wind;
  if (w && w.dir != null && w.speed_kt) {
    let top = -Infinity;
    ends.forEach((e) => {
      const c = mtComponents(w, e.hdg);
      if (c && c.hw > top) { top = c.hw; best = e.ident; }
    });
  }
  const chosen = ends.find((e) => e.ident === wanted) || ends.find((e) => e.ident === best) || ends[0];
  return { end: chosen, best };
}

// ---------- compass ----------
// A runway from above, lying horizontally around the middle c: tarmac with a thin white edge, threshold bars, centre line
const RWY_LONG = 176, RWY_WIDE = 30;
function mtRunway(c) {
  const x = c - RWY_LONG / 2, y = c - RWY_WIDE / 2, bars = 6, step = (RWY_WIDE - 4) / bars;
  let s = `<rect x="${x}" y="${y}" width="${RWY_LONG}" height="${RWY_WIDE}" class="cmp-rwy"/>`;
  for (let i = 0; i < bars; i++) {
    [x + 3, x + RWY_LONG - 18].forEach((bx) => { s += `<rect x="${bx}" y="${(y + 2 + i * step + 0.6).toFixed(1)}" width="15" height="${(step - 1.2).toFixed(1)}" class="cmp-bar"/>`; });
  }
  return `${s}<line x1="${c - 34}" y1="${c}" x2="${c + 34}" y2="${c}" class="cmp-centre"/>`;
}
// The number at the left end, as a pilot landing from the left reads it. A letter (27R) stands before the number
function mtRunwayNumber(c, ident) {
  const m = /^(\d{1,2})([A-Z]?)$/.exec(ident || ""), x = c - RWY_LONG / 2;
  const text = (at, t, cls = "") => `<text transform="translate(${at} ${c}) rotate(90)" class="cmp-num${cls}">${esc(t)}</text>`;
  if (!m) return ident ? text(x + 27, ident, " small") : "";
  return m[2] ? text(x + 26, m[2], " lettered") + text(x + 41, m[1], " lettered") : text(x + 28, m[1]);
}

// The runway is horizontal, or with northUp the north is at the top
function mtCompass(w, end, northUp) {
  const S = 340, c = S / 2, R = 128;
  const H = end && !northUp ? end.hdg : 90;      // the heading that points to the right of the picture (90 = north up)
  const f = (n) => n.toFixed(1);
  const pt = (b, r) => {
    const a = (b - H) * RAD;   // screen angle, clockwise from "right"
    return [c + r * Math.cos(a), c + r * Math.sin(a)];
  };
  let s = `<svg viewBox="28 28 ${S - 56} ${S - 56}" class="mt-cmp" role="img" aria-label="Wind compared with the runway">`;
  s += `<circle cx="${c}" cy="${c}" r="${R}" class="cmp-ring"/>`;
  for (let b = 0; b < 360; b += 10) {
    const major = b % 30 === 0;
    const [x1, y1] = pt(b, R), [x2, y2] = pt(b, R - (major ? 13 : 6));
    s += `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" class="cmp-tick${major ? " major" : ""}"/>`;
    if (major) {
      const letter = { 0: "N", 90: "E", 180: "S", 270: "W" }[b];
      const [tx, ty] = pt(b, R - 29);
      s += `<text x="${f(tx)}" y="${f(ty)}" class="cmp-lbl${letter ? " cardinal" : ""}">${letter || pad(b / 10)}</text>`;
    }
  }
  if (w && w.var_from != null && w.var_to != null) {   // variable wind sector, clockwise from var_from to var_to
    const [x1, y1] = pt(w.var_from, R + 9), [x2, y2] = pt(w.var_to, R + 9);
    const span = (w.var_to - w.var_from + 360) % 360;
    s += `<path d="M${f(x1)} ${f(y1)} A${R + 9} ${R + 9} 0 ${span > 180 ? 1 : 0} 1 ${f(x2)} ${f(y2)}" class="cmp-var"/>`;
  }
  if (end) s += `<g transform="rotate(${f(end.hdg - H)} ${c} ${c})">${mtRunway(c)}</g>`;
  if (w && w.dir != null && w.speed_kt) {
    const a = (w.dir - H) * RAD;
    const ux = Math.cos(a), uy = Math.sin(a);          // towards where the wind comes FROM
    const arrow = (v, cls) => {
      const L = Math.min(2 * (R - 20), 34 + v * 6);
      const x0 = c + (ux * L) / 2, y0 = c + (uy * L) / 2;      // tail (upwind)
      const x1 = c - (ux * L) / 2, y1 = c - (uy * L) / 2;      // tip (downwind)
      const hx = -ux, hy = -uy, nx = -hy, ny = hx;
      const bx = x1 - hx * 20, by = y1 - hy * 20;
      return `<line x1="${f(x0)}" y1="${f(y0)}" x2="${f(bx)}" y2="${f(by)}" class="${cls}"/>
        <path d="M${f(x1)} ${f(y1)} L${f(bx + nx * 11)} ${f(by + ny * 11)} L${f(bx - nx * 11)} ${f(by - ny * 11)}Z" class="${cls} head"/>`;
    };
    if (w.gust_kt && w.gust_kt > w.speed_kt) s += arrow(w.gust_kt, "cmp-gust");
    s += arrow(w.speed_kt, "cmp-wind");
  }
  // The runway numbers go on last, so the arrow never hides them
  if (end) s += `<g transform="rotate(${f(end.hdg - H)} ${c} ${c})">${mtRunwayNumber(c, end.ident)}<g transform="rotate(180 ${c} ${c})">${mtRunwayNumber(c, end.opp)}</g></g>`;
  return s + "</svg>";
}

// The same wind on a clock face, with the aircraft in the middle: 12 o'clock is straight ahead
function mtClock(comp) {
  const S = 112, c = S / 2, R = 44, f = (n) => n.toFixed(1);
  let s = `<svg viewBox="0 0 ${S} ${S}" class="mt-clock" role="img" aria-label="Wind direction as a clock position">`;
  s += `<circle cx="${c}" cy="${c}" r="${R}" class="clk-ring"/>`;
  for (let h = 1; h <= 12; h++) {
    const a = (h * 30 - 90) * RAD, major = h % 3 === 0, r2 = R - (major ? 8 : 4);
    s += `<line x1="${f(c + R * Math.cos(a))}" y1="${f(c + R * Math.sin(a))}" x2="${f(c + r2 * Math.cos(a))}" y2="${f(c + r2 * Math.sin(a))}" class="clk-tick"/>`;
    if (major) s += `<text x="${f(c + (R - 17) * Math.cos(a))}" y="${f(c + (R - 17) * Math.sin(a))}" class="clk-num">${h}</text>`;
  }
  s += `<path d="M${c} ${c - 13} L${c + 7} ${c + 9} L${c} ${c + 5} L${c - 7} ${c + 9}Z" class="clk-plane"/>`;
  if (comp) {
    const a = (comp.rel - 90) * RAD;      // 12 o'clock = straight ahead
    s += `<line x1="${f(c + 15 * Math.cos(a))}" y1="${f(c + 15 * Math.sin(a))}" x2="${f(c + (R - 4) * Math.cos(a))}" y2="${f(c + (R - 4) * Math.sin(a))}" class="clk-hand"/>`;
    s += `<circle cx="${f(c + (R - 2) * Math.cos(a))}" cy="${f(c + (R - 2) * Math.sin(a))}" r="5" class="clk-dot"/>`;
  }
  return s + "</svg>";
}

// The wind in a few words
function mtWindText(w) {
  if (w.calm) return "Calm";
  const gust = w.gust_kt ? `, gusting ${w.gust_kt} kt` : "";
  if (w.variable) return `Variable at ${w.speed_kt} kt${gust}`;
  return w.dir == null ? "Wind not reported" : `${fmtDeg(w.dir)} at ${w.speed_kt} kt${gust}`;
}

// The card with the compass on the left; beside it the wind components, the clock and the runway buttons
function mtWindCard(rep, ends, end, best) {
  const w = rep.wind || {};
  const comp = end ? mtComponents(w, end.hdg) : null;
  let parts;
  if (!end) {
    parts = `<p class="muted">No runway data for this airport, so no wind components can be worked out.</p>`;
  } else if (!comp) {
    parts = `<p class="muted">${w.calm ? "No crosswind or headwind." : "No usable wind direction, so no components."}</p>`;
  } else {
    // One component: CW, HW or TW, in steady wind and in gusts
    const row = (key, name, kt, gustKt) => `
      <div class="mt-comp-row${key === "TW" ? " tail" : ""}" title="${name}"><span class="mt-k">${key}</span><span class="mt-v">${Math.abs(Math.round(kt))} kt</span>
        ${gustKt == null ? "" : `<span class="mt-gust">gusts ${Math.abs(Math.round(gustKt))} kt</span>`}</div>`;
    const tail = Math.round(comp.hw) < 0, gust = comp.gust || {};
    parts = `
      <div class="mt-parts">
        <div>${row("CW", "Crosswind", comp.cw, gust.cw)}${row(tail ? "TW" : "HW", tail ? "Tailwind" : "Headwind", comp.hw, gust.hw)}</div>
        <div class="mt-clockbox" title="Clock rule: 1 o'clock is about half the wind as crosswind, 2 o'clock roughly 90%, 3 o'clock all of it.">
          ${mtClock(comp)}<div class="mt-clocktxt">Wind from your ${comp.hour} o'clock</div></div>
      </div>`;
  }
  const buttons = ends.map((e) =>
    `<button type="button" class="mt-rwybtn${end && e.ident === end.ident ? " active" : ""}" data-mt-rwy="${esc(e.ident)}"${e.ident === best ? ' title="Most headwind"' : ""}>${esc(e.ident)}${e.ident === best ? " ★" : ""}</button>`).join("");
  return `
    <div class="card">
      <h2>Wind and runway</h2>
      <div class="mt-wind-body">
        <div class="mt-cmp-wrap">
          <button type="button" class="mt-north${mtNorthUp ? " active" : ""}" data-mt-north aria-pressed="${mtNorthUp}" title="${mtNorthUp ? "Turn the dial so the runway is horizontal" : "Turn the dial so north is at the top"}"><svg viewBox="0 0 12 14" aria-hidden="true"><path d="M6 1L11 13L6 10L1 13Z"/></svg>North</button>
          ${mtCompass(w, end, mtNorthUp)}
        </div>
        <div class="mt-comp">
          <div><div class="mt-windtext">${esc(mtWindText(w))}</div>
            ${end ? `<div class="muted">Runway ${esc(end.ident)} · ${fmtDeg(end.hdg)} true${end.approx ? " (from the runway number)" : ""}</div>` : ""}</div>
          ${parts}
          <div class="mt-rwys">${buttons}</div>
        </div>
      </div>
    </div>`;
}

// The weather at a glance, for the map's airport panel and the dashboard
function mtConditions(rep) {
  const look = mtLook(rep.flight_category, rep.obs_epoch);
  const dot = (cat, known = true) => `<i style="background:${look.down || !known ? MT_NO_CAT.color : MT_CAT[cat].color}"></i>`;
  return `
    <div class="cond">
      <span class="cond-cat" style="${look.style}">${esc(rep.flight_category)}</span>
      <div class="cond-lim"><span title="Visibility">${dot(mtVisCat(rep.visibility_m), rep.visibility_m != null)}${esc(mtVis(rep))}</span>
        <span title="Ceiling">${dot(mtCeilCat(rep.ceiling_ft))}${rep.ceiling_ft != null ? `${fmtNum(rep.ceiling_ft)} ft` : "None"}</span></div>
      <span class="cond-ico" title="${esc(tfWxLine(rep))}">${tfIcon(tfIconKind(rep))}</span>
      <b class="cond-temp">${rep.temp_c != null ? `${rep.temp_c} °C` : "—"}</b>
    </div>`;
}

// ---------- cloud chart: one cloud per okta ----------
function mtCloudChart(rep) {
  const W = 640, H = 280, L = 64, R = 116, T = 30, B = 10;
  const pw = W - L - R, ph = H - T - B;
  const layers = (rep.clouds || []).filter((c) => c.base_ft != null && MT_OKTAS[c.cover]);
  const vv = rep.vv_ft != null ? rep.vv_ft : null;
  const top = Math.max(0, vv || 0, ...layers.map((c) => c.base_ft));
  const anyLayer = layers.length > 0 || vv != null;
  const maxFt = anyLayer
    ? [2000, 3000, 5000, 8000, 10000, 15000, 20000, 30000, 45000].find((v) => v >= Math.max(top * 1.3, 1500)) || 45000
    : 5000;
  const step = [250, 500, 1000, 2000, 2500, 5000, 10000].find((s) => maxFt / s <= 6);
  const y = (ft) => T + ph - (ft / maxFt) * ph;
  const f = (n) => n.toFixed(1);
  const ceilLayer = layers.filter((c) => c.cover === "BKN" || c.cover === "OVC").sort((p, q) => p.base_ft - q.base_ft)[0];
  const chips = [];

  const ownCloud = sketchUrl("weather/okta");
  let s = `<svg viewBox="0 0 ${W} ${H}" class="mt-chart" role="img" aria-label="Cloud layers above the airfield">
    <defs><symbol id="mt-cloud-sym" viewBox="0 0 60 36">${ownCloud ? `<image href="${ownCloud}" width="60" height="36"/>` : `<circle cx="17" cy="25" r="10"/><circle cx="30" cy="17" r="14"/><circle cx="44" cy="24" r="11"/><rect x="10" y="24" width="42" height="12" rx="6"/>`}</symbol></defs>`;
  for (let ft = 0; ft <= maxFt; ft += step) {
    s += `<line x1="${L}" y1="${f(y(ft))}" x2="${L + pw}" y2="${f(y(ft))}" class="mt-gl"/><text x="${L - 8}" y="${f(y(ft))}" class="mt-ax" text-anchor="end">${fmtNum(ft)}</text>`;
  }
  s += `<text x="${L - 8}" y="${T - 18}" class="mt-ax" text-anchor="end">ft</text>`;
  s += `<rect x="${L}" y="${f(y(0))}" width="${pw}" height="6" class="mt-ground"/>`;

  if (vv != null) {
    s += `<rect x="${L}" y="${f(y(vv))}" width="${pw}" height="${f(y(0) - y(vv))}" class="mt-vv"/>`;
    chips.push({ y: y(vv), col: MT_CLOUD.VV, text: `VV ${fmtNum(vv)}` });
  }
  const sw = pw / 8, cw = Math.min(sw - 3, 58), ch = cw * 0.6;
  [...layers].sort((p, q) => q.base_ft - p.base_ft).forEach((c) => {     // highest first, so lower layers draw on top
    const col = MT_CLOUD[c.cover], [lo, hi] = MT_OKTAS[c.cover], yb = y(c.base_ft);
    s += `<line x1="${L}" y1="${f(yb)}" x2="${L + pw}" y2="${f(yb)}" class="mt-base${c === ceilLayer ? " ceil" : ""}" stroke="${col}"/>`;
    for (let i = 0; i < hi; i++) {
      const x = L + i * sw + (sw - cw) / 2;
      s += `<use href="#mt-cloud-sym" x="${f(x)}" y="${f(yb - ch)}" width="${f(cw)}" height="${f(ch)}" fill="${col}" class="mt-cloud${i >= lo ? " faint" : ""}"/>`;
    }
    chips.push({ y: yb, col, text: `${c.cover} ${fmtNum(c.base_ft)}${c.type ? " " + c.type : ""}` });
  });
  chips.sort((p, q) => p.y - q.y);
  for (let i = 1; i < chips.length; i++) if (chips[i].y - chips[i - 1].y < 20) chips[i].y = chips[i - 1].y + 20;
  for (let i = chips.length - 1, max = H - 12; i >= 0; i--, max -= 20) chips[i].y = Math.min(chips[i].y, max);   // stay inside the picture
  chips.forEach((c) => {
    const w = 18 + c.text.length * 6.6;
    s += `<rect x="${f(W - w - 2)}" y="${f(c.y - 9)}" width="${f(w)}" height="18" rx="9" fill="${c.col}"/><text x="${f(W - w / 2 - 2)}" y="${f(c.y)}" class="mt-chip">${esc(c.text)}</text>`;
  });
  if (!anyLayer) {
    s += `<text x="${L + pw / 2}" y="${f(T + ph / 2)}" class="mt-empty">${esc(mtSkyText(rep))}</text>`;
  }
  return s + "</svg>";
}

// What the colours in the chart mean
const mtCloudLegend = () => [["FEW", "1–2"], ["SCT", "3–4"], ["BKN", "5–7"], ["OVC", "8 oktas"]]
  .map(([k, v]) => `<span class="mt-leg"><i style="background:${MT_CLOUD[k]}"></i>${k} ${v}</span>`).join("");

// The chart with its legend, which is centred below the plot itself
const mtClouds = (rep) => `<div class="mt-clouds">${mtCloudChart(rep)}<div class="mt-legend">${mtCloudLegend()}</div></div>`;

// ---------- sun (SunCalc algorithm) ----------
const MT_SUN = (() => {
  const DAY = 86400000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009, E = RAD * 23.4397;
  const toJ = (ms) => ms / DAY - 0.5 + J1970;
  const fromJ = (j) => (j + 0.5 - J1970) * DAY;
  function base(ms, lon) {
    const lw = RAD * -lon, d = toJ(ms) - J2000;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = RAD * (357.5291 + 0.98560028 * ds);
    const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + RAD * 102.9372 + Math.PI;
    return { lw, n, M, L, dec: Math.asin(Math.sin(E) * Math.sin(L)), jn: J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L) };
  }
  function times(ms, lat, lon, hDeg) {
    const b = base(ms, lon), phi = RAD * lat;
    const cosw = (Math.sin(RAD * hDeg) - Math.sin(phi) * Math.sin(b.dec)) / (Math.cos(phi) * Math.cos(b.dec));
    const noon = fromJ(b.jn);
    if (cosw > 1) return { polar: "night", noon, dec: b.dec };
    if (cosw < -1) return { polar: "day", noon, dec: b.dec };
    const w = Math.acos(cosw);
    const a = J0 + (w + b.lw) / (2 * Math.PI) + b.n;
    const jset = J2000 + a + 0.0053 * Math.sin(b.M) - 0.0069 * Math.sin(2 * b.L);
    return { rise: fromJ(b.jn - (jset - b.jn)), set: fromJ(jset), noon, dec: b.dec };
  }
  return { times };
})();

// The sun through the day, with sunrise, sunset and twilight
function mtSun() {
  const a = current.airport;
  if (a.latitude_deg == null || a.longitude_deg == null) return `<p class="muted">No coordinates for this airport.</p>`;
  const lat = a.latitude_deg, lon = a.longitude_deg;
  const tz = mtTz();
  const tzName = tz ? tz.name : "UTC", off = tz ? tz.offset_minutes : 0;
  const HOUR = 3600000, DAY = 24 * HOUR;
  const now = Date.now();
  const dayStart = Math.floor((now + off * 60000) / DAY) * DAY - off * 60000;   // local midnight
  const probe = dayStart + DAY / 2;
  const sun = MT_SUN.times(probe, lat, lon, -0.833);
  const civ = MT_SUN.times(probe, lat, lon, -6);
  const fmt = (ms) => mtClockStr(ms, tzName);
  const dur = (ms) => {
    const min = Math.round(ms / 60000);
    return `${Math.floor(min / 60)} h ${pad(min % 60)} min`;
  };

  // A bell curve around solar noon. Its width is chosen so that it crosses the horizon exactly at sunrise and
  // sunset. Times along the bottom are exact; the height is only for looks, not the sun's true elevation.
  const W = 480, H = 190, L = 16, pw = W - 2 * L, top = 26, bottom = 150;
  const HZ = { day: 0, night: 1.12 }[sun.polar] ?? 0.36;         // height of the horizon, as a part of the bell
  const sigma = sun.polar ? 4.5 * HOUR : (sun.set - sun.rise) / 2 / Math.sqrt(2 * Math.log(1 / HZ));
  const xOf = (ms) => L + ((ms - dayStart) / DAY) * pw;
  const bell = (ms) => Math.exp(-(((ms - sun.noon) / sigma) ** 2) / 2);
  const yAt = (h) => bottom - h * (bottom - top);
  const f1 = (n) => n.toFixed(1);
  let curve = "";
  for (let i = 0; i <= 144; i++) {
    const ms = dayStart + (i * DAY) / 144;
    curve += `${i ? "L" : "M"}${f1(xOf(ms))} ${f1(yAt(bell(ms)))}`;
  }
  const y0 = yAt(HZ);

  let marks = "";
  if (!sun.polar) {
    [[sun.rise, "Sunrise"], [sun.set, "Sunset"]].forEach(([ms, name]) => {
      marks += `<circle cx="${f1(xOf(ms))}" cy="${f1(y0)}" r="4" class="sun-dot"><title>${name} ${fmt(ms)}</title></circle>`;
    });
  }
  let ticks = "";
  for (let h = 0; h <= 24; h += 6) {
    const x = L + (h / 24) * pw, anchor = h === 0 ? "start" : h === 24 ? "end" : "middle";
    ticks += `<text x="${f1(x)}" y="${H - 14}" class="sun-lbl" text-anchor="${anchor}">${pad(h)}:00</text>`;
  }
  const up = sun.polar ? sun.polar === "day" : now >= sun.rise && now < sun.set;
  const xn = xOf(now), yn = yAt(bell(now));
  const own = sketchUrl(up ? "weather/sun" : "weather/moon");
  const icon = own ? `<image href="${own}" x="${f1(xn - 19)}" y="${f1(yn - 19)}" width="38" height="38"/>` : up
    ? `<circle cx="${f1(xn)}" cy="${f1(yn)}" r="19" class="sun-halo"/><circle cx="${f1(xn)}" cy="${f1(yn)}" r="9" class="sun-ico"/>`
    : `<circle cx="${f1(xn)}" cy="${f1(yn)}" r="15" class="moon-halo"/><path d="M${f1(xn + 2)} ${f1(yn - 8)}a8 8 0 1 0 6 12a7 7 0 0 1 -6 -12z" class="moon-ico"/>`;
  const svg = `<svg viewBox="0 0 ${W} ${H}" class="mt-chart mt-sun" role="img" aria-label="The sun through the day">
    <defs>
      <linearGradient id="sun-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffc83d" stop-opacity="0.6"/><stop offset="1" stop-color="#ff8a3d" stop-opacity="0.12"/></linearGradient>
      <clipPath id="sun-above"><rect width="${W}" height="${f1(Math.min(y0, bottom))}"/></clipPath>
      <clipPath id="sun-below"><rect y="${f1(y0)}" width="${W}" height="${H}"/></clipPath>
    </defs>
    <path d="${curve}L${W - L} ${bottom}L${L} ${bottom}Z" fill="url(#sun-grad)" clip-path="url(#sun-above)"/>
    <line x1="${L}" y1="${f1(y0)}" x2="${W - L}" y2="${f1(y0)}" class="sun-hz"/>
    <path d="${curve}" class="sun-curve" clip-path="url(#sun-above)"/><path d="${curve}" class="sun-curve night" clip-path="url(#sun-below)"/>
    ${marks}${ticks}${icon}</svg>`;

  let facts, next = "";
  if (sun.polar) {
    facts = `<p class="mt-sunnote">The sun stays ${sun.polar === "day" ? "above" : "below"} the horizon all day.</p>`;
  } else {
    const fact = (label, value) => `<div><span>${label}</span><b>${value}</b></div>`;
    facts = `<div class="mt-sunfacts">${fact("Sunrise", fmt(sun.rise))}${fact("Daylight", dur(sun.set - sun.rise))}${fact("Sunset", fmt(sun.set))}</div>`;
    if (now < sun.rise) next = `Sunrise in ${dur(sun.rise - now)}`;
    else if (now < sun.set) next = `Sunset in ${dur(sun.set - now)}`;
    else {
      const tomorrow = MT_SUN.times(probe + DAY, lat, lon, -0.833);
      if (!tomorrow.polar) next = `Sunrise tomorrow at ${fmt(tomorrow.rise)}`;
    }
  }
  const twilight = civ.polar ? "" : `Civil twilight ${fmt(civ.rise)} – ${fmt(civ.set)}`;
  return `${svg}${facts}
    <p class="mt-sunnote">${[next, twilight].filter(Boolean).join(" · ")}</p>
    <p class="mt-sunnote muted">Local time at the airport (${esc(tzName)})</p>`;
}

// ---------- boxes, temperatures, raw METAR, sources ----------
// Pastel blue (cold) to pastel red (hot), neutral at 15 °C: [°C, [red, green, blue]]
const MT_TEMP_COLORS = [[-15, [127, 168, 236]], [0, [163, 196, 243]], [15, [216, 217, 230]], [25, [243, 192, 182]], [35, [238, 143, 136]]];
// The background of the temperature card, with dark text because the colours are light
function mtTempColor(t) {
  if (t == null) return "var(--line)";
  const last = MT_TEMP_COLORS.length - 1, c = Math.max(MT_TEMP_COLORS[0][0], Math.min(MT_TEMP_COLORS[last][0], t));
  const i = Math.min(last - 1, MT_TEMP_COLORS.findLastIndex(([at]) => at <= c));
  const [[t0, a], [t1, b]] = [MT_TEMP_COLORS[i], MT_TEMP_COLORS[i + 1]], part = (c - t0) / (t1 - t0);
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * part)).join(" ")});color:#14202b`;
}

// The colour of a card for one report. The title bar of its graph (trend.js) has the same one
function mtCardColor(rep, kind) {
  if (kind === "visibility") return MT_CAT[mtVisCat(rep.visibility_m)].color;
  if (kind === "ceiling") return MT_CAT[mtCeilCat(rep.ceiling_ft)].color;
  if (["temperature", "dewpoint", "humidity"].includes(kind)) return mtTempColor(rep.temp_c);
  const w = rep.wind || {};
  if (kind !== "wind" || w.speed_kt == null) return "var(--line)";
  const topKt = Math.max(w.speed_kt, w.gust_kt || 0);
  return topKt >= 25 ? MT_CAT.IFR.color : topKt >= 15 ? "#d98a1c" : MT_CAT.VFR.color;
}

function mtBoxes(rep) {
  const cat = MT_CAT[rep.flight_category] || MT_NO_CAT;
  const wx = (rep.weather || []).map((x) => x.text);
  const catSub = wx.join(" · ") || (rep.flight_category === "VFR" ? "No restrictions" : rep.flight_category ? "No significant weather" : "Visibility not reported");

  const w = rep.wind || {};
  let wVal, wDir, wSub = "";
  if (w.calm) { wVal = "Calm"; wDir = "0 kt"; }
  else if (w.speed_kt == null) { wVal = "—"; wDir = "Not reported"; }
  else {
    wVal = `${w.speed_kt} kt`;
    wDir = w.variable ? "Variable" : fmtDeg(w.dir);
    wSub = [w.var_from != null ? `${fmtDeg(w.var_from)} – ${fmtDeg(w.var_to)}` : "", w.gust_kt ? `gusts ${w.gust_kt} kt` : ""].filter(Boolean).join(" · ");
  }
  const ceilVal = rep.ceiling_ft != null ? `${fmtNum(rep.ceiling_ft)} ft` : "None";
  const t = rep.temp_c;
  const qnh = rep.qnh_hpa;
  // With a trend (see trend.js) the card is a button that opens the graph
  const box = (col, val, title, sub, trend) => {
    const inner = `<span class="mt-val" style="background:${col}">${val}</span><span class="mt-sub"><b>${title}</b>${sub ? `<span>${sub}</span>` : ""}</span>`;
    return trend ? `<button type="button" class="mt-box" data-trend="${trend}" title="Show the trend">${inner}</button>` : `<div class="mt-box">${inner}</div>`;
  };
  return `<div class="mt-boxes">
    ${box(cat.color, esc(rep.flight_category), esc(catSub))}
    ${box(mtCardColor(rep, "wind"), esc(wVal), esc(wDir), esc(wSub), "wind")}
    ${box(mtCardColor(rep, "visibility"), esc(mtVis(rep)), "Visibility", "", "visibility")}
    ${box(mtCardColor(rep, "ceiling"), esc(ceilVal), "Ceiling", "", "ceiling")}
    ${box(mtCardColor(rep, "temperature"), t != null ? `${t} °C` : "—", "Temperature", "", "temperature")}
    ${box(mtCardColor(rep, "qnh"), qnh != null ? `${qnh} hPa` : "—", "QNH", "", "qnh")}
  </div>`;
}

// The temperature table and the carburettor icing risk
function mtTemps(rep) {
  const t = rep.temp_c, td = rep.dewpoint_c;
  if (t == null) return `<p class="muted">No temperature in this report.</p>`;
  const fahr = (c) => `${Math.round((c * 9) / 5 + 32)} °F`;
  const rows = [["Temperature", `${t} °C`, fahr(t)]];
  if (td != null) {
    rows.push(["Dew point", `${td} °C`, fahr(td)]);
    rows.push(["Spread", `${t - td} °C`, "temperature minus dew point"]);
    rows.push(["Humidity", `${Math.round(mtRH(t, td))} %`, ""]);
  }
  const wc = rep.wind && rep.wind.speed_kt ? mtWindChill(t, rep.wind.speed_kt) : null;
  rows.push(["Wind chill", wc != null ? `${Math.round(wc)} °C` : "—", wc != null ? "feels like" : "only at 10 °C or colder, with wind"]);
  const atm = mtAtmos(rep);
  if (atm) {
    rows.push(["Pressure altitude", `${fmtNum(atm.pa)} ft`, "at the airfield"]);
    if (atm.da != null) rows.push(["Density altitude", `${fmtNum(atm.da)} ft`, "at the airfield"]);
  }
  const graphs = { Temperature: "temperature", "Dew point": "dewpoint", Humidity: "humidity" };      // these rows open their graph
  const name = (k) => (graphs[k] ? `<button type="button" class="mt-graph">${esc(k)}</button>` : esc(k));      // a button, for the keyboard
  const table = rows.map(([k, v, n]) => `<tr${graphs[k] ? ` data-trend="${graphs[k]}" title="Show the trend"` : ""}><td>${name(k)}</td><td class="v">${esc(v)}</td><td class="muted">${esc(n)}</td></tr>`).join("");
  const carb = mtCarb(t, td, rep.weather);
  const carbHtml = `<div class="mt-carb" title="Rule of thumb from temperature, humidity and weather. Not the official CAA/FAA chart.">
      <span class="mt-carb-title">Carb icing risk</span>
      <span class="mt-carb-chip" style="background:${carb ? carb.color : "var(--line)"}">${carb ? carb.label : "Unknown"}</span></div>`;
  return `<div class="mt-temp"><table class="mt-table">${table}</table>${carbHtml}</div>`;
}

// The original METAR with the ATIS frequency and the NOTAM button
function mtRawBar(rep) {
  const atis = (current.frequencies || []).filter((f) => (f.type || "").toUpperCase() === "ATIS" && f.frequency_mhz != null);
  const mhz = [...new Set(atis.map((f) => f.frequency_mhz.toFixed(3)))];
  return `
    <div class="card">
      <h2>Raw METAR</h2>
      <div class="mt-rawbar">
        <code class="mt-raw">${esc(rep.raw)}</code>
        <div class="mt-atis"><span>ATIS</span>${mhz.length ? mhz.map((x) => `<b>${x}</b>`).join("") : "<b>—</b>"}</div>
        ${nfButton()}
      </div>
    </div>`;
}

// Where the data comes from
function mtSources() {
  const st = metarState;
  const when = st.source && st.source.retrieved_at
    ? ` (retrieved ${new Date(st.source.retrieved_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })}Z)`
    : "";
  return `
    <div class="card sources">
      <h2>Sources</h2>
      <ul>
        <li><a href="https://aviationweather.gov/data/api/" target="_blank" rel="noopener">NOAA Aviation Weather Center, Data API</a> <span class="muted">— METAR reports${esc(when)}.</span></li>
        <li><a href="https://ourairports.com/data/" target="_blank" rel="noopener">OurAirports</a> <span class="muted">— runway headings, airfield elevation and the ATIS frequency.</span></li>
        <li><a href="https://github.com/mourner/suncalc" target="_blank" rel="noopener">SunCalc algorithm</a> <span class="muted">— sunrise, sunset and twilight.</span></li>
      </ul>
      <p class="disclaimer">Learning and planning aid only. Always check the official METAR, TAF, ATIS and NOTAMs before flying. METAR winds are true; ATIS and tower winds are magnetic.</p>
    </div>`;
}

// The title card with the choice of reports
function mtHeader(a, st) {
  let right = "";
  if (st.status === "ok") {
    const opts = st.reports.map((r, i) => `<option value="${i}"${i === st.selected ? " selected" : ""}>${i === 0 ? "Latest · " : ""}${esc(mtObsLabel(r))}</option>`).join("");
    right = `<div class="mt-obs">${minButton(st.reports[st.selected] || st.reports[0], current.runways)}<span id="mt-age" class="mt-age">${esc(mtAge(st.reports[st.selected] || st.reports[0]))}</span><select id="mt-obs" aria-label="Observation time">${opts}</select></div>`;
  }
  return airportHeader(a, right);
}

// Everything below the title card, for one report
function mtBody(rep) {
  const ends = mtRunwayEnds(current.runways);
  const { end, best } = mtPickEnd(ends, rep, metarState.rwy);
  return `
    ${mtBoxes(rep)}
    <div class="mt-grid">
      ${mtWindCard(rep, ends, end, best)}
      <div class="card">
        <h2>Cloud layers</h2>
        ${mtClouds(rep)}
      </div>
    </div>
    <div class="mt-grid">
      <div class="card"><h2>Sun</h2>${mtSun()}</div>
      <div class="card"><h2>Temperature and humidity</h2>${mtTemps(rep)}</div>
    </div>
    ${mtRawBar(rep)}`;
}

// Draw the tab in its current state
function renderMetar() {
  const root = $("#metar-root");
  if (!root) return;
  const a = current ? current.airport : null;
  if (!a) {
    root.innerHTML = `<div class="card"><p class="soon">No airport loaded yet. Use the search box in the toolbar.</p></div>`;
    return;
  }
  const st = metarState;
  let body;
  if (st.status === "ok") body = mtBody(st.reports[st.selected] || st.reports[0]);
  else if (st.status === "error") body = `<div class="card"><p class="error">${esc(st.error)}</p><button type="button" class="link-btn" data-mt-retry="1">Try again</button></div>`;
  else if (st.status === "none") body = `<div class="card"><p>No METAR was found for <b>${esc(st.icao)}</b> in the last 24 hours.</p><p class="muted">Many small airfields do not issue METARs. Try a larger airport nearby.</p>${nfButton()}</div>`;
  else if (st.status === "unavailable") body = `<div class="card"><p>This airport has no four-letter ICAO code, so there is no METAR to look up.</p></div>`;
  else body = `<div class="card"><p class="soon">Loading METAR…</p></div>`;
  root.innerHTML = mtHeader(a, st) + body + mtSources();
}

// ---------- loading ----------
function mtRender() {
  if (activeTab === "metar") renderMetar();
}

// The latest METAR's wind is also drawn on the Airport page map
function mtPushWind() {
  const rep = metarState.reports[0];
  const w = rep && rep.wind;
  setWind(w && (w.calm || w.speed_kt != null) ? { ...w, time: `${pad(rep.hour)}:${pad(rep.minute)}Z` } : null);
}

// Put new data on screen. The chosen report stays selected
function mtApply(icao, data, at) {
  if (metarState.icao !== icao) return;              // the user has moved on to another airport
  const st = metarState;
  const prevEpoch = st.selected > 0 && st.reports[st.selected] ? st.reports[st.selected].obs_epoch : null;
  st.reports = data.reports || [];
  st.station = data.station || null;
  st.source = data.source || null;
  st.fetchedAt = at;
  st.status = st.reports.length ? "ok" : "none";
  // Stay on an older report that was picked, otherwise move on to the newest
  st.selected = Math.max(0, st.reports.findIndex((r) => r.obs_epoch === prevEpoch));
  st.error = null;
  mtPushWind();
  mtRender();
  trReportsChanged();
}

// The reports of an airport, from the cache if it is recent. force: skip the cache and wait for the newest.
// onNewer is called later if the answer was an outdated one (see getWeather)
async function mtFetch(icao, force, onNewer) {
  const hit = metarCache[icao];
  if (!force && hit && Date.now() - hit.at < METAR_TTL_MS) return hit;
  const keep = (data) => (metarCache[icao] = { at: Date.now(), data });
  return keep(await getWeather(`/api/metar/${encodeURIComponent(icao)}`, force, (data) => { keep(data); if (onNewer) onNewer(metarCache[icao]); }));
}

// The newest report of any airport. Rejects with a readable message
async function mtLatest(icao, onNewer) {
  if (!/^[A-Z]{4}$/.test(icao)) throw Object.assign(new Error("No METAR for this airport."), { noMetar: true });
  const { data } = await mtFetch(icao, false, (hit) => { if (onNewer && hit.data.reports[0]) onNewer(hit.data.reports[0]); });
  if (!data.reports[0]) throw Object.assign(new Error("No METAR in the last 24 hours."), { noMetar: true });
  return data.reports[0];
}

// Load the reports. force: skip the cache; quiet: no "loading" and no error while a good report is showing
async function mtLoad(icao, force, quiet) {
  const hit = metarCache[icao];
  const cached = !force && hit && Date.now() - hit.at < METAR_TTL_MS;
  if (!quiet && !cached) { metarState.status = "loading"; mtRender(); }
  try {
    const { data, at } = await mtFetch(icao, force, (newer) => mtApply(icao, newer.data, newer.at));
    mtApply(icao, data, at);
  } catch (e) {
    if (metarState.icao !== icao) return;
    if (quiet && metarState.status === "ok") return;  // keep showing the last good report
    metarState.status = "error";
    setWind(null);
    metarState.error = `Could not load the METAR: ${e.message}`;
    mtRender();
  }
}

// app.js calls this whenever a new airport has been loaded
function metarAirportChanged() {
  const code = currentIcao();
  const icao = code && /^[A-Z]{4}$/.test(code.toUpperCase()) ? code.toUpperCase() : null;
  metarState = { icao, status: icao ? "loading" : "unavailable", error: null, reports: [], station: null, source: null, fetchedAt: 0, selected: 0, rwy: null };
  if (current) updateWind();                         // the airport page says "loading" or "no METAR wind"
  if (icao) mtLoad(icao, false, false);
  else mtRender();
}

// app.js calls this when the METAR tab is opened
function metarShown() {
  if (current && metarState.status === "idle") metarAirportChanged();
  renderMetar();
  if (metarState.icao && metarState.status === "ok" && Date.now() - metarState.fetchedAt > 5 * 60000) mtLoad(metarState.icao, true, true);
}

// Every 30 seconds: update the age, and get new reports after 5 minutes
function metarTick() {
  if (activeTab !== "metar" && activeTab !== "airport") return;      // the airport map shows the METAR wind
  const st = metarState;
  const el = document.getElementById("mt-age");
  if (el && st.status === "ok") el.textContent = mtAge(st.reports[st.selected] || st.reports[0]);
  if (st.icao && st.status !== "loading" && Date.now() - st.fetchedAt > 5 * 60000) mtLoad(st.icao, true, true);
}
setInterval(metarTick, 30000);

document.addEventListener("click", (e) => {
  const rb = e.target.closest("[data-mt-rwy]");
  if (rb) { metarState.rwy = rb.dataset.mtRwy; renderMetar(); return; }
  if (e.target.closest("[data-mt-north]")) {
    mtNorthUp = !mtNorthUp;
    saveStored(MT_NORTH_KEY, mtNorthUp ? 1 : 0);
    renderMetar();
    return;
  }
  if (e.target.closest("[data-mt-retry]") && metarState.icao) mtLoad(metarState.icao, true, false);
});
document.addEventListener("change", (e) => {
  if (e.target.id === "mt-obs") { metarState.selected = Number(e.target.value) || 0; renderMetar(); }
});
