from contextlib import closing

from flask import jsonify, request

import news_recommendations as recommendations
import recommendation_learning as learning
import edit_versions
from nr import configuration, tasks


def register(app, db, classification, learner):
    @app.get("/api/recommendations/pinned")
    def api_recommendation_pinned():
        with closing(db.connect()) as conn:
            conn.execute("BEGIN")
            pinned, base = recommendations.pinned_snapshot(conn)
            return jsonify(ok=True, pinned=pinned, edit_base=base)

    @app.put("/api/recommendations/pinned")
    def api_save_recommendation_pinned():
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(ok=False, error="invalid_recommendation_pinned"), 400
        base = body.pop("edit_base", None)
        try:
            with classification.lock, closing(db.connect()) as conn, conn:
                conn.execute("BEGIN IMMEDIATE")
                pinned = recommendations.merge_pinned(conn, body, base)
                enabled = configuration.current_runtime_settings()["recommendations"]["enabled"]
                recommendations.configure(conn, enabled, pinned)
                pinned, base = recommendations.pinned_snapshot(conn)
        except edit_versions.EditConflict:
            raise
        except ValueError as exc:
            return jsonify(ok=False, error=str(exc)), 400
        return jsonify(ok=True, pinned=pinned, edit_base=base)

    @app.get("/api/recommendations/progress")
    def api_recommendation_progress():
        with classification.lock, closing(db.connect()) as conn:
            counts = recommendations.progress(conn)
            blocked_error = classification.error if classification.blocked_config and counts["pending"] else None
            notice = recommendations.notice(recommendations.state(conn),counts,tasks.decision_service_status(classification))
        return jsonify(ok=True, **counts, blocked_error=blocked_error, notice=notice)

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

    @app.get("/api/recommendations/learning")
    def api_recommendation_learning():
        with closing(db.connect()) as conn:
            conn.execute("BEGIN")
            return jsonify(ok=True, **learning.status(conn))

    @app.post("/api/recommendations/learn")
    def api_learn_recommendations():
        try:
            return jsonify(ok=True, job_id=learner.manual()), 202
        except ValueError as exc:
            return jsonify(ok=False, error=str(exc)), 409

    @app.post("/api/recommendations/learning/schedule-pause")
    def api_pause_recommendation_learning():
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or type(body.get("paused")) is not bool:
            return jsonify(ok=False, error="invalid_schedule_pause"), 400
        with closing(db.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            learning.set_paused(conn, body["paused"], learner.clock())
            control = learning.schedule_state(conn)
        learner.wake.set()
        return jsonify(ok=True, schedule=control)

    @app.post("/api/recommendations/rules/<version>/activate", defaults={"action":"activate"})
    @app.post("/api/recommendations/rules/<version>/discard", defaults={"action":"discard"})
    def api_recommendation_version(version, action):
        body = request.get_json(silent=True)
        if body is not None and not isinstance(body, dict):
            return jsonify(ok=False, error="invalid_payload"), 400
        body = body or {}
        try:
            with closing(db.connect()) as conn, conn:
                conn.execute("BEGIN IMMEDIATE")
                learning.transition(conn, version, action, body.get("expected_active"), "expected_active" in body)
                state = recommendations.state(conn)
        except ValueError as exc:
            return jsonify(ok=False, error=str(exc)), 409
        learner.wake.set()
        return jsonify(ok=True, recommendation_state=state)
