#!/usr/bin/env node
/**
 * Dashboard benchmark on generated graphs (see issue #1). For each size it
 * generates a graph, serves it with the built viewer and measures, in
 * headless local Chrome:
 *
 *   overviewMs  page load -> overview layer nodes rendered
 *   drillMs     click on layer-0 -> file nodes rendered, no layout spinner
 *   panP50/P95  frame times while dragging the canvas
 *   searchMs    Ctrl+K + query -> first result
 *   wireKb      bytes sent for /knowledge-graph.json (after compression)
 *
 * Requires a built viewer (`pnpm --filter understand-anything-viewer build`).
 * Usage: node scripts/bench-dashboard.mjs 3000 10000 30000
 * Set BENCH_OUT=<dir> to also write the top self-time functions of the load
 * and drill CPU profiles.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
/* global document, requestAnimationFrame, window */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const viewerBin = join(repoRoot, 'understand-anything-plugin', 'packages', 'viewer', 'bin', 'viewer.mjs');
const OUT = process.env.BENCH_OUT;
const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
if (sizes.length === 0) sizes.push(3000);
const TOKEN = 't';

async function waitHttp(url) {
  for (let i = 0; i < 200; i++) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server not up');
}

function topSelf(profile, n = 25) {
  const byId = new Map(profile.nodes.map((x) => [x.id, x]));
  const self = new Map();
  const dt = profile.timeDeltas;
  profile.samples.forEach((id, i) => {
    const f = byId.get(id).callFrame;
    const key = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber}`;
    self.set(key, (self.get(key) || 0) + (dt[i] || 0));
  });
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, us]) => `${(us / 1000).toFixed(0).padStart(6)}ms ${((us / total) * 100).toFixed(1).padStart(5)}%  ${k}`);
}

for (const size of sizes) {
  const dir = mkdtempSync(join(tmpdir(), 'ua-bench-'));
  spawnSync(process.execPath, [join(repoRoot, 'scripts', 'generate-large-graph.mjs'), String(size)], { cwd: dir });
  const kb = Math.round(statSync(join(dir, '.ua', 'knowledge-graph.json')).size / 1024);
  const port = 5400 + (size % 97);
  const srv = spawn(process.execPath, [viewerBin, dir, '--port', String(port), '--no-open'], {
    env: { ...process.env, UNDERSTAND_ACCESS_TOKEN: TOKEN }, stdio: 'ignore',
  });
  try {
    await waitHttp(`http://127.0.0.1:${port}/`);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('ua-onboarding-dismissed-v1', '1'); } catch { /* */ } });
    const page = await ctx.newPage();
    const r = { size, kb };
    page.on('response', async (res) => {
      if (!res.url().includes('/knowledge-graph.json')) return;
      const sizes = await res.request().sizes().catch(() => null);
      if (sizes) r.wireKb = Math.round(sizes.responseBodySize / 1024);
    });
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 });

    await cdp.send('Profiler.start');
    let t = Date.now();
    await page.goto(`http://127.0.0.1:${port}/?token=${TOKEN}`);
    await page.waitForSelector('.react-flow__node[data-id="layer-0"]', { timeout: 300000 });
    r.overviewMs = Date.now() - t;
    const loadProf = (await cdp.send('Profiler.stop')).profile;

    await cdp.send('Profiler.start');
    t = Date.now();
    await page.click('.react-flow__node[data-id="layer-0"]');
    await page.waitForSelector('.react-flow__node-custom, .react-flow__node-container, [data-testid="layer-canvas"]', { timeout: 300000 });
    await page.waitForFunction(() => !document.body.innerText.includes('Computing layout'), null, { timeout: 300000 });
    r.drillMs = Date.now() - t;
    const drillProf = (await cdp.send('Profiler.stop')).profile;
    r.domNodes = await page.locator('.react-flow__node').count();

    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    const box = await page.locator('.react-flow__pane').boundingBox();
    await page.evaluate(() => {
      window.__frames = []; let last = performance.now();
      const tick = (now) => { window.__frames.push(now - last); last = now; if (window.__frames.length < 120) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    await page.mouse.move(box.x + 700, box.y + 400);
    await page.mouse.down();
    for (let i = 0; i < 60; i++) await page.mouse.move(box.x + 700 - i * 8, box.y + 400 - i * 4);
    await page.mouse.up();
    await page.waitForTimeout(500);
    const frames = await page.evaluate(() => window.__frames);
    const sorted = [...frames].sort((a, b) => a - b);
    r.panP50 = sorted[Math.floor(sorted.length / 2)]?.toFixed(1);
    r.panP95 = sorted[Math.floor(sorted.length * 0.95)]?.toFixed(1);

    t = Date.now();
    await page.keyboard.press('Control+k');
    await page.fill('[data-testid="search-input"]', 'function');
    await page.waitForSelector('[cmdk-item]', { timeout: 60000 });
    r.searchMs = Date.now() - t;

    console.log(JSON.stringify(r));
    if (OUT) {
      writeFileSync(join(OUT, `load-${size}.txt`), topSelf(loadProf).join('\n'));
      writeFileSync(join(OUT, `drill-${size}.txt`), topSelf(drillProf).join('\n'));
    }
    await browser.close();
  } finally {
    srv.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
