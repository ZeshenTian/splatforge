import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, basename, resolve } from 'node:path';
import { build } from 'esbuild';

const dir = dirname(fileURLToPath(import.meta.url));
const modulePath = specifier => fileURLToPath(import.meta.resolve(specifier));
const modules = resolve(dir, '../node_modules');
const localThreeBuild = resolve(modules, 'three/build');
const threeBuildDir = existsSync(resolve(localThreeBuild, 'three.module.js')) ? localThreeBuild : dirname(modulePath('three'));
const decoders = [
  'basis/basis_transcoder.js',
  'basis/basis_transcoder.wasm',
  'draco/gltf/draco_wasm_wrapper.js',
  'draco/gltf/draco_decoder.wasm',
  'draco/gltf/draco_decoder.js',
];

async function applicationFiles() {
  const configuredBucketBase = (process.env.SPLATFORGE_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const compiled = await build({
    absWorkingDir: dir,
    entryPoints: ['app.js', 'walk.js', 'loader.js'],
    bundle: true,
    format: 'esm',
    splitting: true,
    outdir: 'dist',
    write: false,
    chunkNames: 'chunk-[hash]',
    logLevel: 'silent',
    define: {
      __SPLATFORGE_BUCKET_BASE__: JSON.stringify(configuredBucketBase),
    },
    plugins: [
      {
        name: 'shared-three',
        setup(builder) {
          builder.onResolve({ filter: /^(three|@sparkjsdev\/spark)$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
        },
      },
    ],
  });
  const files = new Map(compiled.outputFiles.map((file) => ['/' + basename(file.path), file.contents]));
  const walkHtmlRaw = await readFile(resolve(dir, 'walk.html'), 'utf8');
  const walkHtml = configuredBucketBase
    ? walkHtmlRaw.replaceAll('https://zeshentian.github.io/splatforge-worlds', configuredBucketBase)
    : walkHtmlRaw;
  files.set('/index.html', await readFile(resolve(dir, 'index.html')));
  files.set('/walk/index.html', Buffer.from(walkHtml, 'utf8'));
  files.set('/tokens.css', await readFile(resolve(dir, 'tokens.css')));
  files.set('/style.css', await readFile(resolve(dir, 'style.css')));
  files.set('/walk.css', await readFile(resolve(dir, 'walk.css')));
  files.set('/vendor/spark.js', await readFile(modulePath('@sparkjsdev/spark')));
  // Spark imports FullScreenQuad directly from this Three.js addon.
  files.set('/addons/postprocessing/Pass.js', await readFile(modulePath('three/addons/postprocessing/Pass.js')));
  for (const name of ['three.module.js', 'three.core.js'])
    files.set('/vendor/' + name, await readFile(resolve(threeBuildDir, name)));
  for (const name of decoders)
    files.set('/addons/libs/' + name, await readFile(modulePath('three/addons/libs/' + name)));
  return files;
}

// The development server may expose real files on loopback. Static builds use
// applicationFiles() alone and never contain this catalog or local assets.
async function localExamples(folder, group, route, extensions) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter(entry => entry.isFile() && extensions.test(entry.name))
    .map(entry => entry.name).sort().map(file => {
      const label = file.replace(/(?:\.world\.zip|\.object\.zip|\.compressed\.ply|\.[^.]+)$/i, '');
      const url = './' + route + '/' + encodeURIComponent(file);
      return { path: resolve(folder, file), item: { group, file, labelZh: label, labelEn: label, url } };
    });
}

export async function serve(port = 5173, { review } = {}) {
  const files = await applicationFiles();
  const handleReview = review && (await import('./review.mjs')).reviewHandler(review);
  if (handleReview) files.set('/index.html', files.get('/index.html').toString().replace('</head>',
    '<meta name="walker-review" content="enabled"></head>'));
  const [worlds, scenes, objects] = await Promise.all([
    localExamples(resolve(dir, '../worlds'), 'scene', 'local-worlds', /\.world\.zip$/i),
    localExamples(resolve(dir, '../local-only/examples/scenes'), 'scene', 'local-scenes', /\.(?:spz|ply|splat|ksplat|sog|world\.zip)$/i),
    localExamples(resolve(dir, '../local-only/examples/objects'), 'object', 'local-objects', /\.(?:spz|ply|splat|ksplat|sog|object\.zip)$/i),
  ]);
  const examples = [...worlds, ...scenes, ...objects];
  const catalog = examples.map(example => example.item);
  const bundles = new Map(examples.map(({ path, item }) => [item.url.slice(1), path]));
  const json = JSON.stringify(catalog).replaceAll('<', '\\u003c');
  files.set('/index.html', files.get('/index.html').toString().replace('</head>',
    () => '<script type="application/json" id="exampleCatalog">' + json + '</script></head>'));
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    const path = reqUrl.pathname;
    if (path === '/walk') {
      res.writeHead(302, { Location: '/walk/' + reqUrl.search }).end();
      return;
    }
    if (handleReview && path.startsWith('/review/')) return handleReview(path, req, res);
    const resolvedPath = path === '/' ? '/index.html' : path === '/walk/' ? '/walk/index.html' : path;
    let bytes = files.get(resolvedPath);
    if (bundles.has(path)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
      }
      try {
        const localFile = bundles.get(path);
        const { size } = await stat(localFile);
        res.setHeader('Content-Type', /\.zip$/i.test(path) ? 'application/zip' : 'application/octet-stream');
        res.setHeader('Content-Length', size);
        if (req.method === 'HEAD') res.end();
        else {
          const stream = createReadStream(localFile);
          stream.once('error', error => res.destroy(error));
          res.once('close', () => stream.destroy());
          stream.pipe(res);
        }
        return;
      } catch {
        bytes = undefined;
      }
    }
    // Tests may also open an individual Three.js addon. The repository itself is never a static root.
    if (!bytes && /^\/addons\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(path)) {
      try {
        bytes = await readFile(modulePath('three/addons/' + path.slice(8)));
      } catch {
        /* Return 404 for unknown addons. */
      }
    }
    if (!bytes) {
      res.writeHead(404);
      res.end();
      return;
    }
    const mime = { html: 'text/html; charset=utf-8', css: 'text/css', zip: 'application/zip', wasm: 'application/wasm' };
    res.setHeader('Content-Type', mime[resolvedPath.split('.').at(-1)] || 'text/javascript');
    res.end(bytes);
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--build')) {
    const destination = resolve(dir, '../dist');
    for (const [path, bytes] of await applicationFiles()) {
      const target = resolve(destination, path.slice(1));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    console.log('SplatForge static site  ' + destination);
  } else {
    const at = process.argv.indexOf('--port');
    const server = await serve(Number(at >= 0 ? process.argv[at + 1] : process.env.PORT || 5173));
    console.log('SplatForge  http://127.0.0.1:' + server.address().port);
  }
}
