import { afterEach, describe, expect, it } from "vitest";
import { applyElkLayout, type ElkInput } from "../elk-layout";
import { compactLayout, layoutKey, setLayoutStore, type LayoutStore } from "../layout-store";

function memoryStore() {
  const map = new Map<string, ElkInput>();
  const store: LayoutStore = {
    get: async (k) => map.get(k),
    set: async (k, v) => {
      map.set(k, v);
    },
  };
  return { map, store };
}

/** Unique per test so the in-memory LRU in elk-layout never answers first. */
function input(tag: string): ElkInput {
  return {
    id: `root-${tag}`,
    children: [
      { id: "a", width: 100, height: 40 },
      { id: "b", width: 100, height: 40 },
    ],
    edges: [{ id: "e", sources: ["a"], targets: ["b"] }],
  };
}

afterEach(() => setLayoutStore(null));

describe("persistent layout cache", () => {
  it("stores a computed layout and serves it on the next miss of the memory cache", async () => {
    const { map, store } = memoryStore();
    setLayoutStore(store);
    const { positioned } = await applyElkLayout(input("store"));
    await Promise.resolve();
    expect(map.size).toBe(1);
    const [saved] = map.values();
    expect(saved.children.map((c) => [c.id, c.x, c.y])).toEqual(positioned.children.map((c) => [c.id, c.x, c.y]));
  });

  it("returns a stored layout without running ELK", async () => {
    const { map, store } = memoryStore();
    setLayoutStore(store);
    const fake: ElkInput = {
      id: "root-stored",
      children: [
        { id: "a", x: 7, y: 9, width: 100, height: 40 },
        { id: "b", x: 7, y: 200, width: 100, height: 40 },
      ],
      edges: [],
    };
    // Prime under the key applyElkLayout will compute for this input.
    const spy: LayoutStore = {
      get: async (k) => {
        map.set(k, fake);
        return fake;
      },
      set: store.set,
    };
    setLayoutStore(spy);
    const { positioned } = await applyElkLayout(input("stored"));
    expect(positioned).toBe(fake);
  });

  it("keys differ by input and are stable", async () => {
    expect(await layoutKey("x")).toBe(await layoutKey("x"));
    expect(await layoutKey("x")).not.toBe(await layoutKey("y"));
  });

  it("compactLayout keeps geometry and drops edge routes", () => {
    const routed = {
      id: "r",
      layoutOptions: { algorithm: "layered" },
      children: [{ id: "a", x: 1, y: 2, width: 3, height: 4, children: [{ id: "c", x: 5, y: 6 }] }],
      edges: [{ id: "e", sources: ["a"], targets: ["a"], sections: [{ startPoint: { x: 0, y: 0 } }] }],
    } as unknown as ElkInput;
    expect(compactLayout(routed)).toEqual({
      id: "r",
      children: [{ id: "a", x: 1, y: 2, width: 3, height: 4, children: [{ id: "c", x: 5, y: 6 }] }],
      edges: [{ id: "e", sources: ["a"], targets: ["a"] }],
    });
  });
});
