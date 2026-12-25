// Hand-drawn pictures. Files put in the folder web/public/sketches take the place of the drawings in the code.
// Which name belongs to which place is listed in web/public/sketches/README.md. Loaded after common.js.

const SKETCH_FOLDERS = ["aircraft", "weather", "icons", "pictures"];
const SKETCH_FILE = /^(.+)\.(svg|png|webp|avif|jpe?g|gif)$/i;
const sketchFiles = {};                   // "weather/rain" -> "/sketches/weather/rain.png"

// Ask the web server which files are there (nginx.conf lets it list these folders). app.js waits for this before
// it draws anything. Without an answer the built-in drawings are used.
async function loadSketches() {
  await Promise.all(SKETCH_FOLDERS.map(async (folder) => {
    try {
      const files = await getJson(`/sketches/${folder}/`, { signal: AbortSignal.timeout(3000) });
      files.forEach(({ name }) => {
        const m = SKETCH_FILE.exec(name);
        if (m) sketchFiles[`${folder}/${m[1].toLowerCase()}`] = `/sketches/${folder}/${encodeURIComponent(name)}`;
      });
    } catch (e) { /* built-in drawings */ }
  }));
  // Places in index.html that can be replaced
  document.querySelectorAll("[data-sketch]").forEach((el) => {
    if (sketchUrl(el.dataset.sketch)) el.outerHTML = sketch(el.dataset.sketch, el.outerHTML);
  });
}

// The address of a hand-drawn file, or undefined. name: "icons/fir"
const sketchUrl = (name) => sketchFiles[name.toLowerCase()];

// The hand-drawn picture as HTML if there is one, else the built-in drawing. The picture takes over the
// class and size of the built-in one, so it fits the same place.
function sketch(name, builtIn) {
  const url = sketchUrl(name);
  if (!url) return builtIn;
  const tag = /^<[^>]*>/.exec(builtIn)[0];
  const same = tag.match(/\s(class|width|height|style)="[^"]*"/g) || [];
  return `<img src="${url}" alt=""${same.join("")}>`;
}
