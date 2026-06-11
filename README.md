# 🍁 Maple Ultimate Figma Plugin

One plugin, two tools — the round trip between the web and Figma:

- **Web Import** — paste a website link and get pixel-perfect, editable Figma
  layers: nested frames, auto-layout, components, vectors, real text.
- **Asset Export** — scan the current page, preview every raster image, SVG
  and icon it contains, and download the ones you pick as a single ZIP.

It merges two standalone plugins into one tabbed panel:
[Web-To-Figma](../Web-To-Figma) (importer + helper backend) and
[Figma-Asset-Exporter](../Figma-Asset-Exporter) (local asset zipper).

## Install (development)

```bash
pnpm install
pnpm build        # bundles src/code.ts -> dist/code.js
```

Then in the Figma **desktop app**:

1. **Plugins → Development → Import plugin from manifest…**
2. Select `manifest.json` in this folder.
3. Run **Maple Ultimate Figma Plugin** and switch tabs at the top of the panel.

`pnpm watch` rebuilds on save; `pnpm typecheck` runs the TypeScript checker.

## Tab 1 — Web Import

Paste a URL, pick a viewport (desktop / laptop / tablet / mobile) and hit
**Import**. Options:

- **Nest layers & rebuild auto-layout** (default on) — each element becomes a
  real frame; flex/grid containers are rebuilt as Figma auto-layout (stacks,
  wrap, true grid). Off = classic flat, absolutely-positioned layers.
- **Detect repeated blocks as components** — runs of identical siblings (card
  grids, nav items) become a component + instances with per-item overrides.
- **Import every layout linked from this page** — batch mode: crawls a hub or
  category page and imports every layout it links, tiled into a grid
  (default 24, up to 100).

### The helper backend

A Figma plugin sandbox can't render a live website, so Web Import talks to a
small Node + Playwright service that loads the URL in headless Chromium and
returns a serialized node tree:

```
 ┌────────────────┐   url    ┌──────────────────────┐  node tree   ┌──────────────┐
 │ Maple Ultimate │ ───────▶ │  backend (Playwright) │ ───────────▶ │ Figma canvas │
 │   (UI panel)   │ ◀─────── │  walks rendered DOM   │   + images   │ editable     │
 └────────────────┘   JSON   └──────────────────────┘              └──────────────┘
```

The backend lives in the **Web-To-Figma** project (`../Web-To-Figma/server`)
and is shared — nothing to deploy twice:

- **Hosted (default)**: the plugin first tries
  `https://web-to-figma-backend.fly.dev` (see `REMOTE_BACKEND` in
  `src/ui.html` and `allowedDomains` in `manifest.json`). If the hosted
  backend enforces a shared key, set `API_KEY` in `src/ui.html`.
- **Local fallback**: `http://localhost:4100`. Start it with
  `cd ../Web-To-Figma && ./start.sh` (or `./start.sh install` to register a
  launchd agent that keeps it running at login).

Asset Export never touches the network — scanning, exporting and zipping all
happen inside Figma.

## Tab 2 — Asset Export

1. Pick a **Scope** — the whole **Current page** or just your **Selection** —
   and a **PNG** export scale (1× / 2× / 3×), then click **Scan**.
2. Assets **stream into the grid as they export**; the same button turns into
   **Cancel** while a scan runs (huge pages show live "layers examined"
   progress during classification, and cancel works there too).
3. Filter with the **Images / SVGs / Icons** chips (each shows a live count);
   pick with the checkboxes (or **All / None**).
4. **Merge dupes** (default on) collapses byte-identical assets into one file —
   merged cards show a **×N** badge, and the footer totals the selected size.
5. Click a thumbnail to reveal that node on the canvas.
6. **Export ZIP** downloads `assets.zip` organized into `images/`, `svgs/`
   and `icons/` folders.

Detection walks from each scanned root and picks an "export unit" per branch:
nodes with a visible image fill export as **PNG** at the chosen scale.
Containers with children are treated as having a *background* image — the
**original image bytes** are exported as their own `<name> bg` asset in their
real format (`jpg`/`png`/`gif`/`webp`), and the scanner keeps descending into
the children. Pure-vector nodes and all-vector containers export as **SVG**;
vector units ≤ 64 px on their longest side are tagged **icon**.
**Sections and component sets are never exported whole** — the scanner
descends into them, so an icon set yields one file per variant. Overlapping
selection roots (a parent and its child both selected) are de-duplicated.
Nodes that refuse to export (zero-size lines, deleted images) are skipped and
counted — the final status says how many. Tune `ICON_MAX` and
`EXPORT_CONCURRENCY` (parallel exports, default 4) in `src/exporter.ts`.

Classification is memoised (one pass per node, not one per ancestor) and
yields to the event loop, so even a 100k-node page scans with live progress
and stays cancellable; typical pages classify in a second or two.

## Remembered between sessions

Settings (viewport, nesting/components/batch, merge, scope, scale — and the
last-used tab) persist via `figma.clientStorage` and are restored when the
plugin opens. The last 8 successfully imported URLs appear as autocomplete
suggestions in the URL field. The two tools share one sandbox, so a scan
fired mid-import (or vice versa) is politely rejected instead of interleaving.

## Project layout

```
manifest.json      plugin manifest (network access is for Web Import only)
src/code.ts        entry point — routes UI messages to the two modules
src/importer.ts    Web Import: rebuilds the backend's node tree as layers
src/exporter.ts    Asset Export: scan, classify, export to bytes
src/types.ts       shared types (backend contract + asset types)
src/ui.html        tabbed panel: Web Import + Asset Export
test/harness.mjs   runs the real bundle against a mock Figma API
```

## Tests

```bash
pnpm build && pnpm test
```

The offline tests always run (no network): asset classification incl.
sections + component-set variants + background-image originals, selection
scope + de-dup + scale pass-through, skipped-asset counting, cancelling a
running scan, the import/scan busy guard, and the settings + recents
round-trip. Web Import tests run when the helper backend is reachable on
`:4100` and are skipped with a note otherwise.
`node test/harness.mjs --crawl <url> [limit]` exercises the batch path.

## Known limitations

Inherited from the source projects:

- Component detection is conservative — near-identical blocks stay plain frames.
- Radial/conic gradients use a box-centred approximation; rotation applies to
  leaf nodes only.
- Inferred resize constraints are heuristic (geometry-based).
- Asset de-duplication is byte-exact: the same icon at two sizes exports twice.
- Web fonts missing from Figma fall back to Inter (weight-preserving).
