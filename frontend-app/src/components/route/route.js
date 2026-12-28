import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { MapContainer, Polyline, CircleMarker, ZoomControl, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import Basemap from '../map/basemap';
import { snapToWalkable, fetchBathroomRoutes, metersToMiles } from '../../data/routes';
import { fetchBathroomsInView } from '../../data/bathrooms';
import { fetchSavedRoute, saveRoute, deleteSavedRoute } from '../../data/profile';
import { pathLengthMeters, cumulativeMeters, findTurns, bendPath } from '../../utils/geometry';
import './route.css';

// Used when the browser can't or won't share a location
const FALLBACK_LOCATION = { lat: 40.7128, lng: -74.006 };

// Strokes shorter than this are taps, not drawings
const MIN_STROKE_METERS = 15;
// Skip pointer moves smaller than this many screen pixels
const MIN_STEP_PIXELS = 3;

// How close (screen pixels) a press must be to grab a joint or the route line.
// Fingers are less precise than a mouse, so they get more room.
const GRAB_JOINT_PIXELS = { mouse: 14, touch: 24 };
const GRAB_LINE_PIXELS = { mouse: 10, touch: 18 };
// A press that moves less than this is a tap, not a drag
const MIN_DRAG_PIXELS = 4;

const STYLE = {
  drawing: { color: '#2b1d12', weight: 4, opacity: 0.8, interactive: false },
  // The raw sketch: solid while it's being matched, a faint dashed ghost once the route is back
  sketch: { color: '#2b1d12', weight: 3, opacity: 0.7, interactive: false },
  sketchGhost: { color: '#7a6a5c', weight: 2, opacity: 0.7, dashArray: '2 6', interactive: false },
  casing: { color: '#ffffff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false },
  route: { color: '#8b5e3c', weight: 5, lineCap: 'round', lineJoin: 'round', interactive: false },
  gap: { color: '#c0392b', weight: 4, dashArray: '6 8', interactive: false },
  // The route while it's being dragged, and while the change is matched to paths
  bent: { color: '#8b5e3c', weight: 5, opacity: 0.6, dashArray: '8 6', lineCap: 'round', lineJoin: 'round', interactive: false },
  joint: { color: '#8b5e3c', weight: 2.5, fillColor: '#ffffff', fillOpacity: 1, interactive: false },
  grabbed: { color: '#ffffff', weight: 3, fillColor: '#8b5e3c', fillOpacity: 1, interactive: false },
  // Bathrooms: small dots, bigger for the ones on the route being looked at
  bathroom: { color: '#ffffff', weight: 2, fillColor: '#127e8a', fillOpacity: 0.9, interactive: false },
  bathroomOnRoute: { color: '#ffffff', weight: 3, fillColor: '#127e8a', fillOpacity: 1, interactive: false },
  // Picking a route with more bathrooms: the route as it was, the other
  // suggestions, and the one picked
  original: { color: '#5c4a3b', weight: 4, opacity: 0.6, dashArray: '2 8', lineCap: 'round', interactive: false },
  option: { color: '#b08a6a', weight: 5, opacity: 0.55, lineCap: 'round', lineJoin: 'round' },
  start: { color: '#ffffff', weight: 3, fillColor: '#2e7d32', fillOpacity: 1, interactive: false },
  end: { color: '#ffffff', weight: 3, fillColor: '#c0392b', fillOpacity: 1, interactive: false },
};

// Closest point on segment ab to p (all screen points): { t, distance }
function nearestOnSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq)) : 0;
  return { t, distance: Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)) };
}

// `points` with the stretch [from, to] replaced by `matched` (a walkable line
// for that stretch). The pinned ends of the stretch stay exactly where they
// were, so nothing outside it moves; a grabbed route end goes where it was
// matched to.
function spliceStretch(points, { from, to, grab }, matched) {
  const middle = matched.slice(from === grab ? 0 : 1, to === grab ? matched.length : -1);
  return [...points.slice(0, from === grab ? from : from + 1), ...middle, ...points.slice(to === grab ? to + 1 : to)];
}

// Lets the user reshape a finished route by pulling on it. A press on a joint
// (or the start or end) grabs that point; a press anywhere else on the line
// grabs the line there. Only the nearest joints move: the route is pinned at
// the next joint out on each side (or the route's start and end), and the
// stretch between the pins bends with the pointer. While dragging, that
// stretch is matched to walkable paths over and over, so the route keeps
// following real paths. On release, onBend gets { points, from, to, grab,
// bent, matched }: the route with the grabbed point added, the pinned
// stretch, the bent route, and the walkable match for the final position (or
// null if it isn't back yet). onDragging says when a drag starts and ends.
function BendLayer({ active, coordinates, joints, onDragging, onBend }) {
  const map = useMap();
  const latest = useRef({});
  latest.current = { coordinates, joints, onDragging, onBend };

  useEffect(() => {
    if (!active) return undefined;
    const el = map.getContainer();
    let drag = null;

    // What a press at `point` (screen) would grab: { points, grab, from, to } or null
    const hitTest = (point, pointerType) => {
      const { coordinates: coords, joints: jointIndices } = latest.current;
      const kind = pointerType === 'mouse' ? 'mouse' : 'touch';
      const last = coords.length - 1;
      const stops = [...new Set([0, ...jointIndices, last])].sort((x, y) => x - y);
      const screen = coords.map((c) => map.latLngToContainerPoint(c));

      let best = null;
      for (const i of stops) {
        const d = point.distanceTo(screen[i]);
        if (d <= GRAB_JOINT_PIXELS[kind] && (!best || d < best.d)) best = { d, i };
      }
      if (best) {
        // A joint: it moves, pinned at the joints on either side
        const grab = best.i;
        const from = grab === 0 ? 0 : Math.max(...stops.filter((s) => s < grab));
        const to = grab === last ? last : Math.min(...stops.filter((s) => s > grab));
        return { points: coords, grab, from, to };
      }

      let line = null;
      for (let k = 0; k < last; k += 1) {
        const { t, distance } = nearestOnSegment(point, screen[k], screen[k + 1]);
        if (distance <= GRAB_LINE_PIXELS[kind] && (!line || distance < line.distance)) line = { k, t, distance };
      }
      if (!line) return null;
      // The line: a point goes in where it was pressed. The joints on either
      // side of it move too, pinned at the joints beyond them; the route's
      // start and end stay put.
      const { k, t } = line;
      const at = [coords[k][0] + t * (coords[k + 1][0] - coords[k][0]), coords[k][1] + t * (coords[k + 1][1] - coords[k][1])];
      const points = [...coords.slice(0, k + 1), at, ...coords.slice(k + 1)];
      const shifted = stops.map((s) => (s > k ? s + 1 : s));
      const grab = k + 1;
      const before = shifted.filter((s) => s < grab);
      const after = shifted.filter((s) => s > grab);
      const near = before[before.length - 1];
      const far = after[0];
      const from = near === 0 ? 0 : before[before.length - 2];
      const to = far === points.length - 1 ? far : after[1];
      return { points, grab, from, to };
    };

    const bend = (state, pointerLatLng) => {
      const { points, grab, from, to, along, start } = state;
      const delta = [pointerLatLng.lat - start.lat, pointerLatLng.lng - start.lng];
      return bendPath(points, grab, delta, from, to, along);
    };

    const draw = (state) => {
      const { layers, bent, matched, points, from, to, grab } = state;
      const full = matched ? spliceStretch(points, state, matched.result.coordinates) : bent;
      layers.rope.setLatLngs(bent.slice(from, to + 1));
      layers.casing.setLatLngs(full);
      layers.line.setLatLngs(full);
      layers.handle.setLatLng(bent[grab]);
      layers.joints.forEach(({ index, marker }) => marker.setLatLng(bent[index]));
    };

    // Match the bent stretch to walkable paths; one request at a time, and
    // when it's back, again for wherever the pointer is by then
    const match = (state) => {
      if (state.inFlight || state.ended) return;
      const key = state.key;
      state.inFlight = true;
      snapToWalkable(state.bent.slice(state.from, state.to + 1))
        .then((result) => {
          state.inFlight = false;
          state.matched = { key, result };
          if (state.ended) return;
          draw(state);
          if (state.key !== key) match(state);
        })
        .catch(() => {
          state.inFlight = false;
          // Keep showing the last match; the final one on release reports errors
        });
    };

    const end = (state) => {
      state.ended = true;
      if (state.layers) Object.values(state.layers).flat().forEach((layer) => (layer.marker || layer).remove());
      el.style.cursor = '';
      if (el.hasPointerCapture && el.hasPointerCapture(state.id)) el.releasePointerCapture(state.id);
      try {
        if (state.wasDraggable) map.dragging.enable();
      } catch (err) {
        // The map was already torn down (leaving the page)
      }
      if (state.layers) latest.current.onDragging(false);
    };

    const finish = (e, commit) => {
      if (!drag) return;
      const state = drag;
      drag = null;
      end(state);
      if (!commit || !state.moved) return;
      const { points, from, to, grab, bent, matched, key } = state;
      latest.current.onBend({ points, from, to, grab, bent, matched: matched && matched.key === key ? matched.result : null });
    };

    const onDown = (e) => {
      if (drag) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest && e.target.closest('.leaflet-control')) return;
      const hit = hitTest(map.mouseEventToContainerPoint(e), e.pointerType);
      if (!hit) return;  // not on the route: let the map pan as usual
      // Keep the map from panning while the route is pulled
      e.preventDefault();
      e.stopPropagation();
      const wasDraggable = map.dragging.enabled();
      map.dragging.disable();
      el.setPointerCapture(e.pointerId);
      el.style.cursor = 'grabbing';
      drag = {
        id: e.pointerId,
        ...hit,
        along: cumulativeMeters(hit.points),
        start: map.mouseEventToLatLng(e),
        startPoint: map.mouseEventToContainerPoint(e),
        bent: hit.points,
        key: '',
        matched: null,
        inFlight: false,
        ended: false,
        moved: false,
        wasDraggable,
        layers: null,
      };
    };

    const onMove = (e) => {
      if (!drag) {
        // Show that the route can be grabbed
        if (e.pointerType === 'mouse' && e.buttons === 0) {
          el.style.cursor = hitTest(map.mouseEventToContainerPoint(e), 'mouse') ? 'grab' : '';
        }
        return;
      }
      if (e.pointerId !== drag.id) return;
      if (!drag.moved) {
        if (map.mouseEventToContainerPoint(e).distanceTo(drag.startPoint) < MIN_DRAG_PIXELS) return;
        drag.moved = true;
        const { points, from, to, grab } = drag;
        const { joints: jointIndices, coordinates: coords } = latest.current;
        // Joints strictly between the pins move; a grabbed route end moves too
        const jointPoints = new Set(jointIndices.map((j) => coords[j]));
        const moving = [];
        for (let i = from; i <= to; i += 1) {
          if ((i > from && i < to && jointPoints.has(points[i])) || i === grab) moving.push(i);
        }
        drag.layers = {
          rope: L.polyline([], STYLE.bent).addTo(map),
          casing: L.polyline([], STYLE.casing).addTo(map),
          line: L.polyline([], STYLE.route).addTo(map),
          joints: moving.filter((i) => i !== grab).map((index) => ({
            index,
            marker: L.circleMarker(points[index], { ...STYLE.joint, radius: 5 }).addTo(map),
          })),
          // Joints and route ends that stay still, drawn over the moving route
          still: [...new Set([0, ...jointIndices, coords.length - 1])]
            .filter((j) => !moving.some((i) => points[i] === coords[j]))
            .map((j) => {
              let style = { ...STYLE.joint, radius: 5 };
              if (j === 0) style = { ...STYLE.start, radius: 7 };
              else if (j === coords.length - 1) style = { ...STYLE.end, radius: 7 };
              return L.circleMarker(coords[j], style).addTo(map);
            }),
          handle: L.circleMarker(points[grab], { ...STYLE.grabbed, radius: 8 }).addTo(map),
        };
        latest.current.onDragging(true);
      }
      const pointer = map.mouseEventToLatLng(e);
      drag.key = `${pointer.lat},${pointer.lng}`;
      drag.bent = bend(drag, pointer);
      draw(drag);
      match(drag);
    };
    const onUp = (e) => { if (drag && e.pointerId === drag.id) finish(e, true); };
    const onCancel = (e) => { if (drag && e.pointerId === drag.id) finish(e, false); };

    // Capture phase, so a press on the route is seen before the map starts panning
    el.addEventListener('pointerdown', onDown, true);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);

    return () => {
      if (drag) {
        const state = drag;
        drag = null;
        end(state);
      }
      el.style.cursor = '';
      el.removeEventListener('pointerdown', onDown, true);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
    };
  }, [map, active]);

  return null;
}

// Whether `pair` ([[lat, lng], [lat, lng]]) appears as consecutive points in `points`
function containsPair(points, [a, b]) {
  for (let i = 0; i < points.length - 1; i += 1) {
    const p = points[i];
    const q = points[i + 1];
    if (p[0] === a[0] && p[1] === a[1] && q[0] === b[0] && q[1] === b[1]) return true;
  }
  return false;
}

// Lets the user trace a line on the map with a finger or mouse. While active,
// dragging draws instead of panning; each finished stroke goes to onStroke as
// [[lat, lng], ...], and a tap (too short to be a stroke) goes to onTap. The
// map still moves with two fingers, or with a right- or middle-button drag of
// the mouse.
function DrawLayer({ active, onStroke, onTap }) {
  const map = useMap();
  const onStrokeRef = useRef(onStroke);
  const onTapRef = useRef(onTap);
  useEffect(() => {
    onStrokeRef.current = onStroke;
    onTapRef.current = onTap;
  });

  useEffect(() => {
    if (!active) return undefined;
    const el = map.getContainer();
    const previousTouchAction = el.style.touchAction;
    el.style.touchAction = 'none';
    map.dragging.disable();

    let stroke = null; // { id, points, last (screen point), line }
    let pan = null; // { id, last (screen point) }: a right- or middle-button drag moving the map

    const finish = (commit) => {
      if (!stroke) return;
      const { id, points, line } = stroke;
      stroke = null;
      line.remove();
      if (el.hasPointerCapture && el.hasPointerCapture(id)) el.releasePointerCapture(id);
      if (!commit) return;
      if (pathLengthMeters(points) >= MIN_STROKE_METERS) onStrokeRef.current(points);
      else onTapRef.current(points[0]);
    };

    const onDown = (e) => {
      if (e.target.closest && e.target.closest('.leaflet-control')) return;
      if (stroke || pan) {
        // A second finger means a pinch to zoom or pan, so the first one wasn't drawing
        if (stroke && e.pointerType !== 'mouse') finish(false);
        return;
      }
      if (e.pointerType === 'mouse' && (e.button === 1 || e.button === 2)) {
        // Drawing takes the left button, so the other buttons move the map
        e.preventDefault();
        pan = { id: e.pointerId, last: map.mouseEventToContainerPoint(e) };
        el.setPointerCapture(e.pointerId);
        el.style.cursor = 'grabbing';
        return;
      }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      const latlng = map.mouseEventToLatLng(e);
      stroke = {
        id: e.pointerId,
        points: [[latlng.lat, latlng.lng]],
        last: map.mouseEventToContainerPoint(e),
        line: L.polyline([latlng], STYLE.drawing).addTo(map),
      };
      el.setPointerCapture(e.pointerId);
    };
    const onMove = (e) => {
      if (pan && e.pointerId === pan.id) {
        const point = map.mouseEventToContainerPoint(e);
        map.panBy(pan.last.subtract(point), { animate: false });
        pan.last = point;
        return;
      }
      if (!stroke || e.pointerId !== stroke.id) return;
      const point = map.mouseEventToContainerPoint(e);
      if (point.distanceTo(stroke.last) < MIN_STEP_PIXELS) return;
      const latlng = map.mouseEventToLatLng(e);
      stroke.points.push([latlng.lat, latlng.lng]);
      stroke.last = point;
      stroke.line.addLatLng(latlng);
    };
    const endPan = (e) => {
      if (!pan || e.pointerId !== pan.id) return false;
      if (el.hasPointerCapture && el.hasPointerCapture(pan.id)) el.releasePointerCapture(pan.id);
      pan = null;
      el.style.cursor = '';
      return true;
    };
    const onUp = (e) => {
      if (endPan(e)) return;
      if (stroke && e.pointerId === stroke.id) finish(true);
    };
    const onCancel = (e) => {
      if (endPan(e)) return;
      if (stroke && e.pointerId === stroke.id) finish(false);
    };
    // Right-dragging moves the map, so no menu on release
    const onContextMenu = (e) => e.preventDefault();

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('contextmenu', onContextMenu);

    return () => {
      finish(false);
      el.removeEventListener('contextmenu', onContextMenu);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.style.touchAction = previousTouchAction;
      try {
        map.dragging.enable();
      } catch (err) {
        // The map was already torn down (leaving the page)
      }
    };
  }, [map, active]);

  return null;
}

// Outside drawing mode, a click on the map (not a pan) goes to onTap as [lat, lng]
function TapLayer({ active, onTap }) {
  useMapEvents({
    click: (e) => { if (active) onTap([e.latlng.lat, e.latlng.lng]); },
  });
  return null;
}

// Loads every bathroom in the visible area after the map stops moving
function LoadBathrooms({ onLoad }) {
  const timer = useRef(null);
  const request = useRef(0);
  const map = useMapEvents({ moveend: () => schedule() });

  const schedule = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const id = ++request.current;
      fetchBathroomsInView(map.getBounds())
        .then((data) => { if (id === request.current) onLoad(data.bathrooms); })
        .catch(() => {});  // routes still work without them
    }, 250);
  };

  useEffect(() => {
    schedule();
    return () => clearTimeout(timer.current);
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

// Fits the map to `lines` (a saved route or suggestions) once, whenever a new
// set arrives, clear of the bottom card
function FitLines({ lines }) {
  const map = useMap();
  useEffect(() => {
    const points = (lines || []).flat();
    if (!points.length) return;
    // Small screens can't spare the card's full height, so pad by a share of it
    const height = map.getSize().y;
    map.fitBounds(points, {
      paddingTopLeft: [40, Math.min(60, height * 0.15)],
      paddingBottomRight: [40, Math.min(320, height * 0.4)],
    });
  }, [map, lines]);
  return null;
}

// Used when a route is saved without a name
function defaultRouteName(now = new Date()) {
  return `${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} route`;
}

// The route made of all `legs` (see RoutePlanner), or null until every one is matched
function joinLegs(legs) {
  const routed = legs.filter((l) => l.route);
  if (!routed.length || legs.some(needsMatch)) return null;
  const coordinates = [];
  routed.forEach(({ route: r }) => {
    const last = coordinates[coordinates.length - 1];
    const first = r.coordinates[0];
    const joined = last && first && last[0] === first[0] && last[1] === first[1];
    coordinates.push(...(joined ? r.coordinates.slice(1) : r.coordinates));
  });
  return {
    coordinates,
    gaps: routed.flatMap((l) => l.route.gaps),
    distance_meters: routed.reduce((sum, l) => sum + l.route.distance_meters, 0),
    adjusted: routed.some((l) => l.route.adjusted),
  };
}

// A lone first tap is only a start point, so there's nothing to match yet
const needsMatch = (leg) => !leg.route && leg.sketch.length >= 2;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// What went wrong, in words the user can act on
function describeSnapError(err) {
  if (!err.response) return "Can't reach the server. Check your connection and try again.";
  if (err.response.status === 404) return 'Route matching is not available on the server yet.';
  return err.response.data?.message || "Couldn't match your route to walkable paths.";
}

function formatMiles(meters) {
  const miles = metersToMiles(meters);
  return `${miles >= 1 ? miles.toFixed(1) : miles.toFixed(2)} ${miles === 1 ? 'mile' : 'miles'}`;
}

export default function RoutePlanner() {
  const navigate = useNavigate();
  const savedRouteId = useLocation().state?.savedRouteId;
  // A saved route opened from the profile, shown until the user starts a new one
  const [viewing, setViewing] = useState(null);
  const [viewError, setViewError] = useState('');
  // The route once it's been saved, so it can't be saved twice
  const [savedId, setSavedId] = useState(null);
  const [routeName, setRouteName] = useState('');
  const [saveState, setSaveState] = useState({ busy: false, error: '' });
  const [location, setLocation] = useState(null);
  const [locationError, setLocationError] = useState('');
  // The route is built in legs, one per stroke or tap: { id, sketch, route, error }.
  // A leg's sketch starts where the previous leg ended, and each leg is matched
  // to walkable paths once, so adding a leg leaves the earlier ones as they are.
  // Reshaping the route adds a leg with `whole` set: its route is the entire
  // route so far and stands in for every leg before it. Undo drops the last leg.
  const [legs, setLegs] = useState([]);
  const legsRef = useRef(legs);
  legsRef.current = legs;
  const nextLegId = useRef(1);
  // A drag that's being matched to walkable paths: the bent route, shown meanwhile
  const [bending, setBending] = useState(null);
  const [bendError, setBendError] = useState('');
  // The user is pulling the route right now
  const [dragging, setDragging] = useState(false);
  // Bathrooms in the visible area
  const [bathrooms, setBathrooms] = useState([]);
  // Picking a route with more bathrooms: { loading, error, original, options,
  // bathrooms, picked } while the list is open, null otherwise
  const [choosing, setChoosing] = useState(null);
  // Bumped whenever the legs change, so a drag matched against an older route
  // is dropped
  const generation = useRef(0);

  useEffect(() => {
    if (!navigator.geolocation) {
      setLocationError('Location unavailable');
      setLocation(FALLBACK_LOCATION);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => setLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => {
        setLocationError('Location unavailable');
        setLocation(FALLBACK_LOCATION);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }, []);

  useEffect(() => {
    if (!savedRouteId) return undefined;
    let cancelled = false;
    fetchSavedRoute(savedRouteId)
      // Not if the user has already started drawing something else
      .then((saved) => { if (!cancelled && !legsRef.current.length) setViewing(saved); })
      .catch(() => { if (!cancelled) setViewError("Couldn't load that route."); });
    return () => { cancelled = true; };
  }, [savedRouteId]);

  // Any change to the legs makes it a different route from the one saved,
  // reshaped or compared before
  useEffect(() => {
    generation.current += 1;
    setBending(null);
    setBendError('');
    setChoosing(null);
    setSavedId(null);
    setSaveState({ busy: false, error: '' });
  }, [legs]);

  const updateLeg = (id, changes) => setLegs((all) => all.map((l) => (l.id === id ? { ...l, ...changes } : l)));

  // A leg undone while it was being matched is simply not found when the answer comes back
  const matchLeg = (leg) => {
    snapToWalkable(leg.sketch)
      .then((result) => updateLeg(leg.id, { route: result }))
      .catch((err) => updateLeg(leg.id, { error: describeSnapError(err) }));
  };

  // A new leg continues from where the route ends now: the end of the last
  // leg's matched route, or of its sketch while that's still being matched
  const addLeg = (points, { fromLocation = false } = {}) => {
    const last = legsRef.current[legsRef.current.length - 1];
    let start = null;
    if (last) {
      const path = last.route ? last.route.coordinates : last.sketch;
      start = path[path.length - 1];
    } else if (fromLocation && location && !locationError) {
      start = [location.lat, location.lng];
    }
    const leg = { id: nextLegId.current++, sketch: start ? [start, ...points] : points, route: null, error: '' };
    setLegs((all) => [...all, leg]);
    if (needsMatch(leg)) matchLeg(leg);
  };
  // The route as reshaped, in place of all the legs so far
  const replaceRoute = (newRoute) => {
    const leg = { id: nextLegId.current++, whole: true, sketch: [], route: newRoute, error: '' };
    setLegs((all) => [...all, leg]);
  };

  const retryFailed = () => {
    legs.filter((l) => l.error).forEach((l) => {
      updateLeg(l.id, { error: '' });
      matchLeg(l);
    });
  };

  const stopViewing = () => {
    setViewing(null);
    setViewError('');
  };
  const addStroke = (points) => {
    stopViewing();
    addLeg(points);
  };
  // The first tap routes from the user's real location (not the fallback shown when it's unknown)
  const addPoint = (point) => {
    stopViewing();
    addLeg([point], { fromLocation: true });
  };
  const undo = () => setLegs((all) => all.slice(0, -1));
  const clear = () => setLegs([]);

  // The legs that make up the route: the last reshaped route and what came after it
  const current = useMemo(() => legs.slice(Math.max(legs.map((l) => Boolean(l.whole)).lastIndexOf(true), 0)), [legs]);
  const matching = current.some((l) => needsMatch(l) && !l.error);
  const error = current.find((l) => l.error)?.error || '';
  // The whole route, once every leg is matched
  const shown = useMemo(() => joinLegs(current), [current]);
  const joints = useMemo(() => (shown ? findTurns(shown.coordinates) : []), [shown]);

  // The user pulled the route: splice the walkable match for the stretch
  // that moved back in, leaving the rest of the route as it was. If the match
  // for where the drag ended isn't back yet, get it first.
  const bend = (drag) => {
    const { points, from, to, bent, matched } = drag;
    const base = shown;
    const keep = (result) => {
      const coordinates = spliceStretch(points, drag, result.coordinates);
      const keptGaps = base.gaps.filter((gap) => containsPair(points.slice(0, from + 1), gap)
        || containsPair(points.slice(to), gap));
      replaceRoute({
        coordinates,
        distance_meters: pathLengthMeters(coordinates),
        adjusted: false,
        gaps: [...keptGaps, ...result.gaps],
      });
    };
    setBendError('');
    if (matched) {
      keep(matched);
      return;
    }
    const started = generation.current;
    setBending(bent);
    snapToWalkable(bent.slice(from, to + 1))
      .then((result) => {
        if (generation.current !== started) return;
        keep(result);
        setBending(null);
      })
      .catch((err) => {
        if (generation.current !== started) return;
        setBendError(describeSnapError(err));
        setBending(null);
      });
  };

  const save = async (e) => {
    e.preventDefault();
    const started = generation.current;
    setSaveState({ busy: true, error: '' });
    try {
      const saved = await saveRoute(routeName.trim() || defaultRouteName(), shown);
      setRouteName('');
      // Changed while it was saving: what's on the map now isn't saved
      if (generation.current !== started) return;
      setSavedId(saved.id);
      setSaveState({ busy: false, error: '' });
    } catch (err) {
      if (generation.current !== started) return;
      setSaveState({ busy: false, error: err.response?.data?.message || "Couldn't save the route. Try again." });
    }
  };

  const removeViewing = async () => {
    try {
      await deleteSavedRoute(viewing.id);
      navigate('/home/profile');
    } catch {
      setViewError("Couldn't remove the route. Try again.");
    }
  };

  const busy = matching || Boolean(bending);
  // What's drawn as the route: a saved one, or each leg that's been matched
  let drawn = current.map((l) => l.route).filter(Boolean);
  if (viewing) drawn = [viewing];
  else if (shown) drawn = [shown];
  let routeStart = null;
  let routeEnd = null;
  if (drawn.length) {
    const lastDrawn = drawn[drawn.length - 1].coordinates;
    routeStart = drawn[0].coordinates[0];
    routeEnd = lastDrawn[lastDrawn.length - 1];
  }
  // While the first leg is being matched, or is only a tap
  if (!viewing && current.length && !current[0].route) routeStart = current[0].sketch[0];

  let status;
  if (viewing) {
    status = (
      <>
        <p className="route-card__title">{viewing.name}</p>
        <p className="muted">
          {formatMiles(viewing.distance_meters)} · {plural(viewing.bathroom_count, 'bathroom')} nearby
        </p>
        {viewError && <p className="error">{viewError}</p>}
      </>
    );
  } else if (viewError && !legs.length) {
    status = <p className="error">{viewError}</p>;
  } else if (error) {
    status = (
      <>
        <p className="error">{error}</p>
        <button type="button" className="route-card__retry" onClick={retryFailed}>
          Try again
        </button>
      </>
    );
  } else if (matching) {
    status = <p className="muted">Matching your route to walkable paths…</p>;
  } else if (bending) {
    status = <p className="muted">Fitting your change to walkable paths…</p>;
  } else if (shown) {
    status = (
      <>
        <p className="route-card__distance">{formatMiles(shown.distance_meters)}</p>
        {bendError && <p className="error">{bendError} Your route is unchanged.</p>}
        {shown.adjusted && (
          <p className="muted">Parts of your drawing weren't on a walkable path, so they were moved onto the nearest one.</p>
        )}
        {shown.gaps.length > 0 && (
          <p className="muted">Dashed red stretches can't be reached on foot.</p>
        )}
        <p className="muted">Drag the route or its joints to reshape it.</p>
      </>
    );
  } else if (legs.length) {
    status = <p className="muted">Tap another spot to route there.</p>;
  }

  // Navigation along the route comes later; for now the button is the way in
  const start = () => {};

  // Ask for routes like this one that pass more bathrooms
  const findBathroomRoutes = () => {
    const base = shown;
    const started = generation.current;
    setChoosing({ loading: true });
    fetchBathroomRoutes(base.coordinates)
      .then((data) => {
        if (generation.current !== started) return;
        setChoosing((current) => current && {
          ...data,
          bathrooms: new Map(data.bathrooms.map((b) => [b.id, b])),
          picked: data.options.length ? 0 : null,
        });
      })
      .catch((err) => {
        if (generation.current !== started) return;
        setChoosing((current) => current && { error: describeSnapError(err) });
      });
  };
  // Use the picked suggestion as the route; Undo goes back to the one before
  const useBathroomRoute = () => {
    const option = choosing.options[choosing.picked];
    const keptGaps = shown.gaps.filter((gap) => containsPair(option.coordinates, gap));
    replaceRoute({
      coordinates: option.coordinates,
      distance_meters: option.distance_meters,
      adjusted: false,
      gaps: keptGaps,
    });
  };
  const pickedOption = choosing && choosing.options && choosing.picked != null
    ? choosing.options[choosing.picked] : null;
  const highlighted = new Set(pickedOption ? pickedOption.bathroom_ids : []);
  const suggestionLines = useMemo(
    () => (choosing && choosing.options ? choosing.options.map((o) => o.coordinates) : null),
    [choosing && choosing.options],  // eslint-disable-line react-hooks/exhaustive-deps
  );
  const viewingLines = useMemo(() => (viewing ? [viewing.coordinates] : null), [viewing]);

  // A saved route can be shown before (or without) the user's location
  const center = location
    || (viewing && { lat: viewing.coordinates[0][0], lng: viewing.coordinates[0][1] });
  if (!center) {
    return (
      <div className="route-planner route-planner--loading">
        <p className="muted">{savedRouteId && !viewError ? 'Loading route…' : 'Finding you…'}</p>
      </div>
    );
  }

  return (
    <div className={`route-planner${viewing ? '' : ' route-planner--drawing'}`}>
      <MapContainer
        className="route-planner__map"
        center={[center.lat, center.lng]}
        zoom={16}
        zoomControl={false}
        attributionControl={false}
        /* Each click adds a point, so a double click would add two */
        doubleClickZoom={false}
      >
        <Basemap />
        <ZoomControl position="topleft" />
        {location && (
          <CircleMarker
            center={[location.lat, location.lng]}
            radius={8}
            pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#1a9be6', fillOpacity: 1, interactive: false }}
          />
        )}
        {bathrooms.map((b) => (
          <CircleMarker
            key={b.id}
            center={[b.latitude, b.longitude]}
            radius={highlighted.has(b.id) ? 7 : 5}
            pathOptions={{
              ...(highlighted.has(b.id) ? STYLE.bathroomOnRoute : STYLE.bathroom),
              fillOpacity: b.status === 'closed' ? 0.35 : STYLE.bathroom.fillOpacity,
            }}
          />
        ))}
        {/* Suggested bathrooms the map hasn't loaded yet (off screen when they came) */}
        {pickedOption && pickedOption.bathroom_ids
          .filter((id) => !bathrooms.some((b) => b.id === id) && choosing.bathrooms.get(id))
          .map((id) => {
            const b = choosing.bathrooms.get(id);
            return <CircleMarker key={`s${id}`} center={[b.latitude, b.longitude]} radius={7} pathOptions={STYLE.bathroomOnRoute} />;
          })}
        {/* What was drawn: solid while its leg is being matched, a faint ghost after */}
        {!choosing && current.map((l) => l.sketch.length > 1 && (
          <Polyline key={`sketch-${l.id}`} positions={l.sketch} pathOptions={l.route ? STYLE.sketchGhost : STYLE.sketch} />
        ))}
        {bending && <Polyline positions={bending} pathOptions={STYLE.bent} />}
        {choosing && shown && (
          <>
            <Polyline positions={shown.coordinates} pathOptions={STYLE.original} />
            {(choosing.options || []).map((option, i) => i !== choosing.picked && (
              <Polyline
                // eslint-disable-next-line react/no-array-index-key
                key={i}
                positions={option.coordinates}
                pathOptions={STYLE.option}
                eventHandlers={{ click: () => setChoosing((c) => ({ ...c, picked: i })) }}
              />
            ))}
            {pickedOption && (
              <>
                <Polyline positions={pickedOption.coordinates} pathOptions={STYLE.casing} />
                <Polyline positions={pickedOption.coordinates} pathOptions={STYLE.route} />
              </>
            )}
            <CircleMarker center={routeStart} radius={7} pathOptions={STYLE.start} />
            <CircleMarker center={routeEnd} radius={7} pathOptions={STYLE.end} />
          </>
        )}
        {!bending && !choosing && drawn.map((r, k) => (
          // eslint-disable-next-line react/no-array-index-key
          <React.Fragment key={k}>
            <Polyline positions={r.coordinates} pathOptions={dragging ? STYLE.sketchGhost : STYLE.casing} />
            {!dragging && <Polyline positions={r.coordinates} pathOptions={STYLE.route} />}
            {!dragging && (r.gaps || []).map((gap, i) => (
              // eslint-disable-next-line react/no-array-index-key
              <Polyline key={i} positions={gap} pathOptions={STYLE.gap} />
            ))}
          </React.Fragment>
        ))}
        {!bending && !choosing && !dragging && (
          <>
            {shown && joints.map((i) => (
              <CircleMarker key={i} center={shown.coordinates[i]} radius={5} pathOptions={STYLE.joint} />
            ))}
            {routeStart && <CircleMarker center={routeStart} radius={7} pathOptions={STYLE.start} />}
            {routeEnd && <CircleMarker center={routeEnd} radius={7} pathOptions={STYLE.end} />}
          </>
        )}
        {/* Drawing is on unless a saved route is open; a press on the route itself reshapes it instead */}
        <DrawLayer active={!choosing && !viewing} onStroke={addStroke} onTap={addPoint} />
        <TapLayer active={Boolean(viewing)} onTap={addPoint} />
        <BendLayer
          active={Boolean(shown) && !busy && !choosing && !viewing}
          coordinates={shown ? shown.coordinates : []}
          joints={joints}
          onDragging={setDragging}
          onBend={bend}
        />
        <LoadBathrooms onLoad={setBathrooms} />
        <FitLines lines={suggestionLines} />
        <FitLines lines={viewingLines} />
      </MapContainer>

      {!viewing && (locationError || !legs.length) && (
        <div className="route-planner__notice">
          {locationError && `${locationError}. Showing a sample area. `}
          {!legs.length && 'Trace your route on the map, or tap a spot to route there.'}
        </div>
      )}

      {!legs.length && status && (
        <section className="route-card" aria-live="polite">
          <div className="route-card__status">{status}</div>
          {viewing && (
            <div className="route-card__actions">
              <button type="button" className="route-btn route-btn--primary" onClick={stopViewing}>Draw new route</button>
              <button type="button" className="route-btn" onClick={removeViewing}>Remove</button>
            </div>
          )}
        </section>
      )}
      {legs.length > 0 && !choosing && (
        <section className="route-card" aria-live="polite">
          <div className="route-card__status">{status}</div>
          {shown && !busy && (savedId ? (
            <p className="route-card__saved">Saved to your profile</p>
          ) : (
            <form className="route-card__save" onSubmit={save}>
              <input
                className="route-card__name"
                value={routeName}
                maxLength={100}
                placeholder={defaultRouteName()}
                aria-label="Route name"
                onChange={(e) => setRouteName(e.target.value)}
              />
              <button type="submit" className="route-btn" disabled={saveState.busy}>
                {saveState.busy ? 'Saving…' : 'Save'}
              </button>
            </form>
          ))}
          {saveState.error && <p className="error route-card__save-error">{saveState.error}</p>}
          <div className="route-card__actions">
            <button type="button" className="route-btn" onClick={undo} disabled={Boolean(bending)}>Undo</button>
            <button type="button" className="route-btn" onClick={clear}>Clear</button>
            <button type="button" className="route-btn" onClick={findBathroomRoutes} disabled={!shown || busy}>
              More bathrooms
            </button>
            <button
              type="button"
              className="route-btn route-btn--play"
              onClick={start}
              disabled={!shown || busy}
              aria-label="Start"
              title="Start"
            >
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor" />
              </svg>
            </button>
          </div>
        </section>
      )}
      {choosing && (
        <section className="route-card route-card--choosing" aria-live="polite">
          <h2 className="route-card__title">Routes with more bathrooms</h2>
          {choosing.loading && <p className="muted">Finding routes nearby that pass more bathrooms…</p>}
          {choosing.error && <p className="error">{choosing.error}</p>}
          {choosing.options && !choosing.options.length && (
            <p className="muted">No routes nearby pass more bathrooms than yours while staying about as long.</p>
          )}
          {choosing.options && choosing.options.length > 0 && (
            <>
              <p className="muted">
                Yours passes {plural(choosing.original.bathroom_ids.length, 'bathroom')}. Tap a route to see it.
              </p>
              <ul className="route-options">
                {choosing.options.map((option, i) => {
                  const gained = option.bathroom_ids.length - choosing.original.bathroom_ids.length;
                  return (
                    // eslint-disable-next-line react/no-array-index-key
                    <li key={i}>
                      <button
                        type="button"
                        className={`route-option${i === choosing.picked ? ' route-option--picked' : ''}`}
                        aria-pressed={i === choosing.picked}
                        onClick={() => setChoosing((c) => ({ ...c, picked: i }))}
                      >
                        <span className="route-option__name">Route {i + 1}</span>
                        <span className="route-option__meta">
                          {plural(option.bathroom_ids.length, 'bathroom')} (+{gained}) · {formatMiles(option.distance_meters)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <div className="route-card__actions">
            <button type="button" className="route-btn" onClick={() => setChoosing(null)}>Go back</button>
            <button
              type="button"
              className="route-btn route-btn--primary"
              onClick={useBathroomRoute}
              disabled={!pickedOption}
            >
              Select
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
