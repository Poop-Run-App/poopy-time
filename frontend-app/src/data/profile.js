import api from '../utils/api';

// { user, counts: { saved_routes, saved_bathrooms, followers, following } }
export async function fetchProfile() {
  const res = await api.get('/me/profile');
  return res.data;
}

export async function updateDisplayName(displayName) {
  const res = await api.patch('/auth/me', { display_name: displayName });
  return res.data.user;
}

// Newest first, without paths: [{ id, name, distance_meters, bathroom_count, created_at }]
export async function fetchSavedRoutes() {
  const res = await api.get('/me/routes');
  return res.data.routes;
}

// One saved route with its path (coordinates and gaps)
export async function fetchSavedRoute(id) {
  const res = await api.get(`/me/routes/${id}`);
  return res.data.route;
}

// `route` is a result from snapToWalkable
export async function saveRoute(name, route) {
  const res = await api.post('/me/routes', {
    name,
    coordinates: route.coordinates,
    gaps: route.gaps,
    distance_meters: route.distance_meters,
  });
  return res.data.route;
}

export async function deleteSavedRoute(id) {
  await api.delete(`/me/routes/${id}`);
}

// Each bathroom comes with the user's own `note` (or null)
export async function fetchSavedBathrooms() {
  const res = await api.get('/me/bathrooms');
  return res.data.bathrooms;
}

export async function setBathroomSaved(id, saved) {
  if (saved) await api.put(`/me/bathrooms/${id}`);
  else await api.delete(`/me/bathrooms/${id}`);
}

// Saves the bathroom too if it isn't yet; a blank note clears it. Resolves to the stored note.
export async function setBathroomNote(id, note) {
  const res = await api.put(`/me/bathrooms/${id}`, { note });
  return res.data.note;
}
