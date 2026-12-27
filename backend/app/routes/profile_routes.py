import math

from flask import Blueprint, jsonify, request

from app import db
from app.models import Bathroom, Follow, SavedBathroom, SavedRoute
from .shared import token_required

profile_bp = Blueprint('profile', __name__)

MAX_ROUTE_POINTS = 20000
MAX_NAME_LENGTH = 100
MAX_NOTE_LENGTH = 500
# A bathroom this close to any point of a route counts as on the route
NEAR_ROUTE_METERS = 100
METERS_PER_DEGREE_LAT = 111320.0


def _parse_line(value, name):
    """[[lat, lng], ...] or ValueError."""
    if not isinstance(value, list):
        raise ValueError(f'{name} must be a list of [lat, lng] pairs')
    line = []
    for point in value:
        if not isinstance(point, (list, tuple)) or len(point) != 2 \
                or any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in point):
            raise ValueError(f'each point in {name} must be a [lat, lng] pair of numbers')
        lat, lng = point
        if not (-90 <= lat <= 90 and -180 <= lng <= 180):
            raise ValueError('lat must be between -90 and 90 and lng between -180 and 180')
        line.append([float(lat), float(lng)])
    return line


def _bathrooms_near(coordinates):
    """How many bathrooms are within NEAR_ROUTE_METERS of the route's points."""
    pad_lat = NEAR_ROUTE_METERS / METERS_PER_DEGREE_LAT
    lats = [p[0] for p in coordinates]
    lngs = [p[1] for p in coordinates]
    m_per_lng = METERS_PER_DEGREE_LAT * max(math.cos(math.radians(sum(lats) / len(lats))), 0.01)
    pad_lng = NEAR_ROUTE_METERS / m_per_lng
    candidates = Bathroom.query.filter(
        Bathroom.latitude.between(min(lats) - pad_lat, max(lats) + pad_lat),
        Bathroom.longitude.between(min(lngs) - pad_lng, max(lngs) + pad_lng),
    ).all()
    # Flat meters are accurate enough at this scale
    xy = [(lng * m_per_lng, lat * METERS_PER_DEGREE_LAT) for lat, lng in coordinates]
    segments = list(zip(xy, xy[1:]))

    def near(px, py):
        for (ax, ay), (bx, by) in segments:
            dx, dy = bx - ax, by - ay
            length_sq = dx * dx + dy * dy
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length_sq)) if length_sq else 0.0
            if math.hypot(px - (ax + t * dx), py - (ay + t * dy)) <= NEAR_ROUTE_METERS:
                return True
        return False

    return sum(1 for b in candidates if near(b.longitude * m_per_lng, b.latitude * METERS_PER_DEGREE_LAT))


@profile_bp.route('/profile', methods=['GET'])
@token_required
def profile(current_user):
    uid = current_user.id
    return jsonify({
        'user': current_user.to_dict(),
        'counts': {
            'saved_routes': SavedRoute.query.filter_by(user_id=uid).count(),
            'saved_bathrooms': SavedBathroom.query.filter_by(user_id=uid).count(),
            'followers': Follow.query.filter_by(followed_id=uid).count(),
            'following': Follow.query.filter_by(follower_id=uid).count(),
        },
    }), 200


@profile_bp.route('/routes', methods=['GET'])
@token_required
def list_routes(current_user):
    """Saved routes, newest first, without their paths."""
    routes = (SavedRoute.query.filter_by(user_id=current_user.id)
              .order_by(SavedRoute.created_at.desc(), SavedRoute.id.desc()).all())
    return jsonify({'routes': [r.to_dict(with_path=False) for r in routes]}), 200


@profile_bp.route('/routes/<int:route_id>', methods=['GET'])
@token_required
def get_route(current_user, route_id):
    route = SavedRoute.query.filter_by(id=route_id, user_id=current_user.id).first()
    if not route:
        return jsonify({'message': 'Route not found'}), 404
    return jsonify({'route': route.to_dict()}), 200


@profile_bp.route('/routes', methods=['POST'])
@token_required
def save_route(current_user):
    """Body: {name, coordinates, distance_meters, gaps?}, from /routes/snap."""
    data = request.get_json(silent=True) or {}
    name = data.get('name')
    name = name.strip() if isinstance(name, str) else ''
    if not name:
        return jsonify({'message': 'Give the route a name'}), 400
    if len(name) > MAX_NAME_LENGTH:
        return jsonify({'message': f'Names can be at most {MAX_NAME_LENGTH} characters'}), 400
    try:
        coordinates = _parse_line(data.get('coordinates'), 'coordinates')
        gaps = [_parse_line(gap, 'gaps') for gap in data.get('gaps') or []]
    except ValueError as e:
        return jsonify({'message': str(e)}), 400
    if not 2 <= len(coordinates) <= MAX_ROUTE_POINTS:
        return jsonify({'message': f'A route needs between 2 and {MAX_ROUTE_POINTS} points'}), 400
    distance = data.get('distance_meters')
    if isinstance(distance, bool) or not isinstance(distance, (int, float)) or distance < 0:
        return jsonify({'message': 'distance_meters must be a positive number'}), 400

    route = SavedRoute(
        user_id=current_user.id,
        name=name,
        coordinates=coordinates,
        gaps=gaps,
        distance_meters=float(distance),
        bathroom_count=_bathrooms_near(coordinates),
    )
    db.session.add(route)
    db.session.commit()
    return jsonify({'route': route.to_dict()}), 201


@profile_bp.route('/routes/<int:route_id>', methods=['DELETE'])
@token_required
def delete_route(current_user, route_id):
    route = SavedRoute.query.filter_by(id=route_id, user_id=current_user.id).first()
    if not route:
        return jsonify({'message': 'Route not found'}), 404
    db.session.delete(route)
    db.session.commit()
    return '', 204


@profile_bp.route('/bathrooms', methods=['GET'])
@token_required
def list_bathrooms(current_user):
    """Saved bathrooms, most recently saved first, each with the user's `note`."""
    saved = (SavedBathroom.query.filter_by(user_id=current_user.id)
             .order_by(SavedBathroom.created_at.desc()).all())
    return jsonify({'bathrooms': [{**s.bathroom.to_dict(), 'note': s.note} for s in saved if s.bathroom]}), 200


@profile_bp.route('/bathrooms/<int:bathroom_id>', methods=['PUT'])
@token_required
def save_bathroom(current_user, bathroom_id):
    """Save a bathroom. Optional body {note}: sets the note (blank clears it);
    without it, an existing note is kept."""
    data = request.get_json(silent=True) or {}
    note = None
    if 'note' in data:
        if not isinstance(data['note'], (str, type(None))):
            return jsonify({'message': 'note must be text'}), 400
        note = (data['note'] or '').strip()
        if len(note) > MAX_NOTE_LENGTH:
            return jsonify({'message': f'Notes can be at most {MAX_NOTE_LENGTH} characters'}), 400
    if not db.session.get(Bathroom, bathroom_id):
        return jsonify({'message': 'Bathroom not found'}), 404

    saved = db.session.get(SavedBathroom, (current_user.id, bathroom_id))
    if not saved:
        saved = SavedBathroom(user_id=current_user.id, bathroom_id=bathroom_id)
        db.session.add(saved)
    if note is not None:
        saved.note = note or None
    db.session.commit()
    return jsonify({'note': saved.note}), 200


@profile_bp.route('/bathrooms/<int:bathroom_id>', methods=['DELETE'])
@token_required
def unsave_bathroom(current_user, bathroom_id):
    saved = db.session.get(SavedBathroom, (current_user.id, bathroom_id))
    if saved:
        db.session.delete(saved)
        db.session.commit()
    return '', 204
