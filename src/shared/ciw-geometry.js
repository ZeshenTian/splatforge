import { BackSide, Box3 } from 'three';

export function isSkyDome(mesh) {
  return mesh.geometry?.type === 'SphereGeometry' && [].concat(mesh.material).every(material =>
    material?.side === BackSide && material.depthWrite === false);
}

// Physical queries visit meshes individually. Box3.setFromObject would also
// read bounds from children, including excluded sky or visual layers.
export function meshWorldBounds(mesh, target = new Box3()) {
  mesh.updateWorldMatrix(false, false);
  const owner = mesh.boundingBox === undefined ? mesh.geometry : mesh;
  if (!owner.boundingBox) owner.computeBoundingBox();
  return target.copy(owner.boundingBox).applyMatrix4(mesh.matrixWorld);
}

// Uploaded Three.js buffers can retain a vertex count and bounds after the
// host releases their CPU storage. Those bounds cannot establish clearance.
export function requireCpuTriangles(mesh) {
  const geometry = mesh.geometry;
  const position = geometry?.attributes.position, index = geometry?.index;
  const missing = position?.count && !position.array?.length ? 'position' :
    index?.count && !index.array?.length ? 'index' : null;
  if (missing) {
    const error = new Error(`[CIW] 网格 ${mesh.name || mesh.uuid} 的 ${missing} 缓冲区在 CPU 上不可读。请保留几何数据，或通过 collider 提供包含地面与障碍的可读碰撞网格。`);
    error.code = 'CPU_GEOMETRY_UNAVAILABLE';
    throw error;
  }
}
