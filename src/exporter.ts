/// <reference types="@figma/plugin-typings" />
// Asset Export — scans the current page (or just the selection), classifies
// nodes into raster images / SVGs / icons, exports them to bytes, and hands
// them to the UI for preview + zip. Ported from Figma-Asset-Exporter code.js,
// extended with scope/scale options and section/component-set awareness.
import type { AssetKind, ExportedAsset } from "./types";

const VECTOR_TYPES = new Set<string>([
  "VECTOR",
  "BOOLEAN_OPERATION",
  "LINE",
  "STAR",
  "POLYGON",
]);

// A vector graphic whose largest side is <= this is treated as an "icon".
const ICON_MAX = 64;

// COMPONENT_SET is intentionally absent — it's handled explicitly in collect()
// so each variant exports as its own asset instead of one giant SVG.
const CONTAINER_TYPES = new Set<string>([
  "FRAME",
  "GROUP",
  "COMPONENT",
  "INSTANCE",
]);

export interface ScanOptions {
  /** Scan the whole current page (default) or only the current selection. */
  scope?: "page" | "selection";
  /** PNG export scale for raster assets, 1–4 (default 2). */
  scale?: number;
}

interface ExportUnit {
  node: SceneNode;
  kind: AssetKind;
}

function visibleChildCount(node: SceneNode): number {
  if (!("children" in node) || !node.children) return 0;
  let n = 0;
  for (const c of node.children) if (c.visible !== false) n++;
  return n;
}

function hasImageFill(node: SceneNode): boolean {
  if (!("fills" in node)) return false;
  const fills = node.fills;
  return (
    Array.isArray(fills) &&
    fills.some((f: Paint) => f.type === "IMAGE" && f.visible !== false)
  );
}

// True if the node is a self-contained vector graphic:
// no text, no raster image fills anywhere inside, and at least one real shape.
function isVectorGraphic(node: SceneNode): boolean {
  let ok = true;
  let hasShape = false;

  const walk = (n: SceneNode): void => {
    if (!ok) return;
    if (n.visible === false) return;
    if (n.type === "TEXT") {
      ok = false;
      return;
    }
    if (hasImageFill(n)) {
      ok = false;
      return;
    }
    if (
      VECTOR_TYPES.has(n.type) ||
      n.type === "ELLIPSE" ||
      n.type === "RECTANGLE"
    ) {
      hasShape = true;
    }
    if ("children" in n && n.children) {
      for (const c of n.children) walk(c);
    }
  };

  walk(node);
  return ok && hasShape;
}

function sizeBucket(node: SceneNode): AssetKind {
  return Math.max(node.width, node.height) <= ICON_MAX ? "icon" : "svg";
}

// Walk the page and decide an "export unit" for each branch.
// Once a node is chosen as a unit we don't descend into it.
function collect(node: SceneNode, out: ExportUnit[]): void {
  if (node.visible === false) return;

  // Sections and component sets are organisational wrappers: never export
  // them whole — descend so each child / variant becomes its own asset
  // (an icon set should yield one file per variant, not one giant SVG).
  if (node.type === "SECTION" || node.type === "COMPONENT_SET") {
    if ("children" in node && node.children) {
      for (const c of node.children) collect(c, out);
    }
    return;
  }

  const isContainer = CONTAINER_TYPES.has(node.type);

  // 1) Raster image: a node carrying a visible image fill.
  //    A container that still has visible children is treated as having a
  //    *background* image, so we fall through and descend into it instead of
  //    exporting the whole subtree as one PNG.
  if (hasImageFill(node)) {
    if (!isContainer || visibleChildCount(node) === 0) {
      out.push({ node, kind: "image" });
      return;
    }
  } else if (VECTOR_TYPES.has(node.type)) {
    // 2) A pure vector node.
    out.push({ node, kind: sizeBucket(node) });
    return;
  }

  // 3) Containers: export whole thing if it's a vector graphic, else descend.
  if (isContainer) {
    if (isVectorGraphic(node)) {
      out.push({ node, kind: sizeBucket(node) });
      return;
    }
    if ("children" in node && node.children) {
      for (const c of node.children) collect(c, out);
    }
  }

  // Everything else (TEXT, lone shapes, slices, etc.) is skipped.
}

function clampScale(v: unknown): number {
  const s = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 2;
  return Math.min(4, Math.max(1, s));
}

export async function scanAndExport(opts?: ScanOptions): Promise<void> {
  const scope = opts && opts.scope === "selection" ? "selection" : "page";
  const scale = clampScale(opts && opts.scale);

  figma.ui.postMessage({ type: "status", text: "Scanning…" });

  const page = figma.currentPage;
  if ("loadAsync" in page) {
    try {
      await page.loadAsync();
    } catch {
      /* older API — ignore */
    }
  }

  const roots: readonly SceneNode[] =
    scope === "selection" ? page.selection : page.children;

  if (scope === "selection" && roots.length === 0) {
    figma.ui.postMessage({
      type: "status",
      text: "Nothing selected — select some layers first.",
    });
    figma.ui.postMessage({ type: "assets", assets: [] });
    return;
  }

  const units: ExportUnit[] = [];
  for (const child of roots) collect(child, units);

  // Overlapping selection roots (a parent and its child both selected) can
  // collect the same node twice — keep the first occurrence only.
  const seen = new Set<string>();
  const unique: ExportUnit[] = [];
  for (const u of units) {
    if (seen.has(u.node.id)) continue;
    seen.add(u.node.id);
    unique.push(u);
  }

  if (unique.length === 0) {
    figma.ui.postMessage({ type: "assets", assets: [] });
    return;
  }

  const assets: ExportedAsset[] = [];
  for (let i = 0; i < unique.length; i++) {
    const { node, kind } = unique[i];
    figma.ui.postMessage({
      type: "status",
      text: "Exporting " + (i + 1) + " / " + unique.length + "…",
    });
    try {
      let bytes: Uint8Array;
      let ext: "png" | "svg";
      let mime: string;
      if (kind === "image") {
        bytes = await node.exportAsync({
          format: "PNG",
          constraint: { type: "SCALE", value: scale },
        });
        ext = "png";
        mime = "image/png";
      } else {
        bytes = await node.exportAsync({ format: "SVG" });
        ext = "svg";
        mime = "image/svg+xml";
      }
      assets.push({
        id: node.id,
        name: node.name || kind,
        kind,
        ext,
        mime,
        width: Math.round(node.width),
        height: Math.round(node.height),
        bytes,
      });
    } catch {
      // Some nodes can't be exported (zero size, etc.) — skip quietly.
    }
  }

  figma.ui.postMessage({ type: "assets", assets });
}

export async function focusNode(id: string): Promise<void> {
  try {
    const node = await figma.getNodeByIdAsync(id);
    if (node && node.type !== "DOCUMENT" && node.type !== "PAGE") {
      figma.currentPage.selection = [node as SceneNode];
      figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
    }
  } catch {
    /* node may be gone */
  }
}
