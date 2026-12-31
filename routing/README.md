# Local walking-route server

The Route tab snaps drawings to walkable paths with an OSRM server using the foot profile.
These scripts run one on your Mac so you don't depend on the free public server.

1. Build the map data once (installs `osrm-backend` and `osmium-tool` with Homebrew if needed):
   `./routing/setup.sh`
2. Start the server in its own terminal and leave it running:
   `./routing/start.sh`
3. Put this in `backend/.env`, then restart the backend:
   `ROUTING_URL=http://localhost:5050`

It covers Seattle, NYC and Boston (with Cambridge, Somerville and Brookline). To add a city, add a line to `CITIES` in `setup.sh` and run it again.
Run `setup.sh` again any time you want fresher map data. Downloads and built files go in `routing/data` (about 2 GB, not committed).

To go back to the public server, remove the `ROUTING_URL` line and restart the backend.
