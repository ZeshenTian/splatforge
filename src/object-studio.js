import * as T from 'three';
import { dyno } from '@sparkjsdev/spark';
import { measureObject } from './object-export.js';

function sourceMask() {
  const min = dyno.dynoVec3(new T.Vector3()), max = dyno.dynoVec3(new T.Vector3());
  const up = dyno.dynoVec3(new T.Vector3(0, 1, 0));
  const floor = dyno.dynoFloat(-1e20), alpha = dyno.dynoFloat(0);
  const modifier = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => {
    const { center, opacity } = dyno.splitGsplat(gsplat).outputs;
    const inBox = dyno.and(dyno.all(dyno.greaterThanEqual(center, min)), dyno.all(dyno.lessThanEqual(center, max)));
    const onFloor = dyno.greaterThanEqual(dyno.dot(center, up), floor);
    const keep = dyno.and(inBox, dyno.and(onFloor, dyno.greaterThanEqual(opacity, alpha)));
    return { gsplat: dyno.combineGsplat({ gsplat, opacity: dyno.select(keep, opacity, dyno.dynoConst('float', 0)) }) };
  });
  return { min, max, up, floor, alpha, modifier };
}

export function createObjectStudio({ world, renderer, spark, camera, orbit, requestRender, settings }) {
  const scene = new T.Scene(), normalized = new T.Group();
  scene.background = new T.Color(0xf8f9fa);
  scene.environment = spark.parent?.environment;
  scene.environmentIntensity = .42;
  const { visual } = world;
  const originalModifiers = visual.objectModifiers;
  const mask = sourceMask();
  visual.objectModifiers = [...(originalModifiers ?? []), mask.modifier];
  visual.updateGenerator();
  normalized.add(visual);
  scene.add(normalized, spark);
  normalized.matrixAutoUpdate = false;
  const helper = new T.Box3Helper(settings.cropBox, 0x5275a1);
  helper.visible = false;
  helper.material.transparent = true;
  helper.material.opacity = .66;
  normalized.add(helper);

  const shell = new T.Mesh(new T.BufferGeometry(), new T.MeshBasicMaterial({
    colorWrite: false, depthWrite: false, side: T.DoubleSide,
  }));
  shell.castShadow = true;
  const wire = new T.Mesh(shell.geometry, new T.MeshBasicMaterial({
    wireframe: true, color: 0x286aa5, transparent: true, opacity: .35, depthWrite: false,
  }));
  wire.visible = false;
  const disk = new T.Mesh(new T.CylinderGeometry(1, 1, 1, 96), new T.MeshStandardMaterial({
    color: 0xf9fafb, roughness: .88,
  }));
  disk.receiveShadow = true;
  const ground = new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshStandardMaterial({
    color: 0xf0f1f2, roughness: 1,
  }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  const key = new T.DirectionalLight(0xfff7ee, 2.5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -.0002;
  scene.add(shell, wire, ground, disk, key, key.target, new T.HemisphereLight(0xffffff, 0xe3e9ee, 1.4));

  let dimensions, lastRadius, dirtyShadow = true;
  function update({ reframe = false } = {}) {
    const fit = measureObject(world, settings);
    const previous = shell.geometry;
    shell.geometry = wire.geometry = fit.geometry;
    previous.dispose();
    dimensions = fit.dimensionsMeters;
    normalized.matrix.copy(fit.matrix);
    normalized.matrixWorldNeedsUpdate = true;
    helper.box = settings.cropBox;
    mask.min.value.copy(settings.cropBox.min);
    mask.max.value.copy(settings.cropBox.max);
    mask.up.value.set(0, 1, 0).applyQuaternion(settings.rotationQuat.clone().invert());
    mask.floor.value = Number.isFinite(fit.minRotatedY) ? fit.minRotatedY - 1e-7 : -1e20;
    mask.alpha.value = settings.opacityThreshold;
    visual.updateVersion();

    const [width, height, depth] = dimensions;
    const radius = Math.max(.001, Math.hypot(width, height, depth) * .5);
    const diskRadius = Math.max(Math.hypot(width, depth) * .62, height * .36);
    const thickness = radius * .045;
    disk.scale.set(diskRadius, thickness, diskRadius);
    disk.position.y = -thickness * .501;
    ground.scale.setScalar(radius * 90);
    ground.position.y = -thickness * 1.01;
    key.position.set(-2, 3.7, 2.1).multiplyScalar(radius);
    key.target.position.set(0, height * .38, 0);
    Object.assign(key.shadow.camera, {
      left: -radius * 2, right: radius * 2, top: radius * 2, bottom: -radius * 2,
      near: radius * .1, far: radius * 10,
    });
    key.shadow.camera.updateProjectionMatrix();
    key.shadow.normalBias = radius * .0015;
    dirtyShadow = true;

    const target = new T.Vector3(0, height * .49, 0);
    const direction = lastRadius ? camera.position.clone().sub(orbit.target).normalize() :
      new T.Vector3(.65, .28, 1).normalize();
    const fov = Math.min(camera.fov, T.MathUtils.radToDeg(2 * Math.atan(Math.tan(T.MathUtils.degToRad(camera.fov / 2)) * camera.aspect)));
    const fitDistance = 1.12 * radius / Math.sin(T.MathUtils.degToRad(fov / 2));
    const distance = reframe || !lastRadius ? fitDistance : camera.position.distanceTo(orbit.target) * radius / lastRadius;
    orbit.target.copy(target);
    camera.up.set(0, 1, 0);
    camera.position.copy(target).addScaledVector(direction, distance);
    camera.near = radius * .005;
    camera.far = radius * 240;
    camera.updateProjectionMatrix();
    orbit.minDistance = radius * .06;
    orbit.maxDistance = radius * 18;
    orbit.update();
    lastRadius = radius;
    requestRender();
  }
  function render() {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.needsUpdate = dirtyShadow;
    renderer.clear();
    renderer.render(scene, camera);
    dirtyShadow = false;
  }
  function dispose() {
    visual.objectModifiers = originalModifiers;
    visual.updateGenerator();
    visual.updateVersion();
    world.root.add(visual);
    spark.removeFromParent();
    for (const mesh of [helper, shell, ground, disk]) mesh.geometry.dispose();
    for (const mesh of [helper, shell, wire, ground, disk]) mesh.material.dispose();
    key.shadow.dispose();
    scene.clear();
  }
  try { update({ reframe: true }); }
  catch (error) { dispose(); throw error; }
  let editing = false, showOutline = false;
  function updateOutline() {
    wire.visible = editing && showOutline;
    requestRender();
  }
  return {
    scene, update, render, dispose,
    edit(open, cropOpen) {
      editing = open;
      helper.visible = open && cropOpen;
      updateOutline();
    },
    outline(on) { showOutline = on; updateOutline(); },
    get dimensions() { return dimensions; },
  };
}
