import { Euler, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';

const byId = id => document.getElementById(id);
const axes = ['x', 'y', 'z'];
const sides = ['min', 'max'];
const angleInputs = ['objPitch', 'objYaw', 'objRoll'];
const cropInput = (axis, side) => byId('objCrop' + axis.toUpperCase() + (side === 'min' ? 'Min' : 'Max'));
const axisLabels = [
  [['左', 'Left'], ['右', 'Right']],
  [['底', 'Bottom'], ['顶', 'Top']],
  [['后', 'Back'], ['前', 'Front']],
];
const axisOrders = [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]];

function updateCropLabels(quaternion) {
  // Crop planes live in source coordinates. Label each pair by the closest
  // displayed direction so flipping the object also swaps its top/bottom labels.
  const directions = axes.map((_, i) => new Vector3().setComponent(i, 1).applyQuaternion(quaternion));
  const alignment = order => order.reduce((sum, axis, i) => sum + Math.abs(directions[i].getComponent(axis)), 0);
  const order = axisOrders.reduce((best, next) => alignment(next) > alignment(best) ? next : best);
  axes.forEach((axis, i) => {
    const worldAxis = order[i];
    const positive = directions[i].getComponent(worldAxis) >= 0;
    sides.forEach((side, j) => {
      const span = cropInput(axis, side).previousElementSibling;
      const [zh, en] = axisLabels[worldAxis][positive ? j : 1 - j];
      Object.assign(span.dataset, { zh, en });
      span.textContent = document.documentElement.lang === 'en' ? en : zh;
    });
  });
}

export function bindObjectControls(settings, { update, preview, outline }) {
  const { cropBox, fullBox, defaultCrop, rotationQuat } = settings;
  const height = byId('objTargetHeight'), unit = byId('objHeightUnit');
  const initial = rotationQuat.clone(), angle = new Euler();
  const previewButton = byId('objectPreview'), outlineButton = byId('objToggleCollider');
  document.body.classList.remove('object-preview');
  previewButton.setAttribute('aria-pressed', 'false');
  outlineButton.setAttribute('aria-pressed', 'false');
  previewButton.onclick = () => {
    const enabled = document.body.classList.toggle('object-preview');
    previewButton.setAttribute('aria-pressed', String(enabled));
    preview(enabled);
  };
  outlineButton.onclick = () => {
    const enabled = outlineButton.getAttribute('aria-pressed') !== 'true';
    outlineButton.setAttribute('aria-pressed', String(enabled));
    outline(enabled);
  };

  function syncCropRange() {
    for (const axis of axes) {
      const span = cropBox.max[axis] - cropBox.min[axis];
      // Keep the sliders usable for small subjects surrounded by a distant sky.
      // Reset crop opens up the entire raw range for selecting another subject.
      const lo = Math.max(fullBox.min[axis], cropBox.min[axis] - span);
      const hi = Math.min(fullBox.max[axis], cropBox.max[axis] + span);
      for (const side of sides) {
        const input = cropInput(axis, side);
        input.min = Math.min(lo, cropBox.min[axis]);
        input.max = Math.max(hi, cropBox.max[axis]);
        input.step = (input.max - input.min) / 1000 || .000001;
        input.value = cropBox[side][axis];
      }
    }
  }
  for (const axis of axes) {
    for (const side of sides) {
      const input = cropInput(axis, side);
      input.oninput = () => {
        const limit = Number(input.step);
        const value = side === 'min' ? Math.min(input.valueAsNumber, cropBox.max[axis] - limit) :
          Math.max(input.valueAsNumber, cropBox.min[axis] + limit);
        cropBox[side][axis] = MathUtils.clamp(value, Number(input.min), Number(input.max));
        input.value = cropBox[side][axis];
        update({});
      };
    }
  }
  function setCrop(box) {
    cropBox.copy(box);
    syncCropRange();
    update({ reframe: true });
  }
  byId('objResetCrop').onclick = () => setCrop(fullBox);
  byId('objAutoCrop').onclick = () => setCrop(defaultCrop);
  const dust = byId('objDust');
  dust.value = settings.opacityThreshold;
  dust.oninput = () => {
    settings.opacityThreshold = dust.valueAsNumber;
    update({});
  };
  syncCropRange();
  updateCropLabels(rotationQuat);

  function quickRotate(axis, radians) {
    const rotation = new Quaternion().setFromAxisAngle(axis, radians);
    rotationQuat.premultiply(rotation).normalize();
    initial.copy(rotationQuat);
    angleInputs.forEach(id => { byId(id).value = 0; });
    updateCropLabels(rotationQuat);
    update({ reframe: true });
  }
  byId('objFlipUp').onclick = () => quickRotate(new Vector3(1, 0, 0), Math.PI);
  byId('objZUp').onclick = () => quickRotate(new Vector3(1, 0, 0), -Math.PI / 2);
  for (const id of angleInputs) {
    const input = byId(id);
    input.value = 0;
    input.oninput = () => {
      angle.set(...angleInputs.map(key => MathUtils.degToRad(byId(key).valueAsNumber)), 'YXZ');
      rotationQuat.setFromEuler(angle).multiply(initial).normalize();
      updateCropLabels(rotationQuat);
      update({});
    };
  }

  unit.value = 'm';
  let previousUnit = 'm';
  const rawHeight = cropBox.clone().applyMatrix4(new Matrix4().makeRotationFromQuaternion(rotationQuat)).getSize(new Vector3()).y;
  height.value = Number((settings.targetHeightMeters ?? rawHeight).toPrecision(5));
  height.oninput = () => height.setCustomValidity('');
  unit.onchange = () => {
    if (height.valueAsNumber > 0 && previousUnit !== unit.value)
      height.value = Number((height.valueAsNumber * (unit.value === 'cm' ? 100 : .01)).toPrecision(7));
    previousUnit = unit.value;
  };
  function applyHeight() {
    if (!height.reportValidity()) return;
    settings.targetHeightMeters = height.valueAsNumber * (unit.value === 'cm' ? .01 : 1);
    update({ reframe: true });
  }
  byId('objApplyHeight').onclick = applyHeight;
  height.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      applyHeight();
    }
  };
  byId('objGroundCenter').onclick = () => update({ reframe: true });
}
