/**
 * A layout worker that never answers (or fails to load) must not leave the
 * dashboard on "Computing layout…" forever: layout falls back to the main
 * thread and reports it once through the issues list (shown in the warning
 * banner). Regression for the dev-server "worker URL resolved to undefined"
 * hang.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

type Listener = (event: { message?: string }) => void;

class SilentWorker {
  static created = 0;
  static terminated = 0;
  listeners: Listener[] = [];
  onmessage: unknown = null;
  constructor(_url: string) {
    SilentWorker.created++;
  }
  postMessage() {}
  addEventListener(type: string, fn: Listener) {
    if (type === "error") this.listeners.push(fn);
  }
  terminate() {
    SilentWorker.terminated++;
  }
}

class BrokenWorker extends SilentWorker {
  constructor(url: string) {
    super(url);
    setTimeout(() => this.listeners.forEach((fn) => fn({ message: "404 worker script" })), 0);
  }
}

const INPUT = {
  id: "root",
  children: [
    { id: "a", width: 10, height: 10 },
    { id: "b", width: 10, height: 10 },
  ],
  edges: [{ id: "e", sources: ["a"], targets: ["b"] }],
};

async function loadWithWorker(WorkerClass: typeof SilentWorker) {
  vi.resetModules();
  // ELK's bundled build reads globals off `window` (Error, etc.), as in a
  // real browser, so expose the real global object rather than `{}`.
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("Worker", WorkerClass);
  SilentWorker.created = 0;
  SilentWorker.terminated = 0;
  const mod = await import("../elk-layout");
  mod.setElkWorkerReadyTimeout(50);
  return mod;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ELK worker fallback", () => {
  for (const [label, WorkerClass] of [
    ["never answers", SilentWorker],
    ["fails to load", BrokenWorker],
  ] as const) {
    it(`lays out on the main thread when the worker ${label}`, async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { applyElkLayout } = await loadWithWorker(WorkerClass);

      const first = await applyElkLayout(structuredClone(INPUT));
      expect(first.positioned.children).toHaveLength(2);
      expect(first.issues.map((i) => i.category)).toContain("elk-worker-unavailable");
      expect(SilentWorker.created).toBe(1);
      expect(SilentWorker.terminated).toBe(1);

      // Reported once; later layouts just work.
      const second = await applyElkLayout({ ...structuredClone(INPUT), id: "root2" });
      expect(second.positioned.children).toHaveLength(2);
      expect(second.issues.map((i) => i.category)).not.toContain("elk-worker-unavailable");
      expect(SilentWorker.created).toBe(1);
    });
  }
});
