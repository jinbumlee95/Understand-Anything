/** Worker entry for parse-pool.mjs: runs one task over a chunk of files. */
import { parentPort, workerData } from 'node:worker_threads';
import { extractExportResults } from './export-extraction.mjs';
import { extractRawImports } from './extract-import-map.mjs';

const TASKS = {
  exports: extractExportResults,
  imports: (projectRoot, files) => extractRawImports(projectRoot, files),
};

const run = TASKS[workerData.task];
if (!run) throw new Error(`Unknown parse task: ${workerData.task}`);
parentPort.postMessage(await run(workerData.projectRoot, workerData.files));
