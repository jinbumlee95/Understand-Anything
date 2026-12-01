/**
 * Property tests for the dashboard's pure graph utilities.
 *
 * Regressions covered:
 *   787ec9d  container clustering must not depend on input order
 *   (agg)    container edge keys must not collide when ids contain the
 *            separator ("X Y" + "Z" vs "X" + "Y Z")
 *   #102     layer filtering is any-layer-wins
 *   (elk)    ELK input repair must leave a structurally valid input
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { GraphEdge, GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import { deriveContainers } from "../containers";
import { aggregateContainerEdges, aggregateLayerEdges } from "../edgeAggregation";
import { filterEdges, filterNodes } from "../filters";
import { repairElkInput, type ElkChild, type ElkInput } from "../elk-layout";
import {
  ALL_COMPLEXITIES,
  ALL_EDGE_CATEGORIES,
  ALL_NODE_TYPES,
  type FilterState,
} from "../../store";

const RUNS = { numRuns: 300 };

const folders = ["src/auth", "src/api", "src/ui", "lib", "test", ""];
const fileNodeArb = fc
  .uniqueArray(
    fc.tuple(fc.constantFrom(...folders), fc.constantFrom("a", "b", "c", "d", "e", "f", "g")),
    { selector: ([d, n]) => `${d}/${n}`, maxLength: 14 },
  )
  .map((pairs) =>
    pairs.map(([d, n]): GraphNode => {
      const filePath = d ? `${d}/${n}.ts` : `${n}.ts`;
      return {
        id: `file:${filePath}`,
        type: "file",
        name: `${n}.ts`,
        filePath,
        summary: "",
        tags: [],
        complexity: "simple",
      };
    }),
  );

const graphArb = fileNodeArb.chain((nodes) =>
  fc
    .array(fc.tuple(fc.nat(), fc.nat(), fc.constantFrom("imports", "calls")), { maxLength: 30 })
    .map((pairs) => ({
      nodes,
      edges: nodes.length
        ? pairs
            .map(([s, t, type]): GraphEdge => ({
              source: nodes[s % nodes.length].id,
              target: nodes[t % nodes.length].id,
              type: type as GraphEdge["type"],
              direction: "forward",
              weight: 0.5,
            }))
            .filter((e) => e.source !== e.target)
        : [],
    })),
);

function canonical(result: ReturnType<typeof deriveContainers>) {
  return {
    containers: result.containers
      .map((c) => `${c.id}=${c.name}=${[...c.nodeIds].sort().join(",")}`)
      .sort(),
    ungrouped: [...result.ungrouped].sort(),
  };
}

describe("deriveContainers", () => {
  it("partitions the input: every node exactly once, nothing invented", () => {
    fc.assert(
      fc.property(graphArb, ({ nodes, edges }) => {
        const r = deriveContainers(nodes, edges);
        const seen = [...r.containers.flatMap((c) => c.nodeIds), ...r.ungrouped];
        expect([...seen].sort()).toEqual(nodes.map((n) => n.id).sort());
        expect(new Set(r.containers.map((c) => c.id)).size).toBe(r.containers.length);
        if (nodes.length >= 3) for (const c of r.containers) expect(c.nodeIds.length).toBeGreaterThan(1);
      }),
      RUNS,
    );
  });

  it("does not depend on node or edge order (787ec9d)", () => {
    fc.assert(
      fc.property(
        graphArb.chain((g) =>
          fc.tuple(
            fc.constant(g),
            fc.shuffledSubarray(g.nodes, { minLength: g.nodes.length, maxLength: g.nodes.length }),
            fc.shuffledSubarray(g.edges, { minLength: g.edges.length, maxLength: g.edges.length }),
          ),
        ),
        ([g, nodes2, edges2]) => {
          const a = canonical(deriveContainers(g.nodes, g.edges));
          const b = canonical(deriveContainers(nodes2, edges2));
          expect(b).toEqual(a);
        },
      ),
      RUNS,
    );
  });

  it("projecting onto a basis also partitions and is order-independent", () => {
    fc.assert(
      fc.property(
        graphArb.chain((g) =>
          fc.tuple(
            fc.constant(g),
            fc.shuffledSubarray(g.nodes, { minLength: g.nodes.length, maxLength: g.nodes.length }),
          ),
        ),
        ([g, shuffled]) => {
          const basis = { nodes: g.nodes, edges: g.edges };
          const a = deriveContainers(g.nodes, g.edges, [], "Cluster", basis);
          const b = deriveContainers(shuffled, g.edges, [], "Cluster", { nodes: shuffled, edges: g.edges });
          const seen = [...a.containers.flatMap((c) => c.nodeIds), ...a.ungrouped];
          expect([...seen].sort()).toEqual(g.nodes.map((n) => n.id).sort());
          expect(canonical(b)).toEqual(canonical(a));
        },
      ),
      RUNS,
    );
  });
});

describe("aggregateContainerEdges", () => {
  const ids = fc.constantFrom("X", "Y", "X Y", "Y Z", "Z", "1:X", "X|Y");
  it("conserves edges and never merges distinct container pairs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom("n1", "n2", "n3", "n4", "n5", "nX"), fc.constantFrom("n1", "n2", "n3", "n4", "n5", "nX")), { maxLength: 30 }),
        fc.dictionary(fc.constantFrom("n1", "n2", "n3", "n4", "n5"), ids),
        (pairs, mapping) => {
          const edges = pairs.map(([s, t]) => ({ source: s, target: t, type: "imports", direction: "forward", weight: 1 }) as GraphEdge);
          const n2c = new Map(Object.entries(mapping));
          const r = aggregateContainerEdges(edges, n2c);
          const mapped = edges.filter((e) => n2c.has(e.source) && n2c.has(e.target));
          const interTotal = r.interContainerAggregated.reduce((a, x) => a + x.count, 0);
          expect(r.intraContainer.length + interTotal).toBe(mapped.length);
          const keys = r.interContainerAggregated.map((x) => JSON.stringify([x.sourceContainerId, x.targetContainerId]));
          expect(new Set(keys).size).toBe(keys.length);
          for (const x of r.interContainerAggregated) {
            const expected = mapped.filter(
              (e) => n2c.get(e.source) === x.sourceContainerId && n2c.get(e.target) === x.targetContainerId,
            ).length;
            expect(x.count).toBe(expected);
          }
        },
      ),
      RUNS,
    );
  });
});

describe("aggregateLayerEdges", () => {
  it("merges both directions and conserves cross-layer edges", () => {
    fc.assert(
      fc.property(graphArb, fc.array(fc.nat(2), { maxLength: 14 }), ({ nodes, edges }, layerPicks) => {
        const layers = ["L0", "L1", "L2"].map((id, li) => ({
          id,
          name: id,
          description: "",
          nodeIds: nodes.filter((_, i) => (layerPicks[i] ?? 0) === li).map((n) => n.id),
        }));
        const graph = { nodes, edges, layers, tour: [] } as unknown as KnowledgeGraph;
        const r = aggregateLayerEdges(graph);
        const layerOf = new Map(layers.flatMap((l) => l.nodeIds.map((id) => [id, l.id] as const)));
        const cross = edges.filter((e) => layerOf.get(e.source) !== layerOf.get(e.target));
        expect(r.reduce((a, x) => a + x.count, 0)).toBe(cross.length);
        const pairs = r.map((x) => [x.sourceLayerId, x.targetLayerId].sort().join("|"));
        expect(new Set(pairs).size).toBe(pairs.length);
      }),
      RUNS,
    );
  });
});

describe("filters", () => {
  const all = (): FilterState => ({
    nodeTypes: new Set(ALL_NODE_TYPES),
    complexities: new Set(ALL_COMPLEXITIES),
    layerIds: new Set(),
    edgeCategories: new Set(ALL_EDGE_CATEGORIES),
  });

  it("the default filter is the identity", () => {
    fc.assert(
      fc.property(graphArb, ({ nodes, edges }) => {
        const kept = filterNodes(nodes, new Map(), all());
        expect(kept).toEqual(nodes);
        const ids = new Set(kept.map((n) => n.id));
        expect(filterEdges(edges, ids, all())).toEqual(edges);
      }),
      RUNS,
    );
  });

  it("is monotone: allowing more never removes nodes", () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.subarray([...ALL_COMPLEXITIES]),
        fc.subarray([...ALL_COMPLEXITIES]),
        ({ nodes }, a, extra) => {
          const narrow = { ...all(), complexities: new Set(a) };
          const wide = { ...all(), complexities: new Set([...a, ...extra]) };
          const n1 = new Set(filterNodes(nodes, new Map(), narrow).map((n) => n.id));
          const n2 = new Set(filterNodes(nodes, new Map(), wide).map((n) => n.id));
          for (const id of n1) expect(n2.has(id)).toBe(true);
        },
      ),
      RUNS,
    );
  });

  it("layer filter is any-layer-wins (#102)", () => {
    fc.assert(
      fc.property(fileNodeArb, fc.array(fc.subarray(["L1", "L2", "L3"]), { maxLength: 14 }), fc.subarray(["L1", "L2", "L3"], { minLength: 1 }), (nodes, memberships, selected) => {
        const index = new Map(nodes.map((n, i) => [n.id, new Set(memberships[i] ?? [])]));
        const kept = new Set(filterNodes(nodes, index, { ...all(), layerIds: new Set(selected) }).map((n) => n.id));
        for (const n of nodes) {
          const any = [...(index.get(n.id) ?? [])].some((l) => selected.includes(l));
          expect(kept.has(n.id)).toBe(any);
        }
      }),
      RUNS,
    );
  });
});

describe("repairElkInput", () => {
  const childArb: fc.Arbitrary<ElkChild> = fc.letrec((tie) => ({
    child: fc.record(
      {
        id: fc.constantFrom("a", "b", "c", "d", "e"),
        width: fc.oneof(fc.constant(undefined), fc.nat(300)),
        height: fc.oneof(fc.constant(undefined), fc.nat(300)),
        children: fc.oneof({ depthSize: "small" }, fc.constant(undefined), fc.array(tie("child") as fc.Arbitrary<ElkChild>, { maxLength: 3 })),
      },
      { requiredKeys: ["id"] },
    ),
  })).child as fc.Arbitrary<ElkChild>;

  const inputArb: fc.Arbitrary<ElkInput> = fc.record({
    id: fc.constant("root"),
    children: fc.array(childArb, { maxLength: 6 }),
    edges: fc.array(
      fc.record({ id: fc.string({ maxLength: 3 }), sources: fc.array(fc.constantFrom("a", "b", "c", "x"), { minLength: 1, maxLength: 2 }), targets: fc.array(fc.constantFrom("a", "b", "c", "y"), { minLength: 1, maxLength: 2 }) }),
      { maxLength: 6 },
    ),
  });

  function walk(children: ElkChild[] | undefined, visit: (c: ElkChild, siblings: ElkChild[]) => void) {
    for (const c of children ?? []) {
      visit(c, children!);
      walk(c.children, visit);
    }
  }

  it("output has dimensions everywhere and unique sibling ids", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const { input: out } = repairElkInput(input);
        walk(out.children, (c, siblings) => {
          expect(typeof c.width).toBe("number");
          expect(typeof c.height).toBe("number");
          expect(siblings.filter((s) => s.id === c.id).length).toBe(1);
        });
      }),
      RUNS,
    );
  });

  it("edges only reference nodes that exist", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const { input: out } = repairElkInput(input);
        const ids = new Set<string>();
        walk(out.children, (c) => ids.add(c.id));
        for (const e of out.edges) {
          for (const s of e.sources) expect(ids.has(s)).toBe(true);
          for (const t of e.targets) expect(ids.has(t)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it("is idempotent: repairing a repaired input reports nothing", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const once = repairElkInput(input).input;
        const twice = repairElkInput(once);
        expect(twice.issues).toEqual([]);
        expect(twice.input).toEqual(once);
      }),
      RUNS,
    );
  });
});
