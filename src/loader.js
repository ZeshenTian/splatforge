import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { readObjectBundle } from './files.js';
import { disposeModelAssets } from './shared/dispose-model-assets.js';
import { disposeWorld, loadWorld } from './world.js';

async function bundleFile(source) {
  if (typeof source === 'string' || source instanceof URL) {
    const response = await fetch(source);
    if (!response.ok) throw new Error('Failed to fetch SplatForge bundle (HTTP ' + response.status + ')');
    source = await response.blob();
  }
  if (!(source instanceof Blob || source instanceof ArrayBuffer || source instanceof Uint8Array))
    throw new TypeError('Expected a URL, Blob, File, ArrayBuffer or Uint8Array for the SplatForge bundle');
  return new File([source], 'bundle.world.zip', { type: 'application/zip' });
}

function spawnPoint(spawn, bounds, floorMeshes) {
  if (spawn && [spawn.x, spawn.y, spawn.z].every(Number.isFinite)) return { x: spawn.x, y: spawn.y, z: spawn.z };
  const center = bounds.getCenter(new T.Vector3());
  center.y = bounds.max.y + 1;
  const ray = new T.Raycaster(center, new T.Vector3(0, -1, 0));
  const hit = ray.intersectObjects(floorMeshes, false)[0]?.point;
  return { x: center.x, y: hit?.y ?? bounds.min.y, z: center.z };
}

async function releaseRenderer(spark) {
  // Spark 2.2 rejects in-flight sort and LOD jobs if its worker is terminated.
  // The root is already detached, so drain those jobs before disposing their buffers.
  clearTimeout(spark.updateTimeoutId);
  clearTimeout(spark.sortTimeoutId);
  spark.sortDirty = false;
  await spark.lodWorker?.exclusive(() => {});
  while (spark.sorting) await new Promise((resolve) => setTimeout(resolve, 16));
  spark.dispose();
  spark.geometry.dispose();
  spark.material.dispose();
}

// Share the actual surveyed floor triangles. Their geometry is owned by the
// collider meshes, so only the receiver's material needs separate disposal.
function makeShadowCatcher(floors, colliders, material) {
  const group = new T.Group();
  group.name = 'SplatForge shadow catcher';
  group.applyMatrix4(colliders.matrix);
  for (const floor of floors) {
    const receiver = new T.Mesh(floor.geometry, material);
    receiver.applyMatrix4(floor.matrix);
    receiver.receiveShadow = true;
    receiver.renderOrder = 1;
    group.add(receiver);
  }
  return group;
}

/** Load a v1 .world.zip into a Three.js scene without starting an editor. */
export async function loadWorldBundle(source, { renderer, showColliders = false, shadowCatcher: receiveShadow = false, lod = 'auto' } = {}) {
  const world = await loadWorld(await bundleFile(source), renderer, { lod });
  const root = new T.Group();
  const { transform, visual: splats, props, colliders, manifest } = world;
  let spark, receiverMaterial;
  try {
    if (renderer) {
      const { SparkRenderer } = await import('@sparkjsdev/spark');
      spark = new SparkRenderer({ renderer, preUpdate: true, enableLod: true });
      root.add(spark);
    }
    colliders.visible = showColliders;
    transform.add(world.root, props, colliders);
    root.add(transform);
    root.updateMatrixWorld(true);
    const floorMeshes = colliders.children.filter((mesh) => mesh.userData.role === 'floor');
    const wallMeshes = colliders.children.filter((mesh) => mesh.userData.role === 'wall');
    let shadowCatcher = null;
    if (receiveShadow) {
      receiverMaterial = new T.ShadowMaterial({
        opacity: .5, depthWrite: false, side: T.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      });
      shadowCatcher = makeShadowCatcher(floorMeshes, colliders, receiverMaterial);
      transform.add(shadowCatcher);
      shadowCatcher.updateWorldMatrix(true, true);
    }
    const bounds = world.coreBounds.clone().applyMatrix4(transform.matrixWorld);
    const spawn = spawnPoint(world.spawn, bounds, floorMeshes);
    let disposal;
    return {
      root, splats, colliders, floorMeshes, wallMeshes, props, spawn, bounds, manifest,
      safeBounds: manifest.safeBounds ?? null, shadowCatcher,
      dispose() {
        if (disposal) return disposal;
        root.removeFromParent();
        root.clear();
        disposal = (async () => {
          try {
            if (spark) await releaseRenderer(spark);
          } finally {
            shadowCatcher?.removeFromParent();
            shadowCatcher?.clear();
            receiverMaterial?.dispose();
            disposeWorld(world);
          }
        })();
        return disposal;
      },
    };
  } catch (error) {
    try {
      if (spark) await releaseRenderer(spark);
    } finally {
      receiverMaterial?.dispose();
      disposeWorld(world);
    }
    throw error;
  }
}

async function readProxyGeometry(bytes) {
  const manager = new T.LoadingManager();
  manager.setURLModifier(() => { throw new Error('物体代理壳必须包含内嵌几何体'); });
  const { scene } = await new GLTFLoader(manager).parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '',
  );
  try {
    scene.updateMatrixWorld(true);
    const meshes = [];
    scene.traverse(node => { if (node.isMesh) meshes.push(node); });
    if (meshes.length !== 1 || !meshes[0].geometry.attributes.position?.count)
      throw new Error('物体代理壳应包含一个有效的网格');
    const mesh = meshes[0];
    return mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
  } finally {
    disposeModelAssets(scene);
  }
}

/** Load a baked, bottom-centered object asset into a Three.js scene. */
export async function loadSplatObject(source, { renderer, showCollider = false, castShadow = true, lod = false } = {}) {
  const { manifest, collider, spzBytes } = await readObjectBundle(await bundleFile(source));
  const { SplatMesh, SparkRenderer } = await import('@sparkjsdev/spark');
  const geometry = await readProxyGeometry(collider);
  const root = new T.Group();
  const outline = new T.MeshBasicMaterial({ color: 0x257e93, wireframe: true });
  const colliderMesh = new T.Mesh(geometry, outline);
  colliderMesh.userData.role = 'object';
  colliderMesh.visible = showCollider;
  root.add(colliderMesh);
  let shadowMaterial, spark, splats, disposal;
  function dispose() {
    if (disposal) return disposal;
    root.removeFromParent();
    root.clear();
    disposal = (async () => {
      try {
        if (spark) await releaseRenderer(spark);
      } finally {
        splats?.dispose();
        outline.dispose();
        shadowMaterial?.dispose();
        geometry.dispose();
      }
    })();
    return disposal;
  }
  try {
    if (castShadow) {
      shadowMaterial = new T.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
      const proxy = new T.Mesh(geometry, shadowMaterial);
      proxy.name = 'Shadow proxy';
      proxy.castShadow = true;
      root.add(proxy);
    }
    const useLod = lod === 'auto' ? spzBytes.length > 10 * 1024 ** 2 : lod;
    splats = new SplatMesh({ fileBytes: spzBytes, fileName: manifest.splat, lod: useLod, nonLod: true });
    await splats.initialized;
    if (splats.numSplats !== manifest.splatCount) throw new Error('物体包的高斯点数与清单不一致');
    root.add(splats);
    if (renderer) {
      spark = new SparkRenderer({ renderer, preUpdate: true, enableLod: useLod });
      root.add(spark);
    }
    const bounds = new T.Box3();
    splats.forEachSplat((_index, center) => bounds.expandByPoint(center));
    root.updateMatrixWorld(true);
    return { root, splats, colliderMesh, bounds, dimensions: bounds.getSize(new T.Vector3()), manifest, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
