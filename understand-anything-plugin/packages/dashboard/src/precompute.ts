/**
 * Node entry used by the dev server (vite.config.ts) and bundled for the
 * standalone viewer (`bin/dist/precompute.js`). Produces:
 *
 *   - the graph manifest (overview + header before the full graph loads)
 *   - the precomputed layout table: overview + every layer's Stage 1 layout
 *     at the default view settings, keyed by a hash of the ELK input
 *
 * Everything here reuses the dashboard's own builders, so the keys match
 * what the browser computes. Layers that take the grid path are skipped
 * (instant in the browser).
 */
import type { GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import {
  DEFAULT_LAYER_VIEW_SETTINGS,
  buildLayerTopology,
  buildOverviewElements,
  layerStage1ElkInput,
  summarizeOverview,
} from "./utils/layerTopology";
import {
  LAYOUT_TABLE_VERSION,
  computeLayoutEntry,
  type PrecomputedLayouts,
} from "./utils/elk-layout";

import { validateGraph } from "@understand-anything/core/schema";
import { buildGraphManifest, type GraphManifest } from "./utils/graphManifest";

export { buildGraphManifest };
export { LAYOUT_TABLE_VERSION, type PrecomputedLayouts };

/**
 * The graph exactly as the browser will hold it: `validateGraph` may
 * auto-correct, and the layout keys must be computed from the same data.
 * Null when the graph doesn't validate (the browser shows the error).
 */
export function validatedGraph(raw: unknown): KnowledgeGraph | null {
  const result = validateGraph(raw);
  return result.success && result.data ? result.data : null;
}

/** Manifest for a raw (unvalidated) graph, or null if it doesn't validate. */
export function manifestFor(raw: unknown): GraphManifest | null {
  const graph = validatedGraph(raw);
  if (!graph) return null;
  return buildGraphManifest(graph);
}

const yieldToEventLoop = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Lays out one input at a time and yields between them, so a server running
 * this in-process keeps answering requests while it works.
 */
export async function precomputeLayouts(graph: KnowledgeGraph): Promise<PrecomputedLayouts> {
  const nodesById = new Map<string, GraphNode>();
  for (const node of graph.nodes ?? []) nodesById.set(node.id, node);
  const entries: Record<string, number[]> = {};
  const add = async (input: Parameters<typeof computeLayoutEntry>[0]) => {
    await yieldToEventLoop();
    try {
      const entry = await computeLayoutEntry(input);
      if (entry) entries[entry[0]] = entry[1];
    } catch {
      // A layout ELK rejects is simply left to the browser (which reports it).
    }
  };

  const overview = buildOverviewElements(summarizeOverview(graph, nodesById));
  if (overview) await add(overview.elkInput);

  const noop = () => {};
  for (const layer of graph.layers ?? []) {
    const built = buildLayerTopology(
      graph,
      nodesById,
      layer.id,
      DEFAULT_LAYER_VIEW_SETTINGS,
      new Map(),
      noop,
    );
    if (built) await add(layerStage1ElkInput(built, new Map()));
  }
  return { version: LAYOUT_TABLE_VERSION, entries };
}
