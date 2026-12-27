import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { UserProvider, useUser } from './context/UserContext';
import './theme/tokens.css';
import './App.css';
import Login from './components/auth/login';
import SignUp from './components/auth/signUp';
import AppShell from './components/layout/appShell';
import Emergency from './components/emergency/emergency';
import RoutePlanner from './components/route/route';
import Profile from './components/profile/profile';
import Settings from './components/profile/settings';

function RequireAuth({ children }) {
  const { user } = useUser();
  return user ? children : <Navigate to="/" replace />;
}

function App() {
  return (
    <UserProvider>
      <Router>
        <Routes>
          <Route path="/" element={<Login />} />
          <Route path="/signup" element={<SignUp />} />
          <Route path="/home" element={<RequireAuth><AppShell /></RequireAuth>}>
            <Route index element={<Emergency />} />
            <Route path="route" element={<RoutePlanner />} />
            <Route path="profile" element={<Profile />} />
            <Route path="profile/settings" element={<Settings />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Router>
    </UserProvider>
  );
}

export default App;
