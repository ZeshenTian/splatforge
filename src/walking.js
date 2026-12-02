import * as T from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { WalkingWorld, initPhysics, PLAYER, FIXED_STEP } from './shared/walk-physics.js';
import { WalkingCamera, WalkingGait, LookMotion, LookDrag, walkingInput } from './shared/walk-motion.js';
import { planResidentRoute } from './shared/resident-walk.js';
import { extractCollisionMeshes } from './shared/mesh-world.js';
import { disposeModelAssets } from './shared/dispose-model-assets.js';

const WALK_EYE_HEIGHT = 1.50;

function traveler() {
  const root = new T.Group();
  const upperBody = new T.Group();
  root.add(upperBody);
  function piece(geometry, color, x, y, z, roughness = 0.84, parent = upperBody) {
    const o = new T.Mesh(geometry, new T.MeshStandardMaterial({ color, roughness }));
    o.position.set(x, y, z);
    o.castShadow = true;
    parent.add(o);
    return o;
  }
  // Editorial deep marine-slate overshirt + cream collar + matte studio skin & dark espresso hair
  piece(new T.CapsuleGeometry(0.222, 0.37, 6, 18), '#2b4c6f', 0, 1.03, 0, 0.84);
  piece(new T.CylinderGeometry(0.115, 0.145, 0.08, 16), '#ebe3d5', 0, 1.34, 0, 0.9);
  piece(new T.SphereGeometry(0.158, 22, 16), '#c99b76', 0, 1.54, 0, 0.78);
  piece(new T.SphereGeometry(0.167, 22, 16, 0, Math.PI * 2, 0, 1.45), '#252c31', 0, 1.57, 0, 0.72);
  const legs = [],
    arms = [];
  for (const sign of [-1, 1]) {
    legs.push(piece(new T.CapsuleGeometry(0.086, 0.52, 5, 14), '#242b31', sign * 0.102, 0.38, 0, 0.86, root));
    arms.push(piece(new T.CapsuleGeometry(0.072, 0.33, 5, 14), '#223e5c', sign * 0.262, 1.03, 0, 0.86));
  }
  return { root, upperBody, legs, arms };
}

export function createHeightReference() {
  const { root } = traveler();
  const box = new T.Box3().setFromObject(root);
  root.scale.setScalar(1.7 / (box.max.y - box.min.y));
  root.children.forEach(group => { group.position.y -= box.min.y; });
  root.traverse(node => {
    if (!node.isMesh) return;
    node.material.transparent = true;
    node.material.opacity = .64;
    node.castShadow = false;
  });
  return root;
}

function floorSpawn(world, physics, floors) {
  const probe = new T.Raycaster(new T.Vector3(), new T.Vector3(0, -1, 0), 0, 0.32);
  function inside(p) {
    const b = world.safeBounds;
    return !b || (p.x >= b.minX && p.x <= b.maxX && p.z >= b.minZ && p.z <= b.maxZ);
  }
  function supported(p) {
    if (!p || !inside(p) || ![p.x, p.y, p.z].every(Number.isFinite)) return false;
    probe.ray.origin.set(p.x, p.y + 0.16, p.z);
    return probe.intersectObjects(floors, false).length && physics.canStand(p.x, p.y, p.z);
  }
  if (supported(world.spawn)) return world.spawn;
  let nearby;
  try {
    nearby = physics.findSpawn();
  } catch {
    /* The scene can be far from the origin. */
  }
  if (supported(nearby)) return nearby;
  const vertex = new T.Vector3(),
    center = new T.Vector3();
  for (const mesh of floors) {
    const {
      attributes: { position },
      index,
    } = mesh.geometry;
    for (let i = 0; i + 2 < (index?.count ?? position.count); i += 3) {
      center.set(0, 0, 0);
      for (let j = i; j < i + 3; j++)
        center.add(vertex.fromBufferAttribute(position, index ? index.getX(j) : j));
      center.multiplyScalar(1 / 3).applyMatrix4(mesh.matrixWorld);
      if (inside(center) && physics.canStand(center.x, center.y, center.z)) return center;
    }
  }
  throw new Error('没有足够的站立空间，请调整地面和墙体');
}

function buildWalkingPhysics(world, anchor) {
  const floors = world.colliders.children.filter((n) => n.userData.role === 'floor');
  if (!floors.length) throw new Error('请先添加可行走的地面');
  world.colliders.updateWorldMatrix(true, true);
  world.props.updateWorldMatrix(true, true);
  const physics = new WalkingWorld([
    ...extractCollisionMeshes(world.colliders),
    ...extractCollisionMeshes(world.props),
  ]);
  try {
    const feet = anchor || floorSpawn(world, physics, floors);
    physics.spawn(feet);
    world.spawn = { x: feet.x, y: feet.y, z: feet.z };
  } catch (err) {
    physics.dispose();
    throw err;
  }
  return physics;
}

export async function createWalkingPhysics(world) {
  await initPhysics();
  return buildWalkingPhysics(world);
}

export function chooseOpenSpawnYaw(physics, feet, world) {
  if (Number.isFinite(world?.manifest?.spawnYaw)) return world.manifest.spawnYaw;
  const maxDist = 8;
  const b = world?.safeBounds || physics.bounds;
  let toCenter = null;
  if (b && [b.minX, b.maxX, b.minZ, b.maxZ].every(Number.isFinite)) {
    const cx = (b.minX + b.maxX) / 2 - feet.x;
    const cz = (b.minZ + b.maxZ) / 2 - feet.z;
    const len = Math.hypot(cx, cz);
    if (len > 0.25) toCenter = { x: cx / len, z: cz / len };
  }
  let bestYaw = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < 12; i++) {
    const yaw = (i * Math.PI) / 6;
    const dir = { x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) };
    let clearance = maxDist;
    for (const heightOffset of [1.2, 0.7]) {
      const ray = new RAPIER.Ray({ x: feet.x, y: feet.y + heightOffset, z: feet.z }, dir);
      const hit = physics.world.castRay(ray, maxDist, true, undefined, undefined, physics.collider);
      if (hit) clearance = Math.min(clearance, hit.timeOfImpact);
    }
    const centerBonus = clearance >= 2.5 && toCenter
      ? Math.max(0, dir.x * toCenter.x + dir.z * toCenter.z) * 1.2
      : 0;
    const probeDist = Math.min(1.2, Math.max(0.4, clearance * 0.5));
    const hasFloorAhead = physics.floorAt(feet.x + dir.x * probeDist, feet.z + dir.z * probeDist, feet.y + 0.8, 2.0) !== null;
    const score = clearance + centerBonus + (hasFloorAhead ? 0 : -4);
    if (score > bestScore) {
      bestScore = score;
      bestYaw = yaw;
    }
  }
  return bestYaw;
}

// Keyboard, touch joystick, two-finger gesture, and click-to-walk drive the same Rapier character.
export async function createPlayerController({ world, scene, camera, canvas, notice, onTarget }) {
  let physics = await createWalkingPhysics(world);
  const { root, upperBody, legs, arms } = traveler();
  scene.add(root);
  const keys = new Set(),
    controller = new AbortController(),
    opts = { signal: controller.signal };
  const initialFeet = { ...physics.position() };
  const initialYaw = chooseOpenSpawnYaw(physics, initialFeet, world);
  const initialPitch = -0.03;
  const look = new LookMotion(initialYaw, initialPitch),
    drag = new LookDrag(),
    smooth = new WalkingCamera(),
    gait = new WalkingGait();
  const externalMove = { forward: 0, strafe: 0, sprint: false };
  const activeTouches = new Map();
  let pinchForward = 0,
    lastPinchDist = 0,
    lastPinchMid = null;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const ray = new T.Raycaster(),
    aim = new T.Vector3();
  const boomDirection = new T.Vector3();
  const boomRay = new RAPIER.Ray(aim, boomDirection);
  let orbiting = false;
  const { zoom: originalZoom, fov: originalFov, near: originalNear } = camera;
  function setProjection(fov, zoom, near) {
    if (camera.fov !== fov || camera.zoom !== zoom || camera.near !== near) {
      camera.fov = fov;
      camera.near = near;
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
    }
  }
  let route = [],
    firstPerson = true,
    accumulated = 0;
  let ghost = false;
  let walkingYaw, walkingPitch;
  const flight = new T.Vector3();
  smooth.reset(physics.position());
  const arrows = { ArrowUp: 'KeyW', ArrowDown: 'KeyS', ArrowLeft: 'KeyA', ArrowRight: 'KeyD' };
  function clearRoute() {
    if (route.length) {
      route = [];
      onTarget?.(null, false);
    }
  }
  function setMoveInput(forward = 0, strafe = 0, sprint = false) {
    const mag = Math.hypot(forward, strafe);
    if (mag < 0.04) {
      externalMove.forward = 0;
      externalMove.strafe = 0;
      externalMove.sprint = false;
      return;
    }
    const scale = mag > 1 ? 1 / mag : 1;
    externalMove.forward = forward * scale;
    externalMove.strafe = strafe * scale;
    externalMove.sprint = Boolean(sprint);
    orbiting = false;
    clearRoute();
  }
  function resetToSpawn() {
    keys.clear();
    externalMove.forward = 0;
    externalMove.strafe = 0;
    externalMove.sprint = false;
    pinchForward = 0;
    activeTouches.clear();
    clearRoute();
    drag.cancel();
    accumulated = 0;
    if (ghost) toggleGhost();
    physics.placeAt(initialFeet);
    for (let i = 0; i < 12; i++) physics.step({});
    const settled = physics.position();
    smooth.reset(settled);
    gait.reset();
    look.reset(initialYaw, initialPitch);
    update(0);
    return settled;
  }
  function toggleView() {
    firstPerson = !firstPerson;
    root.visible = !ghost;
    update(0);
    return firstPerson;
  }
  function toggleGhost() {
    ghost = !ghost;
    keys.clear();
    clearRoute();
    drag.cancel();
    accumulated = 0;
    const feet = physics.position();
    gait.reset();
    if (ghost) {
      walkingYaw = look.yaw;
      walkingPitch = look.pitch;
      setProjection(70, 1, 0.045);
      camera.position.set(feet.x, feet.y + WALK_EYE_HEIGHT, feet.z);
    } else {
      smooth.reset(feet);
      look.reset(walkingYaw, walkingPitch);
    }
    root.visible = !ghost && !firstPerson;
    update(0);
    return ghost;
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.target.matches?.('input,select,textarea')) return;
      const code = arrows[e.code] || e.code;
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight'].includes(code)
          || (ghost && (code === 'KeyE' || code === 'KeyQ'))) {
        e.preventDefault();
        keys.add(code);
        if (!ghost && ['KeyW', 'KeyA', 'KeyS', 'KeyD'].includes(code)) orbiting = false;
        clearRoute();
      }
    },
    opts,
  );
  window.addEventListener('keyup', (e) => keys.delete(arrows[e.code] || e.code), opts);
  window.addEventListener(
    'blur',
    () => {
      keys.clear();
      externalMove.forward = 0;
      externalMove.strafe = 0;
      externalMove.sprint = false;
      pinchForward = 0;
      activeTouches.clear();
      drag.cancel();
    },
    opts,
  );
  function clearTouch(pointerId) {
    if (!activeTouches.delete(pointerId)) return;
    if (activeTouches.size < 2) {
      lastPinchDist = 0;
      lastPinchMid = null;
    }
  }
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0) return;
      if (e.pointerType === 'touch') {
        activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (activeTouches.size >= 2) {
          drag.cancel();
          const [a, b] = [...activeTouches.values()];
          lastPinchDist = Math.hypot(b.x - a.x, b.y - a.y);
          lastPinchMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          try { canvas.setPointerCapture(e.pointerId); } catch {}
          return;
        }
      }
      if (drag.pointerId === null) {
        drag.begin(e.pointerId, e.clientX, e.clientY);
        try { canvas.setPointerCapture(e.pointerId); } catch {}
      }
    },
    opts,
  );
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (activeTouches.has(e.pointerId)) {
        activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (activeTouches.size >= 2) {
          const [a, b] = [...activeTouches.values()];
          const dist = Math.hypot(b.x - a.x, b.y - a.y);
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const dDist = dist - lastPinchDist;
          const dMidX = lastPinchMid ? mid.x - lastPinchMid.x : 0;
          const dMidY = lastPinchMid ? lastPinchMid.y - mid.y : 0;
          lastPinchDist = dist;
          lastPinchMid = mid;
          if (Math.abs(dMidX) > 0.4) look.pointer(dMidX, 0);
          const impulse = T.MathUtils.clamp(dDist * 0.11 + dMidY * 0.07, -1, 1);
          if (Math.abs(impulse) > 0.02) {
            pinchForward = Math.abs(impulse) >= Math.abs(pinchForward)
              ? impulse
              : T.MathUtils.clamp(pinchForward * 0.65 + impulse * 0.35, -1, 1);
            orbiting = false;
            clearRoute();
          }
          return;
        }
      }
      const d = drag.move(e.pointerId, e.clientX, e.clientY);
      if (d) {
        if (!ghost && !firstPerson) orbiting = true;
        look.pointer(d.dx, d.dy);
      }
    },
    opts,
  );
  canvas.addEventListener('pointercancel', (e) => {
    clearTouch(e.pointerId);
    if (e.pointerId === drag.pointerId) drag.cancel();
  }, opts);
  canvas.addEventListener(
    'pointerup',
    (e) => {
      clearTouch(e.pointerId);
      if (e.pointerId !== drag.pointerId || drag.end(e.pointerId) || ghost) return;
      const r = canvas.getBoundingClientRect();
      ray.setFromCamera(
        { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: 1 - ((e.clientY - r.top) / r.height) * 2 },
        camera,
      );
      const hit = ray.intersectObjects([...world.colliders.children, ...world.props.children], true)[0];
      if (!hit || hit.object.userData.role !== 'floor') {
        notice('请点击可行走的地面区域', 'warn');
        return;
      }
      route =
        planResidentRoute(physics, physics.position(), hit.point, { ...PLAYER, supportRadius: 0.18 }) || [];
      if (route.length) {
        orbiting = false;
        onTarget?.(hit.point, true);
      }
      if (!route.length) notice('目标过远或被阻挡，请选择附近地面', 'warn');
    },
    opts,
  );
  function confineCamera() {
    const b = world.safeBounds;
    if (b) {
      camera.position.x = T.MathUtils.clamp(camera.position.x, b.minX, b.maxX);
      camera.position.z = T.MathUtils.clamp(camera.position.z, b.minZ, b.maxZ);
    }
  }
  function combinedMoveInput() {
    const kb = walkingInput(keys, look.yaw);
    let forward = kb.forward + externalMove.forward + pinchForward;
    let strafe = kb.strafe + externalMove.strafe;
    const mag = Math.hypot(forward, strafe);
    if (mag > 1) {
      forward /= mag;
      strafe /= mag;
    }
    return {
      forward: Math.abs(forward) < 0.02 ? 0 : forward,
      strafe: Math.abs(strafe) < 0.02 ? 0 : strafe,
      yaw: look.yaw,
      sprint: Boolean(kb.sprint || externalMove.sprint),
      jump: false,
    };
  }
  function update(dt) {
    look.update(dt);
    if (activeTouches.size >= 2) {
      pinchForward *= Math.exp(-3.2 * Math.min(dt, 0.12));
      if (Math.abs(pinchForward) < 0.02) pinchForward = 0;
    } else if (pinchForward) {
      pinchForward *= Math.exp(-9 * Math.min(dt, 0.12));
      if (Math.abs(pinchForward) < 0.02) pinchForward = 0;
    }
    if (ghost) {
      camera.rotation.set(look.pitch, look.yaw, 0, 'YXZ');
      const { forward, strafe, sprint } = combinedMoveInput();
      flight.set(strafe, 0, -forward).applyQuaternion(camera.quaternion);
      flight.y += Number(keys.has('KeyE')) - Number(keys.has('KeyQ'));
      camera.position.addScaledVector(flight.normalize(), Math.min(dt, 0.12) * (sprint ? 9 : 3));
      confineCamera();
      return;
    }
    accumulated += Math.min(dt, 0.12);
    while (accumulated >= FIXED_STEP) {
      accumulated -= FIXED_STEP;
      const pos = physics.position();
      let input = combinedMoveInput();
      const hadRoute = route.length > 0;
      while (route.length && Math.hypot(route[0].x - pos.x, route[0].z - pos.z) < 0.1) route.shift();
      if (hadRoute && !route.length) onTarget?.(null, false);
      if (route.length) input = { forward: 1, yaw: Math.atan2(pos.x - route[0].x, pos.z - route[0].z) };
      physics.step(input);
      smooth.sample(physics.position());
      if (input.forward || input.strafe)
        root.rotation.y = input.yaw - Math.atan2(input.strafe || 0, input.forward || 0);
    }
    const p = smooth.render(accumulated / FIXED_STEP, dt, physics.grounded);
    root.position.copy(p);
    const step = Math.sin(physics.distance * 7) * Math.min(physics.actualSpeed, 1) * 0.43;
    legs.forEach((leg, i) => {
      leg.rotation.x = i ? step : -step;
      arms[i].rotation.x = -leg.rotation.x;
    });
    aim.set(p.x, p.y + (firstPerson ? WALK_EYE_HEIGHT : 1.12), p.z);
    upperBody.visible = !firstPerson;
    if (firstPerson) {
      // Reuse the main viewer's gait and look-down body visibility.
      setProjection(70, 1, 0.045);
      const bob = gait.sample(physics.distance, physics.actualSpeed, physics.grounded, dt, !reducedMotion.matches);
      camera.position.set(aim.x + Math.cos(look.yaw) * bob.side, aim.y + bob.up, aim.z - Math.sin(look.yaw) * bob.side);
      root.rotation.y = look.yaw;
      root.visible = look.pitch < -0.42;
      camera.rotation.set(look.pitch, look.yaw, 0, 'YXZ');
    } else {
      const pitch = T.MathUtils.clamp(0.28 - look.pitch, -0.25, 1.3);
      boomDirection.set(Math.sin(look.yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(look.yaw) * Math.cos(pitch));
      // Keep the automatic follow camera inside the room. A deliberate orbit still allows views behind an occluder.
      const hit = !orbiting && physics.world.castRay(boomRay, 3.9, false, undefined, undefined, physics.collider);
      const distance = hit ? Math.max(0.12, hit.timeOfImpact - 0.18) : 3.9;
      // Widen the framing when a rear wall brings the camera close to the traveler.
      setProjection(originalFov, originalZoom * T.MathUtils.clamp(distance / 2.8, 0.45, 1), originalNear);
      camera.position.copy(aim).addScaledVector(boomDirection, distance);
      confineCamera();
      camera.lookAt(aim);
    }
  }
  update(0);
  return {
    get physics() { return physics; },
    get isMoving() {
      const input = combinedMoveInput();
      return Boolean(input.forward || input.strafe || route.length || (ghost ?
        keys.has('KeyE') || keys.has('KeyQ') : !physics.grounded));
    },
    setMoveInput,
    resetToSpawn,
    rebuildAt(anchor) {
      const next = buildWalkingPhysics(world, anchor);
      next.distance += physics.distance;
      next.resets += physics.resets;
      next.collisions += physics.collisions;
      physics.dispose();
      physics = next;
      clearRoute();
      accumulated = 0;
      smooth.reset(next.position());
      update(0);
    },
    root,
    update,
    get firstPerson() { return firstPerson; },
    toggleView,
    toggleGhost,
    dispose() {
      setProjection(originalFov, originalZoom, originalNear);
      controller.abort();
      root.removeFromParent();
      disposeModelAssets(root);
      physics.dispose();
    },
  };
}
