from contextlib import closing

from flask import jsonify, request

import news_recommendations as recommendations
from nr import configuration


def register(app, db, classification):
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
        with classification.lock, closing(db.connect()) as conn:
            counts = recommendations.progress(conn)
            blocked_error = classification.error if classification.blocked_config and counts["pending"] else None
        return jsonify(ok=True, **counts, blocked_error=blocked_error)

    @app.post("/api/recommendations/retry")
    def api_retry_recommendations():
        with classification.lock:
            with closing(db.connect()) as conn, conn:
                blocked_error = classification.error if classification.blocked_config else None
                retried = recommendations.retry_failed(conn, blocked_error)
                resume = retried or (blocked_error and recommendations.progress(conn)["pending"])
            if resume:
                classification.resume()
        return jsonify(ok=True, retried=retried)
