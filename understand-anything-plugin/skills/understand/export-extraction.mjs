/**
 * Per-file exported-symbol extraction for compute-batches' neighborMap.
 * Shared by the main thread (small projects) and parse-worker.mjs (large
 * projects), so both paths produce identical results and warnings.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Chunk size for parallel file I/O. Bounded so a 15k-file repo doesn't try
 * to open every descriptor at once (would hit `EMFILE`) while still keeping
 * libuv's worker-thread pool saturated.
 */
const IO_PARALLELISM = 64;

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function loadCore() {
  const require = createRequire(resolve(PLUGIN_ROOT, 'package.json'));
  try {
    return await import(pathToFileURL(require.resolve('@understand-anything/core')).href);
  } catch {
    return import(pathToFileURL(resolve(PLUGIN_ROOT, 'packages/core/dist/index.js')).href);
  }
}

/**
 * Returns one `{ names, warning }` per input file, in order. `warning` is the
 * exact stderr line the caller should print (or null). Per-file failures
 * yield `names: []` so one bad file never aborts batching.
 */
export async function extractExportResults(projectRoot, files) {
  let registry;
  try {
    const { TreeSitterPlugin, PluginRegistry, builtinLanguageConfigs, registerAllParsers } = await loadCore();
    const tsPlugin = new TreeSitterPlugin(builtinLanguageConfigs.filter((c) => c.treeSitter));
    await tsPlugin.init();
    registry = new PluginRegistry();
    registry.register(tsPlugin);
    registerAllParsers(registry);
  } catch (err) {
    const warning =
      `Warning: compute-batches: tree-sitter init failed (${err.message}) ` +
      `— all symbols=[] in neighborMap — cross-batch edges limited to file-level\n`;
    return files.map((_, i) => ({ names: [], warning: i === 0 ? warning : null }));
  }

  const results = [];
  // Reads are pipelined in bounded chunks; the parse itself stays serial
  // within this thread (web-tree-sitter is single-threaded WASM).
  for (let start = 0; start < files.length; start += IO_PARALLELISM) {
    const slice = files.slice(start, start + IO_PARALLELISM);
    const reads = await Promise.all(
      slice.map(async (file) => {
        try {
          return { file, content: await readFile(join(projectRoot, file.path), 'utf-8'), readError: null };
        } catch (err) {
          return { file, content: null, readError: err };
        }
      }),
    );
    for (const { file, content, readError } of reads) {
      if (readError) {
        results.push({
          names: [],
          warning:
            `Warning: compute-batches: exports extraction failed for ${file.path} ` +
            `(read error: ${readError.message}) — symbols=[] in neighborMap — ` +
            `cross-batch edges to this file limited to file-level\n`,
        });
        continue;
      }
      try {
        const analysis = registry.analyzeFile(file.path, content);
        results.push({ names: (analysis?.exports || []).map((e) => e.name).filter(Boolean), warning: null });
      } catch (err) {
        results.push({
          names: [],
          warning:
            `Warning: compute-batches: exports extraction failed for ${file.path} ` +
            `(analyze error: ${err.message}) — symbols=[] in neighborMap — ` +
            `cross-batch edges to this file limited to file-level\n`,
        });
      }
    }
  }
  return results;
}
