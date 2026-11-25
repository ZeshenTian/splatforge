---
name: splatforge
description: Use SplatForge to convert Gaussian splat scans into grounded, meter-scale objects with a shadow proxy or walkable worlds with floors, walls, and spawn points. Use for turntable or first-person review, Three.js integration, and collision asset extraction.
---

# SplatForge

Run the examples from a source checkout after `npm ci`. From a project with the package already installed, use `npx splatforge` instead of `node src/cli.mjs`. Import the loaders from `splatforge`. Headless conversion uses Playwright and a local Chrome or Playwright Chromium browser. Local review and the browser-backed converter use esbuild. A full checkout install includes these dev dependencies. Consumers using the CLI from a packed release can add them locally. `inspect` reads a bundle directly in Node.

New v1 manifests identify scenes as `splatforge` and objects as `splatforge-object` in the `format` field. Both the CLI and loaders also accept the earlier `world-walker` and `world-walker-object` v1 identifiers.

Choose the mode from the intended use. For a product, piece of furniture, figurine or plant, use **object** and review the crop on a turntable. For a room, courtyard, valley or garden the user wants to enter, use **scene** and review the floor and walls by walking. When the intent is open, `--mode auto` uses the scan's geometry to choose an initial mode. A reviewed bundle reopens in its declared mode. For a misclassified raw scan, open **Adjustments** and use the mode switch in **Advanced settings**.

## Single object

1. Convert the scan. Supply `--height` in meters when the user knows the real height. The example assumes a 40 cm object. `--spz-out` also writes the baked scan, while `--assets-dir` writes all three object files.

   ```sh
   node src/cli.mjs convert ./plant.splat --mode object --height 0.40 -o ./plant.object.zip --spz-out ./plant-clean.spz --assets-dir ./plant-assets --json
   ```

   Read `sourceSplats`, `exportedSplats`, `dimensionsMeters`, and `colliderTris` from the result. A lower point count confirms removal but cannot establish that the crop preserved the subject.
2. Run `node src/cli.mjs review ./plant.object.zip` and ask the user for a 15-second turntable check. Is the subject upright? Is the background gone? Does the height match? Can they see the details from the back and sides? In the studio, open **Adjustments** to set the height or crop. Expand **Adjust crop boundaries** for the six faces and dust threshold. Click **Preview on stage**, then click **Save back to file**. Extract from the saved package to pick up these edits.

   ```sh
   node src/cli.mjs inspect ./plant.object.zip --extract-assets ./plant-assets --json
   ```

3. Integrate the reviewed package in the host's Three.js scene. Here `keyLight` is a directional light aimed at the object and `floor` is a lit floor mesh. Call `unload` when removing the asset.

   ```js
   import { loadSplatObject } from 'splatforge';
   renderer.shadowMap.enabled = true;
   keyLight.castShadow = true;
   floor.receiveShadow = true;
   const object = await loadSplatObject('./plant.object.zip', { renderer });
   object.root.position.set(0, 0, 0);
   scene.add(object.root);
   const collisionTarget = object.colliderMesh;
   renderer.render(scene, camera);
   async function unload() {
     await object.dispose();
   }
   ```

   Feed `collisionTarget` to the host's raycaster or physics integration. Other engines can use the baked `object.spz` with a Gaussian splat renderer and import `collider.glb` as a proxy. Both are already upright, Y-up, in meters, and centered on the base. The object manifest carries the identity matrix.

## Walkable space

### 1. Convert the scan

```sh
node src/cli.mjs convert ./room.spz --mode scene -o ./room.world.zip --json
```

Read stdout as JSON and check `ok`, `autoFlipped`, `autoLeveledDegrees`, `safeBounds`, `collider.floorTris`, `collider.wallBoxes`, `spawn`, and `warnings`. Zero degrees means automatic leveling applied no rotation. Add `--bake-spz` for scans up to 50 MiB when the consumer needs a calibrated, cropped SPZ with an identity manifest matrix. The default export keeps the original scan and describes its calibration in the manifest. Check the counts against the scene. A room should have usable floor geometry and enclosing walls, while an open scene may have few walls. `scale_not_human_verified` means the unit convention is meters and the apparent size still needs confirmation. If conversion fails, use its error to identify the input problem before proceeding.

### 2. Ask the user to walk through it

```sh
node src/cli.mjs review ./room.world.zip
```

When the browser opens, ask the user to take 20 seconds with WASD and check three things. Is the scene upright? Does the scale feel right for a person? Do walls stop them? If needed, open **Adjustments**, then click **Save back to file**. For an absolute scale, use the two-point ruler with a known real-world distance.

Enable the safe zone in **Adjustments** to reveal its four edges. Show collision outlines, click a wall blocking an actual doorway, and press Delete. Check scale using the scene size slider or the 1.7 m reference under **Advanced settings**. Both object and scene modes use adaptive quality. The view sharpens at up to 2× after about 0.4 seconds at rest. A quality override is available in **Advanced settings**.

The command waits for a successful save and then exits with the saved metadata on stdout. If using `--no-open`, give the user the printed URL from the same machine. After the save, run `node src/cli.mjs inspect ./room.world.zip --json` to confirm the current manifest before integrating it.

### 3. Integrate the reviewed asset

For a Web project, use the host’s existing Three.js scene, camera, and WebGL renderer. Serve the reviewed bundle at the URL in the example.

```js
import { Raycaster, Vector3 } from 'three';
import { loadWorldBundle } from 'splatforge';
const world = await loadWorldBundle('./room.world.zip', { renderer });
scene.add(world.root);
const { x, y, z } = world.spawn;
camera.position.set(x, y + 1.5, z);
const floorRay = new Raycaster(new Vector3(x, y + 0.5, z), new Vector3(0, -1, 0));
const hit = floorRay.intersectObjects(world.floorMeshes)[0];
const shellMeshes = [...world.floorMeshes, ...world.wallMeshes];
function render() {
  renderer.render(scene, camera);
}
async function unload() {
  await world.dispose();
}
```

Call `render` from the host's loop. Use `hit` to confirm ground and `shellMeshes` as collision input. For Rapier, update the world matrices, transform each vertex by its mesh's `matrixWorld`, and build fixed trimeshes from the resulting vertices and indices. Call `unload` before disposing an owned renderer. The loader supplies scene assets. The host chooses its controls, physics integration, and whether to add characters.

Choose the integration by how the host will use the scene.

- For a walkable space, give the physics controller the floor and wall meshes and use the reviewed spawn.
- For an exhibit camera, clamp its X/Z position to `world.safeBounds` when present. These limits are world-space meters. Older bundles can return `null`.
- For compositing, pass `{ renderer, shadowCatcher: true }` to `loadWorldBundle`. Its optional `shadowCatcher` group is attached to the root and receives shadows when the renderer, light and caster are configured for shadow mapping. For depth occlusion, draw the opaque wall proxies into depth before drawing the prop and omit the invisible `safeZoneWall` fences.
- For mesh-based simulation in Unity, Godot or Unreal, extract the **reviewed** collision shell and manifest using the following conversion command.

```sh
node src/cli.mjs inspect ./room.world.zip --extract-assets ./room-assets --json
```

Import `room-assets/collider.glb` as collision geometry. Apply the column-major `matrix` from `room-assets/world.json` once to the GLB and original scan. Use the `y-up` and `meter` metadata when converting to the target engine’s coordinate system. `spawn` is already in calibrated world coordinates.

The Export menu at the bottom left offers a full package, a mode-specific download, and a Three.js integration snippet. The mode-specific download contains a clean SPZ for an object, or the collider and world manifest for a scene.

## Input and review boundaries

Use a single-file SOG export. A multi-file SOG directory needs packaging first. A normal COLMAP point-cloud PLY needs a Gaussian splat reconstruction before conversion. Thin glass, vegetation, and partially scanned boundaries often need manual collision edits. Confirm that a person can stand at spawn and walk through intended openings.
