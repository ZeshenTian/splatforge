#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isScanName, isWorldBundleName, isObjectBundleName } from './files.js';
import { inspectArchive, readBundle, extractBundleAssets } from './review.mjs';

const usage = `SplatForge · 3DGS conversion

  splatforge <command> [options]

  convert <input> [--mode auto|scene|object] [-o <bundle>] [--bake-spz] [--height <meters>] [--spz-out <clean.spz>] [--assets-dir <dir>] [--json]
  review <input> [--mode auto|scene|object] [-o <bundle>] [--port <n>] [--no-open]
  inspect <bundle.world.zip|bundle.object.zip> [--json] [--extract-assets <dir>]`;
const output = { type: 'string', short: 'o' };
const string = { type: 'string' };
const json = { type: 'boolean' };
const commandOptions = {
  convert: { output, mode: string, 'bake-spz': { type: 'boolean' }, height: string, 'spz-out': string, 'assets-dir': string, json },
  review: { output, mode: string, port: string, 'no-open': { type: 'boolean' } },
  inspect: { json, 'extract-assets': string },
};
const timeout = 180000;
const print = (result) => console.log(JSON.stringify(result));
const originOf = (server) => 'http://127.0.0.1:' + server.address().port;

function close(server) {
  return new Promise((done) => server.close(done));
}

function bundleKind(path) {
  if (isWorldBundleName(path)) return 'scene';
  if (isObjectBundleName(path)) return 'object';
}

function conversionMode(input, { mode = 'auto', output }) {
  if (!['scene', 'object', 'auto'].includes(mode)) throw new Error('Use --mode auto, scene or object.');
  const sourceKind = bundleKind(input);
  const outputKind = bundleKind(output);
  if (output && !outputKind) throw new Error('Output must end in .world.zip or .object.zip.');
  const requested = new Set([sourceKind, outputKind, mode === 'auto' ? null : mode].filter(Boolean));
  if (requested.size > 1) throw new Error('The input bundle, output extension and --mode must agree.');
  return requested.values().next().value ?? 'auto';
}

function bundleOutput(input, target, mode) {
  if (target) return resolve(target);
  if (bundleKind(input)) return input;
  return input.slice(0, -extname(input).length) + (mode === 'object' ? '.object.zip' : '.world.zip');
}

// Prepare the entire requested delivery before replacing any destination. Backups
// also allow a later rename failure to restore earlier files in the same delivery.
async function writeConversion(files) {
  const staged = [];
  try {
    for (const [path, bytes] of files) {
      await mkdir(dirname(path), { recursive: true });
      const temp = await mkdtemp(join(dirname(path), '.walker-'));
      const item = { path, temp };
      staged.push(item);
      const existing = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing && !existing.isFile()) throw new Error('Output must be a regular file: ' + path);
      if (existing) {
        item.backup = join(temp, 'previous');
        await link(path, item.backup);
      }
      item.pending = join(temp, 'pending');
      await writeFile(item.pending, bytes);
    }
    for (const item of staged) {
      await rename(item.pending, item.path);
      item.installed = true;
    }
  } catch (error) {
    for (const item of staged.reverse()) {
      if (!item.installed) continue;
      if (item.backup) await rename(item.backup, item.path);
      else await rm(item.path);
    }
    throw error;
  } finally {
    for (const item of staged) await rm(item.temp, { recursive: true, force: true });
  }
}

function meshTriangles(collider) {
  const bytes = Buffer.from(collider.buffer, collider.byteOffset, collider.byteLength);
  const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
  let triangles = 0;
  for (const mesh of gltf.meshes) for (const primitive of mesh.primitives) {
    if ((primitive.mode ?? 4) === 4)
      triangles += gltf.accessors[primitive.indices ?? primitive.attributes.POSITION].count / 3;
  }
  return triangles;
}

async function launchChromium(chromium) {
  const options = { args: ['--new-window', '--enable-unsafe-swiftshader'] };
  try {
    return await chromium.launch({ ...options, channel: 'chrome' });
  } catch {
    try { return await chromium.launch(options); }
    catch { throw new Error('Chromium could not start. Open Google Chrome once or run npx playwright install chromium.'); }
  }
}

async function convert(input, mode, options) {
  const bakeSpz = options['bake-spz'];
  if (bakeSpz && (mode === 'object' || options.height !== undefined || options['spz-out'] !== undefined))
    throw new Error('--bake-spz requires scene mode and cannot be combined with object output options.');
  const sourceBytes = (await stat(input)).size;
  const height = options.height === undefined ? undefined : Number(options.height);
  if (height !== undefined && (!Number.isFinite(height) || height <= 0)) throw new Error('--height must be a positive number in meters.');
  const spzPath = options['spz-out'] && resolve(options['spz-out']);
  if (spzPath && (!/\.spz$/i.test(spzPath) || spzPath === input)) throw new Error('--spz-out must name a separate .spz output file.');
  const { chromium } = await import('playwright');
  const { serve } = await import('./dev.mjs');
  const server = await serve(0);
  let browser, testTab, page;
  try {
    // The npm archive ships src/; a checkout also includes the test entry point.
    const { openWalkerTestPage, selectWalkerLocalFile, sharedTestTabModule } =
      existsSync(new URL('../scripts/walker-test-page.mjs', import.meta.url))
        ? await import('../scripts/walker-test-page.mjs')
        : await import('./browser-session.mjs');
    if (sharedTestTabModule()) {
      testTab = await openWalkerTestPage(chromium, {}, { viewport: { width: 1280, height: 860 }, acceptDownloads: true });
      page = testTab.page;
    } else {
      browser = await launchChromium(chromium);
      page = await browser.newPage({ acceptDownloads: true });
    }
    page.setDefaultTimeout(timeout);
    await page.goto(originOf(server) + '/?example=empty&mode=' + mode, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !document.querySelector('#pick').disabled, null, { timeout });
    await page.evaluate(async () => { window.initialWorld = (await import('/app.js')).viewport.world; });
    await selectWalkerLocalFile(page, '#files', input);
    await page.waitForFunction(() => !document.querySelector('#pick').disabled, null, { timeout });
    const converted = await page.evaluate(async () => {
      const { viewport } = await import('/app.js');
      const world = viewport.world;
      if (!world || world === window.initialWorld)
        return { error: document.querySelector('#message').textContent || 'No walkable floor could be generated.' };
      if (viewport.mode === 'object') return {
        mode: 'object', sourceSplats: world.splatCount, autoFlipped: viewport.objectSettings.autoFlipped,
        outlierRatioBefore: viewport.objectSettings.outlierRatioBefore,
        outlierRatioAfter: viewport.objectSettings.outlierRatioAfter,
      };
      if (!world.colliders.children.some(m => m.userData.role === 'floor')) return {
        error: document.querySelector('#message').textContent || 'No walkable floor could be generated.',
      };
      const bounds = world.coreBounds.clone().applyMatrix4(world.transform.matrix);
      return {
        mode: 'scene', splatCount: world.splatCount, autoFlipped: world.autoFlipped === true,
        autoLeveledDegrees: world.autoLeveledDegrees ?? 0, safeBounds: world.safeBounds ?? null,
        boundsMeters: bounds.getSize(bounds.min.clone()).toArray(),
      };
    });
    if (converted.error) throw new Error(converted.error);
    if (converted.mode !== 'object' && (height !== undefined || spzPath))
      throw new Error('--height and --spz-out require object mode.');
    if (converted.mode === 'object' && bakeSpz) throw new Error('--bake-spz requires scene mode.');
    if (height !== undefined) {
      if (!await page.locator('#objectEditor').isVisible()) await page.locator('#tools').click();
      await page.locator('#objHeightUnit').selectOption('m');
      await page.locator('#objTargetHeight').fill(String(height));
      await page.locator('#objApplyHeight').click();
    }
    // Existing bundles enter walking mode, which collapses the export sidebar.
    const prepare = page.locator('#prepare');
    if (await prepare.isVisible()) await prepare.click();
    await page.locator('#exportTrigger').click();
    if (bakeSpz) {
      if (await page.locator('#bakeSceneSpz').isDisabled()) throw new Error('烘焙仅支持 50 MiB 以内的源扫描。');
      await page.locator('#bakeSceneSpz').check();
    }
    const [download] = await Promise.all([
      Promise.race([
        testTab ? testTab.download({ timeout }) : page.waitForEvent('download'),
        page.locator('#message[data-tone="err"]').waitFor().then(async () => {
          throw new Error(await page.locator('#message').innerText());
        }),
      ]),
      page.locator('#save').click(),
    ]);
    const bytes = await readFile(await download.path());
    const destination = bundleOutput(input, options.output, converted.mode);
    const { manifest, metadata, collider, spzBytes } = inspectArchive(bytes, destination);
    const files = new Map();
    const add = (path, content) => {
      if (files.has(path) && files.get(path) !== content) throw new Error('Two outputs refer to the same path: ' + path);
      if (path === input && !bundleKind(input)) throw new Error('Output would replace the input scan.');
      files.set(path, content);
    };
    if (options['assets-dir']) {
      const folder = resolve(options['assets-dir']);
      add(join(folder, 'collider.glb'), collider);
      add(join(folder, spzBytes ? 'asset.json' : 'world.json'), metadata);
      if (spzBytes) add(join(folder, 'object.spz'), spzBytes);
    }
    if (spzPath) add(spzPath, spzBytes);
    add(destination, bytes);
    await writeConversion(files);
    if (converted.mode === 'object') return {
      ok: true, input, output: destination, ...converted, sourceBytes,
      exportedSplats: manifest.splatCount, exportedSpzBytes: spzBytes.byteLength,
      dimensionsMeters: manifest.dimensionsMeters, colliderTris: meshTriangles(collider),
      warnings: ['height_not_human_verified'],
    };
    const warnings = ['scale_not_human_verified'];
    if (!manifest.colliderStats) warnings.push('collider_stats_unavailable');
    return {
      ok: true, input, output: destination, ...converted, collider: manifest.colliderStats ?? null, spawn: manifest.spawn,
      warnings, nextStep: 'Open the output with splatforge review and walk through it to check scale, orientation and collisions.',
    };
  } finally {
    try { if (testTab) await testTab.close(); else await browser?.close(); } finally { await close(server); }
  }
}

function openBrowser(url) {
  const commands = {
    darwin: ['open', [url]],
    win32: ['cmd.exe', ['/d', '/c', 'start', '', url]],
  };
  const [command, args] = commands[process.platform] ?? ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  const fallback = () => console.error('浏览器未打开，请手动打开上面的验收链接。 Open the review URL above in a browser.');
  child.once('error', fallback);
  child.once('exit', (code) => { if (code) fallback(); });
  child.unref();
}

async function review(input, mode, { output, port, 'no-open': noOpen }) {
  const outputPath = bundleOutput(input, output, mode);
  const objectOutputPath = mode === 'auto' ? bundleOutput(input, undefined, 'object') : undefined;
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65535)) throw new Error('Use an integer port from 0 to 65535.');
  let complete;
  const finished = new Promise((done) => { complete = done; });
  const { serve } = await import('./dev.mjs');
  const server = await serve(Number(port ?? 0), {
    review: { inputPath: input, outputPath, objectOutputPath, mode, token: randomBytes(24).toString('hex'), onSaved: complete },
  });
  const cancel = () => { server.closeAllConnections(); complete(null); };
  process.once('SIGINT', cancel);
  const url = originOf(server) + '/?review=1&mode=' + mode;
  console.log('网页验收 / SplatForge browser review  ' + url);
  if (mode === 'object') console.log('转一圈检查朝向、裁剪和尺寸，再点「保存回原文件」。 Rotate the object and verify its height.');
  else if (mode === 'scene') console.log('WASD 走一圈，检查朝向、大小和墙体，再点「保存回原文件」。 Walk with WASD to review.');
  else console.log('按自动识别的模式验收后，点击「保存回原文件」。 Review the asset, then save back to file.');
  if (!objectOutputPath) console.log('写回 / Save to  ' + basename(outputPath));
  if (!noOpen) openBrowser(url);
  try {
    const info = await finished;
    if (info) print(info);
    else process.exitCode = 130;
  } finally {
    process.off('SIGINT', cancel);
    await close(server);
  }
}

const [command, ...args] = process.argv.slice(2);
const jsonRequested = args.includes('--json');
try {
  if (!command || command === '--help' || (Object.hasOwn(commandOptions, command) && args.includes('--help'))) {
    console.log(usage);
  } else {
    if (!Object.hasOwn(commandOptions, command)) throw new Error('Unknown command. Use convert, review or inspect.');
    const { values, positionals } = parseArgs({ args, options: commandOptions[command], allowPositionals: true });
    if (positionals.length !== 1) throw new Error('Supply exactly one input file.');
    const input = resolve(positionals[0]);
    if (!bundleKind(input) && (command === 'inspect' || !isScanName(input)))
      throw new Error(command === 'inspect' ? 'Select a .world.zip or .object.zip bundle.' : 'Select one Gaussian scan, .object.zip or .world.zip file.');
    const info = await stat(input).catch((error) => {
      if (error.code === 'ENOENT') throw new Error('Input file does not exist: ' + input);
      throw error;
    });
    if (!info.isFile()) throw new Error('Input must be a file: ' + input);
    if (command === 'inspect') {
      const bundle = await readBundle(input);
      if (values['extract-assets']) await extractBundleAssets(bundle, resolve(values['extract-assets']));
      print({ ok: true, input, mode: bundleKind(input), bytes: info.size, manifest: bundle.manifest });
    } else {
      const mode = conversionMode(input, values);
      if (command === 'convert') print(await convert(input, mode, values));
      else await review(input, mode, values);
    }
  }
} catch (error) {
  const result = { ok: false, error: error.message };
  if (jsonRequested || command === 'convert') print(result);
  else console.error(result.error);
  process.exitCode = 1;
}
