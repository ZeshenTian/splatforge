// Character routes use the same collision world as the player and editor.
// All route points are feet positions; the observation target may be above them.
const grid = .28;
const supportStep = .18;
const maxRange = 32;
const offsets = [[1,0], [-1,0], [0,1], [0,-1], [1,1], [1,-1], [-1,1], [-1,-1]];
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
export const finitePoint = p => p && ['x', 'y', 'z'].every(axis => Number.isFinite(p[axis]));

function crossesPerson(a, b, body, { position, body: other }) {
  if (!position || position.y >= Math.max(a.y, b.y) + body.height || position.y + other.height <= Math.min(a.y, b.y)) return false;
  const dx = b.x - a.x, dz = b.z - a.z, lengthSq = dx * dx + dz * dz;
  const projection = (position.x - a.x) * dx + (position.z - a.z) * dz;
  // A player can step into a standing character. Allow them to separate.
  if (projection <= 0 && horizontal(a, position) < body.radius + other.radius) return false;
  const t = lengthSq ? Math.max(0, Math.min(1, projection / lengthSq)) : 0;
  return Math.hypot(position.x - (a.x + t * dx), position.z - (a.z + t * dz)) < body.radius + other.radius;
}

export function residentSegmentBlocked(physics, a, b, body, people) {
  return physics.shellBlocksWalk(a, b, body) || physics.placedObjectBlocksPath(a, b, body) ||
    people.some(person => crossesPerson(a, b, body, person));
}

function groundSegment(physics, a, end, body, people) {
  const length = horizontal(a, end);
  const count = Math.max(1, Math.ceil(length / supportStep));
  const side = Math.min(.14, body.supportRadius) / (length || 1);
  const sideX = (end.z - a.z) * side, sideZ = (a.x - end.x) * side;
  const points = [];
  let from = a;
  for (let i = 1; i <= count; i++) {
    const x = a.x + (end.x - a.x) * i / count, z = a.z + (end.z - a.z) * i / count;
    const y = physics.floorAt(x, z, from.y + .28, .58);
    if (y == null || Math.abs(y - from.y) > .24) return null;
    for (const sign of [-1, 1]) {
      const foot = physics.floorAt(x + sign * sideX, z + sign * sideZ, y + .28, .58);
      if (foot == null || Math.abs(foot - y) > .24) return null;
    }
    const to = { x, y, z };
    if (residentSegmentBlocked(physics, from, to, body, people)) return null;
    points.push(to);
    from = to;
  }
  return points;
}

// Try the direct walk first, then bounded A* on the local floor. Keeping the
// sampled heights also prevents an animation from cutting a corner or a step.
export function planResidentRoute(physics, start, goal, body, people = [], walkGrid) {
  if (walkGrid) return walkGrid.route(start, goal).points;
  if (!physics?.floorAt || !finitePoint(start) || !finitePoint(goal) || horizontal(start, goal) > maxRange) return null;
  const goalY = physics.floorAt(goal.x, goal.z, goal.y + .30, .60);
  if (goalY == null || Math.abs(goalY - goal.y) > .24) return null;
  function finish(from) {
    const segment = groundSegment(physics, from, goal, body, people);
    return segment && Math.abs(segment.at(-1).y - goalY) < .24 ? segment : null;
  }
  const direct = finish(start);
  if (direct) return direct;

  const first = { x: 0, z: 0, pos: start, cost: 0, estimate: horizontal(start, goal) };
  const open = [first], costs = new Map([['0,0,0', 0]]);
  for (let expanded = 0; open.length && expanded < 1400; expanded++) {
    let best = 0;
    for (let i = 1; i < open.length; i++) if (open[i].estimate < open[best].estimate) best = i;
    const node = open[best]; open[best] = open.at(-1); open.pop();
    if (node.key && node.cost !== costs.get(node.key)) continue;
    if (horizontal(node.pos, goal) <= grid * 1.7) {
      const last = finish(node.pos);
      if (last) {
        const legs = [last];
        for (let n = node; n.parent; n = n.parent) legs.push(n.leg);
        return legs.reverse().flat();
      }
    }
    for (const [dx, dz] of offsets) {
      const x = node.x + dx, z = node.z + dz;
      const point = { x: start.x + x * grid, z: start.z + z * grid };
      const cost = node.cost + Math.hypot(dx, dz) * grid;
      if (cost + horizontal(point, goal) > first.estimate + 12) continue;
      const leg = groundSegment(physics, node.pos, point, body, people);
      if (!leg) continue;
      const pos = leg.at(-1), key = [x, z, Math.round((pos.y - start.y) / .35)].join(',');
      if (cost >= (costs.get(key) ?? Infinity) - .001) continue;
      costs.set(key, cost);
      open.push({ x, z, key, pos, cost, estimate: cost + horizontal(pos, goal), leg, parent: node });
    }
  }
  return null;
}

export function turnToward(fromYaw, toYaw, dt) {
  const delta = Math.atan2(Math.sin(toYaw - fromYaw), Math.cos(toYaw - fromYaw));
  return fromYaw + Math.sign(delta) * Math.min(Math.abs(delta), 4.5 * dt);
}

// A follow leg owns its abort signal, so a new player position, command, or
// obstruction can stop it without discarding the following mode itself.
export function createResidentFollow({ readPlayer, readResident, route, walk, face, unreachable, signal }) {
  let current, interval, lastWarning = -Infinity;
  const size = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  function stop() {
    if (!current) return;
    const old = current;
    current = null;
    clearInterval(interval);
    old.leg?.abort('follow-stopped');
  }
  function step() {
    const state = current;
    if (!state) return;
    const p = readPlayer(), from = readResident();
    if (!p || !from) return;
    const distance = size(from, p);
    if (distance <= state.minDistance) {
      state.leg?.abort('follow-distance');
      state.following = false;
      face(p);
      return;
    }
    if (!state.following && distance <= state.maxDistance) return;
    const moved = !state.last || size(p, state.last) > 1.2;
    const revised = route.revision !== state.revision;
    if (state.leg && !moved && !revised) return;
    if (!state.leg && !moved && !revised && state.attempted) return;
    state.leg?.abort('follow-replanned');
    const leg = state.leg = new AbortController();
    state.last = { ...p };
    state.revision = route.revision;
    state.following = state.attempted = true;
    const angle = Math.atan2(from.x - p.x, from.z - p.z);
    const offset = (state.minDistance + state.maxDistance) / 2;
    let goal, edge, gap = Infinity;
    for (const shift of [0, .75, -.75, 1.5, -1.5, Math.PI]) {
      const candidate = route.project({ x: p.x + Math.sin(angle + shift) * offset, y: p.y,
        z: p.z + Math.cos(angle + shift) * offset });
      if (!candidate || size(candidate, p) < state.minDistance - .05 || size(candidate, p) > state.maxDistance + .15) continue;
      const result = route.route(from, candidate);
      if (result.points) { goal = candidate; break; }
      if (result.blockedNear && size(result.blockedNear, p) < gap) {
        edge = result.blockedNear;
        gap = size(edge, p);
      }
    }
    if (!goal && !edge) edge = route.route(from, p).blockedNear;
    const advance = goal || edge;
    const blocked = !goal;
    void (async () => {
      if (advance && size(from, advance) > .15) {
        const result = await walk(advance, p, leg.signal);
        if (result.status === 'blocked' && !leg.signal.aborted) state.attempted = false;
      }
      if (current !== state || state.leg !== leg || leg.signal.aborted) return;
      state.following = false;
      if (blocked && performance.now() - lastWarning >= 15000) {
        lastWarning = performance.now();
        unreachable(edge || from);
      }
    })().catch(() => {}).finally(() => {
      if (state.leg === leg) state.leg = null;
    });
  }
  signal.addEventListener('abort', stop, { once: true });
  return {
    start(minDistance, maxDistance) {
      stop();
      current = { minDistance, maxDistance };
      interval = setInterval(step, 500);
      step();
    },
    stop,
    get active() { return Boolean(current); },
  };
}
