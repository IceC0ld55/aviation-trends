// METAR tab: decoded METAR, runway-aligned wind compass, cloud chart, sun diagram, temperatures.
// Loaded BEFORE app.js, so this file only defines things. It uses app.js helpers ($, esc, current, currentIcao,
// activeTab) when its functions run, which is always after app.js has started.

const METAR_TTL_MS = 120000;
const metarCache = {};
let metarState = { icao: null, status: "idle", error: null, reports: [], station: null, source: null, fetchedAt: 0, selected: 0, rwy: null };

const MT_CAT = { VFR: { color: "#2e9d57" }, MVFR: { color: "#2f7de1" }, IFR: { color: "#e04a4a" }, LIFR: { color: "#a233c6" } };
const MT_CLOUD = { FEW: "#9fd3ff", SCT: "#86d9a0", BKN: "#ffcb6b", OVC: "#ff8f8f", VV: "#c79bff" };
const MT_OKTAS = { FEW: [1, 2], SCT: [3, 4], BKN: [5, 7], OVC: [8, 8] };
const MT_SKY = {
  CAVOK: "CAVOK: no cloud below 5,000 ft",
  NSC: "No significant cloud",
  SKC: "Sky clear",
  CLR: "No cloud detected below 12,000 ft",
  NCD: "No cloud detected",
};
const MT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------- small helpers ----------
const mtNum = (n) => Number(n).toLocaleString("en-US");
const mtPad = (n, w = 2) => String(n).padStart(w, "0");
const mtDeg = (d) => (d == null ? "—" : mtPad(Math.round(d) % 360 || 360, 3) + "°");
const mtRH = (t, td) => (100 * Math.exp((17.625 * td) / (243.04 + td))) / Math.exp((17.625 * t) / (243.04 + t));

function mtVisCat(m) {
  if (m == null) return "VFR";
  return m < 1609 ? "LIFR" : m < 4828 ? "IFR" : m <= 8047 ? "MVFR" : "VFR";
}
function mtCeilCat(ft) {
  if (ft == null) return "VFR";
  return ft < 500 ? "LIFR" : ft < 1000 ? "IFR" : ft <= 3000 ? "MVFR" : "VFR";
}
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
function mtTz() {
  return current && current.airport.timezone ? current.airport.timezone : null;
}
function mtClockStr(ms, tzName) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tzName || "UTC", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}
function mtObsLabel(rep) {
  const d = new Date(rep.obs_epoch * 1000);
  return `${d.getUTCDate()} ${MT_MONTHS[d.getUTCMonth()]} ${mtPad(d.getUTCHours())}:${mtPad(d.getUTCMinutes())}Z · ${rep.type || "METAR"}`;
}
function mtAge(rep) {
  const min = Math.round((Date.now() - rep.obs_epoch * 1000) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ${mtPad(min % 60)} min ago`;
  return "old report";
}
function mtCloudSummary(rep) {
  const parts = (rep.clouds || []).map((c) => `${c.cover}${c.base_ft != null ? " " + mtNum(c.base_ft) : ""}`);
  if (rep.vv_ft != null) parts.push(`VV ${mtNum(rep.vv_ft)}`);
  return parts.length ? parts.join(", ") : MT_SKY[rep.sky_code] || "No cloud reported";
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
  const info = [
    { label: "Unlikely", color: "#2e9d57", text: "Outside the usual carb-icing conditions." },
    { label: "Low", color: "#b89400", text: "Light icing is possible, mostly at low power." },
    { label: "Moderate", color: "#e08a1a", text: "Icing is likely. Apply carb heat as your POH says." },
    { label: "High", color: "#e04a4a", text: "Serious icing is possible at any power setting. Apply carb heat as your POH says." },
  ][level];
  return info;
}

// ---------- runways and wind components ----------
function mtRunwayEnds() {
  const out = [];
  if (!current) return out;
  current.runways.forEach((r) => {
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

function mtComponents(w, hdg) {
  if (!w || w.dir == null || !w.speed_kt) return null;
  const rel = ((w.dir - hdg + 540) % 360) - 180;      // wind direction relative to the nose: + from the right
  const rad = (rel * Math.PI) / 180;
  const calc = (s) => ({ hw: s * Math.cos(rad), cw: Math.abs(s * Math.sin(rad)) });
  const hour = ((Math.round(rel / 30) % 12) + 12) % 12 || 12;
  return { rel, hour, side: rel > 0 ? "right" : "left", ...calc(w.speed_kt), gust: w.gust_kt ? calc(w.gust_kt) : null };
}

function mtPickEnd(ends, rep) {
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
  const chosen = ends.find((e) => e.ident === metarState.rwy) || ends.find((e) => e.ident === best) || ends[0];
  return { end: chosen, best };
}

// ---------- compass with the runway horizontal ----------
function mtCompass(w, end) {
  const S = 340, c = S / 2, R = 128;
  const H = end ? end.hdg : 90;            // heading that points to the right of the picture (no runway: north up)
  const f = (n) => n.toFixed(1);
  const pt = (b, r) => {
    const a = ((b - H) * Math.PI) / 180;   // screen angle, clockwise from "right"
    return [c + r * Math.cos(a), c + r * Math.sin(a)];
  };
  let s = `<svg viewBox="0 0 ${S} ${S}" class="mt-cmp" role="img" aria-label="Wind compared with the runway">`;
  s += `<circle cx="${c}" cy="${c}" r="${R}" class="cmp-ring"/>`;
  for (let b = 0; b < 360; b += 10) {
    const major = b % 30 === 0;
    const [x1, y1] = pt(b, R), [x2, y2] = pt(b, R - (major ? 13 : 6));
    s += `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" class="cmp-tick${major ? " major" : ""}"/>`;
    if (major) {
      const letter = { 0: "N", 90: "E", 180: "S", 270: "W" }[b];
      const [tx, ty] = pt(b, R - 29);
      s += `<text x="${f(tx)}" y="${f(ty)}" class="cmp-lbl${letter ? " cardinal" : ""}">${letter || mtPad(b / 10)}</text>`;
    }
  }
  if (w && w.var_from != null && w.var_to != null) {   // variable wind sector, clockwise from var_from to var_to
    const [x1, y1] = pt(w.var_from, R + 9), [x2, y2] = pt(w.var_to, R + 9);
    const span = (w.var_to - w.var_from + 360) % 360;
    s += `<path d="M${f(x1)} ${f(y1)} A${R + 9} ${R + 9} 0 ${span > 180 ? 1 : 0} 1 ${f(x2)} ${f(y2)}" class="cmp-var"/>`;
  }
  if (end) {
    const L = 168, Wd = 22;
    s += `<rect x="${c - L / 2}" y="${c - Wd / 2}" width="${L}" height="${Wd}" rx="2" class="rwy-body"/>
      <line x1="${c - L / 2 + 36}" y1="${c}" x2="${c + L / 2 - 36}" y2="${c}" class="rwy-cl"/>
      <text x="${c - L / 2 + 6}" y="${c}" class="rwy-id" text-anchor="start">${esc(end.ident)}</text>
      <text x="${c + L / 2 - 6}" y="${c}" class="rwy-id" text-anchor="end">${esc(end.opp)}</text>`;
  }
  if (w && w.dir != null && w.speed_kt) {
    const a = ((w.dir - H) * Math.PI) / 180;
    const ux = Math.cos(a), uy = Math.sin(a);          // towards where the wind comes FROM
    const arrow = (v, cls) => {
      const L = Math.min(2 * (R - 20), 34 + v * 6);
      const x0 = c + (ux * L) / 2, y0 = c + (uy * L) / 2;      // tail (upwind)
      const x1 = c - (ux * L) / 2, y1 = c - (uy * L) / 2;      // tip (downwind)
      const hx = -ux, hy = -uy, nx = -hy, ny = hx;
      const bx = x1 - hx * 16, by = y1 - hy * 16;
      return `<line x1="${f(x0)}" y1="${f(y0)}" x2="${f(bx)}" y2="${f(by)}" class="${cls}"/>
        <path d="M${f(x1)} ${f(y1)} L${f(bx + nx * 8)} ${f(by + ny * 8)} L${f(bx - nx * 8)} ${f(by - ny * 8)}Z" class="${cls} head"/>`;
    };
    if (w.gust_kt && w.gust_kt > w.speed_kt) s += arrow(w.gust_kt, "cmp-gust");
    s += arrow(w.speed_kt, "cmp-wind");
  }
  return s + "</svg>";
}

function mtClock(comp) {
  const S = 112, c = S / 2, R = 44, f = (n) => n.toFixed(1);
  let s = `<svg viewBox="0 0 ${S} ${S}" class="mt-clock" role="img" aria-label="Wind direction as a clock position">`;
  s += `<circle cx="${c}" cy="${c}" r="${R}" class="clk-ring"/>`;
  for (let h = 1; h <= 12; h++) {
    const a = ((h * 30 - 90) * Math.PI) / 180, major = h % 3 === 0, r2 = R - (major ? 8 : 4);
    s += `<line x1="${f(c + R * Math.cos(a))}" y1="${f(c + R * Math.sin(a))}" x2="${f(c + r2 * Math.cos(a))}" y2="${f(c + r2 * Math.sin(a))}" class="clk-tick"/>`;
    if (major) s += `<text x="${f(c + (R - 17) * Math.cos(a))}" y="${f(c + (R - 17) * Math.sin(a))}" class="clk-num">${h}</text>`;
  }
  s += `<path d="M${c} ${c - 13} L${c + 7} ${c + 9} L${c} ${c + 5} L${c - 7} ${c + 9}Z" class="clk-plane"/>`;
  if (comp) {
    const a = ((comp.rel - 90) * Math.PI) / 180;      // 12 o'clock = straight ahead
    s += `<line x1="${f(c + 15 * Math.cos(a))}" y1="${f(c + 15 * Math.sin(a))}" x2="${f(c + (R - 4) * Math.cos(a))}" y2="${f(c + (R - 4) * Math.sin(a))}" class="clk-hand"/>`;
    s += `<circle cx="${f(c + (R - 2) * Math.cos(a))}" cy="${f(c + (R - 2) * Math.sin(a))}" r="5" class="clk-dot"/>`;
  }
  return s + "</svg>";
}

function mtWindCard(rep, ends, end, best) {
  const w = rep.wind || {};
  const comp = end ? mtComponents(w, end.hdg) : null;
  let cap;
  if (w.calm) cap = "Calm";
  else if (w.variable) cap = `Variable at ${w.speed_kt} kt`;
  else if (w.dir == null) cap = "Wind not reported";
  else cap = `Wind ${mtDeg(w.dir)} at ${w.speed_kt} kt${w.gust_kt ? `, gusting ${w.gust_kt} kt` : ""}`;

  let side;
  if (!end) {
    side = `<p class="muted">No runway data for this airport, so no wind components can be worked out.</p>`;
  } else {
    const head = `<div class="mt-rwyname">Runway ${esc(end.ident)} · ${mtDeg(end.hdg)} true${end.approx ? " (approx., from the runway number)" : ""}</div>`;
    if (!comp) {
      side = head + `<p class="muted">${w.calm ? "Calm wind: no crosswind or headwind." : "No usable wind direction, so no components."}</p>`;
    } else {
      const cw = Math.round(comp.cw), hw = Math.round(comp.hw), tail = hw < 0;
      const gust = comp.gust
        ? `<p class="mt-gustline">In gusts: CW ${Math.round(comp.gust.cw)} kt · ${comp.gust.hw < 0 ? "TW" : "HW"} ${Math.abs(Math.round(comp.gust.hw))} kt</p>`
        : "";
      side = head + `
        <div class="mt-comp-row"><span class="mt-k">CW</span><span class="mt-v">${cw} kt</span><span class="mt-s">${cw === 0 ? "none" : comp.side === "right" ? "from the right" : "from the left"}</span></div>
        <div class="mt-comp-row${tail ? " tail" : ""}"><span class="mt-k">${tail ? "TW" : "HW"}</span><span class="mt-v">${Math.abs(hw)} kt</span><span class="mt-s">${tail ? "tailwind" : "headwind"}</span></div>
        ${gust}
        <div class="mt-clockbox">${mtClock(comp)}<div class="mt-clocktxt">Wind from your <b>${comp.hour} o'clock</b></div></div>
        <p class="muted note">Clock rule: 1 o'clock is about half the wind as crosswind, 2 o'clock roughly 90%, 3 o'clock all of it. The figures above are calculated exactly.</p>`;
    }
  }
  const buttons = ends.map((e) =>
    `<button type="button" class="mt-rwybtn${end && e.ident === end.ident ? " active" : ""}" data-mt-rwy="${esc(e.ident)}">${esc(e.ident)}${e.ident === best ? " ★" : ""}</button>`).join("");
  return `
    <div class="card">
      <h2>Wind and runway</h2>
      <div class="mt-wind-body">
        <div class="mt-cmp-wrap">${mtCompass(w, end)}<div class="mt-cmp-cap">${esc(cap)}</div></div>
        <div class="mt-comp">${side}</div>
      </div>
      ${ends.length ? `<div class="mt-rwys">${buttons}<span class="muted note">★ most headwind. METAR wind and the runway headings are both true.</span></div>` : ""}
    </div>`;
}

// ---------- cloud chart: one cloud per okta ----------
function mtCloudChart(rep) {
  const W = 640, H = 340, L = 64, R = 112, T = 18, B = 34;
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

  let s = `<svg viewBox="0 0 ${W} ${H}" class="mt-chart" role="img" aria-label="Cloud layers above the airfield">
    <defs><symbol id="mt-cloud-sym" viewBox="0 0 60 36"><circle cx="17" cy="25" r="10"/><circle cx="30" cy="17" r="14"/><circle cx="44" cy="24" r="11"/><rect x="10" y="24" width="42" height="12" rx="6"/></symbol></defs>`;
  for (let ft = 0; ft <= maxFt; ft += step) {
    s += `<line x1="${L}" y1="${f(y(ft))}" x2="${L + pw}" y2="${f(y(ft))}" class="mt-gl"/><text x="${L - 8}" y="${f(y(ft))}" class="mt-ax" text-anchor="end">${mtNum(ft)}</text>`;
  }
  s += `<text x="${L - 8}" y="${T - 6}" class="mt-ax" text-anchor="end">ft</text>`;
  s += `<rect x="${L}" y="${f(y(0))}" width="${pw}" height="6" class="mt-ground"/>`;

  if (vv != null) {
    s += `<rect x="${L}" y="${f(y(vv))}" width="${pw}" height="${f(y(0) - y(vv))}" class="mt-vv"/>`;
    chips.push({ y: y(vv), col: MT_CLOUD.VV, text: `VV ${mtNum(vv)}` });
  }
  const sw = pw / 8, cw = Math.min(sw - 3, 58), ch = cw * 0.6;
  [...layers].sort((p, q) => q.base_ft - p.base_ft).forEach((c) => {     // highest first, so lower layers draw on top
    const col = MT_CLOUD[c.cover], [lo, hi] = MT_OKTAS[c.cover], yb = y(c.base_ft);
    s += `<line x1="${L}" y1="${f(yb)}" x2="${L + pw}" y2="${f(yb)}" class="mt-base${c === ceilLayer ? " ceil" : ""}" stroke="${col}"/>`;
    for (let i = 0; i < hi; i++) {
      const x = L + i * sw + (sw - cw) / 2;
      s += `<use href="#mt-cloud-sym" x="${f(x)}" y="${f(yb - ch)}" width="${f(cw)}" height="${f(ch)}" fill="${col}" class="mt-cloud${i >= lo ? " faint" : ""}"/>`;
    }
    chips.push({ y: yb, col, text: `${c.cover} ${mtNum(c.base_ft)}${c.type ? " " + c.type : ""}` });
  });
  chips.sort((p, q) => p.y - q.y);
  for (let i = 1; i < chips.length; i++) if (chips[i].y - chips[i - 1].y < 20) chips[i].y = chips[i - 1].y + 20;
  chips.forEach((c) => {
    const w = 18 + c.text.length * 6.6;
    s += `<rect x="${f(W - w - 2)}" y="${f(c.y - 9)}" width="${f(w)}" height="18" rx="9" fill="${c.col}"/><text x="${f(W - w / 2 - 2)}" y="${f(c.y)}" class="mt-chip">${esc(c.text)}</text>`;
  });
  if (!anyLayer) {
    s += `<text x="${L + pw / 2}" y="${f(T + ph / 2)}" class="mt-empty" text-anchor="middle">${esc(MT_SKY[rep.sky_code] || "No cloud reported")}</text>`;
  }
  return s + "</svg>";
}

// ---------- sun (SunCalc algorithm) ----------
const MT_SUN = (() => {
  const rad = Math.PI / 180, DAY = 86400000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009, E = rad * 23.4397;
  const toJ = (ms) => ms / DAY - 0.5 + J1970;
  const fromJ = (j) => (j + 0.5 - J1970) * DAY;
  function base(ms, lon) {
    const lw = rad * -lon, d = toJ(ms) - J2000;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = rad * (357.5291 + 0.98560028 * ds);
    const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + rad * 102.9372 + Math.PI;
    return { lw, n, M, L, dec: Math.asin(Math.sin(E) * Math.sin(L)), jn: J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L) };
  }
  function times(ms, lat, lon, hDeg) {
    const b = base(ms, lon), phi = rad * lat;
    const cosw = (Math.sin(rad * hDeg) - Math.sin(phi) * Math.sin(b.dec)) / (Math.cos(phi) * Math.cos(b.dec));
    const noon = fromJ(b.jn);
    if (cosw > 1) return { polar: "night", noon, dec: b.dec };
    if (cosw < -1) return { polar: "day", noon, dec: b.dec };
    const w = Math.acos(cosw);
    const a = J0 + (w + b.lw) / (2 * Math.PI) + b.n;
    const jset = J2000 + a + 0.0053 * Math.sin(b.M) - 0.0069 * Math.sin(2 * b.L);
    return { rise: fromJ(b.jn - (jset - b.jn)), set: fromJ(jset), noon, dec: b.dec };
  }
  function altitude(ms, lat, noonMs, dec) {
    const phi = rad * lat, h = ((ms - noonMs) / 3600000) * 15 * rad;
    return Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(h)) / rad;
  }
  return { times, altitude };
})();

function mtSun() {
  const a = current.airport;
  if (a.latitude_deg == null || a.longitude_deg == null) return `<p class="muted">No coordinates for this airport.</p>`;
  const lat = a.latitude_deg, lon = a.longitude_deg;
  const tz = mtTz();
  const tzName = tz ? tz.name : "UTC", off = tz ? tz.offset_minutes : 0;
  const now = Date.now();
  const dayStart = Math.floor((now + off * 60000) / 86400000) * 86400000 - off * 60000;   // local midnight
  const probe = dayStart + 12 * 3600000;
  const sun = MT_SUN.times(probe, lat, lon, -0.833);
  const civ = MT_SUN.times(probe, lat, lon, -6);
  const fmt = (ms) => mtClockStr(ms, tzName);
  const dur = (ms) => `${Math.floor(ms / 3600000)} h ${mtPad(Math.round((ms % 3600000) / 60000))} min`;

  const W = 480, H = 214, L = 20, pw = W - 2 * L, y0 = 136, A = 94;
  const xOf = (ms) => L + ((ms - dayStart) / 86400000) * pw;
  const alts = [];
  for (let i = 0; i <= 96; i++) alts.push(MT_SUN.altitude(dayStart + i * 900000, lat, sun.noon, sun.dec));
  const maxAlt = Math.max(5, ...alts);
  const yOf = (alt) => (alt >= 0 ? y0 - (alt / maxAlt) * A : y0 + Math.min(40, (-alt / maxAlt) * A * 0.5));
  const f1 = (n) => n.toFixed(1);

  let curve = "";
  alts.forEach((alt, i) => { curve += `${i ? "L" : "M"}${f1(xOf(dayStart + i * 900000))} ${f1(yOf(alt))} `; });

  let day = "";
  if (sun.polar !== "night") {
    const rise = sun.polar === "day" ? dayStart : sun.rise, set = sun.polar === "day" ? dayStart + 86400000 : sun.set;
    let d = `M${f1(xOf(rise))} ${y0} `;
    for (let i = 0; i <= 72; i++) {
      const ms = rise + ((set - rise) * i) / 72;
      d += `L${f1(xOf(ms))} ${f1(yOf(Math.max(0, MT_SUN.altitude(ms, lat, sun.noon, sun.dec))))} `;
    }
    day = `<path d="${d}L${f1(xOf(set))} ${y0}Z" class="sun-day"/>`;
  }
  let marks = "";
  if (!sun.polar) {
    marks += `<circle cx="${f1(xOf(sun.rise))}" cy="${y0}" r="3.5" class="sun-ico"/><circle cx="${f1(xOf(sun.set))}" cy="${y0}" r="3.5" class="sun-ico"/>`;
    marks += `<text x="${f1(xOf(sun.rise) - 6)}" y="${y0 + 17}" class="sun-lbl" text-anchor="end">↑ ${fmt(sun.rise)}</text>`;
    marks += `<text x="${f1(xOf(sun.set) + 6)}" y="${y0 + 17}" class="sun-lbl" text-anchor="start">↓ ${fmt(sun.set)}</text>`;
  }
  let ticks = "";
  for (let h = 0; h <= 24; h += 6) {
    const x = L + (h / 24) * pw;
    ticks += `<line x1="${f1(x)}" y1="${y0 + 46}" x2="${f1(x)}" y2="${y0 + 52}" class="sun-tick"/><text x="${f1(x)}" y="${H - 6}" class="sun-lbl" text-anchor="middle">${mtPad(h)}</text>`;
  }
  const altNow = MT_SUN.altitude(now, lat, sun.noon, sun.dec);
  const xn = xOf(now), yn = yOf(altNow);
  let icon;
  if (altNow > 0) {
    let rays = "";
    for (let k = 0; k < 8; k++) {
      const r = (k * Math.PI) / 4;
      rays += `<line x1="${f1(xn + 11 * Math.cos(r))}" y1="${f1(yn + 11 * Math.sin(r))}" x2="${f1(xn + 15 * Math.cos(r))}" y2="${f1(yn + 15 * Math.sin(r))}" stroke="#f5c518" stroke-width="2" stroke-linecap="round"/>`;
    }
    icon = `<circle cx="${f1(xn)}" cy="${f1(yn)}" r="7.5" class="sun-ico"/>${rays}`;
  } else {
    icon = `<path d="M${f1(xn)} ${f1(yn - 8)} a8 8 0 1 0 8 8 a6 6 0 1 1 -8 -8z" class="moon-ico"/>`;
  }
  const svg = `<svg viewBox="0 0 ${W} ${H}" class="mt-chart" role="img" aria-label="Sun position through the day">
    ${day}<line x1="${L}" y1="${y0}" x2="${W - L}" y2="${y0}" class="sun-hz"/><path d="${curve}" class="sun-curve"/>${marks}${ticks}${icon}</svg>`;

  const lines = [];
  if (sun.polar === "day") lines.push("The sun stays above the horizon all day.");
  else if (sun.polar === "night") lines.push("The sun stays below the horizon all day.");
  else {
    lines.push(`Sunrise <b>${fmt(sun.rise)}</b> · Sunset <b>${fmt(sun.set)}</b> · Daylight ${dur(sun.set - sun.rise)}`);
    if (!civ.polar) lines.push(`Civil twilight ${fmt(civ.rise)} to ${fmt(civ.set)}`);
    if (now < sun.rise) lines.push(`Sunrise in ${dur(sun.rise - now)}`);
    else if (now < sun.set) lines.push(`Sunset in ${dur(sun.set - now)}`);
    else {
      const tm = MT_SUN.times(probe + 86400000, lat, lon, -0.833);
      if (!tm.polar) lines.push(`Sunrise tomorrow at ${fmt(tm.rise)}`);
    }
  }
  lines.push(`<span class="muted">Local time at the airport (${esc(tzName)})</span>`);
  return svg + `<div class="mt-sunlines">${lines.map((l) => `<p>${l}</p>`).join("")}</div>`;
}

// ---------- boxes, temperatures, raw METAR, sources ----------
function mtBoxes(rep) {
  const cat = MT_CAT[rep.flight_category] || MT_CAT.VFR;
  const reasons = (rep.category_reasons || []).map((r) => (r === "ceiling" ? `Ceiling ${mtNum(rep.ceiling_ft)} ft` : `Visibility ${mtVis(rep)}`));
  const wx = (rep.weather || []).map((x) => x.text);
  const catSub = [...reasons, ...wx].join(" · ") || "No restrictions";

  const w = rep.wind || {};
  let wVal, wSub, wCol;
  if (w.calm) { wVal = "Calm"; wSub = "0 kt"; wCol = MT_CAT.VFR.color; }
  else if (w.speed_kt == null) { wVal = "—"; wSub = "not reported"; wCol = "var(--line)"; }
  else {
    const topKt = Math.max(w.speed_kt, w.gust_kt || 0);
    wCol = topKt >= 25 ? MT_CAT.IFR.color : topKt >= 15 ? "#d98a1c" : MT_CAT.VFR.color;
    wVal = `${w.speed_kt} kt`;
    wSub = (w.variable ? "Variable" : mtDeg(w.dir)) + (w.var_from != null ? ` (${mtDeg(w.var_from)} – ${mtDeg(w.var_to)})` : "") + (w.gust_kt ? ` · gusts ${w.gust_kt} kt` : "");
  }
  const ceilVal = rep.ceiling_ft != null ? `${mtNum(rep.ceiling_ft)} ft` : "None";
  const ceilSub = rep.ceiling_ft != null
    ? `${rep.ceiling_cover === "VV" ? "Vertical visibility" : rep.ceiling_cover + " ceiling"} · ${mtCloudSummary(rep)}`
    : mtCloudSummary(rep);
  const atm = mtAtmos(rep);
  const qnh = rep.qnh_hpa;
  const qnhSub = qnh == null ? "QNH not reported" : `QNH${atm ? ` · QFE ${Math.round(atm.qfe)} hPa` : ""} · ${(qnh / 33.8639).toFixed(2)} inHg`;
  const box = (col, val, sub) => `<div class="mt-box"><div class="mt-val" style="background:${col}">${val}</div><div class="mt-sub">${sub}</div></div>`;
  return `<div class="mt-boxes">
    ${box(cat.color, esc(rep.flight_category), esc(catSub))}
    ${box(wCol, esc(wVal), esc(wSub))}
    ${box(MT_CAT[mtVisCat(rep.visibility_m)].color, esc(mtVis(rep)), "Visibility")}
    ${box(MT_CAT[mtCeilCat(rep.ceiling_ft)].color, esc(ceilVal), esc(ceilSub))}
    ${box("var(--line)", qnh != null ? `${qnh} hPa` : "—", esc(qnhSub))}
  </div>`;
}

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
    rows.push(["Pressure altitude", `${mtNum(Math.round(atm.pa))} ft`, "at the airfield"]);
    if (atm.da != null) rows.push(["Density altitude", `${mtNum(Math.round(atm.da))} ft`, "at the airfield"]);
  }
  const table = rows.map(([k, v, n]) => `<tr><td>${esc(k)}</td><td class="v">${esc(v)}</td><td class="muted">${esc(n)}</td></tr>`).join("");
  const carb = mtCarb(t, td, rep.weather);
  const carbHtml = carb
    ? `<div class="mt-carb"><div class="mt-carb-title">Carb icing risk</div><div class="mt-carb-chip" style="background:${carb.color}">${esc(carb.label)}</div>
        <p>${esc(carb.text)}</p><p class="muted note">A simplified rule of thumb from temperature, humidity and weather. It is not the official CAA/FAA chart: check that, and follow your POH.</p></div>`
    : `<div class="mt-carb"><div class="mt-carb-title">Carb icing risk</div><p class="muted">Needs both temperature and dew point.</p></div>`;
  return `<div class="mt-temp"><table class="mt-table">${table}</table>${carbHtml}</div>`;
}

function mtRawBar(rep) {
  const a = current.airport;
  const icao = a.icao_code || a.ident;
  const atis = (current.frequencies || []).find((f) => (f.type || "").toUpperCase() === "ATIS" && f.frequency_mhz != null);
  const extra = [rep.trend ? `Trend: ${rep.trend}` : "", rep.remarks ? `Remarks: ${rep.remarks}` : "", rep.auto ? "AUTO" : "", rep.cor ? "COR" : ""]
    .filter(Boolean).map((x) => esc(x)).join(" &nbsp;·&nbsp; ");
  return `
    <div class="card mt-rawbar">
      <div class="mt-rawmain">
        <div class="mt-raw"><code>${esc(rep.raw)}</code></div>
        ${extra ? `<p class="muted note">${extra}</p>` : ""}
      </div>
      <a class="mt-atis" href="https://www.liveatc.net/search/?icao=${encodeURIComponent(icao)}" target="_blank" rel="noopener noreferrer" title="Opens LiveATC's page for this airport in a new tab (not every airport is covered)">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="15" r="2.2" fill="currentColor"/><path d="M7.5 10.5a6.5 6.5 0 0 1 9 0M4.5 7.5a10.5 10.5 0 0 1 15 0"/></svg>
        <span>ATIS</span>${atis ? `<small>${atis.frequency_mhz.toFixed(3)}</small>` : ""}
      </a>
    </div>`;
}

function mtSources() {
  const st = metarState;
  const when = st.source && st.source.retrieved_at
    ? ` (retrieved ${new Date(st.source.retrieved_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })}Z)`
    : "";
  return `
    <div class="card sources">
      <h2>Sources</h2>
      <ul>
        <li><a href="https://aviationweather.gov/data/api/" target="_blank" rel="noopener">NOAA Aviation Weather Center, Data API</a> <span class="muted">— METAR reports${esc(when)}. They are decoded here from the raw text.</span></li>
        <li><a href="https://ourairports.com/data/" target="_blank" rel="noopener">OurAirports</a> <span class="muted">— runway headings, airfield elevation and the ATIS frequency.</span></li>
        <li><a href="https://github.com/mourner/suncalc" target="_blank" rel="noopener">SunCalc algorithm</a> <span class="muted">— sunrise, sunset and twilight, calculated in your browser from the airport's coordinates.</span></li>
        <li><a href="https://www.liveatc.net" target="_blank" rel="noopener">LiveATC.net</a> <span class="muted">— the ATIS button opens their page for this airport. Coverage varies, and their audio cannot be embedded here.</span></li>
        <li><span class="muted">Calculated here: flight category (FAA VFR/MVFR/IFR/LIFR limits), wind components, QFE, pressure and density altitude (ISA formulas), humidity (Magnus formula), wind chill (Environment Canada / NWS formula), carb icing indication (simplified rule of thumb).</span></li>
      </ul>
      <p class="disclaimer">Learning and planning aid only. Always check the official METAR, TAF, ATIS and NOTAMs before flying. METAR winds are true; ATIS and tower winds are magnetic.</p>
    </div>`;
}

function mtHeader(a, st) {
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean)
    .map((c) => `<span class="sep">|</span><span class="code">${esc(c)}</span>`).join("");
  const place = [a.municipality, a.iso_region].filter(Boolean).join(", ");
  let right = "";
  if (st.status === "ok") {
    const opts = st.reports.map((r, i) => `<option value="${i}"${i === st.selected ? " selected" : ""}>${i === 0 ? "Latest · " : ""}${esc(mtObsLabel(r))}</option>`).join("");
    right = `<div class="mt-obs"><span id="mt-age" class="mt-age">${esc(mtAge(st.reports[st.selected] || st.reports[0]))}</span><select id="mt-obs" aria-label="Observation time">${opts}</select></div>`;
  }
  return `<div class="card ap-head"><div class="ap-title"><span class="airport-name">${esc(a.name)}</span>${codes}<span class="sep">|</span><span class="place">${esc(place)}</span></div>${right}</div>`;
}

function mtBody(rep) {
  const ends = mtRunwayEnds();
  const { end, best } = mtPickEnd(ends, rep);
  const legend = [["FEW", "1–2"], ["SCT", "3–4"], ["BKN", "5–7"], ["OVC", "8"]]
    .map(([k, v]) => `<span class="mt-leg"><i style="background:${MT_CLOUD[k]}"></i>${k} · ${v} oktas</span>`).join("");
  return `
    ${mtBoxes(rep)}
    <div class="mt-grid">
      ${mtWindCard(rep, ends, end, best)}
      <div class="card">
        <h2>Cloud layers</h2>
        ${mtCloudChart(rep)}
        <div class="mt-legend">${legend}</div>
        <p class="muted note">One cloud is one okta (an eighth of the sky). A METAR reports a range, so the faint clouds are the part that may or may not be there. Heights are above the airfield.</p>
      </div>
    </div>
    <div class="mt-grid">
      <div class="card"><h2>Sun</h2>${mtSun()}</div>
      <div class="card"><h2>Temperature and humidity</h2>${mtTemps(rep)}</div>
    </div>
    ${mtRawBar(rep)}`;
}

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
  else if (st.status === "none") body = `<div class="card"><p>No METAR was found for <b>${esc(st.icao)}</b> in the last 24 hours.</p><p class="muted">Many small airfields do not issue METARs. Try a larger airport nearby.</p></div>`;
  else if (st.status === "unavailable") body = `<div class="card"><p>This airport has no four-letter ICAO code, so there is no METAR to look up.</p></div>`;
  else body = `<div class="card"><p class="soon">Loading METAR…</p></div>`;
  root.innerHTML = mtHeader(a, st) + body + mtSources();
}

// ---------- loading ----------
function mtRender() {
  if (typeof activeTab !== "undefined" && activeTab === "metar") renderMetar();
}

// The latest METAR's wind also drives the arrows on the Airport page map
function mtPushWind() {
  const rep = metarState.reports[0];
  if (!rep || typeof window.setWind !== "function") return;
  const w = rep.wind || {};
  if (w.dir == null || !w.speed_kt) window.setWind(null);
  else window.setWind(w.dir, w.speed_kt);
}

function mtApply(icao, data, at) {
  if (metarState.icao !== icao) return;              // the user has moved on to another airport
  const st = metarState;
  const prevEpoch = st.status === "ok" && st.reports[st.selected] ? st.reports[st.selected].obs_epoch : null;
  st.reports = data.reports || [];
  st.station = data.station || null;
  st.source = data.source || null;
  st.fetchedAt = at;
  st.status = st.reports.length ? "ok" : "none";
  st.selected = Math.max(0, st.reports.findIndex((r) => r.obs_epoch === prevEpoch));
  st.error = null;
  mtPushWind();
  mtRender();
}

async function mtLoad(icao, force, quiet) {
  const hit = metarCache[icao];
  if (!force && hit && Date.now() - hit.at < METAR_TTL_MS) { mtApply(icao, hit.data, hit.at); return; }
  if (!quiet) { metarState.status = "loading"; mtRender(); }
  try {
    const res = await fetch(`/api/metar/${encodeURIComponent(icao)}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.detail || res.statusText);
    metarCache[icao] = { at: Date.now(), data: body };
    mtApply(icao, body, Date.now());
  } catch (e) {
    if (metarState.icao !== icao) return;
    if (quiet && metarState.status === "ok") return;  // keep showing the last good report
    metarState.status = "error";
    metarState.error = `Could not load the METAR: ${e.message}`;
    mtRender();
  }
}

// app.js calls this whenever a new airport has been loaded
function metarAirportChanged() {
  const code = typeof currentIcao === "function" ? currentIcao() : null;
  const icao = code && /^[A-Z]{4}$/.test(code.toUpperCase()) ? code.toUpperCase() : null;
  metarState = { icao, status: icao ? "loading" : "unavailable", error: null, reports: [], station: null, source: null, fetchedAt: 0, selected: 0, rwy: null };
  if (icao) mtLoad(icao, false, false);
  else mtRender();
}

// app.js calls this when the METAR tab is opened
function metarShown() {
  if (current && metarState.status === "idle") metarAirportChanged();
  renderMetar();
  if (metarState.icao && metarState.status === "ok" && Date.now() - metarState.fetchedAt > 5 * 60000) mtLoad(metarState.icao, true, true);
}

function metarTick() {
  if (typeof activeTab === "undefined" || activeTab !== "metar") return;
  const st = metarState;
  const el = document.getElementById("mt-age");
  if (el && st.status === "ok") el.textContent = mtAge(st.reports[st.selected] || st.reports[0]);
  if (st.icao && st.status !== "loading" && Date.now() - st.fetchedAt > 5 * 60000) mtLoad(st.icao, true, true);
}
setInterval(metarTick, 30000);

document.addEventListener("click", (e) => {
  const rb = e.target.closest("[data-mt-rwy]");
  if (rb) { metarState.rwy = rb.dataset.mtRwy; renderMetar(); return; }
  if (e.target.closest("[data-mt-retry]") && metarState.icao) mtLoad(metarState.icao, true, false);
});
document.addEventListener("change", (e) => {
  if (e.target.id === "mt-obs") { metarState.selected = Number(e.target.value) || 0; renderMetar(); }
});
