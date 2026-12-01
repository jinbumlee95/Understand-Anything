import { useMemo, useCallback, useEffect, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
} from "@xyflow/react";
import type { Edge, Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import CustomNode from "./CustomNode";
import { CanvasFlags, RelatedEdgeStyles, ZoomLod } from "./GraphView";
import type { CustomNodeData } from "./CustomNode";
import { useDashboardStore } from "../store";
import { useTheme } from "../themes/index.ts";
import { NODE_WIDTH, NODE_HEIGHT } from "../utils/layout";
import {
  createFallbackGrid,
  ForceLayoutCancelledError,
  startForceLayoutTask,
} from "../utils/force-layout-client";
import type {
  ForceLayoutEdge,
  ForceLayoutNode,
  ForceLayoutPosition,
} from "../utils/force-layout";
import { useI18n } from "../contexts/I18nContext";
import type { KnowledgeGraph } from "@understand-anything/core/types";

const nodeTypes = {
  custom: CustomNode,
};

const EMPTY_POSITION_MAP = new Map<string, { x: number; y: number }>();
const EMPTY_EDGE_COUNTS = new Map<string, number>();

/** Edge style presets by knowledge edge type. */
const EDGE_STYLES: Record<string, React.CSSProperties> = {
  related: { stroke: "var(--border)", strokeWidth: 0.5, opacity: 0.12 },
  cites: { stroke: "var(--node-source)", strokeWidth: 1.5, strokeDasharray: "6 3" },
  contradicts: { stroke: "var(--destructive)", strokeWidth: 2 },
  builds_on: { stroke: "var(--node-claim)", strokeWidth: 1.5 },
  exemplifies: { stroke: "var(--node-entity)", strokeWidth: 1, strokeDasharray: "3 3" },
  categorized_under: { stroke: "var(--border)", strokeWidth: 0.5, opacity: 0.08 },
  authored_by: { stroke: "var(--node-entity)", strokeWidth: 1, strokeDasharray: "4 4" },
  implements: { stroke: "var(--node-function)", strokeWidth: 1, opacity: 0.4 },
  depends_on: { stroke: "var(--node-module)", strokeWidth: 1, opacity: 0.4 },
};

/** Compute node size based on connection count. */
function getNodeDimensions(
  edgeCount: number,
): { width: number; height: number } {
  const scale = Math.min(1.5, Math.max(0.85, 0.85 + edgeCount * 0.03));
  return {
    width: Math.round(NODE_WIDTH * scale),
    height: Math.round(NODE_HEIGHT * scale),
  };
}

interface PreparedLayout {
  graph: KnowledgeGraph;
  nodes: ForceLayoutNode[];
  edges: ForceLayoutEdge[];
  edgeCounts: Map<string, number>;
}

interface LayoutState {
  graph: KnowledgeGraph | null;
  status: "loading" | "ready";
  positionMap: Map<string, { x: number; y: number }>;
  edgeCounts: Map<string, number>;
  hasWarning?: boolean;
}

function positionsToMap(
  positions: ForceLayoutPosition[],
): Map<string, { x: number; y: number }> {
  return new Map(positions.map(({ id, x, y }) => [id, { x, y }]));
}

/** Prepare lightweight, structured-clone-safe input for the layout worker. */
function prepareLayout(graph: KnowledgeGraph): PreparedLayout {
  const edgeCounts = new Map<string, number>();
  for (const edge of graph.edges) {
    edgeCounts.set(edge.source, (edgeCounts.get(edge.source) ?? 0) + 1);
    edgeCounts.set(edge.target, (edgeCounts.get(edge.target) ?? 0) + 1);
  }

  const communityMap = new Map<string, number>();
  graph.layers.forEach((layer, i) => {
    for (const nodeId of layer.nodeIds) {
      communityMap.set(nodeId, i);
    }
  });

  return {
    graph,
    edgeCounts,
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      ...getNodeDimensions(edgeCounts.get(node.id) ?? 0),
      community: communityMap.get(node.id),
    })),
    edges: graph.edges.map((edge) => ({
      source: edge.source,
      target: edge.target,
    })),
  };
}

function createForceLayoutWorker(): Worker {
  return new Worker(
    new URL("../utils/force-layout.worker.ts", import.meta.url),
    { type: "module" },
  );
}

function KnowledgeGraphViewInner() {
  const graph = useDashboardStore((s) => s.graph);
  const selectedNodeId = useDashboardStore((s) => s.selectedNodeId);
  const focusNodeId = useDashboardStore((s) => s.focusNodeId);
  const selectNode = useDashboardStore((s) => s.selectNode);
  const { resolved: resolvedTheme } = useTheme();
  const canvasRef = useRef<HTMLDivElement>(null);
  const knowledgeNodesVisible = useDashboardStore(
    (s) => s.nodeTypeFilters.knowledge !== false,
  );
  const { t } = useI18n();
  const nextLayoutRequestId = useRef(0);
  const [layoutState, setLayoutState] = useState<LayoutState>({
    graph: null,
    status: "loading",
    positionMap: EMPTY_POSITION_MAP,
    edgeCounts: EMPTY_EDGE_COUNTS,
  });

  const onNodeClick = useCallback(
    (_: React.MouseEvent, node: { id: string }) => selectNode(node.id),
    [selectNode],
  );
  const onPaneClick = useCallback(() => selectNode(null), [selectNode]);

  // Filter graph — only recompute when graph data or filters change
  const filteredGraph = useMemo((): KnowledgeGraph | null => {
    if (!graph) return null;

    const filteredNodes = graph.nodes.filter((n) => {
      if (["article", "entity", "topic", "claim", "source"].includes(n.type)) {
        return knowledgeNodesVisible;
      }
      return true;
    });

    const filteredNodeIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = graph.edges.filter(
      (e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target),
    );

    return { ...graph, nodes: filteredNodes, edges: filteredEdges };
  }, [graph, knowledgeNodesVisible]);

  const preparedLayout = useMemo(() => {
    if (!filteredGraph) return null;
    return prepareLayout(filteredGraph);
  }, [filteredGraph]);

  // Run d3-force outside the main thread. A fresh worker per graph revision
  // lets cleanup terminate an in-progress synchronous simulation immediately.
  useEffect(() => {
    if (!preparedLayout) {
      setLayoutState({
        graph: null,
        status: "loading",
        positionMap: EMPTY_POSITION_MAP,
        edgeCounts: EMPTY_EDGE_COUNTS,
      });
      return;
    }

    const { graph: layoutGraph, nodes: layoutNodes, edges: layoutEdges, edgeCounts } =
      preparedLayout;

    if (layoutNodes.length === 0) {
      setLayoutState({
        graph: layoutGraph,
        status: "ready",
        positionMap: EMPTY_POSITION_MAP,
        edgeCounts,
      });
      return;
    }

    const requestId = ++nextLayoutRequestId.current;
    let active = true;
    setLayoutState({
      graph: layoutGraph,
      status: "loading",
      positionMap: EMPTY_POSITION_MAP,
      edgeCounts,
    });

    const task = startForceLayoutTask(
      { requestId, nodes: layoutNodes, edges: layoutEdges },
      createForceLayoutWorker,
    );

    void task.promise
      .then((positions) => {
        if (!active || requestId !== nextLayoutRequestId.current) return;
        setLayoutState({
          graph: layoutGraph,
          status: "ready",
          positionMap: positionsToMap(positions),
          edgeCounts,
        });
      })
      .catch((error: unknown) => {
        if (!active || error instanceof ForceLayoutCancelledError) return;
        setLayoutState({
          graph: layoutGraph,
          status: "ready",
          positionMap: positionsToMap(createFallbackGrid(layoutNodes)),
          edgeCounts,
          hasWarning: true,
        });
      });

    return () => {
      active = false;
      task.cancel();
    };
  }, [preparedLayout]);

  const layoutIsReady =
    !!filteredGraph &&
    layoutState.graph === filteredGraph &&
    layoutState.status === "ready";
  const positionMap = layoutIsReady
    ? layoutState.positionMap
    : EMPTY_POSITION_MAP;
  const edgeCounts = layoutIsReady ? layoutState.edgeCounts : EMPTY_EDGE_COUNTS;

  // Nodes depend only on layout. Selection, search and tour state are read
  // per node inside CustomNode, and fading happens in CSS.
  const nodes = useMemo<Node[]>(() => {
    if (!filteredGraph || !layoutIsReady) return [];
    return filteredGraph.nodes.map((node) => {
      const data: CustomNodeData = {
        label: node.name,
        nodeType: node.type,
        summary: node.summary,
        complexity: node.complexity,
        incomingCount: edgeCounts.get(node.id) ?? 0,
        tags: node.tags,
      };
      return {
        id: node.id,
        type: "custom" as const,
        position: positionMap.get(node.id) ?? { x: 0, y: 0 },
        data,
      };
    });
  }, [filteredGraph, layoutIsReady, positionMap, edgeCounts]);

  const baseEdges = useMemo<Edge[]>(() => {
    if (!filteredGraph || !layoutIsReady) return [];
    return filteredGraph.edges.map((e) => ({
      id: `ke-${e.source}-${e.target}-${e.type}`,
      source: e.source,
      target: e.target,
      style: EDGE_STYLES[e.type] ?? EDGE_STYLES.related,
      animated: e.type === "contradicts",
      data: { type: e.type },
    }));
  }, [filteredGraph, layoutIsReady]);

  const activeId = focusNodeId ?? selectedNodeId;
  const edges = baseEdges;

  if (!graph) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground text-sm">
        No knowledge graph available. Run /understand-knowledge to generate one.
      </div>
    );
  }

  if (!layoutIsReady) {
    return (
      <div
        className="h-full flex items-center justify-center text-muted-foreground text-sm"
        role="status"
        aria-live="polite"
      >
        {t.common.computingGraphLayout}
      </div>
    );
  }

  return (
    <div ref={canvasRef} className="ua-canvas relative h-full w-full">
      <CanvasFlags target={canvasRef} />
      <RelatedEdgeStyles edges={edges} activeId={activeId} />
      {layoutState.hasWarning && (
        <div
          className="absolute top-3 left-1/2 -translate-x-1/2 z-10 rounded-md border border-input bg-card/95 px-3 py-2 text-xs text-muted-foreground shadow-lg"
          role="status"
        >
          {t.common.forceLayoutFallback}
        </div>
      )}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onlyRenderVisibleElements
        colorMode={resolvedTheme}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        minZoom={0.05}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1}
          color="var(--canvas-dot)"
        />
        <Controls
          showInteractive={false}
          className="!overflow-hidden !rounded-lg !border !bg-card !shadow-sm [&>button]:!border-border [&>button]:!bg-card [&>button]:!fill-foreground"
        />
        <MiniMap
          nodeColor={(n) => {
            const data = n.data as CustomNodeData | undefined;
            const type = data?.nodeType ?? "article";
            const colorMap: Record<string, string> = {
              article: "var(--node-article)",
              entity: "var(--node-entity)",
              topic: "var(--node-topic)",
              claim: "var(--node-claim)",
              source: "var(--node-source)",
            };
            return colorMap[type] ?? "var(--highlight)";
          }}
          maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
          className="!overflow-hidden !rounded-lg !border !bg-card !shadow-sm"
        />
        <ZoomLod target={canvasRef} />
      </ReactFlow>
    </div>
  );
}

export default function KnowledgeGraphView() {
  return (
    <ReactFlowProvider>
      <KnowledgeGraphViewInner />
    </ReactFlowProvider>
  );
}
