from app import db


class SavedRoute(db.Model):
    __tablename__ = 'saved_routes'

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    name = db.Column(db.String(100), nullable=False)
    # The walkable route as [[lat, lng], ...], and stretches that can't be walked
    coordinates = db.Column(db.JSON, nullable=False)
    gaps = db.Column(db.JSON, nullable=False, default=list)
    distance_meters = db.Column(db.Float, nullable=False)
    # Bathrooms near the route when it was saved
    bathroom_count = db.Column(db.Integer, nullable=False, default=0, server_default='0')
    created_at = db.Column(db.DateTime, server_default=db.func.now())

    def to_dict(self, with_path=True):
        data = {
            'id': self.id,
            'name': self.name,
            'distance_meters': self.distance_meters,
            'bathroom_count': self.bathroom_count,
            'created_at': self.created_at.isoformat() if self.created_at else None,
        }
        if with_path:
            data['coordinates'] = self.coordinates
            data['gaps'] = self.gaps or []
        return data


class SavedBathroom(db.Model):
    __tablename__ = 'saved_bathrooms'

    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    bathroom_id = db.Column(db.Integer, db.ForeignKey('bathrooms.id', ondelete='CASCADE'), primary_key=True)
    # The user's own note, only visible to them
    note = db.Column(db.String(500))
    created_at = db.Column(db.DateTime, server_default=db.func.now())

    bathroom = db.relationship('Bathroom')
