import { useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "@xyflow/react";
import type { Edge, Node } from "@xyflow/react";
import { useDashboardStore } from "../store";
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  PORTAL_NODE_HEIGHT,
  PORTAL_NODE_WIDTH,
} from "../utils/layout";

/**
 * Below this zoom a large layer's nodes are drawn on one <canvas> instead of
 * one DOM element each: zooming out or panning a zoomed-out 30k-node layer
 * mounted thousands of nodes (frames up to ~400 ms). Matches the LOD zoom at
 * which node text is hidden anyway.
 */
export const CANVAS_LOD_ZOOM = 0.4;
/** Layers with at most this many nodes stay fully DOM at every zoom. */
export const CANVAS_LOD_MIN_NODES = 300;

export interface CanvasGeometry {
  /** x, y, w, h per node in flow coordinates (absolute). */
  rects: Float64Array;
  ids: string[];
  colorIndex: Uint16Array;
  /** CSS variable names, indexed by `colorIndex`. */
  colors: string[];
  /** x1, y1, x2, y2 per edge (node centres). */
  segments: Float64Array;
  /** source id, target id per segment. */
  ends: string[];
}

function sizeOf(n: Node): { w: number; h: number } {
  if (n.type === "portal") return { w: PORTAL_NODE_WIDTH, h: PORTAL_NODE_HEIGHT };
  return {
    w: n.width ?? n.measured?.width ?? NODE_WIDTH,
    h: n.height ?? n.measured?.height ?? NODE_HEIGHT,
  };
}

function colorVar(n: Node): string {
  if (n.type === "container") return "--muted-foreground";
  if (n.type === "portal") return "--highlight";
  const t = (n.data as { nodeType?: string } | undefined)?.nodeType;
  return t ? `--node-${t}` : "--node-file";
}

/** Absolute rectangles and edge segments; pure so it can be unit-tested. */
export function buildCanvasGeometry(nodes: Node[], edges: Edge[]): CanvasGeometry {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const abs = new Map<string, { x: number; y: number }>();
  const absOf = (n: Node): { x: number; y: number } => {
    const hit = abs.get(n.id);
    if (hit) return hit;
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    const base = parent ? absOf(parent) : { x: 0, y: 0 };
    const p = { x: base.x + n.position.x, y: base.y + n.position.y };
    abs.set(n.id, p);
    return p;
  };
  const rects = new Float64Array(nodes.length * 4);
  const colorIndex = new Uint16Array(nodes.length);
  const colors: string[] = [];
  const colorSlot = new Map<string, number>();
  const centre = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, i) => {
    const p = absOf(n);
    const { w, h } = sizeOf(n);
    rects.set([p.x, p.y, w, h], i * 4);
    centre.set(n.id, { x: p.x + w / 2, y: p.y + h / 2 });
    const v = colorVar(n);
    let slot = colorSlot.get(v);
    if (slot === undefined) {
      slot = colors.length;
      colors.push(v);
      colorSlot.set(v, slot);
    }
    colorIndex[i] = slot;
  });
  const seg: number[] = [];
  const ends: string[] = [];
  for (const e of edges) {
    const a = centre.get(e.source);
    const b = centre.get(e.target);
    if (!a || !b) continue;
    seg.push(a.x, a.y, b.x, b.y);
    ends.push(e.source, e.target);
  }
  return {
    rects,
    ids: nodes.map((n) => n.id),
    colorIndex,
    colors,
    segments: Float64Array.from(seg),
    ends,
  };
}

/** Topmost node under a flow-space point (later nodes paint on top). */
export function hitTest(geo: CanvasGeometry, x: number, y: number): string | null {
  for (let i = geo.ids.length - 1; i >= 0; i--) {
    const rx = geo.rects[i * 4];
    const ry = geo.rects[i * 4 + 1];
    if (x >= rx && y >= ry && x <= rx + geo.rects[i * 4 + 2] && y <= ry + geo.rects[i * 4 + 3]) {
      return geo.ids[i];
    }
  }
  return null;
}

/**
 * Draws `geo` under the current viewport, below React Flow's own layers.
 * Large layers always draw their edges here: in a grid-packed layer most
 * edges cross the screen, so React Flow mounted thousands of SVG paths at
 * once. Nodes are drawn only with `drawNodes` (below the LOD zoom, where
 * React Flow's are hidden). Edges touching the selected node, or the
 * collapsed container that holds it, use the highlight colour. Redraws on
 * every viewport change, a few ms for thousands of shapes.
 */
export function LowZoomCanvas({
  geo,
  drawNodes,
  theme,
  nodeToContainer,
}: {
  geo: CanvasGeometry;
  drawNodes: boolean;
  theme: string;
  nodeToContainer?: Map<string, string>;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const selectedNodeId = useDashboardStore((s) => s.selectedNodeId);
  const [tx, ty, zoom] = useStore((s) => s.transform);
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);

  // Resolve CSS variables once per theme / geometry, not per frame. `theme`
  // is a dependency only to refresh the colours when light/dark flips.
  const palette = useMemo(() => {
    void theme;
    const style = getComputedStyle(document.documentElement);
    const read = (v: string, fallback: string) => style.getPropertyValue(v).trim() || fallback;
    return {
      fills: geo.colors.map((v) => read(v, "#888")),
      edge: read("--muted-foreground", "#888"),
      highlight: read("--highlight", "#36f"),
    };
  }, [geo, theme]);

  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * tx, dpr * ty);

    // Visible flow-space window, for culling.
    const minX = -tx / zoom;
    const minY = -ty / zoom;
    const maxX = minX + width / zoom;
    const maxY = minY + height / zoom;

    const sel = new Set<string>();
    if (selectedNodeId) {
      sel.add(selectedNodeId);
      const atom = nodeToContainer?.get(selectedNodeId);
      if (atom) sel.add(atom);
    }
    const s = geo.segments;
    // Screen-space widths: ~1px normally, ~2px highlighted.
    const pass = (highlighted: boolean) => {
      ctx.globalAlpha = highlighted ? 0.9 : 0.3;
      ctx.strokeStyle = highlighted ? palette.highlight : palette.edge;
      ctx.lineWidth = (highlighted ? 2 : 1) / zoom;
      ctx.beginPath();
      for (let i = 0, k = 0; i < s.length; i += 4, k += 2) {
        const hot = sel.size > 0 && (sel.has(geo.ends[k]) || sel.has(geo.ends[k + 1]));
        if (hot !== highlighted) continue;
        const x1 = s[i], y1 = s[i + 1], x2 = s[i + 2], y2 = s[i + 3];
        if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;
        if (Math.max(y1, y2) < minY || Math.min(y1, y2) > maxY) continue;
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
    };
    pass(false);
    if (sel.size > 0) pass(true);

    if (drawNodes) {
      const r = geo.rects;
      for (let c = 0; c < palette.fills.length; c++) {
        ctx.fillStyle = palette.fills[c];
        ctx.globalAlpha = geo.colors[c] === "--muted-foreground" ? 0.18 : 0.85;
        ctx.beginPath();
        for (let i = 0; i < geo.ids.length; i++) {
          if (geo.colorIndex[i] !== c) continue;
          const x = r[i * 4], y = r[i * 4 + 1], w = r[i * 4 + 2], h = r[i * 4 + 3];
          if (x > maxX || y > maxY || x + w < minX || y + h < minY) continue;
          ctx.rect(x, y, w, h);
        }
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }, [geo, palette, drawNodes, selectedNodeId, nodeToContainer, tx, ty, zoom, width, height]);

  return (
    <canvas
      ref={ref}
      aria-hidden
      data-testid="layer-canvas"
      className="pointer-events-none absolute inset-0"
      // Above the background dots (-1), below the pane and nodes (1+).
      style={{ width, height, zIndex: 0 }}
    />
  );
}
