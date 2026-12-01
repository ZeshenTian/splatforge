import * as T from 'three';
import { extractCollisionMeshes } from './shared/mesh-world.js';

// Spark reuses its vectors. Callers pass copied XYZ triples or a flat typed array.
export function computeCoreBounds(points, trim = 0.04) {
  const axes = [[], [], []], rawBox = new T.Box3(), point = new T.Vector3();
  const flat = ArrayBuffer.isView(points);
  for (let i = 0; i < points.length; i += flat ? 3 : 1) {
    const [x, y, z] = flat ? points.subarray(i, i + 3) : points[i];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    rawBox.expandByPoint(point.set(x, y, z));
    axes[0].push(x);
    axes[1].push(y);
    axes[2].push(z);
  }
  const n = axes[0].length, box = rawBox.clone();
  if (n >= 64) {
    const k = Math.min(Math.floor((n - 1) / 2), Math.floor(n * Math.max(0, trim)));
    for (const [i, axis] of axes.entries()) {
      axis.sort((a, b) => a - b);
      box.min.setComponent(i, axis[k]);
      box.max.setComponent(i, axis[n - 1 - k]);
    }
  }
  const outlierRatio = rawBox.getSize(point).length() / Math.max(box.getSize(point).length(), 1e-4);
  return { box, rawBox, outlierRatio };
}

// A distant sky can itself contain more than 4% of the samples. Only restrict the
// fit further when the radial distribution has a pronounced long tail.
export function scanFraming(samples) {
  let { box } = computeCoreBounds(samples);
  if (samples.length < 64) return { box, enclosed: false, panorama: false, upSign: 1 };
  const median = computeCoreBounds(samples, 0.5).box.getCenter(new T.Vector3());
  const distance = ([x, y, z]) => Math.hypot(x - median.x, y - median.y, z - median.z);
  const distances = samples.map(distance).sort((a, b) => a - b);
  const typical = distances[Math.floor(distances.length / 2)];
  const far = distances[Math.floor(distances.length * 0.9)];
  let skyUp = 0;
  if (typical > 1e-4 && far > 4 * typical) {
    let above = 0, below = 0, elevationSum = 0, count = 0;
    const shellStart = Math.max(3 * typical, far * 0.5);
    for (const p of samples) {
      const r = distance(p);
      if (r < shellStart) continue;
      const elevation = (p[1] - median.y) / r;
      if (elevation > 0) above++;
      if (elevation < 0) below++;
      elevationSum += elevation;
      count++;
    }
    // A one-sided sky surrounds a panorama. A sphere around a captured object
    // has distant splats in both hemispheres and should keep the exterior view.
    if (above > count * 0.8 && elevationSum > count * 0.2) skyUp = 1;
    if (below > count * 0.8 && elevationSum < -count * 0.2) skyUp = -1;
    if (skyUp || far > 6 * typical)
      box = computeCoreBounds(samples.filter((p) => distance(p) <= typical * 2.5)).box;
  }
  const enclosed = estimateEnclosure(samples, box);
  let upSign = skyUp || 1;
  if (enclosed && !skyUp) {
    // When the broad interior floor is clearly denser than the opposite cap,
    // use it as a preview cue. Scans with ambiguous caps keep world Y-up.
    const size = box.getSize(new T.Vector3()), center = box.getCenter(new T.Vector3());
    let high = 0, low = 0;
    for (const [x, y, z] of samples) {
      if (Math.hypot((x - center.x) / size.x, (z - center.z) / size.z) > 0.425) continue;
      const h = (y - center.y) / size.y;
      if (h > 0.28 && h < 0.55) high++;
      if (h < -0.28 && h > -0.55) low++;
    }
    if (high > 1.8 * low && high > samples.length * 0.05) upSign = -1;
  }
  return { box, enclosed, panorama: Boolean(skyUp), upSign };
}

export function estimateEnclosure(samples, coreBox) {
  if (samples.length < 64 || coreBox.isEmpty()) return false;
  const size = coreBox.getSize(new T.Vector3()), center = coreBox.getCenter(new T.Vector3());
  // Walkable enclosures span wider horizontally than tall; taller-than-wide captures stay exterior.
  if (Math.min(size.x, size.y, size.z) < 1e-4 || size.y > 1.5 * Math.min(size.x, size.z) ||
      size.y > Math.max(size.x, size.z)) return false;
  const walls = Array(8).fill(0);
  let middle = 0, inner = 0, highCap = 0, lowCap = 0, outside = 0;
  for (const [x, y, z] of samples) {
    const dx = 2 * (x - center.x) / size.x, dz = 2 * (z - center.z) / size.z;
    const dy = 2 * (y - center.y) / size.y, r = Math.hypot(dx, dz);
    if (Math.abs(dy) < 0.65 && r < 1.35) {
      middle++;
      if (r < 0.45) inner++;
      if (r > 0.5) walls[Math.floor((Math.atan2(dz, dx) / (2 * Math.PI) + 1) * 8) % 8]++;
    }
    // Check both +Y and -Y caps symmetrically so upright open-air courtyards match inverted scans.
    if (r < 0.85 && dy > 0.55 && dy < 1.1) highCap++;
    if (r < 0.85 && dy < -0.55 && dy > -1.1) lowCap++;
    if (r > 2.5) outside++;
  }
  const sectors = walls.filter((n) => n >= Math.max(2, samples.length * 0.0015)).length;
  return sectors >= 6 && inner < 0.16 * middle &&
    (Math.max(highCap, lowCap) > samples.length * 0.015 || outside > samples.length * 0.025);
}

export function pivotTransformMatrix(pivot, deltaMatrix) {
  return new T.Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z)
    .multiply(deltaMatrix).multiply(new T.Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z));
}

// Spark 2.2 ray hits expose distance but no splat index. Prefer a neighboring
// hit on the same surface over an isolated foreground sample.
export function pickSurfaceHit(hits) {
  return hits.find((hit, i) => hits[i + 1] && hits[i + 1].distance - hit.distance <= 0.18) ?? hits[0];
}

export function scaleFactorFromMeasurement(a, b, realMeters) {
  const measured = a.distanceTo(b);
  if (!Number.isFinite(measured) || measured < 1e-4) throw new Error('两点过近，请重新选择参考点。');
  if (!Number.isFinite(realMeters) || realMeters <= 0) throw new Error('请输入大于 0 的实际距离。');
  return T.MathUtils.clamp(realMeters / measured, 0.01, 100);
}

export function levelingMatrix(a, b, c) {
  const normal = b.clone().sub(a).cross(c.clone().sub(a));
  if (normal.length() < 1e-5) throw new Error('三点过近或共线，请重新选择。');
  normal.normalize();
  if (normal.y < 0) normal.negate();
  const rotation = new T.Quaternion().setFromUnitVectors(normal, new T.Vector3(0, 1, 0));
  const matrix = new T.Matrix4().makeRotationFromQuaternion(rotation);
  matrix.elements[13] = -a.clone().applyQuaternion(rotation).y;
  return matrix;
}

export function classify(root) {
  root.updateMatrixWorld(true);
  const buckets = { floor: [], wall: [] };
  const a = new T.Vector3(),
    b = a.clone(),
    c = a.clone(),
    n = a.clone(),
    edge = a.clone();
  for (const { vertices, indices } of extractCollisionMeshes(root)) {
    for (let i = 0; i < indices.length; i += 3) {
      a.fromArray(vertices, indices[i] * 3);
      b.fromArray(vertices, indices[i + 1] * 3);
      c.fromArray(vertices, indices[i + 2] * 3);
      n.subVectors(b, a).cross(edge.subVectors(c, a)).normalize();
      const dest = buckets[n.y >= 0.65 ? 'floor' : 'wall'];
      dest.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    }
  }
  const group = new T.Group();
  for (const [role, points] of Object.entries(buckets)) {
    if (!points.length) continue;
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute(points, 3));
    geo.computeVertexNormals();
    const mesh = collisionMesh(geo, role);
    mesh.name = role === 'floor' ? '模型地面' : '模型边界';
    group.add(mesh);
  }
  return group;
}

export function collisionMesh(geometry, role) {
  const mesh = new T.Mesh(
    geometry,
    new T.MeshBasicMaterial({
      color: role === 'floor' ? 0x40cabb : 0xf39758,
      side: T.DoubleSide,
      transparent: true,
      opacity: 0.17,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    }),
  );
  mesh.userData.role = role;
  mesh.renderOrder = 2;
  return mesh;
}

export function boxBoundary(width, height, depth, role) {
  return collisionMesh(new T.BoxGeometry(width, height, depth), role);
}
