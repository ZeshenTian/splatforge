import test from 'node:test';
import assert from 'node:assert/strict';
import { Mesh, MeshBasicMaterial, Quaternion, Raycaster, Vector3 } from 'three';
import {
  estimateObjectOrientation,
  estimateObjectCrop,
  computeObjectNormalizeTransform,
  buildObjectProxyCollider,
} from '../src/object-prep.js';
const points = [];
for (let y = 0; y < 20; y++)
  for (let x = -6; x <= 6; x++)
    for (let z = -6; z <= 6; z++) if (x * x + z * z < 36) points.push(x * 0.1, y * 0.1, z * 0.1);
test('object orientation uses format and support geometry', () => {
  assert.equal(estimateObjectOrientation(points, { fileName: 'model.splat' }).flipUp, true);
  assert.equal(estimateObjectOrientation(points, { fileName: 'model.spz' }).flipUp, false);
});
test('crop excludes distant isolated samples', () => {
  const dust = Array.from({ length: Math.round((points.length * 0.15) / 3) * 3 }, (_, i) => 100 + i * 0.3);
  const result = estimateObjectCrop([...points, ...dust]);
  assert.ok(result.keptRatio < 0.9 && result.outlierRatioAfter < 1.15 && result.cropBox.max.x < 10);
});
test('baked transform grounds, centers and scales', () => {
  const t = computeObjectNormalizeTransform(points, { targetHeightMeters: 0.4 });
  assert.ok(Math.abs(t.dimensionsMeters[1] - 0.4) < 0.001);
  assert.ok(new Vector3(0, 0, 0).applyMatrix4(t.matrix).length() < 0.01);
});
test('proxy is closed, bounded and raycastable', () => {
  const geo = buildObjectProxyCollider(points),
    pos = geo.attributes.position,
    edges = new Map();
  assert.ok(pos.count / 3 >= 12 && pos.count / 3 <= 2500);
  for (let i = 0; i < pos.count; i += 3)
    for (let j = 0; j < 3; j++) {
      const key = [j, (j + 1) % 3]
        .map((k) =>
          new Vector3()
            .fromBufferAttribute(pos, i + k)
            .toArray()
            .join(','),
        )
        .sort()
        .join('/');
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  assert.ok([...edges.values()].every((n) => n === 2));
  const mesh = new Mesh(geo, new MeshBasicMaterial());
  const hits = (x) => new Raycaster(new Vector3(x, 1, 3), new Vector3(0, 0, -1)).intersectObject(mesh);
  assert.ok(hits(0).length);
  assert.equal(hits(0.7).length, 0);
});

import { gunzipSync, gzipSync, strFromU8, strToU8, unzipSync, zipSync } from 'three/addons/libs/fflate.module.js';
import { inspectObjectBundle, readObjectBundle, writeObjectBundle } from '../src/files.js';

function objectAsset() {
  // One degree-0 SPZ v2 splat, plus a header-only glTF for archive validation.
  const splat = new Uint8Array(16 + 19);
  const header = new DataView(splat.buffer);
  header.setUint32(0, 0x5053474e, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, 1, true);
  splat[13] = 12;
  const gltf = strToU8('{"asset":{"version":"2.0"}} ');
  const collider = new Uint8Array(20 + gltf.length);
  const binary = new DataView(collider.buffer);
  [0x46546c67, 2, collider.length, gltf.length, 0x4e4f534a].forEach((word, i) => binary.setUint32(i * 4, word, true));
  collider.set(gltf, 20);
  return {
    spzBytes: gzipSync(splat),
    collider,
    dimensionsMeters: [0.42, 0.4, 0.38],
    splatCount: 1,
    sourceName: 'fixture.sog',
  };
}

test('v1 object asset preserves the baked scan, proxy and bottom-center manifest', async () => {
  const source = objectAsset();
  const blob = writeObjectBundle(source);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(Object.keys(archive).sort(), ['asset.json', 'collider.glb', 'object.spz']);
  const { manifest, collider, spzBytes } = await readObjectBundle(blob);
  assert.deepEqual(manifest, {
    format: 'splatforge-object',
    version: 1,
    kind: 'object',
    coordinateSystem: 'y-up',
    unit: 'meter',
    pivot: 'bottom-center',
    splat: 'object.spz',
    collider: 'collider.glb',
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    dimensionsMeters: source.dimensionsMeters,
    splatCount: 1,
    sourceName: source.sourceName,
  });
  assert.deepEqual(collider, source.collider);
  assert.deepEqual(spzBytes, source.spzBytes);
  const { inspectArchive } = await import('../src/review.mjs');
  for (const format of ['splatforge-object', 'world-walker-object']) {
    archive['asset.json'] = strToU8(JSON.stringify({ ...manifest, format }));
    const bytes = zipSync(archive);
    const fromDisk = inspectArchive(bytes, 'plant.object.zip');
    const loaded = await readObjectBundle(bytes);
    assert.deepEqual(loaded.manifest, { ...manifest, format });
    assert.deepEqual(fromDisk.manifest, loaded.manifest);
    assert.deepEqual(loaded.spzBytes, source.spzBytes);
  }
  archive['asset.json'] = strToU8(JSON.stringify({ ...manifest, format: 'splatforge' }));
  assert.throws(() => inspectObjectBundle(zipSync(archive)), /物体清单/);
  archive['asset.json'] = strToU8(JSON.stringify({ ...manifest, version: 2 }));
  assert.throws(() => inspectObjectBundle(zipSync(archive)), /物体清单/);
});

test('re-exporting an unchanged legacy object writes a current package and returns matching metadata', async () => {
  const source = objectAsset();
  const blob = writeObjectBundle({ ...source, spzName: 'old-scan.spz' });
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const manifest = JSON.parse(strFromU8(archive['asset.json']));
  archive['asset.json'] = strToU8(JSON.stringify({ ...manifest, format: 'world-walker-object' }));
  const original = await readObjectBundle(zipSync(archive));
  const { exportObject } = await import('../src/object-export.js');
  const { Box3 } = await import('three');
  const bounds = new Box3(new Vector3(0, 0, 0), new Vector3(1, 1, 1));
  const output = await exportObject({ objectAsset: original }, {
    baked: true, cropBox: bounds, fullBox: bounds, rotationQuat: new Quaternion(),
    opacityThreshold: 0, targetHeightMeters: original.manifest.dimensionsMeters[1],
  });
  const saved = await readObjectBundle(output.blob);
  assert.equal(original.manifest.format, 'world-walker-object');
  assert.equal(saved.manifest.format, 'splatforge-object');
  assert.equal(saved.manifest.splat, 'object.spz');
  assert.deepEqual(output.manifest, saved.manifest);
  assert.deepEqual(output.metadata, saved.metadata);
  assert.deepEqual(saved.spzBytes, source.spzBytes);
  assert.deepEqual(saved.collider, source.collider);
});

test('object reader bounds the outer ZIP and the actual inner gzip expansion', async () => {
  const blob = writeObjectBundle(objectAsset());
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const archive = unzipSync(bytes);
  const centralDirectory = new DataView(bytes.buffer).getUint32(bytes.length - 6, true);
  new DataView(bytes.buffer).setUint32(centralDirectory + 24, 512 * 1024 ** 2 + 1, true);
  assert.throws(() => inspectObjectBundle(bytes), /条目大小/);

  const spz = archive['object.spz'];
  const trailer = new DataView(spz.buffer, spz.byteOffset + spz.length - 4, 4);
  trailer.setUint32(0, 512 * 1024 ** 2 + 1, true);
  assert.throws(() => inspectObjectBundle(zipSync(archive)), /512 MiB/);
  trailer.setUint32(0, 34, true); // Actual output is 35 bytes.
  assert.throws(() => inspectObjectBundle(zipSync(archive)), /实际解压长度/);
});

import { rotateBakedSpzSH } from '../src/object-sh.js';

// Independent reference via associated Legendre recurrence (Condon–Shortley phase).
function realHarmonic(l, m, direction) {
  const k = Math.abs(m), z = direction.z;
  let p = 1;
  for (let i = 1; i <= k; i++) p *= -(2 * i - 1) * Math.sqrt(1 - z * z);
  let previous = 0;
  for (let n = k + 1; n <= l; n++) {
    const next = ((2 * n - 1) * z * p - (n + k - 1) * previous) / (n - k);
    previous = p;
    p = next;
  }
  let ratio = 1;
  for (let i = l - k + 1; i <= l + k; i++) ratio /= i;
  const phi = Math.atan2(direction.y, direction.x);
  const angle = m < 0 ? Math.sin(k * phi) : Math.cos(k * phi);
  return p * Math.sqrt((2 * l + 1) * ratio * (m ? 2 : 1) / (4 * Math.PI)) * angle;
}

function radiance(bytes, l, d, channel) {
  let sum = 0;
  for (let m = -l; m <= l; m++) {
    const index = l * l - 1 + l + m;
    sum += (bytes[index * 3 + channel] - 128) * realHarmonic(l, m, d) / 128;
  }
  return sum;
}

test('rotated SPZ RGB lobes follow the object for degrees 1–3 about three axes', async () => {
  const raw = new Uint8Array(16 + 19 + 45);
  raw.set(gunzipSync(objectAsset().spzBytes));
  raw[12] = 3;
  const sh = raw.subarray(35);
  for (let i = 0; i < sh.length; i++) sh[i] = 128 + (i * 29 % 95) - 47;
  const original = gzipSync(raw);
  assert.equal(await rotateBakedSpzSH(original, [0, 0, 0, -1], 3), original);
  const dc = objectAsset().spzBytes;
  assert.equal(await rotateBakedSpzSH(dc, [1, 0, 0, 0], 0), dc);
  const rotations = [
    new Quaternion(1, 0, 0, 0),
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2),
    new Quaternion().setFromAxisAngle(new Vector3(2, -3, 1).normalize(), 0.83),
  ];
  for (const rotation of rotations) {
    const output = gunzipSync(await rotateBakedSpzSH(original, rotation.toArray(), 3));
    assert.deepEqual(output.subarray(0, 35), raw.subarray(0, 35));
    for (let s = 0; s < 30; s++) {
      const d = new Vector3(Math.cos(s * 2.4), Math.sin(s * 2.4), (s - 14.5) / 10).normalize();
      const after = d.clone().applyQuaternion(rotation);
      for (const l of [1, 2, 3]) {
        for (const c of [0, 1, 2]) {
          const delta = Math.abs(radiance(sh, l, d, c) - radiance(output.subarray(35), l, after, c));
          assert.ok(delta < 0.008, 'Directional RGB error after byte quantization: ' + delta);
        }
      }
    }
  }
});

test('floor evidence recognizes nonmetric and Z-up spaces but leaves a flat hollow subject in object mode', async () => {
  const { classifyScanKind } = await import('../src/object-prep.js');
  const { Box3, Vector3 } = await import('three');
  const room = [], subject = [];
  for (let i = 0; i < 75; i++) for (let j = 0; j < 75; j++) {
    const x = (i / 74 - .5) * 7, z = (j / 74 - .5) * 8;
    room.push([x, 0, z], [x, (j / 74) * 2.5, -4]);
    const theta = i / 74 * Math.PI, phi = j / 74 * 2 * Math.PI;
    subject.push([Math.sin(theta) * Math.cos(phi) * 3.5, Math.cos(theta), Math.sin(theta) * Math.sin(phi) * 4]);
  }
  function classify(points, transform) {
    const coordinates = points.map(p => new Vector3(...transform(p)));
    return classifyScanKind(Float32Array.from(coordinates.flatMap(p => p.toArray())), {
      coreBox: new Box3().setFromPoints(coordinates),
    }).kind;
  }
  assert.equal(classify(room, p => p), 'scene');
  assert.equal(classify(room, ([x,y,z]) => [20+x*.03, -12+z*.03, 5-y*.03]), 'scene');
  assert.equal(classify(subject, p => p), 'object');
});
