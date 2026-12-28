"""Alternatives to a walking route that pass more bathrooms.

Each alternative keeps the route as it is except for a few stretches, each
bent sideways to run past a bathroom near the route: the stretch from a
little before the spot level with the bathroom to a little after it is
re-routed through the bathroom. Taking a stretch out and routing around it
(rather than adding a trip to the bathroom and back) keeps the length close
to the original, and everything outside those stretches stays where it was,
so each alternative covers the same area.
"""
import math
from concurrent.futures import ThreadPoolExecutor

from .walking_routes import (
    NoRouteError, RoutingError, _flattener, _path_length_meters, _request_route, _RouteIndex,
)

# A bathroom this close to the route counts as on it
ON_ROUTE_METERS = 50
# Bathrooms up to this far off the route are worth bending it towards
SEARCH_METERS = 400
# Bathrooms closer together than this count as one place to head for
MIN_APART_METERS = 80
# How many bathrooms to try bending the route towards
MAX_CANDIDATES = 14
# A bend re-routes the route from this far before the bathroom to this far
# after it (along the route), or twice the bathroom's distance off the
# route if that's more, so the bend can come back gently
MIN_BEND_METERS = 100
# Alternatives may be this much shorter or longer than the route
MIN_LENGTH_RATIO = 0.8
MAX_LENGTH_RATIO = 1.3
MAX_BENDS = 4
MAX_OPTIONS = 4
ROUTING_WORKERS = 4


def _project(p, xy, along):
    """Where `p` is closest to the line `xy`: (meters along it, meters off it)."""
    best = None
    for i in range(len(xy) - 1):
        (ax, ay), (bx, by) = xy[i], xy[i + 1]
        dx, dy = bx - ax, by - ay
        length_sq = dx * dx + dy * dy
        t = 0.0
        if length_sq:
            t = max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / length_sq))
        d = math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy))
        if best is None or d < best[1]:
            best = (along[i] + t * math.sqrt(length_sq), d)
    return best


def _splice(line, bends):
    """`line` with each bend's stretch [start, end] swapped for its new points."""
    out, cursor = [], 0
    for bend in sorted(bends, key=lambda b: b['start']):
        out.extend(line[cursor:bend['start']])
        out.extend(bend['points'])
        cursor = bend['end'] + 1
    out.extend(line[cursor:])
    # Drop repeats where pieces meet
    return [p for k, p in enumerate(out) if k == 0 or p != out[k - 1]]


def suggest_routes(line, bathrooms, timeout=20, route=_request_route):
    """Alternatives to `line` ([[lat, lng], ...], a walkable route) that pass
    more of `bathrooms` ([{'id', 'latitude', 'longitude', 'status'}, ...]).

    Returns {'original': {'bathroom_ids': [...]}, 'options': [{'coordinates',
    'distance_meters', 'bathroom_ids'}, ...]}, most bathrooms first. Raises
    RoutingError if the routing service can't be used at all.
    """
    line = [list(p) for p in line]
    flatten = _flattener(line[0][0])
    xy = flatten(line)
    along = [0.0]
    for i in range(1, len(xy)):
        along.append(along[-1] + math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]))
    total = along[-1]
    if total <= 0:
        return {'original': {'bathroom_ids': []}, 'options': []}

    usable = [b for b in bathrooms if b.get('status') != 'closed']
    places = flatten([(b['latitude'], b['longitude']) for b in usable])

    def on_route(coords):
        index = _RouteIndex(flatten(coords))
        return [b['id'] for b, p in zip(usable, places) if index.distance(p) <= ON_ROUTE_METERS]

    original_ids = on_route(line)
    on_original = set(original_ids)

    # Bathrooms near the route but not on it, nearest first, one per spot
    candidates = []
    for b, p in zip(usable, places):
        if b['id'] in on_original:
            continue
        at, off = _project(p, xy, along)
        if off <= SEARCH_METERS:
            candidates.append({'bathroom': b, 'xy': p, 'at': at, 'off': off})
    candidates.sort(key=lambda c: c['off'])
    spread = []
    for c in candidates:
        if all(math.hypot(c['xy'][0] - o['xy'][0], c['xy'][1] - o['xy'][1]) >= MIN_APART_METERS for o in spread):
            spread.append(c)
        if len(spread) >= MAX_CANDIDATES:
            break

    def bend_for(c):
        """Re-route the stretch around candidate `c` through its bathroom."""
        reach = max(MIN_BEND_METERS, 2 * c['off'])
        start = max([i for i in range(len(line)) if along[i] <= c['at'] - reach], default=0)
        end = min([i for i in range(len(line)) if along[i] >= c['at'] + reach], default=len(line) - 1)
        b = c['bathroom']
        try:
            piece = route([tuple(line[start]), (b['latitude'], b['longitude']), tuple(line[end])], timeout)
        except NoRouteError:
            return None
        points = [list(p) for p in piece['points']]
        # Pin the ends to the route itself so the splice has no jumps
        points = [line[start]] + points[1:-1] + [line[end]] if len(points) >= 2 else [line[start], line[end]]
        return {
            'start': start,
            'end': end,
            'points': points,
            'extra': _path_length_meters(points) - (along[end] - along[start]),
        }

    bends, failures = [], 0
    with ThreadPoolExecutor(max_workers=ROUTING_WORKERS) as pool:
        for result in pool.map(lambda c: _try(bend_for, c), spread):
            if isinstance(result, RoutingError):
                failures += 1
            elif result is not None:
                bends.append(result)
    if spread and failures == len(spread):
        raise RoutingError('Routing service unavailable')

    def evaluate(chosen):
        coords = _splice(line, chosen)
        length = _path_length_meters(coords)
        return {'coordinates': coords, 'distance_meters': round(length, 1), 'bathroom_ids': on_route(coords)}

    # Each bend on its own: keep the ones that add bathrooms without making the route much longer
    singles = []
    for bend in bends:
        option = evaluate([bend])
        gained = len(option['bathroom_ids']) - len(original_ids)
        if gained > 0 and option['distance_meters'] <= MAX_LENGTH_RATIO * total:
            singles.append((gained, bend, option))
    singles.sort(key=lambda s: (-s[0], s[1]['extra']))

    def overlaps(a, b):
        return not (a['end'] <= b['start'] or b['end'] <= a['start'])

    # Starting from each good bend, add more that don't overlap while they
    # keep adding bathrooms and the length stays close to the original
    options, seen = [], set()
    for _, seed, seed_option in singles:
        chosen, best = [seed], seed_option
        for _, other, _ in singles:
            if len(chosen) >= MAX_BENDS:
                break
            if any(other is c or overlaps(other, c) for c in chosen):
                continue
            trial = evaluate(chosen + [other])
            if (len(trial['bathroom_ids']) > len(best['bathroom_ids'])
                    and MIN_LENGTH_RATIO * total <= trial['distance_meters'] <= MAX_LENGTH_RATIO * total):
                chosen, best = chosen + [other], trial
        key = frozenset(best['bathroom_ids'])
        if key not in seen:
            seen.add(key)
            options.append(best)

    options.sort(key=lambda o: (-len(o['bathroom_ids']), abs(o['distance_meters'] - total)))
    return {'original': {'bathroom_ids': original_ids}, 'options': options[:MAX_OPTIONS]}


def _try(fn, arg):
    """fn(arg), with a RoutingError returned instead of raised."""
    try:
        return fn(arg)
    except RoutingError as e:
        return e
