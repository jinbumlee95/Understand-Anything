#!/usr/bin/env node
/**
 * Browser smoke test for the dashboard: does it actually render a graph?
 *
 * Unit tests run in Node, where there is no Web Worker, no layout and no
 * real DOM, so a dashboard that hangs on "Computing layout…" the moment it
 * opens still passes them. This script opens the real app in headless
 * Chrome, against both the Vite dev server and the production viewer, and
 * checks the path a user takes in the first ten seconds:
 *
 *   overview renders layer nodes -> drill into a layer renders file nodes
 *   -> no layout spinner left behind -> Ctrl+K search returns results
 *   -> no console errors or uncaught exceptions
 *
 * Uses the locally installed Chrome via playwright-core (no browser
 * download). Usage:
 *   node scripts/smoke-dashboard.mjs            # dev server + viewer
 *   node scripts/smoke-dashboard.mjs --dev-only # skip the built viewer
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

/* global document -- used inside callbacks that run in the browser page */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dashboardDir = join(repoRoot, 'understand-anything-plugin', 'packages', 'dashboard');
const viewerBin = join(repoRoot, 'understand-anything-plugin', 'packages', 'viewer', 'bin', 'viewer.mjs');
const viewerDist = join(repoRoot, 'understand-anything-plugin', 'packages', 'viewer', 'dist', 'index.html');
const TOKEN = 'smoke-test-token';
const TIMEOUT_MS = 45_000;
const devOnly = process.argv.includes('--dev-only');

function log(msg) {
  process.stdout.write(`[smoke] ${msg}\n`);
}

function makeGraph() {
  const dir = mkdtempSync(join(tmpdir(), 'ua-smoke-'));
  const r = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'generate-large-graph.mjs'), '1500'], {
    cwd: dir,
    encoding: 'utf-8',
  });
  if (r.status !== 0) throw new Error(`graph generation failed: ${r.stderr}`);
  return dir;
}

async function waitForHttp(url, child, output) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${output.join('')}`);
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server at ${url} did not come up:\n${output.join('')}`);
}

async function startServer(name, args, cwd, port, graphDir) {
  const output = [];
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, GRAPH_DIR: graphDir, UNDERSTAND_ACCESS_TOKEN: TOKEN, BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => output.push(String(d)));
  child.stderr.on('data', (d) => output.push(String(d)));
  await waitForHttp(`http://127.0.0.1:${port}/`, child, output);
  log(`${name} up on :${port}`);
  return child;
}

async function checkDashboard(browser, name, port) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('ua-onboarding-dismissed-v1', '1');
    } catch {
      // storage unavailable; the overlay would only block clicks
    }
  });
  const page = await context.newPage();
  const problems = [];
  // Optional per-project files the dashboard probes for; a test graph has
  // none of them, so a 404 there is expected. Any other failed response
  // (a missing chunk, worker or asset) is a real breakage.
  const OPTIONAL = /\/(meta|config|diff-overlay|domain-graph|code-lessons|staleness)\.json$|\/favicon\./;
  page.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (res.status() >= 400 && !OPTIONAL.test(path)) problems.push(`HTTP ${res.status()} ${path}`);
  });
  page.on('console', (msg) => {
    // Chrome logs every 404 as "Failed to load resource"; responses are
    // judged above, by URL.
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) {
      problems.push(`console error: ${msg.text()}`);
    }
    // The main-thread fallback keeps the page usable, but here it means the
    // layout worker is broken, which must not pass silently.
    if (msg.text().includes('layout worker unavailable')) problems.push(`ELK fell back: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`uncaught: ${err.message}`));

  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?token=${TOKEN}`);

  await page.waitForSelector('.react-flow__node[data-id="layer-0"]', { timeout: TIMEOUT_MS });
  log(`${name}: overview rendered in ${Date.now() - t0} ms`);

  const t1 = Date.now();
  await page.click('.react-flow__node[data-id="layer-0"]');
  // Attached, not visible: zoomed out on a big layer the GPU layer draws
  // the nodes and their DOM elements are display:none.
  await page.waitForSelector('.react-flow__node-custom', { state: 'attached', timeout: TIMEOUT_MS });
  await page.waitForFunction(() => !document.body.innerText.includes('Computing layout'), null, {
    timeout: TIMEOUT_MS,
  });
  const nodes = await page.locator('.react-flow__node').count();
  log(`${name}: layer rendered ${nodes} nodes in ${Date.now() - t1} ms`);

  // A layer this big fits below the LOD zoom, so the WebGL layer takes over
  // drawing (GpuGraphLayer). It must engage, let React Flow measure every
  // node (fitView skips unmeasured ones), and select a node on click.
  await page.waitForFunction(() => document.querySelector('.ua-canvas')?.dataset.gpu === 'on', null, {
    timeout: TIMEOUT_MS,
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.react-flow__node[style*="visibility: hidden"]').length === 0,
    null,
    { timeout: TIMEOUT_MS },
  );
  // Let the layer-entry fitView animation finish before aiming a click.
  const viewport = () => page.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
  for (let prev = '', i = 0; i < 40; i++) {
    const now = await viewport();
    if (now === prev) break;
    prev = now;
    await page.waitForTimeout(250);
  }
  const point = await page.evaluate(() => {
    const vp = document.querySelector('.react-flow__viewport');
    const [tx, ty, z] = vp.style.transform.match(/-?[\d.]+/g).map(Number);
    const box = document.querySelector('.react-flow').getBoundingClientRect();
    // First node whose centre is well inside the canvas (not under a panel).
    for (const node of document.querySelectorAll('.react-flow__node-custom')) {
      const [x, y] = node.style.transform.match(/-?[\d.]+/g).map(Number);
      const w = parseFloat(node.style.width) || 240;
      const h = parseFloat(node.style.height) || 80;
      const px = box.left + tx + (x + w / 2) * z;
      const py = box.top + ty + (y + h / 2) * z;
      if (px > box.left + 80 && px < box.right - 80 && py > box.top + 80 && py < box.bottom - 120) return { x: px, y: py };
    }
    return null;
  });
  if (!point) throw new Error('no node on screen to click in GPU mode');
  await page.mouse.click(point.x, point.y);
  await page.waitForFunction(() => document.querySelector('.ua-canvas')?.dataset.dim === 'true', null, {
    timeout: TIMEOUT_MS,
  });
  log(`${name}: GPU layer on, click selected a node`);

  await page.keyboard.press('Control+k');
  await page.waitForSelector('[data-testid="search-input"]', { timeout: TIMEOUT_MS });
  await page.fill('[data-testid="search-input"]', 'function');
  await page.waitForSelector('[cmdk-item]', { timeout: TIMEOUT_MS });
  const hits = await page.locator('[cmdk-item]').count();
  log(`${name}: search returned ${hits} results`);

  // The test graph has no git repository behind it, so the freshness check
  // legitimately reports an unknown state; that is not a failure here.
  const real = problems.filter((p) => !/staleness|freshness/i.test(p));
  await context.close();
  if (real.length > 0) throw new Error(`${name}:\n  ${real.join('\n  ')}`);
}

async function main() {
  const graphDir = makeGraph();
  const servers = [];
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  let failed = false;
  try {
    const require = createRequire(join(dashboardDir, 'package.json'));
    const viteBin = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
    const targets = [
      {
        name: 'dev server',
        port: 5391,
        start: (port) => startServer('dev server', [viteBin, '--port', String(port), '--strictPort'], dashboardDir, port, graphDir),
      },
    ];
    if (!devOnly) {
      if (!existsSync(viewerDist)) {
        throw new Error('viewer is not built (run `pnpm --filter understand-anything-viewer build`) or pass --dev-only');
      }
      targets.push({
        name: 'viewer',
        port: 5392,
        start: (port) => startServer('viewer', [viewerBin, graphDir, '--port', String(port), '--no-open'], repoRoot, port, graphDir),
      });
    }
    for (const target of targets) {
      const server = await target.start(target.port);
      servers.push(server);
      try {
        await checkDashboard(browser, target.name, target.port);
        log(`${target.name}: OK`);
      } catch (error) {
        failed = true;
        log(`${target.name}: FAILED — ${error.message}`);
      }
    }
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
    rmSync(graphDir, { recursive: true, force: true });
  }
  if (failed) process.exit(1);
  log('all dashboards render');
}

main().catch((error) => {
  log(`FAILED — ${error.message}`);
  process.exit(1);
});
