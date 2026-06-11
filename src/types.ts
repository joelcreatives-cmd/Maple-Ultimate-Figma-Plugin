// Shared contracts for both halves of the plugin.
//
// Web Import types mirror the backend's node tree — keep them in sync with
// Web-To-Figma/server/src/types.ts (the helper backend this plugin talks to).

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

export type WebNodeType = "FRAME" | "RECTANGLE" | "TEXT" | "IMAGE" | "VECTOR";

export interface Shadow {
  color: RGBA;
  offsetX: number;
  offsetY: number;
  blur: number;
  spread: number;
  inset?: boolean;
}

export interface Gradient {
  type: "LINEAR" | "RADIAL" | "ANGULAR";
  stops: { color: RGBA; position: number }[];
  transform: number[][];
}

export interface AutoLayout {
  mode: "HORIZONTAL" | "VERTICAL" | "GRID";
  itemSpacing: number;
  counterAxisSpacing?: number;
  wrap?: boolean;
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  primaryAxisAlign?: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  counterAxisAlign?: "MIN" | "CENTER" | "MAX";
  gridColumnCount?: number;
  gridRowCount?: number;
  gridColumnGap?: number;
  gridRowGap?: number;
}

export interface WebNode {
  type: WebNodeType;
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  rotation?: number;
  cornerRadius: number;
  cornerRadii?: [number, number, number, number];
  fill?: RGBA | null;
  strokeColor?: RGBA | null;
  strokeWidth?: number;
  shadows?: Shadow[] | null;
  layerBlur?: number;
  backdropBlur?: number;
  gradient?: Gradient | null;
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: number;
  textColor?: RGBA;
  textAlign?: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
  textVAlign?: "TOP" | "CENTER" | "BOTTOM";
  singleLine?: boolean;
  lineHeightPx?: number;
  letterSpacing?: number;
  textCase?: "ORIGINAL" | "UPPER" | "LOWER" | "TITLE";
  textDecoration?: "NONE" | "UNDERLINE" | "STRIKETHROUGH";
  href?: string;
  imageHash?: string;
  imageScale?: "FILL" | "FIT" | "TILE";
  svg?: string;
  children?: WebNode[];
  autoLayout?: AutoLayout | null;
  repeatGroup?: number;
}

export interface ExtractResult {
  url: string;
  title: string;
  width: number;
  height: number;
  nodes: WebNode[];
  images: Record<string, string>;
}

export interface CrawlResult {
  source: string;
  discovered: number;
  pages: ExtractResult[];
  skipped: string[];
  errors: { url: string; error: string }[];
}

// --- Asset Export ------------------------------------------------------------

export type AssetKind = "image" | "svg" | "icon";

export interface ExportedAsset {
  id: string;
  name: string;
  kind: AssetKind;
  /** png/svg for rendered exports; background-image originals keep their
   *  real container format (jpg/gif/webp/png). */
  ext: "png" | "svg" | "jpg" | "gif" | "webp";
  mime: string;
  width: number;
  height: number;
  bytes: Uint8Array;
}
