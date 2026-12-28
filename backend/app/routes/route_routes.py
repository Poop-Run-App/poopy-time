import math

from flask import Blueprint, jsonify, request

from app.models.bathroomDB import Bathroom
from app.services.bathroom_detours import SEARCH_METERS, suggest_routes
from app.services.walking_routes import MAX_POINTS, OutOfAreaError, RoutingError, snap_to_walkable
from .shared import token_required

# A finished route has many more points than a drawing
MAX_ROUTE_POINTS = 3000

route_bp = Blueprint('routes', __name__)


def _parse_points(data, max_points=MAX_POINTS):
    """[[lat, lng], ...] from the request body, or ValueError."""
    points = data.get('points') if isinstance(data, dict) else None
    if not isinstance(points, list) or len(points) < 2:
        raise ValueError('points must be a list of at least 2 [lat, lng] pairs')
    if len(points) > max_points:
        raise ValueError(f'points can have at most {max_points} entries')

    parsed = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError('each point must be a [lat, lng] pair')
        lat, lng = point
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in (lat, lng)):
            raise ValueError('lat and lng must be numbers')
        if not (-90 <= lat <= 90 and -180 <= lng <= 180):
            raise ValueError('lat must be between -90 and 90 and lng between -180 and 180')
        parsed.append((float(lat), float(lng)))
    return parsed


@route_bp.route('/snap', methods=['POST'])
@token_required
def snap(current_user):
    """Move a hand-drawn path onto walkable paths.

    Body: {"points": [[lat, lng], ...]}, the drawing in order. Returns {"route": {coordinates,
    distance_meters, adjusted, gaps}}; see services/walking_routes.py.
    """
    try:
        points = _parse_points(request.get_json(silent=True))
    except ValueError as e:
        return jsonify({'message': str(e)}), 400

    try:
        route = snap_to_walkable(points)
    except OutOfAreaError:
        return jsonify({'message': "Walking routes aren't available in this area yet."}), 422
    except RoutingError as e:
        print(f'Route snapping failed: {e}')
        return jsonify({'message': "Couldn't reach the walking route service. Try again in a moment."}), 502
    return jsonify({'route': route}), 200


@route_bp.route('/bathroom-options', methods=['POST'])
@token_required
def bathroom_options(current_user):
    """Alternatives to a route that pass more bathrooms, in the same area and about as long.

    Body: {"points": [[lat, lng], ...]}, the route (already on walkable paths).
    Returns {"original": {"bathroom_ids"}, "options": [{coordinates,
    distance_meters, bathroom_ids}, ...], "bathrooms": [every bathroom named]};
    see services/bathroom_detours.py.
    """
    try:
        points = _parse_points(request.get_json(silent=True), MAX_ROUTE_POINTS)
    except ValueError as e:
        return jsonify({'message': str(e)}), 400

    # Bathrooms in the route's box, widened by how far off the route we look
    lats = [p[0] for p in points]
    lngs = [p[1] for p in points]
    d_lat = SEARCH_METERS / 111320
    d_lng = SEARCH_METERS / (111320 * max(math.cos(math.radians(sum(lats) / len(lats))), 0.01))
    nearby = Bathroom.query.filter(
        Bathroom.latitude.between(min(lats) - d_lat, max(lats) + d_lat),
        Bathroom.longitude.between(min(lngs) - d_lng, max(lngs) + d_lng),
    ).all()

    try:
        result = suggest_routes(points, [b.to_dict() for b in nearby])
    except RoutingError as e:
        print(f'Bathroom route options failed: {e}')
        return jsonify({'message': "Couldn't reach the walking route service. Try again in a moment."}), 502

    named = set(result['original']['bathroom_ids'])
    for option in result['options']:
        named.update(option['bathroom_ids'])
    result['bathrooms'] = [b.to_dict() for b in nearby if b.id in named]
    return jsonify(result), 200
