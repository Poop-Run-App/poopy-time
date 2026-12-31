import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useUser } from '../../context/UserContext';
import { fetchProfile, fetchSavedRoutes, fetchSavedBathrooms } from '../../data/profile';
import { metersToMiles } from '../../data/routes';
import { hoursStatus } from '../../data/bathrooms';
import './profile.css';

export function displayNameOf(user) {
  return user?.display_name || user?.email?.split('@')[0] || '';
}

function initials(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function RouteGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M6 17 C6 9 18 15 18 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="6" cy="18" r="2.5" fill="currentColor" />
      <circle cx="18" cy="6" r="2.5" fill="currentColor" />
    </svg>
  );
}

function PinGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M12 21 C7 15 5 12 5 9 a7 7 0 0 1 14 0 c0 3-2 6-7 12 Z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <circle cx="12" cy="9" r="2.4" fill="currentColor" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg className="saved-row__chevron" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M9 5 L16 12 L9 19" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function formatMiles(meters) {
  const miles = metersToMiles(meters);
  return `${miles >= 10 ? miles.toFixed(0) : miles.toFixed(1)} mi`;
}

function RouteList({ routes, onOpen }) {
  if (!routes.length) {
    return <p className="profile__empty">No saved routes yet. Draw one on the Route tab and tap Save.</p>;
  }
  return routes.map((r) => (
    <button key={r.id} type="button" className="saved-row" onClick={() => onOpen(r)}>
      <span className="saved-row__icon"><RouteGlyph /></span>
      <span className="saved-row__text">
        <span className="saved-row__title">{r.name}</span>
        <span className="saved-row__meta">
          {formatMiles(r.distance_meters)} · {plural(r.bathroom_count, 'bathroom')}
        </span>
      </span>
      <Chevron />
    </button>
  ));
}

function BathroomList({ bathrooms, onOpen }) {
  if (!bathrooms.length) {
    return <p className="profile__empty">No saved bathrooms yet. Tap the bookmark on a bathroom to save it.</p>;
  }
  return bathrooms.map((b) => {
    const hours = hoursStatus(b);
    return (
      <button key={b.id} type="button" className="saved-row" onClick={() => onOpen(b)}>
        <span className="saved-row__icon"><PinGlyph /></span>
        <span className="saved-row__text">
          <span className="saved-row__title">{b.name}</span>
          <span className={`saved-row__meta saved-row__meta--${hours.tone}`}>{hours.text}</span>
          {b.note && <span className="saved-row__note">{b.note}</span>}
        </span>
        <Chevron />
      </button>
    );
  });
}

export default function Profile() {
  const navigate = useNavigate();
  const { user } = useUser();
  const [tab, setTab] = useState('routes');
  const [counts, setCounts] = useState(null);
  const [routes, setRoutes] = useState(null);
  const [bathrooms, setBathrooms] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchProfile(), fetchSavedRoutes(), fetchSavedBathrooms()])
      .then(([profile, savedRoutes, savedBathrooms]) => {
        if (cancelled) return;
        setCounts(profile.counts);
        setRoutes(savedRoutes);
        setBathrooms(savedBathrooms);
      })
      .catch(() => { if (!cancelled) setError("Couldn't load your profile. Try again in a moment."); });
    return () => { cancelled = true; };
  }, []);

  const name = displayNameOf(user);
  const tabs = [
    { id: 'routes', label: 'Saved routes', count: counts?.saved_routes },
    { id: 'bathrooms', label: 'Saved bathrooms', count: counts?.saved_bathrooms },
  ];

  return (
    <div className="profile">
      <header className="profile__header">
        <div className="profile__avatar" aria-hidden="true">{initials(name)}</div>
        <div className="profile__who">
          <h1 className="profile__name">{name}</h1>
          <p className="profile__follows">
            <span><strong>{counts?.followers ?? '–'}</strong> followers</span>
            <span><strong>{counts?.following ?? '–'}</strong> following</span>
          </p>
        </div>
        <Link to="/home/profile/settings" className="profile__gear" aria-label="Settings"><GearIcon /></Link>
      </header>

      <div className="profile__tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`profile__tab${tab === t.id ? ' profile__tab--active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            <span className="profile__tab-count">{t.count ?? '–'}</span>
            <span className="profile__tab-label">{t.label}</span>
          </button>
        ))}
      </div>

      <div className="profile__list" role="tabpanel">
        {error && <p className="error">{error}</p>}
        {!error && !routes && <p className="profile__empty">Loading…</p>}
        {routes && tab === 'routes' && (
          <RouteList routes={routes} onOpen={(r) => navigate('/home/route', { state: { savedRouteId: r.id } })} />
        )}
        {bathrooms && tab === 'bathrooms' && (
          <BathroomList bathrooms={bathrooms} onOpen={(b) => navigate('/home', { state: { bathroom: b } })} />
        )}
      </div>
    </div>
  );
}
