import { Box3, DoubleSide, Matrix4, Mesh, MeshBasicMaterial, Triangle } from 'three';
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh';
import { requireCpuTriangles } from './ciw-geometry.js';

const material = new MeshBasicMaterial({ side: DoubleSide });
const trees = new WeakMap();

export function colliderProxy(source) {
  requireCpuTriangles(source);
  const { geometry } = source;
  let boundsTree = trees.get(geometry);
  if (!boundsTree) {
    boundsTree = new MeshBVH(geometry, { indirect: true });
    trees.set(geometry, boundsTree);
  }
  // Keep the host's material, scene graph and raycast method untouched.
  const proxy = new Mesh(geometry, material);
  proxy.matrixAutoUpdate = false;
  proxy.raycast = function (raycaster, hits) {
    const previous = geometry.boundsTree;
    try { geometry.boundsTree = boundsTree; acceleratedRaycast.call(this, raycaster, hits); }
    finally { geometry.boundsTree = previous; }
  };
  const local = new Box3(), inverse = new Matrix4(), world = new Triangle();
  proxy.userData.ciwIntersectsBox = (box, floorPlane) => {
    local.copy(box).applyMatrix4(inverse.copy(proxy.matrixWorld).invert());
    return boundsTree.shapecast({
      intersectsBounds: bounds => local.intersectsBox(bounds),
      intersectsTriangle(triangle) {
        world.copy(triangle);
        for (const vertex of [world.a, world.b, world.c]) vertex.applyMatrix4(proxy.matrixWorld);
        if (floorPlane && [world.a, world.b, world.c].every(vertex => Math.abs(floorPlane.distanceToPoint(vertex)) < .015)) return false;
        return box.intersectsTriangle(world);
      },
    });
  };
  return proxy;
}
