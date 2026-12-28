import api from '../utils/api';
import { thinSketch } from '../utils/geometry';

// Moves a hand-drawn path ([[lat, lng], ...]) onto walkable paths. The server
// decides where the route needs waypoints, so the whole drawing goes up (thinned
// of hand wobble). Resolves to { coordinates, distance_meters, adjusted, gaps }:
//  - coordinates: the walkable route, as [lat, lng] pairs
//  - adjusted: some of the drawing was off walkable ground and got moved
//  - gaps: stretches with no walkable link, left as straight lines
export async function snapToWalkable(sketch) {
  const res = await api.post('/routes/snap', { points: thinSketch(sketch) });
  return res.data.route;
}

export const metersToMiles = (meters) => meters / 1609.344;

// Alternatives to a route (already on walkable paths) that pass more
// bathrooms, in the same area and about as long. Resolves to
// { original: { bathroom_ids }, options: [{ coordinates, distance_meters,
// bathroom_ids }], bathrooms: [every bathroom those name] }, most bathrooms first.
export async function fetchBathroomRoutes(coordinates) {
  const res = await api.post('/routes/bathroom-options', {
    points: thinSketch(coordinates, { toleranceMeters: 1, maxPoints: 2500 }),
  });
  return res.data;
}
