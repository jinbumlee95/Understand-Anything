/**
 * The worker-thread parse path (parse-pool.mjs) must produce exactly what the
 * in-thread path produces — same output JSON and the same stderr, in the same
 * order — including for unreadable files. Fixtures are tiny, so the worker
 * path is forced with UA_PARSE_WORKER_MIN_FILES.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../understand-anything-plugin/skills/understand');

const SOURCES = {
  'src/index.ts': "import { a } from './a';\nimport { b } from './b';\nexport const run = () => a + b;\n",
  'src/a.ts': "import { c } from './util/c';\nexport const a = c;\n",
  'src/b.ts': "export const b = 2;\nexport function helper() {}\n",
  'src/util/c.ts': 'export const c = 1;\n',
  'src/legacy.js': "const a = require('./a');\nmodule.exports = { a };\n",
  'py/pkg/__init__.py': 'from . import mod\n',
  'py/pkg/mod.py': 'def f():\n    return 1\n',
  'py/main.py': 'from pkg import mod\n',
  'rb/app.rb': "require_relative 'lib'\n",
  'rb/lib.rb': 'class Lib; end\n',
};
const FILES = [
  ...Object.keys(SOURCES).map((path) => ({
    path,
    language: path.endsWith('.py') ? 'python' : path.endsWith('.rb') ? 'ruby' : path.endsWith('.js') ? 'javascript' : 'typescript',
    fileCategory: 'code',
    sizeLines: 3,
  })),
  { path: 'src/missing.ts', language: 'typescript', fileCategory: 'code', sizeLines: 1 },
];

let root;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

function setup() {
  root = mkdtempSync(join(tmpdir(), 'ua-parse-pool-'));
  for (const [path, text] of Object.entries(SOURCES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function run(script, args, env) {
  const r = spawnSync(process.execPath, [join(skillDir, script), ...args], {
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stderr;
}

const SERIAL = { UA_PARSE_WORKERS: '0' };
const PARALLEL = { UA_PARSE_WORKER_MIN_FILES: '2', UA_PARSE_WORKERS: '' };

// Each case spawns two scripts that start worker threads; under a parallel
// full-suite run that can exceed Vitest's 5 s default.
describe('parse worker pool', { timeout: 60_000 }, () => {
  it('extract-import-map: workers and in-thread agree exactly', () => {
    const project = setup();
    const input = join(project, 'in.json');
    writeFileSync(input, JSON.stringify({ projectRoot: project, files: FILES }));
    const errSerial = run('extract-import-map.mjs', [input, join(project, 'serial.json')], SERIAL);
    const errParallel = run('extract-import-map.mjs', [input, join(project, 'parallel.json')], PARALLEL);
    const serial = readFileSync(join(project, 'serial.json'), 'utf-8');
    expect(readFileSync(join(project, 'parallel.json'), 'utf-8')).toBe(serial);
    expect(errParallel).toBe(errSerial);
    expect(JSON.parse(serial).importMap['src/index.ts']).toEqual(['src/a.ts', 'src/b.ts']);
    expect(errSerial).toMatch(/src\/missing\.ts \(read error/);
  });

  it('compute-batches: workers and in-thread agree exactly', () => {
    const project = setup();
    const scan = join(project, 'scan-result.json');
    writeFileSync(scan, JSON.stringify({
      files: FILES,
      importMap: { 'src/index.ts': ['src/a.ts', 'src/b.ts'], 'src/a.ts': ['src/util/c.ts'] },
    }));
    const errSerial = run('compute-batches.mjs', [project, `--scan-result=${scan}`, `--output=${join(project, 'b1.json')}`], SERIAL);
    const errParallel = run('compute-batches.mjs', [project, `--scan-result=${scan}`, `--output=${join(project, 'b2.json')}`], PARALLEL);
    const serial = JSON.parse(readFileSync(join(project, 'b1.json'), 'utf-8'));
    expect(JSON.parse(readFileSync(join(project, 'b2.json'), 'utf-8'))).toEqual(serial);
    const strip = (s) => s.replace(/to .*batches\.json/g, '').replace(/b[12]\.json/g, '');
    expect(strip(errParallel)).toBe(strip(errSerial));
    expect(serial.exportsByPath['src/b.ts']).toEqual(expect.arrayContaining(['b', 'helper']));
  });
});
