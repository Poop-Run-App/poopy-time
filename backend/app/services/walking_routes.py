"""Snap a hand-drawn path onto walkable paths, via a foot-profile OSRM server.

Routing through every point of a drawing makes a messy route: each point
snaps on its own to the closest walkable path (road, left sidewalk, right
sidewalk...) and the route has to visit all of them, so it zigzags and makes
little detours. Instead this routes through just the drawing's corners, then
looks at where that route strays from the drawing and adds a waypoint there,
repeating a few times.

A waypoint the route has to visit can sit a little way down a side street (a
drawn corner that overshoots or cuts the real intersection lands there), and
the route then walks to it and straight back. Those out-and-back detours are
cut out afterwards, unless the drawing itself turns back at that spot.

Streets are usually mapped as a road plus a separate sidewalk on each side, and
walking from one to the other means crossing the road. A waypoint that lands on
whichever of the three is closest makes the route hop back and forth across the
street. So each waypoint is first moved onto the named street next to it (the
road itself; sidewalks have no name of their own), and the route then runs
along the street instead of weaving between its sidewalks.

By default this uses the public FOSSGIS server (routing.openstreetmap.de).
It is free but best-effort and meant for light use, so point ROUTING_URL at
your own OSRM foot instance (or a compatible provider) before real traffic.
Routing data is © OpenStreetMap contributors (ODbL).
"""
import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from .osm_toilets import USER_AGENT

DEFAULT_ROUTING_URL = 'https://routing.openstreetmap.de/routed-foot'
MAX_POINTS = 500
# Waypoints per routing request; consecutive requests share one waypoint
CHUNK_SIZE = 40
# A bend in the drawing must stick out this far (meters off a straight line)
# to count as a corner. Finger-drawn lines wobble 10-20 m, and a waypoint
# placed by a wobble can land on the wrong side of the street.
CORNER_TOLERANCE_METERS = 40
# Drawing further than this from the route means the route took a different
# way, so a waypoint is added there to pull it back
DEVIATION_METERS = 35
MAX_REFINEMENTS = 4
# A point this far from any walkable path is the drawing leaving walkable
# ground (a lake, a building), not a path to follow
UNWALKABLE_METERS = 60
# If no corner of the drawing is this close to a walkable path, the drawing is
# outside the area the routing server has map data for (a local server built
# for a few cities snaps everything else to the edge of its map)
OUT_OF_AREA_METERS = 1000
# Drawing further than this from the final route counts as "moved"
ADJUSTED_METERS = 30
# Out-and-back detours shorter than this (each way) are always removed
SPUR_METERS = 30
# Longer ones, up to this (each way), are removed unless the drawing itself
# turns back there
MAX_SPUR_METERS = 150
# Two route points this close count as the same spot when spotting a detour
# that walks back the way it came
SAME_SPOT_METERS = 2
# The drawing "turns back" at a spot if, around it, it ends up less than this
# share of the distance drawn from where it was (a square corner is 0.71, a
# hairpin close to 0)
TURN_BACK_RATIO = 0.3
# A waypoint moves onto a named street this close to it (meters). Further
# away it stays where it is, e.g. on a park path or an unnamed trail.
STREET_SNAP_METERS = 25
# How many nearby ways to ask for: a road and its sidewalks are all within a few meters
NEAREST_CANDIDATES = 15
# Parallel requests when looking up streets (the public server is touchy)
LOOKUP_WORKERS = 3
# Stop refining after this long, whatever the routing service is doing
TIME_BUDGET_SECONDS = 30
EARTH_RADIUS_METERS = 6371008.8


class RoutingError(Exception):
    """The routing service was unreachable or gave an unusable answer."""


class OutOfAreaError(Exception):
    """The drawing is somewhere the routing server has no map data for."""


class NoRouteError(RoutingError):
    """There is no walkable connection between the requested points."""


def _haversine_meters(a, b):
    d_lat = math.radians(b[0] - a[0])
    d_lng = math.radians(b[1] - a[1])
    h = (math.sin(d_lat / 2) ** 2
         + math.cos(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.sin(d_lng / 2) ** 2)
    return 2 * EARTH_RADIUS_METERS * math.asin(math.sqrt(h))


def _path_length_meters(points):
    return sum(_haversine_meters(points[i - 1], points[i]) for i in range(1, len(points)))


def _flattener(reference_lat):
    """Function turning [(lat, lng), ...] into flat [(x, y), ...] meters.

    Accurate enough across a city, and cheap to measure distances in.
    """
    kx = EARTH_RADIUS_METERS * math.cos(math.radians(reference_lat))

    def flatten(points):
        return [(math.radians(lng) * kx, math.radians(lat) * EARTH_RADIUS_METERS) for lat, lng in points]
    return flatten


def _distance_to_segment(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    length_sq = dx * dx + dy * dy
    t = 0.0
    if length_sq:
        t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length_sq))
    return math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))


def _corner_indices(xy, tolerance):
    """Indices of the points worth keeping (Ramer-Douglas-Peucker).

    Points within `tolerance` meters of the line between the points kept on
    either side are dropped, so corners survive and wobble doesn't.
    """
    last = len(xy) - 1
    keep = {0, last}
    stack = [(0, last)]
    while stack:
        first, end = stack.pop()
        farthest, farthest_distance = None, tolerance
        for i in range(first + 1, end):
            d = _distance_to_segment(xy[i], xy[first], xy[end])
            if d > farthest_distance:
                farthest, farthest_distance = i, d
        if farthest is not None:
            keep.add(farthest)
            stack.extend([(first, farthest), (farthest, end)])
    return sorted(keep)


class _RouteIndex:
    """Distance from a point to a route, without checking every segment."""
    CELL = 100.0

    def __init__(self, xy):
        self.xy = xy
        self.cells = {}
        for i in range(len(xy) - 1):
            (x0, y0), (x1, y1) = xy[i], xy[i + 1]
            for cx in range(int(min(x0, x1) // self.CELL), int(max(x0, x1) // self.CELL) + 1):
                for cy in range(int(min(y0, y1) // self.CELL), int(max(y0, y1) // self.CELL) + 1):
                    self.cells.setdefault((cx, cy), []).append(i)
        self.coarse = xy[::8] + [xy[-1]]

    def distance(self, p):
        cx, cy = int(p[0] // self.CELL), int(p[1] // self.CELL)
        best = None
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for i in self.cells.get((cx + dx, cy + dy), ()):
                    d = _distance_to_segment(p, self.xy[i], self.xy[i + 1])
                    if best is None or d < best:
                        best = d
        # Every segment within CELL of p is in those nine cells, so this is exact
        if best is not None and best <= self.CELL:
            return best
        # Far from the route: a rough figure is all that's needed
        return min(math.hypot(p[0] - q[0], p[1] - q[1]) for q in self.coarse)


def _request_route(coords, timeout):
    """One routing request through `coords` ([(lat, lng), ...]).

    Returns {'points': [(lat, lng), ...], 'distance': meters,
    'snapped': [meters each waypoint was moved]}.
    """
    base = (os.getenv('ROUTING_URL') or DEFAULT_ROUTING_URL).rstrip('/')
    path = ';'.join(f'{lng:.6f},{lat:.6f}' for lat, lng in coords)
    query = urllib.parse.urlencode({
        'overview': 'full',
        'geometries': 'geojson',
        'steps': 'false',
        'alternatives': 'false',
        # Let the route turn around at a waypoint instead of looping the block
        'continue_straight': 'false',
    })
    # OSRM ignores the profile name in the URL ("driving" here): the server's
    # data decides it, and the foot server only knows walking.
    req = urllib.request.Request(
        f'{base}/route/v1/driving/{path}?{query}',
        headers={'User-Agent': USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.load(res)
    except urllib.error.HTTPError as e:
        # OSRM can report "no route" as an HTTP 400 with a JSON body
        try:
            data = json.load(e)
        except ValueError:
            raise RoutingError(f'Routing service returned HTTP {e.code}') from e
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise RoutingError(f'Routing service unavailable: {e}') from e

    code = data.get('code')
    if code in ('NoRoute', 'NoSegment'):
        raise NoRouteError(data.get('message') or code)
    if code != 'Ok' or not data.get('routes'):
        raise RoutingError(data.get('message') or f'Routing service returned {code}')

    route = data['routes'][0]
    return {
        'points': [(lat, lng) for lng, lat in route['geometry']['coordinates']],
        'distance': route['distance'],
        'snapped': [w.get('distance', 0) for w in data.get('waypoints', [])],
    }


def _request_nearest(coord, timeout):
    """The walkable ways closest to `coord` (lat, lng), nearest first:
    [{'name': str, 'distance': meters, 'point': (lat, lng)}, ...]."""
    base = (os.getenv('ROUTING_URL') or DEFAULT_ROUTING_URL).rstrip('/')
    query = urllib.parse.urlencode({'number': NEAREST_CANDIDATES})
    req = urllib.request.Request(
        f'{base}/nearest/v1/driving/{coord[1]:.6f},{coord[0]:.6f}?{query}',
        headers={'User-Agent': USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.load(res)
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise RoutingError(f'Routing service unavailable: {e}') from e
    if data.get('code') != 'Ok':
        raise RoutingError(data.get('message') or f"Routing service returned {data.get('code')}")
    return [
        {
            'name': w.get('name') or '',
            'distance': w.get('distance', 0),
            'point': (w['location'][1], w['location'][0]),
        }
        for w in data.get('waypoints', [])
        if w.get('location')
    ]


def _onto_street(coord, timeout):
    """`coord` moved onto the named street beside it, as (point, meters moved).

    If no named street is close, or the lookup fails, it stays where it is:
    the route can still use whatever is there.
    """
    try:
        ways = _request_nearest(coord, timeout)
    except RoutingError:
        return coord, 0.0
    for way in ways:
        if way['name'] and way['distance'] <= STREET_SNAP_METERS:
            return way['point'], way['distance']
    return coord, 0.0


def _route_span(coords, timeout, offset=0):
    """Route through `coords`, working around stretches with no walkable link.

    If the whole span can't be routed, split it in half and try each half. A
    single pair that still can't be connected becomes a straight "gap" that
    the caller can show as unreachable. `offset` is where `coords` starts in
    the caller's list of waypoints.
    """
    try:
        piece = _request_route(coords, timeout)
        piece['offset'] = offset
        return [piece]
    except NoRouteError:
        if len(coords) == 2:
            return [{
                'points': list(coords),
                'distance': _haversine_meters(coords[0], coords[1]),
                'snapped': [None, None],
                'gap': True,
                'offset': offset,
            }]
        mid = len(coords) // 2
        return (_route_span(coords[:mid + 1], timeout, offset)
                + _route_span(coords[mid:], timeout, offset + mid))


def _route_through(coords, timeout):
    """Walkable route through `coords` ([(lat, lng), ...], at least 2).

    Returns {'line': [[lat, lng], ...], 'gaps': [[[lat, lng], [lat, lng]], ...],
    'snapped': [...]}. `snapped` has, for each waypoint, how many meters it
    was moved to reach a walkable path (None if it can't be reached on foot).
    """
    pieces = []
    for start in range(0, len(coords) - 1, CHUNK_SIZE - 1):
        chunk = coords[start:start + CHUNK_SIZE]
        if len(chunk) >= 2:
            pieces.extend(_route_span(chunk, timeout, start))

    line, gaps = [], []
    snapped = [None] * len(coords)
    for piece in pieces:
        pts = [[lat, lng] for lat, lng in piece['points']]
        if piece.get('gap'):
            gaps.append(pts)
        for k, moved in enumerate(piece['snapped']):
            at = piece['offset'] + k
            if moved is not None and at < len(snapped):
                snapped[at] = moved if snapped[at] is None else max(snapped[at], moved)
        if line and pts and line[-1] == pts[0]:
            pts = pts[1:]
        line.extend(pts)
    return {'line': line, 'gaps': gaps, 'snapped': snapped}


def _worst_points(deviations, skip):
    """For each stretch of the drawing that's far from the route, the index
    of its furthest point (unless that point is in `skip`)."""
    worst, run = [], []
    for i, d in enumerate(deviations + [0]):  # the 0 closes a stretch at the very end
        if d > DEVIATION_METERS:
            run.append(i)
        elif run:
            far = max(run, key=lambda k: deviations[k])
            if far not in skip:
                worst.append(far)
            run = []
    return worst


def _drawing_turns_back(sketch, at, reach):
    """Whether the drawing (`sketch`, flat meters) turns back on itself near
    `at`: walking `reach` meters each way along the drawing from its point
    closest to `at` ends up at two spots close together."""
    nearest = min(range(len(sketch)), key=lambda i: math.hypot(sketch[i][0] - at[0], sketch[i][1] - at[1]))

    def walk(step):
        i, walked = nearest, 0.0
        while 0 <= i + step < len(sketch) and walked < reach:
            walked += math.hypot(sketch[i + step][0] - sketch[i][0], sketch[i + step][1] - sketch[i][1])
            i += step
        return sketch[i], walked

    before, walked_before = walk(-1)
    after, walked_after = walk(1)
    if min(walked_before, walked_after) < reach / 2:
        return False  # the drawing starts or ends here rather than turning
    gap = math.hypot(after[0] - before[0], after[1] - before[1])
    return gap < TURN_BACK_RATIO * (walked_before + walked_after)


def _remove_spurs(line, sketch, flatten):
    """Cut out out-and-back detours: the route walks down a street to a point
    and straight back the way it came. `line` is [[lat, lng], ...] and
    `sketch` the drawing in flat meters."""
    pts = [p for k, p in enumerate(line) if k == 0 or p != line[k - 1]]
    xy = flatten(pts)

    def same(a, b):
        return math.hypot(xy[a][0] - xy[b][0], xy[a][1] - xy[b][1]) <= SAME_SPOT_METERS

    k = 1
    while k < len(pts) - 1:
        # How far the route retraces itself on both sides of point k
        m = 0
        while k - m - 1 >= 0 and k + m + 1 < len(pts) and same(k - m - 1, k + m + 1):
            m += 1
        if m:
            length = sum(math.hypot(xy[q][0] - xy[q - 1][0], xy[q][1] - xy[q - 1][1])
                         for q in range(k - m + 1, k + 1))
            if length <= SPUR_METERS or (
                    length <= MAX_SPUR_METERS
                    and not _drawing_turns_back(sketch, xy[k], max(length, SPUR_METERS))):
                del pts[k - m + 1:k + m + 1]
                del xy[k - m + 1:k + m + 1]
                # The cut can leave another detour ending just before it
                k = max(1, k - m)
                continue
        k += 1
    return pts


def snap_to_walkable(points, timeout=20):
    """Route along walkable paths following `points`, a hand-drawn path
    ([(lat, lng), ...], in drawing order).

    Returns {'coordinates': [[lat, lng], ...], 'distance_meters': float,
    'adjusted': bool, 'gaps': [[[lat, lng], [lat, lng]], ...]}, where
    `adjusted` says part of the drawing was far from any walkable path and got
    moved, and `gaps` are stretches that can't be walked to (drawn as straight
    lines). Raises RoutingError if the routing service can't be used, and
    OutOfAreaError if the drawing is outside the service's map.
    """
    deadline = time.monotonic() + TIME_BUDGET_SECONDS
    flatten = _flattener(points[0][0])
    sketch = flatten(points)

    streets = {}  # index into `points` -> (waypoint, meters it was moved)

    def waypoints(indices):
        """Where to route through for these points: each on its street."""
        todo = [i for i in indices if i not in streets]
        if time.monotonic() > deadline:
            for i in todo:
                streets[i] = (points[i], 0.0)
        elif todo:
            with ThreadPoolExecutor(max_workers=LOOKUP_WORKERS) as pool:
                for i, found in zip(todo, pool.map(lambda k: _onto_street(points[k], timeout), todo)):
                    streets[i] = found
        return [streets[i][0] for i in indices]

    def moved_to_reach(indices, snapped, i):
        """How far point `i` had to move in total: onto its street, then onto a path."""
        extra = snapped[indices.index(i)]
        return None if extra is None else extra + streets[i][1]

    # Start with just the corners; indices are into `points`
    anchors = _corner_indices(sketch, CORNER_TOLERANCE_METERS)
    route = _route_through(waypoints(anchors), timeout)
    if not any(m is not None and m <= OUT_OF_AREA_METERS for m in route['snapped']):
        raise OutOfAreaError('No walkable paths near the drawing')

    # Pull the route back to the drawing wherever it took a different way
    ignored = set()
    for _ in range(MAX_REFINEMENTS):
        if time.monotonic() > deadline:
            break
        index = _RouteIndex(flatten(route['line']))
        deviations = [index.distance(p) for p in sketch]
        added = _worst_points(deviations, ignored | set(anchors))
        if not added:
            break

        trial_anchors = sorted(set(anchors) | set(added))
        trial = _route_through(waypoints(trial_anchors), timeout)
        kept = []
        for i in added:
            moved = moved_to_reach(trial_anchors, trial['snapped'], i)
            if moved is None or moved > UNWALKABLE_METERS:
                ignored.add(i)  # not worth chasing; the route can't go there anyway
            else:
                kept.append(i)
        if len(kept) == len(added):
            anchors, route = trial_anchors, trial
        elif kept:
            anchors = sorted(set(anchors) | set(kept))
            route = _route_through(waypoints(anchors), timeout)

    line = _remove_spurs(route['line'], sketch, flatten)
    index = _RouteIndex(flatten(line))
    furthest = max(index.distance(p) for p in sketch)
    return {
        'coordinates': line,
        'distance_meters': round(_path_length_meters(line), 1),
        'adjusted': furthest > ADJUSTED_METERS or bool(route['gaps']),
        'gaps': route['gaps'],
    }
