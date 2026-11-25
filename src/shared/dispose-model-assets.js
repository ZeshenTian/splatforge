// GLTF scenes can share textures, materials, geometry and skeletons internally.
export function disposeModelAssets(root) {
  const geometries = new Set(), materials = new Set(), textures = new Set(), skeletons = new Set();
  for (const sceneRoot of [].concat(root)) sceneRoot.traverse(object => {
    if (object.geometry) geometries.add(object.geometry);
    if (object.material) for (const material of [].concat(object.material)) materials.add(material);
    if (object.skeleton) skeletons.add(object.skeleton);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    material.dispose();
  }
  for (const skeleton of skeletons) skeleton.dispose();
  for (const geometry of geometries) geometry.dispose();
  const images = new Set();
  for (const texture of textures) {
    const source = texture.source?.data;
    for (const image of Array.isArray(source) ? source : [source]) if (image) images.add(image);
    texture.dispose();
  }
  for (const image of images) image.close?.();
}
