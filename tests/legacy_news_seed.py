"""Historical news fixtures for reader regressions; no production HTTP scanner."""

from nr import tracked_topics
import os
from pathlib import Path
from contextlib import closing
from flask import jsonify
from legacy_news_scanner import reindex


def run_tracked_topics_incremental(conn) -> int:
    topics = [topic for topic in tracked_topics.load_tracked_topics(conn) if topic["active"]]
    total_matched = 0
    for topic in topics:
        candidate_rows = tracked_topics.tracked_topic_candidate_rows(
            conn,
            scope=topic["scope"],
            created_after=topic.get("last_incremental_at") or topic.get("created_at"),
        )
        total_matched += tracked_topics.run_tracked_topic_match(conn, topic=topic, candidate_rows=candidate_rows)
    return total_matched


def seed_news(client, json=None):
    import app
    with closing(app.runtime.db.connect()) as conn:
        stats = reindex(conn, Path(os.environ["NEWS_READER_DAILY_NEWS_DIR"]), full=bool((json or {}).get("full")))
        matched = run_tracked_topics_incremental(conn)
        conn.commit()
    with client.application.app_context():
        return jsonify(ok=True, **vars(stats), tracked_incremental_matches=matched)


def confirm_all_read(client, json=None):
    preview = client.post("/api/news/mark-all-read", json={**(json or {}), "preview": True})
    if preview.status_code != 200:
        return preview
    return client.post("/api/news/mark-all-read", json={"preview_id": preview.json["preview_id"]})
