// /knowledge-graph.json is served from a per-file-version cache, compressed
// when the client accepts it, with an ETag for conditional requests (issue #1).
import fs from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataEndpointsMiddleware } from "../../vite.config";

let server: Server;
let baseUrl: string;
let project: string;
let graphFile: string;
let originalGraphDir: string | undefined;

function get(
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${baseUrl}${requestPath}`, { agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.once("error", reject);
    req.end();
  });
}

function writeGraph(label: string): void {
  fs.writeFileSync(
    graphFile,
    JSON.stringify({
      project: { name: label },
      nodes: [{ id: "f", filePath: path.join(project, "src", "a.ts") }],
      edges: [],
    }),
  );
}

beforeEach(async () => {
  originalGraphDir = process.env.GRAPH_DIR;
  project = fs.mkdtempSync(path.join(os.tmpdir(), "ua-graph-serving-"));
  fs.mkdirSync(path.join(project, ".ua"));
  graphFile = path.join(project, ".ua", "knowledge-graph.json");
  process.env.GRAPH_DIR = project;
  const middleware = createDataEndpointsMiddleware("tok");
  server = createServer((req, res) => middleware(req, res, () => res.end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  server.close();
  process.env.GRAPH_DIR = originalGraphDir;
});

describe("dev server /knowledge-graph.json", () => {
  it("gzips when accepted and still sanitises file paths", async () => {
    writeGraph("one");
    const res = await get("/knowledge-graph.json?token=tok", { "Accept-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    const graph = JSON.parse(zlib.gunzipSync(res.body).toString("utf8"));
    expect(graph.nodes[0].filePath).toBe(path.join("src", "a.ts"));
  });

  it("prefers brotli and falls back to identity", async () => {
    writeGraph("one");
    const br = await get("/knowledge-graph.json?token=tok", { "Accept-Encoding": "gzip, br" });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(JSON.parse(zlib.brotliDecompressSync(br.body).toString("utf8")).project.name).toBe("one");
    const plain = await get("/knowledge-graph.json?token=tok");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(plain.body.toString("utf8")).project.name).toBe("one");
  });

  it("answers 304 for a matching ETag and refreshes when the file changes", async () => {
    writeGraph("one");
    const first = await get("/knowledge-graph.json?token=tok");
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^".+"$/);
    expect((await get("/knowledge-graph.json?token=tok", { "If-None-Match": etag })).status).toBe(304);

    writeGraph("two-longer");
    const next = await get("/knowledge-graph.json?token=tok", { "If-None-Match": etag });
    expect(next.status).toBe(200);
    expect(JSON.parse(next.body.toString("utf8")).project.name).toBe("two-longer");
  });

  it("still requires the token", async () => {
    writeGraph("one");
    expect((await get("/knowledge-graph.json")).status).toBe(403);
  });
});

function writeValidGraph(): void {
  const file = (id: string, dir: string) => ({
    id, type: "file", name: id, filePath: `${dir}/${id}.ts`, summary: "", tags: [], complexity: "simple",
  });
  fs.writeFileSync(
    graphFile,
    JSON.stringify({
      version: "1.0.0",
      project: { name: "served", languages: [], frameworks: [], description: "", analyzedAt: "2026-01-01T00:00:00.000Z", gitCommitHash: "x" },
      nodes: [file("a1", "src/a"), file("a2", "src/a"), file("b1", "src/b")],
      edges: [{ source: "a1", target: "b1", type: "imports", direction: "forward", weight: 0.5 }],
      layers: [
        { id: "layer:a", name: "A", description: "", nodeIds: ["a1", "a2"] },
        { id: "layer:b", name: "B", description: "", nodeIds: ["b1"] },
      ],
      tour: [],
    }),
  );
}

describe("dev server manifest and precomputed layouts", () => {
  it("serves a manifest summarising the overview", async () => {
    writeValidGraph();
    const res = await get("/graph-manifest.json?token=tok");
    expect(res.status).toBe(200);
    const m = JSON.parse(res.body.toString("utf8"));
    expect(m.project.name).toBe("served");
    expect(m.nodeCount).toBe(3);
    expect(m.overview.layers.map((l: { fileCount: number }) => l.fileCount)).toEqual([2, 1]);
  });

  it("serves the layout table and persists it beside the graph", async () => {
    writeValidGraph();
    const res = await get("/layouts.json?token=tok");
    expect(res.status).toBe(200);
    const table = JSON.parse(res.body.toString("utf8"));
    expect(table.version).toBe(1);
    expect(Object.keys(table.entries).length).toBe(3); // overview + 2 layers
    const saved = JSON.parse(fs.readFileSync(path.join(project, ".ua", "layouts.json"), "utf8"));
    expect(saved.graphSha).toBe(table.graphSha);
  });

  it("404s both for a graph that fails validation, and requires the token", async () => {
    writeGraph("invalid");
    expect((await get("/graph-manifest.json?token=tok")).status).toBe(404);
    expect((await get("/layouts.json?token=tok")).status).toBe(404);
    expect((await get("/layouts.json")).status).toBe(403);
  });
});
