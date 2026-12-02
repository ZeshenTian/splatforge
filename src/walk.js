import { t, setLanguage } from './locale.js';
import * as T from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { disposeWorld, loadWorld } from './world.js';
import { createPlayerController } from './walking.js';
import {
  BUILTIN_SHOWCASE_SCENES,
  DEFAULT_BUCKET_BASE,
  isInAppWebView,
  resolveShowcaseTarget,
  validateBundleUrl,
} from './walk-url.js';

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const urlParams = new URLSearchParams(location.search);
const coarsePointer = matchMedia('(pointer: coarse)').matches;

const qualityModes = ['auto', 'smooth', 'sharp'];
let qualityMode = coarsePointer ? 'auto' : 'sharp';
try {
  const requested = urlParams.get('quality');
  const saved = localStorage.getItem('splatforge-walk-quality');
  if (qualityModes.includes(requested)) qualityMode = requested;
  else if (qualityModes.includes(saved)) qualityMode = saved;
} catch {}

// Default showcase language is English unless ?lang=zh or user previously toggled to zh.
let walkEn = true;
try {
  const langParam = urlParams.get('lang');
  const savedLang = localStorage.getItem('splatforge-walk-lang');
  if (langParam === 'zh') walkEn = false;
  else if (langParam === 'en') walkEn = true;
  else if (savedLang === 'zh') walkEn = false;
} catch {}
setLanguage(walkEn);

const renderer = new T.WebGLRenderer({
  canvas,
  antialias: false,
  powerPreference: 'high-performance',
});
renderer.shadowMap.enabled = false;
renderer.shadowMap.autoUpdate = false;
renderer.toneMapping = T.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.02;
renderer.outputColorSpace = T.SRGBColorSpace;
renderer.autoClear = false;

const camera = new T.PerspectiveCamera(70, 1, 0.045, 2500);
const base = new T.Scene();
const overlay = new T.Scene();
const masks = new T.Scene();
base.background = new T.Color('#10141b');

const pmrem = new T.PMREMGenerator(renderer);
const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
base.environment = envRT.texture;
overlay.environment = envRT.texture;
base.environmentIntensity = 0.44;
overlay.environmentIntensity = 0.44;
pmrem.dispose();

overlay.add(new T.HemisphereLight(0xedf4ff, 0xc4b197, 0.78));
const fill = new T.DirectionalLight(0xfff0d6, 1.8);
fill.position.set(-8, 12, 6);
overlay.add(fill);

const depthMaterial = new T.MeshBasicMaterial({
  colorWrite: false,
  depthWrite: true,
  side: T.DoubleSide,
  polygonOffset: true,
  polygonOffsetFactor: 1,
});

// Subtle ground tap ring confirming click/tap-to-walk destination.
const targetRingGeo = new T.RingGeometry(0.12, 0.185, 32);
targetRingGeo.rotateX(-Math.PI / 2);
const targetRingMat = new T.MeshBasicMaterial({
  color: 0x6ee7b7,
  transparent: true,
  opacity: 0.85,
  side: T.DoubleSide,
  depthWrite: false,
});
const targetRing = new T.Mesh(targetRingGeo, targetRingMat);
targetRing.visible = false;
overlay.add(targetRing);

let targetMeta = null;
let sceneCatalog = Object.values(BUILTIN_SHOWCASE_SCENES).map((entry) => ({ ...entry }));
let loadTicket = 0;
let activeAbort = null;
let world = null;
let walker = null;
let spark = null;
let pendingWorldFrame = null;
let renderUntil = 0;
let motionEnd = -Infinity;
let splatsDirty = false;
let settledView = false;
let finalSharpFrames = 0;
let renderedFrames = 0;
let skippedFrames = 0;
let messageText = '';
let messageTone = 'info';
let messageTimer;
let hintDismissed = false;
const frameTimes = [];

function requestRender(ms = 140) {
  settledView = false;
  renderUntil = Math.max(renderUntil, performance.now() + ms);
}

function markMotion() {
  motionEnd = performance.now() + 420;
  requestRender(120);
  dismissGestureHint();
}

function dismissGestureHint() {
  if (hintDismissed) return;
  hintDismissed = true;
  const el = $('gestureHint');
  el.classList.add('is-faded');
  setTimeout(() => { el.hidden = true; }, 380);
}

function tell(text, tone = 'info') {
  clearTimeout(messageTimer);
  messageText = text;
  messageTone = tone;
  const el = $('message');
  el.dataset.tone = tone;
  el.textContent = t(text);
  if (text) messageTimer = setTimeout(() => tell(''), 3200);
}

function qualityLabel(mode) {
  if (mode === 'smooth') return t('画质：流畅');
  if (mode === 'sharp') return t('画质：高清');
  return t('画质：自动');
}

function renderSceneGrid() {
  const grid = $('sceneGrid');
  if (!grid) return;
  const en = document.documentElement.lang === 'en';
  grid.replaceChildren();
  for (const item of sceneCatalog) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scene-card';
    btn.dataset.slug = item.slug;
    btn.setAttribute('aria-current', String(targetMeta?.slug === item.slug));
    if (item.poster) {
      const img = document.createElement('img');
      img.className = 'scene-card-thumb';
      img.src = item.poster;
      img.alt = en ? item.titleEn : item.titleZh;
      img.loading = 'lazy';
      img.decoding = 'async';
      btn.append(img);
    }
    const meta = document.createElement('span');
    meta.className = 'scene-card-meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'scene-card-name';
    nameEl.textContent = en ? item.titleEn : item.titleZh;
    const tagEl = document.createElement('span');
    tagEl.className = 'scene-card-tag';
    tagEl.textContent = en ? (item.tagEn || '3DGS Space') : (item.tagZh || '3DGS 空间');
    meta.append(nameEl, tagEl);
    btn.append(meta);
    btn.onclick = () => {
      try { $('sceneSwitcher').hidePopover(); } catch {}
      if (targetMeta?.slug === item.slug && world) return;
      switchScene(item);
    };
    grid.append(btn);
  }
  const countEl = $('sceneCount');
  if (countEl) {
    const activeIdx = sceneCatalog.findIndex((item) => item.slug === targetMeta?.slug);
    countEl.textContent = activeIdx >= 0
      ? `${activeIdx + 1}/${sceneCatalog.length}`
      : String(sceneCatalog.length);
  }
  const headingEl = document.querySelector('.switcher-heading');
  if (headingEl) {
    headingEl.textContent = en
      ? `Explore ${sceneCatalog.length} Walkable Spaces`
      : `切换 ${sceneCatalog.length} 套可走实景空间`;
  }
}

function updateTitles() {
  if (!targetMeta) return;
  const en = document.documentElement.lang === 'en';
  const name = en ? targetMeta.titleEn : targetMeta.titleZh;
  const isMulti = !targetMeta.solo && sceneCatalog.length > 1;
  $('sceneTitle').textContent = name;
  const tagEl = $('loadTag');
  const subtitleEl = $('loadSubtitle');
  if (isMulti) {
    if (tagEl) {
      tagEl.textContent = en
        ? `Interactive 3D Preview · ${sceneCatalog.length} Spaces`
        : `3D 实景在线预览 · 共 ${sceneCatalog.length} 套场景`;
    }
    $('loadTitle').textContent = en ? 'SplatForge 3D Pack Preview' : 'SplatForge 场景包在线预览';
    if (subtitleEl) {
      subtitleEl.hidden = false;
      subtitleEl.textContent = en
        ? `Now entering: ${name} · Switch spaces anytime`
        : `正在进入：${name} · 进入后可随时切换`;
    }
    document.title = en ? `SplatForge 3D Preview · ${name}` : `SplatForge 在线预览 · ${name}`;
  } else {
    if (tagEl) tagEl.textContent = en ? 'Interactive 3D Preview' : '3D 实景在线预览';
    $('loadTitle').textContent = name;
    if (subtitleEl) subtitleEl.hidden = true;
    document.title = en ? `${name} · 3D Preview` : `${name} · 3D 实景预览`;
  }
  $('qualityBtn').textContent = qualityLabel(qualityMode);
  if (!coarsePointer && !document.body.classList.contains('has-touch')) {
    $('gestureHint').textContent = t('WASD 行走 · 拖动环视 · 点击地面自动前往');
  }
  renderSceneGrid();
}

function setQuality(mode) {
  if (!qualityModes.includes(mode)) return;
  qualityMode = mode;
  try { localStorage.setItem('splatforge-walk-quality', mode); } catch {}
  $('qualityBtn').textContent = qualityLabel(mode);
  requestRender(250);
}

$('qualityBtn').onclick = () => {
  const next = qualityModes[(qualityModes.indexOf(qualityMode) + 1) % qualityModes.length];
  setQuality(next);
};

$('language').onclick = () => {
  walkEn = !walkEn;
  try { localStorage.setItem('splatforge-walk-lang', walkEn ? 'en' : 'zh'); } catch {}
  setLanguage(walkEn);
  updateTitles();
  if (messageText) {
    $('message').textContent = t(messageText);
    $('message').dataset.tone = messageTone;
  }
};

$('resetSpawn').onclick = () => {
  if (!walker) return;
  walker.resetToSpawn();
  targetRing.visible = false;
  markMotion();
  tell('已回到起点', 'info');
};

// Detect WeChat / QQ / Xiaohongshu / Xianyu / Douyin In-App WebView
if (isInAppWebView(navigator.userAgent) || urlParams.get('webview') === '1') {
  $('webviewBanner').hidden = false;
  document.body.classList.add('has-webview-banner');
}
$('dismissWebview').onclick = () => {
  $('webviewBanner').hidden = true;
  document.body.classList.remove('has-webview-banner');
};

// Virtual Thumbstick (independent pointerId so left thumb walks while right thumb looks around)
const joystickZone = $('joystickZone');
const joystickBase = $('joystickBase');
const joystickKnob = $('joystickKnob');
let stickPointerId = null;

function updateStick(clientX, clientY) {
  const rect = joystickBase.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const maxRadius = rect.width * 0.36;
  let dx = clientX - cx;
  let dy = clientY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist > maxRadius) {
    dx = (dx / dist) * maxRadius;
    dy = (dy / dist) * maxRadius;
  }
  joystickKnob.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
  const normForward = -dy / maxRadius;
  const normStrafe = dx / maxRadius;
  walker?.setMoveInput(normForward, normStrafe, false);
  markMotion();
}

function resetStick() {
  stickPointerId = null;
  joystickKnob.style.transform = 'translate3d(0, 0, 0)';
  walker?.setMoveInput(0, 0, false);
  requestRender(200);
}

joystickZone.addEventListener('pointerdown', (e) => {
  if (stickPointerId !== null) return;
  document.body.classList.add('has-touch');
  stickPointerId = e.pointerId;
  try { joystickZone.setPointerCapture(e.pointerId); } catch {}
  updateStick(e.clientX, e.clientY);
  e.stopPropagation();
});

joystickZone.addEventListener('pointermove', (e) => {
  if (e.pointerId !== stickPointerId) return;
  updateStick(e.clientX, e.clientY);
  e.stopPropagation();
});

joystickZone.addEventListener('pointerup', (e) => {
  if (e.pointerId === stickPointerId) resetStick();
});

joystickZone.addEventListener('pointercancel', (e) => {
  if (e.pointerId === stickPointerId) resetStick();
});

window.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') document.body.classList.add('has-touch');
}, { passive: true });

function setProgressUI({ stage, fraction = null, bytesLoaded = 0, bytesTotal = 0, error = false }) {
  const stageEl = $('loadStage');
  const progressEl = $('loadProgress');
  const bytesEl = $('loadBytes');
  stageEl.textContent = stage;
  $('errorActions').hidden = !error;
  progressEl.hidden = error;
  if (error) {
    bytesEl.textContent = '';
    return;
  }
  if (fraction === null || !Number.isFinite(fraction)) {
    progressEl.removeAttribute('value');
  } else {
    progressEl.value = Math.max(0, Math.min(1, fraction));
  }
  if (bytesTotal > 0) {
    const mbDone = (bytesLoaded / 1048576).toFixed(1);
    const mbAll = (bytesTotal / 1048576).toFixed(1);
    const pct = Math.min(100, Math.round((bytesLoaded / bytesTotal) * 100));
    bytesEl.textContent = `${mbDone} / ${mbAll} MB · ${pct}%`;
  } else if (bytesLoaded > 0) {
    bytesEl.textContent = `${(bytesLoaded / 1048576).toFixed(1)} MB`;
  } else {
    bytesEl.textContent = '';
  }
}

async function fetchBundleWithProgress(url, fallbackBytes = 0, signal) {
  const response = await fetch(url, { mode: 'cors', signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get('content-length') || 0) || fallbackBytes;
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    setProgressUI({ stage: t('正在下载 3D 空间…'), fraction: 0.82, bytesLoaded: buf.byteLength, bytesTotal: buf.byteLength });
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  let Allocated = contentLength > 0 ? new Uint8Array(contentLength) : null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (Allocated && loaded + value.byteLength <= Allocated.byteLength) {
      Allocated.set(value, loaded);
    } else {
      if (Allocated) {
        chunks.push(Allocated.subarray(0, loaded));
        Allocated = null;
      }
      chunks.push(value);
    }
    loaded += value.byteLength;
    const downloadFraction = contentLength > 0 ? Math.min(0.82, (loaded / contentLength) * 0.82) : null;
    setProgressUI({
      stage: t('正在下载 3D 空间…'),
      fraction: downloadFraction,
      bytesLoaded: loaded,
      bytesTotal: contentLength,
    });
  }

  if (Allocated) return loaded === Allocated.byteLength ? Allocated : Allocated.subarray(0, loaded);
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function buildDepthMasks(currentWorld) {
  masks.clear();
  currentWorld.colliders.updateWorldMatrix(true, true);
  for (const mesh of currentWorld.colliders.children) {
    if (mesh.userData.safeZoneWall) continue;
    const mask = new T.Mesh(mesh.geometry, depthMaterial);
    mask.applyMatrix4(mesh.matrixWorld);
    masks.add(mask);
  }
}

function waitForFirstSplatFrame(targetWorld) {
  return new Promise((resolve) => {
    const request = {
      world: targetWorld,
      finish(ok) {
        clearTimeout(timer);
        if (pendingWorldFrame === request) pendingWorldFrame = null;
        resolve(ok);
      },
    };
    const timer = setTimeout(() => request.finish(false), 12000);
    pendingWorldFrame = request;
    requestRender(600);
  });
}

async function hydrateCatalogAndMeta(meta) {
  if (!meta.catalogUrl || meta.solo) return meta;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(meta.catalogUrl, { signal: controller.signal, mode: 'cors' });
    clearTimeout(timer);
    if (!res.ok) return meta;
    const data = await res.json();
    const worlds = data?.worlds;
    if (worlds && typeof worlds === 'object') {
      const merged = new Map(sceneCatalog.map((item) => [item.slug, { ...item }]));
      for (const [slug, item] of Object.entries(worlds)) {
        if (!item?.url) continue;
        const prev = merged.get(slug) || {};
        merged.set(slug, {
          ...prev,
          slug,
          url: validateBundleUrl(item.url, location.origin),
          poster: item.poster ? validateBundleUrl(item.poster, location.origin) : prev.poster || null,
          titleZh: item.titleZh || prev.titleZh || slug,
          titleEn: item.titleEn || prev.titleEn || slug,
          tagZh: item.tagZh || prev.tagZh || '3DGS 空间',
          tagEn: item.tagEn || prev.tagEn || '3DGS Space',
          bytes: Number(item.bytes) || prev.bytes || 0,
        });
      }
      sceneCatalog = Array.from(merged.values());
      renderSceneGrid();
      const matched = meta.slug ? merged.get(meta.slug) : null;
      if (matched) {
        return {
          ...meta,
          url: matched.url,
          poster: matched.poster || meta.poster,
          titleZh: urlParams.get('title')?.trim() || matched.titleZh,
          titleEn: urlParams.get('title')?.trim() || matched.titleEn,
          expectedBytes: matched.bytes || meta.expectedBytes,
        };
      }
    }
    return meta;
  } catch {
    return meta;
  }
}

function showPoster(posterUrl) {
  const el = $('loadPoster');
  if (!posterUrl) {
    el.classList.remove('is-loaded');
    el.style.backgroundImage = '';
    return;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    el.style.backgroundImage = `url("${posterUrl.replaceAll('"', '%22')}")`;
    el.classList.add('is-loaded');
  };
  img.src = posterUrl;
}

function switchScene(item) {
  const nextUrl = new URL(location.href);
  nextUrl.searchParams.delete('src');
  nextUrl.searchParams.delete('w');
  nextUrl.searchParams.delete('title');
  nextUrl.searchParams.delete('poster');
  nextUrl.searchParams.set('scene', item.slug);
  try { history.replaceState(null, '', nextUrl.toString()); } catch {}
  openShowcase({
    slug: item.slug,
    solo: false,
    url: item.url,
    poster: item.poster || null,
    titleZh: item.titleZh,
    titleEn: item.titleEn,
    expectedBytes: item.bytes || 0,
    catalogUrl: `${DEFAULT_BUCKET_BASE}/worlds.json`,
  });
}

async function openShowcase(explicitMeta = null) {
  const ticket = ++loadTicket;
  activeAbort?.abort();
  const abortController = new AbortController();
  activeAbort = abortController;

  const overlayEl = $('loadOverlay');
  overlayEl.hidden = false;
  overlayEl.style.opacity = '1';
  document.body.classList.remove('is-ready');
  $('resetSpawn').disabled = true;
  targetRing.visible = false;

  try {
    targetMeta = explicitMeta || resolveShowcaseTarget(location.search, location.origin);
    document.body.classList.toggle('is-solo', Boolean(targetMeta.solo));
    $('sceneTrigger').disabled = Boolean(targetMeta.solo);
    setLanguage(walkEn);
    updateTitles();
    showPoster(targetMeta.poster);

    // Release previous world memory before downloading the next ~28 MB bundle on mobile.
    if (walker) {
      walker.dispose();
      walker = null;
    }
    if (world) {
      for (const group of [world.root, world.colliders, world.props]) group.removeFromParent();
      disposeWorld(world);
      world = null;
      masks.clear();
    }

    setProgressUI({ stage: t('正在连接静态存储…'), fraction: 0.02 });
    if (!targetMeta.expectedBytes && targetMeta.catalogUrl) {
      targetMeta = await hydrateCatalogAndMeta(targetMeta);
      if (ticket !== loadTicket) return;
      updateTitles();
      showPoster(targetMeta.poster);
    } else if (targetMeta.catalogUrl && !targetMeta.solo) {
      hydrateCatalogAndMeta(targetMeta);
    }

    const zipBytes = await fetchBundleWithProgress(targetMeta.url, targetMeta.expectedBytes, abortController.signal);
    if (ticket !== loadTicket) return;
    setProgressUI({ stage: t('正在解析点云与物理碰撞…'), fraction: 0.88, bytesLoaded: zipBytes.byteLength, bytesTotal: zipBytes.byteLength });

    if (!spark) {
      const { SparkRenderer } = await import('@sparkjsdev/spark');
      spark = new SparkRenderer({
        renderer,
        enableLod: true,
        preUpdate: true,
        onDirty: () => { splatsDirty = true; },
      });
      base.add(spark);
    }

    const nextWorld = await loadWorld(zipBytes, renderer, {
      lod: true,
      raycastable: false,
      measure: false,
    });
    if (ticket !== loadTicket) {
      disposeWorld(nextWorld);
      return;
    }
    if (!nextWorld.bundled || !nextWorld.colliders.children.some((m) => m.userData.role === 'floor')) {
      disposeWorld(nextWorld);
      throw new Error('该世界包缺少可行走地面碰撞体');
    }

    world = nextWorld;
    world.transform.updateMatrix();
    for (const group of [world.root, world.props, world.colliders]) {
      group.position.copy(world.transform.position);
      group.quaternion.copy(world.transform.quaternion);
      group.scale.copy(world.transform.scale);
      group.updateMatrixWorld(true);
    }
    for (const mesh of world.colliders.children) mesh.visible = false;
    base.add(world.root);
    overlay.add(world.colliders, world.props);
    buildDepthMasks(world);

    setProgressUI({ stage: t('正在进入出生点…'), fraction: 0.95, bytesLoaded: zipBytes.byteLength, bytesTotal: zipBytes.byteLength });
    walker = await createPlayerController({
      world,
      scene: overlay,
      camera,
      canvas,
      notice: tell,
      onTarget(point, active) {
        if (active && point) {
          targetRing.position.set(point.x, point.y + 0.025, point.z);
          targetRing.visible = true;
        } else {
          targetRing.visible = false;
        }
        requestRender(220);
      },
    });
    if (ticket !== loadTicket) return;

    await waitForFirstSplatFrame(world);
    if (ticket !== loadTicket) return;
    setProgressUI({ stage: t('正在进入出生点…'), fraction: 1, bytesLoaded: zipBytes.byteLength, bytesTotal: zipBytes.byteLength });

    overlayEl.style.opacity = '0';
    setTimeout(() => { if (ticket === loadTicket) overlayEl.hidden = true; }, 280);
    document.body.classList.add('is-ready');
    $('resetSpawn').disabled = false;
    $('gestureHint').hidden = false;
    setTimeout(dismissGestureHint, 6500);
    requestRender(400);
  } catch (error) {
    if (ticket !== loadTicket || error?.name === 'AbortError') return;
    console.error(error);
    setProgressUI({
      stage: `${t('空间加载失败，请检查网络或用系统浏览器重试')} (${error.message || 'Error'})`,
      error: true,
    });
  }
}

$('retryBtn').onclick = () => openShowcase(targetMeta);

function resizeViewport() {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

let viewportResized = true;
new ResizeObserver(() => {
  viewportResized = true;
  requestRender();
}).observe(canvas);

canvas.addEventListener('pointerdown', () => requestRender(120), { passive: true });
canvas.addEventListener('pointermove', (e) => {
  if (e.buttons || e.pointerType === 'touch') markMotion();
}, { passive: true });
canvas.addEventListener('pointerup', () => requestRender(160), { passive: true });

function desiredPixelRatio(coasting) {
  const cap = coarsePointer ? 1.75 : 2;
  if (qualityMode === 'smooth') return 1;
  if (qualityMode === 'auto') {
    return coasting ? Math.min(devicePixelRatio, coarsePointer ? 1.15 : 1.25) : Math.min(devicePixelRatio, cap);
  }
  return Math.min(devicePixelRatio, 2);
}

function renderFrame() {
  renderedFrames++;
  const now = performance.now();
  frameTimes.push(now);
  while (frameTimes[0] < now - 2000) frameTimes.shift();

  renderer.clear();
  renderer.render(base, camera);

  if (pendingWorldFrame && pendingWorldFrame.world === world && spark?.geometry.instanceCount > 0 &&
      spark.display.mapping.some(({ node, count }) => node === world.visual && count > 0)) {
    pendingWorldFrame.finish(true);
  }

  const needsDepthComposite = Boolean(world?.props.children.length || (walker && walker.root.visible));
  if (needsDepthComposite) {
    renderer.clearDepth();
    renderer.render(masks, camera);
    renderer.render(overlay, camera);
  } else if (targetRing.visible) {
    renderer.render(overlay, camera);
  }
}

let lastTime = performance.now();
renderer.setAnimationLoop((timestamp) => {
  const dt = Math.max(0, (timestamp - lastTime) / 1000);
  lastTime = timestamp;
  const now = performance.now();
  const moving = Boolean(walker?.isMoving);
  if (moving) markMotion();
  const coasting = now < motionEnd;
  const pixelRatio = desiredPixelRatio(coasting);
  const resize = renderer.getPixelRatio() !== pixelRatio;
  const sortNeedsDraw = splatsDirty && !settledView;

  if (!viewportResized && !resize && !sortNeedsDraw && !finalSharpFrames && !coasting && !pendingWorldFrame && !moving && now > renderUntil) {
    skippedFrames++;
    return;
  }

  if (viewportResized) {
    resizeViewport();
    viewportResized = false;
  }

  if (spark) {
    const interactive = qualityMode === 'auto' && coasting && now < motionEnd - 180;
    const cssPixels = (canvas.width * canvas.height) / (renderer.getPixelRatio() ** 2 || 1);
    const mobileCap = coarsePointer ? 240000 : 320000;
    const baseBudget = Math.min(mobileCap, Math.max(110000, Math.round(cssPixels * 0.34)));
    if (qualityMode === 'smooth') {
      spark.lodSplatCount = Math.min(260000, baseBudget);
      spark.lodRenderScale = 1;
    } else if (qualityMode === 'auto') {
      spark.lodSplatCount = baseBudget * (interactive ? 1 : 2);
      spark.lodRenderScale = interactive ? 1 : pixelRatio / Math.min(devicePixelRatio, 2);
    } else {
      spark.lodSplatCount = coarsePointer ? 750000 : undefined;
      spark.lodRenderScale = 1;
    }
  }

  if (resize) {
    finalSharpFrames = qualityMode === 'auto' && !coasting && world && !pendingWorldFrame ? 2 : 0;
    renderer.setPixelRatio(pixelRatio);
    if (spark) renderer.getDrawingBufferSize(spark.renderSize);
  }

  splatsDirty = false;
  if (walker && (moving || coasting || now <= renderUntil)) walker.update(dt);
  if (targetRing.visible) {
    targetRingMat.opacity = 0.55 + 0.3 * Math.sin(now * 0.007);
  }
  renderFrame();

  if (finalSharpFrames > 0) {
    if (--finalSharpFrames === 0) settledView = true;
  }
});

export const showcase = {
  camera,
  canvas,
  setQuality,
  requestRender,
  switchScene,
  get scenes() { return sceneCatalog; },
  get target() { return targetMeta; },
  get world() { return world; },
  get character() { return walker; },
  get renderStats() {
    const since = performance.now() - 2000;
    return {
      renderedFrames,
      skippedFrames,
      activeSplats: spark?.activeSplats ?? 0,
      lodBudget: spark?.lodSplatCount ?? null,
      pixelRatio: renderer.getPixelRatio(),
      recentFrames: frameTimes.filter((time) => time >= since).length,
      qualityMode,
    };
  },
};

await openShowcase();
