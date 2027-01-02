// Runway conditions: the cell on the dashboard, and the pop-up that explains the report (/api/runwaycond).
// Loaded after minimums.js and before app.js. It only defines things.

const RC_KEEP = 10 * 60000;                       // ask again after ten minutes
const rcData = {};                                // {airport code: {at, data}}. data is null while loading or after an error

// The official matrix (CAP 413, table 8): what each code stands for, and the braking a pilot can expect
const RC_CODES = [
  [6, "Dry", "Dry, or at most 25% of it wet or covered"],
  [5, "Good", "Wet or damp (water up to 3 mm), frost. Slush or snow up to 3 mm"],
  [4, "Good to medium", "Compacted snow at −15 °C or colder"],
  [3, "Medium", "Slippery wet. Snow deeper than 3 mm, or on top of compacted snow. Compacted snow warmer than −15 °C"],
  [2, "Medium to poor", "Standing water or slush deeper than 3 mm"],
  [1, "Poor", "Ice"],
  [0, "Less than poor", "Wet ice, snow on top of ice, water on top of compacted snow"],
];
const RC_COVER = [["NR", "Not Reported, or less than 10%"], ["25", "10–25%"], ["50", "26–50%"], ["75", "51–75%"], ["100", "76–100%"]];
const RC_SURFACES = {
  Dry: "no water, snow or ice", Damp: "the surface has changed colour because of moisture",
  Wet: "visible dampness, or water up to 3 mm deep", "Standing water": "water deeper than 3 mm", "Slippery wet": "wet, with less grip than normal because of the surface itself",
  Frost: "ice crystals from the moisture in the air", Ice: "frozen water, or compacted snow that has turned to ice", "Wet ice": "melting ice, or ice with water on top",
  Slush: "snow so wet that it splatters", "Dry snow": "too dry to make a snowball", "Wet snow": "makes a solid snowball", "Compacted snow": "pressed into a solid mass that tyres run on",
};

// ---------- Loading ----------
async function rcLoad(code) {
  const known = rcData[code];
  if (known && Date.now() - known.at < RC_KEEP) return;
  rcData[code] = { at: Date.now(), data: known ? known.data : null };
  if (!/^[A-Z0-9]{4}$/.test(code)) return;
  try { rcData[code].data = await getJson(`/api/runwaycond/${code}`); } catch (e) { rcData[code].data = null; }
}

// ---------- The report that counts ----------
// "08R" → "08R/26L"
function rcPair(runway) {
  const m = /^(\d\d)([LCR]?)$/.exec(runway);
  return m ? `${runway}/${pad((Number(m[1]) + 17) % 36 + 1)}${{ L: "R", R: "L" }[m[2]] || m[2]}` : runway === "all" ? "all runways" : runway;
}
const rcName = (runway) => (runway === "all" ? "All runways" : `Runway ${rcPair(runway)}`);

// The report for the runway in use. Without one: for a runway beside it, and then for any other. Of several the worst counts
function rcPick(reports, rep, runways) {
  const { end } = rep ? mtPickEnd(mtRunwayEnds((runways || []).filter((r) => !r.closed)), rep) : { end: null };
  const now = reports.filter((r) => !r.old);
  const number = (ident) => Number(/^\d+/.exec(ident || "")) % 18;      // both ends of a runway give the same number
  const beside = (r) => { const d = Math.abs(number(r.runway) - number(end.ident)); return Math.min(d, 18 - d) <= 1; };
  const groups = end ? [now.filter((r) => rcPair(r.runway).split("/").includes(end.ident) || r.runway === "all"), now.filter(beside), now] : [now];
  const rank = (r) => (r.closed ? -2 : r.least ?? -1);
  return (groups.find((g) => g.length) || []).reduce((worst, r) => (worst && rank(worst) <= rank(r) ? worst : r), null);
}

const rcSurfaces = (r) => [...new Set(r.parts ? r.parts.map((p) => p.surface || "Not Reported") : [r.surface || "Not Reported"])]
  .map((t, i) => (i && t !== "Not Reported" ? t.toLowerCase() : t)).join(", ");
const rcCodes = (r) => (r.parts ? r.parts.map((p) => p.code ?? "NR").join("/") : "");

// Can there be a report at all? Yes for the UK, and for an airport that has the runway in its METAR
const rcSource = (data) => !!data && (data.uk || data.reports.length > 0);

// The runway as one more check, like those of minChecks(). ok is undefined when there is nothing to judge: no limit, or no report
function rcCheck(code, rep, runways) {
  const limit = minAircraft().limits.runway, known = rcData[code], data = known && known.data;
  const check = { key: "runway", label: "Runway", limit: limit == null ? "" : `min ${fmtLimit(limit)}`, note: "", text: !data ? "—" : rcSource(data) ? "Not Reported" : "No Source", ok: undefined };
  const r = data && rcPick(data.reports, rep, runways);
  if (!r) return check;
  const ok = limit == null ? undefined : r.closed ? false : r.least == null ? null : r.least < limit ? false : r.complete ? true : null;
  return { ...check, note: rcPair(r.runway), text: r.closed ? "Closed" : `${rcCodes(r)} ${rcSurfaces(r)}`.trim(), ok };
}

// Every check for the weather of now: the METAR, and the runway when it can be judged. Draws again once the runway is known
function minNow(code, rep, runways) {
  const checks = minChecks(rep, runways);
  if (minAircraft().limits.runway == null) return checks;
  const known = rcData[code];
  if (!known || Date.now() - known.at >= RC_KEEP) rcLoad(code).then(() => minRedraw());
  const runway = rcCheck(code, rep, runways);
  return runway.ok === undefined ? checks : [...checks, runway];
}

// The cell on the dashboard. It opens the pop-up, unless there is no source and so nothing to explain
function rcCell(code, rep, runways) {
  const c = rcCheck(code, rep, runways), open = rcSource((rcData[code] || {}).data);
  const state = !open ? "none" : c.ok === undefined ? "info" : c.ok == null ? "unknown" : c.ok ? "in" : "out";
  const [tag, attrs] = open ? ["button", ` type="button" data-rc-open="${esc(code)}" title="What this means"`] : ["div", ""];
  return `<${tag} class="min-cell rc-cell ${state}"${attrs}>${minMark(state)}
    <span><span class="muted">Runway${c.note ? ` · ${esc(c.note)}` : ""}</span><span class="rc-line"><b>${esc(c.text)}</b> <span class="muted">${open ? esc(c.limit) : ""}</span></span></span></${tag}>`;
}

// ---------- The pop-up ----------
const rcChip = (code) => `<i class="rc-chip c${code ?? "x"}">${code ?? "NR"}</i>`;

function rcReport(r) {
  const age = Math.round((Date.now() / 1000 - r.obs) / 60);
  const head = `<div class="rc-head"><b>${esc(rcName(r.runway))}</b><span class="muted">${esc(nfT(r.obs))} · ${nfDur(age * 60000)} ago${r.old ? " · out of date" : ""}</span></div>`;
  const [from, to] = rcPair(r.runway).split("/");
  const rows = r.parts
    ? r.parts.map((p, i) => [[`${from} end`, "Middle", `${to} end`][i], rcChip(p.code), p.cover == null ? "NR" : `${p.cover}%`, p.depth_mm == null ? "NR" : `${p.depth_mm} mm`, p.surface || "NR"])
    : [["Whole", esc(r.braking || "—"), r.cover || "—", r.depth || "—", r.closed ? "Closed" : r.surface || "—"]];
  return `<section class="${r.old ? "rc-old" : ""}">${head}
    <table class="rc-table"><thead><tr><th>Part</th><th>${r.parts ? "Code" : "Braking"}</th><th>Covered</th><th>Depth</th><th>Surface</th></tr></thead>
    <tbody>${rows.map(([part, code, ...rest]) => `<tr><th>${esc(part)}</th><td>${code}</td>${rest.map((t) => `<td>${esc(t)}</td>`).join("")}</tr>`).join("")}</tbody></table>
    ${r.width_m ? `<p class="muted">Applies to a width of ${r.width_m} m.</p>` : ""}</section>`;
}

function rcRender(code) {
  const { data } = rcData[code] || {};
  const reports = data ? data.reports : [], parts = reports.filter((r) => !r.old).flatMap((r) => r.parts || [r]);
  const codes = new Set(parts.map((p) => p.code)), covers = new Set(parts.filter((p) => "code" in p).map((p) => String(p.cover ?? "NR")));
  const seen = [...new Set(parts.map((p) => p.surface))].filter((t) => RC_SURFACES[t]);
  const none = !data ? "The runway conditions are not available right now."
    : "There is no runway report for this airport in the UK bulletin. Reports are sent when a runway is wet or contaminated, but not by every airfield, so this does not prove that it is dry.";
  const source = !reports.length ? "" : data.source === "SNOWTAM"
    ? `SNOWTAM in the NATS bulletin of ${esc(nfT(Date.parse(data.issued) / 1000))}. ` : "Runway group in the METAR, which has no condition code. ";
  $("#runway-dialog").innerHTML = `
    <div class="tf-pop-card rc">
      <div class="card-head"><b>${esc(code)} · Runway Conditions</b><button type="button" class="dialog-x" data-rc-close aria-label="Close">&times;</button></div>
      ${reports.length ? [...reports].sort((a, b) => a.old - b.old).map(rcReport).join("") : `<p>${none}</p>`}
      ${data && data.remarks ? `<p><b>Remarks:</b> ${nfAbbr(data.remarks)}</p>` : ""}
      ${seen.length ? `<p>${seen.map((t) => `<b>${esc(t)}:</b> ${esc(RC_SURFACES[t])}.`).join(" ")}</p>` : ""}
      <h3>Condition Code and Braking</h3>
      <table class="rc-table rc-key"><tbody>${RC_CODES.map(([n, braking, text]) => `<tr${codes.has(n) ? ' class="now"' : ""}><td>${rcChip(n)}</td><th>${braking}</th><td>${text}</td></tr>`).join("")}</tbody></table>
      <h3>Percentage Covered</h3>
      <div class="rc-cover">${RC_COVER.map(([n, text]) => `<div${covers.has(n) ? ' class="now"' : ""}><b>${n}</b><span class="muted">${text}</span></div>`).join("")}</div>
      <p class="muted">A report gives three values, one for each third of the runway, starting at the lower runway number. The depth is only measured for standing water, slush and loose snow.</p>
      <p class="muted">${source}Codes from <a href="https://caa.co.uk/publication/download/18484" target="_blank" rel="noopener">CAP 413</a>.</p>
    </div>`;
}

async function rcOpen(code) {
  await rcLoad(code);
  rcRender(code);
  $("#runway-dialog").showModal();
  $("#runway-dialog").scrollTop = 0;
}

document.addEventListener("click", (e) => {
  const open = e.target.closest("[data-rc-open]");
  if (open) rcOpen(open.dataset.rcOpen);
  else if (e.target.closest("[data-rc-close]") || e.target.id === "runway-dialog") $("#runway-dialog").close();      // the dialog itself: its backdrop
});
