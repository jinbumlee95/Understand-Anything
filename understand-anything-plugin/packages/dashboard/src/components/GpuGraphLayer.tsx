import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore, useStoreApi } from "@xyflow/react";
import type { Edge, InternalNode, Node } from "@xyflow/react";
import { useDashboardStore, selectRelatedSet, selectSearchScores, selectTourSet } from "../store";
import type { DashboardStore } from "../store";
import { nodeTypeColor } from "./CustomNode";
import { LAYER_PALETTE } from "../utils/layerColors";
import { PORTAL_NODE_HEIGHT } from "../utils/layout";
import {
  GPU_MIN_NODES,
  LOD_ZOOM,
  buildScene,
  hitTest,
} from "../utils/gpu-scene";
import type { Overlay, Palette, RGBA, SceneEdge, SceneNode, SceneNodeKind } from "../utils/gpu-scene";
import { createGpuRenderer } from "../utils/gpu-renderer";
import type { GpuRenderer } from "../utils/gpu-renderer";

/** Size of a node React Flow hasn't measured yet (e.g. mounted while hidden). */
const FALLBACK_SIZE: Record<string, { w: number; h: number }> = {
  custom: { w: 240, h: 84 },
  portal: { w: 220, h: PORTAL_NODE_HEIGHT - 20 },
};

export interface GpuGraphApi {
  /** The node under a viewport point while the GPU layer is drawing, else null. */
  hitTest(clientX: number, clientY: number): { id: string; kind: SceneNodeKind } | null;
}

// ── Colour resolution ───────────────────────────────────────────────────

/**
 * Resolves any CSS colour expression (custom properties, color-mix, oklch)
 * to straight-alpha RGBA by letting the browser compute it, then rasterising
 * one pixel through a 2D canvas, which handles every colour space Chrome does.
 */
function makeColorResolver(host: HTMLElement) {
  const probe = document.createElement("span");
  probe.style.display = "none";
  host.appendChild(probe);
  const px = document.createElement("canvas");
  px.width = px.height = 1;
  const ctx = px.getContext("2d", { willReadFrequently: true });
  const cache = new Map<string, RGBA>();
  return {
    resolve(expr: string): RGBA {
      const hit = cache.get(expr);
      if (hit) return hit;
      probe.style.color = "";
      probe.style.color = expr;
      const computed = getComputedStyle(probe).color;
      let out: RGBA = [0.5, 0.5, 0.5, 1];
      if (ctx) {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "#000";
        ctx.fillStyle = computed;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        out = a === 0 ? [0, 0, 0, 0] : [r / 255, g / 255, b / 255, a / 255];
      }
      cache.set(expr, out);
      return out;
    },
    dispose() {
      probe.remove();
    },
  };
}

function makePalette(resolve: (expr: string) => RGBA): Palette {
  const layer = (i: number) => LAYER_PALETTE[((i % LAYER_PALETTE.length) + LAYER_PALETTE.length) % LAYER_PALETTE.length];
  return {
    card: resolve("var(--card)"),
    edge: resolve("var(--edge)"),
    edgeStrong: resolve("var(--edge-strong)"),
    highlight: resolve("var(--highlight)"),
    diffChanged: resolve("var(--diff-changed)"),
    diffAffected: resolve("var(--diff-affected)"),
    // Same tile look as `.ua-canvas[data-lod="low"] .ua-node` in index.css.
    nodeFill: (t) => resolve(`color-mix(in oklch, ${nodeTypeColor(t)} 45%, var(--card))`),
    nodeStroke: (t) => resolve(nodeTypeColor(t)),
    layerFill: (i) => resolve(layer(i).bg),
    layerStroke: (i) => resolve(layer(i).border),
  };
}

// ── Scene extraction from React Flow ────────────────────────────────────

function toSceneNode(n: InternalNode<Node>): SceneNode {
  const type = n.type ?? "default";
  const fb = FALLBACK_SIZE[type] ?? { w: 240, h: 84 };
  const w = n.measured?.width || n.width || fb.w;
  const h = n.measured?.height || n.height || fb.h;
  const { x, y } = n.internals.positionAbsolute;
  const data = n.data as Record<string, unknown>;
  const kind: SceneNodeKind =
    type === "container" ? "container" : type === "custom" ? "node" : type === "portal" ? "portal" : "other";
  return {
    id: n.id,
    kind,
    x,
    y,
    w,
    h,
    nodeType: typeof data.nodeType === "string" ? data.nodeType : undefined,
    colorIndex:
      typeof data.colorIndex === "number"
        ? data.colorIndex
        : typeof data.layerColorIndex === "number"
          ? data.layerColorIndex
          : undefined,
    childIds: Array.isArray(data.childIds) ? (data.childIds as string[]) : undefined,
  };
}

function toSceneEdge(e: Edge): SceneEdge {
  const sw = e.style?.strokeWidth;
  return {
    source: e.source,
    target: e.target,
    width: typeof sw === "number" ? sw : 1,
    portal: typeof e.className === "string" && e.className.includes("is-portal"),
  };
}

function readOverlay(s: DashboardStore): Overlay {
  return {
    selectedId: s.selectedNodeId,
    related: selectRelatedSet(s),
    search: selectSearchScores(s),
    tour: selectTourSet(s),
    diffMode: s.diffMode,
    changed: s.changedNodeIds,
    affected: s.affectedNodeIds,
  };
}

function overlayChanged(a: DashboardStore, b: DashboardStore): boolean {
  return (
    a.selectedNodeId !== b.selectedNodeId ||
    a.neighborsById !== b.neighborsById ||
    a.searchResults !== b.searchResults ||
    a.tourHighlightedNodeIds !== b.tourHighlightedNodeIds ||
    a.diffMode !== b.diffMode ||
    a.changedNodeIds !== b.changedNodeIds ||
    a.affectedNodeIds !== b.affectedNodeIds
  );
}

// ── Component ───────────────────────────────────────────────────────────

/**
 * WebGL replacement for React Flow's node and edge layers while zoomed out
 * on a big graph. Must be rendered inside <ReactFlow>.
 *
 * When `enabled`, zoom is below LOD_ZOOM and there are at least
 * GPU_MIN_NODES nodes, it sets `data-gpu="on"` on `target` (CSS then takes
 * the DOM nodes and edges out of rendering with `display: none`; React Flow
 * ignores the zero sizes that produces, so measurements survive) and draws
 * the same tiles and bezier edges on a canvas under the viewport. Pan and
 * zoom only update uniforms. Selection, search, tour and diff state re-fill
 * the instance buffers without any React render. Zooming back in hands the
 * picture back to the DOM, where text is readable.
 *
 * Without WebGL2 it never turns on and the DOM keeps rendering everything.
 */
export function GpuGraphLayer({
  target,
  enabled,
  theme,
  apiRef,
  edges,
  onActiveChange,
}: {
  target: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  /** Resolved theme; a change re-reads the colour tokens. */
  theme: string;
  apiRef: React.RefObject<GpuGraphApi | null>;
  /** All edges of the view. GraphView keeps them out of React Flow while
   * the GPU draws, so that each pan frame doesn't recompute every edge. */
  edges: Edge[];
  /** Told when the GPU takes over drawing, or hands it back to the DOM. */
  onActiveChange?: (active: boolean) => void;
}) {
  const store = useStoreApi();
  const low = useStore((s) => s.transform[2] < LOD_ZOOM);
  const nodes = useStore((s) => s.nodes);
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const domNode = useStore((s) => s.domNode);
  const [failed, setFailed] = useState(false);
  const active = enabled && low && nodes.length >= GPU_MIN_NODES && !failed;

  const rendererHost = useMemo(
    () => (domNode?.querySelector(".react-flow__renderer") as HTMLElement | null) ?? null,
    [domNode],
  );

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<GpuRenderer | null>(null);
  const orderedRef = useRef<SceneNode[]>([]);
  const frameRef = useRef(0);

  const draw = useCallback(() => {
    const r = rendererRef.current;
    if (!r) return;
    const { transform, width, height } = store.getState();
    r.draw({
      tx: transform[0],
      ty: transform[1],
      zoom: transform[2],
      width,
      height,
      dpr: window.devicePixelRatio || 1,
    });
  }, [store]);

  const scheduleDraw = useCallback(() => {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      draw();
    });
  }, [draw]);

  // Renderer lifetime follows the canvas, which stays mounted while enabled
  // so crossing the zoom threshold doesn't recreate the GL context.
  const showCanvas = enabled && rendererHost !== null && !failed;
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!showCanvas || !canvas) return;
    const r = createGpuRenderer(canvas);
    if (!r) {
      setFailed(true);
      return;
    }
    rendererRef.current = r;
    const onLost = (e: Event) => {
      e.preventDefault();
      rendererRef.current = null;
      setFailed(true);
    };
    canvas.addEventListener("webglcontextlost", onLost);
    return () => {
      canvas.removeEventListener("webglcontextlost", onLost);
      r.dispose();
      rendererRef.current = null;
    };
  }, [showCanvas]);

  // Palette per theme (and per mount of the canvas wrapper).
  const palette = useMemo(() => {
    if (!active || !target.current) return null;
    // Lookups are cached per expression; the probe lives until the theme changes.
    const resolver = makeColorResolver(target.current);
    return { p: makePalette(resolver.resolve), resolver };
    // `theme` is a dependency on purpose: the tokens change with it.
  }, [active, theme, target]);
  useEffect(() => () => palette?.resolver.dispose(), [palette]);

  // Build buffers: on graph geometry, palette, and overlay changes.
  const rebuild = useCallback(() => {
    const r = rendererRef.current;
    if (!r || !palette) return;
    const { nodeLookup } = store.getState();
    const sceneNodes: SceneNode[] = [];
    for (const n of nodeLookup.values()) {
      if (n.hidden) continue;
      sceneNodes.push(toSceneNode(n));
    }
    const scene = buildScene(
      sceneNodes,
      edgesRef.current.filter((e) => !e.hidden).map(toSceneEdge),
      palette.p,
      readOverlay(useDashboardStore.getState()),
    );
    orderedRef.current = scene.ordered;
    r.setScene(scene.rects, scene.containerCount, scene.segments);
    scheduleDraw();
  }, [palette, store, scheduleDraw]);

  useLayoutEffect(() => {
    if (!active) return;
    rebuild();
  }, [active, nodes, edges, rebuild]);

  useEffect(() => {
    if (!active) return;
    return useDashboardStore.subscribe((s, prev) => {
      if (overlayChanged(s, prev)) rebuild();
    });
  }, [active, rebuild]);

  // Redraw on pan / zoom / resize.
  useEffect(() => {
    if (!active) return;
    let prev = store.getState();
    const unsub = store.subscribe((s) => {
      if (s.transform !== prev.transform || s.width !== prev.width || s.height !== prev.height) {
        scheduleDraw();
      }
      prev = s;
    });
    return () => {
      unsub();
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    };
  }, [active, store, scheduleDraw]);

  // Hand rendering over: draw first, then hide the DOM layers, in one frame.
  useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    const on = active && !!rendererRef.current;
    if (on) {
      draw();
      el.dataset.gpu = "on";
    } else {
      delete el.dataset.gpu;
    }
    onActiveChange?.(on);
    return () => {
      delete el.dataset.gpu;
    };
  }, [active, target, draw, onActiveChange]);

  useEffect(() => {
    apiRef.current = {
      hitTest(clientX, clientY) {
        if (!active || !rendererRef.current) return null;
        const { transform, domNode: root } = store.getState();
        const rect = root?.getBoundingClientRect();
        if (!rect) return null;
        const x = (clientX - rect.left - transform[0]) / transform[2];
        const y = (clientY - rect.top - transform[1]) / transform[2];
        const hit = hitTest(orderedRef.current, x, y);
        return hit ? { id: hit.id, kind: hit.kind } : null;
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [active, apiRef, store]);

  if (!showCanvas || !rendererHost) return null;
  return createPortal(
    <canvas
      ref={canvasRef}
      className="ua-gpu-layer"
      aria-hidden="true"
      style={{ display: active ? "block" : "none" }}
    />,
    rendererHost,
  );
}
