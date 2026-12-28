#!/usr/bin/env bash
# Start the local walking-route server on http://localhost:5050.
# Leave it running in its own terminal; Ctrl+C stops it.
# The backend uses it when backend/.env has:
#   ROUTING_URL=http://localhost:5050
set -euo pipefail

cd "$(dirname "$0")"
PORT="${PORT:-5050}"

if [ ! -f data/cities.osrm.mldgr ]; then
  echo "No map data yet. Run ./routing/setup.sh first." >&2
  exit 1
fi

echo "Walking-route server on http://localhost:$PORT"
exec osrm-routed --algorithm mld --ip 127.0.0.1 --port "$PORT" data/cities.osrm
