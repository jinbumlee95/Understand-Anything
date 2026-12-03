/**
 * Pure scene building for the WebGL graph layer (`components/GpuGraphLayer`).
 *
 * Zoomed far out, a big layer is ~1k nodes and ~2k edges on screen at once,
 * and the cost of panning is the browser styling, laying out and painting
 * that many DOM/SVG elements. The GPU layer draws the same picture as
 * instanced quads instead. This module turns graph geometry plus the
 * interactive overlay (selection, search, tour, diff) into the flat Float32
 * instance buffers the renderer uploads, and answers click hit tests. It has
 * no DOM or WebGL dependency so it is unit-tested in Node.
 */

/** Below this zoom, node text is unreadable and the canvas switches to tiles (and, when big enough, to the GPU layer). */
export const LOD_ZOOM = 0.4;

/** Below this many React Flow nodes the DOM is cheap enough; the GPU layer stays off. */
export const GPU_MIN_NODES = 150;

export type RGBA = readonly [number, number, number, number];

export type SceneNodeKind = "container" | "node" | "portal" | "other";

export interface SceneNode {
  id: string;
  kind: SceneNodeKind;
  /** Absolute flow-space rectangle. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Graph node type for `node` kind (drives the colour). */
  nodeType?: string;
  /** Layer palette index for containers and portals. */
  colorIndex?: number;
  /** Children of a container, for "focused via child" / diff emphasis. */
  childIds?: readonly string[];
}

export interface SceneEdge {
  source: string;
  target: string;
  /** Stroke width in flow units (SVG edges scale with zoom). */
  width: number;
  portal?: boolean;
}

/** Resolved colours (straight alpha, 0..1). */
export interface Palette {
  card: RGBA;
  edge: RGBA;
  edgeStrong: RGBA;
  highlight: RGBA;
  diffChanged: RGBA;
  diffAffected: RGBA;
  nodeFill(nodeType: string): RGBA;
  nodeStroke(nodeType: string): RGBA;
  layerFill(index: number): RGBA;
  layerStroke(index: number): RGBA;
}

/** Interactive state, mirroring what CustomNode / ContainerNode / CSS read. */
export interface Overlay {
  selectedId: string | null;
  related: ReadonlySet<string>;
  search: ReadonlyMap<string, number>;
  tour: ReadonlySet<string>;
  diffMode: boolean;
  changed: ReadonlySet<string>;
  affected: ReadonlySet<string>;
}

export const EMPTY_OVERLAY: Overlay = {
  selectedId: null,
  related: new Set(),
  search: new Map(),
  tour: new Set(),
  diffMode: false,
  changed: new Set(),
  affected: new Set(),
};

/**
 * Rect instance: x, y, w, h (flow) | fill rgba | stroke rgba |
 * radius (flow), stroke width (flow), min stroke width (screen px).
 */
export const RECT_STRIDE = 15;
/** Segment instance: x0, y0, x1, y1 (flow) | rgba | width (flow), min width (screen px). */
export const SEG_STRIDE = 10;

export interface SceneBuffers {
  /** Containers first (drawn under edges), then every other node. */
  rects: Float32Array;
  containerCount: number;
  segments: Float32Array;
}

const withAlpha = (c: RGBA, a: number): RGBA => [c[0], c[1], c[2], c[3] * a];

function writeRect(
  out: Float32Array,
  i: number,
  n: SceneNode,
  fill: RGBA,
  stroke: RGBA,
  radius: number,
  strokeW: number,
  minPx: number,
) {
  const o = i * RECT_STRIDE;
  out[o] = n.x;
  out[o + 1] = n.y;
  out[o + 2] = n.w;
  out[o + 3] = n.h;
  out.set(fill, o + 4);
  out.set(stroke, o + 8);
  out[o + 12] = radius;
  out[o + 13] = strokeW;
  out[o + 14] = minPx;
}

/** True when diff emphasis is on, i.e. unchanged nodes and edges fade. */
function diffActive(ov: Overlay): boolean {
  return ov.diffMode && ov.changed.size > 0;
}

function styleNode(n: SceneNode, p: Palette, ov: Overlay): [RGBA, RGBA, number, number, number] {
  const type = n.nodeType ?? "file";
  let fill = p.nodeFill(type);
  let stroke = p.nodeStroke(type);
  let strokeW = 1;
  let minPx = 0;

  const selected = ov.selectedId === n.id;
  const related = ov.related.has(n.id);
  const changed = ov.diffMode && ov.changed.has(n.id);
  const affected = ov.diffMode && !changed && ov.affected.has(n.id);

  if (ov.tour.has(n.id)) {
    stroke = p.highlight;
    strokeW = 3;
    minPx = 3;
  }
  if (ov.search.has(n.id)) {
    stroke = withAlpha(p.highlight, 0.7);
    strokeW = 2;
    minPx = 2;
  }
  if (related && !selected) {
    stroke = withAlpha(p.highlight, 0.6);
    strokeW = Math.max(strokeW, 1.5);
    minPx = Math.max(minPx, 1.5);
  }
  if (affected) {
    stroke = p.diffAffected;
    strokeW = Math.max(strokeW, 1.5);
    minPx = Math.max(minPx, 1.5);
  }
  if (changed) {
    stroke = p.diffChanged;
    strokeW = 2;
    minPx = Math.max(minPx, 2);
  }
  if (selected) {
    stroke = p.highlight;
    strokeW = 3;
    minPx = 3;
  }

  // Same fades as the `.ua-canvas[data-dim|data-diff]` CSS rules.
  let alpha = 1;
  if (ov.selectedId !== null && !related) alpha *= 0.18;
  if (diffActive(ov) && !changed && !affected) alpha *= 0.3;
  if (alpha < 1) {
    fill = withAlpha(fill, alpha);
    stroke = withAlpha(stroke, alpha);
  }
  return [fill, stroke, 8, strokeW, minPx];
}

function styleContainer(n: SceneNode, p: Palette, ov: Overlay): [RGBA, RGBA, number, number, number] {
  const idx = n.colorIndex ?? 0;
  let stroke = p.layerStroke(idx);
  let minPx = 1;
  let focused = false;
  let diff = false;
  if (n.childIds && (ov.related.size > 0 || ov.diffMode)) {
    for (const id of n.childIds) {
      if (ov.related.has(id)) focused = true;
      if (ov.diffMode && (ov.changed.has(id) || ov.affected.has(id))) diff = true;
      if (focused && (diff || !ov.diffMode)) break;
    }
  }
  if (focused) {
    stroke = p.highlight;
    minPx = 2;
  }
  if (diff) {
    stroke = p.diffChanged;
    minPx = 2;
  }
  return [p.layerFill(idx), stroke, 12, 1, minPx];
}

function stylePortal(n: SceneNode, p: Palette): [RGBA, RGBA, number, number, number] {
  return [withAlpha(p.card, 0.8), p.layerStroke(n.colorIndex ?? 0), 8, 1, 1];
}

/** Containers first so they draw beneath edges and their children. */
export function orderNodes(nodes: readonly SceneNode[]): SceneNode[] {
  const containers: SceneNode[] = [];
  const rest: SceneNode[] = [];
  for (const n of nodes) (n.kind === "container" ? containers : rest).push(n);
  return containers.concat(rest);
}

export function buildRects(
  ordered: readonly SceneNode[],
  palette: Palette,
  overlay: Overlay,
): { rects: Float32Array; containerCount: number } {
  const rects = new Float32Array(ordered.length * RECT_STRIDE);
  let containerCount = 0;
  ordered.forEach((n, i) => {
    let style: [RGBA, RGBA, number, number, number];
    if (n.kind === "container") {
      containerCount++;
      style = styleContainer(n, palette, overlay);
    } else if (n.kind === "portal") {
      style = stylePortal(n, palette);
    } else if (n.kind === "node") {
      style = styleNode(n, palette, overlay);
    } else {
      style = [palette.card, palette.edge, 8, 1, 1];
    }
    writeRect(rects, i, n, ...style);
  });
  return { rects, containerCount };
}

/** React Flow's control offset for a bezier edge (`@xyflow/system`). */
function controlOffset(distance: number, curvature: number): number {
  return distance >= 0 ? 0.5 * distance : curvature * 25 * Math.sqrt(-distance);
}

/**
 * Points along React Flow's default bezier from a bottom source handle to a
 * top target handle, so the GPU edges trace the same curves as the SVG ones.
 */
export function bezierPoints(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  curvature = 0.25,
): number[] {
  const c1x = sx;
  const c1y = sy + controlOffset(ty - sy, curvature);
  const c2x = tx;
  const c2y = ty - controlOffset(ty - sy, curvature);
  // Fewer segments for short edges; straight vertical edges need one.
  const span = Math.abs(tx - sx) + Math.abs(ty - sy);
  const steps = sx === tx && ty >= sy ? 1 : Math.max(4, Math.min(16, Math.ceil(span / 60)));
  const pts: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    pts.push(a * sx + b * c1x + c * c2x + d * tx, a * sy + b * c1y + c * c2y + d * ty);
  }
  return pts;
}

export function buildSegments(
  nodesById: ReadonlyMap<string, SceneNode>,
  edges: readonly SceneEdge[],
  palette: Palette,
  overlay: Overlay,
): Float32Array {
  const out: number[] = [];
  const sel = overlay.selectedId;
  const fade = diffActive(overlay) ? 0.3 : 1;
  for (const e of edges) {
    const s = nodesById.get(e.source);
    const t = nodesById.get(e.target);
    if (!s || !t) continue;
    const touches = sel !== null && (e.source === sel || e.target === sel);
    let color: RGBA = palette.edge;
    let width = e.width;
    let minPx = 0.5;
    if (touches) {
      color = palette.edgeStrong;
      width = 2;
      minPx = 2;
    } else {
      let a = fade;
      if (sel !== null) a *= 0.12;
      if (e.portal) a *= 0.7;
      if (a < 1) color = withAlpha(color, a);
    }
    const pts = bezierPoints(s.x + s.w / 2, s.y + s.h, t.x + t.w / 2, t.y);
    for (let i = 0; i + 3 < pts.length; i += 2) {
      out.push(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], color[0], color[1], color[2], color[3], width, minPx);
    }
  }
  return new Float32Array(out);
}

export function buildScene(
  nodes: readonly SceneNode[],
  edges: readonly SceneEdge[],
  palette: Palette,
  overlay: Overlay,
): SceneBuffers & { ordered: SceneNode[] } {
  const ordered = orderNodes(nodes);
  const { rects, containerCount } = buildRects(ordered, palette, overlay);
  const byId = new Map(ordered.map((n) => [n.id, n]));
  const segments = buildSegments(byId, edges, palette, overlay);
  return { ordered, rects, containerCount, segments };
}

/**
 * The topmost node under a flow-space point: anything drawn above the
 * containers wins, then the smallest containing container.
 */
export function hitTest(ordered: readonly SceneNode[], x: number, y: number): SceneNode | null {
  let container: SceneNode | null = null;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const n = ordered[i];
    if (x < n.x || y < n.y || x > n.x + n.w || y > n.y + n.h) continue;
    if (n.kind !== "container") return n;
    if (!container || n.w * n.h < container.w * container.h) container = n;
  }
  return container;
}
