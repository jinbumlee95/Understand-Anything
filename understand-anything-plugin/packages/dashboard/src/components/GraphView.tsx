import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  useStore,
  useStoreApi,
  useNodes,
  useNodesState,
  useEdgesState,
  useReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
} from "@xyflow/react";
import type { Edge, Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import CustomNode from "./CustomNode";
import LayerClusterNode from "./LayerClusterNode";
import PortalNode from "./PortalNode";
import ContainerNode from "./ContainerNode";
import {
  CANVAS_LOD_MIN_NODES,
  CANVAS_LOD_ZOOM,
  LowZoomCanvas,
  buildCanvasGeometry,
  hitTest,
} from "./LowZoomCanvas";
import type { ContainerNodeData } from "./ContainerNode";
import Breadcrumb from "./Breadcrumb";
import { useDashboardStore } from "../store";
import type {
  GraphEdge,
  GraphNode,
} from "@understand-anything/core/types";
import { useTheme } from "../themes/index.ts";
import { Button } from "@/components/ui/button";
import { Loader2, X } from "lucide-react";
import {
  NODE_WIDTH,
  NODE_HEIGHT,
  ELK_DEFAULT_LAYOUT_OPTIONS,
  mergeElkPositions,
  ELK_GRID_THRESHOLD,
} from "../utils/layout";
import { applyElkLayout } from "../utils/elk-layout";
import type { ElkChild, ElkEdge, ElkInput } from "../utils/elk-layout";
import type { DerivedContainer } from "../utils/containers";
import {
  buildCustomFlowNode,
  buildLayerTopology,
  buildOverviewElements,
  layerStage1ElkInput,
  stage1ContainerSize,
  summarizeOverview,
} from "../utils/layerTopology";

/** How many nodes the initial fit of a grid-packed layer frames. */
const LARGE_LAYER_FIT_NODES = 120;

const NO_EDGES: Edge[] = [];
const NO_NODES: Node[] = [];

interface FlowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Flow-space window around the viewport (10% margin each side), replaced
 * only when the viewport leaves it or zooms far into it, so panning inside
 * it re-renders nothing. Subscribes to the React Flow store directly: a
 * `useStore` on the transform would re-render the caller every frame.
 */
function useCullWindow(enabled: boolean): FlowRect | null {
  const store = useStoreApi();
  const [win, setWin] = useState<FlowRect | null>(null);
  useEffect(() => {
    if (!enabled) {
      setWin(null);
      return;
    }
    const check = () => {
      const {
        transform: [tx, ty, zoom],
        width,
        height,
      } = store.getState();
      if (width === 0 || height === 0) return;
      const vw = width / zoom;
      const vh = height / zoom;
      const vx = -tx / zoom;
      const vy = -ty / zoom;
      setWin((prev) => {
        if (
          prev &&
          vx >= prev.x &&
          vy >= prev.y &&
          vx + vw <= prev.x + prev.width &&
          vy + vh <= prev.y + prev.height &&
          vw * vh * 9 >= prev.width * prev.height
        ) {
          return prev;
        }
        return { x: vx - vw / 10, y: vy - vh / 10, width: vw * 1.2, height: vh * 1.2 };
      });
    };
    check();
    return store.subscribe(check);
  }, [enabled, store]);
  return win;
}

/** Bounding box of top-level nodes from their layout position and size. */
function layoutBounds(nodes: Node[]): { x: number; y: number; width: number; height: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const w = n.width ?? n.measured?.width ?? NODE_WIDTH;
    const h = n.height ?? n.measured?.height ?? NODE_HEIGHT;
    minX = Math.min(minX, n.position.x);
    minY = Math.min(minY, n.position.y);
    maxX = Math.max(maxX, n.position.x + w);
    maxY = Math.max(maxY, n.position.y + h);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 1, height: 1 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Containers auto-expanded per zoom-in step (only those on screen). */
const AUTO_EXPAND_MAX = 8;

/** Past this many nodes the minimap costs more than it helps. */
const MINIMAP_MAX_NODES = 600;

const nodeTypes = {
  custom: CustomNode,
  "layer-cluster": LayerClusterNode,
  portal: PortalNode,
  container: ContainerNode,
};

export { STRUCTURAL_VISIBLE_TYPES } from "../utils/layerTopology";

// ── Helper components that must live inside <ReactFlow> ────────────────

/**
 * Pans/zooms to tour-highlighted nodes. Highlighted nodes are usually
 * children of collapsed containers — auto-expand fires synchronously on
 * the same `tourHighlightedNodeIds` change, but their child entries don't
 * appear in React Flow's node list until Stage 2 layout writes the
 * `containerLayoutCache` (async ELK call, hundreds of ms on big layers).
 *
 * We subscribe to React Flow's reactive node list via `useNodes()` so the
 * effect re-runs every time the node set actually changes (Stage 1, Stage
 * 2, expand/collapse). When every highlighted id is present we fit; until
 * then we wait. A 2s fallback timer covers the case where a highlighted
 * id is filtered out and never materialises.
 */
function TourFitView() {
  const tourHighlightedNodeIds = useDashboardStore((s) => s.tourHighlightedNodeIds);
  const setTourFitPending = useDashboardStore((s) => s.setTourFitPending);
  const { fitView, getInternalNode } = useReactFlow();
  // Subscribe to React Flow's user-node array so this effect re-fires when
  // the node set changes (e.g. Stage 2 finally lands the highlighted ids
  // after the per-step RAF window already gave up). The RAF poll inside
  // covers the common fast path; the `nodes` dep covers slow Stage 2.
  const nodes = useNodes();
  const fittedKeyRef = useRef<string>("");
  const fallbackKeyRef = useRef<string>("");

  useEffect(() => {
    const targetKey = tourHighlightedNodeIds.join("\n");
    if (targetKey === "") {
      fittedKeyRef.current = "";
      fallbackKeyRef.current = "";
      setTourFitPending(false);
      return;
    }
    if (targetKey === fittedKeyRef.current) return;

    // Poll React Flow's internal lookup directly — `useNodes()` reflects
    // user-supplied nodes and may not fire on measure completion. Once
    // every highlighted id has measured dimensions, `fitView({ nodes })`
    // handles the child→absolute coordinate transform itself, which is
    // more reliable than recomputing bbox manually.
    const MAX_FRAMES = 240; // ~4s at 60fps
    let frame = 0;
    let cancelled = false;
    let rafId = 0;
    // After we've already shown the fallback for this step, suppress the
    // "Locating tour highlight…" overlay on subsequent re-fires (each
    // `nodes` change re-enters the effect, but the user has already given
    // up waiting). The retry still runs silently in case Stage 2 lands.
    if (fallbackKeyRef.current !== targetKey) setTourFitPending(true);

    const tick = () => {
      if (cancelled) return;
      let ready = true;
      for (const id of tourHighlightedNodeIds) {
        const internal = getInternalNode(id);
        if (!internal || !internal.measured?.width || !internal.measured?.height) {
          ready = false;
          break;
        }
      }
      if (ready) {
        fitView({
          nodes: tourHighlightedNodeIds.map((id) => ({ id })),
          duration: 500,
          padding: 0.3,
          maxZoom: 1.2,
          minZoom: 0.4,
        });
        fittedKeyRef.current = targetKey;
        fallbackKeyRef.current = "";
        setTourFitPending(false);
        return;
      }
      if (++frame < MAX_FRAMES) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      // Highlights still not ready after the poll window. Pan into the
      // layer so the user isn't stranded, but DON'T set fittedKeyRef —
      // if Stage 2 lands later, a `nodes` change will re-fire this effect
      // and we'll get another shot at the proper highlight fit.
      // `fallbackKeyRef` prevents the fallback fitView from re-firing on
      // every subsequent nodes update for the same step.
      if (fallbackKeyRef.current !== targetKey) {
        fitView({ duration: 500, padding: 0.3, includeHiddenNodes: true });
        fallbackKeyRef.current = targetKey;
      }
      setTourFitPending(false);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [tourHighlightedNodeIds, nodes, fitView, getInternalNode, setTourFitPending]);

  return null;
}

/**
 * Below this zoom, node text is unreadable; `data-lod="low"` on the canvas
 * hides node internals in CSS (visibility only, so measured sizes don't
 * change) which makes panning a zoomed-out 1k-node layer much cheaper.
 */
const LOD_ZOOM = 0.4;

/**
 * Flips `data-lod` on the canvas wrapper when zoom crosses LOD_ZOOM. Writes
 * the attribute directly so crossing the threshold costs zero React renders.
 */
export function ZoomLod({ target }: { target: React.RefObject<HTMLDivElement | null> }) {
  const low = useStore((s) => s.transform[2] < LOD_ZOOM);
  useEffect(() => {
    if (target.current) target.current.dataset.lod = low ? "low" : "high";
  }, [low, target]);
  return null;
}

/**
 * Mirrors selection / diff state onto the canvas wrapper's data attributes
 * (consumed by CSS) without re-rendering the graph component.
 */
export function CanvasFlags({
  target,
  enabled = true,
}: {
  target: React.RefObject<HTMLDivElement | null>;
  enabled?: boolean;
}) {
  const dim = useDashboardStore((s) => enabled && s.selectedNodeId !== null);
  const diff = useDashboardStore((s) => enabled && s.diffMode && s.changedNodeIds.size > 0);
  useEffect(() => {
    const el = target.current;
    if (!el) return;
    if (dim) el.dataset.dim = "true";
    else delete el.dataset.dim;
    if (diff) el.dataset.diff = "true";
    else delete el.dataset.diff;
  }, [dim, diff, target]);
  return null;
}

/**
 * Highlights edges touching the selected node through a tiny generated
 * stylesheet keyed on React Flow's `data-id`, so selecting a node never
 * rewrites the edge array (thousands of edges on a big layer).
 */
export function RelatedEdgeStyles({ edges, activeId }: { edges: Edge[]; activeId?: string | null }) {
  const selectedNodeId = useDashboardStore((s) => s.selectedNodeId);
  const id = activeId !== undefined ? activeId : selectedNodeId;
  const css = useMemo(() => {
    if (!id) return "";
    const sel: string[] = [];
    for (const e of edges) {
      if (e.source === id || e.target === id) sel.push(`.react-flow__edge[data-id="${CSS.escape(e.id)}"]`);
    }
    if (sel.length === 0) return "";
    const list = sel.join(",");
    return `${list}{opacity:1!important}${sel
      .map((s) => `${s} .react-flow__edge-path`)
      .join(",")}{stroke:var(--edge-strong);stroke-width:2px;stroke-dasharray:5;animation:dashdraw .5s linear infinite}`;
  }, [edges, id]);
  return css ? <style>{css}</style> : null;
}

/**
 * Set by a click on the canvas so the selection that follows doesn't
 * trigger a zoom: the node is already on screen.
 */
let suppressNextSelectionFit = false;

/** Centers the graph on the selected node (e.g. from search). */
function SelectedNodeFitView() {
  const selectedNodeId = useDashboardStore((s) => s.selectedNodeId);
  const { fitView } = useReactFlow();
  const prevRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedNodeId && selectedNodeId !== prevRef.current && suppressNextSelectionFit) {
      suppressNextSelectionFit = false;
      prevRef.current = selectedNodeId;
      return;
    }
    suppressNextSelectionFit = false;
    if (selectedNodeId && selectedNodeId !== prevRef.current) {
      // Delay slightly so this runs after any layer-level fitView triggered
      // by navigateToNodeInLayer (which also changes activeLayerId).
      const timer = setTimeout(() => {
        fitView({
          nodes: [{ id: selectedNodeId }],
          includeHiddenNodes: true,
          duration: 500,
          padding: 0.3,
          maxZoom: 1.2,
          minZoom: 0.01,
        });
      }, 100);
      prevRef.current = selectedNodeId;
      return () => clearTimeout(timer);
    }
    prevRef.current = selectedNodeId;
  }, [selectedNodeId, fitView]);

  return null;
}

// ── Overview level: layers as cluster nodes ────────────────────────────

function useOverviewGraph() {
  const graph = useDashboardStore((s) => s.graph);
  const nodesById = useDashboardStore((s) => s.nodesById);
  const manifest = useDashboardStore((s) => s.graphManifest);

  // Build cluster nodes / flow edges / dims synchronously; only the layout
  // call itself is async, so we memo the structural pieces and run ELK in an
  // effect.
  const built = useMemo(() => {
    // Until the full graph arrives the overview is drawn from the manifest
    // (same summary shape, so the ELK input and its layout key match).
    const summary = graph ? summarizeOverview(graph, nodesById) : manifest?.overview;
    return summary ? buildOverviewElements(summary) : null;
  }, [graph, nodesById, manifest]);

  const [overview, setOverview] = useState<{ nodes: Node[]; edges: Edge[] }>({
    nodes: [],
    edges: [],
  });
  const [layoutStatus, setLayoutStatus] = useState<"computing" | "ready">("ready");

  useEffect(() => {
    if (!built) {
      setOverview({ nodes: [], edges: [] });
      setLayoutStatus("ready");
      return;
    }
    let cancelled = false;
    const { clusterNodes, flowEdges, elkInput } = built;
    const baseNodes = clusterNodes as unknown as Node[];
    setLayoutStatus("computing");
    applyElkLayout(elkInput, { strict: import.meta.env.DEV })
      .then(({ positioned, issues }) => {
        if (cancelled) return;
        if (issues.length > 0) {
          // Funnel into store so WarningBanner surfaces them. getState()
          // avoids re-creating the closure on every layoutIssues change.
          useDashboardStore.getState().appendLayoutIssues(issues);
        }
        const positionedNodes = mergeElkPositions(baseNodes, positioned);
        setOverview({ nodes: positionedNodes, edges: flowEdges });
        setLayoutStatus("ready");
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[overview ELK] layout failed:", err);
        setLayoutStatus("ready");
      });
    return () => {
      cancelled = true;
    };
  }, [built]);

  return { ...overview, layoutStatus };
}

// ── Layer detail level: topology (ELK Stage 1) + visual overlay ─────────

interface LayerDetailTopology {
  nodes: Node[];
  edges: Edge[];
  portalEdges: Edge[];
  filteredNodes: GraphNode[];
  containers: DerivedContainer[];
  nodeToContainer: Map<string, string>;
  intraContainer: GraphEdge[];
  edgesByAtomPair: Map<string, GraphEdge[]>;
}

const EMPTY_TOPOLOGY: LayerDetailTopology = {
  nodes: [],
  edges: [],
  portalEdges: [],
  filteredNodes: [],
  containers: [],
  nodeToContainer: new Map(),
  intraContainer: [],
  edgesByAtomPair: new Map(),
};

/**
 * Topology hook: derives containers, aggregates inter-container edges, then
 * runs Stage 1 ELK on container atoms (no children rendered yet — Task 12
 * lazy-expands them). Only recomputes when the graph structure, active
 * layer, persona, diff state, focus, or filters change. Does NOT depend on
 * selectedNodeId, searchResults, tourHighlightedNodeIds, or
 * expandedContainers (Stage 2 concern).
 */
function useLayerDetailTopology(): LayerDetailTopology & {
  layoutStatus: "computing" | "ready";
} {
  const graph = useDashboardStore((s) => s.graph);
  const nodesById = useDashboardStore((s) => s.nodesById);
  const activeLayerId = useDashboardStore((s) => s.activeLayerId);
  const persona = useDashboardStore((s) => s.persona);
  const focusNodeId = useDashboardStore((s) => s.focusNodeId);
  const nodeTypeFilters = useDashboardStore((s) => s.nodeTypeFilters);
  const detailLevel = useDashboardStore((s) => s.detailLevel);
  const showFunctionsInClassView = useDashboardStore((s) => s.showFunctionsInClassView);

  // Stable across renders so ContainerNode's memo() actually short-circuits.
  // Reading toggleContainer via getState() avoids subscribing this hook to
  // expandedContainers — Stage 1 must not relayout on expand.
  const handleContainerToggle = useCallback(
    (id: string) => useDashboardStore.getState().toggleContainer(id),
    [],
  );

  // ── Structural build (synchronous): filtering + containers + nodes/edges
  // pre-layout. Re-runs whenever the inputs that drive container derivation
  // change. The only async piece is the ELK call below.
  const built = useMemo(() => {
    if (!graph || !activeLayerId) return null;
    return buildLayerTopology(
      graph,
      nodesById,
      activeLayerId,
      { persona, focusNodeId, nodeTypeFilters, detailLevel, showFunctionsInClassView },
      useDashboardStore.getState().containerSizeMemory,
      handleContainerToggle,
    );
  }, [
    graph,
    nodesById,
    activeLayerId,
    persona,
    focusNodeId,
    nodeTypeFilters,
    detailLevel,
    showFunctionsInClassView,
    handleContainerToggle,
  ]);

  // ── Async ELK Stage 1 layout ────────────────────────────────────────────
  // `stage1Tick` is bumped by the Stage 2 effect when an actual container
  // size deviates >20% from the Stage 1 estimate — it forces this effect
  // to re-run with the now-cached actual size in containerSizeMemory so
  // surrounding atoms reflow into the correct positions.
  const stage1Tick = useDashboardStore((s) => s.stage1Tick);
  const [topology, setTopology] = useState<LayerDetailTopology>(EMPTY_TOPOLOGY);
  const [layoutStatus, setLayoutStatus] = useState<"computing" | "ready">("ready");

  useEffect(() => {
    if (!built) {
      setTopology(EMPTY_TOPOLOGY);
      setLayoutStatus("ready");
      return;
    }
    let cancelled = false;
    const {
      containers,
      nodeToContainer,
      intraContainer,
      filteredGraphNodes,
      containerFlowNodes,
      ungroupedFlowNodes,
      aggEdges,
      portalNodes,
      portalEdges,
      edgesByAtomPair,
    } = built;

    // Read containerSizeMemory at effect-run time so that a Stage 2-driven
    // re-layout (via `stage1Tick`) picks up the freshly measured actual
    // size and routes around the now-correctly-sized atom. The structural
    // memo intentionally does NOT depend on `stage1Tick`.
    const elkInput = layerStage1ElkInput(
      built,
      useDashboardStore.getState().containerSizeMemory,
    );

    setLayoutStatus("computing");
    applyElkLayout(elkInput, { strict: import.meta.env.DEV })
      .then(({ positioned, issues }) => {
        if (cancelled) return;
        if (issues.length > 0) {
          // Funnel into store so WarningBanner surfaces them.
          useDashboardStore.getState().appendLayoutIssues(issues);
        }
        const allBaseNodes: Node[] = [
          ...(containerFlowNodes as unknown as Node[]),
          ...(ungroupedFlowNodes as unknown as Node[]),
          ...(portalNodes as unknown as Node[]),
        ];
        const positionedNodes = mergeElkPositions(allBaseNodes, positioned);
        setTopology({
          nodes: positionedNodes,
          edges: aggEdges,
          portalEdges,
          filteredNodes: filteredGraphNodes,
          containers,
          nodeToContainer,
          intraContainer,
          edgesByAtomPair,
        });
        setLayoutStatus("ready");
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[layer-detail Stage 1 ELK] layout failed:", err);
        setLayoutStatus("ready");
      });

    return () => {
      cancelled = true;
    };
  }, [built, stage1Tick]);

  // ── Stage 2: lazy per-container layout on expand ───────────────────────
  // Watches expandedContainers and computes ELK on each newly-expanded
  // container's children (without a cache entry). Critically does NOT
  // depend on `built` — expanding a container must not trigger Stage 1
  // relayout of the surrounding atoms.
  const expandedContainers = useDashboardStore((s) => s.expandedContainers);
  const containerLayoutCache = useDashboardStore((s) => s.containerLayoutCache);
  const setContainerLayout = useDashboardStore((s) => s.setContainerLayout);
  const bumpStage1Tick = useDashboardStore((s) => s.bumpStage1Tick);

  const stage2Containers = topology.containers;
  const stage2Intra = topology.intraContainer;

  useEffect(() => {
    if (stage2Containers.length === 0) return;
    const toCompute = [...expandedContainers].filter(
      (id) => !containerLayoutCache.has(id),
    );
    if (toCompute.length === 0) return;

    let cancelled = false;
    // Capture sizeMemory BEFORE any setContainerLayout writes so the
    // deviation check below compares against the size Stage 1 actually
    // used. (setContainerLayout overwrites containerSizeMemory with the
    // new actualSize.)
    const sizeMemoryBefore = useDashboardStore.getState().containerSizeMemory;
    Promise.all(
      toCompute.map(async (containerId) => {
        const c = stage2Containers.find((cc) => cc.id === containerId);
        if (!c) return null;
        const childIds = new Set(c.nodeIds);
        const childEdges = stage2Intra.filter(
          (e) => childIds.has(e.source) && childIds.has(e.target),
        );
        const stage2Children: ElkChild[] = c.nodeIds.map((id) => ({
          id,
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
        }));
        const stage2Edges: ElkEdge[] = childEdges.map((e, i) => ({
          id: `${containerId}-e${i}`,
          sources: [e.source],
          targets: [e.target],
        }));
        const stage2Input: ElkInput = {
          id: containerId,
          layoutOptions: ELK_DEFAULT_LAYOUT_OPTIONS,
          children: stage2Children,
          edges: stage2Edges,
        };
        try {
          const { positioned, issues } = await applyElkLayout(stage2Input, {
            strict: import.meta.env.DEV,
          });
          if (issues.length > 0) {
            // Funnel into store so WarningBanner surfaces them.
            useDashboardStore.getState().appendLayoutIssues(issues);
          }
          const childPositions = new Map<string, { x: number; y: number }>();
          let maxX = 0;
          let maxY = 0;
          for (const ch of positioned.children ?? []) {
            const x = ch.x ?? 0;
            const y = ch.y ?? 0;
            const w = ch.width ?? NODE_WIDTH;
            const h = ch.height ?? NODE_HEIGHT;
            childPositions.set(ch.id, { x, y });
            if (x + w > maxX) maxX = x + w;
            if (y + h > maxY) maxY = y + h;
          }
          // Pad for container chrome (header + border)
          const actualSize = { width: maxX + 40, height: maxY + 60 };

          // Compare against the size Stage 1 actually routed with.
          const stage1 = stage1ContainerSize(c.nodeIds.length, sizeMemoryBefore.get(containerId));
          const dw = Math.abs(actualSize.width - stage1.width) / stage1.width;
          const dh = Math.abs(actualSize.height - stage1.height) / stage1.height;
          const deviated = dw > 0.2 || dh > 0.2;
          return { containerId, childPositions, actualSize, deviated };
        } catch (err) {
          console.error(`[Stage 2 ${containerId}] layout failed:`, err);
          return null;
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      let anyDeviated = false;
      for (const r of results) {
        if (!r) continue;
        setContainerLayout(r.containerId, r.childPositions, r.actualSize);
        if (r.deviated) anyDeviated = true;
      }
      // Only bump if at least one container's actual size differed >20%
      // from its Stage 1 estimate. Bumping unconditionally would loop:
      // Stage 1 → Stage 2 → bump → Stage 1 → ... With the >20% gate,
      // after the re-layout containerSizeMemory holds the actual size, so
      // the next Stage 2 sees a 0% deviation and the loop terminates.
      if (anyDeviated) bumpStage1Tick();
    });

    return () => {
      cancelled = true;
    };
  }, [
    expandedContainers,
    stage2Containers,
    stage2Intra,
    containerLayoutCache,
    setContainerLayout,
    bumpStage1Tick,
  ]);

  return { ...topology, layoutStatus };
}

/**
 * Visual overlay: cheap O(n) pass that applies selection, search, and tour
 * state onto already-positioned nodes. Avoids triggering ELK relayout.
 *
 * Container atoms whose children are focused or selected light up via
 * `isFocusedViaChild` — neighbor sets are mapped through `nodeToContainer`
 * so collapsed containers still show the relationship.
 *
 * Also folds in Stage 2 outputs:
 *   - Expanded children are emitted as React Flow children (`parentId` +
 *     `extent: "parent"`) using cached positions from `containerLayoutCache`.
 *   - Aggregated edges incident to an expanded container are replaced with
 *     the underlying file→file edges from `topo.filteredEdges`.
 */
function useLayerDetailGraph() {
  const expandedContainers = useDashboardStore((s) => s.expandedContainers);
  const containerLayoutCache = useDashboardStore((s) => s.containerLayoutCache);

  const topo = useLayerDetailTopology();

  // Build expanded child nodes from the layout cache for any expanded
  // container whose layout has been computed. Collapsed containers
  // contribute zero children (gating on `expandedContainers`).
  const expandedChildNodes = useMemo<Node[]>(() => {
    if (expandedContainers.size === 0) return [];
    const out: Node[] = [];
    const nodeById = new Map(topo.filteredNodes.map((n) => [n.id, n]));
    for (const containerId of expandedContainers) {
      const cache = containerLayoutCache.get(containerId);
      const container = topo.containers.find((c) => c.id === containerId);
      if (!cache || !container) continue;
      for (const childId of container.nodeIds) {
        const node = nodeById.get(childId);
        const pos = cache.childPositions.get(childId);
        if (!node || !pos) continue;
        const base = buildCustomFlowNode(node);
        out.push({
          ...base,
          parentId: containerId,
          extent: "parent",
          position: pos,
        } as Node);
      }
    }
    return out;
  }, [
    expandedContainers,
    containerLayoutCache,
    topo.containers,
    topo.filteredNodes,
  ]);

  // Only `isExpanded` is baked into container data. Search hits, diff and
  // selection emphasis are read by ContainerNode from the store, and file
  // nodes read their own state, so selection/search never rebuild this
  // array or touch React Flow's node store.
  const nodes = useMemo(() => {
    const combined: Node[] =
      expandedChildNodes.length > 0 ? [...topo.nodes, ...expandedChildNodes] : topo.nodes;
    return combined.map((node) => {
      if (node.type !== "container") return node;
      const data = node.data as ContainerNodeData;
      const isExpanded = expandedContainers.has(String(node.id));
      return data.isExpanded === isExpanded ? node : { ...node, data: { ...data, isExpanded } };
    });
  }, [topo.nodes, expandedChildNodes, expandedContainers]);

  // Replace aggregated edges incident to an expanded container with the
  // underlying file→file edges from filteredEdges. Aggregated edges where
  // neither endpoint is expanded pass through unchanged. Also surface
  // intra-container edges for each expanded container — these are stored
  // separately on topo.intraContainer (Stage 1 doesn't render them since
  // the children aren't visible there).
  //
  // Important: when only one side of an aggregated edge is expanded, the
  // collapsed side MUST keep its container-atom id as the endpoint —
  // otherwise React Flow would receive edges referencing file ids that
  // aren't rendered (the collapsed container's children don't exist as
  // nodes), and the edges would silently disappear. Multiple file→file
  // edges that collapse to the same (collapsed-atom → expanded-file)
  // pair are deduped.
  const expandedEdges = useMemo<Edge[]>(() => {
    if (expandedContainers.size === 0) return topo.edges;

    const out: Edge[] = [];
    const seen = new Set<string>();
    for (const e of topo.edges) {
      const srcAtom = String(e.source);
      const tgtAtom = String(e.target);
      const srcExpanded = expandedContainers.has(srcAtom);
      const tgtExpanded = expandedContainers.has(tgtAtom);
      if (!srcExpanded && !tgtExpanded) {
        out.push(e);
        continue;
      }
      const matching = topo.edgesByAtomPair.get(`${srcAtom}|${tgtAtom}`) ?? [];
      for (const m of matching) {
        const realSrc = srcExpanded ? m.source : srcAtom;
        const realTgt = tgtExpanded ? m.target : tgtAtom;
        const key = `${realSrc}|${realTgt}|${m.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // No label: per-edge SVG labels are measured with getBBox and were
        // the biggest cost when panning a fully expanded layer. The edge
        // type is listed in NodeInfo instead.
        out.push({ id: `inflated-${key}`, source: realSrc, target: realTgt });
      }
    }
    // Add intra-container edges for each expanded container so the user
    // can see the wiring between sibling files inside an expanded folder.
    for (const e of topo.intraContainer) {
      const cid = topo.nodeToContainer.get(e.source);
      if (!cid || !expandedContainers.has(cid)) continue;
      const key = `intra|${e.source}|${e.target}|${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: key, source: e.source, target: e.target });
    }
    return out;
  }, [
    topo.edges,
    topo.edgesByAtomPair,
    topo.intraContainer,
    topo.nodeToContainer,
    expandedContainers,
  ]);

  // Stage 1 / inflated edges, plus portal edges (Stage 1 sources them off
  // container atoms — re-sourcing on expand is deferred). Selection
  // emphasis is applied by <RelatedEdgeStyles>, not by rewriting edges.
  const edges = useMemo(
    () => (topo.portalEdges.length > 0 ? [...expandedEdges, ...topo.portalEdges] : expandedEdges),
    [expandedEdges, topo.portalEdges],
  );

  // Expose container topology so the parent component can wire auto-expand
  // triggers (focus, tour, zoom) without having to re-derive containers.
  const containerIds = useMemo(
    () => topo.containers.map((c) => c.id),
    [topo.containers],
  );

  return {
    nodes,
    edges,
    nodeToContainer: topo.nodeToContainer,
    containerIds,
    layoutStatus: topo.layoutStatus,
  };
}

// ── Main inner component (must be inside ReactFlowProvider) ────────────

function GraphViewInner() {
  const graph = useDashboardStore((s) => s.graph);
  const hasManifest = useDashboardStore((s) => s.graphManifest !== null);
  const navigationLevel = useDashboardStore((s) => s.navigationLevel);
  const activeLayerId = useDashboardStore((s) => s.activeLayerId);
  const selectNode = useDashboardStore((s) => s.selectNode);
  const drillIntoLayer = useDashboardStore((s) => s.drillIntoLayer);
  const focusNodeId = useDashboardStore((s) => s.focusNodeId);
  const setFocusNode = useDashboardStore((s) => s.setFocusNode);
  const setReactFlowInstance = useDashboardStore((s) => s.setReactFlowInstance);
  const tourHighlightedNodeIds = useDashboardStore((s) => s.tourHighlightedNodeIds);
  const expandContainer = useDashboardStore((s) => s.expandContainer);
  const collapseContainer = useDashboardStore((s) => s.collapseContainer);
  const pendingFocusContainer = useDashboardStore((s) => s.pendingFocusContainer);
  const setPendingFocusContainer = useDashboardStore((s) => s.setPendingFocusContainer);
  const tourFitPending = useDashboardStore((s) => s.tourFitPending);
  const { resolved: resolvedTheme } = useTheme();
  const canvasRef = useRef<HTMLDivElement>(null);

  const overviewGraph = useOverviewGraph();
  const detailGraph = useLayerDetailGraph();

  const {
    nodes: initialNodes,
    edges: initialEdges,
    nodeToContainer,
    containerIds,
    layoutStatus,
  } = navigationLevel === "overview"
    ? { ...overviewGraph, nodeToContainer: undefined, containerIds: undefined }
    : detailGraph;

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);

  const { fitView, fitBounds, getViewport, setCenter, screenToFlowPosition } = useReactFlow();

  // Large layers below the LOD zoom are drawn on a canvas: React Flow gets
  // the same nodes marked hidden, so it mounts none of them (and none of
  // their edges). Only threshold crossings re-render this component. Off
  // while a tour highlight is being located: that waits for measured nodes.
  const belowLodZoom = useStore((s) => s.transform[2] < CANVAS_LOD_ZOOM);
  const largeLayer = navigationLevel === "layer-detail" && nodes.length > CANVAS_LOD_MIN_NODES;
  const canvasMode = largeLayer && belowLodZoom && !tourFitPending;
  // Large layers draw every edge on the canvas, at any zoom.
  const canvasGeometry = useMemo(
    () => (largeLayer ? buildCanvasGeometry(nodes, edges) : null),
    [largeLayer, nodes, edges],
  );
  const flowEdges = largeLayer ? NO_EDGES : edges;
  // React Flow renders every node it has never measured, on screen or not,
  // so handing it a 3,500-node layer mounted all of them at once (on layer
  // entry and on every zoom back above the canvas threshold). Large layers
  // therefore only get the nodes around the viewport; the rest are on the
  // canvas (below the LOD zoom) or simply off screen.
  const cullWindow = useCullWindow(largeLayer && !canvasMode);
  const selectedNodeId = useDashboardStore((s) => s.selectedNodeId);
  const flowNodes = useMemo(() => {
    if (canvasMode) return NO_NODES;
    if (!largeLayer) return nodes;
    // The window arrives one effect later; until then render nothing rather
    // than every node.
    if (!cullWindow) return NO_NODES;
    const pinned = new Set<string>(tourHighlightedNodeIds);
    if (selectedNodeId) pinned.add(selectedNodeId);
    const kept = new Set<string>();
    const out: Node[] = [];
    const w = cullWindow;
    for (const n of nodes) {
      let keep: boolean;
      if (n.parentId) {
        // Children follow their container (parents precede children).
        keep = kept.has(n.parentId);
      } else {
        const nw = n.width ?? n.measured?.width ?? NODE_WIDTH;
        const nh = n.height ?? n.measured?.height ?? NODE_HEIGHT;
        const { x, y } = n.position;
        keep = !(x > w.x + w.width || y > w.y + w.height || x + nw < w.x || y + nh < w.y);
      }
      if (keep || pinned.has(n.id)) {
        kept.add(n.id);
        out.push(n);
      }
    }
    return out;
  }, [canvasMode, largeLayer, cullWindow, nodes, tourHighlightedNodeIds, selectedNodeId]);

  useEffect(() => {
    setNodes(initialNodes);
  }, [initialNodes, setNodes]);

  useEffect(() => {
    setEdges(initialEdges);
  }, [initialEdges, setEdges]);

  // Fit view on level/layer transitions. Layout is async (~125ms+ for
  // medium layers), so a fixed-delay timer can fire before positions
  // arrive and leave the viewport on the previous layer. Instead, mark
  // a pending fit on navigation and run it when nodes actually populate.
  const pendingFitRef = useRef(false);
  useEffect(() => {
    pendingFitRef.current = true;
  }, [navigationLevel, activeLayerId]);

  useEffect(() => {
    if (!pendingFitRef.current) return;
    if (nodes.length === 0) return;
    pendingFitRef.current = false;
    // Large layers are grid-packed (see ELK_GRID_THRESHOLD) and would fit
    // thousands of nodes on screen, each a DOM element. Fit the top-left
    // block instead (largest containers first); zooming out shows the rest.
    // Rows can be tens of thousands of px wide, so rank by distance from the
    // top-left corner in a 16:9 frame rather than by row.
    // The bounds come from layout positions and sizes, not from React Flow:
    // nodes hidden for canvas mode are never measured, and fitView would
    // treat them as zero-size points and zoom all the way in.
    const corner = (n: Node) => Math.max(n.position.x / 16, n.position.y / 9);
    const topLevel = nodes.filter((n) => !n.parentId);
    const block =
      nodes.length > ELK_GRID_THRESHOLD
        ? [...topLevel].sort((a, b) => corner(a) - corner(b)).slice(0, LARGE_LAYER_FIT_NODES)
        : null;
    // One frame so React Flow has positioned the nodes before fit.
    const raf = requestAnimationFrame(() => {
      if (block) fitBounds(layoutBounds(block), { duration: 400, padding: 0.2 });
      else fitView({ duration: 400, padding: 0.2 });
    });
    return () => cancelAnimationFrame(raf);
  }, [nodes, fitView, fitBounds]);

  // Lock viewport onto a container the user just manually expanded so it
  // appears to expand in place rather than getting yanked off-screen by
  // the surrounding ELK reflow. Re-runs as nodes update (Stage 2 may
  // shift positions a few times) and clears itself after a short window
  // so subsequent layout shifts stop hijacking the viewport.
  useEffect(() => {
    if (!pendingFocusContainer) return;
    const node = nodes.find((n) => n.id === pendingFocusContainer);
    if (!node) return;
    const w =
      (node.width as number | undefined) ??
      ((node.style?.width as number | undefined) ?? 0);
    const h =
      (node.height as number | undefined) ??
      ((node.style?.height as number | undefined) ?? 0);
    const cx = node.position.x + w / 2;
    const cy = node.position.y + h / 2;
    const { zoom } = getViewport();
    setCenter(cx, cy, { zoom, duration: 0 });
  }, [pendingFocusContainer, nodes, getViewport, setCenter]);

  useEffect(() => {
    if (!pendingFocusContainer) return;
    const t = window.setTimeout(() => setPendingFocusContainer(null), 1200);
    return () => window.clearTimeout(t);
  }, [pendingFocusContainer, setPendingFocusContainer]);

  // ── Auto-expand triggers (Task 13) ─────────────────────────────────────
  // Only meaningful in layer-detail; in overview mode there are no
  // containers so all three effects no-op.

  // Focus: when focusNodeId resolves to a node inside a container, expand it.
  // Reading expandContainer is stable (Zustand setter); intentionally omitting
  // expandedContainers from deps so focus changes are the only trigger.
  useEffect(() => {
    if (!focusNodeId || !nodeToContainer) return;
    const cid = nodeToContainer.get(focusNodeId);
    // Self-maps mean ungrouped nodes have cid === focusNodeId — skip those.
    if (cid && cid !== focusNodeId) expandContainer(cid);
  }, [focusNodeId, nodeToContainer, expandContainer]);

  // Tour: expand containers needed for the current step, and release any
  // containers we expanded for the previous step that aren't needed now.
  // Containers the user expanded manually aren't tracked here, so they're
  // never auto-collapsed. stopTour resets tourHighlightedNodeIds to [],
  // which falls through to the "release all" branch.
  const tourBorrowedContainersRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!nodeToContainer) return;

    const needed = new Set<string>();
    for (const nid of tourHighlightedNodeIds) {
      const cid = nodeToContainer.get(nid);
      if (cid && cid !== nid) needed.add(cid);
    }

    const stillBorrowed = new Set<string>();
    for (const cid of tourBorrowedContainersRef.current) {
      if (needed.has(cid)) {
        stillBorrowed.add(cid);
      } else {
        collapseContainer(cid);
      }
    }

    const expandedNow = useDashboardStore.getState().expandedContainers;
    for (const cid of needed) {
      if (!expandedNow.has(cid)) {
        expandContainer(cid);
        stillBorrowed.add(cid);
      }
    }

    tourBorrowedContainersRef.current = stillBorrowed;
  }, [tourHighlightedNodeIds, nodeToContainer, expandContainer, collapseContainer]);

  // Zoom: debounced auto-expand when the user has zoomed in past 1.0.
  // Hysteresis: zoom < 0.6 = no auto-expand AND no auto-collapse (v1, the
  // user collapses manually). The handler reads expandedContainers via
  // getState() inside the timeout to avoid re-creating on every expand.
  const zoomTimeoutRef = useRef<number | null>(null);
  // Only auto-expand on user-driven zoom-INs. Skip programmatic moves
  // (e.g. fitView at layer entry, which would otherwise cascade-expand
  // every container the moment the layer paints) and skip pans/zoom-outs
  // (so a user who manually collapses a container at zoom > 1 can pan
  // around without seeing it pop back open).
  const prevZoomRef = useRef<number | null>(null);
  // Latest nodes for the zoom handler without changing its identity.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const onMove = useCallback(
    (event: MouseEvent | TouchEvent | null) => {
      if (event === null) return; // programmatic — skip
      if (!containerIds || containerIds.length === 0) return;
      if (zoomTimeoutRef.current !== null) {
        window.clearTimeout(zoomTimeoutRef.current);
      }
      zoomTimeoutRef.current = window.setTimeout(() => {
        const vp = getViewport();
        const prev = prevZoomRef.current;
        prevZoomRef.current = vp.zoom;
        if (vp.zoom <= 1.0) return;
        // Only fire when zoom actually increased — pan and zoom-out are no-ops.
        if (prev !== null && vp.zoom <= prev) return;
        // Expand only collapsed containers on screen, a few at a time.
        // Expanding every container in the layer ran Stage 2 layout for all
        // of them at once (hundreds on a large layer: a multi-second stall).
        const expanded = useDashboardStore.getState().expandedContainers;
        const el = canvasRef.current;
        const minX = -vp.x / vp.zoom;
        const minY = -vp.y / vp.zoom;
        const maxX = minX + (el?.clientWidth ?? 0) / vp.zoom;
        const maxY = minY + (el?.clientHeight ?? 0) / vp.zoom;
        const ids = new Set(containerIds);
        let budget = AUTO_EXPAND_MAX;
        for (const n of nodesRef.current) {
          if (budget === 0) break;
          if (!ids.has(n.id) || expanded.has(n.id)) continue;
          const w = n.width ?? n.measured?.width ?? 0;
          const h = n.height ?? n.measured?.height ?? 0;
          const { x, y } = n.position;
          if (x > maxX || y > maxY || x + w < minX || y + h < minY) continue;
          expandContainer(n.id);
          budget--;
        }
      }, 200);
    },
    [containerIds, getViewport, expandContainer],
  );

  // Clear any pending zoom timer on unmount or when handler identity changes.
  useEffect(() => {
    return () => {
      if (zoomTimeoutRef.current !== null) {
        window.clearTimeout(zoomTimeoutRef.current);
        zoomTimeoutRef.current = null;
      }
    };
  }, [onMove]);

  const onNodeClick = useCallback(
    (_: React.MouseEvent, node: { id: string }) => {
      if (navigationLevel === "overview") {
        drillIntoLayer(node.id);
      } else if (node.id.startsWith("container:")) {
        // ContainerNode handles its own toggle; never "select" a container.
        return;
      } else if (node.id.startsWith("portal:")) {
        const targetLayerId = node.id.replace("portal:", "");
        drillIntoLayer(targetLayerId);
      } else {
        suppressNextSelectionFit = true;
        selectNode(node.id);
      }
    },
    [navigationLevel, drillIntoLayer, selectNode],
  );

  const onPaneClick = useCallback(
    (event: React.MouseEvent) => {
      // Canvas mode has no DOM nodes to click: zoom into the one under the
      // pointer instead, where it becomes a regular node again.
      if (canvasGeometry && canvasMode) {
        const p = screenToFlowPosition({ x: event.clientX, y: event.clientY });
        if (hitTest(canvasGeometry, p.x, p.y)) {
          setCenter(p.x, p.y, { zoom: 0.8, duration: 300 });
          return;
        }
      }
      selectNode(null);
    },
    [selectNode, canvasGeometry, canvasMode, screenToFlowPosition, setCenter],
  );

  // Manifest-only overview: a layer drilled into before the full graph
  // arrives shows a loading pill until it does.
  const graphPending = !graph && navigationLevel === "layer-detail";

  if (!graph && !hasManifest) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-canvas">
        <p className="text-sm text-muted-foreground">No knowledge graph loaded</p>
      </div>
    );
  }

  return (
    <div
      ref={canvasRef}
      className="ua-canvas relative h-full w-full"
    >
      <CanvasFlags target={canvasRef} enabled={navigationLevel === "layer-detail"} />
      <RelatedEdgeStyles edges={edges} />
      <Breadcrumb />
      {focusNodeId && navigationLevel === "layer-detail" && (
        <div className="absolute left-1/2 top-3 z-10 -translate-x-1/2">
          <Button
            size="sm"
            variant="secondary"
            className="rounded-full shadow-sm"
            onClick={() => setFocusNode(null)}
          >
            Showing neighborhood
            <X />
          </Button>
        </div>
      )}
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
        onMove={navigationLevel === "layer-detail" ? onMove : undefined}
        onInit={setReactFlowInstance}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        onlyRenderVisibleElements
        fitView
        fitViewOptions={{ minZoom: 0.01, padding: 0.1, includeHiddenNodes: true }}
        minZoom={0.01}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        colorMode={resolvedTheme}
      >
        <Background variant={BackgroundVariant.Dots} color="var(--canvas-dot)" gap={20} size={1} />
        <Controls
          showInteractive={false}
          className="!overflow-hidden !rounded-lg !border !bg-card !shadow-sm [&>button]:!border-border [&>button]:!bg-card [&>button]:!fill-foreground"
        />
        {nodes.length <= MINIMAP_MAX_NODES && (
          <MiniMap
            pannable
            nodeColor="var(--muted-foreground)"
            nodeStrokeWidth={0}
            maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
            className="!overflow-hidden !rounded-lg !border !bg-card !shadow-sm"
          />
        )}
        <TourFitView />
        <SelectedNodeFitView />
        <ZoomLod target={canvasRef} />
        {canvasGeometry && (
          <LowZoomCanvas
            geo={canvasGeometry}
            drawNodes={canvasMode}
            theme={resolvedTheme}
            nodeToContainer={nodeToContainer}
          />
        )}
      </ReactFlow>
      {(layoutStatus === "computing" || tourFitPending || graphPending) && (
        <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center">
          <div className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-xs text-muted-foreground shadow-sm">
            <Loader2 className="size-3.5 animate-spin" />
            {tourFitPending
              ? "Locating tour highlight…"
              : graphPending
                ? "Loading graph…"
                : "Computing layout…"}
          </div>
        </div>
      )}
    </div>
  );
}

export default function GraphView() {
  return (
    <ReactFlowProvider>
      <GraphViewInner />
    </ReactFlowProvider>
  );
}
