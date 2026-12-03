import type { GraphIssue } from "@understand-anything/core/schema";
import { getLayoutStore, layoutKey } from "./layout-store";
import {
  NODE_WIDTH,
  NODE_HEIGHT,
  ELK_LARGE_GRAPH_THRESHOLD,
  ELK_LARGE_GRAPH_OVERRIDES,
} from "./layout";

export interface ElkChild {
  id: string;
  width?: number;
  height?: number;
  /** Set by ELK after layout; absent on input. Downstream consumers must default. */
  x?: number;
  y?: number;
  children?: ElkChild[];
  parentId?: string;
}

export interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
}

export interface ElkInput {
  id: string;
  children: ElkChild[];
  edges: ElkEdge[];
  layoutOptions?: Record<string, string>;
}

// Keep ELK fallback dimensions in lockstep with the dagre/force NODE
// dimensions in utils/layout.ts so layouts stay collision-consistent
// during the migration.
const DEFAULT_NODE_WIDTH = NODE_WIDTH;
const DEFAULT_NODE_HEIGHT = NODE_HEIGHT;

interface RepairOptions {
  strict?: boolean;
}

interface RepairResult {
  input: ElkInput;
  issues: GraphIssue[];
}

function makeIssue(
  level: GraphIssue["level"],
  category: string,
  message: string,
): GraphIssue {
  return { level, category, message };
}

function maybeThrow(strict: boolean | undefined, issue: GraphIssue): void {
  if (strict) throw new Error(`[ELK repair] ${issue.level}: ${issue.message}`);
}

export function repairElkInput(
  input: ElkInput,
  opts: RepairOptions = {},
): RepairResult {
  const issues: GraphIssue[] = [];
  const strict = opts.strict;

  // 1. ensureNodeDimensions
  let dimsAdded = 0;
  const fillDims = (children: ElkChild[]): ElkChild[] =>
    children.map((c) => {
      const next: ElkChild = { ...c };
      if (next.width == null || next.height == null) {
        next.width = next.width ?? DEFAULT_NODE_WIDTH;
        next.height = next.height ?? DEFAULT_NODE_HEIGHT;
        dimsAdded++;
      }
      if (next.children) next.children = fillDims(next.children);
      return next;
    });
  const childrenA = fillDims(input.children);
  if (dimsAdded > 0) {
    const issue = makeIssue(
      "auto-corrected",
      "elk-missing-dimensions",
      `Set default dimensions on ${dimsAdded} node(s) missing width/height.`,
    );
    issues.push(issue);
    maybeThrow(strict, issue);
  }

  // 2. dedupeNodeIds (per parent)
  let dupesRemoved = 0;
  const dedupe = (children: ElkChild[]): ElkChild[] => {
    const seen = new Set<string>();
    const out: ElkChild[] = [];
    for (const c of children) {
      if (seen.has(c.id)) {
        dupesRemoved++;
        continue;
      }
      seen.add(c.id);
      out.push({
        ...c,
        children: c.children ? dedupe(c.children) : undefined,
      });
    }
    return out;
  };
  const childrenB = dedupe(childrenA);
  if (dupesRemoved > 0) {
    const issue = makeIssue(
      "auto-corrected",
      "elk-duplicate-id",
      `Removed ${dupesRemoved} duplicate child id(s).`,
    );
    issues.push(issue);
    maybeThrow(strict, issue);
  }

  // 3. dropOrphanChildren — children whose parentId references nonexistent parent
  const allIds = new Set<string>();
  const walk = (children: ElkChild[]) => {
    for (const c of children) {
      allIds.add(c.id);
      if (c.children) walk(c.children);
    }
  };
  walk(childrenB);
  let orphanChildren = 0;
  const childrenC = childrenB.filter((c) => {
    if (c.parentId && !allIds.has(c.parentId)) {
      orphanChildren++;
      return false;
    }
    return true;
  });
  if (orphanChildren > 0) {
    const issue = makeIssue(
      "dropped",
      "elk-orphan-parent",
      `Dropped ${orphanChildren} child(ren) with missing parent reference.`,
    );
    issues.push(issue);
    maybeThrow(strict, issue);
  }

  // 4. dropCircularContainment
  const parentOf = new Map<string, string>();
  const fillParents = (children: ElkChild[], parent?: string) => {
    for (const c of children) {
      if (parent) parentOf.set(c.id, parent);
      if (c.children) fillParents(c.children, c.id);
    }
  };
  fillParents(childrenC);
  let cyclesRemoved = 0;
  const isCyclic = (id: string): boolean => {
    const seen = new Set<string>();
    let cur = parentOf.get(id);
    while (cur) {
      if (cur === id || seen.has(cur)) return true;
      seen.add(cur);
      cur = parentOf.get(cur);
    }
    return false;
  };
  const stripCycles = (children: ElkChild[]): ElkChild[] =>
    children
      .filter((c) => {
        if (isCyclic(c.id)) {
          cyclesRemoved++;
          return false;
        }
        return true;
      })
      .map((c) => ({
        ...c,
        children: c.children ? stripCycles(c.children) : undefined,
      }));
  const childrenD = stripCycles(childrenC);
  if (cyclesRemoved > 0) {
    const issue = makeIssue(
      "dropped",
      "elk-containment-cycle",
      `Dropped ${cyclesRemoved} node(s) in containment cycles.`,
    );
    issues.push(issue);
    maybeThrow(strict, issue);
  }

  // 5. dropOrphanEdges — runs last so edges into nodes removed by the
  // cycle pass are dropped too (they used to survive and reach ELK).
  const finalIds = new Set<string>();
  const collect = (children: ElkChild[]) => {
    for (const c of children) {
      finalIds.add(c.id);
      if (c.children) collect(c.children);
    }
  };
  collect(childrenD);
  let orphanEdges = 0;
  const edges = input.edges.filter((e) => {
    const ok = e.sources.every((s) => finalIds.has(s)) &&
      e.targets.every((t) => finalIds.has(t));
    if (!ok) {
      orphanEdges++;
      return false;
    }
    return true;
  });
  if (orphanEdges > 0) {
    const issue = makeIssue(
      "dropped",
      "elk-orphan-edge",
      `Dropped ${orphanEdges} edge(s) referencing nonexistent nodes.`,
    );
    issues.push(issue);
    maybeThrow(strict, issue);
  }

  return {
    input: { ...input, children: childrenD, edges },
    issues,
  };
}

interface ElkLike {
  layout(graph: unknown): Promise<unknown>;
}

interface ElkWorkerApi extends ElkLike {
  knownLayoutAlgorithms(): Promise<unknown>;
}

/**
 * How long the layout worker gets to answer its first message before the
 * dashboard gives up on it and lays out on the main thread instead.
 */
let workerReadyTimeoutMs = 5000;
/** Test hook: shorten the worker readiness timeout. */
export function setElkWorkerReadyTimeout(ms: number): void {
  workerReadyTimeoutMs = ms;
}

/** Reported once, through the first layout that runs after the fallback. */
let pendingFallbackIssue: GraphIssue | null = null;

function loadBundledElk(): Promise<ElkLike> {
  return import("elkjs/lib/elk.bundled.js").then(
    (m) => new (m.default as unknown as new () => ElkLike)(),
  );
}

/**
 * Start ELK in a Web Worker and prove it answers before using it. A worker
 * whose script fails to load never replies, and elk-api has no error path,
 * so without this check every layout would wait forever ("Computing
 * layout…" — what happened when the worker URL resolved to "undefined").
 */
async function startWorkerElk(timeoutMs: number): Promise<ElkLike> {
  const api = await import("elkjs/lib/elk-api.js");
  const ElkApi = api.default as unknown as new (opts: {
    workerUrl: string;
    workerFactory: (url: string) => Worker;
  }) => ElkWorkerApi;
  // `new URL(<relative path>, import.meta.url)` resolves the same way in the
  // dev server and the production build (emitted as an asset). A `?url`
  // import of the bare specifier came back undefined in dev.
  const workerUrl = new URL("../../node_modules/elkjs/lib/elk-worker.min.js", import.meta.url).href;
  let worker: Worker | null = null;
  let rejectOnError: (error: Error) => void = () => {};
  const failed = new Promise<never>((_, reject) => {
    rejectOnError = reject;
  });
  const elk = new ElkApi({
    workerUrl,
    workerFactory: (url) => {
      worker = new Worker(url);
      worker.addEventListener("error", (event) => {
        const message = (event as ErrorEvent).message;
        rejectOnError(new Error(message || "the worker script failed to load"));
      });
      return worker;
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([elk.knownLayoutAlgorithms(), failed, timedOut]);
    return elk;
  } catch (error) {
    (worker as Worker | null)?.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ELK runs inside a Web Worker in the browser so a multi-hundred-ms layered
 * layout never blocks input, pan/zoom, or paint. Node (vitest) has no
 * `Worker`, and a worker that won't start falls back too: both use the
 * in-thread bundled build. Everything is dynamically imported so neither
 * build lands in the main chunk.
 */
let elkPromise: Promise<ElkLike> | null = null;
function getElk(): Promise<ElkLike> {
  if (!elkPromise) {
    const canUseWorker =
      typeof window !== "undefined" && typeof Worker !== "undefined";
    elkPromise = canUseWorker
      ? startWorkerElk(workerReadyTimeoutMs).catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[ELK] layout worker unavailable (${reason}); using the main thread`);
          pendingFallbackIssue = {
            level: "auto-corrected",
            category: "elk-worker-unavailable",
            message:
              `The layout worker could not start (${reason}); graphs are laid out on the ` +
              `main thread instead, so large layers may briefly freeze the page.`,
          };
          return loadBundledElk();
        })
      : loadBundledElk();
  }
  return elkPromise;
}

/**
 * Small LRU of finished layouts keyed by the repaired input. Navigating back
 * to a layer (or toggling a filter off and on again) reuses the previous
 * result instead of paying for ELK again.
 */
const LAYOUT_CACHE_MAX = 32;
const layoutCache = new Map<string, ElkInput>();
function cacheGet(key: string): ElkInput | undefined {
  const hit = layoutCache.get(key);
  if (hit) {
    layoutCache.delete(key);
    layoutCache.set(key, hit);
  }
  return hit;
}
function cacheSet(key: string, value: ElkInput): void {
  layoutCache.set(key, value);
  if (layoutCache.size > LAYOUT_CACHE_MAX) {
    const oldest = layoutCache.keys().next().value;
    if (oldest !== undefined) layoutCache.delete(oldest);
  }
}

function countElkNodes(children: ElkChild[] | undefined): number {
  let n = 0;
  for (const c of children ?? []) n += 1 + countElkNodes(c.children);
  return n;
}

export interface ElkLayoutOptions {
  strict?: boolean;
}

export interface ElkLayoutResult {
  positioned: ElkInput;
  issues: GraphIssue[];
}

export async function applyElkLayout(
  input: ElkInput,
  opts: ElkLayoutOptions = {},
): Promise<ElkLayoutResult> {
  const { input: repairedInput, issues } = repairElkInput(input, opts);
  const repaired =
    countElkNodes(repairedInput.children) > ELK_LARGE_GRAPH_THRESHOLD
      ? {
          ...repairedInput,
          layoutOptions: { ...repairedInput.layoutOptions, ...ELK_LARGE_GRAPH_OVERRIDES },
        }
      : repairedInput;
  const key = JSON.stringify(repaired);
  const cached = cacheGet(key);
  if (cached) return { positioned: cached, issues };
  // Persistent cache (IndexedDB): a reload or reopened dashboard skips ELK.
  const store = getLayoutStore();
  const storeKey = store ? await layoutKey(key).catch(() => null) : null;
  if (store && storeKey) {
    const stored = await store.get(storeKey);
    if (stored) {
      cacheSet(key, stored);
      return { positioned: stored, issues };
    }
  }
  try {
    const elk = await getElk();
    if (pendingFallbackIssue) {
      issues.push(pendingFallbackIssue);
      pendingFallbackIssue = null;
    }
    const positioned = (await elk.layout(repaired)) as ElkInput;
    cacheSet(key, positioned);
    if (store && storeKey) void store.set(storeKey, positioned);
    return { positioned, issues };
  } catch (err) {
    const fatal: GraphIssue = {
      level: "fatal",
      category: "elk-layout-failed",
      message:
        `ELK layout failed: ${err instanceof Error ? err.message : String(err)}. ` +
        `This looks like a dashboard rendering bug — please file an issue with the copied error.`,
    };
    if (opts.strict) throw err;
    return { positioned: { ...repaired, children: [], edges: [] }, issues: [...issues, fatal] };
  }
}
