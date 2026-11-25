import { Raycaster, Vector3 } from 'three';
import { createHeightReference } from './walking.js';

const down = new Vector3(0, -1, 0);
export function floorAtFeet(world, feet) {
  const origin = new Vector3(feet.x, feet.y + .15, feet.z);
  const ray = new Raycaster(origin, down, 0, .75);
  const floors = world.colliders.children.filter(mesh => mesh.userData.role === 'floor');
  return ray.intersectObjects(floors, false)[0]?.point;
}

export function bindSceneScale({overlay, camera, setScale, requestRender}) {
  const byId = id => document.getElementById(id);
  const sliders = [byId('quickSceneScale'), byId('walkSceneScale')];
  const checkbox = byId('humanReference');
  const reference = createHeightReference();
  reference.visible = false;
  overlay.add(reference);
  let activeWorld;
  const sync = (world, walking) => {
    if (activeWorld !== world) checkbox.checked = false;
    activeWorld = world;
    sliders.forEach(input => {
      input.value = Math.log10(world.transform.scale.x);
      input.nextElementSibling.value = Number(world.transform.scale.x.toPrecision(3))+'×';
    });
    reference.visible = !walking && checkbox.checked && !byId('editor').hidden;
    if (reference.visible) {
      const box = world.coreBounds.clone().applyMatrix4(world.transform.matrix);
      const point = camera.getWorldDirection(new Vector3());
      point.y = 0;
      point.normalize().multiplyScalar(3).add(camera.position);
      const base = world.spawn || box.getCenter(new Vector3());
      const floor = floorAtFeet(world, {x:point.x, y:base.y, z:point.z}) ||
        floorAtFeet(world, base);
      reference.visible = !!floor;
      if (floor) reference.position.copy(floor);
    }
  };
  sliders.forEach(input => { input.oninput = () => setScale(10 ** input.valueAsNumber); });
  checkbox.oninput = () => { sync(activeWorld, false); requestRender(); };
  return sync;
}
