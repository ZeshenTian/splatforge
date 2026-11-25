import { Quaternion, Vector3 } from 'three';

// Spark's evaluatePackedSH uses the real, orthonormal 3DGS basis ordered by m=-l…l.
// Its SPZ writer serializes the same xyz axes and interleaved RGB coefficients.
function basis(l, { x, y, z }) {
  if (l === 1) return [-0.4886025119 * y, 0.4886025119 * z, -0.4886025119 * x];
  if (l === 2) return [
    1.0925484306 * x * y, -1.0925484306 * y * z, 0.3153915653 * (3 * z * z - 1),
    -1.0925484306 * x * z, 0.5462742153 * (x * x - y * y),
  ];
  return [
    -0.5900435899 * y * (3 * x * x - y * y), 2.8906114426 * x * y * z,
    -0.4570457995 * y * (5 * z * z - 1), 0.3731763326 * z * (5 * z * z - 3),
    -0.4570457995 * x * (5 * z * z - 1), 1.4453057213 * z * (x * x - y * y),
    -0.5900435899 * x * (x * x - 3 * y * y),
  ];
}

// M[i,j] = integral Y_i(d) Y_j(R^-1 d) dΩ. Four Gauss–Legendre
// latitudes and eight azimuths integrate every product through degree six exactly.
function rotationRows(l, inverse) {
  const nodes = [-0.8611363115940526, -0.3399810435848563, 0.3399810435848563, 0.8611363115940526];
  const weights = [0.3478548451374539, 0.6521451548625461, 0.6521451548625461, 0.3478548451374539];
  const width = 2 * l + 1;
  const rows = Array.from({ length: width }, () => new Float64Array(width));
  for (const [k, z] of nodes.entries()) {
    const radius = Math.sqrt(1 - z * z);
    for (let a = 0; a < 8; a++) {
      const angle = a * Math.PI / 4;
      const d = new Vector3(radius * Math.cos(angle), radius * Math.sin(angle), z);
      const target = basis(l, d), source = basis(l, d.applyQuaternion(inverse));
      const weight = weights[k] * Math.PI / 4;
      for (let i = 0; i < width; i++)
        for (let j = 0; j < width; j++) rows[i][j] += weight * target[i] * source[j];
    }
  }
  return rows;
}

export async function rotateBakedSpzSH(bytes, quaternion, degree) {
  if (!degree || Math.hypot(...quaternion.slice(0, 3)) < 1e-12) return bytes;
  const raw = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const header = new DataView(raw.buffer);
  const count = header.getUint32(8, true);
  const bands = raw[12], stride = 3 * bands * (bands + 2);
  // Both internal encoders emit v2. Its header and fixed-width geometric
  // attributes precede a splat-major SH array, centered at unsigned byte 128.
  const start = 16 + count * 19;
  if (header.getUint32(0, true) !== 0x5053474e || header.getUint32(4, true) !== 2 ||
      bands > 3 || start + count * stride !== raw.length) throw new Error('无法旋转此 SPZ 的球谐光照系数');
  if (!bands) return bytes;
  const inverse = new Quaternion().fromArray(quaternion).normalize().invert();
  const rows = [];
  for (let l = 1; l <= bands; l++) {
    const bandOffset = rows.length;
    for (const row of rotationRows(l, inverse)) {
      // Quarter-turns and axis flips have very few nonzero entries.
      const terms = [];
      row.forEach((weight, i) => {
        if (Math.abs(weight) > 1e-8) terms.push({ offset: (bandOffset + i) * 3, weight });
      });
      rows.push(terms);
    }
  }
  const source = new Uint8Array(stride);
  for (let offset = start; offset < raw.length; offset += stride) {
    source.set(raw.subarray(offset, offset + stride));
    for (let i = 0; i < rows.length; i++) {
      let r = 128, g = 128, b = 128;
      for (const term of rows[i]) {
        const k = term.offset, w = term.weight;
        r += w * (source[k] - 128);
        g += w * (source[k + 1] - 128);
        b += w * (source[k + 2] - 128);
      }
      const dst = offset + 3 * i;
      raw[dst] = Math.max(0, Math.min(255, Math.round(r)));
      raw[dst + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[dst + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}
