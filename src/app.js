import { t, refreshLanguage, switchLanguage } from './locale.js';
import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { addProp, disposeWorld, exportColliderAssets, exportWorld, loadWorld as decode } from './world.js';
import { boxBoundary, collisionMesh, levelingMatrix, pickSurfaceHit, pivotTransformMatrix, scaleFactorFromMeasurement } from './geometry.js';
import { classifyScanKind } from './object-prep.js';
import { exportObject, prepareObject } from './object-export.js';
import { createObjectStudio } from './object-studio.js';
import { bindObjectControls } from './object-controls.js';
import { WorldInputError, isObjectBundleName, readObjectBundle } from './files.js';
import { bindSceneScale, floorAtFeet } from './scene-scale.js';
import { bindSafeZone } from './scene-safezone.js';
import { galleryBundle, scanFile } from './examples.js';
import { createPlayerController, createWalkingPhysics } from './walking.js';
import { chooseSceneEntryView, estimateSceneUp, estimateGroundPlane } from './scene-leveling.js';
import { buildAutoColliders } from './auto-collider.js';
import { disposeModelAssets } from './shared/dispose-model-assets.js';

const $ = (id) => document.getElementById(id);
const canvas = $('canvas'),
  renderer = new T.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
const qualityModes = ['sharp', 'auto', 'smooth'];
let qualityMode = 'sharp', renderUntil = 0, renderedFrames = 0, skippedFrames = 0;
let motionEnd = -Infinity, sharpenFrames = 0, splatsDirty = false;
let settledView = false, finalSharpFrames = 0;
const frameTimes = [];
try {
  const saved = localStorage.getItem('walker-quality');
  if (qualityModes.includes(saved)) qualityMode = saved;
} catch {}
renderer.setPixelRatio(Math.min(devicePixelRatio, qualityMode === 'smooth' ? 1 : 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.type = T.PCFSoftShadowMap;
renderer.toneMapping = T.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.02;
renderer.outputColorSpace = T.SRGBColorSpace;
renderer.autoClear = false;
const camera = new T.PerspectiveCamera(45, 1, 0.025, 5000);
let orbit = createOrbit();
const base = new T.Scene(),
  overlay = new T.Scene(),
  masks = new T.Scene();
base.background = new T.Color('#ffffff');

// Soft daylight for the traveler and placed props.
const pmrem = new T.PMREMGenerator(renderer);
const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
base.environment = envRT.texture;
overlay.environment = envRT.texture;
base.environmentIntensity = 0.44;
overlay.environmentIntensity = 0.44;
pmrem.dispose();

const grid = new T.GridHelper(42, 42, '#d5dce4', '#edf0f5');
grid.position.y = -0.19;
grid.visible = false;
base.add(grid);

function requestRender(ms = 140) {
  settledView = false;
  renderUntil = Math.max(renderUntil, performance.now() + ms);
}

function createOrbit() {
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.addEventListener('change', () => requestRender(100));
  return controls;
}

function illuminate(scene, withShadow) {
  scene.add(new T.HemisphereLight(0xedf4ff, 0xc4b197, 0.78));
  const sun = new T.DirectionalLight(0xfff0d6, 2.75);
  sun.castShadow = withShadow;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.016;
  sun.shadow.bias = -0.0003;
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, near: 0.1, far: 65 });
  scene.add(sun, sun.target);
  const fill = new T.DirectionalLight(0xd7e6ff, 0.42);
  fill.position.set(10, 7, -9);
  scene.add(fill);
  return sun;
}
illuminate(base, false);
const sun = illuminate(overlay, true);
const gizmo = new TransformControls(camera, canvas);
gizmo.setSize(0.78);
overlay.add(gizmo.getHelper());
gizmo.addEventListener('dragging-changed', (e) => {
  orbit.enabled = !e.value && !walker;
  requestRender(500);
});
gizmo.addEventListener('change', () => requestRender(500));
gizmo.addEventListener('objectChange', () => {
  syncAxes();
  if (world) world.spawn = undefined;
});
const depth = new T.MeshBasicMaterial({
  colorWrite: false,
  depthWrite: true,
  side: T.DoubleSide,
  polygonOffset: true,
  polygonOffsetFactor: 1,
});
const receiver = new T.ShadowMaterial({
  color: 0x283831,
  opacity: 0.31,
  side: T.DoubleSide,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -1,
});
const shadows = new T.Group();
overlay.add(shadows);
const markers = new T.Group();
overlay.add(markers);
const syncSceneScale = bindSceneScale({ overlay, camera, setScale, requestRender });
const refreshSafeZone = bindSafeZone(overlay, () => {
  if (world.spawn && world.safeBounds) {
    const {minX,maxX,minZ,maxZ} = world.safeBounds;
    if (world.spawn.x < minX || world.spawn.x > maxX || world.spawn.z < minZ || world.spawn.z > maxZ) world.spawn = undefined;
  }
  select(null);
});

let world,
  walker,
  spark,
  selected,
  operation = 0,
  busy = false,
  picking = false,
  tool = 'translate';
let points = [],
  showColliders = false,
  rulerPoints = [],
  measuring = false,
  walkAfterLevel = false,
  cameraMode = 'auto',
  useScanUp = false,
  example = null;
let message = '',
  messageTone = 'info',
  messageTimer;
let pendingWorldFrame, studio, objectSettings, currentInput;
let reviewSession;
const urlParams = new URLSearchParams(location.search);
const prepKeys = new Set();
const prepArrows = { ArrowUp: 'KeyW', ArrowDown: 'KeyS', ArrowLeft: 'KeyA', ArrowRight: 'KeyD' };
const prepBindings = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyQ', 'ShiftLeft', 'ShiftRight']);

refreshLanguage();
$('qualityOverride').value = qualityMode;
function setQuality(mode) {
  if (!qualityModes.includes(mode)) throw new TypeError('Invalid SplatForge quality');
  qualityMode = mode;
  $('qualityOverride').value = mode;
  try { localStorage.setItem('walker-quality', mode); } catch {}
  requestRender();
}
$('qualityOverride').onchange = event => setQuality(event.target.value);

const tell = (text, tone = 'info') => {
  clearTimeout(messageTimer);
  message = text;
  messageTone = tone;
  const el = $('message');
  el.dataset.tone = tone;
  el.textContent = t(text);
  if (text && !picking && !measuring) messageTimer = setTimeout(() => tell(''), 3500);
};

function updateStatus() {
  const badge = $('statusBadge');
  if (studio) {
    badge.textContent = document.documentElement.lang === 'en' ? 'Object' : '单个物体';
    badge.dataset.tone = 'ok';
    return;
  }
  if (!world) {
    badge.textContent = '';
    badge.dataset.tone = 'neutral';
    return;
  }
  if (walker) {
    const flying = $('ghost').getAttribute('aria-pressed') === 'true';
    badge.textContent = t(flying ? '自由飞行' : '漫游中');
    badge.dataset.tone = 'active';
    return;
  }
  if (picking || measuring) {
    badge.textContent = t(picking ? '三点校平中' : '两点定尺中');
    badge.dataset.tone = 'warn';
    return;
  }
  const hasFloor = world.colliders.children.some((mesh) => mesh.userData.role === 'floor');
  if (hasFloor) {
    badge.textContent = t('可漫游');
    badge.dataset.tone = 'ok';
  } else {
    badge.textContent = t('待校准地面');
    badge.dataset.tone = 'warn';
  }
}

const bounds = () => (world.coreBounds || world.localBounds).clone().applyMatrix4(world.transform.matrix);

function updateTransform() {
  requestRender();
  world.transform.updateMatrix();
  for (const group of [world.root, world.props, world.colliders]) {
    group.position.copy(world.transform.position);
    group.quaternion.copy(world.transform.quaternion);
    group.scale.copy(world.transform.scale);
    group.updateMatrixWorld(true);
  }
  refreshSafeZone(world);
  syncSceneScale(world, !!walker);
  const box = bounds(),
    center = box.getCenter(new T.Vector3()),
    extent = box.getSize(new T.Vector3()).length();
  sun.position.copy(center).add(new T.Vector3(-8.5, 12.5, 6.5));
  sun.target.position.copy(center);
  const radius = T.MathUtils.clamp(extent * 0.62, 6, 48);
  Object.assign(sun.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, far: radius * 4 + 60 });
  sun.shadow.camera.updateProjectionMatrix();
  $('height').value = Number(world.transform.position.y.toFixed(3));
  $('tilt').value = Number(T.MathUtils.radToDeg(world.transform.rotation.x).toFixed(2));
  $('roll').value = Number(T.MathUtils.radToDeg(world.transform.rotation.z).toFixed(2));
  $('scale').value = Math.log10(world.transform.scale.x);
  $('scaleValue').value = Number(world.transform.scale.x.toPrecision(7));
  syncAxes();
}

function activeCameraMode() {
  return cameraMode === 'auto' ? (world?.entryView || world?.enclosed || world?.panorama ? 'interior' : 'exterior') : cameraMode;
}

function setCameraUp(sign) {
  if (camera.up.y === sign) return;
  camera.up.set(0, sign, 0);
  // OrbitControls caches the camera's up frame at construction.
  orbit.dispose();
  orbit = createOrbit();
}

function updateCameraButton() {
  const interior = activeCameraMode() === 'interior';
  $('cameraMode').dataset.mode = interior ? 'interior' : 'exterior';
  $('cameraMode').textContent = t(interior ? '切换到外部总览' : '切换到室内视角');
}

function frame(mode = cameraMode) {
  if (!world || walker) return;
  requestRender();
  cameraMode = mode;
  const box = bounds(),
    center = box.getCenter(new T.Vector3()),
    size = box.getSize(new T.Vector3());
  const radius = Math.max(size.x, size.z, size.y, 0.1);
  if (mode !== 'exterior' && example !== 'ready' && example !== 'scan' && urlParams.get('autoPrepare') !== '0') {
    const colliders = world.colliders.children;
    world.entryView = chooseSceneEntryView({
      bounds: box, samples: world.surfaceSamples, matrix: world.transform.matrix,
      floorMeshes: colliders.filter(mesh => mesh.userData.role === 'floor'),
      wallMeshes: colliders.filter(mesh => mesh.userData.role === 'wall'),
    });
    if (!world.spawn && world.entryView) world.spawn = world.entryView.spawn.clone();
  }
  const interior = activeCameraMode() === 'interior';
  const sign = interior && useScanUp ? world.previewUp : 1;
  setCameraUp(sign);
  if (interior && world.entryView) {
    camera.position.copy(world.entryView.position);
    orbit.target.copy(world.entryView.target);
  } else if (interior) {
    camera.position.copy(center);
    camera.position.y += sign * 0.15 * size.y;
    if (world.panorama) {
      // Many single-view panoramas were captured around their local origin.
      // Use that eye only if it is near the measured foreground footprint.
      const eye = new T.Vector3().applyMatrix4(world.transform.matrix);
      if (eye.x >= box.min.x && eye.x <= box.max.x && eye.z >= box.min.z && eye.z <= box.max.z &&
          Math.abs(eye.y - center.y) < 0.5 * radius) camera.position.copy(eye);
    }
    const forward = Math.max(0.05, 0.25 * Math.min(size.x, size.z));
    orbit.target.copy(camera.position).add(new T.Vector3(0, -sign * forward * 0.22, -sign * forward));
  } else {
    orbit.target.copy(center);
    const direction = new T.Vector3(0.87, 0.79, 1.12).normalize();
    camera.position.copy(center).addScaledVector(direction, radius * Math.max(1.68, 1.56 / camera.aspect));
  }
  orbit.minDistance = 0.05;
  camera.far = Math.max(500, radius * 20);
  camera.updateProjectionMatrix();
  orbit.update();
  grid.visible = !$('editor').hidden && !interior;
  updateCameraButton();
}

function clearMarkers() {
  requestRender();
  disposeModelAssets(markers);
  markers.clear();
}

function clearRuler() {
  if (measuring) clearMarkers();
  rulerPoints = [];
  measuring = false;
  $('measureScale').setAttribute('aria-pressed', 'false');
  $('rulerBox').hidden = true;
  updateStatus();
}

function clearPoints() {
  if (measuring) clearRuler();
  points = [];
  picking = false;
  clearMarkers();
  $('levelGuide').hidden = true;
  $('three').setAttribute('aria-pressed', 'false');
  updateStatus();
}

function select(obj) {
  requestRender(500);
  selected = obj || null;
  gizmo.detach();
  if (selected && !walker) gizmo.attach(selected);
  const wallSelected = selected?.userData.role === 'wall' && showColliders && !walker;
  $('wallActions').hidden = !wallSelected;
  $('editObject').hidden = !selected;
  $('objects').replaceChildren(new Option(t('选择边界或物件'), ''));
  for (const item of [...world.colliders.children, ...world.props.children])
    if (!item.userData.safeZoneWall) $('objects').add(new Option(world.propFiles.has(item) ? item.name : t(item.name), item.uuid));
  $('objects').value = selected?.uuid || '';
  for (const mesh of world.colliders.children) {
    mesh.visible = !mesh.userData.safeZoneWall && !walker && !$('editor').hidden && (showColliders || mesh === selected);
    if (mesh.userData.role === 'wall') mesh.material.color.setHex(mesh === selected ? 0xd42e58 : 0xf39758);
    mesh.material.opacity = mesh === selected ? 0.52 : 0.15;
  }
  syncAxes();
}

function updateColliderButton() {
  const toggle = $('toggleColliders');
  toggle.setAttribute('aria-pressed', String(showColliders));
  toggle.textContent = t(showColliders ? '隐藏碰撞轮廓' : '显示碰撞轮廓');
}
$('toggleColliders').onclick = () => {
  showColliders = !showColliders;
  updateColliderButton();
  select(selected);
};

function syncAxes() {
  for (const button of document.querySelectorAll('[data-tool]'))
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  if (!selected) return;
  let value = selected[{ translate: 'position', rotate: 'rotation', scale: 'scale' }[tool]];
  if (tool === 'translate') value = selected.getWorldPosition(new T.Vector3());
  for (const axis of ['x', 'y', 'z'])
    $('axis-' + axis).value = Number(
      (tool === 'rotate' ? T.MathUtils.radToDeg(value[axis]) : value[axis]).toFixed(3),
    );
}

function settings(open) {
  requestRender();
  const asObject = document.body.classList.contains('object-mode');
  $('editor').hidden = !open || asObject;
  $('objectEditor').hidden = !open || !asObject;
  studio?.edit(open && asObject, $('manualCrop').open);
  $('tools').setAttribute('aria-controls', asObject ? 'objectEditor' : 'editor');
  $('tools').setAttribute('aria-expanded', String(open));
  grid.visible = open && !asObject && activeCameraMode() !== 'interior';
  if (world && !asObject) { refreshSafeZone(world); syncSceneScale(world, !!walker); select(open ? selected : null); }
}

function setRailOpen(open) {
  const mobile = window.matchMedia('(max-width: 760px)').matches;
  if (mobile) {
    document.body.classList.toggle('rail-open-mobile', open);
  } else {
    document.body.classList.toggle('rail-collapsed', !open);
  }
  $('railCollapse').setAttribute('aria-expanded', String(open));
  $('library').setAttribute('aria-expanded', String(open));
}

$('railCollapse').onclick = () => setRailOpen(false);
$('library').onclick = () => setRailOpen(true);
$('railScrim').onclick = () => setRailOpen(false);
$('tools').onclick = () => {
  if (document.body.classList.contains('object-preview')) $('objectPreview').click();
  else settings($('tools').getAttribute('aria-expanded') !== 'true');
};
$('closeObjectEditor').onclick = () => settings(false);
$('closeEditor').onclick = () => settings(false);
$('manualCrop').ontoggle = () => studio?.edit(!$('objectEditor').hidden, $('manualCrop').open);
$('reframe').onclick = () => studio ? refreshObject({reframe:true}) : frame();
$('cameraMode').onclick = () => frame(activeCameraMode() === 'interior' ? 'exterior' : 'interior');

$('language').onclick = () => {
  switchLanguage();
  if (studio) updateDimensions();
  if (world) {
    $('filename').textContent = currentDisplayName();
    select(selected);
  }
  $('message').textContent = t(message);
  $('message').dataset.tone = messageTone;
  flightUI($('ghost').getAttribute('aria-pressed') === 'true');
  updateViewButton();
  updateCameraButton();
  updateColliderButton();
  if (rulerPoints.length === 2) updateRulerReadout();
  updateStatus();
};

function updateViewButton() {
  $('walkSceneSize').hidden = !walker || walker.firstPerson || $('ghost').getAttribute('aria-pressed') === 'true';
  requestRender();
  $('view').textContent = t(walker?.firstPerson === false ? '切换到第一人称' : '切换到第三人称');
}

function flightUI(flying) {
  $('ghost').setAttribute('aria-pressed', String(flying));
  $('ghost').textContent = t(flying ? '返回步行点' : '幽灵模式');
  $('view').hidden = flying;
  updateViewButton();
  updateStatus();
}

function modeUI(walk) {
  document.body.classList.toggle('is-walking', walk);
  document.body.classList.remove('rail-open-mobile');
  flightUI(false);
  settings(false);
  $('tools').hidden = walk;
  $('reframe').hidden = walk;
  $('walk').hidden = walk;
  $('prepare').hidden = !walk;
  $('walking').hidden = !walk;

  $('prepare').setAttribute('aria-pressed', String(!walk));
  $('walk').setAttribute('aria-pressed', String(walk));
  updateViewButton();
  updateStatus();
}

function leaveWalk() {
  clearRuler();
  if (!walker) return;
  walker.dispose();
  walker = null;
  masks.clear();
  shadows.clear();
  orbit.enabled = true;
  modeUI(false);
  select(null);
  frame();
  tell('');
}

function buildMasks() {
  masks.clear();
  shadows.clear();
  world.colliders.updateWorldMatrix(true, true);
  for (const mesh of world.colliders.children) {
    if (mesh.userData.safeZoneWall) continue;
    const mask = new T.Mesh(mesh.geometry, depth);
    mask.applyMatrix4(mesh.matrixWorld);
    masks.add(mask);
    if (mesh.userData.role === 'floor') {
      const surface = new T.Mesh(mesh.geometry, receiver);
      surface.applyMatrix4(mesh.matrixWorld);
      surface.receiveShadow = true;
      shadows.add(surface);
    }
  }
}

async function enterWalk() {
  if (!world || walker) return;
  prepKeys.clear();
  clearPoints();
  gizmo.detach();
  const activeWorld = world;
  try {
    const player = await createPlayerController({ world, scene: overlay, camera, canvas, notice: tell });
    if (world !== activeWorld || walker) {
      player.dispose();
      return;
    }
    walker = player;
  } catch (error) {
    select(selected);
    throw error;
  }
  if (camera.up.y !== 1) {
    setCameraUp(1);
    walker.update(0);
  }
  buildMasks();
  orbit.enabled = false;
  modeUI(true);
  select(null);
}

function doing(value) {
  busy = value;
  for (const b of document.querySelectorAll('button, select, input')) b.disabled = value;
  $('bakeSceneSpz').disabled = value || !world || world.background.size > 50 * 1024 ** 2;
  $('switchKind').disabled = value || !world || !!reviewSession;
  if (!world) {
    for (const id of ['tools', 'walk', 'reframe', 'save', 'exportCollider', 'copySnippet', 'exportTrigger'])
      if ($(id)) $(id).disabled = true;
  }
  if (reviewSession?.saved) $('saveBack').disabled = true;
}

async function run(fn) {
  if (busy) return;
  doing(true);
  try {
    await fn();
  } catch (e) {
    tell(e.message || '未能载入场景', e instanceof WorldInputError ? 'warn' : 'err');
  } finally {
    doing(false);
  }
}

function waitForWorldFrame(next) {
  return new Promise((resolve) => {
    const request = {
      world: next,
      finish(visible) {
        clearTimeout(timeout);
        if (pendingWorldFrame === request) pendingWorldFrame = undefined;
        resolve(visible);
      },
    };
    const timeout = setTimeout(() => request.finish(false), 12000);
    pendingWorldFrame = request;
  });
}

function updateDimensions() {
  const labels = document.documentElement.lang === 'en' ? ['W','H','D'] : ['宽','高','深'];
  $('objectDimensions').textContent = Array.from(studio.dimensions, (n,i) => labels[i] + ' ' + n.toFixed(2) + ' m').join(' · ');
}
function refreshObject(options) {
  try {
    studio.update(options);
    updateDimensions();
    requestRender();
  } catch (error) { tell(error.message, 'warn'); }
}
function openObjectStudio() {
  setCameraUp(1);
  objectSettings = prepareObject(world, {baked: Boolean(world.objectAsset)});
  studio = createObjectStudio({world, renderer, spark, camera, orbit, settings:objectSettings, requestRender});
  bindObjectControls(objectSettings, {
    update:refreshObject,
    preview(value) { settings(!value); },
    outline(value) { studio.outline(value); requestRender(); },
  });
  updateDimensions();
}

export async function loadWorld(files, exampleId = null, walkOnLoad = true, override) {
  const ticket = ++operation;
  pendingWorldFrame?.finish(false);
  prepKeys.clear();
  clearRuler();
  tell('');
  const file = files instanceof Blob ? files : Array.from(files)[0];
  const single = files instanceof Blob || files.length === 1;
  const asset = single && isObjectBundleName(file?.name) ? await readObjectBundle(file) : null;
  const input = asset ? new File([asset.spzBytes], asset.manifest.splat) : files;
  const explicit = override || urlParams.get('mode');
  let next = await decode(input, renderer, asset || explicit === 'object' ? {lod:false} : {});
  const recommended = !next.bundled && classifyScanKind(next.surfaceSamples, {
    enclosed:next.enclosed, panorama:next.panorama, coreBox:next.coreBounds, rawBox:next.localBounds,
  }).kind;
  const asObject = override ? override === 'object' : asset || (!next.bundled && exampleId !== 'scan' &&
    (explicit === 'object' || (explicit !== 'scene' && recommended === 'object')));
  if (asObject && !next.visual.packedSplats?.packedArray?.length) {
    const source = next.background;
    disposeWorld(next);
    next = await decode(source, renderer, {lod:false});
  }
  if (asset) { next.objectAsset = asset; next.name = asset.manifest.sourceName || asset.manifest.splat; }
  if (!spark) {
    try {
      const { SparkRenderer } = await import('@sparkjsdev/spark');
      spark ??= new SparkRenderer({ renderer, enableLod: true, preUpdate: true, onDirty: () => { splatsDirty = true; } });
      base.add(spark);
    } catch (e) {
      disposeWorld(next);
      throw e;
    }
  }
  if (ticket !== operation) {
    disposeWorld(next);
    return;
  }
  leaveWalk();
  if (studio) {
    studio.dispose();
    studio = null;
    objectSettings = null;
    camera.near = .025;
    orbit.maxDistance = Infinity;
  }
  base.add(spark);
  document.body.classList.toggle('object-mode', Boolean(asObject));
  document.body.classList.remove('object-preview');
  const professional = $('professionalSettings');
  $('exportPopover').hidePopover();
  professional.open = false;
  for (const fold of $('objectEditor').querySelectorAll('details')) fold.open = false;
  $(asObject ? 'objectEditor' : 'editor').querySelector('.inspector-scroll').append(professional);
  currentInput = files;
  gizmo.detach();
  clearPoints();
  if (world) {
    for (const group of [world.root, world.colliders, world.props]) group.removeFromParent();
    disposeWorld(world);
  }
  world = next;
  $('bakeSceneSpz').checked = false;
  useScanUp = !world.bundled;
  showColliders = false;
  updateColliderButton();
  selected = null;
  example = exampleId;
  walkAfterLevel = false;
  base.add(world.root);
  overlay.add(world.colliders, world.props);
  updateTransform();
  const autoPrepare = !asObject && !next.bundled && exampleId !== 'scan' && urlParams.get('autoPrepare') !== '0';
  const prepared = autoPrepare && autoBuildColliders(true);
  frame('auto');
  select(null);
  modeUI(false);
  if (asObject) openObjectStudio();
  $('emptyState').hidden = true;
  const displayName = currentDisplayName();
  $('filename').title = world.name;
  for (const button of document.querySelectorAll('button[data-file]'))
    button.setAttribute('aria-current', String(exampleId === button.dataset.file));
  $('customGroup').hidden = Boolean(exampleId);
  if (!exampleId) {
    $('customName').textContent = world.name;
    $('customFormat').textContent = world.bundled ? 'WORLD.ZIP' : '3DGS';
    $('customWorld').setAttribute('aria-current', 'true');
  } else {
    $('customWorld').setAttribute('aria-current', 'false');
  }
  updateStatus();
  tell('');
  const stage = canvas.parentElement;
  $('worldRendering').hidden = false;
  stage.setAttribute('aria-busy', 'true');
  try {
    if (!asObject && next.bundled && walkOnLoad) await enterWalk();
    if (ticket !== operation) return world;
    const presented = await waitForWorldFrame(next);
    if (!presented && ticket === operation)
      tell('当前视角尚未显示场景，请转动视角或返回准备。', 'warn');
    else if (autoPrepare && !prepared) tell('未能自动识别地面，请点「微调」放平或补地。', 'warn');
  } finally {
    if (world === next) {
      $('filename').textContent = displayName;
      $('worldRendering').hidden = true;
      stage.removeAttribute('aria-busy');
    }
  }
  return world;
}

function makeBoundary(autoFloor = false) {
  const role = autoFloor ? 'floor' : $('role').value,
    plane = autoFloor || $('shape').value === 'plane',
    floor = role === 'floor';
  let mesh;
  if (plane) {
    const size = bounds().getSize(new T.Vector3());
    const geo = new T.PlaneGeometry(
      autoFloor ? T.MathUtils.clamp(size.x, 4, 40) : floor ? 5 : 3,
      autoFloor ? T.MathUtils.clamp(size.z, 4, 40) : floor ? 5 : 2.4,
    );
    if (floor) geo.rotateX(-Math.PI / 2);
    mesh = collisionMesh(geo, role);
  } else mesh = floor ? boxBoundary(5, 0.12, 5, role) : boxBoundary(3, 2.4, 0.18, role);
  mesh.name = (floor ? '地面' : '墙体') + ' ' + (world.colliders.children.length + 1);
  mesh.userData.manual = !autoFloor;
  mesh.userData.autoGenerated = autoFloor;
  const at = bounds().getCenter(new T.Vector3());
  mesh.position.set(at.x, floor ? (plane ? 0 : -0.06) : 1.2, at.z);
  mesh.updateMatrix();
  mesh.applyMatrix4(world.colliders.matrixWorld.clone().invert());
  world.colliders.add(mesh);
  world.spawn = undefined;
  if (!autoFloor) {
    showColliders = true;
    updateColliderButton();
  }
  select(autoFloor ? null : mesh);
  updateStatus();
}

function clearGeneratedColliders() {
  const old = world.colliders.children.filter((mesh) => mesh.userData.autoGenerated && !mesh.userData.manual);
  disposeModelAssets(old);
  world.colliders.remove(...old);
  world.autoColliderStats = undefined;
}

function autoBuildColliders(preparing = false) {
  if (!world || walker) return false;
  const points = world.surfaceSamples.slice(), point = new T.Vector3();
  const coreBox = bounds(), transform = world.transform.matrix.clone();
  // Explicit calibration and imported bundles already have a chosen up axis.
  const infer = preparing && useScanUp;
  const orientation = infer ? estimateSceneUp(points, {
    fileName: world.name, coreBox: world.coreBounds, rawUpHint: world.previewUp,
    enclosed: world.enclosed, panorama: world.panorama,
  }) : { flipUp: useScanUp && world.previewUp < 0 };
  const correction = new T.Matrix4();
  if (orientation.flipUp) {
    correction.copy(pivotTransformMatrix(coreBox.getCenter(point), new T.Matrix4().makeRotationX(Math.PI)));
    transform.premultiply(correction);
    coreBox.applyMatrix4(correction);
  }
  function transformSamples(matrix) {
    for (let i = 0; i < points.length; i += 3) point.fromArray(points, i).applyMatrix4(matrix).toArray(points, i);
  }
  transformSamples(transform);
  if (infer) {
    const plane = estimateGroundPlane(points, { coreBox });
    world.autoLeveledDegrees = plane.applied ? plane.degrees : 0;
    if (plane.applied) {
      transformSamples(plane.levelMatrix);
      coreBox.applyMatrix4(plane.levelMatrix);
      correction.premultiply(plane.levelMatrix);
    }
  }
  // A compact foreground may fill the framing box. Survey enough surrounding
  // samples for a human footprint; empty cells still cannot generate floor.
  if (infer) {
    const span = coreBox.getSize(point);
    const margin = Math.max(0, (4.2 - Math.min(span.x, span.z)) / 2);
    coreBox.expandByVector(point.set(margin, 0, margin));
  }
  let generated = buildAutoColliders(points, { coreBox, separateWalls: true });
  const { cellSize, cols, rows } = generated.stats;
  if (cellSize < 0.45 && points.length / 3 < cols * rows * 2) {
    // Regular sparse scans may contribute only one sample per nominal cell.
    // Fit a coarser grid so the same two-sample rule can recover both floors.
    const coarser = buildAutoColliders(points, { coreBox, cellSize: 0.45, separateWalls: true });
    if (coarser.stats.floorLayers >= generated.stats.floorLayers &&
        coarser.stats.floorTris > generated.stats.floorTris) {
      generated.floorGeometry?.dispose();
      generated.wallGeometry?.dispose();
      generated = coarser;
    } else {
      coarser.floorGeometry?.dispose();
      coarser.wallGeometry?.dispose();
    }
  }
  const { floorGeometry, wallBoxes, stats } = generated;
  if ((infer || orientation.flipUp) && (preparing || floorGeometry)) {
    world.transform.applyMatrix4(correction);
    world.autoFlipped = orientation.flipUp;
    useScanUp = false;
    updateTransform();
    if (!preparing) frame();
  }
  if (!floorGeometry) {
    return false;
  }
  clearGeneratedColliders();
  const inverse = world.colliders.matrixWorld.clone().invert();
  function addGenerated(geo, role, name, layer) {
    const mesh = collisionMesh(geo.applyMatrix4(inverse), role);
    mesh.name = name;
    mesh.userData.autoGenerated = true;
    mesh.userData.manual = false;
    if (layer !== undefined) mesh.userData.wallLayer = layer;
    world.colliders.add(mesh);
  }
  addGenerated(floorGeometry, 'floor', '模型地面');
  for (const [i, { center, dimensions, layer }] of wallBoxes.entries()) {
    const box = new T.BoxGeometry(...dimensions).translate(...center);
    addGenerated(box, 'wall', '模型边界 ' + (i + 1), layer);
  }
  world.autoColliderStats = stats;
  world.spawn = undefined;
  if (!preparing) select(null);
  updateStatus();
  return true;
}
$('autoCollide').onclick = () => {
  if (busy || !world || walker) return;
  const built = autoBuildColliders();
  if (built) {
    showColliders = true;
    updateColliderButton();
    select(null);
  }
  if (!built) tell('点云过稀疏，未能自动生成可行走地面', 'warn');
};

async function placeProp(file) {
  if (!/\.glb$/i.test(file.name)) throw new Error('物件请使用 GLB 文件');
  const obj = await addProp(world, file);
  const box = bounds(),
    target = box.getCenter(new T.Vector3());
  const top = new T.Vector3(target.x, box.max.y + 1, target.z);
  world.colliders.updateWorldMatrix(true, true);
  const floor = new T.Raycaster(top, new T.Vector3(0, -1, 0)).intersectObjects(
    world.colliders.children.filter((mesh) => mesh.userData.role === 'floor'),
  )[0];
  // Apply the inverse world alignment so newly dropped furniture starts upright and at its original size.
  const baseY = new T.Box3().setFromObject(obj.children[0], true).min.y;
  const placement = new T.Matrix4().makeTranslation(target.x, (floor?.point.y ?? 0) - baseY, target.z);
  world.props.updateWorldMatrix(true, false);
  placement
    .premultiply(world.props.matrixWorld.clone().invert())
    .decompose(obj.position, obj.quaternion, obj.scale);
  select(obj);
  world.spawn = undefined;
}

const ray = new T.Raycaster();
function pickFloorSurface() {
  const visual = world.visual, threshold = visual.minRaycastOpacity;
  // Spark returns distances without per-hit alpha. Ask its raycaster for solid
  // splats first, then allow translucent surfaces when the scan has no solid hit.
  try {
    visual.minRaycastOpacity = Math.max(threshold, 0.65);
    const solid = pickSurfaceHit(ray.intersectObject(visual, true));
    if (solid) return solid;
  } finally {
    visual.minRaycastOpacity = threshold;
  }
  return pickSurfaceHit(ray.intersectObject(visual, true));
}
function cast(e) {
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(
    { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: 1 - ((e.clientY - r.top) / r.height) * 2 },
    camera,
  );
}
let down;
canvas.addEventListener('pointerdown', (e) => {
  down = e.button === 0 && !gizmo.axis ? [e.clientX, e.clientY] : null;
});
function addPickMarker(point) {
  requestRender(500);
  const marker = new T.Mesh(
    new T.SphereGeometry(T.MathUtils.clamp(bounds().getSize(new T.Vector3()).length() * 0.004, 0.008, 0.12)),
    new T.MeshBasicMaterial({ color: 0x1a56db, depthTest: false }),
  );
  marker.position.copy(point);
  markers.add(marker);
}

function updateRulerReadout() {
  $('rulerReadout').textContent = t('当前测量 ') + rulerPoints[0].distanceTo(rulerPoints[1]).toFixed(3) + ' m';
}

function addRulerPoint(point) {
  rulerPoints.push(point);
  if (rulerPoints.length === 1) {
    tell('已选 1 / 2 个标尺点', 'warn');
    return;
  }
  markers.add(new T.Line(
    new T.BufferGeometry().setFromPoints(rulerPoints),
    new T.LineBasicMaterial({ color: 0x1a56db, depthTest: false }),
  ));
  updateRulerReadout();
  $('rulerBox').hidden = false;
  tell('');
  settings(true);
  $('rulerMeters').focus();
}

canvas.addEventListener('pointerup', (e) => {
  const rulerPick = measuring && rulerPoints.length < 2;
  if (busy || walker || !down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
  if (!picking && !rulerPick) {
    if (showColliders && !$('editor').hidden) {
      cast(e);
      const walls = world.colliders.children.filter(m => m.visible && m.userData.role === 'wall');
      select(ray.intersectObjects(walls, false)[0]?.object);
    }
    return;
  }
  cast(e);
  const hit = pickFloorSurface();
  if (!hit) {
    tell('此处没有可用表面，请点选清晰的地板位置', 'warn');
    return;
  }
  const point = hit.point.clone();
  addPickMarker(point);
  if (rulerPick) {
    addRulerPoint(point);
    return;
  }
  points.push(point);
  if (points.length < 3) {
    if (points.length === 2) markers.add(new T.Line(
      new T.BufferGeometry().setFromPoints(points),
      new T.LineBasicMaterial({ color: 0x137a42, depthTest: false }),
    ));
    $('levelProgress').textContent = (points.length + 1) + '/3';
    tell('已选 ' + points.length + ' / 3 个地面参考点', 'warn');
    return;
  }
  try {
    // Commit the visible up direction when the user confirms a floor in an
    // inverted capture. The raw scan and its transform stay untouched until then.
    let correction;
    if (camera.up.y < 0) {
      const flip = pivotTransformMatrix(bounds().getCenter(new T.Vector3()), new T.Matrix4().makeRotationX(Math.PI));
      const upright = points.map(p => p.clone().applyMatrix4(flip));
      correction = levelingMatrix(...upright).multiply(flip);
    } else correction = levelingMatrix(...points);
    const triangle = new T.BufferGeometry().setFromPoints(points);
    triangle.applyMatrix4(correction);
    world.transform.applyMatrix4(correction);
    useScanUp = false;
    world.spawn = undefined;
    updateTransform();
    frame();
    clearPoints();
    const preview = new T.Mesh(triangle, new T.MeshBasicMaterial({
      color: 0x18ac66, opacity: .48, transparent: true, side: T.DoubleSide, depthTest: false, depthWrite: false,
    }));
    markers.add(preview);
    setTimeout(() => {
      if (preview.parent !== markers) return;
      markers.remove(preview);
      disposeModelAssets(preview);
      requestRender();
    }, 950);
    clearGeneratedColliders();
    if (!world.colliders.children.some((mesh) => mesh.userData.role === 'floor')) makeBoundary(true);
    select(null);
    updateStatus();
    if (walkAfterLevel) {
      walkAfterLevel = false;
      run(enterWalk);
    } else {
      settings(true);
      tell('地面已校平，可添加墙体', 'ok');
    }
  } catch (error) {
    tell(error.message, 'err');
    points = [];
    $('levelProgress').textContent = '1/3';
    clearMarkers();
  }
});

function startLevel(walkNext) {
  settings(false);
  walkAfterLevel = walkNext;
  clearPoints();
  gizmo.detach();
  picking = true;
  $('three').setAttribute('aria-pressed', 'true');
  updateStatus();
  $('levelProgress').textContent = '1/3';
  $('levelGuide').hidden = false;
  tell('');
}

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || $('exportPopover').matches(':popover-open')) return;
  if (picking || measuring) {
    clearPoints();
    walkAfterLevel = false;
    tell('');
  }
  if ($('tools').getAttribute('aria-expanded') === 'true') settings(false);
  document.body.classList.remove('rail-open-mobile');
});

window.addEventListener('keydown', (event) => {
  if (studio || walker || !world || busy || gizmo.dragging || event.metaKey || event.ctrlKey || event.altKey ||
      event.target?.matches?.('input, select, textarea, button')) return;
  const code = prepArrows[event.code] || event.code;
  if (!prepBindings.has(code)) return;
  event.preventDefault();
  prepKeys.add(code);
});
window.addEventListener('keyup', (event) => prepKeys.delete(prepArrows[event.code] || event.code));
window.addEventListener('blur', () => prepKeys.clear());

$('three').onclick = () => startLevel(false);
$('measureScale').onclick = () => {
  if (!world || walker) return;
  clearPoints();
  walkAfterLevel = false;
  settings(false);
  measuring = true;
  $('measureScale').setAttribute('aria-pressed', 'true');
  updateStatus();
  tell('在场景中依次点选已知距离的两个点（Esc 取消）', 'warn');
};
$('rulerCancel').onclick = () => {
  clearRuler();
  tell('');
};
$('rulerApply').onclick = () => {
  if (!world || rulerPoints.length !== 2) return;
  try {
    const factor = scaleFactorFromMeasurement(...rulerPoints, $('rulerMeters').valueAsNumber);
    setScale(T.MathUtils.clamp(world.transform.scale.x * factor, 0.01, 100));
    tell('已按实际距离校准比例', 'ok');
  } catch (error) {
    tell(error.message, 'warn');
  }
};
$('rulerMeters').onkeydown = (event) => {
  if (event.key === 'Enter') $('rulerApply').click();
};
function adjustWorld(delta, setOrientation = false) {
  if (!world || walker) return;
  const pivot = bounds().getCenter(new T.Vector3());
  world.transform.applyMatrix4(pivotTransformMatrix(pivot, delta));
  if (setOrientation) useScanUp = false;
  world.spawn = undefined;
  walkAfterLevel = false;
  clearPoints();
  updateTransform();
  frame();
}
$('flipUp').onclick = () => adjustWorld(new T.Matrix4().makeRotationX(Math.PI), true);
$('zUp').onclick = () => adjustWorld(new T.Matrix4().makeRotationX(-Math.PI / 2), true);
for (const [id, axis] of [['tilt', 'x'], ['roll', 'z']]) {
  $(id).oninput = () => {
    if (!world || !Number.isFinite($(id).valueAsNumber)) return;
    const angles = world.transform.rotation.clone();
    angles[axis] = T.MathUtils.degToRad($(id).valueAsNumber);
    const delta = new T.Quaternion().setFromEuler(angles).multiply(world.transform.quaternion.clone().invert());
    adjustWorld(new T.Matrix4().makeRotationFromQuaternion(delta), true);
  };
}
$('height').oninput = () => {
  if (world && Number.isFinite($('height').valueAsNumber))
    adjustWorld(new T.Matrix4().makeTranslation(0, $('height').valueAsNumber - world.transform.position.y, 0));
};
function setScale(value) {
  if (!world) return;
  if (!Number.isFinite(value) || value < 0.01 || value > 100) {
    updateTransform();
    return;
  }
  const factor = value / world.transform.scale.x;
  if (walker) {
    const anchor = floorAtFeet(world, walker.physics.position());
    if (!anchor) { syncSceneScale(world,true); return; }
    const previous = world.transform.matrix.clone();
    world.transform.applyMatrix4(pivotTransformMatrix(anchor,new T.Matrix4().makeScale(factor,factor,factor)));
    updateTransform();
    try {
      walker.rebuildAt(anchor);
      buildMasks();
    } catch (error) {
      previous.decompose(world.transform.position,world.transform.quaternion,world.transform.scale);
      updateTransform();
      tell(error.message,'warn');
    }
    return;
  }
  adjustWorld(new T.Matrix4().makeScale(factor, factor, factor));
}
$('scale').oninput = () => setScale(10 ** $('scale').valueAsNumber);
$('scaleValue').onchange = () => setScale($('scaleValue').valueAsNumber);
$('resetScale').onclick = () => setScale(1);

$('add').onclick = () => makeBoundary();
$('objects').onchange = () =>
  select([...world.colliders.children, ...world.props.children].find((n) => n.uuid === $('objects').value));

for (const button of document.querySelectorAll('[data-tool]'))
  button.onclick = () => {
    tool = button.dataset.tool;
    gizmo.setMode(tool);
    syncAxes();
  };

for (const axis of ['x', 'y', 'z']) {
  const label = document.createElement('label'),
    input = document.createElement('input');
  label.textContent = axis.toUpperCase();
  input.type = 'number';
  input.step = '.1';
  input.id = 'axis-' + axis;
  label.append(input);
  $('axes').append(label);
  input.onchange = () => {
    const n = input.valueAsNumber;
    if (!selected || !Number.isFinite(n)) return;
    if (tool === 'scale') selected.scale[axis] = Math.max(0.001, n);
    else if (tool === 'rotate') selected.rotation[axis] = T.MathUtils.degToRad(n);
    else {
      const target = selected.getWorldPosition(new T.Vector3());
      target[axis] = n;
      selected.position.copy(selected.parent.worldToLocal(target));
    }
    world.spawn = undefined;
    syncAxes();
    requestRender(500);
  };
}

$('delete').onclick = () => {
  const old = selected;
  select(null);
  if (old) {
    const stats = world.autoColliderStats;
    if (old.userData.autoGenerated && old.userData.role === 'wall' && stats) {
      stats.wallBoxes = Math.max(0, stats.wallBoxes - 1);
      const layer = old.userData.wallLayer;
      if (stats.wallBoxesByLayer?.[layer] > 0) stats.wallBoxesByLayer[layer]--;
    }
    world.propFiles.delete(old);
    old.removeFromParent();
    disposeModelAssets(old);
    select(null);
    world.spawn = undefined;
    updateStatus();
  }
};

$('deleteWall').onclick = () => $('delete').click();
$('cancelWall').onclick = () => select(null);
window.addEventListener('keydown', event => {
  if ($('wallActions').hidden || event.target.closest('input,textarea,select,[contenteditable=true]')) return;
  if (event.key === 'Backspace' || event.key === 'Delete') {
    event.preventDefault();
    $('deleteWall').click();
  }
});

async function openBuiltIn(id, walkOnLoad = true) {
  if (id !== 'ready' && id !== 'scan') throw new Error('Unknown built-in fixture');
  document.body.classList.remove('rail-open-mobile');
  return loadWorld(id === 'ready' ? await galleryBundle() : scanFile(), id, walkOnLoad);
}
$('emptyPick').onclick = () => $('files').click();
$('customWorld').onclick = () => document.body.classList.remove('rail-open-mobile');
$('pick').onclick = () => $('files').click();
$('files').onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) run(() => loadWorld(files));
};
$('prop').onclick = () => $('propFile').click();
$('propFile').onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) run(() => placeProp(file));
};
$('prepare').onclick = () => {
  leaveWalk();
  settings(true);
};
$('walk').onclick = () => {
  if (world && !world.colliders.children.some((mesh) => mesh.userData.role === 'floor')) startLevel(true);
  else run(enterWalk);
};
$('ghost').onclick = () => {
  const flying = walker.toggleGhost();
  flightUI(flying);
};
$('view').onclick = () => {
  walker.toggleView();
  updateViewButton();
};
async function exportWithSpawn(exporter) {
  if (!world?.colliders.children.some((mesh) => mesh.userData.role === 'floor'))
    throw new Error('请先添加可行走地面再导出');
  if (!walker) (await createWalkingPhysics(world)).dispose();
  return exporter(world, { bakeSpz: $('bakeSceneSpz').checked });
}

async function downloadWorld(exporter, suffix, success) {
  const name = world.name.replace(/\.[^.]+$/, '');
  const blob = await exportWithSpawn(exporter);
  downloadBlob(blob, name + suffix);
  tell(success, 'ok');
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.download = filename;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
async function downloadObject(part) {
  const {blob, spzBytes} = await exportObject(world, objectSettings);
  const stem = world.name.replace(/\.[^.]+$/, '');
  if (part === 'spz') downloadBlob(new Blob([spzBytes]), stem + '.spz');
  else downloadBlob(blob, stem + '.object.zip');
  tell('已导出物体文件', 'ok');
}
$('switchKind').onclick = () => {
  if (currentInput && !reviewSession) run(() => loadWorld(currentInput, example, false, studio ? 'scene' : 'object'));
};
$('exportCleanSpz').onclick = () => run(() => downloadObject('spz'));
$('exportPopover').addEventListener('click', event => {
  if (event.target.closest('button')) $('exportPopover').hidePopover();
});
$('save').onclick = () => run(() => studio ? downloadObject('bundle') : downloadWorld(exportWorld, '.world.zip', '已导出世界包，下次拖入即可直接漫游'));
$('saveBack').onclick = () => run(async () => {
  if (!reviewSession || reviewSession.world !== world || reviewSession.saved) return;
  const blob = studio ? (await exportObject(world, objectSettings)).blob : await exportWithSpawn(exportWorld);
  const response = await fetch('./review/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'X-Review-Token': reviewSession.token },
    body: blob,
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || '未能保存回原文件');
  reviewSession.saved = true;
  tell('已保存回原文件', 'ok');
});
$('exportCollider').onclick = () => run(() => downloadWorld(exportColliderAssets, '.assets.zip', '已导出地面、墙和出生点'));
$('copySnippet').onclick = () => run(async () => {
  if (studio) {
    const file = './' + encodeURIComponent(world.name.replace(/\.[^.]+$/, '') + '.object.zip');
    await navigator.clipboard.writeText([
      "import { loadSplatObject } from 'splatforge';",
      'const asset = await loadSplatObject(' + JSON.stringify(file) + ', { renderer });',
      'scene.add(asset.root);', 'asset.root.position.set(0, 0, 0);',
      '// Use asset.colliderMesh for raycasts.',
      '// On removal: await asset.dispose();',
    ].join('\n'));
    tell('已复制接入代码', 'ok'); return;
  }
  const name = world.name.replace(/\.[^.]+$/, '') + '.world.zip';
  await navigator.clipboard.writeText([
    "import * as THREE from 'three';",
    "import { loadWorldBundle } from 'splatforge';",
    '// Use your existing Three.js scene and WebGLRenderer.',
    'const world = await loadWorldBundle(' + JSON.stringify('./' + encodeURIComponent(name)) + ', { renderer });',
    'scene.add(world.root);',
    'const origin = new THREE.Vector3(world.spawn.x, world.spawn.y + 0.5, world.spawn.z);',
    'const ray = new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0));',
    'const ground = ray.intersectObjects(world.floorMeshes)[0];',
    '// Render through your existing scene loop, then dispose when leaving.',
    '// world.dispose();',
  ].join('\n'));
  tell('已复制接入代码', 'ok');
});

let dragDepth = 0;
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (e.dataTransfer.types.includes('Files')) {
    dragDepth++;
    document.body.classList.add('dragging');
  }
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    document.body.classList.remove('dragging');
  }
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const asProp = e.target.closest('#prop') && world && !walker;
  const files = Array.from(e.dataTransfer.files);
  if (reviewSession && !asProp) return;
  if (files.length) run(() => asProp ? placeProp(files[0]) : loadWorld(files));
});

function updatePrepCamera(dt) {
  const radius = bounds().getSize(new T.Vector3()).length() * 0.5 || 2;
  const boost = prepKeys.has('ShiftLeft') || prepKeys.has('ShiftRight');
  const speed = T.MathUtils.clamp(radius * 0.45, 0.8, 12) * (boost ? 2.5 : 1);
  const forward = camera.getWorldDirection(new T.Vector3());
  const right = new T.Vector3().crossVectors(forward, camera.up).normalize();
  const move = new T.Vector3()
    .addScaledVector(forward, Number(prepKeys.has('KeyW')) - Number(prepKeys.has('KeyS')))
    .addScaledVector(right, Number(prepKeys.has('KeyD')) - Number(prepKeys.has('KeyA')))
    .addScaledVector(camera.up, Number(prepKeys.has('KeyE')) - Number(prepKeys.has('KeyQ')));
  if (!move.lengthSq()) return;
  move.normalize().multiplyScalar(speed * Math.min(dt, 0.1));
  camera.position.add(move);
  orbit.target.add(move);
  orbit.update();
}

function renderFrame() {
  renderedFrames++;
  const now = performance.now();
  frameTimes.push(now);
  while (frameTimes[0] < now - 2000) frameTimes.shift();
  if (studio) studio.render();
  else {
    renderer.shadowMap.enabled = false;
    renderer.clear();
    renderer.render(base, camera);
  }
  // Spark's active draw can briefly refer to the previous scene while its
  // asynchronous LOD sorting catches up. A grounding check cannot gate this.
  if (pendingWorldFrame && pendingWorldFrame.world === world && spark.geometry.instanceCount > 0 &&
      spark.display.mapping.some(({ node, count }) => node === world.visual && count > 0)) {
    pendingWorldFrame.finish(true);
  }
  if (studio) return;
  // At standing eye height a first-person view without props has nothing to
  // composite over the photograph. Avoid replaying its collision mesh twice.
  if (walker && !walker.root.visible && !world.props.children.length) return;
  // Render photographic splats first, then replay the physical depth for props and the walker.
  if (walker) {
    renderer.clearDepth();
    renderer.render(masks, camera);
  }
  const hasCaster = Boolean(world?.props.children.length || (walker && !walker.firstPerson && walker.root.visible));
  renderer.shadowMap.enabled = hasCaster;
  renderer.shadowMap.needsUpdate = hasCaster;
  renderer.render(overlay, camera);
}

function resizeViewport() {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
// A ResizeObserver runs after animation callbacks. Resizing the WebGL buffer
// there cleared a freshly rendered room during the sidebar's width transition.
// Apply the new dimensions in the next draw so every presented buffer is painted.
let viewportResized = true;
new ResizeObserver(() => {
  viewportResized = true;
  requestRender();
}).observe(canvas);
function markMotion() {
  motionEnd = performance.now() + 400;
  requestRender(100);
}
canvas.addEventListener('pointerdown', () => requestRender(100), { passive: true });
canvas.addEventListener('wheel', markMotion, { passive: true });
canvas.addEventListener('pointermove', event => { if (event.buttons) markMotion(); });
canvas.addEventListener('pointerup', () => requestRender(100));

let last = performance.now();
renderer.setAnimationLoop((timestamp) => {
  const dt = Math.max(0, (timestamp - last) / 1000);
  last = timestamp;
  const now = performance.now();
  const moving = walker ? walker.isMoving : prepKeys.size > 0;
  if (moving) markMotion();
  const coasting = now < motionEnd;
  const pixelRatio = Math.min(devicePixelRatio,
    qualityMode === 'smooth' || (qualityMode === 'auto' && coasting) ? 1 : 2);
  const resize = renderer.getPixelRatio() !== pixelRatio;
  // A completed local scan already has a drawable sorted buffer. Give the
  // stationary view two sharp frames, then hold it even if an older sort
  // finishes late. New input, explicit changes and pending loads still wake it.
  const sortNeedsDraw = splatsDirty && !settledView;
  if (!viewportResized && !resize && !sortNeedsDraw && !finalSharpFrames && !coasting && !pendingWorldFrame && !moving && now > renderUntil) {
    skippedFrames++;
    return;
  }
  if (viewportResized) {
    resizeViewport();
    viewportResized = false;
  }
  // Prepare the settled view's higher-detail splat set before swapping buffers.
  // The last 200 ms of coast still use the lower-resolution drawing buffer.
  if (spark) {
    const interactive = qualityMode === 'auto' && coasting && now < motionEnd - 200;
    const pixels = canvas.width * canvas.height / renderer.getPixelRatio() ** 2;
    // A multi-million-point idle sort can keep the old high-detail buffer on
    // screen for an entire gesture. Keep both adaptive levels proportional to
    // the viewport; manual Sharp retains Spark's full native detail budget.
    const movingBudget = Math.min(275000, Math.max(100000, Math.round(pixels * .32)));
    spark.lodSplatCount = qualityMode === 'auto' ? movingBudget * (interactive ? 1 : 2) : undefined;
    spark.lodRenderScale = qualityMode === 'auto' && !interactive ? pixelRatio / Math.min(devicePixelRatio, 2) : 1;
  }
  // Resizing invalidates the drawing buffer. Repaint it within the same RAF.
  if (resize) {
    if (qualityMode === 'auto' && !coasting && world && !pendingWorldFrame) finalSharpFrames = 2;
    else finalSharpFrames = 0;
    renderer.setPixelRatio(pixelRatio);
    if (spark) renderer.getDrawingBufferSize(spark.renderSize);
  }
  splatsDirty = false;
  if (walker && (moving || coasting || now <= renderUntil)) walker.update(dt);
  else if (!walker && world && !busy && !gizmo.dragging && prepKeys.size) updatePrepCamera(dt);
  renderFrame();
  if (finalSharpFrames > 0) {
    sharpenFrames++;
    if (--finalSharpFrames === 0) settledView = true;
  }
});

export const viewport = {
  openBuiltIn,
  get mode() { return studio ? 'object' : 'scene'; },
  get objectSettings() { return objectSettings; },
  camera,
  canvas,
  setQuality,
  requestRender,
  get renderStats() {
    const since = performance.now() - 2000;
    return { renderedFrames, skippedFrames, activeSplats: spark?.activeSplats ?? 0, lodBudget: spark?.lodSplatCount ?? null, pixelRatio: renderer.getPixelRatio(), sharpenFrames, recentFrames: frameTimes.filter((time) => time >= since).length, qualityMode };
  },
  get world() {
    return world;
  },
  get character() {
    return walker;
  },
};

const catalog = JSON.parse($('exampleCatalog')?.textContent || '[]');
function currentDisplayName() {
  const entry = catalog.find(item => item.file === example);
  if (entry) return document.documentElement.lang === 'en' ? entry.labelEn : entry.labelZh;
  return example ? t(world.name) : world.name;
}
async function openCatalogEntry(entry) {
  const response = await fetch(entry.url);
  if (!response.ok) throw new Error('未能载入场景');
  const file = new File([await response.blob()], entry.file);
  return loadWorld(file, entry.file, false);
}
for (const entry of catalog) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'nav-item';
  button.dataset.file = entry.file;
  button.dataset.zh = entry.labelZh;
  button.dataset.en = entry.labelEn;
  button.textContent = document.documentElement.lang === 'en' ? entry.labelEn : entry.labelZh;
  button.onclick = () => run(() => openCatalogEntry(entry));
  $(entry.group + 'Examples').append(button);
  $(entry.group + 'Group').hidden = false;
}
async function openReview() {
  document.querySelector('.rail-action').hidden = true;
  $('sceneGroup').hidden = true;
  $('objectGroup').hidden = true;
  setRailOpen(false);
  const metaResponse = await fetch('./review/meta');
  if (!metaResponse.ok) throw new Error('本地验收连接已关闭');
  const { fileName, outputName, objectOutputName, mode, token } = await metaResponse.json();
  const response = await fetch('./review/source');
  if (!response.ok) throw new Error('未能读取验收世界');
  const chosenMode = mode === 'scene' || mode === 'object' ? mode : undefined;
  const loaded = await loadWorld(new File([await response.blob()], fileName), null, true, chosenMode);
  reviewSession = { world: loaded, token, saved: false };
  $('switchKind').disabled = true;
  $('saveBack').title = studio && objectOutputName ? objectOutputName : outputName;
  $('saveBack').hidden = false;
}
await run(() => {
  if (urlParams.get('review') === '1' && document.querySelector('meta[name="walker-review"]')) return openReview();
  const fixture = urlParams.get('example');
  if (fixture === 'gallery' || fixture === 'scan') return openBuiltIn(fixture === 'gallery' ? 'ready' : 'scan', false);
  const requested = urlParams.get('world');
  const initial = catalog.find(item => item.file === requested || item.file.replace(/\.world\.zip$/i, '') === requested)
    ?? catalog.find(item => item.group === 'scene');
  if (initial && fixture !== 'empty') return openCatalogEntry(initial);
  $('filename').textContent = '';
  $('emptyState').hidden = false;
  updateStatus();
});
