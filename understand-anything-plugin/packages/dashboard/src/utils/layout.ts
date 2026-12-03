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

// ---------------------------------------------------------------------------
// Declared handles
// ---------------------------------------------------------------------------

/** Rendered size of the `!size-1.5` handles on layer-detail nodes. */
const HANDLE_SIZE = 6;

/**
 * Tell React Flow each sized node's measurements and top-target /
 * bottom-source handles before it has measured the DOM.
 *
 * Layout gives these nodes a fixed width/height, so the DOM size is known.
 * Without declaring it, React Flow learns it only by measuring the
 * rendered node, and two things depend on that:
 *   - viewport culling (`onlyRenderVisibleElements`) force-renders every
 *     node without handle bounds. While the GPU layer draws, the DOM nodes
 *     are display:none and never measured, so culling silently turned off
 *     and all of a big layer stayed mounted;
 *   - fitView only fits measured nodes, and with culling working,
 *     off-screen nodes are never mounted to be measured.
 * A real measurement replaces both as soon as the node renders.
 */
export function withDeclaredHandles<T extends Node>(nodes: T[]): T[] {
  return nodes.map((n) => {
    const w = n.width;
    const h = n.height;
    if (n.handles || w == null || h == null) return n;
    const x = w / 2 - HANDLE_SIZE / 2;
    return {
      ...n,
      measured: n.measured ?? { width: w, height: h },
      handles: [
        { type: "target", position: "top", x, y: -HANDLE_SIZE / 2, width: HANDLE_SIZE, height: HANDLE_SIZE },
        { type: "source", position: "bottom", x, y: h - HANDLE_SIZE / 2, width: HANDLE_SIZE, height: HANDLE_SIZE },
      ],
    } as T;
  });
}
