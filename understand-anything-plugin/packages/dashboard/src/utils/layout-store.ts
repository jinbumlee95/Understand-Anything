import type { ElkChild, ElkInput } from "./elk-layout";

/**
 * Persistent ELK layout cache (IndexedDB), behind the in-memory LRU in
 * `applyElkLayout`.
 *
 * Laying out a big layer takes ELK over a second in the worker. The result is
 * a pure function of the layout input, so it is stored under a hash of that
 * input. Reopening the dashboard, or a layer after a reload, skips ELK. A
 * changed graph produces a different input and therefore a different key, so
 * nothing needs invalidating; old entries age out once the store holds
 * `MAX_ENTRIES`.
 *
 * Every failure (no IndexedDB in Node or in a locked-down browser, quota,
 * a blocked open) degrades to a cache miss: layout just runs as before.
 */

/** Bump when the layout pipeline changes in a way the input doesn't capture. */
const VERSION = 1;
const DB_NAME = "ua-layout-cache";
const STORE = "layouts";
const MAX_ENTRIES = 64;

export interface LayoutStore {
  get(key: string): Promise<ElkInput | undefined>;
  set(key: string, value: ElkInput): Promise<void>;
}

interface Entry {
  k: string;
  v: ElkInput;
  /** Last use, for eviction. */
  t: number;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** SHA-256 of the versioned input, hex. Keeps keys small for 100 KB inputs. */
export async function layoutKey(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(`v${VERSION}:${input}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Only node geometry is read back from a layout (`mergeElkPositions`, Stage 2
 * container sizing); ELK's edge routes are dropped so entries stay small.
 */
export function compactLayout(layout: ElkInput): ElkInput {
  const strip = (n: ElkChild): ElkChild => ({
    id: n.id,
    ...(n.x != null ? { x: n.x } : {}),
    ...(n.y != null ? { y: n.y } : {}),
    ...(n.width != null ? { width: n.width } : {}),
    ...(n.height != null ? { height: n.height } : {}),
    ...(n.parentId != null ? { parentId: n.parentId } : {}),
    ...(n.children ? { children: n.children.map(strip) } : {}),
  });
  return {
    id: layout.id,
    children: layout.children.map(strip),
    edges: layout.edges.map((e) => ({ id: e.id, sources: e.sources, targets: e.targets })),
  };
}

export function createIndexedDbLayoutStore(factory: IDBFactory): LayoutStore {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const open = () => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: "k" });
        store.createIndex("t", "t");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("layout cache open blocked"));
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
    return dbPromise;
  };

  return {
    async get(key) {
      try {
        const db = await open();
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const entry = (await request(store.get(key))) as Entry | undefined;
        if (entry) store.put({ ...entry, t: Date.now() });
        await done(tx);
        return entry?.v;
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      try {
        const db = await open();
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        store.put({ k: key, v: compactLayout(value), t: Date.now() } satisfies Entry);
        const count = await request(store.count());
        if (count > MAX_ENTRIES) {
          // Oldest first by last use.
          let excess = count - MAX_ENTRIES;
          const cursorReq = store.index("t").openCursor();
          await new Promise<void>((resolve, reject) => {
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor || excess <= 0) return resolve();
              cursor.delete();
              excess--;
              cursor.continue();
            };
            cursorReq.onerror = () => reject(cursorReq.error);
          });
        }
        await done(tx);
      } catch {
        // Quota or a closed database: the layout simply isn't remembered.
      }
    },
  };
}

let defaultStore: LayoutStore | null | undefined;

/** The browser's store, or null where IndexedDB / SubtleCrypto are missing. */
export function getLayoutStore(): LayoutStore | null {
  if (defaultStore === undefined) {
    defaultStore =
      typeof indexedDB !== "undefined" && typeof crypto !== "undefined" && crypto.subtle
        ? createIndexedDbLayoutStore(indexedDB)
        : null;
  }
  return defaultStore;
}

/** Tests: swap in a store (or null to disable persistence). */
export function setLayoutStore(store: LayoutStore | null): void {
  defaultStore = store;
}
