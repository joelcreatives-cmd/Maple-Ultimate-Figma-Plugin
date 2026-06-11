// Runs the REAL bundled plugin (dist/code.js) against a mock Figma API.
//
//   • Asset Export test — always runs: builds a mock page, drives a scan
//     through the bundle, and checks classification + exported bytes + focus.
//   • Web Import tests — run when the helper backend is reachable (SERVER,
//     default http://localhost:4100); otherwise they are skipped with a note.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = process.env.SERVER || "http://localhost:4100";

// --- Mock Figma scene graph -------------------------------------------------
const stats = {
  created: { FRAME: 0, RECTANGLE: 0, TEXT: 0, VECTOR: 0 },
  images: 0,
  imageErrors: 0,
  vectors: 0,
  vectorErrors: 0,
  autoLayout: 0,
  components: 0,
  instances: 0,
  fontLoads: new Set(),
  fontFails: 0,
};

let nodeSeq = 0;
const nodeRegistry = new Map(); // id -> node (for getNodeByIdAsync)
const exportCalls = []; // every exportAsync invocation, for scale assertions

function baseNode(type) {
  stats.created[type] = (stats.created[type] || 0) + 1;
  const node = {
    type,
    id: "node-" + ++nodeSeq,
    visible: true,
    children: [],
    x: 0, y: 0, width: 0, height: 0, opacity: 1, rotation: 0,
    name: "",
    fills: [], strokes: [], effects: [],
    cornerRadius: 0,
    topLeftRadius: 0, topRightRadius: 0, bottomRightRadius: 0, bottomLeftRadius: 0,
    clipsContent: true,
    // auto-layout props (assigned freely by the plugin)
    layoutMode: "NONE", itemSpacing: 0,
    paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
    primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN",
    primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO",
    resize(w, h) { this.width = w; this.height = h; },
    appendChild(c) { this.children.push(c); },
    remove() {},
    // Asset Export path: deterministic, per-node-unique bytes per format.
    // Zero-area nodes fail like the real API does.
    async exportAsync(opts) {
      exportCalls.push({ id: this.id, opts });
      if (!(this.width > 0) || !(this.height > 0)) {
        throw new Error("cannot export node with zero area");
      }
      if (opts && opts.format === "SVG") {
        return new TextEncoder().encode(`<svg id="${this.id}"/>`);
      }
      const idBytes = Array.from(this.id, (ch) => ch.charCodeAt(0) & 0xff);
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...idBytes]);
    },
  };
  nodeRegistry.set(node.id, node);
  return node;
}

// Original bytes for image fills, addressable by hash (getImageByHash).
const imageBytesByHash = new Map([
  // a fake JPEG: magic bytes + filler
  ["bg-hero", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5])],
]);

const AVAILABLE_FONTS = new Set(["Inter|Regular", "Inter|Bold", "Inter|Medium", "Inter|Semi Bold"]);

// Deep clone a built node into an INSTANCE (used by createInstance), so the
// component-override walk has a matching, mutable child structure.
function cloneNode(src) {
  return {
    type: src.type === "COMPONENT" ? "INSTANCE" : src.type,
    children: (src.children || []).map(cloneNode),
    x: src.x, y: src.y, width: src.width, height: src.height,
    name: src.name, opacity: src.opacity,
    fills: src.fills, strokes: src.strokes, effects: src.effects,
    characters: src.characters, fontName: src.fontName,
    textCase: src.textCase, textDecoration: src.textDecoration,
    textAutoResize: src.textAutoResize,
    resize(w, h) { this.width = w; this.height = h; },
    appendChild(k) { this.children.push(k); },
    setRangeHyperlink() {},
    remove() {},
  };
}

function isRealImage(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return true; // PNG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true; // JPEG
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true; // GIF
  return false;
}

globalThis.__html__ = "<html></html>";
let onmessage = null;
let uiMessages = [];

globalThis.figma = {
  showUI() {},
  closePlugin() {},
  ui: {
    set onmessage(f) { onmessage = f; },
    get onmessage() { return onmessage; },
    postMessage(m) { uiMessages.push(m); },
    resize() {},
  },
  createFrame() { return baseNode("FRAME"); },
  createRectangle() {
    const n = baseNode("RECTANGLE");
    n.strokeWeight = 0; n.strokeAlign = "INSIDE";
    return n;
  },
  createText() {
    const n = baseNode("TEXT");
    n.characters = ""; n.fontSize = 16; n.fontName = null;
    n.textAutoResize = "NONE"; n.textAlignHorizontal = "LEFT"; n.textAlignVertical = "TOP";
    n.lineHeight = null; n.letterSpacing = null; n.textCase = "ORIGINAL"; n.textDecoration = "NONE";
    n.setRangeHyperlink = () => {};
    Object.defineProperty(n, "width", {
      configurable: true,
      get() {
        return this.textAutoResize === "WIDTH_AND_HEIGHT"
          ? Math.max(1, (this.characters || "").length * this.fontSize * 0.55)
          : this._w || 0;
      },
      set(v) { this._w = v; },
    });
    Object.defineProperty(n, "height", {
      configurable: true,
      get() {
        return this.textAutoResize === "WIDTH_AND_HEIGHT" ? this.fontSize * 1.3 : this._h || 0;
      },
      set(v) { this._h = v; },
    });
    return n;
  },
  createNodeFromSvg(svg) {
    if (typeof svg !== "string" || !/<svg/i.test(svg)) {
      stats.vectorErrors++;
      throw new Error("invalid SVG");
    }
    stats.vectors++;
    const n = baseNode("VECTOR");
    return n;
  },
  createImage(bytes) {
    if (!isRealImage(bytes)) { stats.imageErrors++; throw new Error("Unsupported image format"); }
    stats.images++;
    return { hash: "hash-" + stats.images };
  },
  createComponentFromNode(node) {
    stats.components++;
    node.type = "COMPONENT";
    node.createInstance = () => { stats.instances++; return cloneNode(node); };
    return node;
  },
  base64Decode(s) { return new Uint8Array(Buffer.from(s, "base64")); },
  getImageByHash(h) {
    const bytes = imageBytesByHash.get(h);
    return bytes ? { hash: h, async getBytesAsync() { return bytes; } } : null;
  },
  loadFontAsync(f) {
    const key = f.family + "|" + f.style;
    if (AVAILABLE_FONTS.has(key)) { stats.fontLoads.add(key); return Promise.resolve(); }
    stats.fontFails++;
    return Promise.reject(new Error("font not found: " + key));
  },
  async getNodeByIdAsync(id) { return nodeRegistry.get(id) || null; },
  clientStorage: {
    _m: new Map(),
    async getAsync(k) { return this._m.get(k); },
    async setAsync(k, v) { this._m.set(k, v); },
  },
  notify() {},
  currentPage: {
    selection: [],
    children: [],
    async loadAsync() {},
  },
  viewport: { center: { x: 0, y: 0 }, scrollAndZoomIntoView() {} },
};

// --- Load the real bundle ---------------------------------------------------
const bundle = fs.readFileSync(path.join(__dirname, "../dist/code.js"), "utf8");
(0, eval)(bundle); // registers figma.ui.onmessage

if (typeof figma.ui.onmessage !== "function") {
  console.error("FAIL: plugin did not register figma.ui.onmessage");
  process.exit(1);
}

function resetStats() {
  stats.created = { FRAME: 0, RECTANGLE: 0, TEXT: 0, VECTOR: 0 };
  stats.images = 0; stats.imageErrors = 0; stats.vectors = 0; stats.vectorErrors = 0;
  stats.autoLayout = 0; stats.fontFails = 0;
}

// --- Asset Export tests (no network needed) -----------------------------------

// Mock page used by the export tests; rebuilt fresh per call.
function buildMockPage() {
  // A hero with a background-image fill plus children (bg exported as the
  // ORIGINAL image bytes, then descended into), a standalone photo, an
  // icon-sized vector, a SECTION wrapping an all-vector logo frame, a
  // COMPONENT_SET with two icon variants, a zero-height line (skipped with a
  // count), a text node and a hidden node.
  const hero = baseNode("FRAME");
  hero.name = "Hero";
  hero.resize(1440, 600);
  hero.fills = [{ type: "IMAGE", visible: true, imageHash: "bg-hero" }];

  const photo = baseNode("RECTANGLE");
  photo.name = "team photo";
  photo.resize(640, 360);
  photo.fills = [{ type: "IMAGE", visible: true }];
  hero.appendChild(photo);

  const heading = baseNode("TEXT");
  heading.name = "Headline";
  heading.resize(400, 48);
  hero.appendChild(heading);

  const icon = baseNode("VECTOR");
  icon.name = "arrow icon";
  icon.resize(24, 24);

  const logo = baseNode("FRAME");
  logo.name = "Logo";
  logo.resize(120, 40);
  const logoShape = baseNode("VECTOR");
  logoShape.resize(80, 40);
  const logoDot = baseNode("RECTANGLE");
  logoDot.resize(8, 8);
  logoDot.fills = [{ type: "SOLID", visible: true }];
  logo.appendChild(logoShape);
  logo.appendChild(logoDot);

  const section = baseNode("SECTION");
  section.name = "Brand";
  section.resize(800, 400);
  section.appendChild(logo);

  const variantA = baseNode("COMPONENT");
  variantA.name = "star / filled";
  variantA.resize(24, 24);
  const vaShape = baseNode("VECTOR");
  vaShape.resize(24, 24);
  variantA.appendChild(vaShape);

  const variantB = baseNode("COMPONENT");
  variantB.name = "star / outline";
  variantB.resize(24, 24);
  const vbShape = baseNode("VECTOR");
  vbShape.resize(24, 24);
  variantB.appendChild(vbShape);

  const iconSet = baseNode("COMPONENT_SET");
  iconSet.name = "star";
  iconSet.resize(80, 40);
  iconSet.appendChild(variantA);
  iconSet.appendChild(variantB);

  const looseText = baseNode("TEXT");
  looseText.name = "footer note";

  const ghost = baseNode("RECTANGLE");
  ghost.visible = false;
  ghost.fills = [{ type: "IMAGE", visible: true }];

  // Zero-area vector (a divider line) — export fails, must be counted.
  const divider = baseNode("LINE");
  divider.name = "divider";
  divider.resize(526, 0);

  figma.currentPage.children = [hero, icon, section, iconSet, divider, looseText, ghost];
  return { hero, photo, icon, logo, variantA, variantB, divider };
}

// Streaming protocol helpers: assets arrive one per "asset" message, the
// scan finishes with a single "scanDone" summary.
function streamedAssets() {
  return uiMessages.filter((m) => m.type === "asset").map((m) => m.asset);
}
function scanSummary() {
  return uiMessages.find((m) => m.type === "scanDone");
}

async function testExport() {
  uiMessages = [];
  figma.currentPage.selection = [];
  const { hero, photo, icon, logo, variantA, variantB } = buildMockPage();

  await figma.ui.onmessage({ type: "scan" });

  const assets = streamedAssets();
  const done = scanSummary();
  if (!done) throw new Error("scan never posted a scanDone message");

  const byKind = { image: 0, svg: 0, icon: 0 };
  for (const a of assets) byKind[a.kind]++;

  console.log(
    `  mock page scan -> ${assets.length} assets, ${done.skipped} skipped ` +
    `(image:${byKind.image} svg:${byKind.svg} icon:${byKind.icon})\n` +
    assets.map((a) => `      • ${a.name} [${a.kind}] ${a.width}×${a.height} .${a.ext}`).join("\n")
  );

  if (assets.length !== 6) throw new Error(`expected 6 assets, got ${assets.length}`);
  if (byKind.image !== 2 || byKind.icon !== 3 || byKind.svg !== 1)
    throw new Error("kind classification is wrong");
  if (done.found !== 6) throw new Error("scanDone.found should be 6");

  // The zero-area divider must fail its export and be counted, not vanish.
  if (done.skipped !== 1) throw new Error("zero-area line should be counted as skipped");

  // The hero's background image exports as the ORIGINAL bytes (JPEG here).
  const bg = assets.find((a) => a.id === hero.id);
  if (!bg) throw new Error("hero background image was not exported");
  if (bg.ext !== "jpg" || bg.mime !== "image/jpeg")
    throw new Error("background image should keep its original format, got ." + bg.ext);
  if (!(bg.bytes[0] === 0xff && bg.bytes[1] === 0xd8)) throw new Error("background bytes are not the original JPEG");
  if (!/ bg$/.test(bg.name)) throw new Error("background asset should be name-suffixed, got: " + bg.name);

  const img = assets.find((a) => a.id === photo.id);
  if (!img) throw new Error("photo unit missing — hero subtree was not descended into");
  if (img.ext !== "png" || img.mime !== "image/png") throw new Error("image should export as PNG");
  if (!(img.bytes[0] === 0x89 && img.bytes[1] === 0x50)) throw new Error("PNG bytes missing magic");

  const svg = assets.find((a) => a.kind === "svg");
  if (svg.id !== logo.id)
    throw new Error("svg unit should be the logo frame inside the section");
  if (!new TextDecoder().decode(svg.bytes).startsWith("<svg")) throw new Error("SVG bytes look wrong");

  const iconIds = assets.filter((a) => a.kind === "icon").map((a) => a.id).sort();
  const wantIds = [icon.id, variantA.id, variantB.id].sort();
  if (JSON.stringify(iconIds) !== JSON.stringify(wantIds))
    throw new Error("icons should be the arrow + each component-set variant, got: " + iconIds);

  // Default PNG scale is 2x.
  const pngCall = exportCalls.find((c) => c.id === photo.id && c.opts && c.opts.format === "PNG");
  if (!pngCall || pngCall.opts.constraint.value !== 2)
    throw new Error("default PNG export should be 2x");

  // Focus: clicking a thumbnail selects + reveals the node in the canvas.
  await figma.ui.onmessage({ type: "focus", id: photo.id });
  if (figma.currentPage.selection[0] !== photo)
    throw new Error("focus did not select the node");

  return true;
}

async function testExportScopeAndScale() {
  uiMessages = [];
  exportCalls.length = 0;
  const { hero, photo } = buildMockPage();

  // Selection scope, overlapping roots (parent + child): photo must appear
  // exactly once; the hero contributes only its background image.
  figma.currentPage.selection = [hero, photo];
  await figma.ui.onmessage({ type: "scan", scope: "selection", scale: 3 });

  let assets = streamedAssets();
  const ids = assets.map((a) => a.id).sort();
  const want = [hero.id, photo.id].sort();
  if (JSON.stringify(ids) !== JSON.stringify(want))
    throw new Error(
      "selection scan should yield hero bg + photo once each, got " +
        assets.map((a) => a.name).join(", ")
    );

  // The 3x scale must reach exportAsync.
  const pngCall = exportCalls.find((c) => c.id === photo.id && c.opts && c.opts.format === "PNG");
  if (!pngCall || pngCall.opts.constraint.value !== 3)
    throw new Error("scale 3 was not passed through to exportAsync");

  console.log("  selection scope -> bg + photo (deduped parent+child), PNG @3x OK");

  // Empty selection: friendly status + empty result, no crash.
  uiMessages = [];
  figma.currentPage.selection = [];
  await figma.ui.onmessage({ type: "scan", scope: "selection" });
  const done = scanSummary();
  const note = uiMessages.find(
    (m) => m.type === "status" && /nothing selected/i.test(m.text || "")
  );
  if (!done || done.found !== 0 || streamedAssets().length !== 0)
    throw new Error("empty selection should yield zero assets");
  if (!note) throw new Error("empty selection should explain itself in the status");
  console.log("  empty selection -> 0 assets + hint OK");
  return true;
}

// --- Cancel: a running scan stops handing out exports and reports it ---------
async function testCancelScan() {
  uiMessages = [];
  figma.currentPage.selection = [];
  buildMockPage();

  // Fire the scan and cancel before the first export starts (the cancel
  // message lands while the scan awaits page.loadAsync).
  const scanning = figma.ui.onmessage({ type: "scan" });
  await figma.ui.onmessage({ type: "cancelScan" });
  await scanning;

  const done = scanSummary();
  if (!done) throw new Error("cancelled scan never posted scanDone");
  if (done.cancelled !== true) throw new Error("scanDone should say cancelled");
  if (streamedAssets().length !== 0)
    throw new Error("cancelled-before-export scan should stream no assets");

  // The cancel flag must reset: the next scan completes normally.
  uiMessages = [];
  await figma.ui.onmessage({ type: "scan" });
  const redo = scanSummary();
  if (!redo || redo.cancelled || redo.found !== 6)
    throw new Error("scan after cancel should run to completion");
  console.log("  cancel mid-scan -> 0 assets + cancelled flag; next scan OK");
  return true;
}

// --- Busy guard: a scan fired mid-import must be rejected, not interleaved ----
const TINY_PAGE = {
  url: "https://tiny.test/",
  title: "Tiny",
  width: 200,
  height: 100,
  nodes: [
    {
      type: "FRAME", name: "root", x: 0, y: 0, width: 200, height: 100,
      opacity: 1, cornerRadius: 0, fill: { r: 1, g: 1, b: 1, a: 1 },
      autoLayout: null,
      children: [
        {
          type: "TEXT", name: "t", x: 10, y: 10, width: 100, height: 20,
          opacity: 1, cornerRadius: 0, text: "hello", fontSize: 14,
          fontFamily: "Inter", fontWeight: 400,
          textColor: { r: 0, g: 0, b: 0, a: 1 }, singleLine: true,
        },
        {
          type: "RECTANGLE", name: "box", x: 10, y: 40, width: 50, height: 30,
          opacity: 1, cornerRadius: 0, fill: { r: 1, g: 0, b: 0, a: 1 },
        },
      ],
    },
  ],
  images: {},
};

async function testBusyGuard() {
  uiMessages = [];
  resetStats();
  figma.currentPage.selection = [];
  figma.currentPage.children = [];

  // Fire an import and, without waiting, a scan: the scan must bounce.
  const importing = figma.ui.onmessage({ type: "import", data: TINY_PAGE, nest: true });
  const scanning = figma.ui.onmessage({ type: "scan" });
  await Promise.all([importing, scanning]);

  const busyErr = uiMessages.find((m) => m.type === "error" && m.scope === "export");
  if (!busyErr) throw new Error("concurrent scan was not rejected while import was running");
  const done = uiMessages.find((m) => m.type === "done");
  if (!done) throw new Error("import did not complete after the rejected scan");

  // And once the import finished, a scan must work again.
  uiMessages = [];
  await figma.ui.onmessage({ type: "scan" });
  if (!scanSummary())
    throw new Error("scan after import should succeed");
  console.log("  mid-import scan rejected with busy hint; next scan OK");
  return true;
}

// --- Settings + recents round-trip through clientStorage -----------------------
async function testSettingsFlow() {
  uiMessages = [];
  await figma.ui.onmessage({
    type: "saveSettings",
    settings: { tab: "export", scale: "3", merge: false },
  });
  await figma.ui.onmessage({ type: "uiReady" });

  const init = uiMessages.find((m) => m.type === "init");
  if (!init) throw new Error("uiReady got no init reply");
  if (!init.settings || init.settings.tab !== "export" || init.settings.merge !== false)
    throw new Error("saved settings did not round-trip");
  if (!Array.isArray(init.recents)) throw new Error("init.recents should be an array");

  // A successful import records its URL as a recent.
  uiMessages = [];
  figma.currentPage.children = [];
  await figma.ui.onmessage({ type: "import", data: TINY_PAGE, nest: true });
  const rec = uiMessages.find((m) => m.type === "recents");
  if (!rec || rec.recents[0] !== TINY_PAGE.url)
    throw new Error("import success should store the URL as a recent");
  console.log("  settings round-trip + recents after import OK");
  return true;
}

// --- Web Import: single-page path --------------------------------------------
async function testUrl(url, nest, components) {
  uiMessages = [];
  resetStats();
  figma.currentPage.selection = [];

  const res = await fetch(SERVER + "/import", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new Error("backend " + res.status);
  const data = await res.json();

  await figma.ui.onmessage({ type: "import", data, nest, components });

  const err = uiMessages.find((m) => m.type === "error");
  const done = uiMessages.find((m) => m.type === "done");
  if (err) throw new Error("plugin error: " + err.message);
  if (!done) throw new Error("plugin never signalled done");

  const root = figma.currentPage.selection[0];
  if (!root) throw new Error("no root frame was selected");
  const childCount = root.children.length;
  const r = inspect(root);

  console.log(
    `  ${url}  [nest=${nest} components=${!!components}]\n` +
    `    backend roots:${data.nodes.length} images:${Object.keys(data.images).length}\n` +
    `    built -> top-level:${childCount} total:${r.total} maxDepth:${r.maxDepth} ` +
    `(FRAME:${stats.created.FRAME} RECT:${stats.created.RECTANGLE} TEXT:${stats.created.TEXT} VEC:${stats.vectors}) ` +
    `autoLayout:${r.auto} components:${stats.components} instances:${stats.instances} ` +
    `imagesPlaced:${stats.images} vecFallback:${stats.vectorErrors} fontFallbacks:${stats.fontFails}\n` +
    `    invariants: badText:${r.badText} badGeom:${r.badGeom} -> ${r.badText === 0 && r.badGeom === 0 ? "OK" : "PROBLEM"}`
  );
  if (childCount === 0) throw new Error("no nodes were appended to the frame");
  if (r.badText > 0) throw new Error("text nodes missing font/characters");
  if (nest && r.maxDepth < 2) throw new Error("nested mode produced a flat tree");
  return true;
}

// Recursively validate a built subtree: returns {total, badText, badGeom, depth}.
function inspect(node, depth = 1) {
  let total = 0, badText = 0, badGeom = 0, maxDepth = depth, auto = 0;
  for (const c of node.children || []) {
    total++;
    if (c.type === "TEXT" && (!c.fontName || c.characters === "")) badText++;
    if (!(c.width > 0) || !(c.height > 0)) badGeom++;
    if (c.layoutMode && c.layoutMode !== "NONE") auto++;
    const r = inspect(c, depth + 1);
    total += r.total; badText += r.badText; badGeom += r.badGeom; auto += r.auto;
    maxDepth = Math.max(maxDepth, r.maxDepth);
  }
  return { total, badText, badGeom, maxDepth, auto };
}

// --- Web Import: batch/crawl path ---------------------------------------------
async function testCrawl(url, limit) {
  uiMessages = [];
  resetStats();
  figma.currentPage.selection = [];

  const res = await fetch(SERVER + "/crawl", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, followCategories: false, limit }),
  });
  if (!res.ok) throw new Error("backend " + res.status);
  const data = await res.json();
  if (!data.pages || data.pages.length === 0) throw new Error("crawl returned no pages");

  await figma.ui.onmessage({ type: "importBatch", batch: data, nest: true });

  const err = uiMessages.find((m) => m.type === "error");
  const done = uiMessages.find((m) => m.type === "done");
  if (err) throw new Error("plugin error: " + err.message);
  if (!done) throw new Error("plugin never signalled done");

  const frames = figma.currentPage.selection;
  if (frames.length !== data.pages.length)
    throw new Error(`built ${frames.length} frames for ${data.pages.length} pages`);

  const placed = new Set();
  let empty = 0, collisions = 0;
  for (const f of frames) {
    if (f.children.length === 0) empty++;
    const key = f.x + "," + f.y;
    if (placed.has(key)) collisions++;
    placed.add(key);
  }
  console.log(
    `  ${url}\n` +
    `    discovered:${data.discovered} imported:${data.pages.length} ` +
    `skipped:${data.skipped.length} errors:${data.errors.length}\n` +
    `    frames:${frames.length} emptyFrames:${empty} gridCollisions:${collisions} ` +
    `-> ${empty === 0 && collisions === 0 ? "OK" : "PROBLEM"}`
  );
  data.pages.forEach((p) => console.log(`      • ${p.title} (${p.nodes.length} roots)`));
  if (empty > 0) throw new Error("some imported layouts produced empty frames");
  if (collisions > 0) throw new Error("frames overlap — grid layout is broken");
  return true;
}

// --- Runner -------------------------------------------------------------------
async function backendUp() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(SERVER + "/health", { signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch {
    return false;
  }
}

const argv = process.argv.slice(2);
const crawlIdx = argv.indexOf("--crawl");
if (crawlIdx !== -1) {
  const url = argv[crawlIdx + 1];
  const limit = Number(argv[crawlIdx + 2]) || 3;
  try {
    console.log("CRAWL", url, "(limit", limit + ")");
    await testCrawl(url, limit);
    console.log("  PASS\n");
    console.log("CRAWL TEST PASSED ✓");
    process.exit(0);
  } catch (e) {
    console.log("  FAIL:", e.message, "\n");
    process.exit(1);
  }
}

let failed = 0;

const offlineTests = [
  ["asset export (mock page)", testExport],
  ["asset export scope + scale", testExportScopeAndScale],
  ["cancel a running scan", testCancelScan],
  ["busy guard (import vs scan)", testBusyGuard],
  ["settings + recents persistence", testSettingsFlow],
];
for (const [name, fn] of offlineTests) {
  console.log("TEST " + name);
  try {
    await fn();
    console.log("  PASS\n");
  } catch (e) {
    failed++;
    console.log("  FAIL:", e.message, "\n");
  }
}

if (await backendUp()) {
  const urls = argv.filter((a) => a.startsWith("http"));
  if (urls.length === 0) urls.push("https://example.com", "https://news.ycombinator.com");

  // Exercise nested, flat, and nested+components paths through the real bundle.
  const configs = [
    { nest: true, components: false },
    { nest: false, components: false },
    { nest: true, components: true },
  ];
  for (const u of urls) {
    for (const cfg of configs) {
      try {
        console.log("TEST", u, "nest=" + cfg.nest, "components=" + cfg.components);
        await testUrl(u, cfg.nest, cfg.components);
        console.log("  PASS\n");
      } catch (e) {
        failed++;
        console.log("  FAIL:", e.message, "\n");
      }
    }
  }
} else {
  console.log("NOTE: backend not reachable at " + SERVER + " — web-import tests skipped.");
  console.log("      Start it from the Web-To-Figma project (./start.sh) to run them.\n");
}

console.log(failed === 0 ? "ALL PLUGIN TESTS PASSED ✓" : failed + " TEST(S) FAILED ✗");
process.exit(failed === 0 ? 0 : 1);
