/**
 * Runs per-file tree-sitter work across worker threads.
 *
 * web-tree-sitter is single-threaded WASM, so a script that parses every
 * project file on the main thread uses one core. Splitting the file list
 * across workers (each with its own parser instance) scales the parse with
 * the machine. Results come back in input order, so callers that print
 * per-file warnings stay deterministic.
 *
 * Small inputs run in-thread: spinning up workers (each loads core and the
 * WASM grammars) costs more than it saves below a few hundred files.
 */
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

/** Override with UA_PARSE_WORKER_MIN_FILES (tests use it to force workers). */
export const MIN_FILES_FOR_WORKERS = Number(process.env.UA_PARSE_WORKER_MIN_FILES) || 300;

/**
 * @param {string} projectRoot
 * @param {Array<{ path: string }>} files
 * @param {(projectRoot: string, files: Array<{ path: string }>) => Promise<any[]>} runInThread
 *        in-thread implementation returning one result per file, in order
 * @param {string} task  name of the task the worker knows how to run
 * @returns {Promise<any[]>} one result per file, in input order
 */
export async function runParseTask(projectRoot, files, runInThread, task) {
  const workers = Math.min(
    Math.max(1, availableParallelism() - 1),
    Math.floor(files.length / Math.max(1, MIN_FILES_FOR_WORKERS / 2)),
  );
  if (files.length < MIN_FILES_FOR_WORKERS || workers < 2 || process.env.UA_PARSE_WORKERS === '0') {
    return runInThread(projectRoot, files);
  }
  // Contiguous chunks keep each worker's results in input order.
  const size = Math.ceil(files.length / workers);
  const chunks = [];
  for (let i = 0; i < files.length; i += size) chunks.push(files.slice(i, i + size));
  const parts = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise((resolvePart, reject) => {
          const worker = new Worker(new URL('./parse-worker.mjs', import.meta.url), {
            workerData: { projectRoot, files: chunk, task },
          });
          worker.once('message', resolvePart);
          worker.once('error', reject);
          worker.once('exit', (code) => {
            if (code !== 0) reject(new Error(`parse worker exited with code ${code}`));
          });
        }),
    ),
  );
  return parts.flat();
}
