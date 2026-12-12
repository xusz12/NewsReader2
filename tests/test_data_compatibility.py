"""Original SQLite layouts must survive startup and either DailyNews input format."""
from __future__ import annotations

from nr import preferences

from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3

import pytest

import app
import feed_sources
import news_classification
import news_recommendations
from database_schema import apply_schema
from legacy_news_scanner import reindex

ROOT = Path(__file__).resolve().parents[1]
STAMP = "2026-05-25 09:30:00"
URL = "https://example.com/original-news"
ITEM_ID = hashlib.sha256(f"2026-05-25|{URL}".encode()).hexdigest()


def test_learning_schedule_migration_preserves_cursor_and_saved_interval(tmp_path):
    path = tmp_path / "library.sqlite3"
    schema = ROOT / "schema.sql"
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute("""CREATE TABLE recommendation_learning_schedule (
            singleton INTEGER PRIMARY KEY, activated_at REAL, scheduled_through REAL,
            paused INTEGER NOT NULL DEFAULT 0, paused_at REAL)""")
        conn.execute("INSERT INTO recommendation_learning_schedule VALUES(1,100,200,0,NULL)")
        apply_schema(conn, schema)
        conn.execute("UPDATE recommendation_pinned SET enabled=1 WHERE singleton=1")
        query = "SELECT learning_interval_months,activated_at,scheduled_through FROM recommendation_learning_schedule"
        news_recommendations.configure(conn, True, learning_interval_months=2, now=250)
        assert conn.execute(query).fetchone() == (2, 100, 200)
        news_recommendations.configure(conn, True, learning_interval_months=3, now=300)
    with closing(sqlite3.connect(path)) as conn, conn:
        apply_schema(conn, schema)
        news_recommendations.configure(conn, True, learning_interval_months=3, now=400)
        assert conn.execute(query).fetchone() == (3, 100, 300)


def test_legacy_classification_failure_can_be_abandoned_across_restarts(tmp_path):
    path = tmp_path / "classifications.sqlite3"
    schema = ROOT / "schema.sql"
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.executescript(schema.read_text().replace("  abandoned INTEGER NOT NULL DEFAULT 0,\n", ""))
        conn.execute("""INSERT INTO items(id,source_file,item_order,published_at,date,title,url,created_at,updated_at)
            VALUES ('old','',0,'2026-11-01','2026-11-01','已有新闻','https://example.org/old','old','old')""")
        conn.execute("""INSERT INTO item_classifications(item_id,title,title_hash,rule_version,status,last_error,updated_at)
            VALUES ('old','已有新闻',?,?,'failed','invalid_response',42)""",
            (news_classification.fingerprint("已有新闻"), news_classification.RULE_VERSION))
    for startup in range(2):
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.row_factory = sqlite3.Row
            apply_schema(conn, schema)
            assert conn.execute("SELECT abandoned FROM item_classifications").fetchone()[0] == startup
            if startup == 0:
                assert news_classification.abandon_issue(conn, "old", 42, False) == 1
            else:
                assert news_classification.retry_failed(conn) == 0
                assert news_classification.issue_page(conn, False, 1)["classification_items"] == []


def test_read_later_migration_preserves_pending_and_blocks_conflicts(tmp_path):
    schema = ROOT / "schema.sql"
    with sqlite3.connect(tmp_path / "legacy.sqlite3") as conn:
        conn.executescript(schema.read_text())
        conn.execute("DROP TRIGGER item_state_read_later_insert")
        conn.execute("DROP TRIGGER item_state_read_later_update")
        insert = "INSERT INTO item_state(item_id,read_later_at,read_later_done_at,updated_at) VALUES(?,?,?,'old')"
        conn.executemany(insert, [("both", "queued", "done"), ("done", None, "done")])
        for _ in range(2):
            apply_schema(conn, schema)
            assert conn.execute("""SELECT item_id,read_later_at,read_later_done_at,updated_at
                                   FROM item_state ORDER BY item_id""").fetchall() == [
                ("both", "queued", None, "old"), ("done", None, "done", "old")]
            with pytest.raises(sqlite3.IntegrityError, match="conflicting_read_later_state"):
                conn.execute(insert, ("invalid", "queued", "done"))
            with pytest.raises(sqlite3.IntegrityError, match="conflicting_read_later_state"):
                conn.execute("UPDATE item_state SET read_later_at='queued' WHERE item_id='done'")


def test_feed_keys_survive_legacy_migration_and_external_writes(tmp_path):
    path = tmp_path / "library.sqlite3"
    schema = ROOT / "schema.sql"
    insert = """INSERT INTO items(id,source_file,item_order,published_at,date,source,source_name,title,url,created_at,updated_at)
        VALUES (?,'',0,'','','Bloomberg','Technology','新闻',?,'','')"""
    video = "https://www.bloomberg.com/news/videos/2026-01-01/sample"
    with sqlite3.connect(path) as raw:
        raw.executescript(schema.read_text())
        raw.executescript("""
            DROP VIEW feed_source_keys; DROP VIEW feed_video_flags;
            DROP TRIGGER item_feed_keys_insert; DROP TRIGGER item_feed_keys_delete;
            DROP TRIGGER item_feed_keys_update; DROP TABLE item_feed_keys;
        """)
        raw.execute(insert, ("old", video))
        raw.commit()
        apply_schema(raw, schema)
        apply_schema(raw, schema)
        assert raw.execute("SELECT * FROM item_feed_keys").fetchall() == [("old", 1, "bloomberg/tech", "bloomberg")]
        raw.execute(insert, ("new", "https://www.bloomberg.com/news/articles/sample"))
        raw.commit()
        with sqlite3.connect(path) as reader:
            feed_sources.register_feed_functions(reader)
            query = "SELECT item_id,is_video,source_subkey FROM feed_source_keys ORDER BY item_id"
            expect = [("new", 0, "bloomberg/tech"), ("old", 1, "bloomberg/tech")]
            assert reader.execute(query).fetchall() == expect
            assert reader.execute("SELECT item_id FROM feed_video_flags WHERE is_video=1").fetchall() == [("old",)]
            raw.execute("""UPDATE items SET id='renamed',url='https://x.com/reader/status/1',
                           source_type='twitter',source='X',source_name='X' WHERE id='old'""")
            raw.commit()
            assert reader.execute(query).fetchall() == [expect[0], ("renamed", 0, "x/reader")]
            raw.execute(insert.replace("INSERT INTO", "INSERT OR REPLACE INTO"), ("new", video))
            raw.execute("DELETE FROM items WHERE id='renamed'")
            raw.commit()
            assert reader.execute(query).fetchall() == [("new", 1, "bloomberg/tech")]
            apply_schema(raw, schema)
            reader.create_function("is_bloomberg_video_url", 1, None)
            reader.create_function("feed_source_subkey", 4, None)
            for _ in range(2):
                assert reader.execute(query).fetchall() == [("new", 1, "bloomberg/tech")]
                assert reader.execute("SELECT item_id FROM feed_video_flags WHERE is_video=1").fetchall() == [("new",)]


def seed_original_database(path: Path, source_file: str) -> None:
    with sqlite3.connect(path) as conn:
        conn.executescript((ROOT / "schema.sql").read_text())
        # Original layouts before the ingest metadata and favorite columns existed.
        conn.executescript("""
            DROP TABLE source_files;
            CREATE TABLE source_files (
                path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL,
                last_scanned_at TEXT NOT NULL, item_count INTEGER DEFAULT 0
            );
            DROP TABLE item_state;
            CREATE TABLE item_state (
                item_id TEXT PRIMARY KEY, bookmarked INTEGER DEFAULT 0,
                skipped INTEGER DEFAULT 0, read_at TEXT, important_at TEXT,
                read_later_at TEXT, updated_at TEXT NOT NULL
            );
        """)
        conn.execute(
            "INSERT INTO items(id,source_file,item_order,published_at,date,time,source,title,url,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (ITEM_ID, source_file, 1, "2026-05-25 08:00", "2026-05-25", "08:00", "Reuters · World", "旧库新闻", URL, STAMP, STAMP),
        )
        conn.execute("INSERT INTO item_state VALUES (?,1,0,?,?,?,?)", (ITEM_ID, STAMP, STAMP, STAMP, STAMP))
        conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES (?,?,?,?)", (URL, "Original cached article", STAMP, STAMP))
        conn.execute("INSERT INTO article_ai(url,key_points_zh,conclusion_zh,body_zh,updated_at) VALUES (?,?,?,?,?)", (URL, '["历史要点"]', "历史结论", "历史中文正文", STAMP))
        conn.execute("INSERT INTO article_notes VALUES (?,?,?,?)", (URL, "原有想法，保留内容和时间", STAMP, STAMP))
        conn.execute("INSERT INTO news_reminders(item_id,item_title_snapshot,item_url_snapshot,event_title,event_date,remind_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)", (ITEM_ID, "旧库新闻", URL, "历史提醒", "2026-05-26", "2026-05-26 09:00:00", STAMP, STAMP))


@pytest.mark.parametrize("input_mode", ["markdown_only", "sidecar_json", "markdown_fallback"])
def test_existing_database_and_daily_input_keep_history(tmp_path: Path, monkeypatch, input_mode: str):
    daily_root = tmp_path / "DailyNews"
    daily_dir = daily_root / "2026年5月"
    daily_dir.mkdir(parents=True)
    source = daily_dir / "dailyFreshNews_2026-05-25.md"
    source.write_text(f"## Reuters · World（1条）\n### [原 Markdown 新闻]({URL})\n- 发布时间：2026-05-25 08:00:00\n- 摘要：原输入格式\n")
    if input_mode != "markdown_only":
        payload = {"schema_version": "newsreader.daily.v1", "items": [{
            "section": "Reuters · World", "title": "原 JSON 新闻", "url": URL,
            "published_at": "2026-05-25 08:00:00", "summary": "结构化输入",
        }]}
        if input_mode == "markdown_fallback":
            payload["schema_version"] = "unsupported"
        source.with_suffix(".newsreader.json").write_text(json.dumps(payload, ensure_ascii=False))
    original_inputs = {p: p.read_bytes() for p in daily_dir.iterdir()}
    database = tmp_path / "original.sqlite3"
    seed_original_database(database, str(source.relative_to(daily_root)))
    monkeypatch.setenv("NEWS_READER_APP_SETTINGS_PATH", str(tmp_path / "settings.json"))
    for key, path in {
        "path": database,
        "media_dir": tmp_path / "media", "agent_path": tmp_path / "agent.sqlite3",
        "agent_dir": tmp_path / "agent",
    }.items():
        monkeypatch.setattr(app.runtime.db, key, path)
    monkeypatch.setattr(preferences, 'has_secret', lambda name: False)
    app.ensure_db()
    app.ensure_db()  # Repeated startup must not duplicate or erase history.
    client = app.app.test_client()

    def verify_reading_data():
        response = client.get(f"/api/news/{ITEM_ID}/detail")
        assert response.status_code == 200
        data = response.get_json()
        for field in ("read_at", "important_at", "read_later_at", "favorite_at"):
            assert data[field] == STAMP
        assert data["detail"]["content"] == "Original cached article"
        assert data["ai"]["body_zh"] == "历史中文正文"
        assert data["note"]["note"] == "原有想法，保留内容和时间"
        assert data["note"]["created_at"] == STAMP
        assert "reminders" not in data
        with sqlite3.connect(database) as stored:
            assert stored.execute("SELECT event_title FROM news_reminders WHERE item_id=?", (ITEM_ID,)).fetchone() == ("历史提醒",)
        for collection in ("favorites", "important", "read_later"):
            news = client.get(f"/api/news?collection={collection}&read_filter=all").get_json()
            assert any(item["id"] == ITEM_ID for item in news["items"])

    verify_reading_data()
    with app.runtime.db.connect() as conn:
        first = reindex(conn, daily_root)
        second = reindex(conn, daily_root)
        assert first.upserted == 1
        assert first.deleted_stale == 0
        assert first.ingest_counts[input_mode] == 1
        assert second.changed_files == 0
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 1
        expected_title = "原 JSON 新闻" if input_mode == "sidecar_json" else "原 Markdown 新闻"
        assert conn.execute("SELECT title FROM items WHERE id=?", (ITEM_ID,)).fetchone()[0] == expected_title
    verify_reading_data()
    assert {p: p.read_bytes() for p in daily_dir.iterdir()} == original_inputs
    assert client.patch(f"/api/news/{ITEM_ID}/state", json={"favorite": False}).status_code == 200
    app.ensure_db()
    assert client.get(f"/api/news/{ITEM_ID}/detail").get_json()["favorite_at"] is None


def test_standalone_tag_upgrade_and_raw_delete_without_foreign_keys(tmp_path):
    schema = ROOT / "schema.sql"
    with sqlite3.connect(tmp_path / "old-library.sqlite3") as conn:
        conn.executescript("""CREATE TABLE standalone_ideas(id INTEGER PRIMARY KEY,note TEXT,created_at TEXT,updated_at TEXT);
            INSERT INTO standalone_ideas VALUES(42,'旧正文','old','old');
            CREATE TABLE standalone_idea_tags(idea_id INTEGER NOT NULL,tag TEXT NOT NULL,PRIMARY KEY(idea_id,tag));
            INSERT INTO standalone_idea_tags VALUES(42,'相同名称');""")
        apply_schema(conn, schema)
        conn.execute("INSERT INTO market_tag_definitions VALUES('old','原分类',0,1,'old','old')")
        legacy = ("https://example.test/old","old","bullish","old","old")
        conn.execute("INSERT INTO article_market_tags VALUES(?,?,?,?,?)", legacy)
        assert conn.execute("SELECT sort_order FROM standalone_idea_tags WHERE idea_id=42").fetchone() == (0,)
        conn.execute("INSERT INTO standalone_ideas(id,note,created_at,updated_at) VALUES(43,'保留','old','old')")
        conn.execute("INSERT INTO standalone_idea_tags VALUES(43,'相同名称',0)")
        apply_schema(conn, schema)
        conn.commit()
        conn.execute("PRAGMA foreign_keys=OFF")
        assert conn.execute("PRAGMA foreign_keys").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM standalone_idea_tags").fetchone() == (2,)
        assert [r[2] for r in conn.execute("PRAGMA index_info(idx_standalone_idea_tags_tag)")] == ["tag","idea_id"]
        conn.execute("DELETE FROM standalone_ideas WHERE id=42")
        assert conn.execute("SELECT * FROM standalone_idea_tags").fetchall() == [(43,"相同名称",0)]
        assert conn.execute("SELECT display_name FROM market_tag_definitions WHERE key='old'").fetchone() == ("原分类",)
        assert conn.execute("SELECT * FROM article_market_tags").fetchall() == [legacy]
