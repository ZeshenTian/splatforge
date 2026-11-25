import { Box3, Matrix4, Mesh, MeshBasicMaterial, Quaternion, Vector3 } from 'three';
import { encodeObjectBundle } from './files.js';
import { rotateBakedSpzSH } from './object-sh.js';
import { binaryScene } from './world.js';
import {
  buildObjectProxyCollider, computeObjectNormalizeTransform, estimateObjectCrop, estimateObjectOrientation,
} from './object-prep.js';

const centersCache = new WeakMap();

function pointData(world) {
  if (centersCache.has(world)) return centersCache.get(world);
  const visual = world.visual;
  if (!visual.packedSplats?.packedArray) throw new Error('请重新以完整分辨率打开物体');
  const data = new Float32Array(visual.numSplats * 4);
  visual.forEachSplat((i, center, _scale, _rotation, opacity) => {
    center.toArray(data, i * 4);
    data[i * 4 + 3] = opacity;
  });
  centersCache.set(world, data);
  return data;
}

export function prepareObject(world, { baked = false } = {}) {
  const samples = world.surfaceSamples;
  const { flipUp } = estimateObjectOrientation(samples, { fileName: world.name, rawUpHint: world.previewUp });
  const autoFlipped = !baked && flipUp;
  const rotationQuat = autoFlipped ? new Quaternion(1, 0, 0, 0) : new Quaternion();
  const upright = new Float32Array(samples);
  if (autoFlipped) {
    for (let i = 0; i < upright.length; i += 3) {
      upright[i + 1] *= -1;
      upright[i + 2] *= -1;
    }
  }
  const crop = estimateObjectCrop(upright);
  const defaultCrop = baked ? world.localBounds.clone() :
    crop.cropBox.clone().applyMatrix4(new Matrix4().makeRotationFromQuaternion(rotationQuat.clone().invert()));
  // Detached sky shells can dominate the voxel grid. Reuse the scan's robust
  // foreground fit for this extreme long-tail case before opening the studio.
  const coreSize = world.coreBounds.getSize(new Vector3());
  if (!baked && world.localBounds.getSize(new Vector3()).length() > coreSize.length() * 40) {
    const foreground = world.coreBounds.clone().expandByVector(coreSize.multiplyScalar(.07));
    if (defaultCrop.intersectsBox(foreground)) defaultCrop.intersect(foreground);
  }
  return {
    cropBox: defaultCrop.clone(), defaultCrop, fullBox: world.localBounds.clone(), rotationQuat, autoFlipped,
    targetHeightMeters: baked ? world.objectAsset?.manifest.dimensionsMeters[1] : undefined,
    opacityThreshold: baked ? 0 : .04, baked,
    keptRatio: crop.keptRatio, outlierRatioBefore: crop.outlierRatioBefore, outlierRatioAfter: crop.outlierRatioAfter,
  };
}

export function measureObject(world, settings) {
  const { cropBox, rotationQuat, opacityThreshold, targetHeightMeters, baked } = settings;
  const data = pointData(world);
  const point = new Vector3(), heights = [];
  const stride = Math.max(1, Math.floor(data.length / (4 * 32768)));
  const matches = offset => data[offset + 3] >= opacityThreshold && cropBox.containsPoint(point.fromArray(data, offset));
  for (let k = 0; k < data.length; k += 4 * stride) {
    if (matches(k)) heights.push(point.applyQuaternion(rotationQuat).y);
  }
  heights.sort((a,b) => a-b);
  // Trim bottom noise once, when first preparing a raw scan.
  const minRotatedY = !baked && heights.length >= 100 ? heights[Math.floor(heights.length * .01)] : -Infinity;
  const bounds = new Box3(), proxyPoints = [];
  let splatCount = 0;
  for (let k = 0; k < data.length; k += 4) {
    if (!matches(k)) continue;
    point.applyQuaternion(rotationQuat);
    if (point.y < minRotatedY) continue;
    bounds.expandByPoint(point);
    if (splatCount++ % stride === 0) proxyPoints.push(point.x, point.y, point.z);
  }
  if (!splatCount) throw new Error('裁剪框内没有有效点，请放宽裁剪范围或降低去浮尘强度');
  const extrema = [...bounds.min.toArray(), ...bounds.max.toArray()];
  const fit = computeObjectNormalizeTransform(extrema, { targetHeightMeters });
  const normalizeTransform = {
    ...fit, quaternion: rotationQuat.toArray(),
    matrix: fit.matrix.clone().multiply(new Matrix4().makeRotationFromQuaternion(rotationQuat)),
  };
  for (let i = 0; i < proxyPoints.length; i += 3) point.fromArray(proxyPoints, i).applyMatrix4(fit.matrix).toArray(proxyPoints, i);
  // Every face of the proxy uses the same world coordinate frame as the baked splats.
  const geometry = buildObjectProxyCollider(proxyPoints);
  const cropBoxNormalized = bounds.clone().applyMatrix4(fit.matrix);
  return { ...normalizeTransform, normalizeTransform, geometry, splatCount, minRotatedY, cropBoxNormalized };
}

async function spzCount(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const header = new Uint8Array(16);
  let offset = 0;
  try {
    while (offset < header.length) {
      const { value, done } = await reader.read();
      if (done) throw new Error('物体 SPZ 文件头不完整');
      const chunk = value.subarray(0, header.length - offset);
      header.set(chunk, offset);
      offset += chunk.length;
    }
    return new DataView(header.buffer).getUint32(8, true);
  } finally { await reader.cancel(); }
}

export async function bakeObjectSpz({
  sourceFile, visual, normalizeTransform, cropBoxInSourceOrNormalized: cropBox, minRotatedY = -Infinity,
  opacityThreshold = .04, maxSh = 3,
}) {
  const { PackedSplats, SplatMesh, transcodeSpz, writeSpz, defines } = await import('@sparkjsdev/spark');
  const { translate, scale, quaternion } = normalizeTransform;
  const transform = { translate, scale, quaternion };
  // Native clip operates in OUTPUT coordinates. Source-space cropping must precede
  // arbitrary rotation; a rotated AABB alone would also admit points beyond its corners.
  if (/\.spz$/i.test(sourceFile.name) && visual?.packedSplats?.getNumSh() === 3) {
    const { fileBytes } = await transcodeSpz({
      inputs: [{ fileBytes: new Uint8Array(await sourceFile.arrayBuffer()), pathOrUrl: sourceFile.name }],
      clipXyz: { min: cropBox.min.toArray(), max: cropBox.max.toArray() }, opacityThreshold, maxSh,
    });
    const floor = Number.isFinite(minRotatedY) ? minRotatedY * scale + translate[1] : -1e20;
    const output = await transcodeSpz({
      inputs: [{ fileBytes, pathOrUrl: 'cropped.spz', transform }],
      clipXyz: { min: [-1e20, floor - .0002, -1e20], max: [1e20, 1e20, 1e20] }, maxSh,
    });
    const splatCount = await spzCount(output.fileBytes);
    if (!splatCount) throw new Error('裁剪结果为空，请放宽裁剪范围');
    return { spzBytes: await rotateBakedSpzSH(output.fileBytes, quaternion, maxSh), splatCount };
  }

  // Decode all source records when the editor has released its non-LOD buffer.
  let decoded;
  if (!visual?.packedSplats?.packedArray) {
    decoded = new SplatMesh({ fileBytes: new Uint8Array(await sourceFile.arrayBuffer()), fileName: sourceFile.name, lod: false });
    visual = decoded;
  }
  let output;
  try {
    await visual.initialized;
    const source = visual.packedSplats;
    output = new PackedSplats({ maxSplats: source.numSplats, splatEncoding: source.splatEncoding ?? defines.DEFAULT_SPLAT_ENCODING });
    const bands = [1, 2, 3].filter(level => level <= maxSh && source.extra['sh' + level]).map(level => ({
      from: source.extra['sh' + level], to: output.ensureSplatsSh(level, source.numSplats), stride: level === 1 ? 2 : 4,
    }));
    const rotation = new Quaternion().fromArray(quaternion), offset = new Vector3().fromArray(translate);
    source.forEachSplat((index, center, radii, attitude, alpha, color) => {
      if (alpha < opacityThreshold || !cropBox.containsPoint(center)) return;
      center.applyQuaternion(rotation);
      if (center.y < minRotatedY) return;
      const dst = output.numSplats;
      output.pushSplat(center.multiplyScalar(scale).add(offset), radii.multiplyScalar(scale), attitude.premultiply(rotation), alpha, color);
      for (const { from, to, stride } of bands) {
        for (let k = 0; k < stride; k++) to[dst * stride + k] = from[index * stride + k];
      }
    });
    if (!output.numSplats) throw new Error('裁剪结果为空，请放宽裁剪范围');
    const { fileBytes: spzBytes } = writeSpz(output, maxSh, 12);
    return { spzBytes: await rotateBakedSpzSH(spzBytes, quaternion, bands.length), splatCount: output.numSplats };
  } finally {
    output?.dispose();
    decoded?.dispose();
  }
}

export async function exportObject(world, settings) {
  const original = world.objectAsset;
  if (settings.baked && original && settings.cropBox.equals(settings.fullBox) &&
      settings.rotationQuat.equals(new Quaternion()) && !settings.opacityThreshold &&
      settings.targetHeightMeters === original.manifest.dimensionsMeters[1]) {
    const encoded = encodeObjectBundle({ ...original.manifest, ...original });
    return { ...original, ...encoded, splatCount: original.manifest.splatCount };
  }
  const measured = measureObject(world, settings);
  const material = new MeshBasicMaterial();
  try {
    const { spzBytes, splatCount } = await bakeObjectSpz({
      sourceFile: world.background, visual: world.visual, normalizeTransform: measured.normalizeTransform,
      minRotatedY: measured.minRotatedY, cropBoxInSourceOrNormalized: settings.cropBox,
      opacityThreshold: settings.opacityThreshold,
    });
    const mesh = new Mesh(measured.geometry, material);
    mesh.name = 'Object collider';
    mesh.userData.role = 'object';
    const collider = await binaryScene(mesh);
    const box = measured.cropBoxNormalized;
    const { blob, manifest } = encodeObjectBundle({
      spzBytes, splatCount, collider, dimensionsMeters: measured.dimensionsMeters,
      sourceName: original?.manifest.sourceName ?? world.name,
      cropBoxNormalized: { min: box.min.toArray(), max: box.max.toArray() },
    });
    return { blob, spzBytes, splatCount, collider, manifest, colliderTris: measured.geometry.attributes.position.count / 3 };
  } finally {
    measured.geometry.dispose();
    material.dispose();
  }
}
