// Small helpers that every other file uses. Loaded first.

const $ = (sel) => document.querySelector(sel);
const CFG = window.APP_CONFIG || {};      // from config.js, which is not in git

// Escape text before putting it into HTML (data comes from CSV/OSM, never trust it)
const esc = (s) =>
  String(s ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- Numbers ----------
const RAD = Math.PI / 180;                // degrees * RAD = radians
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n, width = 2) => String(n).padStart(width, "0");                                   // 7 -> "07"
const fmtNum = (n) => Math.round(n).toLocaleString("en-US");                                    // 12345.6 -> "12,346"
const fmtDeg = (d) => (d == null ? "—" : `${pad(Math.round(d) % 360 || 360, 3)}°`);             // 5 -> "005°", 0 -> "360°"

// ---------- Server ----------
// Fetch JSON from our API. If the server reports a problem, its message becomes the error's message.
async function getJson(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch((e) => {
    if (e.name === "AbortError") throw e;              // cancelled halfway through the download
    if (res.ok) throw new Error("the answer could not be read");
    return {};
  });
  if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
  return body;
}

// METAR, TAF and SIGMET: the server answers at once with what it has stored. If that is outdated, ask for the newest
// in the background and pass it to onNewer. force: wait for the newest right away.
async function getWeather(url, force, onNewer) {
  const fresh = `${url}${url.includes("?") ? "&" : "?"}fresh=true`;
  if (force) return getJson(fresh);
  const body = await getJson(url);
  if (body.outdated) getJson(fresh).then(onNewer).catch(() => { /* the stored one stays, with its time */ });
  return body;
}

// ---------- Saved in this browser ----------
function loadStored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (e) { return fallback; }
}
function saveStored(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
}

// ---------- Shared shapes ----------
// An aircraft from above, nose up, in a 32 x 32 box
const PLANE_PATH = "M16 4c1.1 0 1.8 1.2 1.8 2.6V12l9.2 5.6v2.4l-9.2-2.6v5.3l2.8 2v2.2L16 26l-4.6 1v-2.2l2.8-2v-5.3L5 20v-2.4l9.2-5.6V6.6C14.2 5.2 14.9 4 16 4z";
