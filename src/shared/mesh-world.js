import * as THREE from 'three';

// Prepare the rendered mesh before deriving chair contact points or walkable geometry.
export function prepareMeshWorld(root, world, prepareGeometry) {
  root.scale.setScalar(Number(world.space?.unitsPerMeter) || 1);
  prepareGeometry?.(root);
  root.updateMatrixWorld(true);
}

// Extract world-space triangle meshes from any Object3D hierarchy whose matrices
// are up to date. Shared by the viewer (mesh worlds use their visible scene as the
// collision source) and the offline verification script. Nodes listed in
// excludeNames (own name or any ancestor's) stay visual-only: scenery like sea
// planes and distant headlands must not become walkable or stretch the bounds.
export function extractCollisionMeshes(root, excludeNames = []) {
  const excluded = new Set(excludeNames);
  const isExcluded = object => {
    for (let node = object; node && node !== root.parent; node = node.parent) {
      if (node.name && excluded.has(node.name)) return true;
    }
    return false;
  };
  const meshes = [], vertex = new THREE.Vector3();
  root.traverse(object => {
    if (!object.isMesh || !object.geometry?.attributes?.position) return;
    if (excluded.size && isExcluded(object)) return;
    const positions = object.geometry.attributes.position;
    const vertices = new Float32Array(positions.count * 3);
    for (let i = 0; i < positions.count; i++) {
      vertex.fromBufferAttribute(positions, i).applyMatrix4(object.matrixWorld);
      vertex.toArray(vertices, i * 3);
    }
    const indices = object.geometry.index
      ? new Uint32Array(object.geometry.index.array)
      : Uint32Array.from({ length: positions.count }, (_, i) => i);
    meshes.push({ vertices, indices, role: object.userData?.role ?? null });
  });
  return meshes;
}
