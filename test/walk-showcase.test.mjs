import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import {
  BUILTIN_SHOWCASE_SCENES,
  DEFAULT_BUCKET_BASE,
  isInAppWebView,
  resolveShowcaseTarget,
  sanitizeShowcaseSlug,
  validateBundleUrl,
} from '../src/walk-url.js';
import {
  buildShowcaseUrl,
  sanitizeSlug,
  signOssPutRequest,
  signS3PutRequest,
} from '../scripts/publish-world.mjs';
import { strToU8 } from 'three/addons/libs/fflate.module.js';
import { readWorldSource, writeWorldBundle } from '../src/files.js';
import { scanFile } from '../src/examples.js';

test('default showcase URL resolves directly to European Study and includes all 4 flagship scenes', () => {
  const target = resolveShowcaseTarget('', 'https://zeshentian.github.io');
  assert.equal(target.slug, 'european-study');
  assert.equal(target.solo, false);
  assert.equal(target.titleEn, 'European Study');
  assert.equal(target.titleZh, '欧式旧书房');
  assert.equal(target.url, `${DEFAULT_BUCKET_BASE}/european-study.world.zip`);
  assert.equal(target.poster, `${DEFAULT_BUCKET_BASE}/european-study.jpg`);
  assert.equal(target.expectedBytes, 29206641);
  assert.deepEqual(Object.keys(BUILTIN_SHOWCASE_SCENES), [
    'european-study',
    'tea-courtyard',
    'sunlit-classroom',
    'san-francisco-hillside',
  ]);

  const soloTarget = resolveShowcaseTarget('?scene=tea-courtyard&solo=1&lang=zh', 'https://zeshentian.github.io');
  assert.equal(soloTarget.slug, 'tea-courtyard');
  assert.equal(soloTarget.solo, true);
  assert.equal(soloTarget.lang, 'zh');
});

test('custom scene slug resolves to static bucket and rejects path traversal', () => {
  const custom = resolveShowcaseTarget('?scene=old-house-2012&title=外婆老院', 'https://zeshentian.github.io');
  assert.equal(custom.slug, 'old-house-2012');
  assert.equal(custom.url, `${DEFAULT_BUCKET_BASE}/old-house-2012.world.zip`);
  assert.equal(custom.titleZh, '外婆老院');

  assert.throws(() => sanitizeShowcaseSlug('../secret'), /无效的场景链接标识/);
  assert.throws(() => resolveShowcaseTarget('?scene=javascript:alert(1)', 'https://zeshentian.github.io'), /无效的场景链接标识/);
});

test('explicit src parameter enforces HTTPS on public origins while permitting HTTP on loopback', () => {
  const cdn = resolveShowcaseTarget(
    '?src=https%3A%2F%2Fcdn.example.com%2Fworlds%2Fcourtyard.world.zip&title=茶院样板',
    'https://zeshentian.github.io',
  );
  assert.equal(cdn.url, 'https://cdn.example.com/worlds/courtyard.world.zip');
  assert.equal(cdn.titleZh, '茶院样板');

  assert.throws(
    () => validateBundleUrl('http://insecure.example.com/courtyard.world.zip', 'https://zeshentian.github.io'),
    /HTTPS/,
  );
  assert.throws(
    () => validateBundleUrl('javascript:alert(1)', 'https://zeshentian.github.io'),
    /HTTPS/,
  );
  assert.throws(
    () => validateBundleUrl('data:application/zip;base64,AAAA', 'https://zeshentian.github.io'),
    /HTTPS/,
  );

  const localUrl = resolveShowcaseTarget('?src=%2Flocal-worlds%2Ftea-courtyard.world.zip', 'http://127.0.0.1:5173');
  assert.equal(localUrl.url, 'http://127.0.0.1:5173/local-worlds/tea-courtyard.world.zip');
});

test('in-app WebView detector flags WeChat, Xiaohongshu, Xianyu, QQ and Douyin while leaving Safari/Chrome clean', () => {
  assert.equal(
    isInAppWebView('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 MicroMessenger/8.0.54'),
    true,
  );
  assert.equal(
    isInAppWebView('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile xhsdiscover/8.59.0'),
    true,
  );
  assert.equal(
    isInAppWebView('Mozilla/5.0 (Linux; Android 14) AliApp(FM/7.18.20) WindVane/8.5.0'),
    true,
  );
  assert.equal(
    isInAppWebView('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1'),
    false,
  );
  assert.equal(
    isInAppWebView('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36'),
    false,
  );
});

test('publish-world helpers sanitize slugs, format showcase URLs, and sign S3/R2/OSS PUT requests', () => {
  assert.equal(sanitizeSlug('01_Tea Courtyard.world.zip'), '01-tea-courtyard');
  assert.equal(
    buildShowcaseUrl('https://zeshentian.github.io/splatforge/walk/', {
      slug: 'tea-courtyard',
      worldUrl: 'https://zeshentian.github.io/splatforge-worlds/tea-courtyard.world.zip',
      defaultBucketBase: 'https://zeshentian.github.io/splatforge-worlds',
      titleZh: '古风茶院',
    }),
    'https://zeshentian.github.io/splatforge/walk/?scene=tea-courtyard',
  );
  assert.equal(
    buildShowcaseUrl('https://zeshentian.github.io/splatforge/walk/', {
      slug: 'custom-room',
      worldUrl: 'https://pub-example.r2.dev/custom-room.world.zip',
      titleZh: '老房留念',
    }),
    'https://zeshentian.github.io/splatforge/walk/?src=https%3A%2F%2Fpub-example.r2.dev%2Fcustom-room.world.zip&title=%E8%80%81%E6%88%BF%E7%95%99%E5%BF%B5',
  );

  const signed = signS3PutRequest({
    endpoint: 'https://demo.r2.cloudflarestorage.com',
    bucket: 'splatforge-worlds',
    key: 'scenes/tea-courtyard.world.zip',
    region: 'auto',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    contentType: 'application/zip',
    cacheControl: 'public, max-age=3600',
    now: new Date('2026-12-02T03:00:00.000Z'),
  });
  assert.equal(signed.url, 'https://demo.r2.cloudflarestorage.com/splatforge-worlds/scenes/tea-courtyard.world.zip');
  assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261202\/auto\/s3\/aws4_request/);

  const ossSigned = signOssPutRequest({
    endpoint: 'https://oss-cn-hongkong.aliyuncs.com',
    bucket: 'splatforge-hk',
    key: 'tea-courtyard.world.zip',
    accessKeyId: 'LTAI5tDemoKeyId',
    accessKeySecret: 'demoSecretKey123456',
    contentType: 'application/zip',
    cacheControl: 'public, max-age=3600',
    now: new Date('2026-12-02T03:00:00.000Z'),
  });
  assert.equal(ossSigned.url, 'https://splatforge-hk.oss-cn-hongkong.aliyuncs.com/tea-courtyard.world.zip');
  assert.equal(ossSigned.headers.Date, 'Wed, 02 Dec 2026 03:00:00 GMT');
  assert.match(ossSigned.headers.Authorization, /^OSS LTAI5tDemoKeyId:[A-Za-z0-9+/]+=*$/);
});

test('readWorldSource accepts raw Uint8Array world bundles without extra File round-trips', async () => {
  const gltf = strToU8('{"asset":{"version":"2.0"}} ');
  const collider = new Uint8Array(20 + gltf.length);
  const header = new DataView(collider.buffer);
  [0x46546c67, 2, collider.length, gltf.length, 0x4e4f534a].forEach((value, i) => header.setUint32(4 * i, value, true));
  collider.set(gltf, 20);
  const blob = await writeWorldBundle({
    background: scanFile(),
    collider,
    matrix: new T.Matrix4().toArray(),
    props: [],
    spawn: { x: 0, y: 0, z: 0 },
  });
  const arrayBuffer = await blob.arrayBuffer();
  const unpacked = await readWorldSource(new Uint8Array(arrayBuffer));
  const fromBuffer = await readWorldSource(arrayBuffer);
  assert.ok(unpacked.backgroundBytes instanceof Uint8Array);
  assert.ok(unpacked.backgroundBytes.byteLength > 1000);
  assert.equal(fromBuffer.backgroundBytes.byteLength, unpacked.backgroundBytes.byteLength);
  assert.equal(unpacked.spawn.x, 0);
});
