/// <reference types="@figma/plugin-typings" />
// Asset Export — scans the current page (or just the selection), classifies
// nodes into raster images / SVGs / icons, exports them to bytes, and streams
// them to the UI for preview + zip. Ported from Figma-Asset-Exporter code.js,
// extended with scope/scale options, section/component-set awareness,
// background-image originals, cancellation and concurrent exports.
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

// How many exportAsync calls run at once. Exports are GPU/serializer bound in
// Figma's main process; a small pool is ~3-4x faster than one-at-a-time
// without starving the editor.
const EXPORT_CONCURRENCY = 4;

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
  /** Set for containers whose image fill is a *background*: export the
   *  original image bytes (via getImageByHash) instead of rendering the
   *  whole subtree. */
  bgHash?: string;
}

// Set by cancelScan() (UI "Cancel" button); checked between exports.
let cancelRequested = false;
export function cancelScan(): void {
  cancelRequested = true;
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

function firstImageHash(node: SceneNode): string | null {
  if (!("fills" in node)) return null;
  const fills = node.fills;
  if (!Array.isArray(fills)) return null;
  for (const f of fills as Paint[]) {
    if (f.type === "IMAGE" && f.visible !== false && f.imageHash) return f.imageHash;
  }
  return null;
}

// "Vector purity" of a subtree: no text and no raster image fills anywhere
// inside (pure), and whether it contains at least one real shape. Memoised per
// scan — the naive re-walk per container is O(nodes × depth), which took ~47s
// on a 100k-node page; one bottom-up pass over each node is O(nodes).
//
// Classification cost is dominated by plugin-API property reads, so on huge
// pages even one pass takes tens of seconds. Both walks below are therefore
// iterative and yield to the event loop periodically — that keeps the UI
// status flowing and lets a "cancelScan" message land mid-classification.
interface VgInfo {
  pure: boolean;
  hasShape: boolean;
}

// Yield every this many examined nodes (one macrotask drains the message
// queue, which is what makes Cancel responsive during classification).
const YIELD_EVERY = 400;
let opCount = 0;
let lastStatusAt = 0;

async function maybeYield(): Promise<void> {
  if (++opCount % YIELD_EVERY !== 0) return;
  if (Date.now() - lastStatusAt > 300) {
    lastStatusAt = Date.now();
    figma.ui.postMessage({
      type: "status",
      text: "Scanning… " + opCount + " layers examined",
    });
  }
  await new Promise<void>((r) => setTimeout(r, 0));
}

function ownShape(node: SceneNode): boolean {
  return (
    VECTOR_TYPES.has(node.type) ||
    node.type === "ELLIPSE" ||
    node.type === "RECTANGLE"
  );
}

/** Memoised, iterative post-order purity info for a subtree. */
async function vgInfo(
  node: SceneNode,
  memo: Map<SceneNode, VgInfo>
): Promise<VgInfo> {
  const hit = memo.get(node);
  if (hit) return hit;

  type Frame = { node: SceneNode; kids: SceneNode[]; next: number; info: VgInfo };
  const open = (n: SceneNode): Frame | VgInfo => {
    if (n.type === "TEXT" || hasImageFill(n)) {
      const info = { pure: false, hasShape: false };
      memo.set(n, info);
      return info;
    }
    const kids =
      "children" in n && n.children
        ? (n.children as readonly SceneNode[]).filter((c) => c.visible !== false)
        : [];
    return { node: n, kids, next: 0, info: { pure: true, hasShape: ownShape(n) } };
  };

  const first = open(node);
  if (!("node" in first)) return first;
  const stack: Frame[] = [first];

  while (stack.length) {
    if (cancelRequested) return { pure: false, hasShape: false };
    const top = stack[stack.length - 1];
    if (top.next < top.kids.length) {
      const child = top.kids[top.next++];
      const cached = memo.get(child);
      if (cached) {
        top.info.pure = top.info.pure && cached.pure;
        top.info.hasShape = top.info.hasShape || cached.hasShape;
        continue;
      }
      await maybeYield();
      const opened = open(child);
      if ("node" in opened) stack.push(opened);
      else {
        top.info.pure = top.info.pure && opened.pure;
        top.info.hasShape = top.info.hasShape || opened.hasShape;
      }
    } else {
      stack.pop();
      memo.set(top.node, top.info);
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.info.pure = parent.info.pure && top.info.pure;
        parent.info.hasShape = parent.info.hasShape || top.info.hasShape;
      }
    }
  }
  return memo.get(node) as VgInfo;
}

function sizeBucket(node: SceneNode): AssetKind {
  return Math.max(node.width, node.height) <= ICON_MAX ? "icon" : "svg";
}

// Walk the roots and decide an "export unit" for each branch (iterative DFS,
// pre-order — same emit order as the recursive original). Once a node is
// chosen as a unit we don't descend into it — except containers with a
// background image, which contribute the image itself AND descend.
async function collectAll(
  roots: readonly SceneNode[],
  out: ExportUnit[],
  memo: Map<SceneNode, VgInfo>
): Promise<void> {
  const stack: SceneNode[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);

  const pushKids = (node: SceneNode) => {
    if ("children" in node && node.children) {
      const kids = node.children;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  };

  while (stack.length) {
    if (cancelRequested) return;
    await maybeYield();
    const node = stack.pop() as SceneNode;
    if (node.visible === false) continue;

    // Sections and component sets are organisational wrappers: never export
    // them whole — descend so each child / variant becomes its own asset
    // (an icon set should yield one file per variant, not one giant SVG).
    if (node.type === "SECTION" || node.type === "COMPONENT_SET") {
      pushKids(node);
      continue;
    }

    const isContainer = CONTAINER_TYPES.has(node.type);

    // 1) Raster image: a node carrying a visible image fill.
    //    A container that still has visible children carries a *background*
    //    image: emit the original image bytes as their own asset, then keep
    //    descending so the children export individually too.
    if (hasImageFill(node)) {
      if (!isContainer || visibleChildCount(node) === 0) {
        out.push({ node, kind: "image" });
        continue;
      }
      const hash = firstImageHash(node);
      if (hash) out.push({ node, kind: "image", bgHash: hash });
      pushKids(node);
      continue;
    }

    // 2) A pure vector node.
    if (VECTOR_TYPES.has(node.type)) {
      out.push({ node, kind: sizeBucket(node) });
      continue;
    }

    // 3) Containers: export whole thing if it's a vector graphic, else descend.
    if (isContainer) {
      const info = await vgInfo(node, memo);
      if (info.pure && info.hasShape) {
        out.push({ node, kind: sizeBucket(node) });
        continue;
      }
      pushKids(node);
    }

    // Everything else (TEXT, lone shapes, slices, etc.) is skipped.
  }
}

function clampScale(v: unknown): number {
  const s = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 2;
  return Math.min(4, Math.max(1, s));
}

/** Detect the container format of original image bytes (Figma stores the
 *  uploaded file as-is, so backgrounds keep their real format). */
function sniffImage(b: Uint8Array): { ext: ExportedAsset["ext"]; mime: string } {
  if (b[0] === 0x89 && b[1] === 0x50) return { ext: "png", mime: "image/png" };
  if (b[0] === 0xff && b[1] === 0xd8) return { ext: "jpg", mime: "image/jpeg" };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { ext: "gif", mime: "image/gif" };
  if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
    return { ext: "webp", mime: "image/webp" };
  return { ext: "png", mime: "image/png" };
}

/** Run `worker` over `items` with at most `limit` in flight. Stops handing
 *  out new items once a cancel is requested; in-flight items finish. */
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (!cancelRequested) {
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i]);
    }
  };
  const lanes: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) lanes.push(lane());
  await Promise.all(lanes);
}

export async function scanAndExport(opts?: ScanOptions): Promise<void> {
  const scope = opts && opts.scope === "selection" ? "selection" : "page";
  const scale = clampScale(opts && opts.scale);
  cancelRequested = false;
  opCount = 0;
  lastStatusAt = 0;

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

  const finish = (found: number, skipped: number) =>
    figma.ui.postMessage({
      type: "scanDone",
      found,
      skipped,
      cancelled: cancelRequested,
    });

  if (scope === "selection" && roots.length === 0) {
    figma.ui.postMessage({
      type: "status",
      text: "Nothing selected — select some layers first.",
    });
    finish(0, 0);
    return;
  }

  const memo = new Map<SceneNode, VgInfo>();
  const units: ExportUnit[] = [];
  await collectAll(roots, units, memo);
  if (cancelRequested) {
    figma.ui.postMessage({ type: "status", text: "Scan cancelled." });
    finish(0, 0);
    return;
  }

  // Overlapping selection roots (a parent and its child both selected) can
  // collect the same node twice — keep the first occurrence only. A node can
  // legitimately appear once as a background unit and once whole, so the key
  // includes the background flag.
  const seen = new Set<string>();
  const unique: ExportUnit[] = [];
  for (const u of units) {
    const key = u.node.id + (u.bgHash ? "#bg" : "");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(u);
  }

  if (unique.length === 0) {
    finish(0, 0);
    return;
  }

  let done = 0;
  let found = 0;
  let skipped = 0;
  await runPool(unique, EXPORT_CONCURRENCY, async ({ node, kind, bgHash }) => {
    try {
      let bytes: Uint8Array;
      let ext: ExportedAsset["ext"];
      let mime: string;
      let name = node.name || kind;
      if (bgHash) {
        // Original bytes of a background image fill — previously these were
        // silently lost (the container is descended into, never exported).
        const image = figma.getImageByHash(bgHash);
        if (!image) throw new Error("image missing");
        bytes = await image.getBytesAsync();
        ({ ext, mime } = sniffImage(bytes));
        name = (node.name || "image") + " bg";
      } else if (kind === "image") {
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
      found++;
      // Stream each asset as it completes: one message per asset keeps the
      // bridge payloads small (a whole-page batch can run to hundreds of MB)
      // and lets the grid populate while the scan is still running.
      const asset: ExportedAsset = {
        id: node.id,
        name,
        kind,
        ext,
        mime,
        width: Math.round(node.width),
        height: Math.round(node.height),
        bytes,
      };
      figma.ui.postMessage({ type: "asset", asset });
    } catch {
      // Some nodes can't be exported (zero size, deleted image, etc.) —
      // skip, but count it so the UI can say so.
      skipped++;
    } finally {
      done++;
      figma.ui.postMessage({
        type: "status",
        text: "Exporting " + done + " / " + unique.length + "…",
      });
    }
  });

  figma.ui.postMessage({
    type: "status",
    text: cancelRequested ? "Scan cancelled." : "Scan complete.",
  });
  finish(found, skipped);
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
