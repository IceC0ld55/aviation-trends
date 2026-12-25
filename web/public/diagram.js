// Runway diagram: a pop-up with a small game-style scene of one runway, its taxiways and their signs.
// Loaded after airport.js and before app.js; it only defines things. Taxiway data comes from airport.js (taxi).

let diagZoom = 1;                // 1 = fits the window, 2 = twice as large
let check = {};                  // state of the Check panel

// A new airport: forget everything about the last one
function resetDiagram() {
  diagZoom = 1;
  check = { open: false, status: "idle", data: null, error: null, q: "" };
  const box = $("#diagram-dialog");
  if (box.open) box.close();
}

// Open the pop-up
function openDiagram() {
  const box = $("#diagram-dialog");
  if (!box.open) box.showModal();
  renderDiagram();
}

// Draw the pop-up for the selected runway
function renderDiagram() {
  const box = $("#diagram-dialog");
  if (!box.open || !current) return;
  const r = current.runways[selectedRwy];
  const same = (x) => x.le_ident === r.le_ident && x.he_ident === r.he_ident;
  const data = taxi.status === "ok" ? taxi.data : null;
  const junctions = data && data.runways.find(same);
  const width = box.clientWidth - 47;                    // minus the window's padding and the scene's border
  const scene = runwayScene(r, junctions, data && data.airfield, width);

  const notes = [];
  if (taxi.status === "loading") notes.push("Loading taxiways from OpenStreetMap… the first lookup for an airport can take 10–30 s.");
  if (taxi.status === "error") notes.push(`Taxiway data unavailable: ${taxi.error}`);
  if (junctions && junctions.note) notes.push(junctions.note);
  else if (data && !scene.roads) notes.push("No named taxiways found touching this runway in OpenStreetMap.");
  if (scene.hidden) notes.push(`${scene.hidden} sign${scene.hidden > 1 ? "s" : ""} hidden to avoid overlaps. Try 2×.`);

  const tab = (on, attr, text) => `<button type="button" class="rtab${on ? " active" : ""}" ${attr}>${text}</button>`;
  const runways = current.runways.map((x, i) => tab(i === selectedRwy, `data-rwy="${i}"`, `${esc(x.le_ident)}/${esc(x.he_ident)}`)).join("");
  box.innerHTML = `
    <div class="card-head">
      <h2>Runway ${esc(r.le_ident)}/${esc(r.he_ident)} · ${esc(r.length_m)} × ${esc(r.width_m)} m · ${esc(surfaceName(r.surface))}</h2>
      <button type="button" class="dialog-x" data-diagram-close aria-label="Close">&times;</button>
    </div>
    <div class="rtabs">
      <div class="rtab-group">${runways}</div>
      <div class="rtab-group">${northArrow(r)}${tab(diagZoom === 1, 'data-zoom="1"', "Fit")}${tab(diagZoom === 2, 'data-zoom="2"', "2×")}${tab(check.open, "data-check", "Check")}</div>
    </div>
    <div class="scene">${scene.svg}</div>
    ${notes.map((n) => `<p class="muted note">${esc(n)}</p>`).join("")}
    ${checkPanel()}
    <p class="muted note">Runway width is exaggerated. Not for taxiing: use the official aerodrome chart.</p>`;
}

// Compare the OpenStreetMap taxiways with the runway data, for the Check panel
async function loadCheck(ident) {
  check.status = "loading";
  renderDiagram();
  let next;
  try {
    next = { status: "ok", data: await getJson(`/api/airports/${encodeURIComponent(ident)}/taxiways/check`), error: null };
  } catch (e) {
    next = { status: "error", data: null, error: e.message };
  }
  if (!current || current.airport.ident !== ident) return;
  Object.assign(check, next);
  renderDiagram();
}

// ---------- Check panel: why is a taxiway (not) drawn? ----------
function explainTaxiway(q) {
  const d = check.data;
  const want = q.trim().toUpperCase();
  const label = d.osm.labels.find((l) => l.toUpperCase() === want);
  if (!label) {
    return `No taxiway “${esc(q)}” exists in the OpenStreetMap data around this airport, or it has no designator tag. If it exists in real life, it can be added on openstreetmap.org.`;
  }
  const lines = [`OpenStreetMap has ${esc(d.osm.ways_per_label[label])} segment(s) tagged “${esc(label)}”.`];
  if (d.airfield_labels) {
    lines.push(d.airfield_labels.includes(label)
      ? "It is drawn in the diagram. If you can't see its sign, it was hidden to avoid overlapping others: try 2×."
      : "It lies outside the area drawn (more than about 600 m from the runway).");
  }
  d.runways.forEach((rw) => {
    const t = rw.touching.find((x) => x.ref === label);
    if (t) { lines.push(`It joins runway ${esc(rw.runway)} ${esc(t.distance_from_le_m)} m from the ${esc(rw.le_ident)} end.`); return; }
    const rej = rw.rejected.filter((x) => x.ref === label);
    if (rej.length) { lines.push(`It is near runway ${esc(rw.runway)} but not counted as an exit: ${esc(rej[0].why)}.`); return; }
    const dist = rw.nearest[label];
    lines.push(`Closest approach to runway ${esc(rw.runway)}: ${dist != null ? esc(dist) + " m" : "unknown"}. It doesn't touch the runway directly, so it connects via another taxiway.`);
  });
  return lines.join(" ");
}

// The Check panel: what is in the data, and a box to look up one taxiway
function checkPanel() {
  if (!check.open) return "";
  if (check.status === "loading") return `<div class="check"><p class="muted note">Checking…</p></div>`;
  if (check.status === "error") return `<div class="check"><p class="error note">${esc(check.error)}</p></div>`;
  const d = check.data;
  if (!d) return "";
  const o = d.osm;
  const answer = check.q ? `<p class="check-answer">${explainTaxiway(check.q)}</p>` : "";
  return `
    <div class="check">
      <p class="note">OpenStreetMap has ${esc(o.named_ways)} named and ${esc(o.unnamed_ways)} unnamed taxiway segments here (${esc(o.labels.length)} different designators). Unnamed ones can't be labelled.</p>
      <p class="note muted">Designators found: ${o.labels.length ? o.labels.map(esc).join(", ") : "none"}</p>
      <form id="check-form" class="check-form">
        <input id="check-ref" value="${esc(check.q || "")}" placeholder="Taxiway, e.g. F" autocomplete="off">
        <button type="submit">Why isn't it shown?</button>
      </form>
      ${answer}
    </div>`;
}

// ---------- Scene ----------
function northArrow(r) {
  if (r.le_heading_deg_true == null) return "";
  const rot = 90 - r.le_heading_deg_true;   // the diagram has the runway axis pointing right
  const a = rot * RAD;
  const tx = Math.sin(a) * 17, ty = -Math.cos(a) * 17;
  return `<svg class="north" width="34" height="34" viewBox="-20 -20 40 40" role="img" aria-label="North">
    <title>North</title>
    <circle r="12" class="n-ring"/>
    <g transform="rotate(${rot.toFixed(1)})"><path d="M0 -9 L4 5 L0 2.5 L-4 5 Z" class="n-arrow"/></g>
    <text class="n-txt" x="${tx.toFixed(1)}" y="${ty.toFixed(1)}">N</text>
  </svg>`;
}

// Repeatable "random" numbers, so the grass looks the same every time the scene is drawn
function sceneRandom(seed) {
  let n = seed;
  return () => {
    n = (n * 16807) % 2147483647;
    return n / 2147483647;
  };
}

// Taxiways to draw, in runway coordinates [metres along, metres across (+ = left)].
// Airports with one runway have the whole airfield; the others have the exits of each runway.
function sceneRoads(junctions, airfield) {
  if (airfield) return airfield.taxiways.flatMap((t) => t.runs.map((pts) => ({ label: t.label, lane: t.kind === "taxilane", pts })));
  return ((junctions && junctions.junctions) || []).flatMap((j) => (j.arms || []).map((pts) => ({ label: j.ref, lane: false, pts })));
}

// The whole scene as SVG. Returns {svg, roads, hidden}: hidden = signs left out because they would overlap
function runwayScene(r, junctions, airfield, width) {
  const f = (n) => n.toFixed(1);
  const LEN = (airfield && airfield.length_m) || (junctions && junctions.length_m) || r.length_m || 1000;
  const margin = Math.max(100, LEN * 0.05);
  const ext = airfield ? airfield.extent : { s_min: 0, s_max: LEN, c_min: 0, c_max: 0 };
  const sMin = Math.min(ext.s_min, -margin), sMax = Math.max(ext.s_max, LEN + margin);
  const k = (width / (sMax - sMin)) * diagZoom;                  // pixels per metre
  const half = 125 / k;                                         // always at least 125 px of grass on both sides
  const cMin = Math.min(ext.c_min - 30, -half), cMax = Math.max(ext.c_max + 30, half);
  const W = Math.ceil((sMax - sMin) * k), H = Math.ceil((cMax - cMin) * k);
  const X = (s) => (s - sMin) * k, Y = (c) => (cMax - c) * k;   // left of the runway is drawn upwards

  const x0 = X(0), x1 = X(LEN), y = Y(0);
  const rw = Math.max(30, (r.width_m || 30) * k);               // wide enough to read the markings
  const roads = sceneRoads(junctions, airfield).filter((d) => d.pts.length > 1)
    .map((d) => ({ ...d, px: d.pts.map(([s, c]) => [X(s), Y(c)]) }));
  const line = (px) => px.map(([a, b]) => `${f(a)},${f(b)}`).join(" ");
  const roadW = Math.min(Math.max(9, 20 * k), rw * 0.6);         // always narrower than the runway

  // Pavement: aprons, then all road edges, then all road surfaces, so crossings join up cleanly
  const aprons = ((airfield && airfield.aprons) || []).map((p) => `<polygon class="sc-apron" points="${line(p.map(([s, c]) => [X(s), Y(c)]))}"/>`).join("");
  const stroke = (cls, extra) => roads.map((d) =>
    `<polyline class="${cls}" style="stroke-width:${f((d.lane ? 0.6 : 1) * roadW + extra)}px" points="${line(d.px)}"/>`).join("");
  const yellow = roads.filter((d) => !d.lane).map((d) => `<polyline class="sc-yellow" points="${line(d.px)}"/>`).join("");

  // The windsock goes on the first spot near the runway that is clear of taxiways
  const paved = roadPoints(roads);
  const spots = [1, -1].flatMap((side) => [130, 230, 330, 430].map((d) => [x0 + d, y + side * (rw / 2 + 42)]));
  const sock = spots.find((s) => s[0] < x1 - 30 && !paved.some((p) => Math.hypot(p[0] - s[0], p[1] - s[1]) < 34 + roadW / 2)) || spots[0];

  const { signs, taken, hidden } = sceneSigns(roads, { x0, x1, y, rw, roadW, W, H, k, sock });
  return {
    roads: roads.length, hidden,
    svg: `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Runway ${esc(r.le_ident)}/${esc(r.he_ident)} with its taxiways">
      <defs><pattern id="sc-grass" width="96" height="96" patternUnits="userSpaceOnUse"><rect width="96" height="96" fill="#5d9c46"/><rect width="48" height="96" fill="#66a84d"/></pattern></defs>
      <rect width="${W}" height="${H}" fill="url(#sc-grass)"/>
      ${sceneGrass(W, H)}${aprons}${stroke("sc-road-edge", 4)}${stroke("sc-road", 0)}${yellow}
      ${sceneRunway(r, x0, x1, y, rw)}${sceneTrees(paved, taken, { W, H, y, rw, roadW, airfield, X, Y })}${signs}${sceneWindsock(r, sock)}
    </svg>`,
  };
}

// Points about every 14 px along all taxiways, to keep other things off them
function roadPoints(roads) {
  return roads.flatMap((d) => d.px.flatMap((p, i) => {
    const q = d.px[i + 1] || p, n = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 14) || 1;
    return Array.from({ length: n }, (_, j) => [p[0] + ((q[0] - p[0]) * j) / n, p[1] + ((q[1] - p[1]) * j) / n]);
  }));
}

// Tufts and flowers, always in the same places
function sceneGrass(W, H) {
  const rnd = sceneRandom(7);
  let tufts = "", flowers = "";
  for (let i = 0; i < (W * H) / 2600; i++) {
    const x = Math.round(rnd() * W), y = Math.round(rnd() * H);
    if (i % 9) tufts += `M${x} ${y}l-2 -5M${x} ${y}v-6M${x} ${y}l2 -5`;
    else flowers += `<circle cx="${x}" cy="${y}" r="1.6" fill="${i % 2 ? "#fff" : "#ffd84d"}"/>`;
  }
  return `<path d="${tufts}" class="sc-tuft"/>${flowers}`;
}

// The runway with its markings, from x0 to x1
function sceneRunway(r, x0, x1, y, rw) {
  const f = (n) => n.toFixed(1);
  const grass = surfaceName(r.surface) === "Grass";
  const top = y - rw / 2, bottom = y + rw / 2, len = x1 - x0;
  let s = `<rect x="${f(x0 - 3)}" y="${f(top - 3)}" width="${f(len + 6)}" height="${f(rw + 6)}" rx="3" class="sc-shoulder${grass ? " grass" : ""}"/>
    <rect x="${f(x0)}" y="${f(top)}" width="${f(len)}" height="${f(rw)}" class="sc-rwy${grass ? " grass" : ""}"/>`;
  // Threshold stripes, number and aiming point at each end. dir points down the runway from that end.
  [[x0, 1, r.le_ident], [x1, -1, r.he_ident]].forEach(([x, dir, ident]) => {
    if (!grass) {
      for (let i = 0; i < 6; i++) {
        const yy = top + rw * (0.1 + i * 0.145);
        s += `<rect x="${f(Math.min(x + dir * 5, x + dir * 21))}" y="${f(yy)}" width="16" height="${f(rw * 0.075)}" class="sc-white"/>`;
      }
      if (len > 420) {
        [-1, 1].forEach((side) => {
          s += `<rect x="${f(Math.min(x + dir * 78, x + dir * 98))}" y="${f(y + side * rw * 0.25 - rw * 0.06)}" width="20" height="${f(rw * 0.12)}" class="sc-white"/>`;
        });
      }
    }
    const size = Math.min(17, (rw * 0.92) / (Math.max(2, (ident || "").length) * 0.62));
    s += `<text transform="translate(${f(x + dir * 34)} ${f(y)}) rotate(${dir * 90})" class="sc-num" style="font-size:${f(size)}px">${esc(ident)}</text>`;
  });
  if (!grass) {
    s += `<path d="M${f(x0)} ${f(top + 2)}H${f(x1)}M${f(x0)} ${f(bottom - 2)}H${f(x1)}" class="sc-edge"/>`;
    s += `<path d="M${f(x0 + 52)} ${f(y)}H${f(x1 - 52)}" class="sc-centre"/>`;
  }
  // Edge lights, or white boards beside a grass runway
  const n = Math.max(2, Math.round(len / 55));
  for (let i = 0; i <= n; i++) {
    const x = x0 + (len * i) / n;
    [top - 6, bottom + 6].forEach((yy) => {
      s += grass ? `<rect x="${f(x - 4)}" y="${f(yy - 1.5)}" width="8" height="3" class="sc-white"/>`
        : `<circle cx="${f(x)}" cy="${f(yy)}" r="4.5" class="sc-glow"/><circle cx="${f(x)}" cy="${f(yy)}" r="1.8" class="sc-white"/>`;
    });
  }
  return s;
}

// One sign per taxiway, beside it on the left as you taxi away from the runway
function sceneSigns(roads, v) {
  const f = (n) => n.toFixed(1);
  const spots = [];
  roads.filter((d) => d.label && !d.lane).forEach((d) => {
    const seg = d.px.slice(1).map((p, i) => Math.hypot(p[0] - d.px[i][0], p[1] - d.px[i][1]));
    const total = seg.reduce((a, b) => a + b, 0);
    if (total < 14) return;                                     // too short to carry a sign
    let left = total * 0.55, i = 0;                             // walk just over halfway along it
    while (i < seg.length - 1 && left > seg[i]) left -= seg[i++];
    const [a, b] = [d.px[i], d.px[i + 1]];
    const t = seg[i] ? left / seg[i] : 0, len = seg[i] || 1;
    const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    let dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
    const along = Math.abs(dx) >= 0.7;
    if (along ? dx < 0 : dy * (y < v.y ? -1 : 1) < 0) { dx = -dx; dy = -dy; }
    spots.push({ label: d.label, x, y, dx, dy, near: Math.abs(y - v.y) });
  });
  // The same letter at most once per 400 m, the ones nearest the runway first
  spots.sort((a, b) => a.near - b.near);
  const kept = [];
  spots.forEach((c) => {
    if (!kept.some((o) => o.label === c.label && Math.hypot(o.x - c.x, o.y - c.y) < 400 * v.k)) kept.push(c);
  });

  const h = 19, taken = [{ x: v.x0 - 8, y: v.y - v.rw / 2 - 8, w: v.x1 - v.x0 + 16, h: v.rw + 16 },
    { x: v.sock[0] - 28, y: v.sock[1] - 28, w: 56, h: 56 }];
  const clash = (a, b) => a.x < b.x + b.w + 3 && b.x < a.x + a.w + 3 && a.y < b.y + b.h + 6 && b.y < a.y + a.h + 6;
  let signs = "", hidden = 0;
  kept.forEach((c) => {
    const w = Math.max(24, c.label.length * 9 + 12);
    const lx = c.dy, ly = -c.dx;                                // left of the direction of travel, on screen
    const reach = v.roadW / 2 + Math.abs(lx) * (w / 2) + Math.abs(ly) * (h / 2) + 5;
    const spot = [[1, 0], [-1, 0], [1, 14], [-1, 14], [1, 28], [-1, 28]].map(([side, extra]) => ({
      x: c.x + side * lx * (reach + extra) - w / 2, y: c.y + side * ly * (reach + extra) - h / 2, w, h,
    })).find((b) => b.x > 2 && b.y > 2 && b.x + w < v.W - 2 && b.y + h + 6 < v.H && !taken.some((p) => clash(b, p)));
    if (!spot) { hidden++; return; }
    taken.push(spot);
    signs += sceneSign(spot, c.label);
  });
  return { signs, taken, hidden };

  function sceneSign(b, text) {
    return `<g><ellipse cx="${f(b.x + b.w / 2)}" cy="${f(b.y + h + 5)}" rx="${f(b.w / 2)}" ry="2.5" class="sc-shadow"/>
      <path d="M${f(b.x + 5)} ${f(b.y + h)}v5M${f(b.x + b.w - 5)} ${f(b.y + h)}v5" class="sc-post"/>
      <rect x="${f(b.x)}" y="${f(b.y)}" width="${f(b.w)}" height="${h}" rx="3" class="sc-sign"/>
      <text x="${f(b.x + b.w / 2)}" y="${f(b.y + h / 2 + 0.5)}" class="sc-sign-t">${esc(text)}</text></g>`;
  }
}

// A few trees, kept off the pavement, the signs and the windsock
function sceneTrees(paved, taken, v) {
  const f = (n) => n.toFixed(1);
  const rnd = sceneRandom(42);
  const aprons = ((v.airfield && v.airfield.aprons) || []).map((p) => p.map(([s, c]) => [v.X(s), v.Y(c)]));
  let s = "";
  for (let i = 0, drawn = 0; i < 300 && drawn < v.W / 45; i++) {
    const x = 14 + rnd() * (v.W - 28), y = 16 + rnd() * (v.H - 32), size = 8 + rnd() * 6;
    const free = Math.abs(y - v.y) > v.rw / 2 + 45
      && !paved.some((p) => Math.hypot(p[0] - x, p[1] - y) < v.roadW / 2 + size + 6)
      && !taken.some((b) => x > b.x - 18 && x < b.x + b.w + 18 && y > b.y - 18 && y < b.y + b.h + 24)
      && !aprons.some((ring) => ptInRing([x, y], ring));
    if (!free) continue;
    drawn++;
    s += `<ellipse cx="${f(x + 3)}" cy="${f(y + 5)}" rx="${f(size)}" ry="${f(size * 0.8)}" class="sc-shadow"/>
      <circle cx="${f(x)}" cy="${f(y)}" r="${f(size)}" fill="#2f6b34"/><circle cx="${f(x - size * 0.25)}" cy="${f(y - size * 0.3)}" r="${f(size * 0.6)}" fill="#418a45"/>`;
  }
  return s;
}

// The windsock follows the METAR wind. The runway points right, so angles are measured from its heading.
function sceneWindsock(r, [x, y]) {
  const known = wind && wind.dir != null && wind.speed_kt && r.le_heading_deg_true != null;
  const deg = known ? wind.dir + 180 - r.le_heading_deg_true : 90;
  const len = known ? 14 + Math.min(wind.speed_kt, 25) * 0.7 : 10;   // it hangs short in light wind
  const stripes = [0, 1, 2, 3].map((i) => {
    const a = (len / 4) * i, b = (len / 4) * (i + 1), w = (t) => 6 - (3 * t) / len;
    return `<path d="M${a} ${-w(a)}L${b} ${-w(b)}V${w(b)}L${a} ${w(a)}Z" fill="${i % 2 ? "#fff" : "#f4661b"}"/>`;
  }).join("");
  return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)})"><title>${esc(windText())}</title>
    <circle r="17" class="sc-sockring"/><g transform="rotate(${deg.toFixed(0)})">${stripes}</g><circle r="2.5" fill="#fff" stroke="#333"/></g>`;
}

// ---------- Events ----------
document.addEventListener("click", (e) => {
  const t = e.target;
  if (t.closest("#open-diagram")) { openDiagram(); return; }
  // Clicking the dark area around the window hits the dialog element itself
  if (t.closest("[data-diagram-close]") || t.id === "diagram-dialog") { $("#diagram-dialog").close(); return; }
  const z = t.closest("[data-zoom]");
  if (z) { diagZoom = Number(z.dataset.zoom); renderDiagram(); return; }
  if (t.closest("[data-check]")) {
    check.open = !check.open;
    if (check.open && check.status === "idle") loadCheck(current.airport.ident);
    else renderDiagram();
  }
});
document.addEventListener("submit", (e) => {
  if (e.target.id !== "check-form") return;
  e.preventDefault();
  check.q = $("#check-ref").value.trim();
  renderDiagram();
});

let diagramResize;
window.addEventListener("resize", () => {
  clearTimeout(diagramResize);
  diagramResize = setTimeout(renderDiagram, 150);
});
