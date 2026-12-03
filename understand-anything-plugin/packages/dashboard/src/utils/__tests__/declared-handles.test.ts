import { describe, expect, it } from "vitest";
import type { Node } from "@xyflow/react";
import { withDeclaredHandles } from "../layout";

describe("withDeclaredHandles", () => {
  it("declares the layout size as measured", () => {
    const node: Node = { id: "a", position: { x: 0, y: 0 }, data: {}, width: 280, height: 120 };
    expect(withDeclaredHandles([node])[0].measured).toEqual({ width: 280, height: 120 });
  });

  it("declares top-centre target and bottom-centre source handles", () => {
    const node: Node = { id: "a", position: { x: 0, y: 0 }, data: {}, width: 280, height: 120 };
    const [n] = withDeclaredHandles([node]);
    expect(n.handles).toEqual([
      { type: "target", position: "top", x: 137, y: -3, width: 6, height: 6 },
      { type: "source", position: "bottom", x: 137, y: 117, width: 6, height: 6 },
    ]);
  });

  it("leaves unsized nodes and nodes with handles alone", () => {
    const unsized: Node = { id: "a", position: { x: 0, y: 0 }, data: {} };
    const own: Node = { ...unsized, width: 10, height: 10, handles: [] };
    const out = withDeclaredHandles([unsized, own]);
    expect(out[0]).toBe(unsized);
    expect(out[1]).toBe(own);
  });
});
