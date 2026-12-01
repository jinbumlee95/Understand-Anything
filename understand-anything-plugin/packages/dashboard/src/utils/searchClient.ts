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

export function canUseWorkers(): boolean {
  return typeof window !== "undefined" && typeof Worker !== "undefined";
}

export function newSearchWorker(): Worker {
  return new Worker(new URL("../workers/search.worker.ts", import.meta.url), {
    type: "module",
  });
}

export function createSearchClient(nodes: GraphNode[]): SearchClient {
  if (!canUseWorkers()) {
    const engine = new SearchEngine(nodes);
    return {
      search: async (query) => engine.search(query),
      dispose: () => {},
    };
  }
  const worker = newSearchWorker();
  worker.postMessage({ kind: "index", nodes });
  return wrapSearchWorker(worker);
}

/** Search through a worker that already holds (or is building) the index. */
export function wrapSearchWorker(worker: Worker): SearchClient {
  let seq = 0;
  const pending = new Map<number, (r: SearchResult[] | null) => void>();
  worker.addEventListener(
    "message",
    (event: MessageEvent<{ kind?: string; id: number; results: SearchResult[] }>) => {
      if (event.data?.kind !== "results") return;
      const { id, results } = event.data;
      const resolve = pending.get(id);
      if (!resolve) return;
      pending.delete(id);
      resolve(id === seq ? results : null);
    },
  );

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
