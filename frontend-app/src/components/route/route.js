import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { MapContainer, Polyline, CircleMarker, ZoomControl, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import Basemap from '../map/basemap';
import { snapToWalkable, metersToMiles } from '../../data/routes';
import { fetchSavedRoute, saveRoute, deleteSavedRoute } from '../../data/profile';
import { pathLengthMeters } from '../../utils/geometry';
import './route.css';

// Used when the browser can't or won't share a location
const FALLBACK_LOCATION = { lat: 40.7128, lng: -74.006 };

// Strokes shorter than this are taps, not drawings
const MIN_STROKE_METERS = 15;
// Skip pointer moves smaller than this many screen pixels
const MIN_STEP_PIXELS = 3;

const STYLE = {
  drawing: { color: '#2b1d12', weight: 4, opacity: 0.8, interactive: false },
  // The raw sketch: solid while it's being matched, a faint dashed ghost once the route is back
  sketch: { color: '#2b1d12', weight: 3, opacity: 0.7, interactive: false },
  sketchGhost: { color: '#7a6a5c', weight: 2, opacity: 0.7, dashArray: '2 6', interactive: false },
  casing: { color: '#ffffff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false },
  route: { color: '#8b5e3c', weight: 5, lineCap: 'round', lineJoin: 'round', interactive: false },
  gap: { color: '#c0392b', weight: 4, dashArray: '6 8', interactive: false },
};

// Lets the user trace a line on the map with a finger or mouse. While active,
// dragging draws instead of panning; each finished stroke goes to onStroke as
// [[lat, lng], ...], and a tap (too short to be a stroke) goes to onTap.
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
      if (stroke) return;  // a second finger is pinch-zooming, not drawing
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest && e.target.closest('.leaflet-control')) return;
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
      if (!stroke || e.pointerId !== stroke.id) return;
      const point = map.mouseEventToContainerPoint(e);
      if (point.distanceTo(stroke.last) < MIN_STEP_PIXELS) return;
      const latlng = map.mouseEventToLatLng(e);
      stroke.points.push([latlng.lat, latlng.lng]);
      stroke.last = point;
      stroke.line.addLatLng(latlng);
    };
    const onUp = (e) => { if (stroke && e.pointerId === stroke.id) finish(true); };
    const onCancel = (e) => { if (stroke && e.pointerId === stroke.id) finish(false); };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);

    return () => {
      finish(false);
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

// Frames a saved route when it's opened, clear of the bottom card
function FitRoute({ coordinates }) {
  const map = useMap();
  useEffect(() => {
    if (!coordinates?.length) return;
    // Small screens can't spare the card's full height, so pad by a share of it
    const height = map.getSize().y;
    map.fitBounds(coordinates, {
      paddingTopLeft: [40, Math.min(60, height * 0.15)],
      paddingBottomRight: [40, Math.min(200, height * 0.4)],
    });
  }, [map, coordinates]);
  return null;
}

// Used when a route is saved without a name
function defaultRouteName(now = new Date()) {
  return `${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} route`;
}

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
  // A saved route opened from the profile, shown until the user starts drawing
  const [viewing, setViewing] = useState(null);
  const [viewError, setViewError] = useState('');
  // The drawn route once it's been saved, so it can't be saved twice
  const [savedId, setSavedId] = useState(null);
  const [routeName, setRouteName] = useState('');
  const [saveState, setSaveState] = useState({ busy: false, error: '' });
  const [location, setLocation] = useState(null);
  const [locationError, setLocationError] = useState('');
  const [drawing, setDrawing] = useState(false);
  // The route is built in legs, one per stroke or tap: { id, sketch, route, error }.
  // A leg's sketch starts where the previous leg ended, and each leg is matched
  // to walkable paths once, so adding a leg leaves the earlier ones as they are.
  const [legs, setLegs] = useState([]);
  const legsRef = useRef(legs);
  legsRef.current = legs;
  const nextLegId = useRef(1);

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
      .then((saved) => { if (!cancelled) setViewing(saved); })
      .catch(() => { if (!cancelled) setViewError("Couldn't load that route."); });
    return () => { cancelled = true; };
  }, [savedRouteId]);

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
    // A lone first tap (no location to start from) is only a start point
    if (leg.sketch.length >= 2) matchLeg(leg);
  };

  const retryFailed = () => {
    legs.filter((l) => l.error).forEach((l) => {
      updateLeg(l.id, { error: '' });
      matchLeg(l);
    });
  };

  // Any change to the legs makes it a different route from the one saved
  useEffect(() => {
    setSavedId(null);
    setSaveState({ busy: false, error: '' });
  }, [legs]);

  const stopViewing = () => {
    setViewing(null);
    setViewError('');
  };
  const addStroke = (points) => addLeg(points);
  // The first tap routes from the user's real location (not the fallback shown when it's unknown)
  const addPoint = (point) => {
    stopViewing();
    addLeg([point], { fromLocation: true });
  };
  const undo = () => setLegs((all) => all.slice(0, -1));
  const clear = () => setLegs([]);

  const matching = legs.some((l) => l.sketch.length >= 2 && !l.route && !l.error);
  const error = legs.find((l) => l.error)?.error || '';
  // The whole route, once every leg is matched
  const route = useMemo(() => {
    const routed = legs.filter((l) => l.route);
    if (!routed.length || routed.length !== legs.filter((l) => l.sketch.length >= 2).length) return null;
    const coordinates = [];
    routed.forEach(({ route: r }) => {
      const last = coordinates[coordinates.length - 1];
      const pts = last && r.coordinates.length && last[0] === r.coordinates[0][0] && last[1] === r.coordinates[0][1]
        ? r.coordinates.slice(1) : r.coordinates;
      coordinates.push(...pts);
    });
    return {
      coordinates,
      gaps: routed.flatMap((l) => l.route.gaps),
      distance_meters: routed.reduce((sum, l) => sum + l.route.distance_meters, 0),
      adjusted: routed.some((l) => l.route.adjusted),
    };
  }, [legs]);

  const toggleDrawing = () => {
    stopViewing();
    setDrawing((d) => !d);
  };

  const save = async (e) => {
    e.preventDefault();
    setSaveState({ busy: true, error: '' });
    try {
      const saved = await saveRoute(routeName.trim() || defaultRouteName(), route);
      setSavedId(saved.id);
      setRouteName('');
      setSaveState({ busy: false, error: '' });
    } catch (err) {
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

  const firstLeg = legs[0];
  const lastRouted = [...legs].reverse().find((l) => l.route);
  const routeStart = viewing ? viewing.coordinates[0]
    : firstLeg && (firstLeg.route ? firstLeg.route.coordinates[0] : firstLeg.sketch[0]);
  const routeEnd = viewing ? viewing.coordinates[viewing.coordinates.length - 1]
    : lastRouted && lastRouted.route.coordinates[lastRouted.route.coordinates.length - 1];
  const lonePoint = legs.length === 1 && firstLeg.sketch.length === 1;

  let status;
  if (viewing) {
    status = (
      <>
        <p className="route-card__title">{viewing.name}</p>
        <p className="muted">
          {formatMiles(viewing.distance_meters)} · {viewing.bathroom_count}{' '}
          {viewing.bathroom_count === 1 ? 'bathroom' : 'bathrooms'} nearby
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
  } else if (route) {
    status = (
      <>
        <p className="route-card__distance">{formatMiles(route.distance_meters)}</p>
        {route.adjusted && (
          <p className="muted">Parts of your drawing weren't on a walkable path, so they were moved onto the nearest one.</p>
        )}
        {route.gaps.length > 0 && (
          <p className="muted">Dashed red stretches can't be reached on foot.</p>
        )}
      </>
    );
  } else if (drawing) {
    status = <p className="muted">Drag across the map to trace your route.</p>;
  } else {
    status = (
      <p className="muted">
        {lonePoint
          ? 'Tap another spot to route there.'
          : 'Tap the map to route somewhere, or tap Draw route to trace your own.'}
      </p>
    );
  }

  return (
    <div className={`route-planner${drawing ? ' route-planner--drawing' : ''}`}>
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
        {viewing && <FitRoute coordinates={viewing.coordinates} />}
        {/* What was drawn: solid while its leg is being matched, a faint ghost after */}
        {legs.map((l) => l.sketch.length > 1 && (
          <Polyline key={`sketch-${l.id}`} positions={l.sketch} pathOptions={l.route ? STYLE.sketchGhost : STYLE.sketch} />
        ))}
        {(viewing ? [viewing] : legs.map((l) => l.route).filter(Boolean)).map((r, i) => (
          // eslint-disable-next-line react/no-array-index-key
          <React.Fragment key={i}>
            <Polyline positions={r.coordinates} pathOptions={STYLE.casing} />
            <Polyline positions={r.coordinates} pathOptions={STYLE.route} />
            {(r.gaps || []).map((gap, j) => (
              // eslint-disable-next-line react/no-array-index-key
              <Polyline key={j} positions={gap} pathOptions={STYLE.gap} />
            ))}
          </React.Fragment>
        ))}
        {routeStart && (
          <CircleMarker
            center={routeStart}
            radius={7}
            pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#2e7d32', fillOpacity: 1, interactive: false }}
          />
        )}
        {routeEnd && (
          <CircleMarker
            center={routeEnd}
            radius={7}
            pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#c0392b', fillOpacity: 1, interactive: false }}
          />
        )}
        <DrawLayer active={drawing} onStroke={addStroke} onTap={addPoint} />
        <TapLayer active={!drawing} onTap={addPoint} />
      </MapContainer>

      {locationError && !viewing && (
        <div className="route-planner__notice">{locationError}. Showing a sample area.</div>
      )}

      <section className="route-card" aria-live="polite">
        <div className="route-card__status">{status}</div>
        {route && !matching && (
          savedId ? (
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
          )
        )}
        {saveState.error && <p className="error route-card__save-error">{saveState.error}</p>}
        <div className="route-card__actions">
          <button
            type="button"
            className={`route-btn route-btn--primary${drawing ? ' route-btn--active' : ''}`}
            aria-pressed={drawing}
            onClick={toggleDrawing}
          >
            {drawing ? 'Stop drawing' : (viewing ? 'Draw new route' : 'Draw route')}
          </button>
          {viewing ? (
            <button type="button" className="route-btn" onClick={removeViewing}>Remove</button>
          ) : (
            <>
              <button type="button" className="route-btn" onClick={undo} disabled={!legs.length}>Undo</button>
              <button type="button" className="route-btn" onClick={clear} disabled={!legs.length}>Clear</button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
