/**
 * Model-based property test for the dashboard store: random sequences of
 * navigation, tour, focus and container actions must keep the store's
 * invariants after every step.
 *
 * Regressions covered:
 *   7764a84  container caches reset whenever the active layer changes
 *   f58f0ed  pendingFocusContainer cleared on layer/state resets
 *   4b86c69  tour steps land in the layer of their first node
 *   (history) navigation history stays bounded and goBack undoes a move
 */
import { beforeEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import type { GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import { useDashboardStore } from "../store";

const node = (id: string): GraphNode => ({ id, type: "file", name: id, summary: "", tags: [], complexity: "simple" });

const GRAPH: KnowledgeGraph = {
  version: "1.0.0",
  project: { name: "p", languages: [], frameworks: [], description: "", analyzedAt: "", gitCommitHash: "" },
  nodes: ["a1", "a2", "b1", "b2", "c1", "orphan"].map(node),
  edges: [],
  layers: [
    { id: "layer:a", name: "A", description: "", nodeIds: ["a1", "a2"] },
    { id: "layer:b", name: "B", description: "", nodeIds: ["b1", "b2"] },
    { id: "layer:c", name: "C", description: "", nodeIds: ["c1", "a1"] },
  ],
  tour: [
    { order: 2, title: "two", description: "", nodeIds: ["b1"] },
    { order: 1, title: "one", description: "", nodeIds: ["a2"] },
    { order: 3, title: "three", description: "", nodeIds: ["orphan"] },
  ],
};
const IDS = GRAPH.nodes.map((n) => n.id);
const LAYERS = GRAPH.layers.map((l) => l.id);
const FIRST_LAYER = new Map<string, string>();
for (const l of GRAPH.layers) for (const id of l.nodeIds) if (!FIRST_LAYER.has(id)) FIRST_LAYER.set(id, l.id);

type Cmd = { name: string; run: () => void };
const s = () => useDashboardStore.getState();

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  fc.constantFrom(...IDS, null).map((id) => ({ name: `selectNode(${id})`, run: () => s().selectNode(id) })),
  fc.constantFrom(...IDS).map((id) => ({ name: `navigateToNodeInLayer(${id})`, run: () => s().navigateToNodeInLayer(id) })),
  fc.constantFrom(...LAYERS).map((id) => ({ name: `drillIntoLayer(${id})`, run: () => s().drillIntoLayer(id) })),
  fc.constant({ name: "navigateToOverview", run: () => s().navigateToOverview() }),
  fc.constant({ name: "goBackNode", run: () => s().goBackNode() }),
  fc.nat(60).map((i) => ({ name: `navigateToHistoryIndex(${i})`, run: () => s().navigateToHistoryIndex(i) })),
  fc.constant({ name: "startTour", run: () => s().startTour() }),
  fc.constant({ name: "nextTourStep", run: () => s().nextTourStep() }),
  fc.constant({ name: "prevTourStep", run: () => s().prevTourStep() }),
  fc.constant({ name: "stopTour", run: () => s().stopTour() }),
  fc.integer({ min: -1, max: 4 }).map((i) => ({ name: `setTourStep(${i})`, run: () => s().setTourStep(i) })),
  fc.constantFrom("container:x", "container:y").map((c) => ({
    name: `toggleContainer+layout(${c})`,
    run: () => {
      s().toggleContainer(c);
      s().setContainerLayout(c, new Map([["a1", { x: 0, y: 0 }]]), { width: 300, height: 200 });
    },
  })),
  fc.constantFrom(...IDS, null).map((id) => ({ name: `setFocusNode(${id})`, run: () => s().setFocusNode(id) })),
  fc.constantFrom("non-technical", "junior", "experienced" as const).map((p) => ({
    name: `setPersona(${p})`,
    run: () => s().setPersona(p as "junior"),
  })),
);

describe("dashboard store — random action sequences", () => {
  beforeEach(() => s().setGraph(GRAPH));

  it("keeps navigation, tour and container-cache invariants after every action", () => {
    fc.assert(
      fc.property(fc.array(cmd, { minLength: 1, maxLength: 40 }), (cmds) => {
        s().setGraph(GRAPH);
        s().stopTour();
        for (const c of cmds) {
          const before = s();
          c.run();
          const after = s();
          const ctx = `after ${c.name} in [${cmds.map((x) => x.name).join(", ")}]`;

          expect(after.nodeHistory.length, ctx).toBeLessThanOrEqual(50);
          if (after.selectedNodeId !== null) expect(IDS, ctx).toContain(after.selectedNodeId);
          for (const id of after.nodeHistory) expect(IDS, ctx).toContain(id);
          expect(after.navigationLevel === "overview", ctx).toBe(after.activeLayerId === null);
          if (after.activeLayerId !== null) expect(LAYERS, ctx).toContain(after.activeLayerId);

          // Container ids collide across layers, so a layer change must drop
          // every cache keyed by them (7764a84, f58f0ed).
          if (after.activeLayerId !== before.activeLayerId) {
            expect(after.containerLayoutCache.size, ctx).toBe(0);
            expect(after.containerSizeMemory.size, ctx).toBe(0);
            expect(after.expandedContainers.size, ctx).toBe(0);
            expect(after.pendingFocusContainer, ctx).toBe(null);
          }
          // Every cached layout belongs to an expanded container or was
          // measured in this layer; never more caches than containers seen.
          expect(after.containerLayoutCache.size, ctx).toBeLessThanOrEqual(2);

          // Moving to a tour step shows the layer of its first node
          // (4b86c69). A no-op move (prev at the first step) leaves the
          // user wherever they navigated to.
          const stepMoved =
            after.tourHighlightedNodeIds !== before.tourHighlightedNodeIds && after.tourHighlightedNodeIds.length > 0;
          if (stepMoved) {
            const layer = FIRST_LAYER.get(after.tourHighlightedNodeIds[0]);
            if (layer) expect(after.activeLayerId, ctx).toBe(layer);
          }
          if (!after.tourActive && c.name === "stopTour") {
            expect(after.tourHighlightedNodeIds, ctx).toEqual([]);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("goBackNode undoes selecting a different node", () => {
    fc.assert(
      fc.property(fc.constantFrom(...IDS), fc.constantFrom(...IDS), (x, y) => {
        fc.pre(x !== y);
        s().setGraph(GRAPH);
        s().selectNode(x);
        s().selectNode(y);
        s().goBackNode();
        expect(s().selectedNodeId).toBe(x);
      }),
    );
  });

  it("history never grows past 50 entries", () => {
    s().setGraph(GRAPH);
    for (let i = 0; i < 200; i++) s().selectNode(IDS[i % IDS.length]);
    expect(s().nodeHistory.length).toBe(50);
  });
});
