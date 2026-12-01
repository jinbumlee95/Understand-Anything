/// <reference lib="webworker" />
import { validateGraph } from "@understand-anything/core/schema";
import { SearchEngine } from "@understand-anything/core/search";
import type { GraphNode } from "@understand-anything/core/types";

/**
 * Graph loader + search worker.
 *
 * `load` fetches, parses and validates the knowledge graph here, off the
 * main thread, posts the validated graph back, then builds the Fuse index
 * from the copy it already has (no second transfer of every node) and
 * warms it with one query so the first real search isn't the slow one.
 *
 * `index` (an existing node list) is the path for graphs that arrive any
 * other way. Fuse costs 50–200 ms per query on a 10k-node graph; running
 * it here keeps typing in the search box at 60 fps.
 */
type Incoming =
  | { kind: "load"; url: string }
  | { kind: "index"; nodes: GraphNode[] }
  | { kind: "search"; id: number; query: string };

let engine: SearchEngine | null = null;
/** Latest query that arrived before the index was ready. */
let waiting: { id: number; query: string } | null = null;

function answer(id: number, query: string): void {
  const results = engine ? engine.search(query) : [];
  self.postMessage({ kind: "results", id, query, results });
}

function setEngine(nodes: GraphNode[]): void {
  engine = new SearchEngine(nodes);
  engine.search("warmup");
  if (waiting) {
    answer(waiting.id, waiting.query);
    waiting = null;
  }
}

async function load(url: string): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error) detail = body.error;
      } catch {
        /* non-JSON error body; keep the status code */
      }
      self.postMessage({ kind: "error", message: detail });
      return;
    }
    const data: unknown = await res.json();
    const result = validateGraph(data);
    self.postMessage({
      kind: "loaded",
      result,
      graphKind: (data as Record<string, unknown> | null)?.kind,
    });
    if (result.success && result.data) setEngine(result.data.nodes);
  } catch (err) {
    self.postMessage({ kind: "error", message: err instanceof Error ? err.message : String(err) });
  }
}

self.onmessage = (event: MessageEvent<Incoming>) => {
  const msg = event.data;
  if (msg.kind === "load") {
    void load(msg.url);
  } else if (msg.kind === "index") {
    setEngine(msg.nodes);
  } else if (engine) {
    answer(msg.id, msg.query);
  } else {
    waiting = { id: msg.id, query: msg.query };
  }
};
