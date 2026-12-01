import type { Node, Edge } from "@xyflow/react";
import type { ElkInput } from "./elk-layout";

export const NODE_WIDTH = 280;
export const NODE_HEIGHT = 120;
export const LAYER_CLUSTER_WIDTH = 320;
export const LAYER_CLUSTER_HEIGHT = 180;
export const PORTAL_NODE_WIDTH = 240;
export const PORTAL_NODE_HEIGHT = 80;

// ---------------------------------------------------------------------------
// ELK helpers
// ---------------------------------------------------------------------------

export const ELK_DEFAULT_LAYOUT_OPTIONS: Record<string, string> = {
  algorithm: "layered",
  "elk.direction": "DOWN",
  "elk.layered.spacing.nodeNodeBetweenLayers": "80",
  "elk.spacing.nodeNode": "60",
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.compaction.postCompaction.strategy": "LEFT",
  "elk.padding": "[top=40,left=20,right=20,bottom=20]",
};

/**
 * Overrides merged in by `applyElkLayout` when a graph has more than
 * `ELK_LARGE_GRAPH_THRESHOLD` nodes. On a 1,176-atom layer these cut ELK
 * from ~3.4 s to ~1.0 s: polyline routing (React Flow draws its own edges,
 * so ELK's orthogonal routes were discarded anyway), a single crossing-
 * minimisation pass, simple node placement and no post-compaction.
 * Crossing minimisation itself stays on so big layouts remain readable.
 */
export const ELK_LARGE_GRAPH_THRESHOLD = 250;
export const ELK_LARGE_GRAPH_OVERRIDES: Record<string, string> = {
  "elk.edgeRouting": "POLYLINE",
  "elk.layered.thoroughness": "1",
  "elk.layered.nodePlacement.strategy": "SIMPLE",
  "elk.layered.compaction.postCompaction.strategy": "NONE",
};

/**
 * Above this many nodes `applyElkLayout` skips ELK and packs the nodes into
 * rows (`gridLayout`). ELK's layered layout grows superlinearly with edges
 * (2,000 nodes / 4,000 edges took 6.8 s even with the overrides above), and
 * a Sugiyama drawing of hundreds of boxes is unreadable anyway. Packing is
 * a few ms at any size.
 */
export const ELK_GRID_THRESHOLD = 300;
const GRID_SPACING = 60;
const GRID_PADDING = 20;

/**
 * Deterministic shelf packing: tallest nodes first (ties keep input order),
 * rows filled left to right up to a width that makes the whole block about
 * 16:9. Positions are written in ELK's output shape so callers don't care
 * which path ran. Nested children are left untouched.
 */
export function gridLayout(input: ElkInput): ElkInput {
  const items = input.children.map((c, index) => ({
    c,
    index,
    w: c.width ?? NODE_WIDTH,
    h: c.height ?? NODE_HEIGHT,
  }));
  let area = 0;
  let maxW = 0;
  for (const it of items) {
    area += (it.w + GRID_SPACING) * (it.h + GRID_SPACING);
    if (it.w > maxW) maxW = it.w;
  }
  const rowWidth = Math.max(maxW, Math.sqrt(area * (16 / 9)));

  const order = [...items].sort((a, b) => b.h - a.h || a.index - b.index);
  const pos = new Map<string, { x: number; y: number }>();
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const it of order) {
    if (x > 0 && x + it.w > rowWidth) {
      x = 0;
      y += rowH + GRID_SPACING;
      rowH = 0;
    }
    pos.set(it.c.id, { x: GRID_PADDING + x, y: GRID_PADDING + y });
    x += it.w + GRID_SPACING;
    if (it.h > rowH) rowH = it.h;
  }
  return {
    ...input,
    children: input.children.map((c) => ({
      ...c,
      width: c.width ?? NODE_WIDTH,
      height: c.height ?? NODE_HEIGHT,
      ...pos.get(c.id),
    })),
  };
}

export function nodesToElkInput(
  nodes: Node[],
  edges: Edge[],
  dims: Map<string, { width: number; height: number }>,
  layoutOptionsOverride?: Record<string, string>,
): ElkInput {
  return {
    id: "root",
    layoutOptions: { ...ELK_DEFAULT_LAYOUT_OPTIONS, ...layoutOptionsOverride },
    children: nodes.map((n) => {
      const d = dims.get(n.id);
      return {
        id: n.id,
        width: d?.width ?? NODE_WIDTH,
        height: d?.height ?? NODE_HEIGHT,
      };
    }),
    edges: edges.map((e, i) => ({
      id: e.id ?? `e${i}`,
      sources: [String(e.source)],
      targets: [String(e.target)],
    })),
  };
}

export function mergeElkPositions<T extends Node>(
  nodes: T[],
  positioned: ElkInput,
): T[] {
  const positionedMap = new Map<
    string,
    { x: number; y: number; width?: number; height?: number }
  >();
  for (const c of positioned.children ?? []) {
    positionedMap.set(c.id, {
      x: c.x ?? 0,
      y: c.y ?? 0,
      width: c.width,
      height: c.height,
    });
  }
  return nodes.map((n) => {
    const merged = positionedMap.get(n.id);
    if (!merged) {
      return {
        ...n,
        position: n.position ?? { x: 0, y: 0 },
      };
    }
    // Propagate width/height for container nodes so a tick-driven
    // Stage 1 re-layout (Task 15) can resize the visible atom to match
    // the actual Stage 2 footprint. ELK echoes back the same width/height
    // we passed in for non-container nodes, so this is a no-op for them.
    return {
      ...n,
      position: { x: merged.x, y: merged.y },
      ...(merged.width != null ? { width: merged.width } : {}),
      ...(merged.height != null ? { height: merged.height } : {}),
    };
  });
}
