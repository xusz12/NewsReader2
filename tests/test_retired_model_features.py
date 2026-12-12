from contextlib import closing
from pathlib import Path
import sqlite3

from app import create_app
from api_fixtures import _setup_agent_api_fixture


RETIRED_TABLES = {"market_tag_deleted_keys", "market_tag_summaries", "market_pinned_notes", "tracked_topic_daily_summaries"}
RETIRED_INDEXES = {"idx_market_tag_summaries_tag_range", "idx_review_versions_chain", "idx_tracked_topic_daily_summaries_topic_date"}


def test_new_database_omits_retired_objects_and_routes(tmp_path, monkeypatch):
    app, client, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    with closing(app.runtime.db.connect()) as conn:
        objects = {row[0] for row in conn.execute("SELECT name FROM sqlite_master")}
        assert objects.isdisjoint(RETIRED_TABLES | RETIRED_INDEXES)
    for method, url in [('post', '/api/tracked-topics/rule-draft'), ('get', '/api/tracked-topics/91/daily-summaries'),
        ('post', '/api/tracked-topics/91/daily-summaries/2026-10-01/generate'),
        ('get', '/api/market-tags/archived/summary'), ('post', '/api/market-tags/archived/summary/generate')]:
        assert getattr(client, method)(url).status_code == 404
    assert client.get('/api/topics').status_code == 200


def test_baseline_historical_rows_survive_each_initialization(tmp_path, monkeypatch):
    path = tmp_path / "legacy.sqlite3"
    monkeypatch.setenv("NEWS_READER_DB_PATH", str(path))
    monkeypatch.setenv("NEWS_READER_AGENT_DB_PATH", str(tmp_path / "agent.sqlite3"))
    monkeypatch.setenv("NEWS_READER_AGENT_RUNTIME_DIR", str(tmp_path / "agent"))
    monkeypatch.setenv("NEWS_READER_APP_SETTINGS_PATH", str(tmp_path / "settings.json"))
    schema = Path(__file__).parent / "fixtures" / "legacy-retirement-5a6389f.sql"
    with closing(sqlite3.connect(path)) as conn:
        conn.executescript(schema.read_text())
        tables = [row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        assert len(tables) == 19 and RETIRED_TABLES.issubset(tables)
        before = {name: conn.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall() for name in tables}
        assert all(before.values())

    app = create_app()
    runtime = app.extensions["newsreader"]
    for _ in range(2):
        runtime.initialize()
        with closing(sqlite3.connect(path)) as conn:
            for name, expected in before.items():
                additions = {"item_state": ("read_source", "read_surface", "first_opened_at", "read_later_joined_at",
                                             "read_later_completion", "last_withdrawn_at"),
                             "article_note_metadata": ("origin_item_id",)}.get(name)
                if additions:
                    columns = tuple(r[1] for r in conn.execute(f"PRAGMA table_info({name})"))
                    assert columns[len(expected[0]):] == additions
                    expected = [(*row, *([None] * len(additions))) for row in expected]
                assert conn.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall() == expected, name
            indexes = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
            assert RETIRED_INDEXES.issubset(indexes)
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    idea, = app.test_client().get("/api/ideas", query_string={"type": "trend", "q": "能源"}).json["items"]
    assert (idea["idea_id"], idea["title"], idea["note"]) == ("trend:42", "能源 · 看空", "库存仍高")
