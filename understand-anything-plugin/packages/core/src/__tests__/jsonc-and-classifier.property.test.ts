/**
 * Property tests for the JSONC stripper and the incremental update classifier.
 *
 * Regressions covered:
 *   7dae33d  JSONC parsing must not corrupt string contents / ranges
 *   8976a15  line comments ending in "\r" (CRLF files) must be stripped
 *   34bab67  update class must use both before and after inventories, so a
 *            deletion that empties a top-level directory is an architecture
 *            change
 *   3189170  literal backslashes in POSIX paths are not directory separators
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { stripJsoncSyntax } from "../plugins/parsers/json-parser.js";
import { classifyUpdate } from "../change-classifier.js";
import type { ChangeAnalysis } from "../fingerprint.js";

const RUNS = { numRuns: 400 };

// ── JSONC ─────────────────────────────────────────────────────────────────

/** Strings that look like comment syntax are the dangerous case. */
const trickyString = fc.oneof(
  fc.string(),
  fc.constantFrom("//", "/*", "*/", "a // b", "x /* y */ z", "http://x", "\\", '"', ",]", ",}", "\r\n"),
);
const jsonValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    trickyString,
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(trickyString, tie("value"), { maxKeys: 4 }),
  ),
})).value;

const comment = fc.oneof(
  fc.constant(""),
  fc.constant(" "),
  fc.constantFrom("\n", "\r\n", "\r"),
  fc.string({ maxLength: 6 }).map((s) => `// ${s.replace(/[\r\n]/g, "")}\n`),
  fc.string({ maxLength: 6 }).map((s) => `// ${s.replace(/[\r\n]/g, "")}\r\n`),
  fc.string({ maxLength: 6 }).map((s) => `/* ${s.replace(/\*\//g, "")} */`),
  // Old-Mac line endings: a line comment terminated by a bare "\r" (8976a15).
  fc.string({ maxLength: 6 }).map((s) => `// ${s.replace(/[\r\n]/g, "")}\r`),
);

/** Serialize with random comments between tokens and random trailing commas. */
function jsoncOf(v: unknown, gap: () => string, trailing: () => boolean): string {
  if (Array.isArray(v)) {
    const items = v.map((x) => gap() + jsoncOf(x, gap, trailing) + gap());
    return `[${items.join(",")}${items.length && trailing() ? "," + gap() : ""}]`;
  }
  if (v !== null && typeof v === "object") {
    const items = Object.entries(v).map(
      ([k, x]) => `${gap()}${JSON.stringify(k)}${gap()}:${gap()}${jsoncOf(x, gap, trailing)}${gap()}`,
    );
    return `{${items.join(",")}${items.length && trailing() ? "," + gap() : ""}}`;
  }
  return JSON.stringify(v);
}

describe("stripJsoncSyntax", () => {
  it("leaves plain JSON semantically unchanged, in any formatting", () => {
    fc.assert(
      fc.property(jsonValue, fc.constantFrom(0, 2, "\t"), (v, indent) => {
        const text = JSON.stringify(v, null, indent);
        expect(JSON.parse(stripJsoncSyntax(text))).toEqual(JSON.parse(text));
      }),
      RUNS,
    );
  });

  it("removes comments and trailing commas without touching values", () => {
    fc.assert(
      fc.property(
        jsonValue,
        fc.infiniteStream(comment),
        fc.infiniteStream(fc.boolean()),
        (v, comments, commas) => {
          const it = comments[Symbol.iterator]();
          const ct = commas[Symbol.iterator]();
          const text = jsoncOf(v, () => it.next().value as string, () => ct.next().value as boolean);
          expect(JSON.parse(stripJsoncSyntax(text))).toEqual(JSON.parse(JSON.stringify(v)));
        },
      ),
      RUNS,
    );
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const once = stripJsoncSyntax(s);
        // A second pass may only differ when the first exposed new syntax,
        // which cannot happen for its own output on valid JSON; check JSON.
        try {
          JSON.parse(once);
        } catch {
          return;
        }
        expect(stripJsoncSyntax(once)).toBe(once);
      }),
      RUNS,
    );
  });
});

// ── classifyUpdate ────────────────────────────────────────────────────────

const dir = fc.constantFrom("src", "lib", "test", "docs");
const file = fc.tuple(dir, fc.constantFrom("a", "b", "c", "d", "e"), fc.constantFrom(".ts", ".py")).map(
  ([d, n, e]) => `${d}/${n}${e}`,
);
const files = fc.uniqueArray(file, { maxLength: 20 });

function analysis(parts: Partial<ChangeAnalysis>): ChangeAnalysis {
  return {
    fileChanges: [],
    newFiles: [],
    deletedFiles: [],
    structurallyChangedFiles: [],
    cosmeticOnlyFiles: [],
    unchangedFiles: [],
    ...parts,
  };
}

/** Split an inventory into disjoint change buckets plus files added after. */
const scenario = fc
  .record({ before: files, added: files, picks: fc.array(fc.nat(3), { maxLength: 20 }) })
  .map(({ before, added, picks }) => {
    const deleted: string[] = [];
    const structural: string[] = [];
    const cosmetic: string[] = [];
    before.forEach((f, i) => {
      const p = picks[i] ?? 3;
      if (p === 0) deleted.push(f);
      else if (p === 1) structural.push(f);
      else if (p === 2) cosmetic.push(f);
    });
    const newFiles = added.filter((f) => !before.includes(f));
    const after = [...before.filter((f) => !deleted.includes(f)), ...newFiles];
    return { before, after, deleted, structural, cosmetic, newFiles };
  });

describe("classifyUpdate", () => {
  it("decision is internally consistent", () => {
    fc.assert(
      fc.property(scenario, fc.nat(200), (s, extraTotal) => {
        const a = analysis({
          newFiles: s.newFiles,
          deletedFiles: s.deleted,
          structurallyChangedFiles: s.structural,
          cosmeticOnlyFiles: s.cosmetic,
        });
        const total = s.before.length + extraTotal;
        const d = classifyUpdate(a, total, s.before, s.after);
        const count = s.newFiles.length + s.deleted.length + s.structural.length;

        expect(d.action === "SKIP").toBe(count === 0);
        if (count > 30) expect(d.action).toBe("FULL_UPDATE");
        const heavy = d.action === "ARCHITECTURE_UPDATE" || d.action === "FULL_UPDATE";
        expect(d.rerunArchitecture).toBe(heavy);
        expect(d.rerunTour).toBe(heavy);
        if (d.action !== "SKIP") {
          expect(new Set(d.filesToReanalyze)).toEqual(new Set([...s.structural, ...s.newFiles]));
        }
        for (const f of d.filesToReanalyze) {
          expect(s.deleted).not.toContain(f);
          expect(s.cosmetic).not.toContain(f);
        }
      }),
      RUNS,
    );
  });

  it("emptying a top-level directory is an architecture change (34bab67)", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom("a", "b", "c"), { minLength: 1 }), (names) => {
        const gone = names.map((n) => `legacy/${n}.ts`);
        const before = ["src/main.ts", ...gone];
        const after = ["src/main.ts"];
        const d = classifyUpdate(analysis({ deletedFiles: gone }), 100, before, after);
        expect(d.action).toBe("ARCHITECTURE_UPDATE");
      }),
    );
  });

  it("changes inside existing directories stay partial when few", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom("a", "b", "c", "d"), { minLength: 1, maxLength: 4 }), (names) => {
        const changed = names.map((n) => `src/${n}.ts`);
        const before = ["src/main.ts", "lib/x.ts", ...changed];
        const d = classifyUpdate(analysis({ structurallyChangedFiles: changed }), 100, before, before);
        expect(d.action).toBe("PARTIAL_UPDATE");
      }),
    );
  });

  it("a POSIX filename containing a backslash is not a new directory (3189170)", () => {
    if (process.platform === "win32") return;
    const before = ["src/main.ts"];
    const added = ["src/we\\ird.ts"];
    const d = classifyUpdate(analysis({ newFiles: added }), 100, before, [...before, ...added]);
    expect(d.action).toBe("PARTIAL_UPDATE");
  });
});
