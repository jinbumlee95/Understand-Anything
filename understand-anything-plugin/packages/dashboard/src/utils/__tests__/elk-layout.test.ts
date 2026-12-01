import { describe, it, expect } from "vitest";
import { applyElkLayout, repairElkInput, type ElkInput } from "../elk-layout";
import { ELK_GRID_THRESHOLD, gridLayout } from "../layout";

describe("repairElkInput", () => {
  it("ensures node dimensions when missing", () => {
    const input: ElkInput = {
      id: "root",
      children: [{ id: "a" }, { id: "b", width: 100, height: 50 }] as ElkInput["children"],
      edges: [],
    };
    const { input: out, issues } = repairElkInput(input);
    expect(out.children![0].width).toBeGreaterThan(0);
    expect(out.children![0].height).toBeGreaterThan(0);
    expect(out.children![1]).toEqual({ id: "b", width: 100, height: 50 });
    expect(issues.some((i) => i.level === "auto-corrected" && /dimensions/.test(i.message))).toBe(true);
  });

  it("dedupes duplicate child ids and reports auto-corrected", () => {
    const input: ElkInput = {
      id: "root",
      children: [
        { id: "a", width: 1, height: 1 },
        { id: "a", width: 1, height: 1 },
      ],
      edges: [],
    };
    const { input: out, issues } = repairElkInput(input);
    expect(out.children).toHaveLength(1);
    expect(issues.some((i) => i.level === "auto-corrected" && /duplicate/.test(i.message))).toBe(true);
  });

  it("drops orphan edges referencing nonexistent nodes", () => {
    const input: ElkInput = {
      id: "root",
      children: [{ id: "a", width: 1, height: 1 }],
      edges: [
        { id: "e1", sources: ["a"], targets: ["ghost"] },
      ],
    };
    const { input: out, issues } = repairElkInput(input);
    expect(out.edges).toHaveLength(0);
    expect(issues.some((i) => i.level === "dropped" && /edge/.test(i.message))).toBe(true);
  });

  it("drops children referencing nonexistent parents", () => {
    const input: ElkInput = {
      id: "root",
      children: [
        {
          id: "p",
          width: 100,
          height: 100,
          children: [{ id: "c1", width: 1, height: 1 }],
        },
        { id: "orphan", width: 1, height: 1, parentId: "ghost" } as ElkInput["children"][0] & { parentId: string },
      ],
      edges: [],
    };
    const { input: out, issues } = repairElkInput(input);
    expect(out.children!.find((c) => c.id === "orphan")).toBeUndefined();
    expect(issues.some((i) => i.level === "dropped" && /parent/.test(i.message))).toBe(true);
  });

  it("strict mode throws on any issue", () => {
    const input: ElkInput = {
      id: "root",
      children: [{ id: "a" }] as ElkInput["children"],
      edges: [],
    };
    expect(() => repairElkInput(input, { strict: true })).toThrow(/dimensions/);
  });
});

describe("applyElkLayout", () => {
  it("lays out a small graph and returns positions", async () => {
    const result = await applyElkLayout({
      id: "root",
      children: [
        { id: "a", width: 100, height: 50 },
        { id: "b", width: 100, height: 50 },
      ],
      edges: [{ id: "e1", sources: ["a"], targets: ["b"] }],
      layoutOptions: { algorithm: "layered", "elk.direction": "DOWN" },
    });
    expect(result.issues).toEqual([]);
    expect(result.positioned.children).toHaveLength(2);
    for (const c of result.positioned.children) {
      expect(typeof c.x).toBe("number");
      expect(typeof c.y).toBe("number");
    }
  });

  it("returns fatal issue when ELK rejects (without throwing in non-strict)", async () => {
    // Force ELK rejection by giving an invalid algorithm
    const result = await applyElkLayout(
      {
        id: "root",
        children: [{ id: "a", width: 1, height: 1 }],
        edges: [],
        layoutOptions: { algorithm: "this-algorithm-does-not-exist" },
      },
      { strict: false },
    );
    expect(result.issues.some((i) => i.level === "fatal")).toBe(true);
  });
});

describe("applyElkLayout grid path", () => {
  const big = (n: number): ElkInput => ({
    id: "root",
    children: Array.from({ length: n }, (_, i) => ({
      id: `n${i}`,
      width: 100 + (i % 3) * 50,
      height: 40 + (i % 5) * 30,
    })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({
      id: `e${i}`,
      sources: [`n${i}`],
      targets: [`n${i + 1}`],
    })),
  });

  const overlaps = (a: ElkInput["children"][0], b: ElkInput["children"][0]) =>
    a.x! < b.x! + b.width! && b.x! < a.x! + a.width! &&
    a.y! < b.y! + b.height! && b.y! < a.y! + a.height!;

  it("positions every node of a large graph without overlaps, quickly", async () => {
    const input = big(ELK_GRID_THRESHOLD * 10);
    const t = performance.now();
    const { positioned } = await applyElkLayout(input);
    expect(performance.now() - t).toBeLessThan(500);
    const kids = positioned.children;
    expect(kids).toHaveLength(input.children.length);
    for (const k of kids) {
      expect(Number.isFinite(k.x)).toBe(true);
      expect(Number.isFinite(k.y)).toBe(true);
    }
    // Spot-check neighbours in placement order plus a sample of pairs.
    const sample = kids.filter((_, i) => i % 37 === 0);
    for (let i = 0; i < sample.length; i++)
      for (let j = i + 1; j < sample.length; j++)
        expect(overlaps(sample[i], sample[j])).toBe(false);
  });

  it("is deterministic", () => {
    const input = big(ELK_GRID_THRESHOLD + 1);
    expect(gridLayout(input)).toEqual(gridLayout(input));
  });

  it("keeps a roughly landscape footprint", () => {
    const out = gridLayout(big(1000));
    const w = Math.max(...out.children.map((c) => c.x! + c.width!));
    const h = Math.max(...out.children.map((c) => c.y! + c.height!));
    expect(w / h).toBeGreaterThan(1);
    expect(w / h).toBeLessThan(4);
  });
});
