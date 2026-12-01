import { SearchEngine } from "@understand-anything/core/search";
import type { SearchResult } from "@understand-anything/core/search";
import type { GraphNode } from "@understand-anything/core/types";

/**
 * Off-main-thread search. `search()` resolves with the results for the most
 * recent query only; superseded queries resolve to `null` so callers can
 * drop them. Falls back to an in-thread engine where `Worker` is missing
 * (vitest / SSR).
 */
export interface SearchClient {
  search(query: string): Promise<SearchResult[] | null>;
  dispose(): void;
}

export function createSearchClient(nodes: GraphNode[]): SearchClient {
  const canUseWorker = typeof window !== "undefined" && typeof Worker !== "undefined";
  if (!canUseWorker) {
    const engine = new SearchEngine(nodes);
    return {
      search: async (query) => engine.search(query),
      dispose: () => {},
    };
  }

  const worker = new Worker(new URL("../workers/search.worker.ts", import.meta.url), {
    type: "module",
  });
  worker.postMessage({ kind: "index", nodes });
  let seq = 0;
  const pending = new Map<number, (r: SearchResult[] | null) => void>();
  worker.onmessage = (event: MessageEvent<{ id: number; results: SearchResult[] }>) => {
    const { id, results } = event.data;
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    resolve(id === seq ? results : null);
  };

  return {
    search(query) {
      const id = ++seq;
      // Anything still in flight is now stale.
      for (const [pid, resolve] of pending) {
        resolve(null);
        pending.delete(pid);
      }
      return new Promise((resolve) => {
        pending.set(id, resolve);
        worker.postMessage({ kind: "search", id, query });
      });
    },
    dispose() {
      for (const resolve of pending.values()) resolve(null);
      pending.clear();
      worker.terminate();
    },
  };
}
