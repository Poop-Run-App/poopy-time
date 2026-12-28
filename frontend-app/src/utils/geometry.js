// Helpers for freehand paths. A path is an array of [lat, lng] pairs.

const EARTH_RADIUS_METERS = 6371008.8;
const toRad = (degrees) => (degrees * Math.PI) / 180;

export function haversineMeters(a, b) {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

export function pathLengthMeters(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += haversineMeters(points[i - 1], points[i]);
  return total;
}

// Flat x/y in meters; accurate enough across a city
function project(points) {
  const kx = EARTH_RADIUS_METERS * Math.cos(toRad(points[0][0]));
  return points.map(([lat, lng]) => [toRad(lng) * kx, toRad(lat) * EARTH_RADIUS_METERS]);
}

function distanceToSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq
    ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq))
    : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

// Ramer-Douglas-Peucker: indices of the points to keep. Points within
// `toleranceMeters` of the line between the points kept on either side are
// dropped, so corners survive
export function simplifyIndices(points, toleranceMeters) {
  if (points.length < 3) return points.map((_, i) => i);
  const xy = project(points);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let farthest = -1;
    let farthestDistance = toleranceMeters;
    for (let i = first + 1; i < last; i += 1) {
      const d = distanceToSegment(xy[i], xy[first], xy[last]);
      if (d > farthestDistance) {
        farthest = i;
        farthestDistance = d;
      }
    }
    if (farthest !== -1) {
      keep[farthest] = 1;
      stack.push([first, farthest], [farthest, last]);
    }
  }
  const kept = [];
  for (let i = 0; i < points.length; i += 1) if (keep[i]) kept.push(i);
  return kept;
}

// The points of `points` that simplifyIndices keeps
export function simplify(points, toleranceMeters) {
  return simplifyIndices(points, toleranceMeters).map((i) => points[i]);
}

// Distance along the path to each of its points, in meters
export function cumulativeMeters(points) {
  const along = [0];
  for (let i = 1; i < points.length; i += 1) along.push(along[i - 1] + haversineMeters(points[i - 1], points[i]));
  return along;
}

// Indices of the real turns in a path: the corners left after smoothing out
// tiny jogs, where the direction changes by at least `minTurnDegrees`.
// Corners closer than `minGapMeters` along the path count as one turn.
export function findTurns(points, { toleranceMeters = 6, minTurnDegrees = 30, minGapMeters = 15 } = {}) {
  if (points.length < 3) return [];
  const corners = simplifyIndices(points, toleranceMeters);
  const xy = project(points);
  const along = cumulativeMeters(points);
  const turns = [];
  for (let k = 1; k < corners.length - 1; k += 1) {
    const [a, b, c] = [xy[corners[k - 1]], xy[corners[k]], xy[corners[k + 1]]];
    const inAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const outAngle = Math.atan2(c[1] - b[1], c[0] - b[0]);
    let turn = Math.abs(outAngle - inAngle);
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    if ((turn * 180) / Math.PI < minTurnDegrees) continue;
    const i = corners[k];
    if (turns.length && along[i] - along[turns[turns.length - 1]] < minGapMeters) continue;
    if (along[i] < minGapMeters || along[points.length - 1] - along[i] < minGapMeters) continue;
    turns.push(i);
  }
  return turns;
}

// Pulls point `grab` of the path by `delta` ([dLat, dLng]) and drags its
// neighbors along like a rope pinned at points `from` and `to`: points move
// less the further they are along the path from the grabbed one, fading
// smoothly to still at the pins. Everything outside [from, to] stays put.
export function bendPath(points, grab, delta, from, to, along = cumulativeMeters(points)) {
  return points.map((p, i) => {
    if (i < from || i > to) return p;
    let u = 0;
    if (i < grab) u = (along[grab] - along[i]) / Math.max(along[grab] - along[from], 1e-9);
    else if (i > grab) u = (along[i] - along[grab]) / Math.max(along[to] - along[grab], 1e-9);
    if (u >= 1) return p;
    const weight = 0.5 * (1 + Math.cos(Math.PI * u));
    return [p[0] + weight * delta[0], p[1] + weight * delta[1]];
  });
}

// Thins a freehand stroke (hundreds of points) to the points that matter,
// keeping every bend and dropping hand wobble, with at most `maxPoints`
export function thinSketch(points, { toleranceMeters = 3, maxPoints = 400 } = {}) {
  let tolerance = toleranceMeters;
  for (;;) {
    const thin = simplify(points, tolerance);
    if (thin.length <= maxPoints || thin.length <= 2) return thin;
    tolerance *= 1.6;
  }
}
