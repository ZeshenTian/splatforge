import { Box3, Matrix4, Quaternion, Raycaster, Vector3 } from 'three';
import { colliderProxy } from './shared/ciw-collider-bvh.js';
import { computeCoreBounds } from './geometry.js';

const up = new Vector3(0, 1, 0);
const down = new Vector3(0, -1, 0);
const radians = Math.PI / 180;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Each occupied column contributes one vote. Dense foliage, furniture or sky
// splats should not outweigh a broad but sparsely photographed floor.
function floorSamples(samples, bounds, sign) {
  const bins = new Map(), size = bounds.getSize(new Vector3());
  if (size.x <= 0 || size.z <= 0) return [];
  const padding = Math.max(size.y * .15, .01);
  for (let i = 0; i + 2 < samples.length; i += 3) {
    const x = samples[i], y = samples[i+1], z = samples[i+2];
    if (!Number.isFinite(y) || y < bounds.min.y - padding || y > bounds.max.y + padding) continue;
    const u = Math.floor(22 * (x - bounds.min.x) / size.x);
    const v = Math.floor(22 * (z - bounds.min.z) / size.z);
    if (!(u >= 0 && u < 22 && v >= 0 && v < 22)) continue;
    const key = u + 22 * v;
    if (!bins.has(key)) bins.set(key, []);
    bins.get(key).push(new Vector3(x, sign*y, z));
  }
  const points = [];
  for (const cell of bins.values()) {
    if (cell.length < 3) continue;
    cell.sort((a,b) => a.y-b.y);
    points.push(cell[Math.floor((cell.length-1)*.14)]);
  }
  return points;
}

function fitSupport(points, bounds) {
  const size = bounds.getSize(new Vector3());
  const extent = Math.min(size.x, size.z);
  const epsilon = clamp(extent * .009, .004, .09);
  const normal = new Vector3(), side = new Vector3();
  let seed = 314159, best = [], winner = new Vector3(0,1,0), constant = 0;
  const pick = () => points[Math.floor(((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296) * points.length)];
  for (let i = 0; points.length >= 9 && i < 224; i++) {
    const a = pick(), b = pick(), c = pick();
    normal.subVectors(b,a).cross(side.subVectors(c,a));
    if (normal.length() < extent*extent*.008) continue;
    normal.normalize();
    if (normal.y < 0) normal.negate();
    if (normal.y < Math.cos(32*radians)) continue;
    const h = normal.dot(a);
    const inliers = points.filter(p => Math.abs(normal.dot(p)-h) < epsilon);
    if (inliers.length > best.length) {
      best = inliers;
      winner.copy(normal);
      constant = h;
    }
  }
  if (best.length) {
    // Least squares y = ax + bz + c on the broad support, centered for stability.
    const mean = best.reduce((s,p)=>s.add(p),new Vector3()).divideScalar(best.length);
    let xx=0, xz=0, zz=0, xy=0, zy=0;
    for (const p of best) {
      const x=p.x-mean.x, y=p.y-mean.y, z=p.z-mean.z;
      xx+=x*x; xz+=x*z; zz+=z*z; xy+=x*y; zy+=z*y;
    }
    const det = xx*zz-xz*xz;
    if (det>1e-12) winner.set(-(xy*zz-zy*xz)/det,1,-(zy*xx-xy*xz)/det).normalize();
    constant = winner.dot(mean);
  }
  const spread = new Box3().setFromPoints(best).getSize(new Vector3());
  const fraction = best.length / Math.max(1,points.length);
  const coverage = Math.min(spread.x/Math.max(size.x,1e-6),spread.z/Math.max(size.z,1e-6));
  return {normal:winner, constant, fraction, coverage, inliers:best.length, columns:points.length};
}

export function estimateSceneUp(samples, {fileName='', coreBox, rawUpHint=1, enclosed=false, panorama=false}={}) {
  const bounds = coreBox ?? computeCoreBounds(samples).box;
  if (panorama) return {flipUp:rawUpHint<0,confidence:.92,reason:'sky hemisphere'};
  const opencv = /\.(?:splat|ksplat)$/i.test(fileName);
  const floor = fitSupport(floorSamples(samples,bounds,1),bounds);
  const ceiling = fitSupport(floorSamples(samples,bounds,-1),bounds);
  const strength = fit => fit.fraction * fit.coverage * Math.min(1,fit.inliers / 40);
  const delta = strength(ceiling)-strength(floor);
  // Floor and ceiling often both fit, particularly indoors; defer ambiguous
  // support to the acquisition convention rather than flipping on a tie.
  const strong = Math.abs(delta) > (opencv || /\.spz$/i.test(fileName) ? .48 : .18);
  if (strong) return {flipUp:delta>0,confidence:.8+Math.min(.15,Math.abs(delta)/8),reason:'broad support plane'};
  const flipUp = opencv || (!/\.spz$/i.test(fileName) && enclosed && rawUpHint<0);
  return {flipUp,confidence:.66,reason:opencv?'OpenCV axis convention':'scan up direction'};
}

export function estimateGroundPlane(samples,{coreBox}={}) {
  const bounds = coreBox ?? computeCoreBounds(samples).box;
  const fit = fitSupport(floorSamples(samples,bounds,1),bounds);
  const tilt = Math.acos(clamp(fit.normal.y,-1,1)) / radians;
  const applied = fit.inliers >= 16 && fit.coverage >= .54 && fit.fraction >= .38 && tilt >= 2.5 && tilt <= 30;
  const levelMatrix = new Matrix4();
  if (applied) {
    levelMatrix.makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(fit.normal,up));
    levelMatrix.setPosition(0,-fit.constant,0);
  }
  return {...fit, levelMatrix, applied, degrees:applied ? tilt : 0, confidence:fit.fraction};
}

// Sample connected spans of the lowest walkable floor. Room-size meshes often
// include an upper storey or a roof; the first downward-ray hit may be either.
export function chooseSceneEntryView({bounds, floorMeshes, wallMeshes=[], eyeHeight=1.5, samples, matrix}) {
  if (!floorMeshes?.length || !bounds || bounds.isEmpty()) return null;
  const size = bounds.getSize(new Vector3()), center = bounds.getCenter(new Vector3());
  const floorBounds = new Box3();
  for (const mesh of floorMeshes) floorBounds.expandByObject(mesh);
  const area = bounds.clone().intersect(floorBounds);
  if (area.max.x <= area.min.x || area.max.z <= area.min.z) return null;
  // Use the main viewer's cached BVH for repeated sightline queries on
  // detailed authored shells. Small automatic boxes need no spatial index.
  const queryMesh = mesh => {
    if ((mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count) < 12000) return mesh;
    const proxy = colliderProxy(mesh);
    proxy.matrixWorld.copy(mesh.matrixWorld);
    return proxy;
  };
  floorMeshes = floorMeshes.map(queryMesh);
  wallMeshes = wallMeshes.map(queryMesh);
  const nx=15, nz=15, dx=(area.max.x-area.min.x)/nx, dz=(area.max.z-area.min.z)/nz;
  const ray = new Raycaster(), eye = new Vector3(), direction = new Vector3();
  const cells = Array(nx*nz).fill(null);
  for (let z=0;z<nz;z++) for (let x=0;x<nx;x++) {
    const px=area.min.x+(x+.5)*dx, pz=area.min.z+(z+.5)*dz;
    ray.ray.origin.set(px,floorBounds.max.y+1,pz);
    ray.ray.direction.copy(down);
    ray.far=Infinity;
    const hits=ray.intersectObjects(floorMeshes,false);
    const floor=hits.at(-1)?.point;
    if (!floor || hits.some(hit=>hit.point.y>floor.y+.12 && hit.point.y<floor.y+eyeHeight+.2)) continue;
    eye.copy(floor);
    eye.y+=eyeHeight*.65;
    ray.ray.origin.copy(eye);
    ray.far=.36;
    const blocked = [0,Math.PI/2,Math.PI,Math.PI*1.5].some(angle=>{
      ray.ray.direction.set(Math.sin(angle),0,Math.cos(angle));
      return ray.intersectObjects(wallMeshes,false).length>0;
    });
    if (!blocked) cells[z*nx+x]=floor;
  }
  let biggest=[];
  const visited=new Set();
  for (let i=0;i<cells.length;i++) {
    if (!cells[i] || visited.has(i)) continue;
    const group=[i];
    visited.add(i);
    for (let at=0;at<group.length;at++) {
      const current=group[at], x=current%nx;
      const neighbors=[current-nx,current+nx];
      if (x>0) neighbors.push(current-1);
      if (x<nx-1) neighbors.push(current+1);
      for (const n of neighbors) {
        if (cells[n] && !visited.has(n) && Math.abs(cells[n].y-cells[current].y)<.5) {
          visited.add(n);
          group.push(n);
        }
      }
    }
    if (group.length>biggest.length) biggest=group;
  }
  let best=null, score=-Infinity;
  const localPoints=[], point=new Vector3();
  if (samples) {
    const stride=Math.max(1,Math.floor(samples.length/(3*1600)));
    for (let i=0;i<samples.length;i+=stride*3) {
      point.fromArray(samples,i);
      if (matrix) point.applyMatrix4(matrix);
      localPoints.push(point.clone());
    }
  }
  for (const i of biggest) {
    const floor=cells[i];
    eye.copy(floor); eye.y+=eyeHeight;
    const target=new Vector3(center.x,eye.y-.08,center.z);
    direction.subVectors(target,eye);
    const distance=direction.length();
    if (distance<.1) continue;
    direction.normalize();
    ray.set(eye,direction);
    ray.far=Math.min(distance,6);
    const clearance=ray.intersectObjects(wallMeshes,false)[0]?.distance ?? ray.far;
    const radius=Math.max(.15,Math.min(size.x,size.z)*.22);
    const ring=Math.abs(distance/radius-1);
    // The collision shell may miss a roof or fine branches at eye level.
    let nearby=0;
    for (const p of localPoints) if (p.distanceToSquared(eye)<.65*.65) nearby++;
    const s=Math.min(clearance,3)-Math.min(ring,5)*.65-Math.min(nearby,30)*.3;
    if (s>score) {
      score=s;
      best={spawn:floor.clone(),position:eye.clone(),target};
    }
  }
  return best;
}
