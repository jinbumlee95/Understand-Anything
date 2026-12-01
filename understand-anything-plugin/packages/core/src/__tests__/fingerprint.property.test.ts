/**
 * Property tests for incremental change classification (fingerprint.ts).
 *
 * The incremental updater skips re-analysis for COSMETIC files, so a
 * structural edit misclassified as COSMETIC silently leaves the graph stale.
 * Soundness (no false COSMETIC) is therefore the property that matters.
 *
 * Regressions covered:
 *   ed984a3  functions compared against their same-owner counterpart
 *   18814d3 / cb08cf1  receiver (owner) changes are structural
 *   19075e0  files without structural analysis are classified conservatively
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { compareFingerprints, type FileFingerprint, type FunctionFingerprint } from "../fingerprint.js";

const RUNS = { numRuns: 500 };

const fnArb: fc.Arbitrary<FunctionFingerprint> = fc.record({
  name: fc.constantFrom("new", "run", "get", "set"),
  owner: fc.constantFrom(undefined, "A", "B"),
  params: fc.array(fc.constantFrom("x", "y", "z: number"), { maxLength: 2 }),
  returnType: fc.constantFrom(undefined, "void", "int"),
  exported: fc.boolean(),
  lineCount: fc.integer({ min: 1, max: 40 }),
}, { requiredKeys: ["name", "params", "exported", "lineCount"] });

const fpArb: fc.Arbitrary<FileFingerprint> = fc.record({
  filePath: fc.constant("src/a.ts"),
  contentHash: fc.constant("h1"),
  functions: fc.array(fnArb, { maxLength: 6 }),
  classes: fc.uniqueArray(
    fc.record({
      name: fc.constantFrom("K", "L", "M"),
      methods: fc.array(fc.constantFrom("m1", "m2"), { maxLength: 2 }),
      properties: fc.array(fc.constantFrom("p1", "p2"), { maxLength: 2 }),
      exported: fc.boolean(),
      lineCount: fc.integer({ min: 1, max: 50 }),
    }),
    { selector: (c) => c.name, maxLength: 3 },
  ),
  imports: fc.array(fc.record({ source: fc.constantFrom("./x", "./y", "lib"), specifiers: fc.array(fc.constantFrom("a", "b"), { maxLength: 2 }) }), { maxLength: 3 }),
  exports: fc.array(fc.constantFrom("run", "K", "get"), { maxLength: 3 }),
  totalLines: fc.integer({ min: 1, max: 200 }),
  hasStructuralAnalysis: fc.constant(true),
});

/** A single structural edit plus a description, applied to a copy. */
type Edit = { name: string; apply: (fp: FileFingerprint) => FileFingerprint | null };
const edits: Edit[] = [
  { name: "add function", apply: (fp) => ({ ...fp, functions: [...fp.functions, { name: "brandNew", params: [], exported: false, lineCount: 3 }] }) },
  { name: "remove a function", apply: (fp) => (fp.functions.length ? { ...fp, functions: fp.functions.slice(1) } : null) },
  { name: "add an overload of an existing function", apply: (fp) => (fp.functions.length ? { ...fp, functions: [...fp.functions, { ...fp.functions[0], params: [...fp.functions[0].params, "extra"] }] } : null) },
  { name: "change params", apply: (fp) => (fp.functions.length ? { ...fp, functions: fp.functions.map((f, i) => (i === 0 ? { ...f, params: [...f.params, "q"] } : f)) } : null) },
  { name: "change owner", apply: (fp) => (fp.functions.length ? { ...fp, functions: fp.functions.map((f, i) => (i === 0 ? { ...f, owner: f.owner === "Z" ? "Y" : "Z" } : f)) } : null) },
  { name: "toggle export", apply: (fp) => (fp.functions.length ? { ...fp, functions: fp.functions.map((f, i) => (i === 0 ? { ...f, exported: !f.exported } : f)) } : null) },
  { name: "add class", apply: (fp) => ({ ...fp, classes: [...fp.classes, { name: "Fresh", methods: [], properties: [], exported: false, lineCount: 1 }] }) },
  { name: "add method", apply: (fp) => (fp.classes.length ? { ...fp, classes: fp.classes.map((c, i) => (i === 0 ? { ...c, methods: [...c.methods, "added"] } : c)) } : null) },
  { name: "add import", apply: (fp) => ({ ...fp, imports: [...fp.imports, { source: "./new", specifiers: [] }] }) },
  { name: "add export", apply: (fp) => ({ ...fp, exports: [...fp.exports, "added"] }) },
];

describe("compareFingerprints", () => {
  it("identical fingerprints are NONE", () => {
    fc.assert(fc.property(fpArb, (fp) => {
      expect(compareFingerprints(fp, structuredClone(fp)).changeLevel).toBe("NONE");
    }), RUNS);
  });

  it("same structure, different content is COSMETIC (when ownership is known)", () => {
    fc.assert(fc.property(fpArb, (fp) => {
      expect(compareFingerprints(fp, { ...structuredClone(fp), contentHash: "h2" }).changeLevel).toBe("COSMETIC");
    }), RUNS);
  });

  it("is sound: any single structural edit is STRUCTURAL", () => {
    fc.assert(
      fc.property(fpArb, fc.constantFrom(...edits), (fp, edit) => {
        const changed = edit.apply(structuredClone(fp));
        fc.pre(changed !== null);
        const result = compareFingerprints(fp, { ...changed!, contentHash: "h2" });
        expect(result.changeLevel, edit.name).toBe("STRUCTURAL");
      }),
      RUNS,
    );
  });

  it("change level is symmetric", () => {
    fc.assert(fc.property(fpArb, fpArb, (a, b) => {
      const ab = compareFingerprints(a, { ...b, contentHash: "h2" }).changeLevel;
      const ba = compareFingerprints({ ...b, contentHash: "h2" }, a).changeLevel;
      expect(ab).toBe(ba);
    }), RUNS);
  });

  it("files without structural analysis are always STRUCTURAL on change (19075e0)", () => {
    fc.assert(fc.property(fpArb, (fp) => {
      const r = compareFingerprints({ ...fp, hasStructuralAnalysis: false }, { ...fp, contentHash: "h2" });
      expect(r.changeLevel).toBe("STRUCTURAL");
    }), RUNS);
  });
});
