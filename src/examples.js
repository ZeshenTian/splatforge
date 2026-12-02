import * as T from 'three';
import { binaryScene } from './world.js';
import { writeWorldBundle } from './files.js';
import { boxBoundary } from './geometry.js';
import { disposeModelAssets } from './shared/dispose-model-assets.js';

// Binary PLY uses degree-zero spherical harmonics, log scales and a (w,x,y,z) quaternion.
export function scanFile() {
  const rows = [];
  const angle = 0.22,
    cos = Math.cos(angle),
    sin = Math.sin(angle);
  function add(x, y, z, color) {
    rows.push([
      x,
      y * cos - z * sin + 0.45,
      y * sin + z * cos,
      ...color.map((n) => (n - 0.5) / 0.28209479),
      4,
      -2,
      -2,
      -2,
      1,
      0,
      0,
      0,
    ]);
  }
  for (let i = -28; i <= 28; i++)
    for (let j = -21; j <= 21; j++) {
      const tile = ((Math.floor(i / 6) + Math.floor(j / 6)) & 1) * 0.065;
      const mark = [[-11, 8], [12, 8], [2, -4]].some(([x, z]) => (i - x) ** 2 + (j - z) ** 2 <= 2);
      add(i * 0.15, 0, j * 0.15, mark ? [0.98, 0.84, 0.44] : [0.35 + tile, 0.54 + tile, 0.48 + tile]);
    }
  for (let i = -11; i <= 11; i++)
    for (let j = 1; j <= 14; j++) add(i * 0.15, j * 0.15, -1.5, [0.75, 0.42 + j * 0.008, 0.26]);
  return splatFile('斜坡扫描.ply', rows);
}

function splatFile(name, rows) {
  const names = 'x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3'.split(' ');
  const header = [
    'ply',
    'format binary_little_endian 1.0',
    'element vertex ' + rows.length,
    ...names.map((n) => 'property float ' + n),
    'end_header',
    '',
  ].join('\n');
  return new File([header, new Float32Array(rows.flat())], name);
}

// All visible surfaces in the gallery are splats. Only the invisible collision shell uses boxes.
const gallery = [
  { role: 'floor', center: [0, -0.09, 0], size: [10.8, 0.18, 9.6] },
  { role: 'wall', center: [0, 1.25, -1.5], size: [3.8, 2.5, 0.22], mural: true },
  { role: 'wall', center: [0, 1.65, -4.74], size: [10.8, 3.3, 0.12] },
  { role: 'wall', center: [-5.34, 1.65, 0], size: [0.12, 3.3, 9.6] },
];

function pigment(surface, x, y, z) {
  if (surface.role === 'floor') {
    const seam = (v) => Math.abs(v - Math.round(v)) < 0.045;
    if (seam(x / 1.2) || seam(z / 1.2)) return [0.39, 0.39, 0.35];
    const inset = Math.abs(Math.abs(x) - 4.5) < 0.07 || Math.abs(Math.abs(z) - 3.9) < 0.07;
    return inset ? [0.66, 0.48, 0.28] : [0.79, 0.76, 0.67];
  }
  if (surface.mural) {
    if (Math.abs(x) > 1.78 || y < 0.2 || y > 2.38) return [0.69, 0.42, 0.27];
    if (y < 0.71 + 0.32 * Math.cos(x * 2.1)) return [0.13, 0.34, 0.34];
    if (y < 1.12 + 0.33 * Math.sin(x * 1.7)) return [0.29, 0.54, 0.51];
    if ((x - 0.62) ** 2 + (y - 1.76) ** 2 < 0.36 ** 2) return [0.93, 0.48, 0.26];
    return [0.97, 0.85, 0.66];
  }
  if (y < 0.24 || (y > 2.95 && y < 3.09)) return [0.35, 0.48, 0.46];
  const panel = Math.cos((x + z) * 2.45);
  if (panel > 0.976) return [0.68, 0.62, 0.49];
  return [0.87, 0.84, 0.74];
}

export async function galleryBundle() {
  const rows = [], shell = new T.Group();
  const step = 0.072, spread = Math.log(step * 0.84), thin = Math.log(step * 0.24);
  for (const surface of gallery) {
    const { size, center, role } = surface;
    const box = boxBoundary(...size, role);
    box.position.set(...center);
    box.name = (role === 'floor' ? '地面 ' : '墙体 ') + (shell.children.length + 1);
    shell.add(box);
    // Sample each exposed face on its own tangent plane so corners keep their shape.
    for (let normal = 0; normal < 3; normal++) {
      const u = (normal + 1) % 3, v = (normal + 2) % 3;
      const nu = Math.ceil(size[u] / step), nv = Math.ceil(size[v] / step);
      const h = Math.SQRT1_2;
      const rotation = [[h, 0, h, 0], [h, h, 0, 0], [1, 0, 0, 0]][normal];
      for (const sign of [-1, 1]) {
        if (normal === 1 && sign === -1) continue;
        for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
          const point = [...center];
          point[normal] += sign * size[normal] / 2;
          point[u] += ((i + 0.5) / nu - 0.5) * size[u];
          point[v] += ((j + 0.5) / nv - 0.5) * size[v];
          const grain = 0.012 * Math.sin(i * 41.3 + j * 19.1);
          const color = pigment(surface, ...point).map((c) => (c + grain - 0.5) / 0.28209479);
          rows.push([...point, ...color, 5, spread, spread, thin, ...rotation]);
        }
      }
    }
  }
  try {
    const bundle = await writeWorldBundle({
      background: splatFile('山影展廊.ply', rows), collider: await binaryScene(shell),
      matrix: new T.Matrix4().toArray(), props: [], spawn: { x: 0, y: 0, z: 1.35 }, spawnYaw: 0,
    });
    return new File([bundle], '山影展廊.world.zip');
  } finally {
    disposeModelAssets(shell);
  }
}
