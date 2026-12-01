/**
 * Property tests for graph validation (schema.ts).
 *
 * Each property encodes a bug class that was fixed before, plus the
 * invariants every caller of validateGraph relies on. Generators deliberately
 * mix canonical values, known LLM aliases, case variants, nulls, wrong types
 * and dangling references, because those are what analyzer output contains.
 *
 * Regressions covered:
 *   1a16b0f  LLM type aliases must normalize before validation
 *   fd0df15  "tests" must never become "tested_by" (that inverts direction)
 *   07473de  componentSet must survive sanitize lowercasing in design graphs
 *   d09e0b5  "page" means article outside design graphs, page inside them
 *   d79e3c8  malformed top-level collections are fatal, never a silent pass
 *   8876eec  no dangling edge may survive validation
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  validateGraph,
  EdgeTypeSchema,
  GraphNodeSchema,
  NODE_TYPE_ALIASES,
  EDGE_TYPE_ALIASES,
  COMPLEXITY_ALIASES,
  DIRECTION_ALIASES,
} from "../schema.js";

const NODE_TYPES = (GraphNodeSchema.shape.type as unknown as { options: string[] }).options;
const EDGE_TYPES = EdgeTypeSchema.options as readonly string[];
const COMPLEXITIES = ["simple", "moderate", "complex"];
const DIRECTIONS = ["forward", "backward", "bidirectional"];

const RUNS = { numRuns: 400 };

/** A string drawn from canonical values, aliases, case variants and noise. */
function enumish(canonical: readonly string[], aliases: Record<string, string>) {
  const base = fc.constantFrom(...canonical, ...Object.keys(aliases));
  return fc.oneof(
    { weight: 6, arbitrary: base },
    { weight: 2, arbitrary: base.map((s) => s.toUpperCase()) },
    { weight: 1, arbitrary: fc.string({ maxLength: 8 }) },
    { weight: 1, arbitrary: fc.constantFrom("constructor", "toString", "__proto__", "hasOwnProperty") },
    { weight: 1, arbitrary: fc.constantFrom(null, undefined, 42, "") },
  );
}

const idPool = fc.constantFrom("a", "b", "c", "d", "e", "f");

const nodeArb = fc.record(
  {
    id: idPool,
    type: enumish(NODE_TYPES, NODE_TYPE_ALIASES),
    name: fc.oneof(fc.string({ maxLength: 6 }), fc.constant(undefined)),
    summary: fc.oneof(fc.string({ maxLength: 10 }), fc.constant(null)),
    tags: fc.oneof(fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 }), fc.constant(null)),
    complexity: enumish(COMPLEXITIES, COMPLEXITY_ALIASES),
    filePath: fc.oneof(fc.string({ maxLength: 8 }), fc.constant(null)),
  },
  { requiredKeys: ["id"] },
);

const edgeArb = fc.record(
  {
    source: fc.oneof(idPool, fc.constant("missing")),
    target: fc.oneof(idPool, fc.constant("missing")),
    type: enumish(EDGE_TYPES, EDGE_TYPE_ALIASES),
    direction: enumish(DIRECTIONS, DIRECTION_ALIASES),
    weight: fc.oneof(
      fc.double({ min: -2, max: 3, noNaN: true }),
      fc.constantFrom("0.3", "abc", null, undefined),
    ),
  },
  { requiredKeys: ["source", "target"] },
);

const project = {
  name: "p",
  languages: ["typescript"],
  frameworks: [],
  description: "d",
  analyzedAt: "2026-01-01",
  gitCommitHash: "abc",
};

const graphArb = fc.record({
  version: fc.constant("1.0.0"),
  kind: fc.constantFrom(undefined, "codebase", "knowledge", "design"),
  project: fc.constant(project),
  nodes: fc.array(fc.oneof({ weight: 9, arbitrary: nodeArb }, { weight: 1, arbitrary: fc.constant(null) }), {
    maxLength: 8,
  }),
  edges: fc.array(edgeArb, { maxLength: 10 }),
  layers: fc.array(
    fc.record({ id: fc.string({ maxLength: 3 }), name: fc.string(), description: fc.string(), nodeIds: fc.array(fc.oneof(idPool, fc.constant("missing"))) }),
    { maxLength: 3 },
  ),
  tour: fc.array(
    fc.record({ order: fc.nat(5), title: fc.string(), description: fc.string(), nodeIds: fc.array(fc.oneof(idPool, fc.constant("missing"))) }),
    { maxLength: 3 },
  ),
});

describe("validateGraph — properties", () => {
  it("never throws, whatever the input", () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), graphArb as fc.Arbitrary<unknown>), (input) => {
        validateGraph(input);
      }),
      RUNS,
    );
  });

  it("success output is canonical and referentially closed", () => {
    fc.assert(
      fc.property(graphArb, (input) => {
        const r = validateGraph(input);
        if (!r.success) return;
        const g = r.data!;
        const ids = new Set(g.nodes.map((n) => n.id));
        for (const n of g.nodes) {
          expect(NODE_TYPES).toContain(n.type);
          expect(COMPLEXITIES).toContain(n.complexity);
          expect(Array.isArray(n.tags)).toBe(true);
          expect(typeof n.summary).toBe("string");
        }
        for (const e of g.edges) {
          expect(ids.has(e.source) && ids.has(e.target)).toBe(true); // 8876eec
          expect(EDGE_TYPES).toContain(e.type);
          expect(DIRECTIONS).toContain(e.direction);
          expect(e.weight).toBeGreaterThanOrEqual(0);
          expect(e.weight).toBeLessThanOrEqual(1);
        }
        for (const l of g.layers) for (const id of l.nodeIds) expect(ids.has(id)).toBe(true);
        for (const s of g.tour) for (const id of s.nodeIds) expect(ids.has(id)).toBe(true);
      }),
      RUNS,
    );
  });

  it("never reports a prototype member as an alias target", () => {
    fc.assert(
      fc.property(graphArb, (input) => {
        for (const issue of validateGraph(input).issues) {
          expect(issue.message).not.toMatch(/function |\[native code\]/);
        }
      }),
      RUNS,
    );
  });

  it("never invents nodes or edges", () => {
    fc.assert(
      fc.property(graphArb, (input) => {
        const r = validateGraph(input);
        if (!r.success) return;
        expect(r.data!.nodes.length).toBeLessThanOrEqual(input.nodes.length);
        expect(r.data!.edges.length).toBeLessThanOrEqual(input.edges.length);
      }),
      RUNS,
    );
  });

  // Counterexample found by this property: validateGraph used to drop
  // `kind`, so re-validating a design graph turned "page" into "article".
  it("is idempotent for every graph kind", () => {
    fc.assert(
      fc.property(graphArb, (input) => {
        const first = validateGraph(input);
        if (!first.success) return;
        const second = validateGraph(first.data);
        expect(second.success).toBe(true);
        expect(second.data).toEqual(first.data);
      }),
      RUNS,
    );
  });

  it("every alias maps to the canonical value regardless of case (1a16b0f)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(EDGE_TYPE_ALIASES)),
        fc.boolean(),
        (alias, upper) => {
          const r = validateGraph({
            project,
            nodes: [
              { id: "a", type: "file", name: "a", summary: "", tags: [], complexity: "simple" },
              { id: "b", type: "file", name: "b", summary: "", tags: [], complexity: "simple" },
            ],
            edges: [{ source: "a", target: "b", type: upper ? alias.toUpperCase() : alias, direction: "forward", weight: 0.5 }],
          });
          expect(r.data!.edges[0]?.type).toBe(EDGE_TYPE_ALIASES[alias]);
        },
      ),
      RUNS,
    );
  });

  it('"tests" never turns into tested_by (fd0df15)', () => {
    expect(EDGE_TYPE_ALIASES.tests).not.toBe("tested_by");
    const r = validateGraph({
      project,
      nodes: [
        { id: "a", type: "file", name: "a", summary: "", tags: [], complexity: "simple" },
        { id: "b", type: "file", name: "b", summary: "", tags: [], complexity: "simple" },
      ],
      edges: [{ source: "a", target: "b", type: "tests", direction: "forward", weight: 0.5 }],
    });
    expect(r.data?.edges.some((e) => e.type === "tested_by")).toBe(false);
  });

  it("componentSet survives in any case inside design graphs (07473de)", () => {
    fc.assert(
      fc.property(fc.constantFrom("componentSet", "COMPONENTSET", "componentset", "ComponentSet"), (t) => {
        const r = validateGraph({
          kind: "design",
          project,
          nodes: [{ id: "a", type: t, name: "a", summary: "", tags: [], complexity: "simple" }],
        });
        expect(r.data?.nodes[0]?.type).toBe("componentSet");
      }),
    );
  });

  it('"page" is article outside design graphs and page inside them (d09e0b5)', () => {
    for (const kind of [undefined, "codebase", "knowledge", "design"]) {
      const r = validateGraph({
        kind,
        project,
        nodes: [{ id: "a", type: "page", name: "a", summary: "", tags: [], complexity: "simple" }],
      });
      expect(r.data?.nodes[0]?.type).toBe(kind === "design" ? "page" : "article");
    }
  });

  it("non-array top-level collections are fatal (d79e3c8)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("nodes", "edges", "layers", "tour"),
        fc.oneof(fc.object(), fc.string(), fc.integer()),
        (key, bad) => {
          const r = validateGraph({
            project,
            nodes: [{ id: "a", type: "file", name: "a", summary: "", tags: [], complexity: "simple" }],
            [key]: bad,
          });
          expect(r.success).toBe(false);
          expect(r.fatal).toBeTruthy();
        },
      ),
    );
  });
});
