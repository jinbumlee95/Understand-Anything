/// <reference types="vitest" />
import { defineConfig, searchForWorkspaceRoot, type UserConfig } from "vite";
import { createRequire } from "module";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import zlib from "zlib";
import type { IncomingMessage, ServerResponse } from "http";
import {
  getGraphFreshnessBatch,
  type GraphFreshnessInput,
  type GraphFreshnessResult,
} from "../core/src/staleness";
import {
  LAYOUT_TABLE_VERSION,
  buildGraphManifest,
  precomputeLayouts,
  validatedGraph,
} from "./src/precompute";

// Generate a one-time token when the server process starts.
// This token is printed to the terminal and must be in the URL
// to fetch knowledge-graph.json or diff-overlay.json.
const ACCESS_TOKEN = process.env.UNDERSTAND_ACCESS_TOKEN || crypto.randomBytes(16).toString("hex");
const MAX_SOURCE_FILE_BYTES = 1024 * 1024;

// Legacy directory first — projects analyzed before the `.ua` rename keep
// their existing `.understand-anything/` data.
const UA_DIR_CANDIDATES = [".understand-anything", ".ua"];

function graphFileCandidates(fileName: string): string[] {
  const graphDir = process.env.GRAPH_DIR;
  const roots = [
    ...(graphDir ? [graphDir] : []),
    process.cwd(),
    path.resolve(process.cwd(), "../../.."),
  ];
  return roots.flatMap((root) =>
    UA_DIR_CANDIDATES.map((dir) => path.resolve(root, dir, fileName)),
  );
}

function findGraphFile(fileName: string): string | null {
  return graphFileCandidates(fileName).find((candidate) => fs.existsSync(candidate)) ?? null;
}

function projectRootFromGraphFile(candidate: string): string {
  return path.dirname(path.dirname(candidate));
}

function normalizeGraphPath(filePath: string, projectRoot: string): string | null {
  const rawPath = path.isAbsolute(filePath)
    ? filePath.startsWith(projectRoot)
      ? path.relative(projectRoot, filePath)
      : null
    : filePath;
  if (rawPath === null) return null;
  const normalized = path.normalize(rawPath);
  if (
    !normalized ||
    normalized === "." ||
    normalized.includes("\0") ||
    normalized === ".." ||
    normalized.startsWith(`..${path.sep}`) ||
    path.isAbsolute(normalized)
  ) {
    return null;
  }
  return normalized.split(path.sep).join("/");
}

function graphFilePathSet(graphFile: string, projectRoot: string): Set<string> {
  const allowed = new Set<string>();
  try {
    const raw = JSON.parse(fs.readFileSync(graphFile, "utf-8")) as {
      nodes?: Array<Record<string, unknown>>;
    };
    for (const node of raw.nodes ?? []) {
      if (typeof node.filePath !== "string") continue;
      const normalized = normalizeGraphPath(node.filePath, projectRoot);
      if (normalized) allowed.add(normalized);
    }
  } catch {
    return allowed;
  }
  return allowed;
}

function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const byExt: Record<string, string> = {
    bash: "bash",
    c: "c",
    cc: "cpp",
    cpp: "cpp",
    cs: "csharp",
    css: "css",
    go: "go",
    h: "c",
    hpp: "cpp",
    html: "markup",
    java: "java",
    js: "javascript",
    jsx: "jsx",
    json: "json",
    md: "markdown",
    mjs: "javascript",
    py: "python",
    rb: "ruby",
    rs: "rust",
    sh: "bash",
    ts: "typescript",
    tsx: "tsx",
    txt: "text",
    yaml: "yaml",
    yml: "yaml",
  };
  return byExt[ext] ?? "text";
}

interface GraphBody {
  mtimeMs: number;
  size: number;
  body: Buffer;
  etag: string;
  gzip: Buffer | null;
  br: Buffer | null;
  /** knowledge-graph.json only: overview summary for first paint. */
  manifest: Buffer | null;
  /** knowledge-graph.json only: precomputed layout table (see precompute.ts). */
  layouts: Promise<Buffer | null> | null;
}

/**
 * Load the persisted layout table beside the graph when it was computed
 * from this exact file, otherwise compute it (in-process, yielding between
 * layouts) and persist it as `layouts.json` next to the graph.
 */
async function loadOrComputeLayouts(
  graphFile: string,
  graph: NonNullable<ReturnType<typeof validatedGraph>>,
  graphSha: string,
): Promise<Buffer | null> {
  const file = path.join(path.dirname(graphFile), "layouts.json");
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf-8")) as { version?: number; graphSha?: string };
    if (saved.version === LAYOUT_TABLE_VERSION && saved.graphSha === graphSha) {
      return Buffer.from(JSON.stringify(saved));
    }
  } catch {
    /* missing or unreadable: compute below */
  }
  const out = JSON.stringify({ ...(await precomputeLayouts(graph)), graphSha });
  try {
    fs.writeFileSync(file, out);
  } catch {
    /* read-only data dir: serve from memory */
  }
  return Buffer.from(out);
}

function sendJsonBuffer(req: IncomingMessage, res: ServerResponse, buf: Buffer) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Vary", "Accept-Encoding");
  if (buf.length > 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
    res.setHeader("Content-Encoding", "gzip");
    res.end(zlib.gzipSync(buf, { level: 6 }));
  } else {
    res.end(buf);
  }
}

/** Resolve within `ms`, or with null. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
}

/**
 * Sanitised graph bodies, compressed once per file version. Re-parsing and
 * re-stringifying a 16 MB graph on every request cost hundreds of ms, and
 * gzip cuts the transfer ~14x. `bin/viewer.mjs` mirrors this.
 */
const graphBodyCache = new Map<string, GraphBody>();

function sanitisedGraphBody(candidate: string): GraphBody {
  const stat = fs.statSync(candidate);
  const hit = graphBodyCache.get(candidate);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit;
  const text = fs.readFileSync(candidate, "utf-8");
  const raw = JSON.parse(text) as {
    nodes?: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };

  // FIX 2 — sanitise absolute file paths before sending the JSON.
  // Nodes can contain filePath values like /Users/alice/company/src/auth.ts.
  // We convert those to relative paths (src/auth.ts) so the developer's
  // home directory and company directory layout are not leaked.
  const projectRoot = projectRootFromGraphFile(candidate);
  if (Array.isArray(raw.nodes)) {
    raw.nodes = raw.nodes.map((node) => {
      if (typeof node.filePath !== "string") return node;
      const abs = node.filePath;
      // Only relativise paths that actually sit inside projectRoot.
      // Leave external or already-relative paths untouched.
      const rel = abs.startsWith(projectRoot)
        ? abs.slice(projectRoot.length).replace(/^[\\/]/, "")
        : path.isAbsolute(abs)
        ? path.basename(abs) // absolute but outside root — use filename only
        : abs;              // already relative — keep as-is
      return { ...node, filePath: rel };
    });
  }

  const body = Buffer.from(JSON.stringify(raw));
  const entry: GraphBody = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    body,
    etag: `"${crypto.createHash("sha1").update(body).digest("base64url")}"`,
    gzip: null,
    br: null,
    manifest: null,
    layouts: null,
  };
  if (path.basename(candidate) === "knowledge-graph.json") {
    // The browser validates too; manifest and layout keys must come from
    // the same (validated, sanitised) data it will hold.
    const graph = validatedGraph(raw);
    if (graph) {
      entry.manifest = Buffer.from(
        JSON.stringify(buildGraphManifest(graph)),
      );
      const sha = crypto.createHash("sha1").update(text).digest("hex");
      entry.layouts = loadOrComputeLayouts(candidate, graph, sha).catch(() => null);
    }
  }
  graphBodyCache.set(candidate, entry);
  return entry;
}

function sendGraphBody(req: IncomingMessage, res: ServerResponse, entry: GraphBody) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("ETag", entry.etag);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Vary", "Accept-Encoding");
  if (req.headers["if-none-match"] === entry.etag) {
    res.statusCode = 304;
    res.end();
    return;
  }
  const accept = String(req.headers["accept-encoding"] ?? "");
  if (/\bbr\b/.test(accept)) {
    entry.br ??= zlib.brotliCompressSync(entry.body, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
    });
    res.setHeader("Content-Encoding", "br");
    res.end(entry.br);
  } else if (/\bgzip\b/.test(accept)) {
    entry.gzip ??= zlib.gzipSync(entry.body, { level: 6 });
    res.setHeader("Content-Encoding", "gzip");
    res.end(entry.gzip);
  } else {
    res.end(entry.body);
  }
}

function sendJson(res: import("http").ServerResponse, statusCode: number, payload: unknown) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

function rejectFileRequest(message: string, statusCode = 400) {
  return { statusCode, payload: { error: message } };
}

function readSourceFile(url: URL) {
  const requestedPath = url.searchParams.get("path") ?? "";
  if (!requestedPath) return rejectFileRequest("Missing path");
  if (requestedPath.includes("\0")) return rejectFileRequest("Invalid path");
  if (path.isAbsolute(requestedPath)) return rejectFileRequest("Absolute paths are not allowed");

  const normalizedPath = path.normalize(requestedPath);
  if (
    normalizedPath === "." ||
    normalizedPath.startsWith(`..${path.sep}`) ||
    normalizedPath === ".." ||
    path.isAbsolute(normalizedPath)
  ) {
    return rejectFileRequest("Path must stay inside the project");
  }

  const graphFile = findGraphFile("knowledge-graph.json");
  if (!graphFile) {
    return rejectFileRequest("No knowledge graph found. Run /understand first.", 404);
  }

  const projectRoot = projectRootFromGraphFile(graphFile);
  const absoluteFile = path.resolve(projectRoot, normalizedPath);
  const relativeToRoot = path.relative(projectRoot, absoluteFile);
  if (
    !relativeToRoot ||
    relativeToRoot.startsWith(`..${path.sep}`) ||
    relativeToRoot === ".." ||
    path.isAbsolute(relativeToRoot)
  ) {
    return rejectFileRequest("Path must stay inside the project");
  }
  const safeRelativePath = relativeToRoot.split(path.sep).join("/");
  if (!graphFilePathSet(graphFile, projectRoot).has(safeRelativePath)) {
    return rejectFileRequest("File is not in the knowledge graph", 404);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absoluteFile);
  } catch {
    return rejectFileRequest("File not found", 404);
  }

  if (!stat.isFile()) return rejectFileRequest("Path is not a file");
  if (stat.size > MAX_SOURCE_FILE_BYTES) {
    return rejectFileRequest("File is too large to preview", 413);
  }

  const buffer = fs.readFileSync(absoluteFile);
  if (buffer.includes(0)) return rejectFileRequest("Binary files cannot be previewed", 415);

  const content = buffer.toString("utf8");
  return {
    statusCode: 200,
    payload: {
      path: safeRelativePath,
      language: detectLanguage(relativeToRoot),
      content,
      sizeBytes: buffer.byteLength,
      lineCount: content.length === 0 ? 0 : content.split(/\r\n|\n|\r/).length,
    },
  };
}

export interface DashboardFreshnessReport {
  graphs: {
    knowledge: GraphFreshnessResult;
    domain?: GraphFreshnessResult;
  };
}

function readGraphMetadata(graphFile: string): GraphFreshnessInput {
  const graph = JSON.parse(fs.readFileSync(graphFile, "utf-8")) as {
    project?: {
      gitCommitHash?: unknown;
      analyzedAt?: unknown;
    };
  };
  return {
    graphCommitHash:
      typeof graph.project?.gitCommitHash === "string"
        ? graph.project.gitCommitHash
        : undefined,
    lastAnalyzedAt:
      typeof graph.project?.analyzedAt === "string"
        ? graph.project.analyzedAt
        : undefined,
  };
}

export async function readGraphFreshness() {
  const graphFile = findGraphFile("knowledge-graph.json");
  if (!graphFile) {
    return rejectFileRequest("No knowledge graph found. Run /understand first.", 404);
  }

  const domainGraphFile = path.join(path.dirname(graphFile), "domain-graph.json");
  let knowledgeInput: GraphFreshnessInput;
  let domainInput: GraphFreshnessInput | undefined;
  try {
    knowledgeInput = readGraphMetadata(graphFile);
    domainInput = fs.existsSync(domainGraphFile)
      ? readGraphMetadata(domainGraphFile)
      : undefined;
  } catch {
    return rejectFileRequest("Failed to read graph file", 500);
  }

  const projectRoot = projectRootFromGraphFile(graphFile);
  let graphs: DashboardFreshnessReport["graphs"];
  if (domainInput) {
    graphs = await getGraphFreshnessBatch(projectRoot, {
      knowledge: knowledgeInput,
      domain: domainInput,
    });
  } else {
    const result = await getGraphFreshnessBatch(projectRoot, {
      knowledge: knowledgeInput,
    });
    graphs = { knowledge: result.knowledge };
  }

  return {
    statusCode: 200,
    payload: { graphs } satisfies DashboardFreshnessReport,
  };
}

type DashboardDataMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) => void;

export function createDashboardDataMiddleware(
  accessToken: string,
): DashboardDataMiddleware {
  return (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1:5173");
    if (url.pathname !== "/staleness.json") {
      next();
      return;
    }

    res.setHeader("Cache-Control", "no-store");

    if (url.searchParams.get("token") !== accessToken) {
      sendJson(res, 403, { error: "Forbidden: missing or invalid token" });
      return;
    }

    void readGraphFreshness()
      .then((result) => sendJson(res, result.statusCode, result.payload))
      .catch(() => {
        sendJson(res, 500, { error: "Failed to read graph freshness" });
      });
  };
}

/**
 * All data endpoints except /staleness.json. Exported so the test harness
 * exercises exactly what the dev server serves (review #6).
 */
export function createDataEndpointsMiddleware(
  accessToken: string,
): DashboardDataMiddleware {
  return (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1:5173");
    const pathname = url.pathname;
    const isProtectedEndpoint =
      pathname === "/knowledge-graph.json" ||
      pathname === "/domain-graph.json" ||
      pathname === "/diff-overlay.json" ||
      pathname === "/meta.json" ||
      pathname === "/config.json" ||
      pathname === "/code-lessons.json" ||
      pathname === "/graph-manifest.json" ||
      pathname === "/layouts.json" ||
      pathname === "/file-content.json";

    if (!isProtectedEndpoint) {
      next();
      return;
    }

    // FIX 3 — require the one-time token on all data endpoints.
    // Requests without a matching ?token= get a 403.
    if (url.searchParams.get("token") !== accessToken) {
      sendJson(res, 403, { error: "Forbidden: missing or invalid token" });
      return;
    }

    if (pathname === "/file-content.json") {
      const result = readSourceFile(url);
      sendJson(res, result.statusCode, result.payload);
      return;
    }

    if (pathname === "/config.json") {
      const configCandidates = graphFileCandidates("config.json");
      for (const candidate of configCandidates) {
        if (fs.existsSync(candidate)) {
          try {
            const raw = JSON.parse(fs.readFileSync(candidate, "utf-8"));
            sendJson(res, 200, raw);
            return;
          } catch {
            sendJson(res, 500, { error: "Failed to read config file" });
            return;
          }
        }
      }
      sendJson(res, 200, { autoUpdate: false, outputLanguage: "en" });
      return;
    }

    if (pathname === "/graph-manifest.json" || pathname === "/layouts.json") {
      const graphFile = findGraphFile("knowledge-graph.json");
      let entry: GraphBody | null = null;
      try {
        entry = graphFile ? sanitisedGraphBody(graphFile) : null;
      } catch {
        entry = null;
      }
      if (pathname === "/graph-manifest.json") {
        if (entry?.manifest) sendJsonBuffer(req, res, entry.manifest);
        else {
          res.statusCode = 404;
          res.end();
        }
        return;
      }
      // Layouts may still be computing on a fresh graph. The browser lays
      // out by itself when this 404s, so don't hold it for long.
      void within(entry?.layouts ?? Promise.resolve(null), 2000).then((buf) => {
        if (buf) sendJsonBuffer(req, res, buf);
        else {
          res.statusCode = 404;
          res.end();
        }
      });
      return;
    }

    if (pathname === "/code-lessons.json") {
      // Lessons belong to the selected project: resolve beside the graph this
      // server actually selected (single candidate, matching viewer.mjs).
      // Walking the fallback roots here served another project's sidecar for
      // matching file paths when the selected project had no lessons of its
      // own (review #6).
      const graphFile = findGraphFile("knowledge-graph.json");
      const lessonsCandidates = graphFile
        ? [path.join(path.dirname(graphFile), "code-lessons.json")]
        : [];
      for (const candidate of lessonsCandidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
          const raw = fs.readFileSync(candidate, "utf-8");
          res.setHeader("Content-Type", "application/json");
          res.end(raw);
        } catch {
          sendJson(res, 500, { error: "Failed to read code lessons file" });
        }
        return;
      }
      // Code lessons are optional — absent file means the dashboard
      // renders the code viewer without the lesson panel.
      res.statusCode = 404;
      res.end();
      return;
    }

    const fileName =
      pathname === "/diff-overlay.json"
        ? "diff-overlay.json"
        : pathname === "/meta.json"
        ? "meta.json"
        : pathname === "/domain-graph.json"
        ? "domain-graph.json"
        : "knowledge-graph.json";

    const candidates = graphFileCandidates(fileName);

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;

      // Paths are sanitised inside sanitisedGraphBody (FIX 2).
      try {
        sendGraphBody(req, res, sanitisedGraphBody(candidate));
      } catch (err) {
        // If we cannot parse or sanitise the file, refuse to serve it
        // rather than accidentally leaking raw content.
        console.error("[understand-anything] Failed to sanitise graph file:", err);
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Failed to read graph file" }));
      }
      return;
    }

    // No matching file found on disk.
    res.statusCode = 404;
    if (pathname === "/knowledge-graph.json") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "No knowledge graph found. Run /understand first." }));
    } else {
      res.end();
    }
  };
}

type DashboardViteConfig = UserConfig & {
  test: {
    environment: "node";
    include: string[];
  };
};

const config: DashboardViteConfig = {
  test: {
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
  },

  // FIX 1 — bind only to localhost, not 0.0.0.0
  // This blocks access from any other device on the same LAN / WiFi.
  server: {
    host: "127.0.0.1",
    port: 5173,
    open: `/?token=${ACCESS_TOKEN}`,
    fs: {
      // The ELK layout worker is loaded straight from elkjs's lib/ folder
      // (see utils/elk-layout.ts). With pnpm that folder sits in the
      // repo-root store, outside Vite's default allow list, so the dev
      // server answered 403 and layout fell back to the main thread.
      allow: [
        searchForWorkspaceRoot(process.cwd()),
        path.dirname(createRequire(import.meta.url).resolve("elkjs/lib/elk-worker.min.js")),
      ],
    },
  },

  resolve: {
    alias: {
      "@/": `${path.resolve(__dirname, "src")}/`,
      "@understand-anything/core/schema": path.resolve(__dirname, "../core/dist/schema.js"),
      "@understand-anything/core/search": path.resolve(__dirname, "../core/dist/search.js"),
      "@understand-anything/core/types": path.resolve(__dirname, "../core/dist/types.js"),
    },
  },

  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
            return "react-vendor";
          }
          if (id.includes("node_modules/@xyflow/")) return "xyflow";
          // ELK is ~1.6MB raw — split into its own chunk so it doesn't
          // bloat the main bundle. graphology is similarly large.
          if (id.includes("node_modules/elkjs/")) return "elk";
          if (id.includes("node_modules/graphology")) return "graphology";
          if (id.includes("node_modules/d3-force/")) return "graph-layout";
          if (
            id.includes("node_modules/react-markdown/") ||
            id.includes("node_modules/hast-util-to-jsx-runtime/") ||
            /[\\/]node_modules[\\/](remark|rehype|mdast|hast|unist|micromark|decode-named-character-reference|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|devlop|bail|ccount|character-entities|is-plain-obj|trim-lines|trough|unified|vfile|zwitch)/.test(id)
          ) {
            return "markdown";
          }
        },
      },
    },
  },

  plugins: [
    react(),
    tailwindcss(),
    {
      name: "serve-knowledge-graph",
      configureServer(server) {
        // Print the access URL once so the developer can open it.
        server.httpServer?.once("listening", () => {
          const address = server.httpServer?.address();
          const port = typeof address === "object" && address ? address.port : 5173;
          console.log(
            `\n  🔑  Dashboard URL: http://127.0.0.1:${port}/?token=${ACCESS_TOKEN}\n`
          );
        });

        // Warm the graph cache (sanitised body, manifest, layout precompute)
        // before the browser asks for it.
        setTimeout(() => {
          const graphFile = findGraphFile("knowledge-graph.json");
          if (!graphFile) return;
          try {
            sanitisedGraphBody(graphFile);
          } catch {
            /* reported when the browser requests it */
          }
        }, 0);

        server.middlewares.use(createDashboardDataMiddleware(ACCESS_TOKEN));
        server.middlewares.use(createDataEndpointsMiddleware(ACCESS_TOKEN));
      },
    },
  ],
};

export default defineConfig(config);
