import { BoxGeometry, BufferGeometry, DoubleSide, Group, LineBasicMaterial, LineLoop, Matrix4, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { collisionMesh } from './geometry.js';
import { isValidSafeBounds } from './files.js';

const minSpan = 1.2;
const edges = ['minX', 'maxX', 'minZ', 'maxZ'];

function fullBounds(world) {
  const box = world.coreBounds.clone().applyMatrix4(world.transform.matrix);
  const center = box.getCenter(new Vector3());
  const halfX = Math.max(minSpan / 2, (box.max.x - box.min.x) / 2);
  const halfZ = Math.max(minSpan / 2, (box.max.z - box.min.z) / 2);
  return {minX: center.x-halfX, maxX: center.x+halfX, minZ: center.z-halfZ, maxZ: center.z+halfZ};
}

function corners({minX, maxX, minZ, maxZ}) {
  return [[minX,minZ], [maxX,minZ], [maxX,maxZ], [minX,maxZ]].map(([x,z]) => new Vector3(x,0,z));
}

export function setSceneSafeZone(world, bounds) {
  if (bounds && !isValidSafeBounds(bounds)) throw new Error('安全区范围无效');
  for (const mesh of world.colliders.children.filter(mesh => mesh.userData.safeZoneWall)) {
    world.colliders.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.dispose();
  }
  world.safeBounds = bounds && {...bounds};
  if (!bounds) return;
  const box = world.coreBounds.clone().applyMatrix4(world.transform.matrix);
  const bottom = Math.min(box.min.y, 0) - 2, top = Math.max(box.max.y, 0) + 3;
  const {minX,maxX,minZ,maxZ} = bounds;
  const cx = (minX+maxX)/2, cz = (minZ+maxZ)/2, width = maxX-minX, depth = maxZ-minZ;
  const thickness = .08;
  const inverse = world.transform.matrix.clone().invert();
  for (const [x,z,w,d] of [
    [minX-thickness/2,cz,thickness,depth], [maxX+thickness/2,cz,thickness,depth],
    [cx,minZ-thickness/2,width+2*thickness,thickness], [cx,maxZ+thickness/2,width+2*thickness,thickness],
  ]) {
    const geometry = new BoxGeometry(w,top-bottom,d);
    geometry.translate(x,(bottom+top)/2,z).applyMatrix4(inverse);
    const mesh = collisionMesh(geometry,'wall');
    mesh.name = 'Safe zone fence';
    mesh.visible = false;
    mesh.userData.safeZoneWall = true;
    world.colliders.add(mesh);
  }
  world.colliders.updateWorldMatrix(true,true);
}

export function bindSafeZone(overlay, onChange) {
  const toggle = document.getElementById('safeZoneToggle');
  const fields = document.getElementById('safeZoneEdges');
  const inputs = edges.map(edge => document.getElementById('safe' + edge[0].toUpperCase() + edge.slice(1)));
  const guide = new Group();
  const geometry = new BufferGeometry().setFromPoints(corners({minX:-1,maxX:1,minZ:-1,maxZ:1}));
  const fillGeometry = geometry.clone().setIndex([0,1,2,0,2,3]);
  const fill = new Mesh(fillGeometry,new MeshBasicMaterial({color:0x159687,transparent:true,opacity:.11,depthWrite:false,side:DoubleSide}));
  const line = new LineLoop(geometry,new LineBasicMaterial({color:0x087e78,depthTest:false}));
  guide.add(fill,line);
  guide.visible = false;
  overlay.add(guide);

  let activeWorld, localCorners;
  const lastMatrix = new Matrix4();
  function anchor(bounds) {
    const inverse = activeWorld.transform.matrix.clone().invert();
    localCorners = bounds && corners(bounds).map(p=>p.applyMatrix4(inverse));
  }
  function refresh(world) {
    const changed = activeWorld !== world;
    activeWorld = world;
    if (changed) {
      anchor(world.safeBounds);
      if (world.safeBounds && !world.colliders.children.some(mesh=>mesh.userData.safeZoneWall)) setSceneSafeZone(world,world.safeBounds);
    } else if (localCorners && !world.transform.matrix.equals(lastMatrix)) {
      const positions = localCorners.map(p=>p.clone().applyMatrix4(world.transform.matrix));
      const xs = positions.map(p=>p.x), zs = positions.map(p=>p.z);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
      const dx = Math.max(0,minSpan-(maxX-minX))/2, dz = Math.max(0,minSpan-(maxZ-minZ))/2;
      setSceneSafeZone(world,{minX:minX-dx,maxX:maxX+dx,minZ:minZ-dz,maxZ:maxZ+dz});
    }
    lastMatrix.copy(world.transform.matrix);
    const b = world.safeBounds;
    toggle.setAttribute('aria-pressed',String(Boolean(b)));
    fields.hidden = !b;
    guide.visible = Boolean(b) && !document.getElementById('editor').hidden;
    if (!b) return;
    const range = fullBounds(world);
    for (let i=0;i<edges.length;i++) {
      const edge = edges[i], axis = edge.slice(-1), lo = 'min'+axis, hi = 'max'+axis;
      const input = inputs[i];
      input.min = Math.min(range[lo], b[lo]);
      input.max = Math.max(range[hi], b[hi]);
      input.value = b[edge];
      input.nextElementSibling.value = b[edge].toFixed(2)+' m';
    }
    for (const mesh of [fill,line]) {
      mesh.geometry.setFromPoints(corners(b));
      mesh.geometry.computeBoundingSphere();
    }
  }
  function apply(bounds) {
    setSceneSafeZone(activeWorld,bounds);
    anchor(bounds);
    refresh(activeWorld);
    onChange();
  }
  toggle.onclick = () => apply(activeWorld.safeBounds ? null : fullBounds(activeWorld));
  inputs.forEach((input,i) => {
    input.oninput = () => {
      const b = {...activeWorld.safeBounds}, edge = edges[i], axis = edge.slice(-1);
      b[edge] = edge.startsWith('min') ? Math.min(input.valueAsNumber,b['max'+axis]-minSpan) :
        Math.max(input.valueAsNumber,b['min'+axis]+minSpan);
      apply(b);
    };
  });
  return refresh;
}
