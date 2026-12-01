import test from 'node:test';
import assert from 'node:assert/strict';
import { Box3, BoxGeometry, DoubleSide, Group, Mesh, MeshBasicMaterial, PlaneGeometry, Vector3 } from 'three';
import { buildAutoColliders } from '../src/auto-collider.js';
import { chooseSceneEntryView, estimateGroundPlane, estimateSceneUp } from '../src/scene-leveling.js';
import { extractCollisionMeshes } from '../src/shared/mesh-world.js';
import { initPhysics, WalkingWorld } from '../src/shared/walk-physics.js';

function surveyedSurface(height, extras=[]) {
  const coordinates=[];
  for (let z=-4;z<=4;z+=.07) for (let x=-5;x<=5;x+=.07) coordinates.push(x,height(x,z),z);
  return new Float32Array(coordinates.concat(extras));
}

test('a noisy 15° floor is level to within one degree and rests at zero',()=>{
  const slope=Math.tan(Math.PI/12);
  const samples=surveyedSurface((x,z)=>2+x*slope+.008*Math.sin(8*x+6*z), [400,-300,200]);
  const fit=estimateGroundPlane(samples);
  assert.ok(fit.applied);
  const measured=new Vector3(-slope,1,0).normalize().transformDirection(fit.levelMatrix);
  assert.ok(measured.angleTo(new Vector3(0,1,0)) < Math.PI/180);
  assert.ok(Math.abs(new Vector3(0,2,0).applyMatrix4(fit.levelMatrix).y)<.02);
  assert.deepEqual(estimateGroundPlane(samples).levelMatrix.elements,fit.levelMatrix.elements);
});

test('open inverted courtyard votes for a ceiling-height floor from geometry',()=>{
  const extras=[];
  // Distributed plants and posts have irregular upper surfaces. Their broad,
  // flat support is above the plants when this survey is inverted.
  for (let z=-4;z<=4;z+=.06) for (let x=-5;x<=5;x+=.06)
    extras.push(x,-.5-Math.abs(Math.sin(1.5*x)*Math.cos(2*z))*2,z);
  assert.equal(estimateSceneUp(surveyedSurface(()=>0,extras),{fileName:'scan.ply'}).flipUp,true);
});

test('rolling mountain terrain is not rotated into an artificial flat plane',()=>{
  const samples=surveyedSurface((x,z)=>.20*x+Math.sin(1.3*x)*.8+Math.cos(1.7*z)*.55);
  assert.equal(estimateGroundPlane(samples).applied,false);
});

test('entry stays in the larger connected floor, clear of the wall, facing inward',()=>{
  const material=new MeshBasicMaterial({side:DoubleSide});
  const floor=(size,x)=>{
    const mesh=new Mesh(new PlaneGeometry(size,size),material);
    mesh.rotation.x=-Math.PI/2; mesh.position.x=x; mesh.updateMatrixWorld(true);
    return mesh;
  };
  const large=floor(10,0), island=floor(2,8);
  const wall=new Mesh(new BoxGeometry(2,3,2),material);
  wall.position.set(0,1.5,0);wall.updateMatrixWorld(true);
  const bounds=new Box3(new Vector3(-5,0,-5),new Vector3(9,3,5));
  const view=chooseSceneEntryView({bounds,floorMeshes:[large,island],wallMeshes:[wall]});
  assert.ok(view && view.spawn.x < 5);
  assert.ok(Math.hypot(view.spawn.x,view.spawn.z)>1);
  assert.equal(view.position.y-view.spawn.y,1.5);
  assert.equal(view.target.x,2);
});


test('world v1 preserves optional metric safe bounds and rejects an inverted zone', async () => {
  const { readWorldSource, writeWorldBundle } = await import('../src/files.js');
  const safeBounds = { minX: -2, maxX: 4, minZ: -7, maxZ: 1 };
  const input = { background: new File([new Uint8Array(32)], 'scan.splat'),
    collider: new Uint8Array([1]), matrix: [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1], props: [] };
  async function reload(settings) {
    return readWorldSource(new File([await writeWorldBundle(settings)], 'scene.world.zip'));
  }
  assert.equal((await reload(input)).manifest.safeBounds, undefined);
  assert.deepEqual((await reload({ ...input, safeBounds })).manifest.safeBounds, safeBounds);
  await assert.rejects(reload({ ...input, safeBounds: { ...safeBounds, minX: 5 } }), /安全区/);
});

test('safe-zone fences stay on world-space bounds after calibration and are replaced cleanly', async () => {
  const { Group } = await import('three');
  const { setSceneSafeZone } = await import('../src/scene-safezone.js');
  const transform = new Group(), colliders = new Group();
  transform.rotation.z = .24;
  transform.scale.setScalar(1.7);
  transform.position.set(2,.7,1);
  transform.updateMatrix();
  colliders.applyMatrix4(transform.matrix);
  const world = {transform, colliders, coreBounds: new Box3(new Vector3(-3,0,-3),new Vector3(3,3,3))};
  const b = {minX:-2,maxX:1,minZ:-1,maxZ:3};
  setSceneSafeZone(world,b);
  const walls = world.colliders.children;
  assert.equal(walls.length,4);
  const leftWall = new Box3().setFromObject(walls[0],true);
  assert.ok(Math.abs(leftWall.max.x-b.minX)<1e-5);
  assert.ok(walls.every(w=>w.userData.safeZoneWall && w.userData.role==='wall' && !w.visible));
  setSceneSafeZone(world,{...b,minX:-1});
  assert.equal(walls.length,4);
  setSceneSafeZone(world,null);
  assert.equal(walls.length,0);
  assert.equal(world.safeBounds,null);
});

test('a thin lintel and low threshold do not close the gap between two real walls',()=>{
  const points=[];
  for (let x=-3;x<=3;x+=.055) for (let z=-2;z<=2;z+=.055) points.push(x,0,z);
  for (let x=-3;x<=3;x+=.035) {
    if (Math.abs(x)>.65) {
      for (let y=.08;y<=2.5;y+=.055) points.push(x,y,0);
    } else {
      // A blurred door edge yields many votes, all from a thin horizontal band.
      for (let i=0;i<22;i++) points.push(x,.48+.02*Math.sin(i),0);
      points.push(x,2.12,0);
    }
  }
  const {wallBoxes,floorGeometry,wallGeometry}=buildAutoColliders(Float32Array.from(points),{separateWalls:true});
  const blocks=x=>wallBoxes.some(({center:[cx,,cz],dimensions:[w,,d]})=>
    Math.abs(cx-x)<=w/2 && Math.abs(cz)<=d/2+.001);
  assert.equal(wallGeometry,null);
  assert.ok(blocks(-1.8)&&blocks(1.8));
  assert.ok(!blocks(0)&&!blocks(-.3)&&!blocks(.3));
  assert.ok(wallBoxes.every(wall=>wall.layer===0));
  floorGeometry.dispose();
});

test('the setup height reference measures 1.7 metres and stands at y=0', async () => {
  const {createHeightReference} = await import('../src/walking.js');
  const reference = createHeightReference();
  const bounds = new Box3().setFromObject(reference, true);
  assert.ok(Math.abs(bounds.min.y) < 1e-5);
  assert.ok(Math.abs(bounds.max.y - 1.7) < 1e-5);
});

test('scene baking rotates directional RGB with geometry for both packed and native SH3 encoders', async () => {
  const { gunzipSync } = await import('node:zlib');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { Matrix4, Color, Quaternion } = await import('three');
  const { PackedSplats, defines, writeSpz } = await import('@sparkjsdev/spark');
  const { bakeSceneSpz } = await import('../src/scene-bake.js');
  const packed = new PackedSplats({ maxSplats: 1, splatEncoding: defines.DEFAULT_SPLAT_ENCODING });
  try {
    packed.pushSplat(new Vector3(0, 1, 0), new Vector3(.1, .2, .3), new Quaternion(), 1, new Color(.5, .6, .7));
    for (let band = 1; band <= 3; band++) packed.ensureSplatsSh(band, 1).fill(0x19372546);
    // Spark 2.2 starts its WASM module on import and exposes no ready promise
    // for the synchronous writer. Wait only for that specific initialization.
    const timeout = Date.now() + 10000;
    let nativeInput;
    while (!nativeInput) {
      try { nativeInput = writeSpz(packed, 3, 12).fileBytes; }
      catch (error) {
        if (!(error instanceof TypeError) || !/undefined.*packedsplats_to_gsplatarray/.test(error.message) || Date.now() > timeout)
          throw error;
        await delay(10);
      }
    }
    const bounds = new Box3(new Vector3(-2, -2, -2), new Vector3(2, 2, 2));
    // Real harmonics' parity when the scene rotates 180° about X (y,z → -y,-z).
    const signs = [-1, -1, 1, -1, 1, 1, -1, 1, -1, 1, -1, -1, 1, -1, 1];
    for (const name of ['scan.ply', 'scan.spz']) {
      const world = { background: new File([nativeInput], name), visual: { packedSplats: packed }, coreBounds: bounds };
      const run = async matrix => gunzipSync(new Uint8Array(await (await bakeSceneSpz(world, matrix)).arrayBuffer()));
      const before = await run(new Matrix4());
      const turned = await run(new Matrix4().makeRotationX(Math.PI));
      assert.equal(turned.readUInt32LE(8), 1);
      assert.equal(turned[12], 3);
      assert.equal(turned.readIntLE(19, 3), -before.readIntLE(19, 3));
      const coefficients = before.subarray(35);
      assert.equal(coefficients.length, 45);
      for (const offset of [0, 9, 24]) assert.notEqual(coefficients[offset], 128);
      for (let i = 0; i < 45; i++) {
        const expected = Math.max(0, Math.min(255, 128 + signs[Math.floor(i / 3)] * (coefficients[i] - 128)));
        assert.equal(turned[35 + i], expected, name + ' directional coefficient ' + i);
      }
    }
  } finally {
    packed.dispose();
  }
});

test('sparse 24x26m 10-degree hillside builds a hole-free walkable road and keeps low obstacles at true height', async () => {
  const slope = Math.tan((10 * Math.PI) / 180);
  const points = [];
  // 24m x 26m 10-degree sloped road with sparse single-point patches and small interior voids.
  for (let ix = -60; ix <= 60; ix++) {
    for (let iz = -65; iz <= 65; iz++) {
      const x = ix * 0.2;
      const z = iz * 0.2;
      // Leave intentional sparse holes in the middle of the road (up to ~0.7m wide).
      const inHole1 = Math.abs(x - 0.5) < 0.35 && Math.abs(z - 1.5) < 0.35;
      const inHole2 = Math.abs(x + 1.2) < 0.32 && Math.abs(z + 3.0) < 0.32;
      if (inHole1 || inHole2) continue;
      // Make a sparse strip with half the samples so cells only get 1 point.
      if (Math.abs(x - 0.0) < 1.2 && Math.abs(z + 6.0) < 1.2 && (ix + iz) % 2 !== 0) continue;
      points.push(x, -z * slope, z);
    }
  }
  // Place a 0.85m-tall low obstacle (desk / hood height) on the left side of the road.
  for (let x = -7.0; x <= -5.0; x += 0.1) {
    for (let z = -2.0; z <= 0.0; z += 0.1) {
      const base = -z * slope;
      for (let h = 0.15; h <= 0.85; h += 0.08) points.push(x, base + h, z);
    }
  }
  const generated = buildAutoColliders(Float32Array.from(points), { separateWalls: true });
  assert.ok(generated.floorGeometry, 'expected generated floor');
  assert.ok(generated.stats.cols > 70 && generated.stats.rows > 70, JSON.stringify(generated.stats));
  assert.ok(generated.wallBoxes.length >= 1, 'expected low obstacle wall box');
  for (const box of generated.wallBoxes) {
    // Low 0.85m obstacle must NOT be stretched into a 2.2m full-height wall.
    assert.ok(box.dimensions[1] <= 1.35, `expected low box height <= 1.35m, got ${box.dimensions[1]}`);
  }
  const group = new Group();
  const floorMesh = new Mesh(generated.floorGeometry);
  floorMesh.userData.role = 'floor';
  group.add(floorMesh);
  for (const { center, dimensions } of generated.wallBoxes) {
    const wall = new Mesh(new BoxGeometry(...dimensions).translate(...center));
    wall.userData.role = 'wall';
    group.add(wall);
  }
  group.updateMatrixWorld(true);
  await initPhysics();
  const physics = new WalkingWorld(extractCollisionMeshes(group));
  try {
    // Verify the intentional interior holes were filled with continuous walkable road.
    assert.notEqual(physics.floorAt(0.5, 1.5, -1.5 * slope + 1.0, 2.5), null);
    assert.notEqual(physics.floorAt(-1.2, -3.0, 3.0 * slope + 1.0, 2.5), null);
    assert.notEqual(physics.floorAt(0.0, -6.0, 6.0 * slope + 1.0, 2.5), null);
    // Verify exterior void beyond road edge is NOT filled.
    assert.equal(physics.floorAt(13.5, 0, 2.0, 6.0), null);
    // Walk continuously 10m along the center of the sloped road with zero resets.
    const startZ = 6.0;
    physics.spawn({ x: 0, y: -startZ * slope, z: startZ });
    for (let i = 0; i < 420; i++) physics.step({ forward: 1, yaw: 0 });
    const end = physics.position();
    assert.ok(startZ - end.z > 8.0, `expected > 8m walk along hillside, got ${startZ - end.z}`);
    assert.equal(physics.resets, 0);
  } finally {
    physics.dispose();
    for (const mesh of group.children) mesh.geometry.dispose();
  }
});
