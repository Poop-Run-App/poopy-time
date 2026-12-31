import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { MapContainer, Marker, CircleMarker, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import Basemap from '../map/basemap';
import {
  fetchNearbyBathrooms, fetchBathroomsInView, distanceMiles, hoursStatus, openFirst,
} from '../../data/bathrooms';
import { fetchSavedBathrooms, setBathroomSaved, setBathroomNote } from '../../data/profile';
import './emergency.css';

const GENDER_LABELS = {
  unisex: 'Unisex',
  separate: "Separate men's and women's",
  men: 'Men only',
  women: 'Women only',
};

// Used when the browser can't or won't share a location
const FALLBACK_LOCATION = { lat: 40.7128, lng: -74.006 };

const pinIcon = (number, selected, closed) => L.divIcon({
  className: '',
  html: `<div class="pin${selected ? ' pin--selected' : ''}${closed ? ' pin--closed' : ''}"><span>${number}</span></div>`,
  iconSize: [32, 42],
  iconAnchor: [16, 42],
});

// Loads every bathroom in the visible area after the map stops moving
function LoadInView({ onLoad }) {
  const timer = useRef(null);
  const request = useRef(0);
  const map = useMapEvents({ moveend: () => schedule() });

  const schedule = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const id = ++request.current;
      fetchBathroomsInView(map.getBounds())
        .then((data) => { if (id === request.current) onLoad(data); })
        .catch(() => {});  // the nearby list still works without these
    }, 250);
  };

  useEffect(() => {
    schedule();
    return () => clearTimeout(timer.current);
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

// Keeps the bottom card from covering pins
const MAP_PADDING = { paddingTopLeft: [40, 60], paddingBottomRight: [40, 180] };

// Frames the user and every bathroom once, then only pans when the
// selected pin would be off screen
function KeepInView({ location, bathrooms, selected, focus }) {
  const map = useMap();
  const framed = useRef(false);
  useEffect(() => {
    if (framed.current) return;
    if (focus) {
      framed.current = true;
      map.setView([focus.latitude, focus.longitude], 16);
      return;
    }
    if (!bathrooms.length) return;
    framed.current = true;
    const points = [[location.lat, location.lng], ...bathrooms.map((b) => [b.latitude, b.longitude])];
    map.fitBounds(points, MAP_PADDING);
  }, [map, location, bathrooms, focus]);
  useEffect(() => {
    if (selected) map.panInside([selected.latitude, selected.longitude], MAP_PADDING);
  }, [map, selected]);
  return null;
}

// The user's own note on a saved bathroom: shown on the card, edited in place
function BathroomNote({ note, onSave }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note || '');
  const [state, setState] = useState({ busy: false, error: '' });

  const save = async (e) => {
    e.preventDefault();
    setState({ busy: true, error: '' });
    try {
      await onSave(text.trim());
      setEditing(false);
      setState({ busy: false, error: '' });
    } catch (err) {
      setState({ busy: false, error: err.response?.data?.message || "Couldn't save the note. Try again." });
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        className={`bathroom-note${note ? '' : ' bathroom-note--empty'}`}
        onClick={() => { setText(note || ''); setEditing(true); }}
      >
        {note || '+ Add a note'}
      </button>
    );
  }
  return (
    <form className="bathroom-note-form" onSubmit={save}>
      <textarea
        className="bathroom-note-form__input"
        value={text}
        maxLength={500}
        rows={2}
        placeholder="e.g. Code is 1234, ask at the front desk"
        aria-label="Your note"
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      {state.error && <p className="error">{state.error}</p>}
      <div className="bathroom-note-form__actions">
        <button type="button" className="bathroom-note-form__btn" onClick={() => setEditing(false)}>Cancel</button>
        <button type="submit" className="bathroom-note-form__btn bathroom-note-form__btn--primary" disabled={state.busy}>
          {state.busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}

export default function Emergency() {
  // A saved bathroom opened from the profile, selected even if it's far away
  const focus = useLocation().state?.bathroom;
  const [location, setLocation] = useState(null);
  const [locationError, setLocationError] = useState('');
  const [selectedId, setSelectedId] = useState(focus?.id ?? null);
  const [showInfo, setShowInfo] = useState(false);
  // Saved bathroom id -> the user's note (null if none)
  const [saved, setSaved] = useState(() => new Map());

  useEffect(() => {
    fetchSavedBathrooms()
      .then((list) => setSaved(new Map(list.map((b) => [b.id, b.note]))))
      .catch(() => {});  // the bookmark just starts unfilled
  }, []);

  const setEntry = (id, on, note = null) => setSaved((all) => {
    const next = new Map(all);
    if (on) next.set(id, note); else next.delete(id);
    return next;
  });

  const toggleSaved = (id) => {
    const wasSaved = saved.has(id);
    const note = saved.get(id) ?? null;
    setEntry(id, !wasSaved);
    // Put it back as it was, note included, if the server says no
    setBathroomSaved(id, !wasSaved).catch(() => setEntry(id, wasSaved, note));
  };

  const saveNote = async (id, text) => {
    const note = await setBathroomNote(id, text);
    setEntry(id, true, note);
  };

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

  // The API returns nearest first, so pin numbers match the order "next" walks through
  const [bathrooms, setBathrooms] = useState(null);
  const [loadError, setLoadError] = useState('');
  // Everything else in the visible area, shown as small dots
  const [inView, setInView] = useState({ bathrooms: [], truncated: false });

  useEffect(() => {
    if (!location) return;
    let cancelled = false;
    fetchNearbyBathrooms(location)
      .then((list) => { if (!cancelled) setBathrooms(openFirst(list)); })
      .catch(() => {
        if (cancelled) return;
        setLoadError("Couldn't load nearby bathrooms");
        setBathrooms([]);
      });
    return () => { cancelled = true; };
  }, [location]);

  if (!location || !bathrooms) {
    return (
      <div className="emergency emergency--loading">
        <p className="muted">{location ? 'Finding bathrooms…' : 'Finding you…'}</p>
      </div>
    );
  }

  const nearbyIds = new Set(bathrooms.map((b) => b.id));
  const others = inView.bathrooms.filter((b) => !nearbyIds.has(b.id));
  if (focus && !nearbyIds.has(focus.id) && !others.some((b) => b.id === focus.id)) others.push(focus);

  const notice = [
    locationError && `${locationError}. Showing a sample area.`,
    loadError,
    !loadError && !bathrooms.length && !others.length && 'No bathrooms found within a mile.',
    inView.truncated && 'Zoom in to see every bathroom here.',
  ].filter(Boolean).join(' ');

  const current = (selectedId == null ? bathrooms[0] : null)
    || bathrooms.find((b) => b.id === selectedId)
    || others.find((b) => b.id === selectedId)
    || bathrooms[0];
  const hours = current && hoursStatus(current);
  const distance = current && (current.distance_miles
    ?? distanceMiles(location, { lat: current.latitude, lng: current.longitude }));

  const select = (id) => { setSelectedId(id); setShowInfo(false); };
  // Next walks the numbered (nearest) bathrooms; from a dot it starts at #1
  const next = () => {
    const i = bathrooms.findIndex((b) => b.id === current?.id);
    select(bathrooms[(i + 1) % bathrooms.length].id);
  };
  const directionsUrl = current
    && `https://www.google.com/maps/dir/?api=1&destination=${current.latitude},${current.longitude}&travelmode=walking`;

  return (
    <div className="emergency">
      <MapContainer
        className="emergency__map"
        center={[location.lat, location.lng]}
        zoom={16}
        zoomControl={false}
        attributionControl={false}
        preferCanvas
      >
        <Basemap />
        <CircleMarker
          center={[location.lat, location.lng]}
          radius={8}
          pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#1a9be6', fillOpacity: 1 }}
        />
        {others.map((b) => (
          <CircleMarker
            key={b.id}
            center={[b.latitude, b.longitude]}
            radius={b.id === current?.id ? 9 : 6}
            pathOptions={{
              color: '#ffffff',
              weight: 2,
              fillColor: b.id === current?.id ? '#8b5e3c' : '#2b1d12',
              fillOpacity: b.status === 'closed' ? 0.4 : 0.9,
            }}
            eventHandlers={{ click: () => select(b.id) }}
          />
        ))}
        {bathrooms.map((b, i) => (
          <Marker
            key={b.id}
            position={[b.latitude, b.longitude]}
            icon={pinIcon(i + 1, b.id === current?.id, b.status === 'closed')}
            eventHandlers={{ click: () => select(b.id) }}
          />
        ))}
        <LoadInView onLoad={setInView} />
        <KeepInView location={location} bathrooms={bathrooms} selected={current} focus={focus} />
      </MapContainer>

      {notice && <div className="emergency__notice">{notice}</div>}

      {current && (
        <div className="bathroom-card-row">
          <section className="bathroom-card" aria-live="polite">
            <h2 className="bathroom-card__name">{current.name}</h2>
            <div className="bathroom-card__bottom">
              <div className="bathroom-card__meta">
                <p className={`bathroom-card__hours bathroom-card__hours--${hours.tone}`}>
                  {hours.text}
                </p>
                <p>{distance.toFixed(1)} miles away</p>
              </div>
              <div className="bathroom-card__actions">
                <button
                  className="icon-btn icon-btn--save"
                  aria-label={saved.has(current.id) ? 'Remove from saved' : 'Save bathroom'}
                  aria-pressed={saved.has(current.id)}
                  onClick={() => toggleSaved(current.id)}
                >
                  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                    <path
                      d="M6 3.5 H18 V21 L12 16.5 L6 21 Z"
                      fill={saved.has(current.id) ? 'currentColor' : 'none'}
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                <button
                  className="icon-btn icon-btn--info"
                  aria-label="Bathroom details"
                  aria-expanded={showInfo}
                  onClick={() => setShowInfo((v) => !v)}
                >
                  i
                </button>
                <a
                  className="icon-btn icon-btn--go"
                  href={directionsUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Directions to ${current.name}`}
                >
                  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                    <path d="M7 4 L20 12 L7 20 Z" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
                  </svg>
                </a>
              </div>
            </div>
            {saved.has(current.id) && (
              <BathroomNote
                key={current.id}
                note={saved.get(current.id)}
                onSave={(text) => saveNote(current.id, text)}
              />
            )}
            {showInfo && (
              <div className="bathroom-card__info muted">
                {current.address && <p>{current.address}</p>}
                <p>{current.is_accessible ? 'Wheelchair accessible' : 'Accessibility unknown'}</p>
                {GENDER_LABELS[current.gender] && <p>{GENDER_LABELS[current.gender]}</p>}
                {current.notes && <p>{current.notes}</p>}
              </div>
            )}
          </section>
          {bathrooms.length > 0 && (bathrooms.length > 1 || current.id !== bathrooms[0].id) && (
            <button className="bathroom-card-row__next" aria-label="Next bathroom" onClick={next}>
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path d="M9 4 L17 12 L9 20" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
