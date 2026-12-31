# Poopy Time

Monorepo with a Flask API, a React web app, and an Expo (React Native) mobile app for iOS and Android. Layout mirrors `set-up-app`.

```
poopy-time/
├── backend/             Flask API (SQLAlchemy, JWT auth, Flask-Migrate)
├── frontend-app/        React web app (Create React App)
├── poopy-time-mobile/   Expo app → iOS + Android (EAS Build)
├── Dockerfile           Backend image (built from repo root)
├── entrypoint.sh        Runs migrations, then Gunicorn
├── Procfile             Alternative process definition
└── railway.json         Railway config for the backend service
```

## Backend (Flask)

```bash
cd backend
python -m venv .venv
# Windows: .venv\Scripts\activate    macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
cp env.template .env                 # optional; defaults to local SQLite
flask db init && flask db migrate -m "init" && flask db upgrade
flask run --host=0.0.0.0 --port=5000
```

(`make setup` / `make run` do the same on macOS/Linux.)

Endpoints:

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | Health check |
| POST | `/auth/signup` | `{ email, password, display_name? }` → `{ token, user }` |
| POST | `/auth/login` | `{ email, password }` → `{ token, user }` |
| GET | `/auth/me` | Requires `Authorization: Bearer <token>` |
| PATCH | `/auth/me` | `{ display_name }` → `{ user }` |
| POST | `/routes/snap` | `{ points: [[lat, lng], ...] }` → `{ route }`: the drawn path moved onto walkable paths (see `ROUTING_URL` in `env.template`) |
| POST | `/routes/bathroom-options` | `{ points: [[lat, lng], ...] }` → `{ original, options, bathrooms }`: alternatives to a route that pass more bathrooms |
| GET | `/me/profile` | `{ user, counts: { saved_routes, saved_bathrooms, followers, following } }` |
| GET, POST | `/me/routes` | List saved routes (newest first), or save one: `{ name, coordinates, distance_meters, gaps? }` |
| GET, DELETE | `/me/routes/<id>` | One saved route with its path, or remove it |
| GET | `/me/bathrooms` | Saved bathrooms, most recent first, each with the user's `note` |
| PUT, DELETE | `/me/bathrooms/<id>` | Save (optional body `{ note }`; blank clears it) or unsave a bathroom |

Add new features as a model in `app/models/`, a blueprint in `app/routes/` (registered in `routes/__init__.py`), and any business logic in `app/services/`. Use `@token_required` from `routes/shared.py` for authenticated routes.

## Web (frontend-app)

```bash
cd frontend-app
cp .env.example .env
npm install
npm start          # http://localhost:3000
```

Deploys to Railway via its `Dockerfile` (set Root Directory to `frontend-app`) or Cloudflare via `wrangler.toml`.

## Mobile (poopy-time-mobile)

```bash
cd poopy-time-mobile
cp .env.example .env   # point at your computer's LAN IP so the phone can reach the API
npm install
npx expo start         # Expo Go: use `npm run start:go`
```

Native builds: `npm run android` / `npm run ios` (iOS requires macOS), or EAS: `npx eas init` then `npm run build:dev:ios` / `npm run build:dev:android`. Update `bundleIdentifier` / `package` in `app.json` (currently `com.poopytime.app`) and the API URLs in `eas.json` before your first build.

## Bathroom data

Bathrooms live in the `bathrooms` table and are loaded with Flask commands. Each is safe to re-run. City open data wins over OpenStreetMap, and edits from the team's tracking sheet win over both. Details are in [docs/bathroom-data-pipeline.md](docs/bathroom-data-pipeline.md).

```bash
cd backend
source .venv/bin/activate
flask db upgrade
flask import-osm-toilets --city seattle   # or --city nyc, or --bbox south,west,north,east
flask import-seattle-parks
flask import-osm-toilets --city nyc
flask import-nyc-restrooms
flask import-sheet path/to/sheet.csv      # team tracking sheet, exported as CSV
flask fill-addresses --city seattle       # optional, one lookup per second
```

These write to whatever database `DATABASE_URL` points at (local SQLite when it's blank).

## Deploying the backend (Railway)

The root `Dockerfile` + `railway.json` build the backend. Set `DATABASE_URL`, `SECRET_KEY`, `JWT_SECRET_KEY`, and `CORS_ORIGINS` on the service. `entrypoint.sh` creates and applies migrations on start.
