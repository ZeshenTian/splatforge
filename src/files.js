import { Gunzip, zipSync, unzipSync, strFromU8, strToU8 } from 'three/addons/libs/fflate.module.js';

const worldFormat = 'splatforge';
const objectFormat = 'splatforge-object';
export const isWorldFormat = format => format === worldFormat || format === 'world-walker';

const scanName = /\.(spz|ply|splat|ksplat|sog)$/i;
export const isScanName = (name) => typeof name === 'string' && scanName.test(name);
export const isWorldBundleName = (name) => typeof name === 'string' && /\.world\.zip$/i.test(name);
export const meshWorldHint = 'SplatForge 支持 .spz、.ply、.splat、.ksplat、.sog 高斯扫描，以及 .world.zip 空间包和 .object.zip 物体包。请从源项目导出高斯扫描，或在扫描的「放入物件」入口添加 GLB。';
export const inputHint = '请选择一个 .spz、.ply、.splat、.ksplat、.sog 扫描，或一个 .world.zip 空间包、.object.zip 物体包。';

export class WorldInputError extends Error {}

export function checkSplatRaw(bytes) {
  if (bytes.byteLength < 32 || bytes.byteLength % 32 !== 0)
    throw new WorldInputError('SPLAT 文件不完整，每个高斯点应占 32 字节。');
}

export function checkSpz(bytes) {
  // Gzip has a 10-byte header and an 8-byte trailer, including the decoded size.
  if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8)
    throw new WorldInputError('SPZ 文件头无效或文件已截断，请重新导出或下载。');
}

function requireScan(name) {
  if (/\.(glb|gltf)$/i.test(name)) throw new WorldInputError(meshWorldHint);
  if (!isScanName(name)) throw new WorldInputError(inputHint);
}

// A polygon mesh or an XYZ point cloud can also have a .ply suffix.
export function checkSplatPly(bytes) {
  const fields = new Set(), decoder = new TextDecoder();
  let vertex = false;
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    if (end < 0) break;
    const line = decoder.decode(bytes.subarray(start, end)).trim();
    if (start === 0 && line !== 'ply') break;
    start = end + 1;
    if (line === 'end_header') {
      const has = (names) => names.every((name) => fields.has(name));
      if (has(['x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3', 'opacity']) ||
          has(['packed_position', 'packed_rotation', 'packed_scale', 'packed_color'])) return;
      break;
    }
    const [kind, type, name] = line.split(/\s+/);
    if (kind === 'element') vertex = type === 'vertex';
    if (vertex && kind === 'property') fields.add(name);
  }
  throw new WorldInputError('这个 PLY 缺少高斯点属性，请导出 3DGS PLY 或 SPZ。');
}

export function isValidSafeBounds(b) {
  return !!b && [b.minX, b.maxX, b.minZ, b.maxZ].every(Number.isFinite) &&
    b.maxX > b.minX && b.maxZ > b.minZ;
}

function unpackWorldArchive(archiveBytes) {
  const entries = unzipSync(archiveBytes);
  if (!entries['world.json']) throw new Error('世界包缺少 world.json');
  const manifest = JSON.parse(strFromU8(entries['world.json']));
  if (!isWorldFormat(manifest?.format) || manifest.version !== 1) throw new Error('不支持的世界包版本');
  requireScan(manifest.background);
  if (manifest.safeBounds != null && !isValidSafeBounds(manifest.safeBounds))
    throw new WorldInputError('世界包的安全区范围无效');
  function asset(path) {
    if (typeof path !== 'string' || !Object.hasOwn(entries, path)) throw new Error('世界包缺少 ' + path);
    return new File([entries[path]], path.split('/').pop());
  }
  return {
    manifest,
    background: asset(manifest.background),
    backgroundBytes: entries[manifest.background],
    collider: asset(manifest.collider),
    matrix: manifest.matrix,
    spawn: manifest.spawn,
    props: manifest.props.map((p) => ({ file: asset(p.file), matrix: p.matrix })),
  };
}

export async function readWorldSource(input) {
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    return unpackWorldArchive(input instanceof Uint8Array ? input : new Uint8Array(input));
  }
  const files = input instanceof Blob ? [input] : Array.from(input);
  if (files.length !== 1) throw new WorldInputError(inputHint);
  const file = files[0];
  if (!isWorldBundleName(file.name)) {
    requireScan(file.name);
    return { background: file };
  }

  return unpackWorldArchive(new Uint8Array(await file.arrayBuffer()));
}

function standardManifest({ matrix, spawn, spawnYaw, colliderStats, safeBounds }) {
  return { format: worldFormat, version: 1, coordinateSystem: 'y-up', unit: 'meter',
    collider: 'collider.glb', matrix, spawn, ...(Number.isFinite(spawnYaw) && { spawnYaw }),
    colliderStats, ...(safeBounds && { safeBounds }) };
}

export async function writeWorldBundle({ background, collider, matrix, props, spawn, spawnYaw, colliderStats, safeBounds }) {
  requireScan(background.name);
  const source = 'source/' + background.name;
  const entries = {
    [source]: new Uint8Array(await background.arrayBuffer()),
    'collider.glb': new Uint8Array(collider),
  };
  const objects = [];
  for (const { file, matrix } of props) {
    const path = 'props/' + objects.length + '/' + file.name;
    entries[path] = new Uint8Array(await file.arrayBuffer());
    objects.push({ file: path, matrix });
  }
  entries['world.json'] = strToU8(JSON.stringify({
    ...standardManifest({ matrix, spawn, spawnYaw, colliderStats, safeBounds }), background: source, props: objects,
  }, null, 2));
  return new Blob([zipSync(entries, { level: 0 })], { type: 'application/zip' });
}

export function writeCollisionAssets({ collider, matrix, spawn, colliderStats, safeBounds }) {
  const manifest = standardManifest({ matrix, spawn, colliderStats, safeBounds });
  return new Blob([zipSync({
    'collider.glb': new Uint8Array(collider),
    'world.json': strToU8(JSON.stringify(manifest, null, 2)),
  }, { level: 0 })], { type: 'application/zip' });
}

export const isObjectBundleName = (name) => typeof name === 'string' && /\.object\.zip$/i.test(name);

const objectIdentity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const archiveLimit = 512 * 1024 ** 2;
const objectSplatName = (name) => typeof name === 'string' && /^[^/\\\0]+\.spz$/i.test(name);

function checkObjectManifest(manifest) {
  if ((manifest?.format !== objectFormat && manifest?.format !== 'world-walker-object') || manifest.version !== 1 ||
      manifest.kind !== 'object' || manifest.unit !== 'meter' || manifest.coordinateSystem !== 'y-up' ||
      manifest.pivot !== 'bottom-center' || !objectSplatName(manifest.splat) || manifest.collider !== 'collider.glb' ||
      !Array.isArray(manifest.matrix) || manifest.matrix.length !== 16 ||
      !objectIdentity.every((value, i) => manifest.matrix[i] === value) ||
      !Array.isArray(manifest.dimensionsMeters) || manifest.dimensionsMeters.length !== 3 ||
      !manifest.dimensionsMeters.every(n => Number.isFinite(n) && n >= 0) ||
      !Number.isSafeInteger(manifest.splatCount) || manifest.splatCount <= 0)
    throw new WorldInputError('无效的 SplatForge v1 物体清单');
}

function checkObjectSpz(bytes, splatCount) {
  checkSpz(bytes);
  const trailer = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4);
  const expected = trailer.getUint32(0, true);
  if (expected > archiveLimit) throw new WorldInputError('解压后的 SPZ 超出 512 MiB');
  if (expected < 16 + splatCount * 16) throw new WorldInputError('SPZ 大小与物体点数不符');

  // ISIZE wraps at 4 GiB; bound the actual stream before handing it to Spark.
  // Small input chunks also bound the inflater's temporary output allocation.
  let decoded = 0;
  const header = new Uint8Array(16);
  const gunzip = new Gunzip(chunk => {
    if (decoded + chunk.length > expected) throw new WorldInputError('SPZ 实际解压长度超出声明长度');
    if (decoded < header.length) header.set(chunk.subarray(0, header.length - decoded), decoded);
    decoded += chunk.length;
  });
  gunzip.onmember = () => { throw new WorldInputError('物体 SPZ 应为一个 gzip 数据流'); };
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.length; offset += chunkSize)
    gunzip.push(bytes.subarray(offset, offset + chunkSize), false);
  gunzip.push(new Uint8Array(), true);
  const fields = new DataView(header.buffer);
  if (decoded !== expected || fields.getUint32(0, true) !== 0x5053474e ||
      fields.getUint32(8, true) !== splatCount) throw new WorldInputError('SPZ 内容与物体清单不一致');
}

function checkObjectEntries(spzBytes, collider, splatCount) {
  checkObjectSpz(spzBytes, splatCount);
  if (collider.length < 20) throw new WorldInputError('物体包缺少有效的 collider.glb');
  const header = new DataView(collider.buffer, collider.byteOffset, collider.byteLength);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
      header.getUint32(8, true) !== collider.length || header.getUint32(12, true) > collider.length - 20 ||
      header.getUint32(16, true) !== 0x4e4f534a) throw new WorldInputError('collider.glb 必须为 glTF 2 二进制文件');
}

export function encodeObjectBundle({ spzBytes, spzName = 'object.spz', collider, dimensionsMeters, splatCount, sourceName, cropBoxNormalized }) {
  const manifest = { format: objectFormat, version: 1, kind: 'object', coordinateSystem: 'y-up', unit: 'meter',
    pivot: 'bottom-center', splat: spzName, collider: 'collider.glb', matrix: objectIdentity,
    dimensionsMeters, splatCount, ...(sourceName !== undefined && { sourceName }),
    ...(cropBoxNormalized !== undefined && { cropBoxNormalized }) };
  checkObjectManifest(manifest);
  const scan = spzBytes instanceof Uint8Array ? spzBytes : new Uint8Array(spzBytes);
  const shell = collider instanceof Uint8Array ? collider : new Uint8Array(collider);
  checkObjectEntries(scan, shell, splatCount);
  const metadata = strToU8(JSON.stringify(manifest, null, 2));
  const entries = { [spzName]: scan, 'collider.glb': shell, 'asset.json': metadata };
  if (scan.length + shell.length + metadata.length + 512 + spzName.length * 8 > archiveLimit)
    throw new WorldInputError('物体包超出 512 MiB');
  const blob = new Blob([zipSync(entries, { level: 0 })], { type: 'application/zip' });
  return { blob, manifest, metadata };
}

export function writeObjectBundle(input) {
  return encodeObjectBundle(input).blob;
}

export function inspectObjectBundle(bytes) {
  if (bytes.byteLength < 22 || bytes.byteLength > archiveLimit) throw new WorldInputError('物体包大小无效（上限 512 MiB）');
  const sizes = new Map();
  let total = 0;
  const entries = unzipSync(bytes, { filter({ name, size, originalSize, compression }) {
    if (sizes.has(name)) throw new WorldInputError('物体包存在重名条目');
    sizes.set(name, originalSize);
    total += originalSize;
    if (total > archiveLimit || (name === 'asset.json' && originalSize > 1024 ** 2) ||
        (compression === 0 && size !== originalSize)) throw new WorldInputError('物体包条目大小无效');
    return name === 'asset.json' || name === 'collider.glb' || objectSplatName(name);
  } });
  function entry(name) {
    if (!Object.hasOwn(entries, name) || !entries[name].length || entries[name].length !== sizes.get(name))
      throw new WorldInputError('物体包缺少有效的 ' + name);
    return entries[name];
  }
  const metadata = entry('asset.json');
  const manifest = JSON.parse(strFromU8(metadata));
  checkObjectManifest(manifest);
  const spzBytes = entry(manifest.splat), collider = entry('collider.glb');
  checkObjectEntries(spzBytes, collider, manifest.splatCount);
  return { manifest, metadata, collider, spzBytes };
}

export async function readObjectBundle(input) {
  if (input instanceof Blob && input.size > archiveLimit) throw new WorldInputError('物体包超出 512 MiB');
  const bytes = input instanceof Blob ? await input.arrayBuffer() : input;
  return inspectObjectBundle(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}
