import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import sharp from 'sharp';
import { unzipSync, strFromU8 } from 'three/addons/libs/fflate.module.js';
import { openWalkerTestPage } from './walker-test-page.mjs';
import { serve } from '../src/dev.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = resolve(process.argv[2] || 'artifacts/world-walker/3dgs');
await mkdir(out, { recursive: true });
const server = await serve(0);
let browser, page, testTab;
const errors = [],
  checks = {};
async function openBuiltIn(id) {
  await page.evaluate(async id => (await import('/app.js')).viewport.openBuiltIn(id), id);
}
async function until(fn, arg) {
  const end = Date.now() + 30000;
  do {
    if (await page.evaluate(fn, arg)) return;
    await new Promise((ok) => setTimeout(ok, 70));
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + String(fn));
}
async function current() {
  return page.evaluate(async () => {
    const { viewport: v } = await import('/app.js');
    return v.character?.physics.position();
  });
}
async function expectPOV() {
  const pose = await page.evaluate(async () => {
    const v = (await import('/app.js')).viewport, feet = v.character.physics.position();
    return { firstPerson: v.character.firstPerson, avatar: v.character.root.visible,
      height: v.camera.position.y - feet.y, offset: Math.hypot(v.camera.position.x - feet.x, v.camera.position.z - feet.z),
      fov: v.camera.getEffectiveFOV(), pitch: v.camera.rotation.x };
  });
  assert.ok(pose.firstPerson && !pose.avatar && Math.abs(pose.height - 1.50) < 0.035 && pose.offset < 0.025, JSON.stringify(pose));
  assert.ok(Math.abs(pose.fov - 70) < 0.001 && Math.abs(pose.pitch + 0.03) < 0.001);
  assert.equal(await page.locator('#view').textContent(), '切换到第三人称');
  return pose;
}
async function screen(point, local = false) {
  return page.evaluate(
    async ({ point, local }) => {
      const { viewport: v } = await import('/app.js'),
        { Vector3 } = await import('three');
      const vector = new Vector3(...point);
      if (local) v.world.root.localToWorld(vector);
      vector.project(v.camera);
      const r = v.canvas.getBoundingClientRect();
      return [r.x + ((vector.x + 1) * r.width) / 2, r.y + ((1 - vector.y) * r.height) / 2];
    },
    { point, local },
  );
}
async function clickAt(point, local = false) {
  await page.mouse.click(...(await screen(point, local)));
}
async function orbitBehindWall() {
  const box = await page.locator('#canvas').boundingBox();
  const x = box.x + 20, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + Math.PI / 0.004, y, { steps: 12 });
  await page.mouse.up();
}
async function sampleFile() {
  return Buffer.from(
    await page.evaluate(async () => {
      const file = (await import('/app.js')).viewport.world.background;
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    }),
  );
}
async function drop(name, bytes, selector = '#canvas') {
  await page.evaluate(
    ({ name, values, selector }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(values)], name));
      document
        .querySelector(selector)
        .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    { name, values: [...bytes], selector },
  );
  await until(() => !document.querySelector('#walk').disabled);
}
async function shot(file) {
  await page.screenshot({ scale: 'css', path: join(out, file) });
}
async function avatarDifference(file) {
  await shot(file);
  const point = await current(),
    [sx, sy] = await screen([point.x, point.y + 1.06, point.z]);
  const region = { left: Math.round(sx) - 26, top: Math.round(sy) - 26, width: 52, height: 52 };
  await page.evaluate(async () => {
    const { viewport } = await import('/app.js');
    viewport.character.root.visible = false;
    viewport.requestRender();
  });
  await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
  const control = await page.screenshot({ scale: 'css' });
  await page.evaluate(async () => {
    const { viewport } = await import('/app.js');
    viewport.character.root.visible = true;
    viewport.requestRender();
  });
  // A CDP-attached Retina window can capture device pixels even with a CSS viewport.
  // Projected avatar coordinates and the 52 × 52 comparison are in CSS pixels.
  const width = await page.evaluate(() => innerWidth);
  const read = (buf) => sharp(buf).resize({ width }).extract(region).removeAlpha().raw().toBuffer();
  const [a, b] = await Promise.all([read(await readFile(join(out, file))), read(control)]);
  let changed = 0;
  for (let i = 0; i < a.length; i += 3)
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 55) changed++;
  return changed;
}
async function numeric(id, n) {
  const l = page.locator('#' + id);
  await l.fill(String(n));
  await l.press('Enter');
}
async function openAdvanced() {
  if ((await page.locator('#professionalSettings').getAttribute('open')) === null)
    await page.locator('#professionalSettings > summary').click();
}
// Keep the camera and surfaces fixed. Only remove the light occlusion of this caster.
async function shadowDifference(kind) {
  const stage = page.locator('#canvas');
  const before = await stage.screenshot({ scale: 'css' });
  async function cast(enabled) {
    await page.evaluate(
      async ({ kind, enabled }) => {
        const v = (await import('/app.js')).viewport;
        const root = kind === 'walker' ? v.character.root : v.world.props;
        root.traverse((o) => {
          if (o.isMesh) o.castShadow = enabled;
        });
        v.requestRender();
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      },
      { kind, enabled },
    );
  }
  await cast(false);
  const without = await stage.screenshot({ scale: 'css' });
  await cast(true);
  const pixels = (buf) => sharp(buf).removeAlpha().raw().toBuffer();
  const [a, b] = await Promise.all([pixels(before), pixels(without)]);
  let changed = 0;
  for (let i = 0; i < a.length; i += 3)
    if (b[i] + b[i + 1] + b[i + 2] - a[i] - a[i + 1] - a[i + 2] > 18) changed++;
  return changed;
}
try {
  testTab = await openWalkerTestPage(
    chromium,
    { channel: 'chrome', args: ['--enable-unsafe-swiftshader'] },
    { viewport: { width: 1280, height: 860 }, acceptDownloads: true },
  );
  ({ browser, page } = testTab);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  const requests = [];
  page.on('request', (r) => {
    if (/^https?:/.test(r.url())) requests.push(r.url());
  });
  // The space workflow exercises raw point selection before automatic calibration.
  await page.goto('http://127.0.0.1:' + server.address().port + '/?example=gallery&mode=scene&autoPrepare=0');
  await until(() => document.querySelector('#filename').textContent === '山影展廊.ply');
  assert.equal(await page.locator('.brand-name').innerText(), 'SplatForge');
  assert.equal(await page.title(), 'SplatForge · 3DGS 物理漫游');
  const prop = Buffer.from(await page.evaluate(async () => {
    const { Mesh, BoxGeometry, MeshStandardMaterial } = await import('three');
    const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
    const cube = new Mesh(new BoxGeometry(0.7, 0.9, 0.7), new MeshStandardMaterial({ color: '#ae6344' }));
    return Array.from(new Uint8Array(await new GLTFExporter().parseAsync(cube, { binary: true })));
  }));
  assert.ok(await page.locator('#editor').isHidden());
  assert.equal(await page.locator('#files').getAttribute('accept'), '.spz,.ply,.splat,.ksplat,.sog,.zip,.world.zip,.object.zip');
  await drop('独立网格.glb', prop);
  const hint = await page.locator('#message').innerText();
  assert.match(hint, /^SplatForge.*\.spz.*\.ply.*\.world\.zip.*放入物件/);
  assert.equal(await page.locator('#message').getAttribute('data-tone'), 'warn');
  assert.equal(await page.locator('#filename').innerText(), '山影展廊.ply');
  await shot('01-mesh-import-hint.png');
  await page.click('#language');
  assert.equal(await page.title(), 'SplatForge · 3DGS Physics Walkthrough');
  await drop('model.gltf', Buffer.from('{"asset":{"version":"2.0"}}'));
  assert.match(await page.locator('#message').innerText(), /^SplatForge.*\.spz.*\.ply.*\.world\.zip.*Place prop/);
  assert.equal(await page.locator('#filename').innerText(), 'Mountain Mural Gallery.ply');
  assert.deepEqual(errors, []);
  checks.meshRejection = ['GLB (zh)', 'glTF (en)'];
  await page.click('#language');
  await openBuiltIn('ready');
  await until(() => document.querySelector('#walk').getAttribute('aria-pressed') === 'true');
  await page.waitForTimeout(260);
  const walkCanvas = await page.locator('#canvas').boundingBox();
  assert.ok(walkCanvas.width >= 1200 && walkCanvas.height >= 760);
  let feet = await current();
  checks.gallerySpawn = feet;
  assert.ok(Math.abs(feet.y) < 0.08 && Math.abs(feet.z - 1.35) < 0.05);
  const scene = await page.evaluate(async () => {
    const { world } = (await import('/app.js')).viewport;
    return { splats: world.visual.packedSplats.numSplats, roles: world.colliders.children.map((m) => m.userData.role) };
  });
  assert.ok(scene.splats > 2000 && scene.roles.includes('floor') && scene.roles.includes('wall'));
  checks.gallery = scene;
  checks.entryPOV = await expectPOV();
  await shot('02-gallery-walk.png');
  // Confirm that a real click moves the physics body to the selected floor point.
  await clickAt([0.65, 0, -1.02]);
  await until(async () => {
    const p = (await import('/app.js')).viewport.character.physics.position();
    return Math.hypot(p.x - 0.65, p.z + 1.02) < 0.18;
  });
  checks.clickArrival = await current();
  assert.ok(Math.hypot(checks.clickArrival.x - 0.65, checks.clickArrival.z + 1.02) < 0.2);
  await page.click('#prepare');
  await page.click('#walk');
  await page.keyboard.down('KeyW');
  try {
    await until(async () => ((await import('/app.js')).viewport.character?.physics.position().z ?? 0) < -1.08);
    await page.waitForTimeout(1100);
  } finally {
    await page.keyboard.up('KeyW');
  }
  feet = await current();
  assert.ok(feet.z > -1.22 && feet.z < -1.08, JSON.stringify(feet));
  checks.wallStop = feet;
  assert.ok(await page.evaluate(async () => (await import('/app.js')).viewport.character.physics.grounded));
  assert.equal(await page.locator('#ghost').innerText(), '幽灵模式');
  await page.click('#ghost');
  assert.equal(await page.locator('#ghost').getAttribute('aria-pressed'), 'true');
  const takeoff = await current();
  async function fly(key, axis, threshold, sign) {
    await page.keyboard.down(key);
    try {
      await until(async ({ axis, threshold, sign }) =>
        sign * (await import('/app.js')).viewport.camera.position[axis] > sign * threshold,
      { axis, threshold, sign });
    } finally { await page.keyboard.up(key); }
  }
  await fly('KeyW', 'z', -2.0, -1); // Beyond the solid partition that stopped ordinary walking.
  await fly('KeyE', 'y', 4.2, 1);
  await shot('09-ghost-flight.png');
  await fly('KeyQ', 'y', 3, -1);
  checks.ghostCamera = await page.evaluate(async () => (await import('/app.js')).viewport.camera.position.toArray());
  assert.deepEqual(await current(), takeoff);
  assert.ok(checks.ghostCamera[2] < -1.7);
  await page.click('#ghost');
  assert.equal(await page.locator('#ghost').getAttribute('aria-pressed'), 'false');
  checks.returnPOV = await expectPOV();
  await page.click('#view');
  assert.equal(await page.locator('#view').textContent(), '切换到第一人称');
  assert.ok(await page.evaluate(async () => (await import('/app.js')).viewport.character.root.visible));
  await page.waitForTimeout(350);
  checks.visiblePixels = await avatarDifference('02-avatar-visible.png');
  // Orbit the third-person camera behind the partition while the walker stays still.
  await orbitBehindWall();
  await page.waitForTimeout(700);
  checks.occludedPixels = await avatarDifference('03-avatar-occluded.png');
  assert.ok(
    checks.visiblePixels > 1000 && checks.occludedPixels < checks.visiblePixels * 0.02,
    JSON.stringify(checks),
  );
  await page.click('#view');
  assert.equal(await page.locator('#view').textContent(), '切换到第三人称');
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(500);
  await page.keyboard.up('ArrowRight');
  checks.firstPerson = await current();
  assert.ok(Math.abs(checks.firstPerson.x - feet.x) > 0.1);
  await page.click('#prepare');
  await openBuiltIn('scan');
  await until(() => document.querySelector('#filename').textContent === '斜坡扫描.ply');
  const scan = await sampleFile();
  await drop('倾斜扫描 A.ply', scan);
  await until(() => document.querySelector('#filename').textContent === '倾斜扫描 A.ply');
  await shot('04-scan-before.png');
  const scanPoint = (x, z) => [x, 0.45 - z * Math.sin(0.22), z * Math.cos(0.22)];
  await page.click('#tools');
  await page.click('#three');
  // Preparation keeps the editor open after leveling, ready for the wall box.
  const floorMarks = [
    [-1.65, 1.2],
    [1.8, 1.2],
    [0.3, -0.6],
  ];
  for (const [x, z] of floorMarks) await clickAt(scanPoint(x, z), true);
  await until(() => !document.querySelector('#editor').hidden);
  assert.equal(await page.locator('#statusBadge').innerText(), '可漫游');
  checks.normal = await page.evaluate(async () => {
    const { world } = (await import('/app.js')).viewport,
      { Vector3 } = await import('three');
    return new Vector3(0, Math.cos(0.22), Math.sin(0.22)).applyQuaternion(world.transform.quaternion).toArray();
  });
  assert.ok(checks.normal[1] > 0.995);
  assert.ok(await page.locator('#editor').isVisible());
  await openAdvanced();
  await page.selectOption('#role', 'wall');
  await page.selectOption('#shape', 'box');
  await page.click('#add');
  await numeric('axis-z', -1.5);
  await page.selectOption('#objects', '');
  await shot('05-scan-leveled.png');
  await page.click('#walk');
  await until(() => document.querySelector('#walk').getAttribute('aria-pressed') === 'true');
  checks.scanSpawn = await current();
  assert.ok(Math.abs(checks.scanSpawn.y) < 0.12);
  // Turn from chooseOpenSpawnYaw's open direction to face the newly placed wall at z = -1.5 (yaw = 0).
  const initialScanYaw = await page.evaluate(async () => (await import('/app.js')).viewport.camera.rotation.y);
  if (Math.abs(initialScanYaw) > 0.02) {
    const cBox = await page.locator('#canvas').boundingBox();
    const sx = cBox.x + cBox.width / 2, sy = cBox.y + cBox.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 6, sy);
    await page.mouse.move(sx + 6 + initialScanYaw / 0.004, sy, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(220);
  }
  await page.keyboard.down('KeyW');
  try {
    await until(async () => ((await import('/app.js')).viewport.character?.physics.position().z ?? 0) < -1.06);
    await page.waitForTimeout(800);
  } finally {
    await page.keyboard.up('KeyW');
  }
  checks.scanStop = await current();
  assert.ok(checks.scanStop.z > -1.26);
  await page.waitForTimeout(350);
  await page.click('#view');
  checks.walkerShadowPixels = await shadowDifference('walker');
  assert.ok(checks.walkerShadowPixels > 25, 'the traveler should cast a visible ground shadow');
  checks.scanVisiblePixels = await avatarDifference('07-scan-avatar-visible.png');
  await orbitBehindWall();
  await page.waitForTimeout(650);
  checks.scanOccludedPixels = await avatarDifference('08-scan-avatar-occluded.png');
  assert.ok(checks.scanVisiblePixels > 1000 && checks.scanOccludedPixels < checks.scanVisiblePixels * 0.02);
  await page.click('#prepare');
  assert.ok(await page.locator('#editor').isVisible());
  await openAdvanced();
  await page
    .locator('#propFile')
    .setInputFiles({ name: '家具.glb', mimeType: 'model/gltf-binary', buffer: prop });
  await until(() => document.querySelector('#objects').selectedOptions[0]?.textContent === '家具.glb');
  await numeric('axis-x', 1.3);
  await numeric('axis-y', 0.48);
  await page.click('[data-tool="rotate"]');
  await numeric('axis-y', 27);
  await page.click('[data-tool="scale"]');
  await numeric('axis-x', 1.2);
  const snapshot = () =>
    page.evaluate(async () => {
      const w = (await import('/app.js')).viewport.world;
      return {
        matrix: w.transform.matrix.toArray(),
        props: w.props.children.map((o) => {
          o.updateMatrix();
          return o.matrix.toArray();
        }),
        roles: w.colliders.children.map((o) => o.userData.role),
        bounds: w.colliders.children.map((o) => { o.updateMatrix(); return o.matrix.toArray(); }),
      };
    });
  const before = await snapshot(),
    download = testTab.download({ timeout: 15000 });
  await page.click('#exportTrigger');
  await page.click('#save');
  const zip = await download;
  const bytes = await readFile(await zip.path());
  const entries = unzipSync(bytes);
  assert.match(zip.suggestedFilename(), /\.world\.zip$/);
  const manifest = JSON.parse(strFromU8(entries['world.json']));
  assert.equal(manifest.format, 'splatforge');
  assert.deepEqual(Buffer.from(entries[manifest.background]), scan);
  assert.deepEqual(before.roles, ['floor', 'wall']);
  assert.equal(Buffer.from(entries['collider.glb']).toString('ascii', 0, 4), 'glTF');
  await drop('回读.world.zip', bytes);
  await until(() => document.querySelector('#walk').getAttribute('aria-pressed') === 'true');
  const after = await snapshot();
  assert.deepEqual(before.roles, after.roles);
  for (const [a, b] of [
    [before.matrix, after.matrix],
    [before.props[0], after.props[0]],
    ...before.bounds.map((matrix, index) => [matrix, after.bounds[index]]),
  ])
    for (let i = 0; i < 16; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-5);
  const restoredFeet = await current();
  assert.ok(Math.hypot(restoredFeet.x - manifest.spawn.x, restoredFeet.z - manifest.spawn.z) < 0.02);
  assert.ok(Math.abs(restoredFeet.y - manifest.spawn.y) < 0.08);
  checks.bundlePOV = await expectPOV();
  await until(() => !document.querySelector('#pick').disabled && document.querySelector('#worldRendering').hidden);
  await shot('06-bundle-walk.png');
  const crop = await sharp(join(out, '06-bundle-walk.png')).extract({ left: 260, top: 180, width: 760, height: 600 }).png().toBuffer();
  const frame = await sharp(crop).stats();
  checks.bundleFrameDeviation = Math.max(...frame.channels.slice(0, 3).map(channel => channel.stdev));
  assert.ok(checks.bundleFrameDeviation > 5, 'the reloaded bundle must present visible scene pixels');
  await page.click('#view');
  checks.propShadowPixels = await shadowDifference('prop');
  assert.ok(checks.propShadowPixels > 25, 'the restored furniture should cast a visible ground shadow');
  checks.bundle = { entries: Object.keys(entries), feet: await current() };
  await page.click('#prepare');
  const spz = Buffer.from(
    await page.evaluate(async () => {
      const { writeSpz } = await import('@sparkjsdev/spark'),
        { world } = (await import('/app.js')).viewport;
      return Array.from(writeSpz(world.visual.packedSplats).fileBytes);
    }),
  );
  await drop('扫描 B.spz', spz);
  await until(() => document.querySelector('#filename').textContent === '扫描 B.spz');
  checks.spz = true;
  await openBuiltIn('ready');
  await until(() => document.querySelector('#walk').getAttribute('aria-pressed') === 'true');
  await page.click('#language');
  await page.click('#ghost');
  assert.equal(await page.locator('#ghost').textContent(), 'Return to ground');
  await page.click('#language');
  assert.equal(await page.locator('#ghost').getAttribute('aria-pressed'), 'true');
  await page.click('#language');
  await page.reload();
  await until(() => document.querySelector('#filename').textContent === 'Mountain Mural Gallery.ply');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.ok(await page.locator('#editor').isHidden());
  await shot('10-english.png');
  await page.click('#language');
  assert.equal(await page.locator('#filename').textContent(), '山影展廊.ply');
  await shot('11-chinese.png');
  await page.click('#tools');
  await shot('12-inspector.png');
  if (!await page.locator('#cameraMode').isVisible()) await openAdvanced();
  assert.equal(await page.locator('#cameraMode').getAttribute('data-mode'), 'exterior');
  await page.click('#cameraMode');
  await page.click('#reframe');
  assert.equal(await page.locator('#cameraMode').getAttribute('data-mode'), 'interior');
  await page.click('#cameraMode');
  await openAdvanced();
  await numeric('scaleValue', 6.67);
  assert.equal(await page.locator('#scaleValue').inputValue(), '6.67');
  await page.locator('#propFile').setInputFiles({ name: 'meter-test.glb', mimeType: 'model/gltf-binary', buffer: prop });
  await until(() => document.querySelector('#objects').selectedOptions[0]?.textContent === 'meter-test.glb');
  assert.ok(await page.evaluate(async () => {
    const w = (await import('/app.js')).viewport.world, { Vector3 } = await import('three');
    const scale = w.props.children[0].getWorldScale(new Vector3());
    return scale.distanceTo(new Vector3(1, 1, 1)) < 1e-5 && Math.abs(w.transform.scale.x - 6.67) < 1e-5;
  }));
  await page.locator('#scale').focus();
  await page.keyboard.press('Home');
  assert.equal(await page.locator('#scaleValue').inputValue(), '0.01');
  await page.keyboard.press('End');
  assert.equal(await page.locator('#scaleValue').inputValue(), '100');
  await page.click('#resetScale');
  assert.equal(await page.locator('#scaleValue').inputValue(), '1');
  checks.calibrationControls = true;
  await page.click('#closeEditor');
  checks.languagePersistence = true;
  // The walk shortcut also levels a fresh scan, generates its first floor and starts walking.
  await openBuiltIn('scan');
  await until(() => document.querySelector('#filename').textContent === '斜坡扫描.ply');
  await page.click('#walk');
  for (const [x, z] of floorMarks) await clickAt(scanPoint(x, z), true);
  await until(() => document.querySelector('#walk').getAttribute('aria-pressed') === 'true');
  assert.ok(await page.evaluate(async () => {
    const v = (await import('/app.js')).viewport;
    return v.character.physics.grounded && v.world.colliders.children.length === 1;
  }));
  checks.walkShortcut = true;
  // A room entrance can leave less space behind the player than the full camera boom.
  await page.click('#prepare');
  await openAdvanced();
  await page.selectOption('#role', 'wall');
  await page.selectOption('#shape', 'box');
  await page.click('#add');
  await page.click('[data-tool="translate"]');
  await numeric('axis-z', 1.4);
  await page.click('#walk');
  await until(() => document.body.classList.contains('is-walking'));
  await expectPOV();
  await page.click('#view');
  checks.followCameraZ = await page.evaluate(async () => (await import('/app.js')).viewport.camera.position.z);
  assert.ok(checks.followCameraZ > 0.4 && checks.followCameraZ < 1.31, 'Follow camera must stay inside the rear wall');
  assert.deepEqual(errors, []);
  assert.ok(
    requests.every(
      (url) => new URL(url).hostname === '127.0.0.1' && !new URL(url).pathname.startsWith('/api/'),
    ),
  );
  checks.allPassed = true;
  console.log('PASS world-walker', JSON.stringify(checks));
} catch (e) {
  if (page) {
    console.error(
      'UI:',
      await page
        .locator('#message')
        .textContent({ timeout: 1200 })
        .catch(() => ''),
    );
    await shot('failure.png').catch(() => {});
  }
  throw e;
} finally {
  await writeFile(
    join(out, 'report.json'),
    JSON.stringify({ checks, errors, chrome: browser?.version() }, null, 2),
  );
  await testTab?.close();
  const closed = new Promise((ok) => server.close(ok));
  server.closeAllConnections();
  await closed;
}
