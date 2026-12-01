/**
 * A few-KB summary of a knowledge graph: enough to draw the overview and
 * the header before the full graph (megabytes on large projects) arrives.
 * Built by the dev server and the viewer from the same code the dashboard
 * uses for its overview, so the overview's layout key matches either way.
 */
import type { GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import { summarizeOverview, type OverviewSummary } from "./layerTopology";

export const GRAPH_MANIFEST_VERSION = 1;

export interface GraphManifest {
  version: number;
  project: KnowledgeGraph["project"];
  /** `"knowledge"` for knowledge-base graphs, which have no overview. */
  kind?: string;
  nodeCount: number;
  edgeCount: number;
  overview: OverviewSummary;
}

export function buildGraphManifest(graph: KnowledgeGraph): GraphManifest {
  const nodesById = new Map<string, GraphNode>();
  for (const node of graph.nodes ?? []) nodesById.set(node.id, node);
  return {
    version: GRAPH_MANIFEST_VERSION,
    project: graph.project,
    kind: graph.kind,
    nodeCount: graph.nodes?.length ?? 0,
    edgeCount: graph.edges?.length ?? 0,
    overview: summarizeOverview(graph, nodesById),
  };
}

/** Shape check for a manifest from the network; anything else is ignored. */
export function isGraphManifest(value: unknown): value is GraphManifest {
  const v = value as GraphManifest | null;
  return (
    !!v &&
    v.version === GRAPH_MANIFEST_VERSION &&
    typeof v.project?.name === "string" &&
    Array.isArray(v.overview?.layers) &&
    Array.isArray(v.overview?.layerEdges)
  );
}
