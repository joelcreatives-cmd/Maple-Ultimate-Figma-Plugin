/// <reference types="@figma/plugin-typings" />
// Maple Ultimate — one plugin, two tools:
//   • Web Import  — paste a URL, rebuild the page as editable Figma layers
//                   (talks to the Web-To-Figma helper backend).
//   • Asset Export — scan the current page / selection and ZIP its images,
//                   SVGs and icons (fully local).
// This entry point routes UI messages to the right module, guards the two
// tools from interleaving, and persists settings + recent URLs.
import type { CrawlResult, ExtractResult } from "./types";
import { buildBatch, buildDocument, type BuildOpts } from "./importer";
import { cancelScan, focusNode, scanAndExport } from "./exporter";

figma.showUI(__html__, { width: 440, height: 480, themeColors: true });

const SETTINGS_KEY = "maple.settings";
const RECENTS_KEY = "maple.recents";
const MAX_RECENTS = 8;

interface UiMessage {
  type: string;
  // Web Import
  data?: ExtractResult;
  batch?: CrawlResult;
  nest?: boolean;
  components?: boolean;
  // Asset Export
  id?: string;
  scope?: string;
  scale?: number;
  // Settings persistence
  settings?: unknown;
  // Panel sizing (tab switches, batch options reveal)
  width?: number;
  height?: number;
}

function dim(v: unknown, fallback: number, min: number): number {
  return Math.max(min, typeof v === "number" && Number.isFinite(v) ? v : fallback);
}

// Both tools run in the same sandbox; a scan started mid-import would
// interleave with the build and export half-built frames. One at a time.
let busy = false;

const BUSY_HINT = "Another operation is still running — wait for it to finish.";

async function sendInit(): Promise<void> {
  let settings: unknown = null;
  let recents: unknown = [];
  try {
    [settings, recents] = await Promise.all([
      figma.clientStorage.getAsync(SETTINGS_KEY),
      figma.clientStorage.getAsync(RECENTS_KEY),
    ]);
  } catch {
    /* storage is best-effort */
  }
  figma.ui.postMessage({
    type: "init",
    settings: settings || null,
    recents: Array.isArray(recents) ? recents : [],
  });
}

async function addRecent(url: string): Promise<void> {
  try {
    const cur = await figma.clientStorage.getAsync(RECENTS_KEY);
    const list: string[] = Array.isArray(cur) ? cur.filter((u) => u !== url) : [];
    list.unshift(url);
    const trimmed = list.slice(0, MAX_RECENTS);
    await figma.clientStorage.setAsync(RECENTS_KEY, trimmed);
    figma.ui.postMessage({ type: "recents", recents: trimmed });
  } catch {
    /* storage is best-effort */
  }
}

figma.ui.onmessage = async (msg: UiMessage) => {
  if (msg.type === "uiReady") {
    await sendInit();
    return;
  }
  if (msg.type === "saveSettings") {
    try {
      await figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings);
    } catch {
      /* storage is best-effort */
    }
    return;
  }
  if (msg.type === "resize") {
    figma.ui.resize(dim(msg.width, 440, 300), dim(msg.height, 480, 200));
    return;
  }
  if (msg.type === "close") {
    figma.closePlugin();
    return;
  }

  if (msg.type === "import" || msg.type === "importBatch") {
    if (busy) {
      figma.ui.postMessage({ type: "error", scope: "import", message: BUSY_HINT });
      return;
    }
    busy = true;
    const opts: BuildOpts = {
      nest: msg.nest !== false,
      components: msg.nest !== false && !!msg.components, // components require nesting
    };
    try {
      let url = "";
      if (msg.type === "import" && msg.data) {
        await buildDocument(msg.data, opts);
        url = msg.data.url;
      } else if (msg.type === "importBatch" && msg.batch) {
        await buildBatch(msg.batch, opts);
        url = msg.batch.source;
      }
      figma.ui.postMessage({ type: "done" });
      if (url) await addRecent(url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      figma.ui.postMessage({ type: "error", scope: "import", message });
      figma.notify("Import failed: " + message, { error: true });
    } finally {
      busy = false;
    }
    return;
  }

  if (msg.type === "cancelScan") {
    // Allowed while busy by design — it's how a running scan is stopped.
    cancelScan();
    return;
  }

  if (msg.type === "scan") {
    if (busy) {
      figma.ui.postMessage({ type: "error", scope: "export", message: BUSY_HINT });
      return;
    }
    busy = true;
    try {
      await scanAndExport({
        scope: msg.scope === "selection" ? "selection" : "page",
        scale: msg.scale,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      figma.ui.postMessage({ type: "error", scope: "export", message });
      figma.notify("Scan failed: " + message, { error: true });
    } finally {
      busy = false;
    }
    return;
  }

  if (msg.type === "focus" && typeof msg.id === "string") {
    await focusNode(msg.id);
    return;
  }
};
