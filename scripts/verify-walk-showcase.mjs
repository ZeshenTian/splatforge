#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { serve } from '../src/dev.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: 'string' },
    bundle: { type: 'string' },
    out: { type: 'string' },
  },
});

const outDir = resolve(values.out || 'artifacts/walk-showcase');
await mkdir(outDir, { recursive: true });
await mkdir(resolve('artifacts'), { recursive: true });

const defaultLocalBundle = resolve(
  '../splatforge-backups/assets_packaging-2026-12-01/local-only/splatforge-scenes-pack/01-tea-courtyard/tea-courtyard.world.zip',
);

// Optional local static object mock server (with CORS + Content-Length + chunked pacing so <progress> is observable).
async function startLocalBucketServer(bundleFile) {
  const { size } = await stat(bundleFile);
  const posterCandidate = resolve(bundleFile, '../preview.jpg');
  const hasPoster = existsSync(posterCandidate);
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/tea-courtyard.jpg' && hasPoster) {
      const bytes = await readFile(posterCandidate);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.byteLength });
      res.end(bytes);
      return;
    }
    if (pathname === '/tea-courtyard.world.zip') {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': size,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      // Stream in 2 MiB slices with tiny 15ms pauses so determinate progress updates are guaranteed observable.
      const stream = createReadStream(bundleFile, { highWaterMark: 2 * 1024 * 1024 });
      for await (const chunk of stream) {
        if (res.destroyed) break;
        res.write(chunk);
        await new Promise((r) => setTimeout(r, 15));
      }
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  return server;
}

async function waitUntil(page, predicate, timeoutMs = 60000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(predicate)) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function analyzeCanvasScreenshot(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let sumR = 0, sumG = 0, sumB = 0;
  const pixels = info.width * info.height;
  for (let i = 0; i < data.length; i += 3) {
    sumR += data[i];
    sumG += data[i + 1];
    sumB += data[i + 2];
  }
  const meanR = sumR / pixels;
  const meanG = sumG / pixels;
  const meanB = sumB / pixels;
  let variance = 0;
  for (let i = 0; i < data.length; i += 3) {
    variance += (data[i] - meanR) ** 2 + (data[i + 1] - meanG) ** 2 + (data[i + 2] - meanB) ** 2;
  }
  const stdDev = Math.sqrt(variance / (pixels * 3));
  return { width: info.width, height: info.height, meanR, meanG, meanB, stdDev };
}

const logs = [];
const log = (msg) => logs.push(`[${new Date().toISOString()}] ${msg}`);

let appServer = null;
let bucketServer = null;
let browser = null;
const report = {
  mode: values.url ? 'public-live' : 'local-e2e',
  checks: {},
  errors: [],
  screenshots: [],
};

try {
  let targetWalkUrl = values.url;
  if (!targetWalkUrl) {
    const bundlePath = resolve(values.bundle || defaultLocalBundle);
    appServer = await serve(0);
    bucketServer = await startLocalBucketServer(bundlePath);
    const appOrigin = `http://127.0.0.1:${appServer.address().port}`;
    const bucketOrigin = `http://127.0.0.1:${bucketServer.address().port}`;
    targetWalkUrl =
      `${appOrigin}/walk/?src=${encodeURIComponent(`${bucketOrigin}/tea-courtyard.world.zip`)}` +
      `&poster=${encodeURIComponent(`${bucketOrigin}/tea-courtyard.jpg`)}&title=${encodeURIComponent('古风茶院')}`;
  }
  report.targetUrl = targetWalkUrl;
  log(`Opening target URL: ${targetWalkUrl}`);

  // Strictly headless background Metal WebGL per user rule (zero foreground window).
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: [
      '--headless=new',
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
    ],
  });

  // 1. Simulated iPhone 14 Pro mobile browser (390x844, coarse touch pointer, 3x DPR)
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  });
  const page = await mobileContext.newPage();
  page.on('pageerror', (err) => report.errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') report.errors.push(`console.error: ${msg.text()}`);
  });

  await page.goto(targetWalkUrl, { waitUntil: 'domcontentloaded' });

  // Verify zero editing / import / export DOM nodes exist
  const forbiddenCount = await page.evaluate(() => {
    const selectors = [
      '#editor',
      '#objectEditor',
      '#rail',
      '#files',
      '#pick',
      '#exportTrigger',
      '#exportPopover',
      '#tools',
      '#ghost',
      '.dropveil',
      '#saveBack',
      '#professionalSettings',
    ];
    return selectors.reduce((sum, sel) => sum + document.querySelectorAll(sel).length, 0);
  });
  assert.equal(forbiddenCount, 0, 'Read-only showcase must contain zero editing/import/export DOM elements');
  report.checks.zeroEditorElements = true;
  log('Verified 0 editing/import/export DOM elements.');

  // Capture loading overlay state & progress bar
  const progressSamples = [];
  const sampleDeadline = Date.now() + 120000;
  let loadingShotTaken = false;
  while (Date.now() < sampleDeadline) {
    const state = await page.evaluate(() => {
      const p = document.getElementById('loadProgress');
      const b = document.getElementById('loadBytes');
      const ready = document.body.classList.contains('is-ready');
      return {
        ready,
        hasValue: p?.hasAttribute('value') ?? false,
        value: p?.value ?? 0,
        bytesText: b?.textContent ?? '',
      };
    });
    if (state.hasValue) progressSamples.push({ value: state.value, bytesText: state.bytesText });
    if (!loadingShotTaken && state.value > 0.05 && state.value < 0.9) {
      const loadingShot = join(outDir, '01-mobile-loading-progress.png');
      await page.screenshot({ path: loadingShot, scale: 'css' });
      report.screenshots.push(loadingShot);
      loadingShotTaken = true;
    }
    if (state.ready) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(await page.evaluate(() => document.body.classList.contains('is-ready')), 'Showcase failed to enter ready state');
  assert.ok(progressSamples.some((s) => s.value > 0 && /MB/.test(s.bytesText)), 'Expected determinate MB progress readout');
  report.checks.determinateProgress = { samplesObserved: progressSamples.length, sample: progressSamples[Math.floor(progressSamples.length / 2)] };
  log(`Scene ready; observed ${progressSamples.length} determinate progress updates.`);

  // Wait 2 frames for settled mobile render
  await page.waitForTimeout(350);
  const spawnShot = join(outDir, '02-mobile-tea-courtyard-spawn.png');
  await page.screenshot({ path: spawnShot, scale: 'css' });
  report.screenshots.push(spawnShot);

  const canvasShot = await page.locator('#canvas').screenshot({ scale: 'css' });
  const pixelStats = await analyzeCanvasScreenshot(canvasShot);
  assert.ok(pixelStats.stdDev > 18, `Expected rich 3DGS visual detail, got flat stdDev=${pixelStats.stdDev}`);
  report.checks.visualRender = pixelStats;

  // Check initial physics spawn, active splats, and mobile LOD budget
  const modulePath = new URL('../walk.js', targetWalkUrl).pathname;
  const initialState = await page.evaluate(async (mod) => {
    const { showcase } = await import(mod);
    const feet = showcase.character.physics.position();
    return {
      feet,
      resets: showcase.character.physics.resets,
      grounded: showcase.character.physics.grounded,
      stats: showcase.renderStats,
      yaw: showcase.camera.rotation.y,
    };
  }, modulePath);
  assert.ok(initialState.stats.activeSplats > 50000, `Expected >50k active splats, got ${initialState.stats.activeSplats}`);
  assert.ok(initialState.stats.lodBudget <= 500000, `Expected mobile LOD budget <=500k, got ${initialState.stats.lodBudget}`);
  assert.ok(initialState.grounded && initialState.resets === 0);
  assert.ok(Math.hypot(initialState.feet.x - 2.308, initialState.feet.z + 4.668) < 0.25, JSON.stringify(initialState.feet));
  report.checks.initialSpawn = initialState;
  log(`Spawn verified at (${initialState.feet.x.toFixed(3)}, ${initialState.feet.y.toFixed(3)}, ${initialState.feet.z.toFixed(3)}), activeSplats=${initialState.stats.activeSplats}.`);

  // Check >= 44x44px coarse touch targets on all visible topbar buttons + joystick visibility
  const touchTargets = await page.evaluate(() => {
    const ids = ['resetSpawn', 'qualityBtn', 'language', 'joystickZone'];
    return Object.fromEntries(ids.map((id) => {
      const r = document.getElementById(id).getBoundingClientRect();
      return [id, { width: Math.round(r.width), height: Math.round(r.height) }];
    }));
  });
  for (const [id, box] of Object.entries(touchTargets)) {
    assert.ok(box.width >= 44 && box.height >= 44, `Control #${id} violates 44x44 touch target: ${JSON.stringify(box)}`);
  }
  report.checks.touchTargets = touchTargets;

  // Test 1: Virtual Thumbstick continuous analog walk
  const stickBox = await page.locator('#joystickBase').boundingBox();
  const stickCx = stickBox.x + stickBox.width / 2;
  const stickCy = stickBox.y + stickBox.height / 2;
  await page.evaluate(({ x, y }) => {
    const zone = document.getElementById('joystickZone');
    zone.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y, bubbles: true }));
    zone.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y - 34, bubbles: true }));
  }, { x: stickCx, y: stickCy });
  await page.waitForTimeout(900);
  await page.evaluate(({ x, y }) => {
    const zone = document.getElementById('joystickZone');
    zone.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y - 34, bubbles: true }));
  }, { x: stickCx, y: stickCy });

  const afterJoystick = await page.evaluate(async (mod) => {
    const { showcase } = await import(mod);
    return {
      feet: showcase.character.physics.position(),
      distance: showcase.character.physics.distance,
      resets: showcase.character.physics.resets,
    };
  }, modulePath);
  const joystickMoved = Math.hypot(afterJoystick.feet.x - initialState.feet.x, afterJoystick.feet.z - initialState.feet.z);
  assert.ok(joystickMoved > 0.85, `Expected joystick walk >0.85m, got ${joystickMoved.toFixed(3)}m`);
  assert.equal(afterJoystick.resets, 0);
  report.checks.joystickWalkMeters = Number(joystickMoved.toFixed(3));
  log(`Virtual joystick walked ${joystickMoved.toFixed(2)}m cleanly.`);

  // Test 2: Single-finger drag on canvas turns camera view
  const yawBeforeDrag = await page.evaluate(async (mod) => (await import(mod)).showcase.camera.rotation.y, modulePath);
  await page.evaluate(() => {
    const c = document.getElementById('canvas');
    c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 5, pointerType: 'touch', button: 0, buttons: 1, clientX: 260, clientY: 420, bubbles: true }));
    for (let step = 1; step <= 8; step++) {
      c.dispatchEvent(new PointerEvent('pointermove', { pointerId: 5, pointerType: 'touch', button: 0, buttons: 1, clientX: 260 - step * 15, clientY: 420, bubbles: true }));
    }
    c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 5, pointerType: 'touch', button: 0, clientX: 140, clientY: 420, bubbles: true }));
  });
  await page.waitForTimeout(200);
  const yawAfterDrag = await page.evaluate(async (mod) => (await import(mod)).showcase.camera.rotation.y, modulePath);
  assert.ok(Math.abs(yawAfterDrag - yawBeforeDrag) > 0.15, `Expected touch look turn, got ${yawBeforeDrag} -> ${yawAfterDrag}`);
  report.checks.touchLookDeltaRad = Number(Math.abs(yawAfterDrag - yawBeforeDrag).toFixed(3));

  // Test 3: Two-finger pinch spread on canvas walks forward
  const distBeforePinch = await page.evaluate(async (mod) => (await import(mod)).showcase.character.physics.distance, modulePath);
  await page.evaluate(async () => {
    const c = document.getElementById('canvas');
    c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 11, pointerType: 'touch', button: 0, buttons: 1, clientX: 150, clientY: 430, bubbles: true }));
    c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 12, pointerType: 'touch', button: 0, buttons: 1, clientX: 240, clientY: 430, bubbles: true }));
    for (let i = 1; i <= 12; i++) {
      c.dispatchEvent(new PointerEvent('pointermove', { pointerId: 11, pointerType: 'touch', button: 0, buttons: 1, clientX: 150 - i * 4, clientY: 430 - i * 6, bubbles: true }));
      c.dispatchEvent(new PointerEvent('pointermove', { pointerId: 12, pointerType: 'touch', button: 0, buttons: 1, clientX: 240 + i * 4, clientY: 430 - i * 6, bubbles: true }));
      await new Promise((r) => setTimeout(r, 32));
    }
    c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 11, pointerType: 'touch', button: 0, clientX: 102, clientY: 358, bubbles: true }));
    c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 12, pointerType: 'touch', button: 0, clientX: 288, clientY: 358, bubbles: true }));
  });
  await page.waitForTimeout(220);
  const distAfterPinch = await page.evaluate(async (mod) => (await import(mod)).showcase.character.physics.distance, modulePath);
  assert.ok(distAfterPinch - distBeforePinch > 0.35, `Expected two-finger gesture walk >0.35m, got ${distAfterPinch - distBeforePinch}`);
  report.checks.twoFingerWalkMeters = Number((distAfterPinch - distBeforePinch).toFixed(3));
  log(`Two-finger gesture walked ${(distAfterPinch - distBeforePinch).toFixed(2)}m.`);

  // Test 4: Reset button returns to exact spawn, then tap walkable floor to navigate
  await page.click('#resetSpawn');
  await page.waitForTimeout(180);
  const afterReset = await page.evaluate(async (mod) => (await import(mod)).showcase.character.physics.position(), modulePath);
  assert.ok(Math.hypot(afterReset.x - initialState.feet.x, afterReset.z - initialState.feet.z) < 0.08, `Reset failed: ${JSON.stringify(afterReset)}`);
  report.checks.resetSpawn = true;

  // Find a visible open walkable floor paver in front of spawn and tap it
  const distBeforeTap = await page.evaluate(async (mod) => (await import(mod)).showcase.character.physics.distance, modulePath);
  const tapPoint = await page.evaluate(async (mod) => {
    const { showcase } = await import(mod);
    const { Raycaster } = await import('three');
    const ray = new Raycaster();
    const r = showcase.canvas.getBoundingClientRect();
    const physics = showcase.character.physics;
    for (let ny = -0.78; ny <= -0.15; ny += 0.1) {
      for (const nx of [0.22, 0.0, 0.36, -0.22, -0.36]) {
        ray.setFromCamera({ x: nx, y: ny }, showcase.camera);
        const hit = ray.intersectObjects(showcase.world.colliders.children, true)[0];
        if (
          hit &&
          hit.object.userData.role === 'floor' &&
          hit.distance > 1.1 &&
          hit.distance < 8 &&
          physics.canStand(hit.point.x, hit.point.y, hit.point.z)
        ) {
          return {
            clientX: r.left + ((nx + 1) / 2) * r.width,
            clientY: r.top + ((1 - ny) / 2) * r.height,
            worldPoint: hit.point.toArray(),
          };
        }
      }
    }
    return null;
  }, modulePath);
  assert.ok(tapPoint, 'Expected a visible standable floor point from spawn view');
  await page.evaluate(({ x, y }) => {
    const c = document.getElementById('canvas');
    c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 21, pointerType: 'touch', button: 0, buttons: 1, clientX: x, clientY: y, bubbles: true }));
    c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 21, pointerType: 'touch', button: 0, clientX: x, clientY: y, bubbles: true }));
  }, { x: tapPoint.clientX, y: tapPoint.clientY });

  await waitUntil(
    page,
    async () => {
      const mod = new URL('../walk.js', location.href).pathname;
      const { showcase } = await import(mod);
      return !showcase.character.isMoving;
    },
    15000,
    'tap-to-walk arrival',
  );
  const afterTapWalk = await page.evaluate(async (mod) => {
    const { showcase } = await import(mod);
    return {
      feet: showcase.character.physics.position(),
      distance: showcase.character.physics.distance,
      resets: showcase.character.physics.resets,
    };
  }, modulePath);
  assert.ok(afterTapWalk.distance - distBeforeTap > 0.6, `Expected tap-to-walk distance >0.6m, got ${afterTapWalk.distance - distBeforeTap}`);
  assert.ok(
    Math.hypot(afterTapWalk.feet.x - tapPoint.worldPoint[0], afterTapWalk.feet.z - tapPoint.worldPoint[2]) < 0.35,
    `Tap-to-walk missed target: ${JSON.stringify({ afterTapWalk, tapPoint })}`,
  );
  assert.equal(afterTapWalk.resets, 0);
  report.checks.tapToWalkArrival = afterTapWalk.feet;

  // Also verify tapping roof/wall does NOT route onto roof
  await page.evaluate(() => {
    const c = document.getElementById('canvas');
    c.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 22, pointerType: 'touch', button: 0, buttons: 1, clientX: 195, clientY: 130, bubbles: true }));
    c.dispatchEvent(new PointerEvent('pointerup', { pointerId: 22, pointerType: 'touch', button: 0, clientX: 195, clientY: 130, bubbles: true }));
  });
  await page.waitForTimeout(120);
  assert.match(await page.locator('#message').textContent(), /地面|floor/i);
  report.checks.roofTapRejected = true;

  // Test language switch (ZH <-> EN)
  await page.click('#language');
  assert.match(await page.title(), /Tea Courtyard|古风茶院/);
  await page.click('#language');

  const walkedShot = join(outDir, '03-mobile-tea-courtyard-walked.png');
  await page.screenshot({ path: walkedShot, scale: 'css' });
  report.screenshots.push(walkedShot);
  await mobileContext.close();

  // 2. WeChat In-App WebView simulation (verifying banner display & dismiss)
  const wechatContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.54(0x18003637) NetType/4G Language/zh_CN',
  });
  const wechatPage = await wechatContext.newPage();
  await wechatPage.goto(targetWalkUrl, { waitUntil: 'domcontentloaded' });
  const bannerBox = await wechatPage.locator('#webviewBanner').boundingBox();
  assert.ok(bannerBox && bannerBox.height > 20 && bannerBox.height < 844 * 0.12, `Unexpected WeChat banner box: ${JSON.stringify(bannerBox)}`);
  const wechatShot = join(outDir, '04-wechat-webview-guidance.png');
  await wechatPage.screenshot({ path: wechatShot, scale: 'css' });
  report.screenshots.push(wechatShot);
  await wechatPage.click('#dismissWebview');
  assert.ok(await wechatPage.locator('#webviewBanner').isHidden());
  report.checks.wechatBanner = { shown: true, heightPx: Math.round(bannerBox.height), dismissible: true };
  await wechatContext.close();

  assert.deepEqual(report.errors, [], `Browser errors detected: ${report.errors.join('; ')}`);
  report.ok = true;
} finally {
  await browser?.close();
  if (appServer) await new Promise((r) => appServer.close(r));
  if (bucketServer) await new Promise((r) => bucketServer.close(r));
  await writeFile(
    resolve('artifacts/last.log'),
    logs.join('\n') + '\n\n' + JSON.stringify(report, null, 2) + '\n',
  );
}

console.log(
  JSON.stringify({
    ok: report.ok,
    mode: report.mode,
    zeroEditorElements: report.checks.zeroEditorElements,
    activeSplats: report.checks.initialSpawn?.stats?.activeSplats,
    lodBudget: report.checks.initialSpawn?.stats?.lodBudget,
    joystickWalkMeters: report.checks.joystickWalkMeters,
    twoFingerWalkMeters: report.checks.twoFingerWalkMeters,
    wechatBanner: report.checks.wechatBanner,
    errors: report.errors.length,
    screenshots: report.screenshots,
  }, null, 2),
);
