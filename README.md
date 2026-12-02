# SplatForge

SplatForge turns raw 3DGS scans (.spz, .ply, .splat, .ksplat, and .sog) into physics-ready scenes and objects. Review the result locally in your browser and export the scan, collision geometry, and placement data together.

## Quick Start

From a checkout with Node.js 22.13 or newer:

```sh
npm ci
npm run dev
```

Open the URL printed by the development server, normally [http://127.0.0.1:5173/](http://127.0.0.1:5173/). Drop a single `.spz`, Gaussian `.ply`, `.splat`, `.ksplat`, or single-file `.sog` onto the canvas. A previously exported `.world.zip` or `.object.zip` reopens in its saved mode. A conventional point-cloud PLY needs a Gaussian reconstruction first.

### Web Studio & Read-Only Mobile Showcase

- **Web Studio**: [https://zeshentian.github.io/splatforge/](https://zeshentian.github.io/splatforge/) — Drop a scan or `.world.zip` in your browser to calibrate, adjust collisions, and export. Everything runs locally in your browser.
- **Read-Only Buyer Walkthrough (`/walk/`)**: [Tea Courtyard Sample](https://zeshentian.github.io/splatforge/walk/?scene=tea-courtyard) — A stripped-down, mobile-first viewer with zero editing panels, determinate download progress, WeChat/in-app browser guidance, virtual thumbstick, two-finger walk, and tap-to-walk navigation. Publish any reviewed `.world.zip` to static object storage with `npm run publish-world -- <bundle.world.zip> --slug <slug>` (supports GitHub Pages static object buckets and S3/R2/OSS endpoints; see [RUNBOOK.md](RUNBOOK.md)).

The Studio chooses a mode from the scan geometry. Open **Adjustments** to fine-tune the result, or use **Advanced settings** to switch modes. **Export** offers a complete bundle, an engine-ready collision export or clean object SPZ, and a Three.js loading snippet.

## Walkable Scenes vs. Single Objects

| | Scene | Object |
|---|---|---|
| Use it for | A room, courtyard, or landscape to walk through | A product, plant, or sculpture to place in a scene |
| Prepare | Level the floor, set scale from a known distance, and inspect walls, spawn, and optional safe bounds | Correct orientation, crop the background, set real height, and center the base |
| Review | Enter in first person. Use WASD or arrow keys to walk and click the floor to navigate. Switch to Ghost Mode for free flight or third person to inspect wall occlusion. | Rotate the turntable to inspect the silhouette from behind, then check contact and shadow in the stage preview. |
| Export | `.world.zip` with the scan, a floor and wall collider, and a manifest | `.object.zip` with a baked SPZ, a raycastable collision and shadow proxy, and a manifest |

Automated leveling needs a visible support plane. If scale matters, measure a known distance in the scene or supply the object's physical height. Thin glass and foliage warrant a collision check.

## CLI & AI Agent Workflow

The following commands run from the checkout. In a consuming project with SplatForge installed, use `npx splatforge` in place of `node src/cli.mjs`. To install from local source, run `npm pack` in the checkout and install the resulting tarball in the consuming project.

**1. Convert.** Choose a mode for a known use case, or pass `--mode auto` for geometry-based classification. The plant example uses a measured height of 0.40 m.

```sh
node src/cli.mjs convert room.spz --mode scene -o room.world.zip --json
node src/cli.mjs convert plant.splat --mode object --height 0.40 -o plant.object.zip --json
```

Scene output reports the spawn, floor and wall counts, and calibration warnings. Use `--bake-spz` for scene scans up to 50 MiB to bake calibration and trim distant splats. Object output includes dimensions and the number of retained splats. Add `--spz-out plant-clean.spz` to save a copy of the baked scan.

**2. Review.** Open the relevant bundle. Walk through a doorway or rotate the object, adjust it if needed, and select **Save back to file**. The command exits after a successful save.

```sh
node src/cli.mjs review room.world.zip
node src/cli.mjs review plant.object.zip
```

**3. Load.** Serve the reviewed bundle from your app and use the matching SDK loader below. To inspect the final metadata or extract the collision assets for another engine:

```sh
node src/cli.mjs inspect room.world.zip --extract-assets room-assets --json
node src/cli.mjs inspect plant.object.zip --extract-assets plant-assets --json
```

`inspect` runs in Node. The Studio and browser-backed CLI use esbuild, and headless conversion uses Playwright with Chrome or Playwright Chromium. A checkout installed with `npm ci` includes the tool dependencies. Consumers of a packed release who want browser-backed commands can install `esbuild` and `playwright` as dev dependencies and install Playwright Chromium if Chrome is unavailable.

## Three.js SDK

Install the local package in your Three.js app and serve both bundles at the URLs below. The example uses the host's existing `scene`, `camera`, and `renderer`. The world loader attaches Spark to the scene, so the object can share it.

```js
import { loadWorldBundle, loadSplatObject } from 'splatforge';
const world = await loadWorldBundle('/assets/room.world.zip', { renderer });
const plant = await loadSplatObject('/assets/plant.object.zip');
scene.add(world.root, plant.root);
const { x, y, z } = world.spawn;
camera.position.set(x, y + 1.5, z);
plant.root.position.set(x + 1, y, z);
renderer.render(scene, camera);
// Call on teardown after detaching the scene from your animation loop.
const unload = () => Promise.all([plant.dispose(), world.dispose()]);
```

For an object-only host, pass `{ renderer }` to `loadSplatObject`. Call `unload()` when leaving the scene. Use `world.floorMeshes` and `world.wallMeshes` with a physics engine, and `plant.colliderMesh` for picking. To receive host lighting shadows on the surveyed floor, pass `shadowCatcher: true` to the world loader and enable shadow mapping on the renderer and light. [Loader types](src/loader.d.ts)

## Open Bundle Format

Both v1 formats are ordinary ZIP archives with JSON metadata and glTF 2 binary collision geometry. New manifests use Y-up coordinates and meters.

| Entry | Scene: `.world.zip` | Object: `.object.zip` |
|---|---|---|
| Manifest | `world.json` with `format: "splatforge"`, `background`, `collider`, `matrix`, `props`, and optional `spawn` and `safeBounds` | `asset.json` with `format: "splatforge-object"`, `splat`, `collider`, `dimensionsMeters`, `splatCount`, and `pivot: "bottom-center"` |
| Visual | `source/<scan>`, either the original scan or a calibrated SPZ | `object.spz`, cropped, upright and grounded |
| Collision | `collider.glb` with `extras.role` set to `floor` or `wall` | `collider.glb` aligned with the baked object |
| Other entries | Optional placed models referenced from `props/` | — |

When extracting a scene for another engine, apply the column-major calibration matrix to the source scan and collider once. Spawn and safe bounds are already in calibrated world coordinates. A baked scene or object uses the identity matrix. Readers also accept v1 manifests with the older identifiers `world-walker` and `world-walker-object`. [Archive reader and writer](src/files.js)

## Architecture

| Component | Responsibility |
|---|---|
| [Studio](src/app.js) | File drop, automatic mode selection, scene and object adjustments, and export |
| [Read-only walkthrough](src/walk.js) | Mobile-first public showcase without editing UI, streaming `.world.zip` from static storage |
| [Scene preparation](src/scene-leveling.js) and [collider generation](src/auto-collider.js) | Fit a support plane and generate walkable floors and blocking walls |
| [Walking](src/walking.js) | First-person movement, grounded collision, navigation and ghost flight |
| [Object preparation](src/object-prep.js) and [object export](src/object-export.js) | Identify the subject, normalize its pose and scale, and bake the SPZ and proxy |
| [CLI](src/cli.mjs) and [review server](src/review.mjs) | Convert, open a local review session, save edits and inspect packages |
| [SDK](src/loader.js) | Load, position and dispose of reviewed assets in a host renderer |

The four runtime dependencies are `three` for the scene graph, `@sparkjsdev/spark` for Gaussian splats, `@dimforge/rapier3d-compat` for walking physics, and `three-mesh-bvh` for mesh raycasting. From the checkout, run `npm test` for unit tests and `npm run verify` for the browser regression. Run `npm run build` to generate the static Studio in `dist/`. [Agent workflow](skills/splatforge/SKILL.md) · [MIT license](LICENSE)
