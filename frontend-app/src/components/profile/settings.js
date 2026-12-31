import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useUser } from '../../context/UserContext';
import { updateDisplayName } from '../../data/profile';
import './profile.css';

export default function Settings() {
  const navigate = useNavigate();
  const { user, setUser, logout } = useUser();
  const [name, setName] = useState(user?.display_name || '');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null); // { text, error }

  const changed = name.trim() !== (user?.display_name || '');

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const updated = await updateDisplayName(name.trim());
      setUser(updated);
      localStorage.setItem('user', JSON.stringify(updated));
      setName(updated.display_name || '');
      setMessage({ text: 'Saved' });
    } catch (err) {
      setMessage({ text: err.response?.data?.message || "Couldn't save. Try again.", error: true });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="profile">
      <div className="settings__top">
        <Link to="/home/profile" className="settings__back" aria-label="Back to profile">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path d="M15 5 L8 12 L15 19" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Link>
        <h1 className="settings__title">Settings</h1>
      </div>

      <form className="settings__section" onSubmit={save}>
        <label className="settings__label" htmlFor="display-name">Display name</label>
        <input
          id="display-name"
          className="settings__input"
          value={name}
          maxLength={100}
          placeholder={user?.email?.split('@')[0]}
          onChange={(e) => { setName(e.target.value); setMessage(null); }}
        />
        <div className="settings__row">
          <span className={message?.error ? 'error' : 'muted'}>{message?.text || user?.email}</span>
          <button type="submit" className="settings__btn" disabled={!changed || saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>

      <div className="settings__section">
        <button
          type="button"
          className="settings__btn settings__btn--logout"
          onClick={() => { logout(); navigate('/'); }}
        >
          Log out
        </button>
      </div>
    </div>
  );
}
