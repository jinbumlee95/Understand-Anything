import { validateGraph, type ValidationResult } from "@understand-anything/core/schema";
import {
  canUseWorkers,
  newSearchWorker,
  wrapSearchWorker,
  type SearchClient,
} from "./searchClient";

export interface LoadedGraph {
  result: ValidationResult;
  /** The raw graph's `kind` field ("knowledge" for knowledge-base graphs). */
  graphKind?: unknown;
  /** Worker that already holds the graph and is indexing it for search. */
  searchClient?: SearchClient;
}

type WorkerReply =
  | { kind: "loaded"; result: ValidationResult; graphKind?: unknown }
  | { kind: "error"; message: string }
  | { kind: "results" };

/**
 * Fetch, parse and validate the knowledge graph. In the browser all three
 * run in the search worker, which keeps the graph and indexes it, so the
 * main thread only pays for receiving the validated copy. Rejects with the
 * server's error message on a non-2xx response.
 */
export function loadGraph(url: string): Promise<LoadedGraph> {
  if (!canUseWorkers()) return loadOnMainThread(url);
  const worker = newSearchWorker();
  return new Promise<LoadedGraph>((resolve, reject) => {
    let settled = false;
    const onMessage = (event: MessageEvent<WorkerReply>) => {
      const msg = event.data;
      if (msg.kind === "results" || settled) return;
      settled = true;
      worker.removeEventListener("message", onMessage);
      if (msg.kind === "error") {
        worker.terminate();
        reject(new Error(msg.message));
        return;
      }
      if (!msg.result.success) worker.terminate();
      resolve({
        result: msg.result,
        graphKind: msg.graphKind,
        searchClient: msg.result.success ? wrapSearchWorker(worker) : undefined,
      });
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      // A worker that can't start (blocked, broken asset) must not leave
      // the dashboard without a graph.
      loadOnMainThread(url).then(resolve, reject);
    });
    worker.postMessage({ kind: "load", url: new URL(url, window.location.href).href });
  });
}

async function loadOnMainThread(url: string): Promise<LoadedGraph> {
  const res = await fetch(url);
  // Guard res.ok before parsing. Without this, a serving/config failure
  // returns a 404 JSON error body that gets parsed and handed to
  // validateGraph, which reports misleading project-metadata errors instead
  // of the real cause (see issues #288, #406).
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) detail = body.error;
    } catch {
      /* non-JSON error body; keep the status code */
    }
    throw new Error(detail);
  }
  const data: unknown = await res.json();
  return {
    result: validateGraph(data),
    graphKind: (data as Record<string, unknown> | null)?.kind,
  };
}
