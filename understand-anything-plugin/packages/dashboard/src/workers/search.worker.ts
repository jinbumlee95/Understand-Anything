/// <reference lib="webworker" />
import { SearchEngine } from "@understand-anything/core/search";
import type { GraphNode } from "@understand-anything/core/types";

/**
 * Fuse.js over name/tags/summary costs 50–200 ms per query on a 10k-node
 * graph. Running it here keeps typing in the search box at 60 fps; the main
 * thread only receives the (small) ranked id list.
 */
type Incoming =
  | { kind: "index"; nodes: GraphNode[] }
  | { kind: "search"; id: number; query: string };

let engine: SearchEngine | null = null;

self.onmessage = (event: MessageEvent<Incoming>) => {
  const msg = event.data;
  if (msg.kind === "index") {
    engine = new SearchEngine(msg.nodes);
    return;
  }
  const results = engine ? engine.search(msg.query) : [];
  self.postMessage({ id: msg.id, query: msg.query, results });
};
