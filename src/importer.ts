/// <reference types="@figma/plugin-typings" />
// Web Import — rebuilds the backend's extracted node tree as real Figma layers
// (nested frames, auto-layout, components, vectors, text, images).
// Ported intact from Web-To-Figma plugin/src/code.ts.
import type {
  AutoLayout,
  CrawlResult,
  ExtractResult,
  RGBA,
  Shadow,
  WebNode,
} from "./types";

export interface BuildOpts {
  nest: boolean;
  components: boolean;
}

/** Coerce to a finite number; the node tree is untrusted JSON from the backend
 * and Figma throws on NaN/Infinity in resize/position/effects. */
function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function color(c: RGBA): RGB {
  return { r: c.r, g: c.g, b: c.b };
}

function solid(c: RGBA): SolidPaint {
  return { type: "SOLID", color: color(c), opacity: c.a };
}

/** Decode standard base64 to bytes without relying on atob (absent in sandbox). */
function base64ToBytes(b64: string): Uint8Array {
  if (typeof figma.base64Decode === "function") return figma.base64Decode(b64);
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;
  const clean = b64.replace(/=+$/, "");
  const out = new Uint8Array((clean.length * 3) >> 2);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup[clean.charCodeAt(i)];
    const b = lookup[clean.charCodeAt(i + 1)];
    const c = lookup[clean.charCodeAt(i + 2)];
    const d = lookup[clean.charCodeAt(i + 3)];
    out[p++] = (a << 2) | (b >> 4);
    if (i + 2 < clean.length) out[p++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < clean.length) out[p++] = ((c & 3) << 6) | d;
  }
  return out;
}

// --- Font handling ---------------------------------------------------------

const FALLBACK_FAMILY = "Inter";
function weightToStyle(weight: number): string {
  if (weight <= 200) return "Thin";
  if (weight <= 300) return "Light";
  if (weight < 500) return "Regular";
  if (weight < 600) return "Medium";
  if (weight < 700) return "Semi Bold";
  if (weight < 800) return "Bold";
  return "Extra Bold";
}

const fontCache = new Map<string, FontName>();
async function ensureFont(family: string, weight: number): Promise<FontName> {
  const key = family + "|" + weight;
  const cached = fontCache.get(key);
  if (cached) return cached;

  const style = weightToStyle(weight);
  const candidates: FontName[] = [
    { family, style },
    { family, style: weight >= 600 ? "Bold" : "Regular" },
    { family: FALLBACK_FAMILY, style },
    { family: FALLBACK_FAMILY, style: weight >= 600 ? "Bold" : "Regular" },
    { family: FALLBACK_FAMILY, style: "Regular" },
  ];
  for (const f of candidates) {
    try {
      await figma.loadFontAsync(f);
      fontCache.set(key, f);
      return f;
    } catch {
      // try next
    }
  }
  const last = { family: FALLBACK_FAMILY, style: "Regular" };
  await figma.loadFontAsync(last);
  fontCache.set(key, last);
  return last;
}

// --- Tree helpers -----------------------------------------------------------

/** Depth-first walk over the node tree (parents before children). */
function* walkNodes(nodes: WebNode[]): Generator<WebNode> {
  for (const n of nodes) {
    yield n;
    if (n.children) yield* walkNodes(n.children);
  }
}

/** Collapse the tree to a flat, absolutely-positioned list (the classic mode):
 *  every painted box and every text/image/vector becomes its own top-level
 *  layer, with no nesting and no auto-layout. */
function flattenTree(nodes: WebNode[]): WebNode[] {
  const out: WebNode[] = [];
  for (const n of nodes) {
    const kids = n.children;
    if (kids && kids.length) {
      // Emit this container's own paint (if any) as a plain box behind its kids.
      const paints =
        n.fill || n.gradient || n.strokeColor || n.shadows || n.imageHash;
      if (n.type === "VECTOR" || paints) {
        out.push({ ...n, children: undefined, autoLayout: null });
      }
      out.push(...flattenTree(kids));
    } else {
      out.push({ ...n, children: undefined, autoLayout: null });
    }
  }
  return out;
}

// --- Page builders ----------------------------------------------------------

async function preloadFonts(nodes: WebNode[]): Promise<void> {
  const jobs = new Set<string>();
  for (const n of walkNodes(nodes)) {
    if (n.type === "TEXT") {
      jobs.add((n.fontFamily || FALLBACK_FAMILY) + "|" + (n.fontWeight || 400));
    }
  }
  await Promise.all(
    Array.from(jobs).map((k) => {
      const [family, w] = k.split("|");
      return ensureFont(family, parseInt(w, 10) || 400);
    })
  );
}

/** Build one page into its own frame (positioned by the caller). */
async function buildPageFrame(data: ExtractResult, opts: BuildOpts): Promise<FrameNode> {
  const root = figma.createFrame();
  root.name = data.title || data.url;
  root.resize(Math.max(num(data.width, 1), 1), Math.max(num(data.height, 1), 1));
  root.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
  root.clipsContent = true;

  const tree = opts.nest ? data.nodes : flattenTree(data.nodes);
  await preloadFonts(tree);

  const built = await buildChildren(tree, data.images, opts, 0, 0);
  for (const node of built) root.appendChild(node);
  applyConstraints(root); // the page frame is a plain (non-auto-layout) frame
  return root;
}

export async function buildDocument(data: ExtractResult, opts: BuildOpts): Promise<void> {
  const root = await buildPageFrame(data, opts);
  root.x = Math.round(figma.viewport.center.x - data.width / 2);
  root.y = Math.round(figma.viewport.center.y - data.height / 2);
  figma.currentPage.selection = [root];
  figma.viewport.scrollAndZoomIntoView([root]);
  figma.notify(`Imported ${root.children.length} top-level layers from ${data.url}`);
}

/** Build many pages and tile them into a grid on the canvas. */
export async function buildBatch(result: CrawlResult, opts: BuildOpts): Promise<void> {
  if (result.pages.length === 0) {
    figma.notify("No layouts could be imported from that page.", { error: true });
    return;
  }

  const GAP = 80;
  const n = result.pages.length;
  const cols = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(n))));
  const colWidth = result.pages.reduce((m, p) => Math.max(m, num(p.width, 1)), 0);
  const originX = Math.round(figma.viewport.center.x);

  const frames: FrameNode[] = [];
  let rowY = Math.round(figma.viewport.center.y);
  let rowHeight = 0;
  for (let i = 0; i < n; i++) {
    const f = await buildPageFrame(result.pages[i], opts);
    const c = i % cols;
    if (c === 0 && i > 0) {
      rowY += rowHeight + GAP;
      rowHeight = 0;
    }
    f.x = originX + c * (colWidth + GAP);
    f.y = rowY;
    rowHeight = Math.max(rowHeight, f.height);
    frames.push(f);
    result.pages[i].images = {}; // release decoded image bytes for GC
    figma.ui.postMessage({ type: "progress", phase: "build", done: i + 1, total: n });
  }

  figma.currentPage.selection = frames;
  figma.viewport.scrollAndZoomIntoView(frames);
  const extra = result.errors.length ? `, ${result.errors.length} failed` : "";
  figma.notify(`Imported ${frames.length} layouts${extra}`);
}

// --- Node builders ----------------------------------------------------------

/**
 * Build a node and position it relative to its parent's absolute origin
 * (parentX/parentY). Recurses for frames.
 */
async function buildNode(
  n: WebNode,
  images: Record<string, string>,
  opts: BuildOpts,
  parentX: number,
  parentY: number
): Promise<SceneNode | null> {
  let node: SceneNode | null;
  if (n.type === "TEXT") node = await buildText(n);
  else if (n.type === "VECTOR") node = buildVector(n);
  else if (n.type === "FRAME" && opts.nest) node = await buildFrame(n, images, opts, parentX, parentY);
  else node = buildBox(n, images);
  if (!node) return null;

  node.x = Math.round(num(n.x, 0) - parentX);
  node.y = Math.round(num(n.y, 0) - parentY);
  if ("opacity" in node) node.opacity = Math.min(1, Math.max(0, num(n.opacity, 1)));

  // Single-line text auto-sizes to its content — re-anchor within its box so
  // alignment is preserved (a no-op for auto-layout parents, which reposition).
  if (n.type === "TEXT" && n.singleLine) {
    const bw = num(n.width, node.width);
    const bh = num(n.height, node.height);
    if (n.textAlign === "CENTER") node.x += Math.round((bw - node.width) / 2);
    else if (n.textAlign === "RIGHT") node.x += Math.round(bw - node.width);
    if (n.textVAlign === "CENTER") node.y += Math.round((bh - node.height) / 2);
    else if (n.textVAlign === "BOTTOM") node.y += Math.round(bh - node.height);
  }

  // Rotation only on leaves — a container's children already carry rotated
  // screen coordinates (see extractor), so rotating the frame would double up.
  if (!n.children && "rotation" in node && Number.isFinite(n.rotation) && n.rotation) {
    try {
      (node as LayoutMixin).rotation = n.rotation as number;
    } catch {
      /* some node types reject rotation — ignore */
    }
  }
  return node;
}

function gradientPaint(g: NonNullable<WebNode["gradient"]>): GradientPaint {
  const type =
    g.type === "RADIAL"
      ? "GRADIENT_RADIAL"
      : g.type === "ANGULAR"
      ? "GRADIENT_ANGULAR"
      : "GRADIENT_LINEAR";
  return {
    type,
    gradientTransform: g.transform as unknown as Transform,
    gradientStops: g.stops.map((s) => ({
      position: Math.min(1, Math.max(0, num(s.position, 0))),
      color: s.color,
    })),
  };
}

function paintFills(n: WebNode, images: Record<string, string>): Paint[] {
  // Paint order (bottom → top): solid color, image, then gradient on top —
  // CSS layers a gradient OVER the image (e.g. a dark legibility overlay).
  const fills: Paint[] = [];
  if (n.fill) fills.push(solid(n.fill));

  if (n.imageHash && images[n.imageHash]) {
    try {
      const image = figma.createImage(base64ToBytes(images[n.imageHash]));
      fills.push({ type: "IMAGE", scaleMode: n.imageScale || "FILL", imageHash: image.hash });
    } catch {
      // Unsupported format — keep the background fill only.
    }
  }

  if (n.gradient && n.gradient.stops.length >= 2) {
    fills.push(gradientPaint(n.gradient));
  }
  return fills;
}

function effectsFor(n: WebNode): Effect[] {
  const effects: Effect[] = [];
  for (const s of (n.shadows || []) as Shadow[]) {
    effects.push({
      type: s.inset ? "INNER_SHADOW" : "DROP_SHADOW",
      color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a },
      offset: { x: num(s.offsetX, 0), y: num(s.offsetY, 0) },
      radius: Math.max(0, num(s.blur, 0)),
      spread: num(s.spread, 0),
      visible: true,
      blendMode: "NORMAL",
    });
  }
  if (n.layerBlur && n.layerBlur > 0) {
    effects.push({ type: "LAYER_BLUR", radius: n.layerBlur, visible: true } as Effect);
  }
  if (n.backdropBlur && n.backdropBlur > 0) {
    effects.push({ type: "BACKGROUND_BLUR", radius: n.backdropBlur, visible: true } as Effect);
  }
  return effects;
}

/** Apply corner radii, stroke and effects to a frame or rectangle. */
function applyCorners(node: RectangleNode | FrameNode, n: WebNode): void {
  const rr = n.cornerRadii;
  if (rr && (rr[0] !== rr[1] || rr[1] !== rr[2] || rr[2] !== rr[3])) {
    node.topLeftRadius = Math.max(0, num(rr[0], 0));
    node.topRightRadius = Math.max(0, num(rr[1], 0));
    node.bottomRightRadius = Math.max(0, num(rr[2], 0));
    node.bottomLeftRadius = Math.max(0, num(rr[3], 0));
  } else {
    node.cornerRadius = Math.max(0, num(rr ? rr[0] : n.cornerRadius, 0));
  }
  if (n.strokeColor && n.strokeWidth) {
    node.strokes = [solid(n.strokeColor)];
    node.strokeWeight = Math.max(0, num(n.strokeWidth, 0));
    node.strokeAlign = "INSIDE";
  }
  const effects = effectsFor(n);
  if (effects.length) node.effects = effects;
}

function buildBox(n: WebNode, images: Record<string, string>): SceneNode | null {
  const rect = figma.createRectangle();
  rect.resize(Math.max(num(n.width, 0.01), 0.01), Math.max(num(n.height, 0.01), 0.01));

  const fills = paintFills(n, images);
  if (fills.length === 0 && !n.strokeColor) {
    rect.remove();
    return null;
  }
  rect.fills = fills;
  applyCorners(rect, n);
  rect.name = n.name || (n.imageHash ? "image" : "box");
  return rect;
}

async function buildFrame(
  n: WebNode,
  images: Record<string, string>,
  opts: BuildOpts,
  _parentX: number,
  _parentY: number
): Promise<SceneNode> {
  const frame = figma.createFrame();
  frame.resize(Math.max(num(n.width, 0.01), 0.01), Math.max(num(n.height, 0.01), 0.01));
  frame.name = n.name || "group";
  frame.fills = paintFills(n, images);
  frame.clipsContent = false; // web boxes rarely clip; avoid cutting overflow
  applyCorners(frame, n);

  const built = await buildChildren(n.children || [], images, opts, num(n.x, 0), num(n.y, 0));
  for (const c of built) frame.appendChild(c);

  if (n.autoLayout && frame.children.length >= 2) applyAutoLayout(frame, n.autoLayout, n);
  else applyConstraints(frame); // resize behaviour for absolutely-placed children
  return frame;
}

/**
 * Build a frame's children, turning runs tagged with the same `repeatGroup`
 * into a Figma component + instances when component detection is enabled.
 */
async function buildChildren(
  children: WebNode[],
  images: Record<string, string>,
  opts: BuildOpts,
  parentX: number,
  parentY: number
): Promise<SceneNode[]> {
  const out: SceneNode[] = [];
  let i = 0;
  while (i < children.length) {
    const g = children[i].repeatGroup;
    if (opts.components && g !== undefined) {
      let j = i + 1;
      while (j < children.length && children[j].repeatGroup === g) j++;
      out.push(...(await buildComponentGroup(children.slice(i, j), images, parentX, parentY)));
      i = j;
    } else {
      const node = await buildNode(children[i], images, opts, parentX, parentY);
      if (node) out.push(node);
      i++;
    }
  }
  return out;
}

/** First item of a repeated run becomes a component; the rest become instances
 *  whose text/image content is overridden to match. Any failure falls back to a
 *  plain frame for that item, so a bad match never produces broken output. */
async function buildComponentGroup(
  group: WebNode[],
  images: Record<string, string>,
  parentX: number,
  parentY: number
): Promise<SceneNode[]> {
  // Build group items as plain nested frames (no further componentising inside).
  const inner: BuildOpts = { nest: true, components: false };
  const place = (node: SceneNode, wn: WebNode) => {
    node.x = Math.round(num(wn.x, 0) - parentX);
    node.y = Math.round(num(wn.y, 0) - parentY);
  };
  const buildPlain = async (wn: WebNode) => buildNode(wn, images, inner, parentX, parentY);

  const first = await buildPlain(group[0]);
  if (!first || first.type !== "FRAME") {
    const all: SceneNode[] = [];
    if (first) all.push(first);
    for (let k = 1; k < group.length; k++) {
      const node = await buildPlain(group[k]);
      if (node) all.push(node);
    }
    return all;
  }

  let comp: ComponentNode;
  try {
    comp = figma.createComponentFromNode(first);
    comp.name = group[0].name || "component";
  } catch {
    const all: SceneNode[] = [first];
    for (let k = 1; k < group.length; k++) {
      const node = await buildPlain(group[k]);
      if (node) all.push(node);
    }
    return all;
  }

  const out: SceneNode[] = [comp];
  for (let k = 1; k < group.length; k++) {
    try {
      const inst = comp.createInstance();
      place(inst, group[k]);
      try {
        inst.resize(Math.max(num(group[k].width, 0.01), 0.01), Math.max(num(group[k].height, 0.01), 0.01));
      } catch {
        /* instance may refuse resize if constrained — ignore */
      }
      await overrideInstance(inst, group[k], images);
      out.push(inst);
    } catch {
      const node = await buildPlain(group[k]);
      if (node) out.push(node);
    }
  }
  return out;
}

/** Walk an instance and the WebNode it should represent in parallel (structure
 *  is identical by construction), overriding text and image content per item. */
async function overrideInstance(
  node: SceneNode,
  wn: WebNode,
  images: Record<string, string>
): Promise<void> {
  if (wn.type === "TEXT" && node.type === "TEXT") {
    const t = node as TextNode;
    const font = await ensureFont(wn.fontFamily || FALLBACK_FAMILY, wn.fontWeight || 400);
    try {
      t.fontName = font;
    } catch {
      /* mixed fonts — ignore */
    }
    if (typeof wn.text === "string") t.characters = wn.text;
    if (wn.gradient && wn.gradient.stops.length >= 2) t.fills = [gradientPaint(wn.gradient)];
    else if (wn.textColor) t.fills = [solid(wn.textColor)];
    if (wn.textCase && wn.textCase !== "ORIGINAL") t.textCase = wn.textCase;
    if (wn.textDecoration && wn.textDecoration !== "NONE") t.textDecoration = wn.textDecoration;
    return;
  }
  if ("fills" in node && (wn.imageHash || wn.fill || wn.gradient)) {
    (node as GeometryMixin).fills = paintFills(wn, images);
  }
  const wkids = wn.children || [];
  const nkids = "children" in node ? (node as unknown as ChildrenMixin).children : [];
  const count = Math.min(wkids.length, nkids.length);
  for (let i = 0; i < count; i++) await overrideInstance(nkids[i], wkids[i], images);
}

/** Heuristic Figma resize constraints from a child's position within its frame,
 *  so resizing the imported frame behaves (full-width stretches, etc.). */
function applyConstraints(frame: FrameNode): void {
  const W = frame.width, H = frame.height;
  if (!(W > 0) || !(H > 0)) return;
  const tol = 2;
  const ctH = Math.max(4, W * 0.02), ctV = Math.max(4, H * 0.02);
  type CT = "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE";
  for (const c of frame.children) {
    if (!("constraints" in c)) continue;
    const lg = c.x, rg = W - (c.x + c.width);
    const tg = c.y, bg = H - (c.y + c.height);
    let h: CT = "MIN";
    if (lg <= tol && rg <= tol && c.width > W * 0.5) h = "STRETCH";
    else if (Math.abs(lg - rg) <= ctH && lg > tol && rg > tol) h = "CENTER";
    else if (rg <= tol && lg > tol) h = "MAX";
    let v: CT = "MIN";
    if (tg <= tol && bg <= tol && c.height > H * 0.5) v = "STRETCH";
    else if (rg <= tol && bg <= tol && tg > tol && Math.abs(tg - bg) <= ctV) v = "CENTER";
    else if (bg <= tol && tg > tol) v = "MAX";
    try {
      (c as unknown as { constraints: { horizontal: CT; vertical: CT } }).constraints = {
        horizontal: h,
        vertical: v,
      };
    } catch {
      /* node type without constraints — ignore */
    }
  }
}

function applyAutoLayout(frame: FrameNode, al: AutoLayout, n: WebNode): void {
  const W = Math.max(num(n.width, 0.01), 0.01);
  const H = Math.max(num(n.height, 0.01), 0.01);
  try {
    if (al.mode === "GRID") {
      frame.layoutMode = "GRID" as FrameNode["layoutMode"];
      if (al.gridColumnCount) frame.gridColumnCount = Math.max(1, al.gridColumnCount);
      if (al.gridRowCount) frame.gridRowCount = Math.max(1, al.gridRowCount);
      frame.gridColumnGap = Math.max(0, num(al.gridColumnGap, 0));
      frame.gridRowGap = Math.max(0, num(al.gridRowGap, 0));
      frame.paddingTop = Math.max(0, num(al.paddingTop, 0));
      frame.paddingRight = Math.max(0, num(al.paddingRight, 0));
      frame.paddingBottom = Math.max(0, num(al.paddingBottom, 0));
      frame.paddingLeft = Math.max(0, num(al.paddingLeft, 0));
      frame.resize(W, H);
      return;
    }
    frame.layoutMode = al.mode;
    frame.itemSpacing = Math.max(0, num(al.itemSpacing, 0));
    if (al.wrap) {
      frame.layoutWrap = "WRAP";
      frame.counterAxisSpacing = Math.max(0, num(al.counterAxisSpacing, 0));
    }
    frame.paddingTop = Math.max(0, num(al.paddingTop, 0));
    frame.paddingRight = Math.max(0, num(al.paddingRight, 0));
    frame.paddingBottom = Math.max(0, num(al.paddingBottom, 0));
    frame.paddingLeft = Math.max(0, num(al.paddingLeft, 0));
    if (al.primaryAxisAlign) frame.primaryAxisAlignItems = al.primaryAxisAlign;
    if (al.counterAxisAlign) frame.counterAxisAlignItems = al.counterAxisAlign;
    // Keep the frame at its measured size rather than hugging contents.
    frame.primaryAxisSizingMode = "FIXED";
    frame.counterAxisSizingMode = "FIXED";
    frame.resize(W, H);
  } catch {
    // If anything about the layout is rejected, fall back to a plain frame
    // (children keep their absolute positions, already set above).
  }
}

function buildVector(n: WebNode): SceneNode | null {
  if (!n.svg) return null;
  try {
    const node = figma.createNodeFromSvg(n.svg);
    node.name = n.name || "vector";
    node.resize(Math.max(num(n.width, 0.01), 0.01), Math.max(num(n.height, 0.01), 0.01));
    return node;
  } catch {
    return null; // malformed SVG — drop rather than crash the whole import
  }
}

async function buildText(n: WebNode): Promise<SceneNode> {
  const t = figma.createText();
  const font = await ensureFont(n.fontFamily || FALLBACK_FAMILY, n.fontWeight || 400);
  t.fontName = font;
  t.characters = n.text || "";
  t.fontSize = Math.max(1, num(n.fontSize, 16));
  t.textAlignHorizontal = n.textAlign || "LEFT";
  if (n.singleLine) {
    t.textAutoResize = "WIDTH_AND_HEIGHT";
  } else {
    t.textAutoResize = "NONE";
    t.resize(Math.max(num(n.width, 1), 1), Math.max(num(n.height, 1), 1));
    t.textAlignVertical = n.textVAlign || "TOP";
  }

  if (Number.isFinite(n.lineHeightPx) && (n.lineHeightPx as number) > 0) {
    t.lineHeight = { value: n.lineHeightPx as number, unit: "PIXELS" };
  }
  if (Number.isFinite(n.letterSpacing) && n.letterSpacing !== 0) {
    t.letterSpacing = { value: n.letterSpacing as number, unit: "PIXELS" };
  }
  if (n.textCase && n.textCase !== "ORIGINAL") t.textCase = n.textCase;
  if (n.textDecoration && n.textDecoration !== "NONE") t.textDecoration = n.textDecoration;
  // Gradient text (background-clip:text) paints the glyphs with the gradient.
  if (n.gradient && n.gradient.stops.length >= 2) t.fills = [gradientPaint(n.gradient)];
  else if (n.textColor) t.fills = [solid(n.textColor)];
  if (n.href && t.characters.length) {
    try {
      t.setRangeHyperlink(0, t.characters.length, { type: "URL", value: n.href });
    } catch {
      /* ignore unsupported hyperlink */
    }
  }
  t.name = n.name || (n.text || "text").slice(0, 40);
  return t;
}
