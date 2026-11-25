import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { strFromU8, strToU8, unzipSync } from 'three/addons/libs/fflate.module.js';
import { inspectObjectBundle, isObjectBundleName, isScanName, isValidSafeBounds, isWorldFormat, isWorldBundleName } from './files.js';
export { inspectObjectBundle };

const maxBytes = 512 * 1024 ** 2;
const maxManifestBytes = 1024 ** 2;
const matrixValid = (matrix) => Array.isArray(matrix) && matrix.length === 16 && matrix.every(Number.isFinite);

export function inspectBundle(bytes) {
  if (bytes.length < 22 || bytes.length > maxBytes) throw new Error('Invalid world archive size (limit 512 MiB).');
  const files = new Map();
  let size = 0;
  const entries = unzipSync(bytes, { filter({ name, originalSize }) {
    size += originalSize;
    if (size > maxBytes || (name === 'world.json' && originalSize > maxManifestBytes))
      throw new Error('The extracted world archive is too large.');
    if (files.has(name)) throw new Error('Duplicate world archive entry.');
    files.set(name, originalSize);
    return name === 'world.json' || name === 'collider.glb';
  } });
  const metadata = entries['world.json'], collider = entries['collider.glb'];
  if (!metadata?.length || metadata.length !== files.get('world.json') || !collider || collider.length < 20 ||
      collider.length !== files.get('collider.glb'))
    throw new Error('A SplatForge archive needs world.json and collider.glb.');
  const manifest = JSON.parse(strFromU8(metadata));
  if (!isWorldFormat(manifest?.format) || manifest.version !== 1 || manifest.collider !== 'collider.glb' ||
      !matrixValid(manifest.matrix) || (manifest.safeBounds != null && !isValidSafeBounds(manifest.safeBounds)) || !Array.isArray(manifest.props))
    throw new Error('Invalid SplatForge v1 manifest.');
  if (!isScanName(manifest.background) || !files.get(manifest.background) ||
      !manifest.props.every((p) => p && typeof p.file === 'string' && files.get(p.file) && matrixValid(p.matrix)))
    throw new Error('The world package is missing its source scan or a placed prop.');
  const header = new DataView(collider.buffer, collider.byteOffset, collider.byteLength);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
      header.getUint32(8, true) !== collider.length || header.getUint32(12, true) > collider.length - 20 ||
      header.getUint32(16, true) !== 0x4e4f534a)
    throw new Error('collider.glb must be a valid glTF 2 binary.');
  return { manifest, metadata, collider };
}

export function inspectArchive(bytes, path) {
  if (isObjectBundleName(path)) return inspectObjectBundle(bytes);
  if (isWorldBundleName(path)) return inspectBundle(bytes);
  throw new Error('Select a .world.zip or .object.zip package.');
}

// For a raw input in auto mode the CLI supplies both allowed destination paths.
function reviewOutput(bytes, worldPath, objectPath) {
  if (!objectPath) return worldPath;
  if (bytes.length < 22 || bytes.length > maxBytes) throw new Error('Invalid review archive size.');
  let world = false, object = false;
  unzipSync(bytes, { filter({ name }) {
    if (name === 'asset.json') object = true;
    if (name === 'world.json') world = true;
    return false;
  } });
  if (world === object) throw new Error('A review package must contain exactly one kind of manifest.');
  return object ? objectPath : worldPath;
}

export async function extractBundleAssets(bundle, dir) {
  const { manifest, metadata, collider, spzBytes } = bundle;
  const items = new Map([['collider.glb', collider]]);
  if (manifest.kind === 'object') {
    items.set('object.spz', spzBytes);
    items.set('asset.json', manifest.splat === 'object.spz' ? metadata :
      strToU8(JSON.stringify({ ...manifest, splat: 'object.spz' }, null, 2)));
  } else {
    items.set('world.json', metadata);
  }
  await mkdir(dir, { recursive: true });
  const staging = await mkdtemp(join(dir, '.walker-extract-'));
  try {
    for (const [name, data] of items) {
      const dest = join(dir, name);
      const info = await stat(dest).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info && !info.isFile()) throw new Error('Extraction target must be a file: ' + dest);
      await writeFile(join(staging, name), data, { flag: 'wx' });
    }
    for (const name of items.keys()) await rename(join(staging, name), join(dir, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return [...items.keys()];
}

export async function readBundle(path) {
  if ((await stat(path)).size > maxBytes) throw new Error('The world archive exceeds 512 MiB.');
  return inspectArchive(await readFile(path), path);
}

export async function replaceBundle(path, bytes) {
  const { manifest } = inspectArchive(bytes, path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp-' + process.pid;
  const file = await open(tmp, 'wx');
  try {
    try { await file.writeFile(bytes); } finally { await file.close(); }
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return { ok: true, outputPath: path, bytes: bytes.length, manifest };
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function reviewHandler({ inputPath, outputPath, objectOutputPath, mode, token, onSaved }) {
  let saving = false, saved = false;
  return async (path, req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        req.headers['sec-fetch-site'] === 'cross-site')
      return json(res, 403, { ok: false, error: 'Open the review using its original local URL.' });
    if (req.method === 'GET' && path === '/review/meta')
      return json(res, 200, { active: true, fileName: basename(inputPath), outputName: basename(outputPath),
        objectOutputName: objectOutputPath && basename(objectOutputPath), mode, token });
    if (req.method === 'GET' && path === '/review/source') {
      try {
        const { size } = await stat(inputPath);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store' });
        const stream = createReadStream(inputPath);
        stream.once('error', () => res.destroy());
        res.once('close', () => stream.destroy());
        stream.pipe(res);
      } catch {
        json(res, 404, { ok: false, error: 'The original review input is no longer available.' });
      }
      return;
    }
    if (req.method !== 'POST' || path !== '/review/save') return json(res, 404, { ok: false });
    if (req.headers['x-review-token'] !== token)
      return json(res, 403, { ok: false, error: 'The review token is missing or invalid.' });
    if (saving || saved) return json(res, 409, { ok: false, error: 'This review has already been submitted.' });
    const size = Number(req.headers['content-length']);
    if (size > maxBytes) return json(res, 413, { ok: false, error: 'The world archive exceeds 512 MiB.' });
    saving = true;
    try {
      const chunks = [];
      let received = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > maxBytes) {
          res.setHeader('Connection', 'close');
          return json(res, 413, { ok: false, error: 'The world archive exceeds 512 MiB.' });
        }
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, received);
      const destination = reviewOutput(bytes, outputPath, objectOutputPath);
      const info = await replaceBundle(destination, bytes);
      saved = true;
      res.once('finish', () => onSaved(info));
      res.setHeader('Connection', 'close');
      json(res, 200, info);
    } catch (error) {
      if (!res.destroyed) json(res, typeof error.code === 'string' ? 500 : 400, { ok: false, error: error.message });
    } finally {
      saving = false;
    }
  };
}
