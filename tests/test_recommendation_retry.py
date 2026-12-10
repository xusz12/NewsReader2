from contextlib import closing

import pytest

import news_classification
import news_recommendations
from test_news_classification import classification_api, insert
from test_news_recommendations import ANSWER, enable


@pytest.fixture
def paused(tmp_path, monkeypatch):
    app, client = classification_api(tmp_path, monkeypatch)
    db = app.runtime.db
    with closing(db.connect()) as conn:
        insert(conn, "blocked")
    enable(client)
    service = app.runtime.jobs.classification
    service.configure(1, enabled=False, fallback_enabled=False)

    def reject(*args, **kwargs):
        raise news_classification.ClassificationError("insufficient_quota", block_config=True, retry_after=3600)

    monkeypatch.setattr(service, "runner", reject)
    assert service.process_one("key", "fixture")
    assert service.blocked_config
    return db, service, client


def test_retry_resumes_recommendation_only_after_config_error(paused, monkeypatch):
    db, service, client = paused
    progress = client.get("/api/recommendations/progress").json
    assert (progress["blocked_error"], progress["failed"], progress["pending"]) == ("insufficient_quota", 0, 1)
    assert not service.process_one("key", "fixture")
    with closing(db.connect()) as conn, conn:
        insert(conn, "rate_limited")
        news_recommendations.enqueue(conn, ["rate_limited"])
        conn.execute("""UPDATE item_recommendations SET last_error='http_429',attempts=2,next_attempt_at=1e12
            WHERE item_id='rate_limited'""")
    assert client.post("/api/recommendations/retry").json["retried"] == 1
    assert not service.blocked_config
    assert client.get("/api/recommendations/progress").json["blocked_error"] is None
    monkeypatch.setattr(service, "runner", lambda *args, **kwargs: {"_recommendation_result": ANSWER})
    assert service.process_one("key", "fixture")
    assert not service.process_one("key", "fixture")
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT status FROM item_recommendations WHERE item_id='blocked'").fetchone()[0] == "done"
        limited = conn.execute("""SELECT last_error,attempts,next_attempt_at FROM item_recommendations
            WHERE item_id='rate_limited'""").fetchone()
        assert tuple(limited) == ("http_429", 2, 1e12)


def test_retry_after_blocked_article_is_read_resumes_only_for_current_work(paused):
    db, service, client = paused
    client.post("/api/news/mark-read-by-ids", json={"item_ids": ["blocked"], "source": "feed_scroll"})
    assert client.get("/api/recommendations/progress").json["blocked_error"] is None
    assert client.post("/api/recommendations/retry").json["retried"] == 0
    assert service.blocked_config
    with closing(db.connect()) as conn, conn:
        frozen = tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='blocked'").fetchone())
        insert(conn, "new")
        news_recommendations.enqueue(conn, ["new"])
    assert client.get("/api/recommendations/progress").json["blocked_error"] == "insufficient_quota"
    assert client.post("/api/recommendations/retry").status_code == 200
    assert not service.blocked_config
    with closing(db.connect()) as conn:
        assert tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='blocked'").fetchone()) == frozen
