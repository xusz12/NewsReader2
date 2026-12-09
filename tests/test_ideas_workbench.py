"""Lightweight standalone editing and linked idea list contracts."""
import pytest
import uuid
from legacy_news_seed import seed_legacy_note
from api_fixtures import _setup_agent_api_fixture


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    return _setup_agent_api_fixture(tmp_path, monkeypatch)


def test_title_round_trip_and_older_client_preserves_title(fixture):
    _, client, *_ = fixture
    created = client.post("/api/standalone-ideas", json={
        "title": "  研究方向  ", "note": "  **证据**\n\n待核实  ",
    }).json["idea"]
    assert created["title"] == "研究方向"
    assert created["note"] == "**证据**\n\n待核实"
    path = f"/api/standalone-ideas/{created['standalone_id']}"
    updated = client.patch(path, json={"note": "旧客户端补充"}).json["idea"]
    assert updated["title"] == "研究方向"
    assert updated["created_at"] == created["created_at"]
    listed = client.get("/api/ideas?type=standalone").json["items"][0]
    assert listed == updated
    assert client.patch(path, json={"title": "", "note": "无标题"}).json["idea"]["title"] == ""


def test_autosave_retries_change_each_record_once(fixture):
    app, client, *_ = fixture
    with app.runtime.db.connect() as conn:
        conn.executescript("""
            CREATE TABLE idea_writes(kind TEXT);
            CREATE TRIGGER idea_insert AFTER INSERT ON standalone_ideas BEGIN INSERT INTO idea_writes VALUES ('insert'); END;
            CREATE TRIGGER idea_update AFTER UPDATE ON standalone_ideas BEGIN INSERT INTO idea_writes VALUES ('update'); END;
        """)
    data = {"title": "只有标题", "note": "", "request_id": str(uuid.uuid4())}
    url = "/api/standalone-ideas"
    created = client.post(url, json=data).json["idea"]
    assert created["title"] == "只有标题" and created["note"] == ""
    assert client.post(url, json=data).json["idea"] == created
    path = f"{url}/{created['standalone_id']}"
    edited = client.patch(path, json={"title": "", "note": "补充正文"}).json["idea"]
    assert client.patch(path, json={"note": " 补充正文 "}).json["idea"] == edited
    assert client.post(url, json=data).json["idea"] == edited
    assert client.post(url, json={**data, "request_id": "invalid"}).status_code == 400
    with app.runtime.db.connect() as conn:
        assert [row[0] for row in conn.execute("SELECT kind FROM idea_writes")] == ["insert", "update"]
    renamed = client.patch(path, json={"title": "仅改标题"}).json["idea"]
    assert renamed["note"] == edited["note"] and renamed["title"] == "仅改标题"
    cleared = client.patch(path, json={"title": "", "note": ""}).json["idea"]
    assert cleared["standalone_id"] == created["standalone_id"] and cleared["note"] == ""


@pytest.mark.parametrize("title", [None, 123, [], "x" * 201])
def test_invalid_title_rejected_without_losing_existing_content(fixture, title):
    _, client, *_ = fixture
    idea = client.post("/api/standalone-ideas", json={"title": "保留标题", "note": "保留正文"}).json["idea"]
    assert client.post("/api/standalone-ideas", json={"title": title, "note": "正文"}).status_code == 400
    assert client.patch(f"/api/standalone-ideas/{idea['standalone_id']}",
                        json={"title": title, "note": "新正文"}).status_code == 400
    listed = client.get("/api/ideas?type=standalone").json["items"]
    assert listed == [idea]


def test_legacy_standalone_schema_migrates_idempotently(fixture):
    app, client, *_ = fixture
    with app.runtime.db.connect() as conn:
        conn.execute("DROP TABLE standalone_ideas")
        conn.execute("CREATE TABLE standalone_ideas (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)")
        conn.execute("INSERT INTO standalone_ideas VALUES (42, '历史正文', '2026-09-01 10:00:00', '2026-09-02 12:00:00')")
    app.ensure_db()
    app.ensure_db()
    idea = client.get("/api/ideas?type=standalone").json["items"][0]
    assert (idea["standalone_id"], idea["title"], idea["note"], idea["created_at"], idea["updated_at"]) == (
        42, "", "历史正文", "2026-09-01 10:00:00", "2026-09-02 12:00:00")
    new = client.post("/api/standalone-ideas", json={"title": "迁移后", "note": "新正文"}).json["idea"]
    assert new["standalone_id"] > 42


def test_retired_research_data_survives_restart_and_trend_notes_remain_readable(fixture):
    app, client, item, *_ = fixture
    with app.runtime.db.connect() as conn:
        conn.executescript("""
            CREATE UNIQUE INDEX legacy_trend_key ON market_trend_notes(date_key, tag, direction);
            INSERT INTO market_tag_definitions VALUES ('ai', '人工智能', 0, 1, 'old', 'old');
            INSERT INTO market_trend_notes VALUES (42, '2026-06-01', 'ai', 'bearish', '库存仍高', '2026-06-01', '2026-06-02');
            INSERT INTO tracked_topics(id, title, keywords_json, created_at, updated_at)
                VALUES (17, '库存', '["库存"]', 'old', 'old');
            INSERT INTO review_chains(id, source_type, source_key, source_note, source_created_at,
                plan_review_date, created_at, updated_at)
                VALUES (8, 'market_trend_note', '42', '库存仍高', '2026-06-01', '2026-07-01', 'old', 'old');
        """)
        conn.execute("""INSERT INTO news_reminders(item_id, item_url_snapshot, item_title_snapshot, event_title,
            event_date, remind_at, created_at, updated_at, review_chain_id) VALUES (?, ?, ?, '看库存',
            '2026-07-01', '2026-07-01 09:00:00', 'old', 'old', 8)""", (item["id"], item["url"], item["title"]))
        tables = ("market_tag_definitions", "market_trend_notes", "review_chains", "news_reminders", "tracked_topics")
        before = {name: [tuple(row) for row in conn.execute(f"SELECT * FROM {name} ORDER BY rowid")] for name in tables}

    app.ensure_db()
    app.ensure_db()
    with app.runtime.db.connect() as conn:
        for name, rows in before.items():
            assert [tuple(row) for row in conn.execute(f"SELECT * FROM {name} ORDER BY rowid")] == rows

    for scope in ("all", "unlinked", "trend"):
        note, = client.get("/api/ideas", query_string={"type": scope, "q": "人工智能"}).json["items"]
        assert (note["idea_id"], note["title"], note["note"], note["updated_at"]) == (
            "trend:42", "人工智能 · 看空", "库存仍高", "2026-06-02")
    assert client.get("/api/ideas?type=standalone").json["items"] == []
    assert client.get("/api/ideas?type=article").json["items"] == []

    with app.runtime.db.connect() as conn:
        conn.execute("INSERT INTO standalone_ideas(id,title,note,created_at,updated_at) VALUES (42,'另一条','同编号独立想法','old','old')")
        conn.execute("INSERT INTO market_trend_notes VALUES (43,'2026-06-02','ai','bullish','另一条板块想法','old','old')")
    path = "/api/ideas/trend/42"
    assert client.delete(path).status_code == 200
    assert client.delete(path).status_code == 404
    app.ensure_db()
    assert {row["idea_id"] for row in client.get("/api/ideas?type=unlinked").json["items"]} == {"standalone:42", "trend:43"}
    with app.runtime.db.connect() as conn:
        for name in ("market_tag_definitions", "tracked_topics", "review_chains", "news_reminders"):
            assert [tuple(row) for row in conn.execute(f"SELECT * FROM {name} ORDER BY rowid")] == before[name]


def test_linked_preview_uses_last_entry_without_splitting_legacy_text(fixture):
    app, client, item, *_ = fixture
    path = f"/api/news/{item['id']}"
    client.post(path + "/notes", json={"note": "早期想法"})
    client.post(path + "/notes", json={"note": "最新想法", "quote": {"text": "依据", "source": "original"}})
    idea = client.get("/api/ideas?type=article").json["items"][0]
    assert idea["note_count"] == 2
    assert idea["latest_note_preview"] == "最新想法"
    assert client.get(path + "/detail").json["notes"][-1]["quote_text"] == "依据"
    seed_legacy_note(app.runtime.db, item["url"], "历史笔记\n\n---\n分隔线之后")
    idea = client.get("/api/ideas?type=article").json["items"][0]
    assert idea["note_count"] == 1
    assert idea["latest_note_preview"].startswith("历史笔记")
