from contextlib import closing

from flask import jsonify, request

import news_recommendations as recommendations
from nr import configuration


def register(app, db):
    @app.get("/api/recommendations/pinned")
    def api_recommendation_pinned():
        with closing(db.connect()) as conn:
            return jsonify(ok=True, pinned=recommendations.pinned(conn))

    @app.put("/api/recommendations/pinned")
    def api_save_recommendation_pinned():
        try:
            pinned = recommendations.normalize_pinned(request.get_json(silent=True))
        except ValueError as exc:
            return jsonify(ok=False, error=str(exc)), 400
        with closing(db.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            enabled = configuration.current_runtime_settings()["recommendations"]["enabled"]
            recommendations.configure(conn, enabled, pinned)
        return jsonify(ok=True, pinned=pinned)

    @app.get("/api/recommendations/progress")
    def api_recommendation_progress():
        with closing(db.connect()) as conn:
            return jsonify(ok=True, **recommendations.progress(conn))

    @app.post("/api/recommendations/retry")
    def api_retry_recommendations():
        with closing(db.connect()) as conn, conn:
            return jsonify(ok=True, retried=recommendations.retry_failed(conn))
