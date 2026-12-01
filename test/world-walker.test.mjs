import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { boxBoundary, computeCoreBounds, estimateEnclosure, scanFraming, levelingMatrix, pickSurfaceHit, pivotTransformMatrix, scaleFactorFromMeasurement } from '../src/geometry.js';
import { readWorldSource, writeWorldBundle, writeCollisionAssets, meshWorldHint, checkSplatPly, checkSplatRaw, checkSpz, WorldInputError } from '../src/files.js';
import { scanFile } from '../src/examples.js';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'three/addons/libs/fflate.module.js';
import { loadWorld } from '../src/world.js';
import { extractCollisionMeshes } from '../src/shared/mesh-world.js';
import { initPhysics, WalkingWorld, PLAYER } from '../src/shared/walk-physics.js';
import { planResidentRoute } from '../src/shared/resident-walk.js';
import { chooseOpenSpawnYaw } from '../src/walking.js';
import { gzipSync } from 'node:zlib';
import { buildAutoColliders } from '../src/auto-collider.js';

test('two known endpoints calibrate a metric scale within the supported range', () => {
  const a = new T.Vector3(10, 10, -20), b = new T.Vector3(10, 10, -18);
  assert.equal(scaleFactorFromMeasurement(a, b, 5), 2.5);
  assert.equal(scaleFactorFromMeasurement(a, b, 0.001), 0.01);
  assert.equal(scaleFactorFromMeasurement(a, b, 1000), 100);
  assert.throws(() => scaleFactorFromMeasurement(a, a, 1), /两点过近/);
  assert.throws(() => scaleFactorFromMeasurement(a, b, 0), /大于 0/);
});

function floorCloud(height) {
  const points = [];
  for (let x = -60; x <= 60; x++) {
    for (let z = -60; z <= 60; z++) points.push(x / 20, height(z / 20), z / 20);
  }
  return points;
}

async function walkOnGenerated(points, start, yaw) {
  const generated = buildAutoColliders(Float32Array.from(points));
  assert.ok(generated.floorGeometry);
  const group = new T.Group();
  for (const mesh of [generated.floorGeometry, generated.wallGeometry]) {
    if (mesh) group.add(new T.Mesh(mesh));
  }
  group.updateMatrixWorld(true);
  await initPhysics();
  const world = new WalkingWorld(extractCollisionMeshes(group));
  try {
    world.spawn(start);
    const before = world.position();
    for (let i = 0; i < 120; i++) world.step({ forward: 1, yaw });
    return { generated, before, after: world.position() };
  } finally {
    world.dispose();
    for (const mesh of group.children) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }
}

test('automatic ground triangles face up and support walking uphill', async () => {
  const { before, after, generated } = await walkOnGenerated(floorCloud((z) => 0.25 * (z + 3)),
    { x: 0, y: 0.25, z: -2 }, Math.PI);
  const position = generated.floorGeometry.getAttribute('position');
  const normal = generated.floorGeometry.getAttribute('normal');
  generated.floorGeometry.computeBoundingBox();
  const box = generated.floorGeometry.boundingBox;
  assert.ok(box.max.y - box.min.y > 1 && position.count > 0);
  for (let i = 0; i < normal.count; i++) assert.ok(normal.getY(i) > 0.7);
  assert.ok(after.y - before.y > 0.4, JSON.stringify({ before, after }));
});

test('automatic wall mesh stops Rapier at the scanned wall', async () => {
  const points = floorCloud(() => 0);
  for (let x = -60; x <= 60; x++) {
    for (let y = 1; y <= 44; y++) points.push(x / 20, y / 20, -1.5);
  }
  const { after, generated } = await walkOnGenerated(points, { x: 0, y: 0, z: 0 }, 0);
  assert.ok(generated.wallGeometry && generated.stats.wallBoxes >= 1);
  assert.ok(after.z < -0.5 && after.z > -1.35, JSON.stringify(after));
});

test('automatic collision preserves both levels of an overlapping duplex', () => {
  const { floorGeometry, wallGeometry, stats } = buildAutoColliders(Float32Array.from([
    ...floorCloud(() => 0), ...floorCloud(() => 2.6),
  ]));
  assert.ok(stats.floorLayers >= 2);
  floorGeometry.computeBoundingBox();
  assert.ok(Math.abs(floorGeometry.boundingBox.min.y) < 0.1);
  assert.ok(Math.abs(floorGeometry.boundingBox.max.y - 2.6) < 0.1);
  floorGeometry.dispose();
  wallGeometry?.dispose();
});

test('automatic stairs connect both landings and the upstairs wall blocks walking', async () => {
  const points = [];
  for (let ix = -16; ix <= 16; ix++) {
    for (let iz = -16; iz <= 16; iz++) {
      const x = ix / 4, z = iz / 4;
      points.push(x, 0, z);
      if (z <= -0.5 && !(x > 1.95 && z > -0.96)) points.push(x, 2.6, z);
    }
  }
  for (let step = 0; step <= 12; step++) {
    for (let x = 2.4; x <= 3.85; x += 0.15) points.push(x, step * 0.2, 2.2 - step * 0.24);
  }
  for (let x = 0.5; x <= 3.85; x += 0.15) {
    for (let y = 2.65; y < 4.8; y += 0.12) points.push(x, y, -2.75);
  }
  // Match Spark's packed point precision at a far-from-origin scan.
  const origin = [180, 42, -240];
  const packed = Float32Array.from(points, (value, i) =>
    T.DataUtils.fromHalfFloat(T.DataUtils.toHalfFloat(value + origin[i % 3])),
  );
  const coreBox = new T.Box3(new T.Vector3(176.25, 42, -243.75), new T.Vector3(183.75, 46.34375, -236.5));
  const { floorGeometry, wallGeometry, stats } = buildAutoColliders(packed, { coreBox, cellSize: 0.45 });
  assert.ok(stats.rampTris > 0);
  assert.equal(stats.wallBoxesByLayer[0], 0);
  assert.equal(stats.wallBoxesByLayer[1], 1);
  const group = new T.Group();
  group.add(new T.Mesh(floorGeometry), new T.Mesh(wallGeometry));
  group.updateMatrixWorld(true);
  await initPhysics();
  const physics = new WalkingWorld(extractCollisionMeshes(group));
  try {
    physics.spawn({ x: 183.1, y: 42, z: -236.75 });
    for (let i = 0; i < 340; i++) {
      physics.step({ forward: 1, yaw: 0 });
      assert.ok(physics.grounded);
    }
    const end = physics.position();
    assert.ok(end.y > 44.55 && end.z < -242.1 && end.z > -242.7, JSON.stringify(end));
    assert.equal(physics.resets, 0);
    assert.ok(physics.shellBlocksRay({ ...end, y: end.y + 0.8 }, { x: 0, y: 0, z: -1 }, 0.6));
  } finally {
    physics.dispose();
    for (const mesh of group.children) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }
});

test('isolated floaters do not become automatic walls', () => {
  const points = floorCloud(() => 0);
  for (const [x, z] of [[-2.4,-2.1],[-1.4,-.7],[-.4,1.9],[.1,-2.7],[.8,1.1],[1.6,-1.7],[2,2.2],[2.7,.5]]) {
    points.push(x, 1.1, z);
  }
  const { floorGeometry, wallGeometry, stats } = buildAutoColliders(Float32Array.from(points));
  assert.ok(floorGeometry);
  assert.equal(wallGeometry, null);
  assert.equal(stats.wallBoxes, 0);
  floorGeometry.dispose();
});

test('core bounds trim by axis, exclude invalid triples, and keep exact bounds below 64 points', () => {
  const room = Array.from({ length: 200 }, (_, i) => [i % 2 ? 3.6 : -3.6, i % 3 ? 2.6 : 0, i % 4 ? -3.2 : 3.2]);
  const { box, rawBox, outlierRatio } = computeCoreBounds([...room, [500, 300, -600], [NaN, 800, 0]]);
  assert.deepEqual(box.min.toArray(), [-3.6, 0, -3.2]);
  assert.deepEqual(box.max.toArray(), [3.6, 2.6, 3.2]);
  assert.equal(rawBox.max.y, 300);
  assert.ok(outlierRatio > 60);
  const small = Float32Array.from([1, 5, 0, -500, 2, 11, Infinity, 0, 900]);
  assert.deepEqual(computeCoreBounds(small).box.min.toArray(), [-500, 2, 0]);
  assert.deepEqual(computeCoreBounds(small).box.max.toArray(), [1, 5, 11]);
  assert.ok(computeCoreBounds([[0, NaN, 2]]).box.isEmpty());
  const sky = Array.from({ length: 35 }, (_, i) => [100 * Math.cos(i), 100 * Math.sin(i), 70]);
  assert.ok(scanFraming([...room, ...sky]).box.max.z < 4);
});

test('interior framing needs surrounding walls and a floor, roof or outer shell', () => {
  const box = new T.Box3(new T.Vector3(-4, 0, -4), new T.Vector3(4, 3, 4));
  const walls = [], roof = [], floor = [], solid = [];
  for (let i = 0; i < 128; i++) {
    const a = i * Math.PI / 64;
    walls.push([3.8 * Math.cos(a), 1.5, 3.8 * Math.sin(a)]);
    roof.push([2 * Math.cos(a), 3, 2 * Math.sin(a)]);
    floor.push([2 * Math.cos(a), 0, 2 * Math.sin(a)]);
    solid.push([Math.cos(a), 1.5, Math.sin(a)]);
  }
  assert.ok(estimateEnclosure([...walls, ...roof], box));
  assert.ok(estimateEnclosure([...walls, ...floor], box));
  assert.equal(estimateEnclosure(walls, box), false);
  assert.equal(estimateEnclosure([...walls.slice(0, 40), ...roof], box), false);
  assert.equal(estimateEnclosure([...walls, ...roof, ...solid], box), false);
  assert.equal(estimateEnclosure(roof, box), false);

  // Upright open-air courtyard keeps Y-up preview while inverted courtyard flips.
  const courtyardWalls = [];
  for (let i = 0; i < 128; i++) {
    const a = i * Math.PI / 64;
    for (const y of [0.8, 1.5, 2.2, 3]) courtyardWalls.push([3.8 * Math.cos(a), y, 3.8 * Math.sin(a)]);
  }
  const uprightCourtyard = [...courtyardWalls, ...floor];
  const invertedCourtyard = uprightCourtyard.map(([x, y, z]) => [x, -y, z]);
  assert.equal(scanFraming(uprightCourtyard).enclosed, true);
  assert.equal(scanFraming(uprightCourtyard).upSign, 1);
  assert.equal(scanFraming(invertedCourtyard).enclosed, true);
  assert.equal(scanFraming(invertedCourtyard).upSign, -1);

  // Taller-than-wide subjects stay exterior regardless of Y orientation.
  const tallBox = new T.Box3(new T.Vector3(-1.2, 0, -1.2), new T.Vector3(1.2, 3, 1.2));
  const tallRim = walls.map(([x, y, z]) => [x * 0.3, y, z * 0.3]);
  const tallBase = floor.map(([x, y, z]) => [x * 0.3, y, z * 0.3]);
  const tallTop = roof.map(([x, y, z]) => [x * 0.3, y, z * 0.3]);
  assert.equal(estimateEnclosure([...tallRim, ...tallBase], tallBox), false);
  assert.equal(estimateEnclosure([...tallRim, ...tallTop], tallBox), false);
});

test('a one-sided distant sky sets the panorama preview up, while a symmetric sky keeps the object view', () => {
  const foreground = Array.from({ length: 800 }, (_, i) => [Math.cos(i), 0.2 * Math.sin(i * 1.3), Math.sin(i)]);
  const sky = Array.from({ length: 240 }, (_, i) => [70 * Math.cos(i), -90, 70 * Math.sin(i)]);
  const inverted = scanFraming([...foreground, ...sky]);
  assert.ok(inverted.panorama && inverted.upSign === -1);
  assert.ok(inverted.box.getSize(new T.Vector3()).length() < 4);
  const dome = sky.map(([x,y,z], i) => [x, i % 2 ? y : -y, z]);
  assert.equal(scanFraming([...foreground, ...dome]).panorama, false);
});

test('flips and metric scaling leave a distant pivot fixed', () => {
  const pivot = new T.Vector3(180, 42, -240);
  const above = pivot.clone().add(new T.Vector3(0, 1, 0));
  for (const [delta, offset] of [[new T.Matrix4().makeRotationX(Math.PI), -1], [new T.Matrix4().makeScale(5, 5, 5), 5]]) {
    const matrix = pivotTransformMatrix(pivot, delta);
    assert.ok(pivot.clone().applyMatrix4(matrix).distanceTo(pivot) < 1e-9);
    assert.ok(Math.abs(above.clone().applyMatrix4(matrix).y - pivot.y - offset) < 1e-9);
  }
});

test('level picks prefer the first dense surface, with a sparse-scan fallback', () => {
  const hits = [1, 2.4, 2.41, 4, 4.01].map((distance) => ({ distance }));
  assert.equal(pickSurfaceHit(hits), hits[1]);
  assert.equal(pickSurfaceHit([hits[0], hits[3]]), hits[0]);
  assert.equal(pickSurfaceHit([]), undefined);
});

test('raw SPLAT record lengths and gzip SPZ headers are checked before decoding', async () => {
  for (const length of [32, 96]) checkSplatRaw(new Uint8Array(length));
  for (const length of [0, 31, 33]) assert.throws(() => checkSplatRaw(new Uint8Array(length)), WorldInputError);
  checkSpz(gzipSync('NGSP'));
  for (const bytes of [new Uint8Array(24), Uint8Array.of(0x1f, 0x8b, 8), new Uint8Array(24).fill(0x1f)])
    await assert.rejects(loadWorld(new File([bytes], 'broken.spz')), WorldInputError);
  for (const suffix of ['splat', 'KSPLAT', 'sog']) {
    const file = new File([new Uint8Array(32)], 'room.' + suffix);
    assert.equal((await readWorldSource(file)).background, file);
    const bundle = await writeWorldBundle({ background: file, collider: new Uint8Array(), matrix: new T.Matrix4().toArray(), props: [] });
    assert.equal((await readWorldSource(new File([bundle], 'room.world.zip'))).background.name, file.name);
  }
});

test('three-point leveling maps tilted points to zero with either winding', () => {
  const a = new T.Vector3(4, 2, 1),
    b = new T.Vector3(7, 2, 1),
    c = new T.Vector3(4, 3, 5);
  for (const pts of [
    [a, b, c],
    [c, b, a],
  ]) {
    const m = levelingMatrix(...pts);
    for (const p of pts) assert.ok(Math.abs(p.clone().applyMatrix4(m).y) < 1e-7);
  }
  assert.throws(() => levelingMatrix(a, a, c), /共线/);
  assert.throws(() => levelingMatrix(a, b, a.clone().lerp(b, 0.5)), /共线/);
});
test('standalone meshes, mesh bundles, generic ZIP and multiple worlds are rejected before rendering', async () => {
  for (const name of ['room.GLB', 'floor.gltf'])
    await assert.rejects(loadWorld(new File([''], name)), { message: meshWorldHint });
  await assert.rejects(loadWorld(new File([''], 'notes.zip')), /请选择一个/);
  await assert.rejects(loadWorld([scanFile(), scanFile()]), /请选择一个/);
  const archive = (entries) => new File([zipSync(entries)], 'legacy.world.zip');
  await assert.rejects(loadWorld(archive({})), /world.json/);
  await assert.rejects(loadWorld(archive({
    'world.json': strToU8(JSON.stringify({ format: 'world-walker', version: 1, background: 'scene.glb' })),
  })), { message: meshWorldHint });
});

test('PLY requires Gaussian vertex attributes, including packed PLY', async () => {
  const plain = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nelement face 1\nend_header\n';
  await assert.rejects(loadWorld(new File([plain], 'triangles.ply')), /缺少高斯点属性/);
  const properties = ['packed_position', 'packed_rotation', 'packed_scale', 'packed_color'];
  const packed = ['ply', 'format binary_little_endian 1.0', 'element vertex 1',
    ...properties.map((p) => 'property uint ' + p), 'end_header', ''].join('\r\n');
  assert.doesNotThrow(() => checkSplatPly(strToU8(packed)));
  checkSplatPly(new Uint8Array(await scanFile().arrayBuffer()));
});

test('world.zip round-trips scan bytes, collider bytes, calibration, spawn and placed prop', async () => {
  const background = scanFile(), prop = new File(['prop data'], 'stool.glb');
  const matrix = new T.Matrix4().makeRotationX(-0.22).toArray(), propMatrix = new T.Matrix4().makeTranslation(1, 0, 2).toArray();
  const gltf = strToU8('{"asset":{"version":"2.0"}} ');
  const collider = new Uint8Array(20 + gltf.length);
  const header = new DataView(collider.buffer);
  [0x46546c67, 2, collider.length, gltf.length, 0x4e4f534a].forEach((value, i) => header.setUint32(4*i, value, true));
  collider.set(gltf, 20);
  const spawn = { x: 0, y: 0, z: 1.35 };
  const colliderStats = { floorTris: 732, rampTris: 0, wallBoxes: 54, floorLayers: 2 };
  const zip = await writeWorldBundle({ background, collider, matrix, props: [{ file: prop, matrix: propMatrix }], spawn, colliderStats });
  const bytes = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  const manifest = JSON.parse(strFromU8(bytes['world.json']));
  const { inspectArchive } = await import('../src/review.mjs');
  assert.equal(manifest.format, 'splatforge');
  assert.deepEqual(inspectArchive(new Uint8Array(await zip.arrayBuffer()), 'new.world.zip').manifest, manifest);
  const assets = unzipSync(new Uint8Array(await writeCollisionAssets({ collider, matrix, spawn }).arrayBuffer()));
  assert.equal(JSON.parse(strFromU8(assets['world.json'])).format, 'splatforge');
  assert.equal(manifest.background, 'source/' + background.name);
  assert.equal(manifest.collider, 'collider.glb');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.coordinateSystem, 'y-up');
  assert.equal(manifest.unit, 'meter');
  assert.deepEqual(manifest.colliderStats, colliderStats);
  const restored = await readWorldSource(new File([zip], 'roundtrip.WORLD.ZIP'));
  assert.deepEqual(restored.manifest, manifest);
  assert.deepEqual(await restored.background.arrayBuffer(), await background.arrayBuffer());
  assert.deepEqual(new Uint8Array(await restored.collider.arrayBuffer()), collider);
  assert.deepEqual(restored.matrix, matrix);
  assert.deepEqual(restored.spawn, spawn);
  assert.deepEqual(restored.props[0].matrix, propMatrix);
  assert.equal(await restored.props[0].file.text(), 'prop data');
  const { coordinateSystem, unit, colliderStats: measured, ...oldManifest } = manifest;
  oldManifest.format = 'world-walker';
  bytes['world.json'] = strToU8(JSON.stringify(oldManifest));
  assert.deepEqual(inspectArchive(zipSync(bytes), 'legacy.world.zip').manifest, oldManifest);
  const legacy = await readWorldSource(new File([zipSync(bytes)], 'legacy.world.zip'));
  assert.deepEqual(legacy.spawn, spawn);
  assert.deepEqual(legacy.matrix, matrix);
  delete bytes['collider.glb'];
  await assert.rejects(readWorldSource(new File([zipSync(bytes)], 'broken.world.zip')), /缺少 collider.glb/);
});

test('a grounded walking route reaches the other side by rounding a solid partition', async () => {
  await initPhysics();
  const room = new T.Group();
  const floor = boxBoundary(10, 0.2, 8, 'floor');
  const wall = boxBoundary(3, 2.3, 0.25, 'wall');
  floor.position.y = -0.1;
  wall.position.set(0, 1.15, -1.3);
  room.add(floor, wall);
  room.updateMatrixWorld(true);
  const physics = new WalkingWorld(extractCollisionMeshes(room));
  try {
    const start = physics.spawn({ x: 0, y: 0, z: 0 });
    assert.equal(floor.userData.role, 'floor');
    assert.equal(wall.userData.role, 'wall');
    for (let i = 0; i < 140; i++) physics.step({ forward: 1, yaw: 0 });
    assert.ok(physics.grounded && Math.abs(physics.position().y) < 0.08);
    assert.ok(physics.position().z > -1.0 && physics.position().z < -0.83);
    physics.spawn(start);
    const goal = { x: 0, y: 0, z: -2.5 };
    const route = planResidentRoute(physics, start, goal, { ...PLAYER, supportRadius: 0.24 });
    assert.ok(route?.some((point) => Math.abs(point.x) > 1.5 + PLAYER.radius));
    let index = 0;
    for (let tick = 0; tick < 750 && index < route.length; tick++) {
      const p = physics.position(),
        target = route[index];
      if (Math.hypot(p.x - target.x, p.z - target.z) < 0.1) {
        index++;
        continue;
      }
      physics.step({ forward: 1, yaw: Math.atan2(p.x - target.x, p.z - target.z) });
    }
    const p = physics.position();
    assert.ok(Math.hypot(p.x - goal.x, p.z - goal.z) < 0.12);
    assert.ok(Math.abs(p.y) < 0.08);
  } finally {
    physics.dispose();
  }
});

test('role-filtered floor ignores low desks and allows walking and routing through a 0.60m aisle', async () => {
  await initPhysics();
  const room = new T.Group();
  const floor = boxBoundary(8, 0.2, 8, 'floor');
  floor.position.y = -0.1;
  // Two rows of 0.78m-tall desks leaving a 0.60m aisle centered on x = 0 (from x = -0.30 to x = +0.30).
  const leftDesk = boxBoundary(1.2, 0.78, 3.0, 'wall');
  leftDesk.position.set(-0.90, 0.39, 0);
  const rightDesk = boxBoundary(1.2, 0.78, 3.0, 'wall');
  rightDesk.position.set(0.90, 0.39, 0);
  room.add(floor, leftDesk, rightDesk);
  room.updateMatrixWorld(true);
  const extracted = extractCollisionMeshes(room);
  assert.deepEqual(extracted.map((m) => m.role), ['floor', 'wall', 'wall']);
  const physics = new WalkingWorld(extracted);
  try {
    // Desk tops must never be mistaken for walkable floor.
    assert.ok(Math.abs(physics.floorAt(-0.9, 0, 1.4, 4)) < 1e-3);
    assert.ok(Math.abs(physics.floorAt(0.9, 0, 1.4, 4)) < 1e-3);
    // Standing inside the 0.60m aisle is valid, while standing inside a desk is blocked.
    assert.equal(physics.canStand(0, 0, 0), true);
    assert.equal(physics.canStand(-0.9, 0, 0), false);
    const start = physics.spawn({ x: 0, y: 0, z: 2.2 });
    const goal = { x: 0, y: 0, z: -2.2 };
    const route = planResidentRoute(physics, start, goal, { ...PLAYER, supportRadius: 0.18 });
    assert.ok(route && route.length > 0);
    // Walking straight through the 0.60m aisle succeeds without resets.
    for (let i = 0; i < 200; i++) physics.step({ forward: 1, yaw: 0 });
    assert.ok(physics.position().z < -1.8, JSON.stringify(physics.position()));
    assert.equal(physics.resets, 0);
    // Walking directly into the left desk stops cleanly outside the desk footprint.
    physics.spawn({ x: 0, y: 0, z: 0 });
    for (let i = 0; i < 120; i++) physics.step({ forward: 1, yaw: Math.PI / 2 });
    assert.ok(physics.position().x > -0.30, JSON.stringify(physics.position()));
  } finally {
    physics.dispose();
  }
});

test('long-range click-to-walk succeeds over a 22m 10-degree hillside slope', async () => {
  await initPhysics();
  const slopeAngle = (10 * Math.PI) / 180;
  const slope = Math.tan(slopeAngle);
  const length = 30;
  const geom = new T.PlaneGeometry(8, length, 4, 30);
  geom.rotateX(-Math.PI / 2);
  const pos = geom.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    pos.setY(i, -z * slope);
  }
  geom.computeVertexNormals();
  const road = new T.Mesh(geom);
  road.userData.role = 'floor';
  const group = new T.Group();
  group.add(road);
  group.updateMatrixWorld(true);
  const physics = new WalkingWorld(extractCollisionMeshes(group));
  try {
    const startZ = 11, goalZ = -11;
    const start = physics.spawn({ x: 0, y: -startZ * slope, z: startZ });
    const goal = { x: 0, y: -goalZ * slope, z: goalZ };
    const t0 = performance.now();
    const route = planResidentRoute(physics, start, goal, { ...PLAYER, supportRadius: 0.18 });
    const elapsed = performance.now() - t0;
    assert.ok(route && route.length > 50, 'expected multi-segment hillside route');
    assert.ok(elapsed < 100, `route planning took ${elapsed.toFixed(1)}ms`);
    assert.ok(Math.abs(route.at(-1).z - goalZ) < 0.05);
    assert.ok(Math.abs(route.at(-1).y - goal.y) < 0.1);
  } finally {
    physics.dispose();
    geom.dispose();
  }
});

test('chooseOpenSpawnYaw honors spawnYaw override and faces away from nearby obstacles toward open space', async () => {
  await initPhysics();
  const room = new T.Group();
  const floor = boxBoundary(12, 0.2, 12, 'floor');
  floor.position.y = -0.1;
  // Block -Z, +X, and -X near (0, 0, 0), leaving +Z completely open.
  const frontBlocker = boxBoundary(3, 1.5, 0.4, 'wall');
  frontBlocker.position.set(0, 0.75, -0.7);
  const leftBlocker = boxBoundary(0.4, 1.5, 3, 'wall');
  leftBlocker.position.set(-0.7, 0.75, 0);
  const rightBlocker = boxBoundary(0.4, 1.5, 3, 'wall');
  rightBlocker.position.set(0.7, 0.75, 0);
  room.add(floor, frontBlocker, leftBlocker, rightBlocker);
  room.updateMatrixWorld(true);
  const physics = new WalkingWorld(extractCollisionMeshes(room));
  try {
    const feet = physics.spawn({ x: 0, y: 0, z: 0 });
    assert.equal(chooseOpenSpawnYaw(physics, feet, { manifest: { spawnYaw: 1.25 } }), 1.25);
    const yaw = chooseOpenSpawnYaw(physics, feet, {});
    // Facing +Z corresponds to dir = (-sin(yaw), -cos(yaw)) ≈ (0, +1), so -cos(yaw) > 0.85.
    assert.ok(-Math.cos(yaw) > 0.85, `expected yaw facing +Z, got ${yaw}`);
  } finally {
    physics.dispose();
  }
});
