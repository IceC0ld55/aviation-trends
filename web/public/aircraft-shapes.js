// The built-in side views of aircraft, drawn as SVG. Loaded after sketches.js and before aircraft.js.
// SKETCHES has one drawing per key used in aircraft_types.json. Types without a key get a general shape for their ICAO
// class ("L1P": landplane, one engine, piston). A hand-drawn file can replace any of them, see aircraftPicture below. Units: airliners in decimetres, small aircraft in centimetres.

const SK = {
  path: (d, cls = "sk-body") => `<path class="${cls}" d="${d}"/>`,
  line: (d, cls = "sk-line") => `<path class="${cls}" d="${d}"/>`,
  circle: (x, y, r, cls = "sk-body") => `<circle class="${cls}" cx="${x}" cy="${y}" r="${r}"/>`,
  wheel: (x, y, r) => `<circle class="sk-tyre" cx="${x}" cy="${y}" r="${r}"/><circle class="sk-hub" cx="${x}" cy="${y}" r="${r * 0.42}"/>`,
};

// The frame of a drawing: the view box and the ground line
const skSvg = (x, y, w, h, ground, body) => `<svg class="ac-sketch" viewBox="${x} ${y} ${w} ${h}" role="img" aria-label="Sketch of the aircraft, side view">
  <path class="sk-ground" d="M${x + w * 0.04} ${ground}H${x + w * 0.96}"/>${body}</svg>`;

// ---------- Jets and turboprops ----------
// len = length, r = fuselage radius. engines: wing (one per side seen), wing2, tail, prop
function skAirliner({ len: L, r, fin = 60, engine = 11, engines = "wing", tip = "fence", tTail = false, nose = 0, hump = false, dorsal = false, windows = true, wingAt = 0.36, highWing = false }) {
  const w = L * wingAt, gy = r + (highWing ? 9 : engines === "tail" ? 14 : 13 + engine), n = r * (1.9 + nose);
  const chord = L * 0.2, wheel = Math.max(4.5, r * 0.26);
  const out = [];
  // far-side wing tip and tailplane are left out: the sketch stays clean
  const finX = L - r * (tTail ? 4.4 : 3.6);
  out.push(SK.path(`M${finX} ${-r + 1}${dorsal ? `L${finX + 14} ${-r - 7}` : ""}L${L - r * 1.25} ${-r - fin}H${L - r * 0.05 + (tTail ? 6 : 0)}L${L - r * 0.75} ${-r * 0.45}Z`));
  out.push(SK.line(`M${L - r * 0.62} ${-r - fin + 3}L${L - r * 1.35} ${-r * 0.8}`));
  // gear
  const main = w + chord * 0.86, front = n * 1.25;
  out.push(SK.line(`M${front} ${r * 0.8}V${gy - wheel}M${main} ${r * 0.8}V${gy - wheel}`, "sk-leg"));
  out.push(SK.wheel(front, gy - wheel * 0.85, wheel * 0.85), SK.wheel(main, gy - wheel, wheel));
  if (r > 26) out.push(SK.wheel(main + wheel * 2.3, gy - wheel, wheel));
  // fuselage
  const top = hump
    ? `C${n * 0.25} ${-r * 0.3} ${n * 0.4} ${-r * 1.5} ${n * 0.95} ${-r * 1.55}H${L * 0.24}C${L * 0.3} ${-r * 1.55} ${L * 0.31} ${-r} ${L * 0.36} ${-r}`
    : `C${n * 0.16} ${-r * 0.35} ${n * 0.42} ${-r * 0.6} ${n * 0.55} ${-r * 0.72}C${n * 0.75} ${-r * 0.95} ${n * 0.9} ${-r} ${n * 1.15} ${-r}`;
  out.push(SK.path(`M0 ${r * 0.22}${top}H${L - r * 2.4}C${L - r * 1.2} ${-r} ${L - r * 0.4} ${-r * 0.75} ${L} ${-r * 0.42}C${L - r * 1.6} ${r * 0.2} ${L - r * 3.2} ${r} ${L - r * 5.2} ${r}H${n * 0.9}C${n * 0.35} ${r} ${n * 0.02} ${r * 0.75} 0 ${r * 0.22}Z`));
  // cockpit, doors, cabin windows, belly line
  const cy = hump ? -r * 0.95 : -r * 0.42;
  out.push(SK.path(`M${n * 0.42} ${cy}L${n * 0.56} ${cy - r * 0.24}H${n * 0.8}L${n * 0.82} ${cy}Z`, "sk-glass"));
  out.push(SK.line(`M${n * 0.67} ${cy}V${cy - r * 0.24}`));
  const door = (x) => `<rect class="sk-door" x="${x}" y="${-r * 0.42}" width="${r * 0.38}" height="${r * 0.82}" rx="1.5"/>`;
  out.push(door(n * 1.15), door(L - r * 4.6));
  if (L > 400 && windows) out.push(door(w - r * 0.6), door(w + chord * 1.5));
  if (windows) out.push(`<path class="sk-windows" d="M${n * 1.15 + r * 0.8} ${-r * 0.12}H${L - r * 5}"/>`);
  if (hump) out.push(`<path class="sk-windows" d="M${n * 1.2} ${-r * 0.95}H${L * 0.25}"/>`);
  out.push(SK.line(`M${n * 0.6} ${r * 0.5}H${L - r * 4.4}`, "sk-accent"));
  // tailplane
  out.push(tTail
    ? SK.path(`M${L - r * 1.9} ${-r - fin}C${L - r * 1.2} ${-r - fin - 4} ${L} ${-r - fin - 3} ${L + r * 0.9} ${-r - fin + 1}H${L - r * 1.9}Z`)
    : SK.path(`M${L - r * 3.1} ${-r * 0.3}L${L - r * 0.9} ${-r * 0.02}H${L - r * 0.1}L${L - r * 1.3} ${-r * 0.38}Z`));
  // engines
  const jet = (x, y, e) => SK.path(`M${x} ${y - e}C${x + e * 1.4} ${y - e * 1.22} ${x + e * 2.6} ${y - e * 1.1} ${x + e * 3.5} ${y - e * 0.62}L${x + e * 4.3} ${y - e * 0.2}V${y + e * 0.2}L${x + e * 3.5} ${y + e * 0.62}C${x + e * 2.6} ${y + e * 1.05} ${x + e * 1.4} ${y + e * 1.1} ${x} ${y + e}C${x - e * 0.25} ${y + e * 0.4} ${x - e * 0.25} ${y - e * 0.4} ${x} ${y - e}Z`)
    + SK.line(`M${x + e * 0.45} ${y - e * 1.06}C${x + e * 0.2} ${y - e * 0.4} ${x + e * 0.2} ${y + e * 0.4} ${x + e * 0.45} ${y + e * 1.03}M${x + e * 2.5} ${y - e * 1.05}V${y + e * 1.0}`);
  if (engines === "tail") out.push(jet(L - r * 6.6, -r * 0.55, engine));
  // wing: seen from the side it is a thin blade coming towards you, with the tip further back
  if (highWing) {
    out.push(SK.path(`M${w} ${-r - 1}C${w + 6} ${-r - 7} ${w + chord * 0.5} ${-r - 6} ${w + chord * 0.75} ${-r - 1}Z`));
    const e = engine, x = w - e * 2.6, y = -r - 1;
    out.push(SK.path(`M${x} ${y - e * 0.45}C${x + e} ${y - e} ${x + e * 4} ${y - e} ${x + e * 6} ${y}C${x + e * 4} ${y + e * 0.9} ${x + e} ${y + e * 1.1} ${x} ${y + e * 0.45}Z`));
    out.push(SK.path(`M${x} ${y - e * 0.45}C${x - e * 0.9} ${y - e * 0.3} ${x - e * 0.9} ${y + e * 0.3} ${x} ${y + e * 0.45}Z`), `<ellipse class="sk-prop" cx="${x - 1}" cy="${y}" rx="1.6" ry="${e * 2.9}"/>`);
  } else {
    if (engines === "wing2") out.push(jet(w + chord * 0.42, r + engine * 0.35, engine * 0.92));
    if (engines !== "tail") out.push(jet(w - engine * 1.6, r + engine * 0.55, engine));
    const x = w + chord * 1.12, y = r * 0.72;
    out.push(SK.path(`M${w} ${r * 0.42}C${w + chord * 0.4} ${r * 0.46} ${w + chord * 0.8} ${y - 1} ${x} ${y - 1}H${x + chord * 0.2}C${w + chord} ${r * 0.95} ${w + chord * 0.4} ${r * 0.86} ${w} ${r * 0.42}Z`));
    if (tip === "sharklet") out.push(SK.path(`M${x} ${y - 1}C${x + chord * 0.12} ${y - 4} ${x + chord * 0.2} ${y - 12} ${x + chord * 0.27} ${y - 24}H${x + chord * 0.33}L${x + chord * 0.22} ${y}Z`));
    if (tip === "fence") out.push(SK.path(`M${x + 2} ${y - 1}L${x + chord * 0.2} ${y - 8}L${x + chord * 0.25} ${y + 6}Z`));
  }
  const topY = -r - fin - 10, side = L * 0.04;
  return skSvg(-side, topY, L + side * 2 + (tTail ? r : 0), gy - topY + 6, gy, out.join(""));
}

// ---------- Light aircraft ----------
const skProp = (x, y, ry) => `<ellipse class="sk-prop" cx="${x}" cy="${y}" rx="4" ry="${ry}"/>`;
const skSpinner = (x, y, r) => SK.path(`M${x} ${y - r}C${x - r * 1.1} ${y - r * 0.8} ${x - r * 1.5} ${y - r * 0.2} ${x - r * 1.5} ${y}C${x - r * 1.5} ${y + r * 0.2} ${x - r * 1.1} ${y + r * 0.8} ${x} ${y + r}Z`);

// Cessna shape: high wing with a strut. sx, sy squeeze it for the smaller 152; turbine: a longer nose with an exhaust
function skHighWing({ sx = 1, sy = 1, rearWindow = true, turbine = false, classic = false }) {
  const nose = turbine ? -70 : 0, gear = !classic;
  const b = [
    SK.path("M590 116C640 104 668 60 700 8C704 2 712 0 720 0H764C772 0 774 6 772 12L748 122Z"),              // fin
    SK.line("M742 4L716 118M600 113L700 112"),
    SK.line(`M${gear ? "112 176L98 232M300 184L338 236" : "170 178L188 232M806 136L816 158"}`, "sk-leg"),
    SK.path(`M${nose + 28} 130C${nose + 34} 120 ${nose + 60} 116 172 108L238 56H398C430 66 470 98 512 106L786 118C800 120 806 126 804 134C700 158 520 188 390 194H150C90 194 ${nose + 40} 184 ${nose + 28} 168Z`),
    skSpinner(nose + 28, 148, 17), skProp(nose + 20, 148, 86),
    SK.path("M184 106L242 64H262V108Z", "sk-glass"), SK.path("M272 64H338V110H272Z", "sk-glass"),
    rearWindow ? SK.path("M348 64H392L424 108H348Z", "sk-glass") : "",
    SK.path("M402 66C430 72 452 90 474 102H436Z", "sk-glass"),
    SK.line("M266 60V190M342 60L344 190M266 190H344M118 116L120 190"),
    SK.line(`M${nose + 34} 158C180 150 420 146 796 128`, "sk-accent"),
    turbine ? SK.path("M-10 172L-24 188L4 190L16 176Z") : SK.line("M44 178H92M50 184H86"),
    SK.path("M658 118C690 108 760 108 802 116C812 118 812 124 802 125C760 128 690 126 658 118Z"),              // tailplane
    SK.path("M214 50C220 34 262 28 310 34C350 40 384 50 404 58C350 62 260 62 222 60C214 58 212 54 214 50Z"),   // wing
    SK.path("M292 60L268 180L276 181L304 61Z"),
    gear ? SK.wheel(97, 246, 20) + SK.wheel(340, 246, 23) : SK.wheel(190, 240, 28) + SK.wheel(818, 164, 11),
    gear ? SK.path("M64 240C76 214 118 214 134 242C118 232 80 232 64 240Z") : "",
  ].join("");
  return skSvg(nose * sx - (classic ? 4 : 14), (classic ? 0 : -14) * sy, (850 - nose) * sx, (classic ? 280 : 294) * sy, 269 * sy, `<g transform="scale(${sx} ${sy})${classic ? " rotate(8.4 190 268)" : ""}">${b}</g>`);
}

// Piper shape: low wing. cabin: cherokee, tomahawk, sleek (Cirrus, Diamond, Robin). twin: engines on the wing
function skLowWing({ cabin = "cherokee", tTail = false, twin = false, turbine = false, stretch = 1 }) {
  const nose = turbine && !twin ? -70 : 0;
  const cabins = {
    cherokee: [SK.path("M196 104C224 72 250 58 290 56H380C420 58 452 82 484 102Z"),
      SK.path("M212 102C232 80 252 68 270 66V102Z", "sk-glass"), SK.path("M280 66H334V102H280Z", "sk-glass"), SK.path("M344 66H384C404 70 420 84 436 102H344Z", "sk-glass"),
      SK.line("M275 58V150M339 58V150H275")],
    tomahawk: [SK.path("M184 106C214 62 246 42 290 40H352C396 42 428 74 462 106Z"),
      SK.path("M202 104C226 70 250 53 276 51V104Z", "sk-glass"), SK.path("M286 50H350V104H286Z", "sk-glass"), SK.path("M360 51C392 56 416 80 438 104H360Z", "sk-glass"),
      SK.line("M281 42V154M355 42V154H281")],
    sleek: [SK.path("M180 106C230 66 268 52 310 52C380 52 430 80 500 106Z"),
      SK.path("M204 104C240 76 264 64 290 62V104Z", "sk-glass"), SK.path("M300 62C350 60 392 78 436 104H300Z", "sk-glass"), SK.line("M295 54V154H372V74")],
  };
  const top = turbine && !twin ? 112 : 114;
  const fin = tTail
    ? SK.path("M560 118C600 106 622 60 640 8H706C708 50 700 90 690 128Z") + SK.line("M676 10L664 124") + SK.path("M612 8C640 -4 710 -4 742 4C748 8 740 12 728 12H620C612 12 610 10 612 8Z")
    : SK.path("M528 114C590 106 624 70 652 26C656 20 662 18 668 18H708C716 18 718 24 716 30L694 128Z") + SK.line("M684 22L660 124");
  const engineAt = twin ? SK.path("M150 142C156 124 190 118 250 122L352 142C330 166 220 176 170 168C156 164 148 152 150 142Z") + skSpinner(152, 146, 14) + skProp(145, 146, 74) + SK.line("M196 122V169") : "";
  const front = twin
    ? "M22 150C30 128 90 112 190 104"
    : `M${nose + 28} 126C${nose + 34} ${top + 4} ${nose + 70} ${top} 190 104`;
  const b = [
    fin,
    SK.line("M112 176L100 224M330 176L346 224", "sk-leg"),
    ...cabins[cabin],
    SK.path(`${front}H480L690 116C708 118 716 124 714 132C640 152 500 186 380 190H140C80 190 ${twin ? "40 176 22 150" : `${nose + 40} 182 ${nose + 28} 166`}Z`),
    twin ? "" : skSpinner(nose + 28, 146, 17) + skProp(nose + 20, 146, 84),
    SK.line(`M${twin ? 34 : nose + 32} 152C200 142 420 140 704 126`, "sk-accent"),
    cabin === "cherokee" ? SK.line("M275 104V150H339V104") : cabin === "tomahawk" ? SK.line("M281 106V156H355V106") : SK.line("M295 106V156H372V106"),
    SK.line(twin ? "M96 122L100 184" : "M118 112L120 188"),
    turbine && !twin ? SK.path("M-6 168L-22 186L6 188L20 172Z") : "",
    tTail ? "" : SK.path("M600 122C636 112 716 112 752 120C760 124 752 128 742 129C700 131 640 130 600 122Z"),
    SK.path("M206 176C214 162 250 158 300 162C350 166 392 176 412 184C360 192 250 194 216 188C206 186 202 182 206 176Z"),   // wing
    engineAt,
    SK.wheel(98, 236, 19), SK.wheel(348, 235, 20),
  ].join("");
  return skSvg(nose * stretch - 14, -16, (782 - nose) * stretch, 280, 255, stretch === 1 ? b : `<g transform="scale(${stretch} 1)">${b}</g>`);
}

// One drawing each
const skHelicopter = () => skSvg(-20, 10, 860, 300, 288, [
  SK.path("M330 122L720 132C735 100 752 78 770 66H792L776 150C770 160 750 162 735 160L380 200Z"),
  SK.circle(762, 118, 46, "sk-prop"), SK.wheel(762, 118, 5),
  SK.path("M60 178C70 130 130 88 220 84H330C380 90 400 130 392 180C386 214 340 232 280 234H140C90 232 58 212 60 178Z"),
  SK.path("M82 172C96 134 136 104 190 100V176Z", "sk-glass"), SK.path("M204 100H286V176H204Z", "sk-glass"),
  SK.line("M197 88V230M293 88V230M70 196H390"), SK.line("M66 206C150 212 300 212 386 196", "sk-accent"),
  SK.path("M214 84C220 62 250 56 290 58C330 60 352 72 360 92Z"), SK.path("M262 58V34H278V58Z"),
  SK.path("M10 32C120 22 420 22 530 32C420 38 120 38 10 32Z"),
  SK.line("M160 234L150 280M310 234L322 280", "sk-leg"), SK.line("M78 266C82 282 96 284 110 284H380", "sk-leg"),
].join(""));

const skGlider = () => skSvg(-14, 0, 790, 210, 198, [
  SK.path("M610 108L668 22H716L700 116Z"), SK.line("M694 26L676 110"), SK.path("M640 22C670 12 720 12 750 20C754 24 748 28 740 28H646C638 28 636 24 640 22Z"),
  SK.path("M0 134C40 96 130 74 210 76C290 80 330 98 400 102L700 104C712 106 712 116 700 118L400 132C330 148 260 168 170 170C90 170 30 160 0 134Z"),
  SK.path("M52 114C96 90 140 82 200 84C226 88 236 98 240 110Z", "sk-glass"), SK.line("M140 86V112M10 138C150 148 420 126 700 110", "sk-accent"),
  SK.path("M230 92C240 80 280 78 320 84C350 90 366 96 372 100C330 106 260 106 236 102C228 100 226 96 230 92Z"), SK.wheel(220, 178, 18),
].join(""));

const skBalloon = () => skSvg(-150, 0, 620, 420, 412, [
  SK.path("M160 0C60 0 0 70 0 150C0 230 90 290 130 330H190C230 290 320 230 320 150C320 70 260 0 160 0Z"),
  SK.line("M160 0C110 60 100 240 146 330M160 0C210 60 220 240 174 330M0 150H320", "sk-line"), SK.line("M22 210C90 230 230 230 298 210", "sk-accent"),
  SK.line("M134 332L140 372M186 332L180 372"), SK.path("M134 372H186L182 410H138Z"),
].join(""));

const SKETCHES = {
  pa38: () => skLowWing({ cabin: "tomahawk", tTail: true }),
  pa28: () => skLowWing({ cabin: "cherokee" }),
  low: () => skLowWing({ cabin: "sleek" }),
  lowturbine: () => skLowWing({ cabin: "sleek", turbine: true, stretch: 1.12 }),
  twin: () => skLowWing({ cabin: "cherokee", twin: true, stretch: 1.12 }),
  twinturbine: () => skLowWing({ cabin: "cherokee", twin: true, tTail: true, stretch: 1.2 }),
  c152: () => skHighWing({ sx: 0.9, sy: 0.97, rearWindow: false }),
  c172: () => skHighWing({}),
  high: () => skHighWing({ rearWindow: false, classic: true }),
  highturbine: () => skHighWing({ turbine: true, sx: 1.12 }),
  a318: () => skAirliner({ len: 314, r: 20, fin: 66 }),
  a319: () => skAirliner({ len: 338, r: 20 }),
  a320: () => skAirliner({ len: 376, r: 20 }),
  a321: () => skAirliner({ len: 445, r: 20 }),
  a320neo: () => skAirliner({ len: 376, r: 20, engine: 13, tip: "sharklet" }),
  a321neo: () => skAirliner({ len: 445, r: 20, engine: 13, tip: "sharklet" }),
  b733: () => skAirliner({ len: 334, r: 19, nose: 0.25, dorsal: true, tip: "none", engine: 10 }),
  b737: () => skAirliner({ len: 336, r: 19, nose: 0.25, dorsal: true, tip: "sharklet", engine: 11 }),
  b738: () => skAirliner({ len: 395, r: 19, nose: 0.25, dorsal: true, tip: "sharklet", engine: 11 }),
  b739: () => skAirliner({ len: 421, r: 19, nose: 0.25, dorsal: true, tip: "sharklet", engine: 11 }),
  narrow: () => skAirliner({ len: 365, r: 17, engine: 11, tip: "sharklet" }),
  wide: () => skAirliner({ len: 620, r: 29, fin: 86, engine: 18, tip: "none" }),
  quad: () => skAirliner({ len: 660, r: 30, fin: 88, engine: 14, engines: "wing2", tip: "sharklet" }),
  b747: () => skAirliner({ len: 706, r: 31, fin: 100, engine: 15, engines: "wing2", tip: "sharklet", hump: true }),
  bizjet: () => skAirliner({ len: 240, r: 12, fin: 34, engine: 7.5, engines: "tail", tTail: true, tip: "sharklet", wingAt: 0.42 }),
  turboprop: () => skAirliner({ len: 260, r: 14, fin: 46, engine: 6.5, engines: "prop", highWing: true, tTail: true, wingAt: 0.4 }),
  helicopter: skHelicopter,
  glider: skGlider,
  balloon: skBalloon,
};

// A general shape for types without a sketch of their own
function skFallback(cls, typeCode) {
  if (/^GLI[DM]$/.test(typeCode || "")) return "glider";
  if (typeCode === "BALL") return "balloon";
  const [kind, count, engine] = cls || "";
  if (kind === "H" || kind === "G") return "helicopter";
  if (!count) return null;
  if (engine === "J") return Number(count) >= 4 ? "quad" : "bizjet";
  if (engine === "T") return count === "1" ? "lowturbine" : "twinturbine";
  return count === "1" ? "low" : "twin";
}

// The picture for an aircraft from the API: {html, drawn, exact}, or null. A hand-drawn file from sketches/aircraft
// comes first: for this very aircraft (g-rvrm), then its type (pa38), then the shape (low). drawn: it is such a file.
// exact is false when the picture is a general shape, not this type.
const GENERAL_SHAPES = new Set(["low", "high", "twin", "wide", "narrow", "quad", "bizjet", "turboprop", "helicopter", "lowturbine", "highturbine", "twinturbine"]);
function aircraftPicture({ registration, type_code: type, class: cls, sketch: key }) {
  const shape = SKETCHES[key] ? key : skFallback(cls, type);
  const name = [registration, type, shape].find((n) => n && sketchUrl(`aircraft/${n}`));
  if (!name && !shape) return null;
  const exact = name === registration || name === type || (shape === key && !GENERAL_SHAPES.has(shape));
  if (!name) return { html: SKETCHES[shape](), drawn: false, exact };
  return { html: `<img class="ac-sketch" src="${sketchUrl(`aircraft/${name}`)}" alt="Drawing of the aircraft">`, drawn: true, exact };
}
