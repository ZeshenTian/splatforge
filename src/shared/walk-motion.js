// Render between fixed physics ticks; soften ground height without delaying horizontal control.
export class WalkingCamera {
  constructor() { this.initialized = false; }
  reset(position) {
    this.previous = { ...position };
    this.current = { ...position };
    this.visual = { ...position };
    this.initialized = true;
  }
  sample(position) {
    if (!this.initialized || Math.hypot(position.x-this.current.x, position.y-this.current.y, position.z-this.current.z) > 2) {
      this.reset(position); return;
    }
    this.previous = this.current;
    this.current = { ...position };
  }
  render(alpha, dt, grounded) {
    alpha = Math.max(0, Math.min(1, alpha));
    const target = {};
    for (const key of ['x','y','z']) target[key] = this.previous[key] + (this.current[key] - this.previous[key]) * alpha;
    this.visual.x = target.x;
    this.visual.z = target.z;
    // A 28cm auto-step is eased over a few frames; jumps retain quick vertical response.
    this.visual.y += (target.y - this.visual.y) * (1 - Math.exp(-(grounded ? 14 : 30) * dt));
    if (Math.abs(target.y - this.visual.y) > .45) this.visual.y = target.y;
    return this.visual;
  }
}

export class LookMotion {
  constructor(yaw = 0, pitch = 0) { this.reset(yaw, pitch); }
  reset(yaw, pitch) { this.yaw = this.targetYaw = yaw; this.pitch = this.targetPitch = pitch; }
  turn(dx, dy) {
    this.targetYaw -= dx;
    this.targetPitch = Math.max(-1.48, Math.min(1.48, this.targetPitch - dy));
  }
  pointer(dx, dy, width = null) {
    const gain = width === null ? LOOK.mouseSensitivity : LOOK.dragRadiansPerWidth / Math.max(320, width);
    this.turn(dx * gain, dy * gain);
  }
  keyboard(horizontal, vertical, dt) { this.turn(horizontal * LOOK.keyboardYaw * dt, vertical * LOOK.keyboardPitch * dt); }
  update(dt) {
    const t = 1 - Math.exp(-40 * dt);
    this.yaw += (this.targetYaw-this.yaw) * t;
    this.pitch += (this.targetPitch-this.pitch) * t;
  }
}

export const LOOK = Object.freeze({ mouseSensitivity: .004, dragRadiansPerWidth: Math.PI * 2, keyboardYaw: 2.8, keyboardPitch: 1.8 });

// An unlocked cursor must be released and repositioned without undoing a turn.
// Preserve all drag distance, including browsers which coalesce pointer events.
export class LookDrag {
  constructor() { this.cancel(); }
  begin(pointerId, x, y) { this.pointerId = pointerId; this.start = this.last = { x, y }; this.dragged = false; }
  move(pointerId, x, y) {
    if (this.pointerId === null || pointerId !== this.pointerId) return null;
    if (!this.dragged && Math.hypot(x - this.start.x, y - this.start.y) <= 5) return null;
    this.dragged = true;
    const delta = { dx: x - this.last.x, dy: y - this.last.y };
    this.last = { x, y };
    return delta;
  }
  end(pointerId) {
    if (pointerId !== this.pointerId) return false;
    const dragged = this.dragged; this.cancel(); return dragged;
  }
  cancel() { this.pointerId = null; this.start = this.last = null; this.dragged = false; }
}

// Viewing direction never contributes vertical movement; this mode has no jump input.
export function walkingInput(keys, yaw, autoWalk = false) {
  return {
    forward: Number(keys.has('KeyW') || autoWalk) - Number(keys.has('KeyS')),
    strafe: Number(keys.has('KeyD')) - Number(keys.has('KeyA')),
    yaw, sprint: keys.has('ShiftLeft') || keys.has('ShiftRight'), jump: false,
  };
}

// Desktop fallback for hosts without Pointer Lock. Ordinary mouse movement turns
// the head; the outer 32px continues yaw so the screen edge cannot trap a turn.
export class MouseLook {
  constructor() { this.reset(); }
  reset() { this.previous = null; this.edge = 0; }
  move(x, y, width) {
    const previous = this.previous;
    this.previous = { x, y };
    const band = 32;
    this.edge = x < band ? -(1 - Math.max(0, x) / band)
      : x > width - band ? 1 - Math.max(0, width - x) / band : 0;
    return previous ? { dx: x - previous.x, dy: y - previous.y } : null;
  }
  turn(dt) { return this.edge * 1.8 * dt; }
}

// A small distance-based gait adds weight without camera roll or idle oscillation.
export class WalkingGait {
  constructor() { this.reset(); }
  reset() { this.weight = 0; }
  sample(distance, speed, grounded, dt, active = true) {
    const target = active && grounded ? Math.min(1, speed / 1.65) : 0;
    this.weight += (target - this.weight) * (1 - Math.exp(-12 * dt));
    const phase = distance * Math.PI * 2 / .75;
    return { up: Math.sin(phase) * .008 * this.weight, side: Math.sin(phase / 2) * .004 * this.weight };
  }
}
