import * as T from 'three';

const layerGap = 1.8;
const maxLayers = 3;
const finite = Number.isFinite;

function median(values) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

function geometry(positions) {
  if (!positions.length) return null;
  const mesh = new T.BufferGeometry();
  mesh.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  mesh.computeVertexNormals();
  return mesh;
}

function stairSurfaces(bins, floors, neighbors, maxRise) {
  const elevations = floors.map((grid) => median(Array.from(grid).filter(finite)));
  const connections = [];
  for (let layer = 0; layer < floors.length - 1; layer++) {
    const low = elevations[layer], high = elevations[layer + 1];
    if (!(high - low >= layerGap)) continue;
    const candidates = new Float64Array(bins.length).fill(NaN);
    const visited = new Uint8Array(bins.length);
    for (const [i, heights] of bins.entries()) {
      const middle = heights.filter((y) => y > low + 0.1 && y < high - 0.08);
      // Treads are concentrated at one or two heights. A tall vertical
      // column can be a wall, even if there is a landing beside it.
      if (middle.length >= 2 && middle.at(-1) - middle[0] <= maxRise + 0.08)
        candidates[i] = middle[Math.floor((middle.length - 1) / 2)];
    }
    const ramp = new Float64Array(bins.length).fill(NaN);
    for (let seed = 0; seed < bins.length; seed++) {
      if (visited[seed] || !finite(candidates[seed])) continue;
      const cells = [seed], entry = new Map(), exit = new Map();
      const landings = [[floors[layer], low, entry], [floors[layer + 1], high, exit]];
      visited[seed] = 1;
      for (let cursor = 0; cursor < cells.length; cursor++) {
        const i = cells[cursor], y = candidates[i];
        neighbors(i, false, (j) => {
          if (Math.abs(candidates[j] - y) <= maxRise && !visited[j]) {
            visited[j] = 1;
            cells.push(j);
          }
          for (const [base, reference, end] of landings) {
            const landing = base[j];
            if (!finite(candidates[j]) && Math.abs(landing - reference) < 0.18 &&
                Math.abs(landing - y) <= maxRise) end.set(j, landing);
          }
        });
      }
      if (entry.size < 2 || exit.size < 2) continue;
      for (const [index, y] of [...entry, ...exit]) ramp[index] = y;
      for (const i of cells) ramp[i] = candidates[i];
    }
    if (ramp.some(finite)) connections.push({ grid: ramp, layer, high });
  }
  return connections;
}

/**
 * Build walkable height meshes and obstacle boxes from flat world-space XYZ coordinates.
 * @param {Float32Array} worldPoints
 * @param {{coreBox?: T.Box3, cellSize?: number}} [options]
 */
export function buildAutoColliders(worldPoints, { coreBox, cellSize, separateWalls = false } = {}) {
  const stats = { cellSize: 0.3, cols: 0, rows: 0, floorLayers: 0, floorTris: 0,
    rampTris: 0, wallBoxes: 0, wallBoxesByLayer: [] };
  const wallBoxes = [];
  const empty = { floorGeometry: null, wallGeometry: null, wallBoxes, stats };
  if (!worldPoints || worldPoints.length < 9) return empty;
  const clip = new T.Box3(), point = new T.Vector3();
  if (coreBox && !coreBox.isEmpty()) {
    const padding = coreBox.getSize(point).multiplyScalar(0.075);
    padding.y = 1.5;
    clip.copy(coreBox).expandByVector(padding);
  } else {
    for (let i = 0; i + 2 < worldPoints.length; i += 3) {
      point.fromArray(worldPoints, i);
      if (finite(point.x) && finite(point.y) && finite(point.z)) clip.expandByPoint(point);
    }
  }
  if (clip.isEmpty()) return empty;
  const spanX = Math.max(1, clip.max.x - clip.min.x);
  const spanZ = Math.max(1, clip.max.z - clip.min.z);
  const step = finite(cellSize) && cellSize > 0 ? cellSize :
    T.MathUtils.clamp(Math.max(spanX, spanZ) / 76, 0.22, 0.42);
  const cols = T.MathUtils.clamp(Math.ceil(spanX / step), 2, 104);
  const rows = T.MathUtils.clamp(Math.ceil(spanZ / step), 2, 104);
  const { x: originX, z: originZ } = clip.min;
  Object.assign(stats, { cellSize: step, cols, rows });
  const bins = Array.from({ length: cols * rows }, () => []);
  let totalValidPoints = 0;
  for (let i = 0; i + 2 < worldPoints.length; i += 3) {
    point.fromArray(worldPoints, i);
    if (!finite(point.x) || !finite(point.y) || !finite(point.z) || !clip.containsPoint(point)) continue;
    const x = Math.min(cols - 1, Math.floor((point.x - originX) / step));
    const z = Math.min(rows - 1, Math.floor((point.z - originZ) / step));
    bins[z * cols + x].push(point.y);
    totalValidPoints++;
  }

  function neighbors(index, diagonals, visit) {
    const x = index % cols, z = Math.floor(index / cols);
    for (let nz = Math.max(0, z - 1); nz <= Math.min(rows - 1, z + 1); nz++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++) {
        if (diagonals || nx === x || nz === z) visit(nz * cols + nx);
      }
    }
  }

  const layers = Array.from({ length: maxLayers }, () => new Float64Array(bins.length).fill(NaN));
  let validFloorCells = 0;
  for (const [index, heights] of bins.entries()) {
    if (!heights.length) continue;
    heights.sort((a, b) => a - b);
    if (heights.length < 2) continue;
    for (let start = 0, layer = 0; start < heights.length && layer < maxLayers;) {
      let end = start + 1;
      while (end < heights.length && heights[end] - heights[end - 1] < layerGap) end++;
      if (end - start >= 2) {
        const floor = heights[start + Math.floor((end - start) * 0.2)];
        layers[layer][index] = floor;
        if (layer === 0) validFloorCells++;
        layer++;
      }
      start = end;
    }
  }

  // Promote sparse 1-point ground cells when surrounded by at least 3 consistent floor neighbors.
  const sparsePromotions = [];
  for (const [index, heights] of bins.entries()) {
    if (finite(layers[0][index]) || !heights.length) continue;
    const low = heights[0];
    let support = 0;
    neighbors(index, true, (j) => {
      if (j !== index && finite(layers[0][j]) && Math.abs(layers[0][j] - low) <= 0.45) support++;
    });
    if (support >= 3) sparsePromotions.push([index, low]);
  }
  for (const [index, low] of sparsePromotions) {
    layers[0][index] = low;
    validFloorCells++;
  }

  const oppositePairs = [
    [-1, 0, 1, 0],
    [0, -1, 0, 1],
    [-1, -1, 1, 1],
    [1, -1, -1, 1],
  ];
  function fillInteriorHoles(grid, rounds = 2) {
    for (let round = 0; round < rounds; round++) {
      const fills = [];
      for (let z = 1; z < rows - 1; z++) {
        for (let x = 1; x < cols - 1; x++) {
          const index = z * cols + x;
          if (finite(grid[index])) continue;
          const values = [];
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dz) continue;
              const v = grid[(z + dz) * cols + (x + dx)];
              if (finite(v)) values.push(v);
            }
          }
          if (values.length < 4) continue;
          let spanned = false;
          for (const [ax, az, bx, bz] of oppositePairs) {
            if (finite(grid[(z + az) * cols + (x + ax)]) && finite(grid[(z + bz) * cols + (x + bx)])) {
              spanned = true;
              break;
            }
          }
          if (!spanned) continue;
          let minY = Infinity, maxY = -Infinity;
          for (const v of values) {
            if (v < minY) minY = v;
            if (v > maxY) maxY = v;
          }
          if (maxY - minY > 0.55) continue;
          fills.push([index, median(values)]);
        }
      }
      if (!fills.length) break;
      for (const [index, y] of fills) grid[index] = y;
    }
  }

  const smoothLayers = layers.map((grid, layerIndex) => {
    const clean = new Float64Array(grid.length).fill(NaN);
    const smooth = clean.slice();
    for (const [index, height] of grid.entries()) {
      if (!finite(height)) continue;
      let count = 0;
      neighbors(index, true, (i) => { if (i !== index && finite(grid[i])) count++; });
      if (count >= 2) clean[index] = height;
    }
    for (const [index, y] of clean.entries()) {
      if (!finite(y)) continue;
      const heights = [];
      neighbors(index, true, (i) => { if (Math.abs(clean[i] - y) <= 0.45) heights.push(clean[i]); });
      smooth[index] = median(heights);
    }
    // Close sparse interior holes on ground/floor surfaces without expanding outward past cliff edges.
    if (layerIndex === 0) fillInteriorHoles(smooth, 2);
    return smooth;
  });

  const floorPositions = [];
  function appendFloor(smooth, maxRise, slopeOnly = false) {
    const before = floorPositions.length;
    for (let z = 0; z < rows - 1; z++) {
      for (let x = 0; x < cols - 1; x++) {
        const i = z * cols + x;
        const y00 = smooth[i], y10 = smooth[i + 1], y01 = smooth[i + cols], y11 = smooth[i + cols + 1];
        const rise = Math.max(y00, y10, y01, y11) - Math.min(y00, y10, y01, y11);
        if (!(rise <= maxRise) || (slopeOnly && rise < 0.05)) continue;
        const x0 = originX + (x + 0.5) * step, x1 = x0 + step;
        const z0 = originZ + (z + 0.5) * step, z1 = z0 + step;
        floorPositions.push(x0, y00, z0, x0, y01, z1, x1, y10, z0,
          x1, y10, z0, x0, y01, z1, x1, y11, z1);
      }
    }
    return (floorPositions.length - before) / 9;
  }

  const maxRampRise = Math.min(step * 0.98, 0.48);
  const floorMaxRise = Math.max(0.48, step * 1.25);
  const ramps = stairSurfaces(bins, smoothLayers, neighbors, maxRampRise).filter(({ grid }) => {
    const triangles = appendFloor(grid, maxRampRise, true);
    stats.rampTris += triangles;
    return triangles > 0;
  });
  for (const { grid, layer, high } of ramps) {
    const upper = smoothLayers[layer + 1];
    for (const [i, height] of grid.entries()) {
      // Some high treads also look like an independent upper floor to the
      // vertical clustering. Use the continuous surface in those cells.
      if (height < high - 0.08 && Math.abs(upper[i] - height) <= maxRampRise) upper[i] = NaN;
    }
  }
  for (const grid of smoothLayers) {
    if (appendFloor(grid, floorMaxRise) > 0) stats.floorLayers++;
  }
  stats.floorTris = floorPositions.length / 9;

  const threshold = Math.max(3, Math.ceil(totalValidPoints / Math.max(1, validFloorCells) * 0.35));
  const wallPositions = [];
  const wallInset = Math.min(0.04, step * 0.12);
  for (const [layer, floor] of layers.entries()) {
    if (!smoothLayers[layer].some(finite)) break;
    const transition = ramps.filter((ramp) => ramp.layer === layer);
    const arriving = ramps.filter((ramp) => ramp.layer + 1 === layer);
    const topOffsets = new Float64Array(bins.length).fill(NaN);
    const blocked = bins.map((heights, i) => {
      // A tread removed from the upper floor cannot anchor an upper wall.
      // Otherwise points from the landing above it appear to be wall points.
      if (!finite(smoothLayers[layer][i]) && arriving.some(({ grid }) => finite(grid[i]))) return false;
      const base = floor[i];
      if (!finite(base)) return false;
      let count = 0, first = Infinity, last = -Infinity, top = -Infinity, bands = 0;
      for (const y of heights) {
        const h = y - base;
        if (h < .12 || h > 2.2 ||
            transition.some(({ grid }) => Math.abs(y - grid[i]) <= maxRampRise * .75)) continue;
        if (h <= 1.85) {
          if (h >= .4) count++;
          first = Math.min(first, h);
          last = Math.max(last, h);
          bands |= 1 << Math.floor((h - .12) / .25);
        }
        // Only grow continuous obstacle height; ignore disconnected overhead lamps/ceilings across a > 0.45m air gap.
        if (!finite(top) || h - top <= 0.45) top = h;
      }
      // A flat shelf, threshold or floating ring can survive a density test.
      // Require a substantial height span and support in adjacent height bands.
      const isWall = count >= threshold && last - first >= .34 && (bands & (bands >> 1)) !== 0;
      if (isWall && finite(top)) topOffsets[i] = top;
      return isWall;
    });
    const remaining = blocked.map((hit, i) => {
      let supported = false;
      if (hit) neighbors(i, false, (j) => { if (i !== j && blocked[j]) supported = true; });
      return supported;
    });
    const solidMask = remaining.slice();
    const hasBlockedRange = (x0, x1, z0, z1) => {
      for (let nz = z0; nz < z1; nz++) {
        if (nz < 0 || nz >= rows) continue;
        for (let nx = x0; nx < x1; nx++) {
          if (nx >= 0 && nx < cols && solidMask[nz * cols + nx]) return true;
        }
      }
      return false;
    };
    let boxes = 0;
    for (let z = 0; z < rows; z++) {
      for (let x = 0; x < cols; x++) {
        if (!remaining[z * cols + x]) continue;
        let width = 1, depth = 1;
        while (x + width < cols && remaining[z * cols + x + width]) width++;
        for (; z + depth < rows; depth++) {
          let offset = 0;
          while (offset < width && remaining[(z + depth) * cols + x + offset]) offset++;
          if (offset !== width) break;
        }
        const heights = [];
        const tops = [];
        for (let nz = z; nz < z + depth; nz++) {
          for (let nx = x; nx < x + width; nx++) {
            const i = nz * cols + nx;
            remaining[i] = false;
            if (finite(floor[i])) heights.push(floor[i]);
            if (finite(topOffsets[i])) tops.push(topOffsets[i]);
          }
        }
        const base = heights.length ? median(heights) : 0;
        let topOffset = 2.05;
        if (tops.length) {
          tops.sort((a, b) => a - b);
          topOffset = tops[Math.floor((tops.length - 1) * 0.75)];
        }
        const boxHeight = T.MathUtils.clamp(topOffset + 0.15, 0.75, 2.2);
        // Inset only free exterior faces of multi-cell obstacles so single-cell walls never miss a cell-edge plane.
        const rawW = width * step, rawD = depth * step;
        let insetL = rawW > step * 1.1 && !hasBlockedRange(x - 1, x, z, z + depth) ? wallInset : 0;
        let insetR = rawW > step * 1.1 && !hasBlockedRange(x + width, x + width + 1, z, z + depth) ? wallInset : 0;
        let insetF = rawD > step * 1.1 && !hasBlockedRange(x, x + width, z - 1, z) ? wallInset : 0;
        let insetB = rawD > step * 1.1 && !hasBlockedRange(x, x + width, z + depth, z + depth + 1) ? wallInset : 0;
        const maxTrimX = Math.max(0, rawW - 0.16);
        if (insetL + insetR > maxTrimX) {
          const scale = (insetL + insetR) > 0 ? maxTrimX / (insetL + insetR) : 0;
          insetL *= scale; insetR *= scale;
        }
        const maxTrimZ = Math.max(0, rawD - 0.16);
        if (insetF + insetB > maxTrimZ) {
          const scale = (insetF + insetB) > 0 ? maxTrimZ / (insetF + insetB) : 0;
          insetF *= scale; insetB *= scale;
        }
        const boxW = rawW - insetL - insetR;
        const boxD = rawD - insetF - insetB;
        const cx = originX + (x + width / 2) * step + (insetL - insetR) / 2;
        const cz = originZ + (z + depth / 2) * step + (insetF - insetB) / 2;
        const dimensions = [boxW, boxHeight, boxD];
        const center = [cx, base + boxHeight / 2, cz];
        wallBoxes.push({ center, dimensions, layer });
        if (!separateWalls) {
          const box = new T.BoxGeometry(...dimensions);
          const positions = box.getAttribute('position');
          for (let i = 0; i < box.index.count; i++) {
            point.fromBufferAttribute(positions, box.index.getX(i));
            wallPositions.push(point.x + cx, point.y + center[1], point.z + cz);
          }
          box.dispose();
        }
        boxes++;
      }
    }
    stats.wallBoxesByLayer.push(boxes);
    stats.wallBoxes += boxes;
  }
  return { floorGeometry: geometry(floorPositions), wallGeometry: geometry(wallPositions), wallBoxes, stats };
}
