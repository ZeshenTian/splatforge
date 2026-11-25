import { Box3, BufferGeometry, Float32BufferAttribute, Matrix4, Quaternion, Vector3 } from 'three';
import { estimateGroundPlane } from './scene-leveling.js';

function sortedAxes(points) {
  if (points.length < 3 || points.length % 3) throw new Error('裁剪框内没有有效点');
  const axes = [[], [], []];
  for (let i = 0; i < points.length; i++) axes[i % 3].push(points[i]);
  return axes.map((axis) => axis.sort((a, b) => a - b));
}
const quantile = (axis, fraction) => axis[Math.floor((axis.length - 1) * fraction)];
function percentileBox(axes, lo, hi) {
  return new Box3(...[lo, hi].map((q) => new Vector3(...axes.map((a) => quantile(a, q)))));
}

export function classifyScanKind(samples, { enclosed, panorama, coreBox }) {
  if (enclosed || panorama) return { kind: 'scene', confidence: 0.9, reason: 'surrounding surfaces' };
  const size = coreBox.getSize(new Vector3()).toArray();
  const center = coreBox.getCenter(new Vector3()).toArray();
  // A shallow capture may be Y-up or Z-up. Measure floor support without
  // making the classification depend on scanner units, origin or up sign.
  const up = size[2] < size[1] ? 2 : 1;
  const depth = up === 1 ? 2 : 1;
  const width = Math.min(size[0], size[depth]);
  if (width > 0 && width >= 1.35 * size[up]) {
    const normalized = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i += 3) {
      normalized[i] = (samples[i] - center[0]) / width;
      normalized[i + 1] = (samples[i + up] - center[up]) / width;
      normalized[i + 2] = (samples[i + depth] - center[depth]) / width;
    }
    const half = new Vector3(size[0], size[up], size[depth]).multiplyScalar(.5 / width);
    const bounds = new Box3(half.clone().negate(), half);
    for (let sign = 0; sign < 2; sign++) {
      if (sign) for (let i = 1; i < normalized.length; i += 3) normalized[i] *= -1;
      const fit = estimateGroundPlane(normalized, { coreBox: bounds });
      // Require both coherent per-cell votes and a floor spanning the view.
      // Sparse, regular architectural surveys can have fewer repeated samples.
      const broad = fit.fraction >= .46 && fit.coverage >= .60;
      const sparse = fit.fraction >= .80 && fit.coverage >= .36;
      if (fit.inliers >= 24 && (broad || sparse) && Math.abs(fit.constant) >= half.y * .55) {
        return { kind: 'scene', confidence: .82, reason: 'broad support plane' };
      }
    }
  }
  return { kind: 'object', confidence: .72, reason: 'isolated subject' };
}

export function estimateObjectOrientation(samples, { fileName = '', rawUpHint } = {}) {
  const axes = sortedAxes(samples),
    ends = [[], []];
  for (let i = 0; i < samples.length; i += 3) {
    const y = samples[i + 1];
    if (y <= quantile(axes[1], 0.2)) ends[0].push(samples[i], y, samples[i + 2]);
    if (y >= quantile(axes[1], 0.8)) ends[1].push(samples[i], y, samples[i + 2]);
  }
  const area = ends.map((points) => {
    const box = percentileBox(sortedAxes(points), 0.05, 0.95).getSize(new Vector3());
    return box.x * box.z;
  });
  const opencv = /\.(splat|ksplat|sog)$|compressed\.ply$/i.test(fileName);
  const flipUp = opencv
    ? area[0] < Math.max(area[1] * 12, 1e-10)
    : /\.spz$/i.test(fileName)
      ? false
      : rawUpHint < 0 || area[1] > area[0] * 2;
  return { flipUp, areas: area };
}

// A tabletop appears as a broad, dense horizontal layer with a much narrower
// subject above it. Restrict the search to the lower part of the upright scan.
function supportHeight(points, axes) {
  const low = quantile(axes[1], 0.02),
    high = quantile(axes[1], 0.98),
    step = (high - low) / 40;
  if (step <= 0) return null;
  const layers = Array.from({ length: 40 }, () => []);
  for (let i = 0; i < points.length; i += 3) {
    const j = Math.floor((points[i + 1] - low) / step);
    if (layers[j]) layers[j].push(points[i], points[i + 1], points[i + 2]);
  }
  for (let j = 4; j < 28; j++) {
    const layer = layers[j];
    if (
      layer.length < points.length * 0.035 ||
      layer.length < (2.3 * (layers[j + 2].length + layers[j + 3].length)) / 2
    )
      continue;
    const above = layers.slice(j + 2).flat();
    if (above.length < points.length * 0.12) continue;
    const table = percentileBox(sortedAxes(layer), 0.03, 0.97).getSize(new Vector3());
    const subject = percentileBox(sortedAxes(above), 0.03, 0.97).getSize(new Vector3());
    if (table.x > subject.x * 1.25 && table.z > subject.z * 1.25 && table.x * table.z > subject.x * subject.z * 2)
      return low + (j + 1.5) * step;
  }
  return null;
}

export function estimateObjectCrop(points, { aggressiveness = 0.5 } = {}) {
  const axes = sortedAxes(points),
    center = percentileBox(axes, 0.5, 0.5).min;
  const clip = percentileBox(axes, 0.02, 0.98),
    extent = clip.getSize(new Vector3());
  const support = supportHeight(points, axes);
  if (support !== null) clip.min.y = support;
  const cell = Math.max(extent.x, extent.y, extent.z, 1e-6) / 32;
  const bins = new Map(),
    p = new Vector3(),
    key = (x, y, z) => [x, y, z].join(',');
  for (let i = 0; i < points.length; i += 3) {
    p.fromArray(points, i);
    if (!clip.containsPoint(p)) continue;
    const xyz = p.clone().sub(clip.min).divideScalar(cell).floor().toArray(),
      id = key(...xyz);
    if (!bins.has(id)) bins.set(id, { xyz, indices: [] });
    bins.get(id).indices.push(i);
  }
  const threshold = Math.max(2, Math.round((points.length / 3 / 9000) * (0.5 + aggressiveness)));
  const alive = new Map([...bins].filter(([, b]) => b.indices.length >= threshold));
  let best = [],
    score = 0;
  while (alive.size) {
    const [start, first] = alive.entries().next().value;
    alive.delete(start);
    const group = [first],
      bounds = new Box3();
    let mass = 0;
    for (let j = 0; j < group.length; j++) {
      const {
        xyz: [x, y, z],
        indices,
      } = group[j];
      mass += indices.length;
      bounds.expandByPoint(p.fromArray(points, indices[0]));
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++)
          for (let c = -1; c <= 1; c++) {
            const id = key(x + a, y + b, z + c),
              neighbor = alive.get(id);
            if (neighbor) {
              alive.delete(id);
              group.push(neighbor);
            }
          }
    }
    const weight = mass / (1 + bounds.distanceToPoint(center) / cell);
    if (weight > score) {
      best = group;
      score = weight;
    }
  }
  const cropBox = new Box3();
  for (const { indices } of best) for (const i of indices) cropBox.expandByPoint(p.fromArray(points, i));
  if (cropBox.isEmpty()) cropBox.copy(clip);
  const margin = cropBox.getSize(new Vector3()).multiplyScalar(0.06);
  cropBox.min.sub(margin);
  cropBox.max.add(margin);
  if (support !== null) cropBox.min.y = Math.max(cropBox.min.y, support);
  const subject = [];
  for (let i = 0; i < points.length; i += 3)
    if (cropBox.containsPoint(p.fromArray(points, i))) subject.push(...p.toArray());
  const cleanAxes = sortedAxes(subject);
  const reference = Math.max(1e-8, percentileBox(cleanAxes, 0.01, 0.99).getSize(p).length());
  const ratio = (axes) => percentileBox(axes, 0, 1).getSize(p).length() / reference;
  return {
    cropBox,
    subjectPoints: new Float32Array(subject),
    keptRatio: subject.length / points.length,
    outlierRatioBefore: ratio(axes),
    outlierRatioAfter: ratio(cleanAxes),
  };
}

export function computeObjectNormalizeTransform(points, { rotationQuat = new Quaternion(), targetHeightMeters } = {}) {
  const rotated = new Float32Array(points.length),
    p = new Vector3();
  for (let i = 0; i < points.length; i += 3) p.fromArray(points, i).applyQuaternion(rotationQuat).toArray(rotated, i);
  const axes = sortedAxes(rotated),
    box = percentileBox(axes, 0, 1);
  box.min.y = quantile(axes[1], 0.01);
  const size = box.getSize(new Vector3()),
    scale = targetHeightMeters == null ? 1 : targetHeightMeters / size.y;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('请输入有效的物体高度');
  const offset = box.getCenter(p);
  offset.y = box.min.y;
  offset.multiplyScalar(-scale);
  return {
    translate: offset.toArray(),
    quaternion: rotationQuat.toArray(),
    scale,
    matrix: new Matrix4().compose(offset, rotationQuat, new Vector3(scale, scale, scale)),
    dimensionsMeters: size.multiplyScalar(scale).toArray(),
  };
}

export function buildObjectProxyCollider(points, { targetResolution = 14 } = {}) {
  const axes = sortedAxes(points),
    box = percentileBox(axes, 0, 1),
    size = box.getSize(new Vector3());
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  for (let res = Math.max(2, Math.min(32, Math.round(targetResolution))); res >= 1; res--) {
    const step = Math.max(size.x, size.y, size.z, 1e-6) / res;
    const columns = new Map(),
      cells = new Set();
    for (let i = 0; i < points.length; i += 3) {
      const [x, y, z] = [0, 1, 2].map((a) =>
        Math.min(res - 1, Math.floor((points[i + a] - box.min.getComponent(a)) / step)),
      );
      const key = [x, z].join(','),
        range = columns.get(key) ?? [y, y];
      range[0] = Math.min(range[0], y);
      range[1] = Math.max(range[1], y);
      columns.set(key, range);
    }
    for (const [col, [bottom, top]] of columns) {
      const [x, z] = col.split(',');
      for (let y = bottom; y <= top; y++) cells.add([x, y, z].join(','));
    }
    const vertices = [];
    for (const key of cells) {
      const pos = key.split(',').map(Number);
      for (const dir of dirs) {
        if (cells.has(pos.map((v, i) => v + dir[i]).join(','))) continue;
        const a = dir.findIndex((v) => v !== 0),
          b = (a + 1) % 3,
          c = (a + 2) % 3;
        const corners = [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ].map(([u, v]) => {
          const xyz = [...pos];
          xyz[a] += Number(dir[a] > 0);
          xyz[b] += u;
          xyz[c] += v;
          return xyz.map((n, j) =>
            j === 1 && n === 0 ? 0 : Math.min(
              box.min.getComponent(j) + n * step,
              Math.max(box.max.getComponent(j), box.min.getComponent(j) + 1e-7),
            ),
          );
        });
        for (const n of dir[a] > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) vertices.push(...corners[n]);
      }
    }
    if (vertices.length / 9 <= 2500) {
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
      geometry.computeVertexNormals();
      return geometry;
    }
  }
}
