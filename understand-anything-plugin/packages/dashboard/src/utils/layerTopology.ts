/**
 * Pure builders for the structural canvas: the overview (layers as cluster
 * nodes) and a layer's Stage 1 topology (containers, ungrouped files,
 * portals). GraphView calls them from its hooks; the layout precompute
 * (`precompute.ts`) calls them in Node with the default view settings. Both
 * must produce identical ELK inputs, because precomputed layouts are looked
 * up by a hash of that input.
 *
 * No React, no store, no DOM: everything here must also run in Node.
 */
import type { Edge } from "@xyflow/react";
import type {
  GraphEdge,
  GraphNode,
  KnowledgeGraph,
  NodeType,
} from "@understand-anything/core/types";
import type { CustomFlowNode } from "../components/CustomNode";
import type { LayerClusterFlowNode } from "../components/LayerClusterNode";
import type { PortalFlowNode } from "../components/PortalNode";
import type { ContainerFlowNode } from "../components/ContainerNode";
import type { DetailLevel, NodeCategory, Persona } from "../store";
import {
  NODE_WIDTH,
  NODE_HEIGHT,
  LAYER_CLUSTER_WIDTH,
  LAYER_CLUSTER_HEIGHT,
  PORTAL_NODE_WIDTH,
  PORTAL_NODE_HEIGHT,
  ELK_DEFAULT_LAYOUT_OPTIONS,
  nodesToElkInput,
} from "./layout";
import type { ElkChild, ElkEdge, ElkInput } from "./elk-layout";
import {
  aggregateContainerEdges,
  aggregateLayerEdges,
  computePortals,
  findCrossLayerFileNodes,
} from "./edgeAggregation";
import { deriveContainers } from "./containers";
import type { DerivedContainer } from "./containers";
import { computeLayerStats } from "./layerStats";

/** Count labels on aggregated edges, themed through CSS variables. */
export const EDGE_LABEL_PROPS = {
  labelStyle: { fill: "var(--muted-foreground)", fontSize: 11, fontWeight: 600 },
  labelBgStyle: { fill: "var(--background)" },
  labelBgPadding: [4, 2] as [number, number],
  labelBgBorderRadius: 4,
} satisfies Partial<Edge>;

/** Past this many aggregated edges a layer gets no edge count labels. */
const AGG_EDGE_LABEL_LIMIT = 300;

/**
 * Maps each NodeType to a filter category. Must be kept in sync with core NodeType.
 * Unknown types default to "code" with a development warning.
 */
export const NODE_TYPE_TO_CATEGORY: Record<NodeType, NodeCategory> = {
  file: "code", function: "code", class: "code", module: "code", concept: "code",
  config: "config",
  document: "docs",
  service: "infra", resource: "infra", pipeline: "infra",
  table: "data", endpoint: "data", schema: "data",
  domain: "domain", flow: "domain", step: "domain",
  article: "knowledge", entity: "knowledge", topic: "knowledge", claim: "knowledge", source: "knowledge",
  // Design node types (Figma graphs). No dedicated filter category in v1, so they
  // group under "code" — matching the runtime fallback below — to stay visible by default.
  page: "code", screen: "code", component: "code", componentSet: "code", instance: "code", token: "code",
} as const;

/**
 * Node types rendered in the structural drill-in (layer-detail) canvas.
 *
 * Mirrors every NON-knowledge core NodeType: 5 code + 8 non-code + 3 domain
 * + 6 design (Figma graphs reuse this structural view in v1 — there is no
 * separate design view). Knowledge types (article/entity/topic/claim/source)
 * are intentionally excluded; knowledge graphs render in KnowledgeGraphView.
 *
 * Exported so the guard test can assert design node types stay visible on
 * drill-in (see __tests__/structuralVisibleTypes.test.ts).
 */
export const STRUCTURAL_VISIBLE_TYPES = new Set<string>([
  // code
  "file", "function", "class", "module", "concept",
  // non-code
  "config", "document", "service", "table", "endpoint", "pipeline", "schema", "resource",
  // domain
  "domain", "flow", "step",
  // design (Figma)
  "page", "screen", "component", "componentSet", "instance", "token",
]);

// ── Overview ────────────────────────────────────────────────────────────

/** What the overview needs per layer; also the layer part of the manifest. */
export interface LayerSummary {
  id: string;
  name: string;
  description: string;
  fileCount: number;
  aggregateComplexity: string;
}

export interface LayerEdgeSummary {
  source: string;
  target: string;
  count: number;
}

export interface OverviewSummary {
  layers: LayerSummary[];
  layerEdges: LayerEdgeSummary[];
}

export function summarizeOverview(
  graph: KnowledgeGraph,
  nodesById: Map<string, GraphNode>,
): OverviewSummary {
  const layers = (graph.layers ?? []).map((layer) => ({
    id: layer.id,
    name: layer.name,
    description: layer.description,
    fileCount: layer.nodeIds.length,
    aggregateComplexity: computeLayerStats(layer, nodesById).aggregateComplexity,
  }));
  const layerEdges = aggregateLayerEdges(graph).map((agg) => ({
    source: agg.sourceLayerId,
    target: agg.targetLayerId,
    count: agg.count,
  }));
  return { layers, layerEdges };
}

export interface OverviewElements {
  clusterNodes: LayerClusterFlowNode[];
  flowEdges: Edge[];
  elkInput: ElkInput;
}

export function buildOverviewElements(summary: OverviewSummary): OverviewElements | null {
  if (summary.layers.length === 0) return null;
  const clusterNodes: LayerClusterFlowNode[] = summary.layers.map((layer, i) => ({
    id: layer.id,
    type: "layer-cluster" as const,
    position: { x: 0, y: 0 },
    data: {
      layerId: layer.id,
      layerName: layer.name,
      layerDescription: layer.description,
      fileCount: layer.fileCount,
      aggregateComplexity: layer.aggregateComplexity,
      layerColorIndex: i,
    },
  }));
  const flowEdges: Edge[] = summary.layerEdges.map((agg, i) => ({
    id: `le-${i}`,
    source: agg.source,
    target: agg.target,
    label: `${agg.count}`,
    style: { strokeWidth: Math.min(1 + Math.log2(agg.count + 1), 5) },
    ...EDGE_LABEL_PROPS,
  }));
  const dims = new Map<string, { width: number; height: number }>();
  for (const n of clusterNodes) {
    dims.set(n.id, { width: LAYER_CLUSTER_WIDTH, height: LAYER_CLUSTER_HEIGHT });
  }
  const elkInput = nodesToElkInput(clusterNodes as never, flowEdges, dims);
  return { clusterNodes, flowEdges, elkInput };
}

// ── Layer detail (Stage 1) ──────────────────────────────────────────────

export interface LayerViewSettings {
  persona: Persona;
  focusNodeId: string | null;
  nodeTypeFilters: Record<NodeCategory, boolean>;
  detailLevel: DetailLevel;
  showFunctionsInClassView: boolean;
}

/** The store's initial view settings; what the precompute lays out. */
export const DEFAULT_LAYER_VIEW_SETTINGS: LayerViewSettings = {
  persona: "junior",
  focusNodeId: null,
  nodeTypeFilters: { code: true, config: true, docs: true, infra: true, data: true, domain: true, knowledge: true },
  detailLevel: "file",
  showFunctionsInClassView: false,
};

type SizeMemory = Map<string, { width: number; height: number }>;

/**
 * Stage 1 size of a collapsed container: its remembered actual size when
 * Stage 2 has measured it, otherwise a sqrt estimate capped so a large
 * container doesn't paint as a huge empty box before expansion. Stage 2
 * compares against this same value to decide whether to re-flow.
 */
export function stage1ContainerSize(
  childCount: number,
  memo?: { width: number; height: number },
): { width: number; height: number } {
  const estimate = (unit: number, cap: number) =>
    Math.min(cap, Math.max(unit, Math.sqrt(childCount) * unit * 1.2));
  return {
    width: memo?.width || estimate(NODE_WIDTH, 800),
    height: memo?.height || estimate(NODE_HEIGHT, 600),
  };
}

/**
 * Build a CustomFlowNode from a GraphNode. Used for both ungrouped atoms
 * (Stage 1) and lazily expanded container children (Stage 2). Only static
 * fields go into `data`; interactive state lives in the store.
 */
export function buildCustomFlowNode(node: GraphNode): CustomFlowNode {
  return {
    id: node.id,
    type: "custom" as const,
    position: { x: 0, y: 0 },
    data: {
      label: node.name ?? node.filePath?.split("/").pop() ?? node.id,
      nodeType: node.type,
      summary: node.summary,
      complexity: node.complexity,
      tags: node.tags,
    },
  };
}

export interface LayerTopologyBuild {
  containers: DerivedContainer[];
  ungrouped: string[];
  nodeToContainer: Map<string, string>;
  intraContainer: GraphEdge[];
  filteredGraphNodes: GraphNode[];
  containerFlowNodes: ContainerFlowNode[];
  ungroupedFlowNodes: CustomFlowNode[];
  aggEdges: Edge[];
  portalNodes: PortalFlowNode[];
  portalEdges: Edge[];
  edgesByAtomPair: Map<string, GraphEdge[]>;
}

/**
 * Filtering + containers + Stage 1 nodes/edges for one layer, before
 * layout. Re-run whenever the inputs that drive container derivation
 * change; the only async piece (ELK) runs on `layerStage1ElkInput`.
 */
export function buildLayerTopology(
  graph: KnowledgeGraph,
  nodesById: Map<string, GraphNode>,
  activeLayerId: string,
  settings: LayerViewSettings,
  sizeMemory: SizeMemory,
  onToggle: (id: string) => void,
): LayerTopologyBuild | null {
  const { persona, focusNodeId, nodeTypeFilters, detailLevel, showFunctionsInClassView } =
    settings;
  const activeLayer = graph.layers.find((l) => l.id === activeLayerId);
  if (!activeLayer) return null;

  const layerNodeIds = new Set(activeLayer.nodeIds);

  // Expand layer membership to include sub-file nodes (function/class)
  // whose parent file is in this layer. Joined via "contains" edges.
  // File view: file nodes only (architecture-level dependencies).
  // Class view: file nodes + class nodes, functions only when toggle is on.
  const expandedLayerNodeIds = new Set(layerNodeIds);
  if (detailLevel !== "file") {
    for (const edge of graph.edges) {
      if (edge.type === "contains" && layerNodeIds.has(edge.source)) {
        const child = nodesById.get(edge.target);
        if (!child) continue;
        if (child.type === "class") {
          expandedLayerNodeIds.add(edge.target);
        } else if (child.type === "function" && showFunctionsInClassView) {
          expandedLayerNodeIds.add(edge.target);
        }
      }
    }
  }

  const subFileTypes = new Set(["function", "class"]);
  const allVisibleTypes = STRUCTURAL_VISIBLE_TYPES;

  let filteredGraphNodes = graph.nodes.filter((n) => {
    if (!expandedLayerNodeIds.has(n.id)) return false;
    if (!allVisibleTypes.has(n.type)) return false;
    if (persona === "non-technical" && subFileTypes.has(n.type)) return false;
    return true;
  });

  filteredGraphNodes = filteredGraphNodes.filter((n) => {
    const category = NODE_TYPE_TO_CATEGORY[n.type as NodeType];
    if (!category && import.meta.env?.DEV) {
      console.warn(`[GraphView] Unknown node type "${n.type}" — defaulting to "code" category`);
    }
    const effectiveCategory = category ?? "code";
    return nodeTypeFilters[effectiveCategory] !== false;
  });

  let filteredNodeIds = new Set(filteredGraphNodes.map((n) => n.id));

  let filteredGraphEdges = graph.edges.filter(
    (e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target),
  );

  // Focus mode: 1-hop neighborhood within the layer
  if (focusNodeId && filteredNodeIds.has(focusNodeId)) {
    const focusNeighborIds = new Set<string>([focusNodeId]);
    for (const edge of filteredGraphEdges) {
      if (edge.source === focusNodeId) focusNeighborIds.add(edge.target);
      if (edge.target === focusNodeId) focusNeighborIds.add(edge.source);
    }
    filteredGraphNodes = filteredGraphNodes.filter((n) => focusNeighborIds.has(n.id));
    filteredNodeIds = new Set(filteredGraphNodes.map((n) => n.id));
    filteredGraphEdges = filteredGraphEdges.filter(
      (e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target),
    );
  }

  // Derive containers + bucket edges
  const basisNodes = graph.nodes.filter(
    (n) => layerNodeIds.has(n.id) && n.type === "file" && allVisibleTypes.has(n.type),
  );
  const basisIds = new Set(basisNodes.map((n) => n.id));
  const basisEdges = graph.edges.filter(
    (e) => basisIds.has(e.source) && basisIds.has(e.target),
  );
  const { containers, ungrouped } = deriveContainers(
    filteredGraphNodes,
    filteredGraphEdges,
    activeLayer.containerLabels,
    "Cluster",
    { nodes: basisNodes, edges: basisEdges },
  );
  const ungroupedSet = new Set(ungrouped);
  const nodeToContainer = new Map<string, string>();
  for (const c of containers) {
    for (const id of c.nodeIds) nodeToContainer.set(id, c.id);
  }
  // Ungrouped nodes are their own atoms — register them so edge
  // aggregation treats inter-(container,ungrouped) edges as cross-atom.
  for (const id of ungroupedSet) {
    nodeToContainer.set(id, id);
  }
  const { intraContainer, interContainerAggregated } = aggregateContainerEdges(
    filteredGraphEdges,
    nodeToContainer,
  );

  // Container flow nodes (children are not rendered until expanded)
  const containerFlowNodes: ContainerFlowNode[] = containers.map((c, idx) => ({
    id: c.id,
    type: "container" as const,
    position: { x: 0, y: 0 },
    ...stage1ContainerSize(c.nodeIds.length, sizeMemory.get(c.id)),
    data: {
      containerId: c.id,
      name: c.name,
      childCount: c.nodeIds.length,
      strategy: c.strategy,
      colorIndex: idx % 12,
      isExpanded: false,
      childIds: c.nodeIds,
      onToggle,
    },
  }));

  // Ungrouped file flow nodes. Data is layout-static; selection, search,
  // tour and diff state are read inside CustomNode.
  const ungroupedFlowNodes: CustomFlowNode[] = filteredGraphNodes
    .filter((n) => ungroupedSet.has(n.id))
    .map(buildCustomFlowNode);

  // Aggregated cross-atom edges (count label, log-scaled stroke). Diff
  // mode fades them via CSS on the canvas wrapper, not via edge data, so
  // toggling diff no longer re-runs layout.
  // Large layers drop the count labels: React Flow measures each with
  // getBBox on mount (~0.6 s on a 30k-node graph), and at the zoom such a
  // layer fits in they are hidden by the LOD CSS anyway.
  const labelAggEdges = interContainerAggregated.length <= AGG_EDGE_LABEL_LIMIT;
  const aggEdges: Edge[] = interContainerAggregated.map((agg, i) => ({
    id: `agg-${i}`,
    source: agg.sourceContainerId,
    target: agg.targetContainerId,
    style: { strokeWidth: Math.min(1 + Math.log2(agg.count + 1), 5) },
    ...(labelAggEdges ? { label: String(agg.count), ...EDGE_LABEL_PROPS } : {}),
  }));

  // Bucket file-level edges by (source atom, target atom) once, so
  // inflating an expanded container is O(bucket) instead of a full scan
  // of every filtered edge per aggregated edge.
  const edgesByAtomPair = new Map<string, GraphEdge[]>();
  for (const e of filteredGraphEdges) {
    const key = `${nodeToContainer.get(e.source)}|${nodeToContainer.get(e.target)}`;
    let bucket = edgesByAtomPair.get(key);
    if (!bucket) {
      bucket = [];
      edgesByAtomPair.set(key, bucket);
    }
    bucket.push(e);
  }

  // Portal nodes for connected external layers
  const portals = computePortals(graph, activeLayerId);
  const layerIndexMap = new Map(graph.layers.map((l, i) => [l.id, i]));

  const portalNodes: PortalFlowNode[] = portals.map((portal) => ({
    id: `portal:${portal.layerId}`,
    type: "portal" as const,
    position: { x: 0, y: 0 },
    data: {
      targetLayerId: portal.layerId,
      targetLayerName: portal.layerName,
      connectionCount: portal.connectionCount,
      layerColorIndex: layerIndexMap.get(portal.layerId) ?? 0,
    },
  }));

  const portalEdges: Edge[] = [];
  let portalEdgeIdx = aggEdges.length;
  for (const portal of portals) {
    const crossFiles = findCrossLayerFileNodes(graph, activeLayerId, portal.layerId);
    // Dedupe by atom — multiple files in the same container hitting the
    // same portal collapse to one Stage 1 edge.
    const seenAtoms = new Set<string>();
    for (const fileId of crossFiles) {
      if (!filteredNodeIds.has(fileId)) continue;
      const atomId = nodeToContainer.get(fileId) ?? fileId;
      if (seenAtoms.has(atomId)) continue;
      seenAtoms.add(atomId);
      portalEdges.push({
        id: `e-${portalEdgeIdx++}`,
        source: atomId,
        target: `portal:${portal.layerId}`,
        className: "is-portal",
      });
    }
  }

  return {
    containers,
    ungrouped,
    nodeToContainer,
    intraContainer,
    filteredGraphNodes,
    containerFlowNodes,
    ungroupedFlowNodes,
    aggEdges,
    portalNodes,
    portalEdges,
    edgesByAtomPair,
  };
}

/**
 * Stage 1 ELK input: containers as opaque atoms + ungrouped files +
 * portals, all at the top level. Container sizes come from `sizeMemory`
 * when Stage 2 has measured them.
 */
export function layerStage1ElkInput(
  built: LayerTopologyBuild,
  sizeMemory: SizeMemory,
): ElkInput {
  const children: ElkChild[] = [
    ...built.containerFlowNodes.map((cn) => {
      const memo = sizeMemory.get(cn.id);
      return {
        id: cn.id,
        width: memo?.width ?? cn.width ?? NODE_WIDTH,
        height: memo?.height ?? cn.height ?? NODE_HEIGHT,
      };
    }),
    ...built.ungroupedFlowNodes.map((un) => ({
      id: un.id,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    })),
    ...built.portalNodes.map((pn) => ({
      id: pn.id,
      width: PORTAL_NODE_WIDTH,
      height: PORTAL_NODE_HEIGHT,
    })),
  ];
  const edges: ElkEdge[] = [...built.aggEdges, ...built.portalEdges].map((e) => ({
    id: e.id,
    sources: [String(e.source)],
    targets: [String(e.target)],
  }));
  return { id: "layer", layoutOptions: ELK_DEFAULT_LAYOUT_OPTIONS, children, edges };
}
