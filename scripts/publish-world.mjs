#!/usr/bin/env node
import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { readBundle } from '../src/review.mjs';

const execFileAsync = promisify(execFile);

const usage = `Publish a SplatForge .world.zip bundle to public static object storage

Usage:
  node scripts/publish-world.mjs <bundle.world.zip> [options]

Options:
  --slug <slug>          URL-safe scene identifier (default: derived from filename)
  --title-zh <text>      Chinese display title
  --title-en <text>      English display title
  --poster <image>       Optional preview image (.jpg/.png/.webp); auto-detects preview.jpg
  --provider <auto|github|s3|oss>  Static storage backend (default: auto)
  --bucket-repo <repo>   GitHub static bucket repo (default: ZeshenTian/splatforge-worlds)
  --viewer-url <url>     Public read-only showcase base URL
  --no-wait              Return without waiting for CDN propagation
  --json                 Print machine-readable JSON output
`;

const PAGES_WORKFLOW = `name: Publish Static World Objects

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pages: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/configure-pages@v5
      - name: Stage static objects from release storage
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          mkdir -p _site
          cp .nojekyll worlds.json README.md _site/
          gh release download objects-v1 --dir _site --clobber || true
          ls -lh _site
      - uses: actions/upload-pages-artifact@v3
        with:
          path: _site

  deploy:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      pages: write
      id-token: write
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Deploy to GitHub Pages CDN
        id: deployment
        uses: actions/deploy-pages@v4
`;

export function sanitizeSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.world\.zip$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cleaned)) {
    throw new Error('Scene slug must contain ASCII letters, digits, or hyphens (e.g. --slug tea-courtyard).');
  }
  return cleaned;
}

export function buildShowcaseUrl(viewerBase, { slug, worldUrl, defaultBucketBase, titleZh, titleEn }) {
  const url = new URL(viewerBase);
  const normalizedBucket = defaultBucketBase?.replace(/\/+$/, '');
  const expectedStandardUrl = normalizedBucket ? `${normalizedBucket}/${slug}.world.zip` : null;
  if (expectedStandardUrl && worldUrl === expectedStandardUrl) {
    url.searchParams.set('scene', slug);
  } else {
    url.searchParams.set('src', worldUrl);
    if (titleZh) url.searchParams.set('title', titleZh);
    else if (titleEn) url.searchParams.set('title', titleEn);
  }
  return url.toString();
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data, encoding) {
  return createHmac('sha256', key).update(data).digest(encoding);
}

// Native Alibaba Cloud OSS V1 virtual-hosted-style request signer (avoids path-style 403 errors).
export function signOssPutRequest({ method = 'PUT', endpoint = 'https://oss-cn-hongkong.aliyuncs.com', bucket, key, accessKeyId, accessKeySecret, contentType, cacheControl, now = new Date() }) {
  const normalizedEndpoint = /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
  const base = new URL(normalizedEndpoint);
  const host = base.host.startsWith(`${bucket}.`) ? base.host : `${bucket}.${base.host}`;
  const cleanKey = key.replace(/^\/+/, '');
  const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');
  const date = now.toUTCString();
  const stringToSign = [method, '', contentType, date, `/${bucket}/${cleanKey}`].join('\n');
  const signature = createHmac('sha1', accessKeySecret).update(stringToSign).digest('base64');
  return {
    url: `${base.protocol}//${host}/${encodedKey}`,
    headers: {
      Date: date,
      'Content-Type': contentType,
      ...(cacheControl && { 'Cache-Control': cacheControl }),
      Authorization: `OSS ${accessKeyId}:${signature}`,
    },
  };
}

// Dependency-free AWS Signature Version 4 PUT uploader for Cloudflare R2, AWS S3, and COS.
export function signS3PutRequest({ method = 'PUT', endpoint, bucket, key, region = 'auto', accessKeyId, secretAccessKey, contentType, cacheControl, payloadHash = 'UNSIGNED-PAYLOAD', now = new Date() }) {
  const base = new URL(endpoint);
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  const target = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}/${encodedKey}`);
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = iso.slice(0, 8);
  const headers = {
    host: target.host,
    'content-type': contentType,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': iso,
  };
  if (cacheControl) headers['cache-control'] = cacheControl;
  const signedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderKeys.map((k) => `${k}:${headers[k].trim()}\n`).join('');
  const signedHeaders = signedHeaderKeys.join(';');
  const canonicalRequest = [method, target.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', iso, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');
  return {
    url: target.toString(),
    headers: {
      'Content-Type': contentType,
      ...(cacheControl && { 'Cache-Control': cacheControl }),
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': iso,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

async function gh(args, options = {}) {
  const { stdout } = await execFileAsync('gh', args, { maxBuffer: 16 * 1024 * 1024, ...options });
  return stdout.trim();
}

async function maybeCompressPoster(posterSource, destination) {
  if (!posterSource || !existsSync(posterSource)) return false;
  try {
    const { default: sharp } = await import('sharp');
    await sharp(posterSource)
      .resize({ width: 960, height: 960, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toFile(destination);
    return true;
  } catch {
    await copyFile(posterSource, destination);
    return true;
  }
}

async function putGitHubFile(repo, path, contentUtf8, message) {
  let currentSha = null;
  let currentContent = null;
  try {
    const raw = await gh(['api', `repos/${repo}/contents/${path}`]);
    const existing = JSON.parse(raw);
    currentSha = existing.sha;
    currentContent = Buffer.from(existing.content || '', 'base64').toString('utf8');
  } catch {
    /* File does not exist yet. */
  }
  if (currentContent === contentUtf8) return false;
  const args = [
    'api',
    '--method', 'PUT',
    `repos/${repo}/contents/${path}`,
    '-f', `message=${message}`,
    '-f', `content=${Buffer.from(contentUtf8, 'utf8').toString('base64')}`,
  ];
  if (currentSha) args.push('-f', `sha=${currentSha}`);
  await gh(args);
  return true;
}

async function ensureGitHubStaticBucket(repo) {
  let exists = true;
  try {
    await gh(['repo', 'view', repo, '--json', 'name']);
  } catch {
    exists = false;
  }
  if (!exists) {
    await gh([
      'repo', 'create', repo, '--public',
      '--description', 'Public static world bundles for SplatForge read-only browser walkthroughs',
    ]);
  }
  await putGitHubFile(
    repo,
    '.nojekyll',
    '',
    'chore: initialize .nojekyll',
  );
  await putGitHubFile(
    repo,
    'README.md',
    '# SplatForge Public Static Worlds\n\nStatic `.world.zip` object bucket backing SplatForge read-only mobile walkthroughs.\n',
    'docs: initialize static bucket README',
  );
  await putGitHubFile(
    repo,
    '.github/workflows/pages.yml',
    PAGES_WORKFLOW,
    'ci: configure static object Pages deployment',
  );
  try {
    await gh(['api', `repos/${repo}/pages`]);
  } catch {
    await gh(['api', '--method', 'POST', `repos/${repo}/pages`, '-f', 'build_type=workflow']);
  }
  try {
    await gh(['release', 'view', 'objects-v1', '-R', repo]);
  } catch {
    await gh([
      'release', 'create', 'objects-v1',
      '-R', repo,
      '--title', 'Static World Objects v1',
      '--notes', 'Binary object storage for SplatForge .world.zip showcase bundles.',
    ]);
  }
}

async function waitForGitHubPages(repo, objectUrl, expectedBytes) {
  const deadline = Date.now() + 180000;
  await new Promise((r) => setTimeout(r, 3500));
  while (Date.now() < deadline) {
    try {
      const runsJson = await gh(['run', 'list', '-R', repo, '--workflow', 'pages.yml', '--limit', '1', '--json', 'status,conclusion']);
      const [latest] = JSON.parse(runsJson);
      if (latest && latest.status === 'completed') {
        if (latest.conclusion !== 'success') {
          throw new Error(`Pages deployment workflow failed with conclusion: ${latest.conclusion}`);
        }
        break;
      }
    } catch (err) {
      if (/conclusion/.test(err.message)) throw err;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }

  const cdnDeadline = Date.now() + 90000;
  while (Date.now() < cdnDeadline) {
    try {
      const res = await fetch(`${objectUrl}?v=${Date.now()}`, { method: 'HEAD' });
      if (res.ok) {
        const cors = res.headers.get('access-control-allow-origin');
        const contentLength = Number(res.headers.get('content-length') || 0);
        if (!expectedBytes || !contentLength || contentLength === expectedBytes) {
          return { status: res.status, cors, contentLength };
        }
      }
    } catch {
      /* Retry while CDN warms up. */
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Timed out waiting for static object URL to become live: ${objectUrl}`);
}

async function publishToOss({ bundlePath, bundleBytes, manifest, slug, titleZh, titleEn, posterFile, viewerUrl }) {
  const endpoint = process.env.SPLATFORGE_OSS_ENDPOINT || process.env.SPLATFORGE_S3_ENDPOINT || 'https://oss-cn-hongkong.aliyuncs.com';
  const bucket = process.env.SPLATFORGE_OSS_BUCKET || process.env.SPLATFORGE_S3_BUCKET;
  const accessKeyId = process.env.SPLATFORGE_OSS_ACCESS_KEY_ID || process.env.SPLATFORGE_S3_ACCESS_KEY_ID;
  const accessKeySecret = process.env.SPLATFORGE_OSS_ACCESS_KEY_SECRET || process.env.SPLATFORGE_S3_SECRET_ACCESS_KEY;
  const prefix = (process.env.SPLATFORGE_OSS_PREFIX || process.env.SPLATFORGE_S3_PREFIX || '').replace(/^\/+|\/+$/g, '');
  if (!bucket || !accessKeyId || !accessKeySecret) {
    throw new Error(
      'Missing Alibaba Cloud OSS env vars. Set SPLATFORGE_OSS_BUCKET, SPLATFORGE_OSS_ACCESS_KEY_ID, and SPLATFORGE_OSS_ACCESS_KEY_SECRET (optional: SPLATFORGE_OSS_ENDPOINT, default https://oss-cn-hongkong.aliyuncs.com).',
    );
  }
  const normalizedEndpoint = /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
  const endpointUrl = new URL(normalizedEndpoint);
  const host = endpointUrl.host.startsWith(`${bucket}.`) ? endpointUrl.host : `${bucket}.${endpointUrl.host}`;
  const defaultPublicBase = `${endpointUrl.protocol}//${host}`;
  const publicBase = (process.env.SPLATFORGE_PUBLIC_BASE_URL || defaultPublicBase).replace(/\/+$/, '');
  const keyPrefix = prefix ? `${prefix}/` : '';

  const putObject = async (key, body, contentType, cacheControl) => {
    const signed = signOssPutRequest({
      endpoint: normalizedEndpoint,
      bucket,
      key,
      accessKeyId,
      accessKeySecret,
      contentType,
      cacheControl,
    });
    const res = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Alibaba Cloud OSS PUT ${key} failed with HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    return `${publicBase}/${key}`;
  };

  const worldKey = `${keyPrefix}${slug}.world.zip`;
  const worldUrl = await putObject(worldKey, await readFile(bundlePath), 'application/zip', 'public, max-age=3600');

  let posterUrl = null;
  if (posterFile) {
    const posterKey = `${keyPrefix}${slug}.jpg`;
    posterUrl = await putObject(posterKey, await readFile(posterFile), 'image/jpeg', 'public, max-age=86400');
  }

  const catalogKey = `${keyPrefix}worlds.json`;
  let catalog = { version: 1, worlds: {} };
  try {
    const existing = await fetch(`${publicBase}/${catalogKey}?v=${Date.now()}`);
    if (existing.ok) {
      const parsed = await existing.json();
      if (parsed && typeof parsed.worlds === 'object') catalog = parsed;
    }
  } catch {
    /* Initialize catalog on first publish. */
  }
  catalog.worlds[slug] = {
    slug,
    titleZh: titleZh || slug,
    titleEn: titleEn || titleZh || slug,
    url: worldUrl,
    ...(posterUrl && { poster: posterUrl }),
    bytes: bundleBytes,
    spawn: manifest.spawn ?? null,
    updatedAt: new Date().toISOString(),
  };
  await putObject(catalogKey, Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8'), 'application/json; charset=utf-8', 'public, max-age=60');

  const bucketRoot = prefix ? `${publicBase}/${prefix}` : publicBase;
  const showcaseUrl = buildShowcaseUrl(viewerUrl, {
    slug,
    worldUrl,
    defaultBucketBase: bucketRoot,
    titleZh,
    titleEn,
  });
  return {
    ok: true,
    provider: 'aliyun-oss',
    bucket,
    slug,
    bytes: bundleBytes,
    worldUrl,
    posterUrl,
    showcaseUrl,
  };
}

async function publishToS3({ bundlePath, bundleBytes, slug, titleZh, titleEn, posterFile, viewerUrl }) {
  const endpoint = process.env.SPLATFORGE_S3_ENDPOINT;
  const bucket = process.env.SPLATFORGE_S3_BUCKET;
  const accessKeyId = process.env.SPLATFORGE_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.SPLATFORGE_S3_SECRET_ACCESS_KEY;
  const publicBase = (process.env.SPLATFORGE_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  const region = process.env.SPLATFORGE_S3_REGION || 'auto';
  const prefix = (process.env.SPLATFORGE_S3_PREFIX || '').replace(/^\/+|\/+$/g, '');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey || !publicBase) {
    throw new Error(
      'Missing S3/R2/OSS env vars. Set SPLATFORGE_S3_ENDPOINT, SPLATFORGE_S3_BUCKET, SPLATFORGE_S3_ACCESS_KEY_ID, SPLATFORGE_S3_SECRET_ACCESS_KEY, and SPLATFORGE_PUBLIC_BASE_URL.',
    );
  }
  const keyPrefix = prefix ? `${prefix}/` : '';
  const body = await readFile(bundlePath);
  const payloadHash = sha256Hex(body);
  const worldKey = `${keyPrefix}${slug}.world.zip`;
  const signed = signS3PutRequest({
    endpoint,
    bucket,
    key: worldKey,
    region,
    accessKeyId,
    secretAccessKey,
    contentType: 'application/zip',
    cacheControl: 'public, max-age=3600',
    payloadHash,
  });
  const uploadRes = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body });
  if (!uploadRes.ok) throw new Error(`Static storage PUT failed with HTTP ${uploadRes.status}`);

  let posterUrl = null;
  if (posterFile) {
    const posterBody = await readFile(posterFile);
    const posterKey = `${keyPrefix}${slug}.jpg`;
    const posterSigned = signS3PutRequest({
      endpoint,
      bucket,
      key: posterKey,
      region,
      accessKeyId,
      secretAccessKey,
      contentType: 'image/jpeg',
      cacheControl: 'public, max-age=86400',
      payloadHash: sha256Hex(posterBody),
    });
    const posterRes = await fetch(posterSigned.url, { method: 'PUT', headers: posterSigned.headers, body: posterBody });
    if (posterRes.ok) posterUrl = `${publicBase}/${posterKey}`;
  }

  const worldUrl = `${publicBase}/${worldKey}`;
  const showcaseUrl = buildShowcaseUrl(viewerUrl, { slug, worldUrl, titleZh, titleEn });
  return {
    ok: true,
    provider: 's3',
    slug,
    bytes: bundleBytes,
    worldUrl,
    posterUrl,
    showcaseUrl,
  };
}

async function publishToGitHubBucket({ bundlePath, bundleBytes, manifest, slug, titleZh, titleEn, posterFile, bucketRepo, viewerUrl, wait }) {
  const [owner, repoName] = bucketRepo.split('/');
  if (!owner || !repoName) throw new Error('Expected --bucket-repo in <owner>/<repo> format.');
  await ensureGitHubStaticBucket(bucketRepo);

  const stageDir = await mkdtemp(join(tmpdir(), 'splatforge-pub-'));
  try {
    const stagedBundle = join(stageDir, `${slug}.world.zip`);
    await copyFile(bundlePath, stagedBundle);
    const uploadFiles = [stagedBundle];
    let hasPoster = false;
    if (posterFile) {
      const stagedPoster = join(stageDir, `${slug}.jpg`);
      await copyFile(posterFile, stagedPoster);
      uploadFiles.push(stagedPoster);
      hasPoster = true;
    }
    await gh(['release', 'upload', 'objects-v1', ...uploadFiles, '--clobber', '-R', bucketRepo]);

    const baseUrl = `https://${owner.toLowerCase()}.github.io/${repoName}`;
    const worldUrl = `${baseUrl}/${slug}.world.zip`;
    const posterUrl = hasPoster ? `${baseUrl}/${slug}.jpg` : null;

    let catalog = { version: 1, worlds: {} };
    try {
      const raw = await gh(['api', `repos/${bucketRepo}/contents/worlds.json`]);
      const parsed = JSON.parse(Buffer.from(JSON.parse(raw).content || '', 'base64').toString('utf8'));
      if (parsed && typeof parsed.worlds === 'object') catalog = parsed;
    } catch {
      /* Initialize catalog on first publish. */
    }

    catalog.worlds[slug] = {
      slug,
      titleZh: titleZh || slug,
      titleEn: titleEn || titleZh || slug,
      url: worldUrl,
      ...(posterUrl && { poster: posterUrl }),
      bytes: bundleBytes,
      spawn: manifest.spawn ?? null,
      updatedAt: new Date().toISOString(),
    };

    const changed = await putGitHubFile(
      bucketRepo,
      'worlds.json',
      JSON.stringify(catalog, null, 2) + '\n',
      `publish(${slug}): update static world catalog`,
    );
    if (!changed) {
      await gh(['workflow', 'run', 'pages.yml', '-R', bucketRepo]);
    }

    const cdn = wait ? await waitForGitHubPages(bucketRepo, worldUrl, bundleBytes) : null;
    const showcaseUrl = buildShowcaseUrl(viewerUrl, {
      slug,
      worldUrl,
      defaultBucketBase: baseUrl,
      titleZh,
      titleEn,
    });
    return {
      ok: true,
      provider: 'github-pages',
      bucketRepo,
      slug,
      bytes: bundleBytes,
      worldUrl,
      posterUrl,
      showcaseUrl,
      ...(cdn && { cdn }),
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      slug: { type: 'string' },
      title: { type: 'string' },
      'title-zh': { type: 'string' },
      'title-en': { type: 'string' },
      poster: { type: 'string' },
      provider: { type: 'string' },
      'bucket-repo': { type: 'string' },
      'viewer-url': { type: 'string' },
      'no-wait': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1) throw new Error('Supply exactly one .world.zip file.');

  const bundlePath = resolve(positionals[0]);
  if (!/\.world\.zip$/i.test(bundlePath)) throw new Error('Input must be a .world.zip bundle.');
  const info = await stat(bundlePath);
  if (!info.isFile()) throw new Error(`File not found: ${bundlePath}`);

  const inspected = await readBundle(bundlePath);
  if (inspected.manifest?.kind === 'object') throw new Error('Only walkable scene .world.zip bundles can be published.');

  const slug = sanitizeSlug(values.slug || basename(bundlePath));
  const titleZh = values['title-zh'] || values.title || slug;
  const titleEn = values['title-en'] || values.title || slug;
  const viewerUrl = values['viewer-url'] || process.env.SPLATFORGE_VIEWER_URL || 'https://zeshentian.github.io/splatforge/walk/';
  const detectedProvider = process.env.SPLATFORGE_OSS_BUCKET || /aliyuncs\.com/i.test(process.env.SPLATFORGE_S3_ENDPOINT || '')
    ? 'oss'
    : (process.env.SPLATFORGE_S3_BUCKET ? 's3' : 'github');
  const providerChoice = values.provider || process.env.SPLATFORGE_STORAGE_PROVIDER || detectedProvider;

  const tempDir = await mkdtemp(join(tmpdir(), 'splatforge-poster-'));
  try {
    const autoPoster = values.poster ? resolve(values.poster) : join(dirname(bundlePath), 'preview.jpg');
    const compressedPoster = join(tempDir, `${slug}.jpg`);
    const hasPoster = await maybeCompressPoster(autoPoster, compressedPoster);

    const result = providerChoice === 'oss'
      ? await publishToOss({
          bundlePath,
          bundleBytes: info.size,
          manifest: inspected.manifest,
          slug,
          titleZh,
          titleEn,
          posterFile: hasPoster ? compressedPoster : null,
          viewerUrl,
        })
      : providerChoice === 's3'
      ? await publishToS3({
          bundlePath,
          bundleBytes: info.size,
          slug,
          titleZh,
          titleEn,
          posterFile: hasPoster ? compressedPoster : null,
          viewerUrl,
        })
      : await publishToGitHubBucket({
          bundlePath,
          bundleBytes: info.size,
          manifest: inspected.manifest,
          slug,
          titleZh,
          titleEn,
          posterFile: hasPoster ? compressedPoster : null,
          bucketRepo: values['bucket-repo'] || process.env.SPLATFORGE_GITHUB_BUCKET || 'ZeshenTian/splatforge-worlds',
          viewerUrl,
          wait: !values['no-wait'],
        });

    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Published: ${titleZh} (${slug})`);
      console.log(`Static .world.zip URL: ${result.worldUrl}`);
      if (result.posterUrl) console.log(`Preview poster URL:    ${result.posterUrl}`);
      console.log(`Buyer showcase URL:    ${result.showcaseUrl}`);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || String(error));
    process.exitCode = 1;
  });
}
