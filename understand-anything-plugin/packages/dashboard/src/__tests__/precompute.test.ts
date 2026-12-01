import { beforeEach, describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import { buildGraphManifest, precomputeLayouts } from "../precompute";
import {
  applyElkLayout,
  providePrecomputedLayouts,
  resetPrecomputedLayouts,
  type PrecomputedLayouts,
} from "../utils/elk-layout";
import {
  DEFAULT_LAYER_VIEW_SETTINGS,
  buildLayerTopology,
  buildOverviewElements,
  layerStage1ElkInput,
  summarizeOverview,
} from "../utils/layerTopology";
import { isGraphManifest } from "../utils/graphManifest";
import { useDashboardStore } from "../store";

function file(id: string, dir: string): GraphNode {
  return { id, type: "file", name: id, filePath: `${dir}/${id}.ts`, summary: "", tags: [], complexity: "moderate" };
}
function imports(source: string, target: string): GraphEdge {
  return { source, target, type: "imports", direction: "forward", weight: 0.7 };
}

function graph(): KnowledgeGraph {
  const nodes = [
    file("a1", "src/api"), file("a2", "src/api"), file("a3", "src/web"),
    file("b1", "src/db"), file("b2", "src/db"), file("b3", "src/cache"),
  ];
  return {
    version: "1.0.0",
    project: { name: "fixture", languages: [], frameworks: [], description: "", analyzedAt: "2026-07-03T00:00:00.000Z", gitCommitHash: "test" },
    nodes,
    edges: [imports("a1", "a2"), imports("a2", "b1"), imports("a3", "a1"), imports("b1", "b2"), imports("b3", "b1")],
    layers: [
      { id: "layer:a", name: "A", description: "api", nodeIds: ["a1", "a2", "a3"] },
      { id: "layer:b", name: "B", description: "data", nodeIds: ["b1", "b2", "b3"] },
    ],
    tour: [],
  };
}

function nodesById(g: KnowledgeGraph) {
  return new Map(g.nodes.map((n) => [n.id, n]));
}

/** Shift every stored x so a table hit is distinguishable from a fresh ELK run. */
function shifted(table: PrecomputedLayouts, dx: number): PrecomputedLayouts {
  const entries: Record<string, number[]> = {};
  for (const [k, flat] of Object.entries(table.entries)) {
    entries[k] = flat.map((v, i) => (i % 2 === 0 ? v + dx : v));
  }
  return { ...table, entries };
}

beforeEach(() => {
  resetPrecomputedLayouts();
});

describe("precomputed layouts", () => {
  it("stores the overview and every layer, and the browser path hits them", async () => {
    const g = graph();
    const table = await precomputeLayouts(g);
    expect(Object.keys(table.entries)).toHaveLength(1 + g.layers.length);

    resetPrecomputedLayouts();
    providePrecomputedLayouts(Promise.resolve(shifted(table, 100000)));

    const overview = buildOverviewElements(summarizeOverview(g, nodesById(g)))!;
    const o = await applyElkLayout(overview.elkInput);
    expect(o.positioned.children.every((c) => (c.x ?? 0) >= 100000)).toBe(true);

    for (const layer of g.layers) {
      const built = buildLayerTopology(g, nodesById(g), layer.id, DEFAULT_LAYER_VIEW_SETTINGS, new Map(), () => {});
      const r = await applyElkLayout(layerStage1ElkInput(built!, new Map()));
      expect(r.positioned.children.length).toBeGreaterThan(0);
      expect(r.positioned.children.every((c) => (c.x ?? 0) >= 100000)).toBe(true);
    }
  });

  it("misses (and runs ELK) when the input differs", async () => {
    const g = graph();
    providePrecomputedLayouts(precomputeLayouts(g).then((t) => shifted(t, 100000)));
    const changed = { ...g, layers: [{ ...g.layers[0], nodeIds: ["a1", "a2"] }, g.layers[1]] };
    const built = buildLayerTopology(changed, nodesById(changed), "layer:a", DEFAULT_LAYER_VIEW_SETTINGS, new Map(), () => {});
    const r = await applyElkLayout(layerStage1ElkInput(built!, new Map()));
    expect(r.positioned.children.every((c) => (c.x ?? 0) < 100000)).toBe(true);
  });

  it("ignores a table from another format version", async () => {
    const table = await precomputeLayouts(graph());
    resetPrecomputedLayouts();
    providePrecomputedLayouts(Promise.resolve({ ...shifted(table, 100000), version: 999 }));
    const g = graph();
    const overview = buildOverviewElements(summarizeOverview(g, nodesById(g)))!;
    const o = await applyElkLayout(overview.elkInput);
    expect(o.positioned.children.every((c) => (c.x ?? 0) < 100000)).toBe(true);
  });

  it("precomputes for the dashboard's initial view settings", () => {
    const s = useDashboardStore.getInitialState();
    expect({
      persona: s.persona,
      focusNodeId: s.focusNodeId,
      nodeTypeFilters: s.nodeTypeFilters,
      detailLevel: s.detailLevel,
      showFunctionsInClassView: s.showFunctionsInClassView,
    }).toEqual(DEFAULT_LAYER_VIEW_SETTINGS);
  });
});

describe("graph manifest", () => {
  it("summarises the overview without node bodies", () => {
    const m = buildGraphManifest(graph());
    expect(isGraphManifest(m)).toBe(true);
    expect(m.nodeCount).toBe(6);
    expect(m.edgeCount).toBe(5);
    expect(m.overview.layers.map((l) => l.fileCount)).toEqual([3, 3]);
    expect(m.overview.layerEdges).toEqual([{ source: "layer:a", target: "layer:b", count: 1 }]);
    // Same summary the dashboard builds from the full graph -> same layout key.
    const g = graph();
    expect(m.overview).toEqual(summarizeOverview(g, nodesById(g)));
  });
});
