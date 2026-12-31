#!/usr/bin/env bash
# Build the map data for a local walking-route (OSRM foot) server.
#
# Run once, then again whenever you want fresher map data:
#   ./routing/setup.sh
# Then start the server with ./routing/start.sh
#
# Covers Seattle, NYC and Boston,
# with a few km of margin. Add a city to CITIES below to cover more.
# Map data © OpenStreetMap contributors (ODbL), via Geofabrik.
set -euo pipefail

cd "$(dirname "$0")"
DATA=data
mkdir -p "$DATA"

# name | Geofabrik state extract | west,south,east,north
CITIES=(
  "seattle|north-america/us/washington|-122.51,47.43,-122.17,47.78"
  "nyc|north-america/us/new-york|-74.31,40.43,-73.65,40.97"
  "boston|north-america/us/massachusetts|-71.27,42.20,-70.92,42.47"
)

for tool in osmium osrm-extract; do
  if ! command -v "$tool" >/dev/null; then
    echo "Installing the routing tools with Homebrew..."
    brew install osrm-backend osmium-tool
    break
  fi
done
PROFILE="$(brew --prefix osrm-backend)/share/osrm/profiles/foot.lua"

pieces=()
for city in "${CITIES[@]}"; do
  IFS='|' read -r name region bbox <<<"$city"
  state="$DATA/$(basename "$region").osm.pbf"
  echo "== $name: downloading $(basename "$region") map data (only if it changed)"
  curl -fL --retry 3 -z "$state" -o "$state" "https://download.geofabrik.de/$region-latest.osm.pbf"
  echo "== $name: cutting out the city"
  osmium extract --overwrite -s smart -b "$bbox" -o "$DATA/$name.osm.pbf" "$state"
  pieces+=("$DATA/$name.osm.pbf")
done

echo "== Joining cities"
osmium merge --overwrite -o "$DATA/cities.osm.pbf" "${pieces[@]}"

echo "== Building walking routes (a few minutes)"
osrm-extract -p "$PROFILE" "$DATA/cities.osm.pbf"
osrm-partition "$DATA/cities.osrm"
osrm-customize "$DATA/cities.osrm"

echo
echo "Done. Start the server with: ./routing/start.sh"
