import { describe, expect, it } from "vitest";
import {
  EMPTY_OVERLAY,
  RECT_STRIDE,
  SEG_STRIDE,
  bezierPoints,
  buildScene,
  hitTest,
} from "../gpu-scene";
import type { Overlay, Palette, RGBA, SceneEdge, SceneNode } from "../gpu-scene";

// Channel values are exact in float32 so buffers compare with toEqual.
const c = (r: number): RGBA => [r, 0, 0, 1];
const palette: Palette = {
  card: c(0.125),
  edge: [0.25, 0, 0, 0.5],
  edgeStrong: c(0.375),
  highlight: c(0.5),
  diffChanged: c(0.625),
  diffAffected: c(0.75),
  nodeFill: () => c(0.875),
  nodeStroke: () => c(0.9375),
  layerFill: () => [1, 0, 0, 0.125],
  layerStroke: () => c(0.0625),
};

const node = (id: string, x: number, y: number, extra: Partial<SceneNode> = {}): SceneNode => ({
  id,
  kind: "node",
  x,
  y,
  w: 100,
  h: 50,
  nodeType: "file",
  ...extra,
});

const container = node("container:a", 0, 0, { kind: "container", w: 400, h: 400, childIds: ["a1"] });
const a1 = node("a1", 20, 20);
const b = node("b", 500, 300);

/** Fill / stroke / min stroke px of rect `i`. */
function rect(rects: Float32Array, i: number) {
  const o = i * RECT_STRIDE;
  return {
    x: rects[o],
    fill: Array.from(rects.subarray(o + 4, o + 8)),
    stroke: Array.from(rects.subarray(o + 8, o + 12)),
    minPx: rects[o + 14],
  };
}

const overlay = (o: Partial<Overlay>): Overlay => ({ ...EMPTY_OVERLAY, ...o });

describe("bezierPoints", () => {
  it("starts at the source handle and ends at the target handle", () => {
    const pts = bezierPoints(10, 20, 300, 400);
    expect(pts.slice(0, 2)).toEqual([10, 20]);
    expect(pts[pts.length - 2]).toBeCloseTo(300);
    expect(pts[pts.length - 1]).toBeCloseTo(400);
    expect(pts.length / 2 - 1).toBeGreaterThanOrEqual(4);
  });

  it("uses a single segment for a straight downward edge", () => {
    expect(bezierPoints(5, 0, 5, 100)).toHaveLength(4);
  });
});

describe("buildScene", () => {
  it("orders containers first so they draw beneath edges and children", () => {
    const scene = buildScene([a1, b, container], [], palette, EMPTY_OVERLAY);
    expect(scene.containerCount).toBe(1);
    expect(scene.ordered.map((n) => n.id)).toEqual(["container:a", "a1", "b"]);
    expect(scene.rects.length).toBe(3 * RECT_STRIDE);
  });

  it("fades unrelated nodes and highlights the selection, like the data-dim CSS", () => {
    const scene = buildScene(
      [a1, b],
      [],
      palette,
      overlay({ selectedId: "a1", related: new Set(["a1"]) }),
    );
    const selected = rect(scene.rects, 0);
    const unrelated = rect(scene.rects, 1);
    expect(selected.stroke).toEqual([...palette.highlight]);
    expect(selected.minPx).toBeGreaterThanOrEqual(2);
    expect(selected.fill[3]).toBe(1);
    expect(unrelated.fill[3]).toBeCloseTo(0.18);
  });

  it("marks a container whose child is related", () => {
    const scene = buildScene(
      [container, a1],
      [],
      palette,
      overlay({ selectedId: "a1", related: new Set(["a1"]) }),
    );
    expect(rect(scene.rects, 0).stroke).toEqual([...palette.highlight]);
  });

  it("fades nodes outside the diff when diff mode is on", () => {
    const scene = buildScene(
      [a1, b],
      [],
      palette,
      overlay({ diffMode: true, changed: new Set(["a1"]) }),
    );
    expect(rect(scene.rects, 0).stroke).toEqual([...palette.diffChanged]);
    expect(rect(scene.rects, 1).fill[3]).toBeCloseTo(0.3);
  });

  it("tessellates edges and emphasises the ones touching the selection", () => {
    const edges: SceneEdge[] = [
      { source: "a1", target: "b", width: 1 },
      { source: "b", target: "missing", width: 1 },
    ];
    const plain = buildScene([a1, b], edges, palette, EMPTY_OVERLAY);
    const segs = plain.segments.length / SEG_STRIDE;
    expect(segs).toBeGreaterThan(1);
    // Edge to an unknown node is skipped, not drawn to the origin.
    expect(plain.segments[0]).toBe(a1.x + a1.w / 2);
    expect(plain.segments[1]).toBe(a1.y + a1.h);

    const sel = buildScene([a1, b], edges, palette, overlay({ selectedId: "a1", related: new Set(["a1", "b"]) }));
    expect(Array.from(sel.segments.subarray(4, 8))).toEqual([...palette.edgeStrong]);
  });
});

describe("hitTest", () => {
  const { ordered } = buildScene([container, a1, b], [], palette, EMPTY_OVERLAY);

  it("prefers a node over the container it sits in", () => {
    expect(hitTest(ordered, 30, 30)?.id).toBe("a1");
  });

  it("falls back to the container on its empty area", () => {
    expect(hitTest(ordered, 300, 300)?.id).toBe("container:a");
  });

  it("returns null on empty canvas", () => {
    expect(hitTest(ordered, 2000, 2000)).toBeNull();
  });
});
