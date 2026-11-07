const $ = (sel) => document.querySelector(sel);

// Escape text before putting it into HTML (data comes from a CSV, never trust it)
const esc = (s) =>
  String(s ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---- Tabs ----
document.querySelectorAll("#tabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${btn.dataset.tab}`));
  });
});

// ---- Airport tab ----
async function loadAirport(code) {
  const out = $("#airport-result");
  out.innerHTML = "<p class='soon'>Loading…</p>";
  try {
    const res = await fetch(`/api/airports/${encodeURIComponent(code)}`);
    if (!res.ok) {
      const err = await res.json();
      out.innerHTML = `<p class="error">${esc(err.detail)}</p>`;
      return;
    }
    renderAirport(await res.json());
  } catch (e) {
    out.innerHTML = `<p class="error">Request failed: ${esc(e.message)}</p>`;
  }
}

function renderAirport({ airport: a, runways, frequencies }) {
  const codes = [a.icao_code || a.ident, a.iata_code].filter(Boolean).join(" / ");
  const place = [a.municipality, a.iso_region, a.iso_country].filter(Boolean).join(", ");

  const runwayRows = runways.length
    ? runways.map((r) => `
        <tr>
          <td>${esc(r.le_ident)} / ${esc(r.he_ident)}</td>
          <td>${esc(r.length_m)} m (${esc(r.length_ft)} ft)</td>
          <td>${esc(r.width_m)} m</td>
          <td>${esc(r.surface)}</td>
          <td>${r.lighted ? "Yes" : "No"}</td>
          <td>${r.le_heading_deg_true != null ? Math.round(r.le_heading_deg_true) + "° / " + Math.round(r.he_heading_deg_true) + "°" : "—"}</td>
        </tr>`).join("")
    : `<tr><td colspan="6">No runway data.</td></tr>`;

  const freqRows = frequencies.length
    ? frequencies.map((f) => `
        <tr><td>${esc(f.type)}</td><td>${esc(f.description)}</td><td>${f.frequency_mhz != null ? f.frequency_mhz.toFixed(3) : "—"}</td></tr>`).join("")
    : `<tr><td colspan="3">No frequency data.</td></tr>`;

  $("#airport-result").innerHTML = `
    <div class="card">
      <h2 class="title">${esc(a.name)}</h2>
      <p class="sub">${esc(codes)} · ${esc(place)}</p>
    </div>
    <div class="card">
      <h2>Key information</h2>
      <div class="facts">
        <div><span>Latitude</span>${a.latitude_deg != null ? a.latitude_deg.toFixed(4) : "—"}</div>
        <div><span>Longitude</span>${a.longitude_deg != null ? a.longitude_deg.toFixed(4) : "—"}</div>
        <div><span>Elevation</span>${esc(a.elevation_ft)} ft (${esc(a.elevation_m)} m)</div>
        <div><span>Type</span>${esc(a.type)}</div>
      </div>
    </div>
    <div class="card">
      <h2>Runways</h2>
      <table>
        <tr><th>Designators</th><th>Length</th><th>Width</th><th>Surface</th><th>Lit</th><th>True heading</th></tr>
        ${runwayRows}
      </table>
    </div>
    <div class="card">
      <h2>Frequencies</h2>
      <table>
        <tr><th>Type</th><th>Description</th><th>MHz</th></tr>
        ${freqRows}
      </table>
    </div>`;
}

$("#airport-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("#airport-code").value.trim();
  if (code) loadAirport(code);
});

loadAirport("EDDM");
