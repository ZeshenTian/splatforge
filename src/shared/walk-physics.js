import RAPIER from '@dimforge/rapier3d-compat';

export const PLAYER = Object.freeze({ radius: .19, height: 1.72, eyeHeight: 1.6, stepHeight: .28, speed: 1.65, runSpeed: 2.8 });
export const FIXED_STEP = 1 / 60;
const halfSegment = PLAYER.height / 2 - PLAYER.radius;
const rotation = { x: 0, y: 0, z: 0, w: 1 };
let ready;
export function initPhysics() { return ready ||= RAPIER.init(); }

// Ground alignment happens in the raw OpenCV frame before the X-axis flip.
export function marblePoint(x, y, z, semantics = {}) {
  const scale = Number(semantics.metric_scale_factor) || 1;
  const offset = Number(semantics.ground_plane_offset) || 0;
  return { x: x * scale, y: offset - y * scale, z: -z * scale };
}

export class WalkingWorld {
  constructor(meshes) {
    this.world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    this.world.timestep = FIXED_STEP;
    this.placedObjectColliders = new Set();
    this.floorColliders = new Set();
    this.bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const { vertices, indices, role } of meshes) {
      const collider = this.world.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES));
      if (role === 'floor') this.floorColliders.add(collider.handle);
      this.extendBounds(vertices);
    }
    if (!Number.isFinite(this.bounds.minY)) throw new Error('碰撞模型为空，无法创建步行角色');
    this.world.step();
    this.controller = this.world.createCharacterController(.02);
    this.controller.setSlideEnabled(true);
    this.controller.setMaxSlopeClimbAngle(Math.PI / 4);
    this.controller.setMinSlopeSlideAngle(Math.PI / 3);
    this.controller.enableAutostep(PLAYER.stepHeight, .20, false);
    this.controller.enableSnapToGround(.35);
    this.horizontalVelocity = { x: 0, z: 0 };
    this.verticalVelocity = 0;
    this.grounded = false;
    this.distance = 0;
    this.actualSpeed = 0;
    this.collisions = 0;
    this.resets = 0;
    this.safePoints = [];
    this.airTime = 0;
    this.stableTime = 0;
    this.checkpointTime = 0;
    this.blockedTime = 0;
    this.blockedAnchor = null;
  }

  extendBounds(vertices) {
    for (let i = 0; i < vertices.length; i += 3) {
      for (const [axis, n] of [['X', 0], ['Y', 1], ['Z', 2]]) {
        this.bounds[`min${axis}`] = Math.min(this.bounds[`min${axis}`], vertices[i + n]);
        this.bounds[`max${axis}`] = Math.max(this.bounds[`max${axis}`], vertices[i + n]);
      }
    }
  }

  // Placed library objects join the same static collision world at runtime.
  // Handles let the editor move or delete an object without rebuilding the scene BVH.
  addMeshes(meshes) {
    const handles = [];
    for (const { vertices, indices } of meshes) {
      const collider = this.world.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES));
      handles.push(collider.handle);
      this.placedObjectColliders.add(collider.handle);
      this.extendBounds(vertices);
    }
    this.world.step();
    return handles;
  }

  removeMeshes(handles) {
    for (const handle of handles) {
      const collider = this.world.getCollider(handle);
      if (collider) this.world.removeCollider(collider, false);
      this.placedObjectColliders.delete(handle);
    }
    this.world.step();
  }

  // Cast only against installed furniture. The room mesh, player capsule and
  // editor preview are not furniture blockers on the chair transfer path.
  placedObjectBlocksPath(start, end, body, targetHandles) {
    if (!this.placedObjectColliders.size) return false;
    const center = { x: start.x, y: start.y + body.height / 2 + .04, z: start.z };
    const travel = { x: end.x - start.x, y: end.y - start.y, z: end.z - start.z };
    const capsule = new RAPIER.Capsule(body.height / 2 - body.radius, body.radius);
    return Boolean(this.world.castShape(center, rotation, travel, capsule, 0, 1, true,
      undefined, undefined, undefined, undefined, collider => this.placedObjectColliders.has(collider.handle) && !targetHandles?.has(collider.handle)));
  }

  shellBlocksWalk(start, end, body) {
    // Leave space under the capsule for the measured ground slope. The path
    // planner samples support separately at foot level on each short segment.
    const step = PLAYER.stepHeight;
    const height = body.height - step;
    const center = { x: start.x, y: start.y + step + height / 2, z: start.z };
    const travel = { x: end.x - start.x, y: end.y - start.y, z: end.z - start.z };
    const capsule = new RAPIER.Capsule(height / 2 - body.radius, body.radius);
    return Boolean(this.world.castShape(center, rotation, travel, capsule, 0, 1, true,
      undefined, undefined, this.collider, undefined, collider => !this.placedObjectColliders.has(collider.handle)));
  }

  seatedPartBlocked(center, orientation, halfSize, contactHandles, includeShell) {
    const shape = new RAPIER.Cuboid(halfSize.x, halfSize.y, halfSize.z);
    return Boolean(this.world.intersectionWithShape(center, orientation, shape,
      undefined, undefined, this.collider, undefined,
      collider => (includeShell || this.placedObjectColliders.has(collider.handle)) && !contactHandles.has(collider.handle)));
  }

  seatedMeshBlocked(vertices, indices, contactHandles, includeShell) {
    const shape = new RAPIER.TriMesh(vertices, indices);
    return Boolean(this.world.intersectionWithShape({x: 0, y: 0, z: 0}, rotation, shape,
      undefined, undefined, this.collider, undefined,
      collider => (includeShell || this.placedObjectColliders.has(collider.handle)) && !contactHandles.has(collider.handle)));
  }

  shellBlocksRay(origin, direction, distance) {
    const ray = new RAPIER.Ray(origin, direction);
    return Boolean(this.world.castRay(ray, distance, false, undefined, undefined, this.collider, undefined,
      collider => !this.placedObjectColliders.has(collider.handle)));
  }

  // Object placement needs reliable floor support across the footprint and free
  // space for the object's body; the player capsule is excluded from the query.
  canPlaceObject(x, y, z, radius, height) {
    for (const [dx, dz] of [[0, 0], [radius * .7, 0], [-radius * .7, 0], [0, radius * .7], [0, -radius * .7]]) {
      const floor = this.floorAt(x + dx, z + dz, y + .3, .6);
      if (floor === null || Math.abs(floor - y) > .12) return false;
    }
    let blocked = false;
    this.world.intersectionsWithShape(
      { x, y: y + height / 2 + .02, z }, rotation,
      new RAPIER.Cylinder(height / 2, radius),
      () => { blocked = true; return false; }, undefined, undefined, this.collider,
    );
    return !blocked;
  }

  floorAt(x, z, fromY = 1.4, distance = 8) {
    const ray = new RAPIER.Ray({ x, y: fromY, z }, { x: 0, y: -1, z: 0 });
    // Restrict ground queries to explicit floor colliders when present so low furniture is never mistaken for floor.
    const filter = this.floorColliders.size ? c => this.floorColliders.has(c.handle) : undefined;
    const hit = this.world.castRayAndGetNormal(ray, distance, true, undefined, undefined, this.collider, undefined, filter);
    if (!hit || hit.normal.y < .65) return null;
    return fromY - hit.timeOfImpact;
  }

  canStand(x, y, z) {
    let blocked = false;
    const center = { x, y: y + PLAYER.height / 2 + .06, z };
    this.world.intersectionsWithShape(center, rotation, new RAPIER.Capsule(halfSegment, PLAYER.radius), () => {
      blocked = true; return false;
    }, undefined, undefined, this.collider);
    if (blocked) return false;
    // Reject narrow railings, steep steps and unsupported spawn locations.
    for (const [dx, dz] of [[.22, 0], [-.22, 0], [0, .22], [0, -.22]]) {
      const floor = this.floorAt(x + dx, z + dz, y + .35, .70);
      if (floor === null || Math.abs(floor - y) > .22) return false;
    }
    return true;
  }

  findSpawn() {
    const candidates = [];
    for (let ring = 0; ring <= 14; ring++) {
      const steps = ring ? ring * 8 : 1;
      for (let i = 0; i < steps; i++) {
        const a = i / steps * Math.PI * 2, x = Math.cos(a) * ring * .65, z = Math.sin(a) * ring * .65;
        const y = this.floorAt(x, z);
        if (y === null || y > .85 || !this.canStand(x, y, z)) continue;
        candidates.push({ x, y, z, score: Math.hypot(x, z) + Math.abs(y) * 3 });
      }
      if (candidates.length >= 12) break;
    }
    candidates.sort((a, b) => a.score - b.score);
    if (!candidates.length) throw new Error('没有找到可安全站立的地面，请检查这个世界的碰撞模型。');
    const { x, y, z } = candidates[0];
    return { x, y, z };
  }

  spawn(feet = this.findSpawn()) {
    if (!this.canStand(feet.x, feet.y, feet.z)) throw new Error('出生点被障碍物占用');
    this.spawnPoint = { ...feet };
    this.safePoints = [{ ...feet }];
    this.placeAt(feet);
    for (let i = 0; i < 20; i++) this.step({});
    return this.position();
  }

  placeAt(feet) {
    const p = { x: feet.x, y: feet.y + PLAYER.height / 2 + .06, z: feet.z };
    if (!this.body) {
      this.body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z));
      this.collider = this.world.createCollider(RAPIER.ColliderDesc.capsule(halfSegment, PLAYER.radius), this.body);
    } else {
      this.body.setTranslation(p, true);
      this.body.setNextKinematicTranslation(p);
    }
    this.horizontalVelocity = { x: 0, z: 0 };
    this.verticalVelocity = 0;
    this.grounded = false;
    this.actualSpeed = 0;
    this.airTime = 0;
    this.stableTime = 0;
    this.checkpointTime = 0;
    this.blockedTime = 0;
    this.blockedAnchor = null;
    this.lastGroundHeight = feet.y;
    this.world.step();
  }

  supportsMovement(feet, supportHeight, dx, dz) {
    const x = feet.x + dx, z = feet.z + dz;
    const isFloor = floor => floor !== null && floor >= supportHeight - .60;
    if (isFloor(this.floorAt(x, z, supportHeight + .35, 1.2))) return true;
    // The capsule can be supported beside its center on rough mesh edges.
    // Require two nearby, similarly high foot contacts before allowing movement.
    const samples = [], radius = .15;
    for (let i = 0; i < 16; i++) {
      const angle = i * Math.PI / 8, nx = Math.cos(angle), nz = Math.sin(angle);
      const floor = this.floorAt(x + nx * radius, z + nz * radius, supportHeight + .35, 1.2);
      if (isFloor(floor)) samples.push({ floor, nx, nz, index: i });
    }
    if (!samples.some((sample, i) => samples.slice(i + 1).some(other => Math.abs(other.floor - sample.floor) <= .15))) return false;
    // Opposite foot contacts bridge a small mesh crack without permitting
    // the two contacts on the same side of a cliff to move us farther out.
    if (samples.some(sample => samples.some(other => Math.abs(other.index - sample.index) === 8 && Math.abs(other.floor - sample.floor) <= .15))) return true;
    // A footprint overhang is valid only when walking toward its support or
    // tangentially beside it, never farther out over the unsupported edge.
    const normal = samples.reduce((sum, sample) => ({ x: sum.x + sample.nx, z: sum.z + sample.nz }), { x: 0, z: 0 });
    return dx * normal.x + dz * normal.z >= -1e-6;
  }

  recoverIfUnsafe() {
    const p = this.position(), b = this.bounds;
    const outside = !Object.values(p).every(Number.isFinite) || p.y < b.minY - 3 || p.x < b.minX - 2 || p.x > b.maxX + 2 || p.z < b.minZ - 2 || p.z > b.maxZ + 2;
    // A capsule can be wedged on a steep pit rim and still report grounded.
    // Recover only after sustained blocked input with no reliable foot support;
    // ordinary walls and safe cliff edges remain ordinary movement constraints.
    const wedged = this.grounded && this.blockedTime >= .6 && !this.supportsMovement(p, this.lastGroundHeight, 0, 0);
    if (!outside && p.y >= this.lastGroundHeight - .8 && this.airTime < 1.6 && !wedged) return false;
    this.recoveryReason = wedged ? 'wedged' : 'fall';
    const candidates = [...this.safePoints].reverse().concat(this.spawnPoint);
    const safe = candidates.find(point => this.canStand(point.x, point.y, point.z));
    if (!safe) throw new Error('无法找到安全落脚点，请重新进入这个世界');
    this.placeAt(safe);
    this.resets++;
    return true;
  }

  recordGround() {
    if (!this.grounded) { this.stableTime = 0; return; }
    // Small stairs can descend continuously without providing a wide, flat checkpoint.
    const p = this.position();
    this.lastGroundHeight = p.y;
    this.stableTime += FIXED_STEP;
    this.checkpointTime += FIXED_STEP;
    if (this.stableTime < .2 || this.checkpointTime < .25) return;
    this.checkpointTime = 0;
    const previous = this.safePoints.at(-1);
    if (previous && Math.hypot(p.x - previous.x, p.z - previous.z) < .4) return;
    const floor = this.floorAt(p.x, p.z, p.y + .15, .4);
    if (floor === null || !this.canStand(p.x, floor, p.z)) return;
    this.safePoints.push({ x: p.x, y: floor, z: p.z });
    if (this.safePoints.length > 12) this.safePoints.shift();
  }

  stop() {
    this.horizontalVelocity.x = 0;
    this.horizontalVelocity.z = 0;
    this.actualSpeed = 0;
    this.blockedTime = 0;
    this.blockedAnchor = null;
  }

  position() {
    const p = this.body.translation();
    return { x: p.x, y: p.y - PLAYER.height / 2, z: p.z };
  }

  step({ forward = 0, strafe = 0, yaw = 0, sprint = false, jump = false } = {}, canAdvance) {
    if (!this.body) return;
    if (this.recoverIfUnsafe()) return true;
    const length = Math.max(1, Math.hypot(forward, strafe));
    const speed = sprint ? PLAYER.runSpeed : PLAYER.speed;
    if (jump && this.grounded) this.verticalVelocity = 4.1;
    else if (this.grounded && this.verticalVelocity < 0) this.verticalVelocity = -1;
    this.verticalVelocity = Math.max(-16, this.verticalVelocity - 9.81 * FIXED_STEP);
    const targetVelocity = {
      x: (strafe * Math.cos(yaw) - forward * Math.sin(yaw)) / length * speed,
      z: (-forward * Math.cos(yaw) - strafe * Math.sin(yaw)) / length * speed,
    };
    const vx = targetVelocity.x - this.horizontalVelocity.x, vz = targetVelocity.z - this.horizontalVelocity.z;
    const change = Math.hypot(vx, vz);
    const acceleration = forward || strafe ? 10 : 15;
    const fraction = change ? Math.min(1, acceleration * FIXED_STEP / change) : 1;
    this.horizontalVelocity.x += vx * fraction;
    this.horizontalVelocity.z += vz * fraction;
    const desired = { x: this.horizontalVelocity.x * FIXED_STEP, z: this.horizontalVelocity.z * FIXED_STEP, y: this.verticalVelocity * FIXED_STEP };

    // A jump or a missed ground contact must not bypass protection over a deep drop.
    if (desired.x || desired.z) {
      const feet = this.position();
      const supportHeight = this.lastGroundHeight;
      const supported = (dx, dz) => (!canAdvance || canAdvance(feet, dx, dz)) && this.supportsMovement(feet, supportHeight, dx, dz);
      if (!supported(desired.x, desired.z)) {
        // Preserve supported tangential movement instead of freezing both axes.
        // Never restore the rejected component or increase the requested speed.
        const canMoveX = desired.x !== 0 && supported(desired.x, 0);
        const canMoveZ = desired.z !== 0 && supported(0, desired.z);
        if (canMoveX && (!canMoveZ || Math.abs(desired.x) >= Math.abs(desired.z))) desired.z = 0;
        else if (canMoveZ) desired.x = 0;
        else { desired.x = 0; desired.z = 0; }
      }
    }
    this.controller.computeColliderMovement(this.collider, desired, undefined, undefined, c => c.handle !== this.collider.handle);
    const movement = this.controller.computedMovement();
    const p = this.body.translation();
    this.body.setNextKinematicTranslation({ x: p.x + movement.x, y: p.y + movement.y, z: p.z + movement.z });
    this.grounded = this.controller.computedGrounded();
    this.collisions = this.controller.numComputedCollisions();
    // A curb can cancel descent for several frames before the controller
    // reports grounded. Carrying that blocked velocity pins the capsule
    // against the edge until the airtime check treats it as a fall.
    const verticalBlocked = desired.y > 0 ? movement.y < desired.y * .5 : movement.y > desired.y * .5;
    if (verticalBlocked) this.verticalVelocity = 0;
    this.actualSpeed = Math.hypot(movement.x, movement.z) / FIXED_STEP;
    this.distance += this.actualSpeed * FIXED_STEP;
    this.world.step();
    this.airTime = this.grounded ? 0 : this.airTime + FIXED_STEP;
    // Rim contacts can oscillate with nonzero speed while making no progress.
    // Measure movement across a small area instead of trusting per-frame speed.
    if (!this.grounded || !(forward || strafe)) {
      this.blockedTime = 0;
      this.blockedAnchor = null;
    } else {
      const feet = this.position(), anchor = this.blockedAnchor;
      if (!anchor || Math.hypot(feet.x - anchor.x, feet.z - anchor.z) > .03) {
        this.blockedAnchor = feet;
        this.blockedTime = 0;
      } else this.blockedTime += FIXED_STEP;
    }
    if (this.recoverIfUnsafe()) return true;
    this.recordGround();
    return false;
  }

  dispose() { this.world.free(); }
}
