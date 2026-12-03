#!/usr/bin/env node
/**
 * Interaction benchmark for the dashboard canvas.
 *
 * Generates a fake graph of N nodes, opens the Vite dev server in headless
 * Chrome, drills into the largest layer and measures:
 *   - time to first render of the layer
 *   - DOM node / edge element counts
 *   - frame times while panning (mouse drag) and zooming (wheel)
 *   - main-thread breakdown (script / style / layout) from CDP metrics
 *
 * Usage: node scripts/bench-dashboard.mjs [nodeCount ...] [--prod]  (default 3000 10000)
 *        --prod measures the built viewer (production React) instead of the dev server.
 *        BENCH_HEADED=1 to watch it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

/* global window, document, requestAnimationFrame */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dashboardDir = join(repoRoot, 'understand-anything-plugin', 'packages', 'dashboard');
const TOKEN = 'bench-token';
const PORT = 5393;
const sizes = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number);
if (sizes.length === 0) sizes.push(3000, 10000);

const log = (m) => process.stdout.write(`[bench] ${m}\n`);

function makeGraph(n) {
  const dir = mkdtempSync(join(tmpdir(), 'ua-bench-'));
  const r = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'generate-large-graph.mjs'), String(n)], {
    cwd: dir,
    encoding: 'utf-8',
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return dir;
}

const PROD = process.argv.includes('--prod');
const viewerBin = join(repoRoot, 'understand-anything-plugin', 'packages', 'viewer', 'bin', 'viewer.mjs');

async function startDev(graphDir) {
  const require = createRequire(join(dashboardDir, 'package.json'));
  const viteBin = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
  const args = PROD
    ? [viewerBin, graphDir, '--port', String(PORT), '--no-open']
    : [viteBin, '--port', String(PORT), '--strictPort'];
  const child = spawn(process.execPath, args, {
    cwd: PROD ? repoRoot : dashboardDir,
    env: { ...process.env, GRAPH_DIR: graphDir, UNDERSTAND_ACCESS_TOKEN: TOKEN, BROWSER: 'none' },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/`);
      return child;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  child.kill();
  throw new Error('dev server did not start');
}

/** Record rAF frame deltas while `action` runs. */
async function measureFrames(page, action) {
  await page.evaluate(() => {
    window.__frames = [];
    let last = performance.now();
    window.__frameLoop = true;
    const tick = (t) => {
      window.__frames.push(t - last);
      last = t;
      if (window.__frameLoop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await action();
  const frames = await page.evaluate(() => {
    window.__frameLoop = false;
    return window.__frames.slice(1);
  });
  frames.sort((a, b) => a - b);
  const pct = (p) => frames[Math.min(frames.length - 1, Math.floor(frames.length * p))] ?? 0;
  const total = frames.reduce((a, b) => a + b, 0);
  return {
    fps: frames.length / (total / 1000),
    p50: pct(0.5),
    p95: pct(0.95),
    max: frames[frames.length - 1] ?? 0,
    longFrames: frames.filter((f) => f > 50).length,
  };
}

async function cdpMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  return { script: m.ScriptDuration, style: m.RecalcStyleDuration, layout: m.LayoutDuration, task: m.TaskDuration };
}
const diff = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, Math.round((b[k] - a[k]) * 1000)]));

async function bench(browser, n) {
  const graphDir = makeGraph(n);
  const server = await startDev(graphDir);
  try {
    const [vw, vh] = (process.env.BENCH_VIEWPORT || '1440x900').split('x').map(Number);
    const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: Number(process.env.BENCH_DPR || 1) });
    await context.addInitScript(() => {
      try {
        localStorage.setItem('ua-onboarding-dismissed-v1', '1');
      } catch {
        /* ignore */
      }
    });
    const page = await context.newPage();
    const warnings = new Map();
    page.on('console', (msg) => {
      if (msg.type() !== 'warning' && msg.type() !== 'error') return;
      const key = msg.text().replace(/"[^"]*"/g, '"…"').slice(0, 160);
      warnings.set(key, (warnings.get(key) ?? 0) + 1);
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    let t = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}/?token=${TOKEN}`);
    await page.waitForSelector('.react-flow__node[data-id="layer-0"]', { timeout: 120_000 });
    const overviewMs = Date.now() - t;

    t = Date.now();
    await page.click('.react-flow__node[data-id="layer-0"]');
    await page.waitForSelector('.react-flow__node-custom, .react-flow__node-container', { timeout: 120_000 });
    await page.waitForFunction(() => !document.body.innerText.includes('Computing layout'), null, { timeout: 120_000 });
    await page.waitForTimeout(1500); // let fitView animation settle
    const layerMs = Date.now() - t;

    const counts = await page.evaluate(() => ({
      nodes: document.querySelectorAll('.react-flow__node').length,
      edges: document.querySelectorAll('.react-flow__edge').length,
      dom: document.getElementsByTagName('*').length,
      gpu: document.querySelector('.ua-canvas')?.dataset.gpu === 'on',
      zoom: document.querySelector('.react-flow__viewport')?.style.transform.match(/scale\(([\d.]+)\)/)?.[1],
    }));
    if (process.env.BENCH_SHOT) {
      await page.screenshot({ path: join(process.env.BENCH_SHOT, `layer-${n}${PROD ? '-prod' : ''}.png`) });
    }

    if (process.env.BENCH_CSS) await page.addStyleTag({ content: process.env.BENCH_CSS });
    const pane = await page.locator('.react-flow__pane').boundingBox();
    const cx = pane.x + pane.width / 2;
    const cy = pane.y + pane.height / 2;

    // BENCH_ZOOM=0.8 zooms in (wheel at the centre) before measuring, to
    // bench the DOM-rendered range above LOD_ZOOM.
    const targetZoom = Number(process.env.BENCH_ZOOM || 0);
    const readZoom = () =>
      page.evaluate(() => Number(document.querySelector('.react-flow__viewport').style.transform.match(/scale\(([\d.]+)\)/)[1]));
    if (targetZoom) {
      await page.mouse.move(cx, cy);
      for (let i = 0; i < 200 && (await readZoom()) < targetZoom; i++) {
        await page.mouse.wheel(0, -100);
        await page.waitForTimeout(60);
      }
      await page.waitForTimeout(800);
      log(`zoomed to ${(await readZoom()).toFixed(3)}, ${await page.locator('.react-flow__node').count()} nodes, ${await page.locator('.react-flow__edge').count()} edges, gpu ${await page.evaluate(() => document.querySelector('.ua-canvas')?.dataset.gpu ?? 'off')}`);
    }

    // BENCH_PROFILE=1 (or pan) profiles the pan, BENCH_PROFILE=zoom the zoom.
    const profiling = (phase) => {
      const want = process.env.BENCH_PROFILE;
      return want && (want === phase || (want === '1' && phase === 'pan'));
    };
    const startProfile = async (phase) => {
      if (!profiling(phase)) return;
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
    };
    const stopProfile = async (phase) => {
      if (!profiling(phase)) return;
      const { profile } = await cdp.send('Profiler.stop');
      const dt = new Map();
      const byId = new Map(profile.nodes.map((nd) => [nd.id, nd]));
      for (let i = 0; i < profile.samples.length; i++) {
        const cf = byId.get(profile.samples[i]).callFrame;
        const key = `${cf.functionName || '(anon)'} ${cf.url.split('/').slice(-2).join('/').split('?')[0]}:${cf.lineNumber}:${cf.columnNumber}`;
        dt.set(key, (dt.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
      }
      log(`top self time during ${phase}:`);
      for (const [k, v] of [...dt].sort((a, b) => b[1] - a[1]).slice(0, 25)) log(`  ${v.toFixed(0).padStart(6)} ms  ${k}`);
    };

    await startProfile('pan');
    let before = await cdpMetrics(cdp);
    const pan = await measureFrames(page, async () => {
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      for (let i = 0; i < 60; i++) await page.mouse.move(cx + Math.sin(i / 6) * 300, cy + Math.cos(i / 6) * 200);
      await page.mouse.up();
    });
    const panCpu = diff(before, await cdpMetrics(cdp));
    await stopProfile('pan');

    await startProfile('zoom');
    before = await cdpMetrics(cdp);
    const zoom = await measureFrames(page, async () => {
      await page.mouse.move(cx, cy);
      for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -120);
      for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 120);
      await page.waitForTimeout(300);
    });
    const zoomCpu = diff(before, await cdpMetrics(cdp));
    await stopProfile('zoom');

    for (const [k, v] of [...warnings].sort((a, b) => b[1] - a[1]).slice(0, 5)) log(`console x${v}: ${k}`);
    await context.close();
    return { n, overviewMs, layerMs, counts, pan, panCpu, zoom, zoomCpu };
  } finally {
    server.kill();
    rmSync(graphDir, { recursive: true, force: true });
  }
}

const f = (x) => x.toFixed(1);
const browser = await chromium.launch({
  channel: 'chrome',
  headless: !process.env.BENCH_HEADED,
  args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  for (const n of sizes) {
    const r = await bench(browser, n);
    log(`── ${n} nodes ──`);
    log(`overview ${r.overviewMs} ms | layer-0 ready ${r.layerMs} ms`);
    log(`rendered: ${r.counts.nodes} RF nodes, ${r.counts.edges} RF edges, ${r.counts.dom} DOM elements | zoom ${r.counts.zoom} | gpu layer ${r.counts.gpu ? 'ON' : 'off'}`);
    for (const [k, v, c] of [['pan ', r.pan, r.panCpu], ['zoom', r.zoom, r.zoomCpu]]) {
      log(
        `${k}: ${f(v.fps)} fps, p50 ${f(v.p50)} ms, p95 ${f(v.p95)} ms, max ${f(v.max)} ms, >50ms frames ${v.longFrames} | main thread ms: script ${c.script}, style ${c.style}, layout ${c.layout}, total ${c.task}`,
      );
    }
  }
} finally {
  await browser.close();
}
