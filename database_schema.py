"""SQLite schema and migrations, independent of news input files."""
import sqlite3
from pathlib import Path
import topic_tracking
import task_notices
import news_versions
import x_accounts
from feed_sources import resolve_pending_feed_keys

def apply_schema(conn: sqlite3.Connection, schema_path: Path) -> None:
    conn.executescript(schema_path.read_text(encoding="utf-8"))
    conn.executescript(topic_tracking.SCHEMA)
    if "archived_at" not in {r[1] for r in conn.execute("PRAGMA table_info(event_topics)")}:
        conn.execute("ALTER TABLE event_topics ADD COLUMN archived_at TEXT")
    for table, additions in {
        "recommendation_learning_schedule": (("learning_interval_months", "INTEGER NOT NULL DEFAULT 2 CHECK(learning_interval_months IN (1,2,3))"),),
        "article_note_metadata": (("origin_item_id", "TEXT"),),
        "item_state": tuple((field, "TEXT") for field in ("read_source", "read_surface", "first_opened_at",
                            "read_later_joined_at", "read_later_completion", "last_withdrawn_at")),
        "item_feed_keys": (("source_key", "TEXT"),),
        "detail_jobs": (("next_attempt_at", "TEXT"), ("worker_pid", "INTEGER"), ("worker_start", "TEXT"),
                        ("claim_id", "TEXT"), ("auto_translate", "INTEGER NOT NULL DEFAULT 0")),
        "ai_jobs": (("worker_pid", "INTEGER"), ("worker_start", "TEXT"), ("claim_id", "TEXT")),
        "news_reminders": (("review_chain_id", "INTEGER DEFAULT NULL"),),
        "standalone_ideas": (("title", "TEXT NOT NULL DEFAULT ''"), ("request_id", "TEXT"), ("revision", "INTEGER NOT NULL DEFAULT 1")),
        "recommendation_pinned": (("pinned_revision", "INTEGER NOT NULL DEFAULT 0"),),
        "standalone_idea_tags": (("sort_order", "INTEGER NOT NULL DEFAULT 0"),),
        "item_classifications": (("provider", "TEXT NOT NULL DEFAULT 'jev'"), ("abandoned", "INTEGER NOT NULL DEFAULT 0")),
        "event_topics": (("horizontal_rule", "TEXT NOT NULL DEFAULT ''"), ("rules_revision", "INTEGER NOT NULL DEFAULT 1")),
        "topic_checks": (("rules_json", "TEXT NOT NULL DEFAULT '{}'"),),
        "topic_jobs": (("attempts", "INTEGER NOT NULL DEFAULT 0"), ("next_attempt_at", "REAL NOT NULL DEFAULT 0")),
    }.items():
        columns = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        for name, kind in additions:
            if name not in columns:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_news_reminders_review_chain_id ON news_reminders(review_chain_id)")
    conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_standalone_ideas_request ON standalone_ideas(request_id) WHERE request_id IS NOT NULL")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_classification_errors ON item_classifications(updated_at DESC,item_id)
        WHERE abandoned=0 AND (status='failed' OR last_error IS NOT NULL)""")
    conn.execute("UPDATE event_topics SET horizontal_rule=? WHERE horizontal_rule=''", (topic_tracking.DEFAULT_HORIZONTAL_RULE,))
    conn.execute("UPDATE event_topics SET timeline_mode='events' WHERE timeline_mode='monthly'")
    conn.execute("DROP INDEX IF EXISTS topic_month_key")
    conn.execute("""UPDATE OR IGNORE topic_jobs SET kind='milestone',status='pending',input_json='{}',config_json='{}',lease_token=NULL,
        lease_until=0,error='',attempts=0,next_attempt_at=0 WHERE kind='update' AND status IN ('pending','running','failed')
        AND EXISTS (SELECT 1 FROM event_topics t WHERE t.id=topic_jobs.topic_id AND t.status='ready'
            AND t.revision=topic_jobs.revision AND t.archived_at IS NULL)""")
    conn.execute("""UPDATE topic_jobs SET status='cancelled',lease_token=NULL,lease_until=0,error=''
        WHERE kind='update' AND status IN ('pending','running','failed')""")
    topic_tracking.seed_ingestions(conn)
    source_file_cols = {
        r[1]
        for r in conn.execute("PRAGMA table_info(source_files)").fetchall()
    }
    if "ingest_mode" not in source_file_cols:
        conn.execute("ALTER TABLE source_files ADD COLUMN ingest_mode TEXT")
    if "ingest_warning" not in source_file_cols:
        conn.execute("ALTER TABLE source_files ADD COLUMN ingest_warning TEXT")
    cols = {
        r[1]
        for r in conn.execute("PRAGMA table_info(item_state)").fetchall()
    }
    if "important_at" not in cols:
        conn.execute("ALTER TABLE item_state ADD COLUMN important_at TEXT")
    if "read_later_at" not in cols:
        conn.execute("ALTER TABLE item_state ADD COLUMN read_later_at TEXT")
    if "read_later_done_at" not in cols:
        conn.execute("ALTER TABLE item_state ADD COLUMN read_later_done_at TEXT")
    if "favorite_at" not in cols:
        conn.execute("ALTER TABLE item_state ADD COLUMN favorite_at TEXT")
        if "bookmarked" in cols:
            conn.execute("""UPDATE item_state SET favorite_at=COALESCE(
                updated_at,read_at,important_at,read_later_at,datetime('now','localtime'))
                WHERE bookmarked=1""")
    # Install after legacy columns have been migrated, including on old databases.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_state_favorites ON item_state(item_id) WHERE favorite_at IS NOT NULL")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_state_important ON item_state(item_id) WHERE important_at IS NOT NULL")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_state_read_later ON item_state(item_id)
                    WHERE read_later_at IS NOT NULL OR read_later_done_at IS NOT NULL""")
    for field in ("read_at", "important_at", "favorite_at", "read_later_at", "read_later_done_at",
                  "read_later_joined_at", "first_opened_at", "last_withdrawn_at"):
        conn.execute(f"CREATE INDEX IF NOT EXISTS idx_learning_{field} ON item_state({field}) WHERE {field} IS NOT NULL")
    tracked_topic_cols = {
        r[1]
        for r in conn.execute("PRAGMA table_info(tracked_topics)").fetchall()
    }
    if "rules_json" not in tracked_topic_cols:
        conn.execute("ALTER TABLE tracked_topics ADD COLUMN rules_json TEXT NOT NULL DEFAULT ''")
    news_versions.install_schema(conn)
    if not conn.execute("SELECT 1 FROM news_version_migrations WHERE name='exclusive_read_later'").fetchone():
        conn.execute("""UPDATE item_state SET read_later_done_at=NULL
                        WHERE read_later_at IS NOT NULL AND read_later_done_at IS NOT NULL""")
        conn.execute("INSERT INTO news_version_migrations VALUES ('exclusive_read_later')")
    x_accounts.initialize(conn)
    if not conn.execute("SELECT 1 FROM news_version_migrations WHERE name='feed_keys_v1'").fetchone():
        conn.execute("INSERT OR IGNORE INTO item_feed_keys(item_id) SELECT id FROM items WHERE id IS NOT NULL")
        conn.execute("INSERT OR IGNORE INTO news_version_migrations VALUES ('feed_keys_v1')")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_feed_keys_source_key ON item_feed_keys(source_key)")
    resolve_pending_feed_keys(conn)
    if conn.execute("SELECT queue_initialized FROM recommendation_calibration WHERE singleton=1").fetchone()[0] < 2:
        conn.execute("DELETE FROM recommendation_due")
        conn.execute("""INSERT INTO recommendation_due SELECT r.item_id,r.rule_version,i.published_at,
            CASE r.status WHEN 'running' THEN r.lease_until ELSE r.next_attempt_at END,r.status='running'
            FROM item_recommendations r JOIN items i ON i.id=r.item_id AND i.title=r.title
            WHERE r.status IN ('pending','running') AND TRIM(i.title)<>''
            AND NOT EXISTS (SELECT 1 FROM item_feed_keys k WHERE k.item_id=i.id AND k.is_video=1)
            AND NOT EXISTS (SELECT 1 FROM item_state s WHERE s.item_id=i.id AND s.read_at IS NOT NULL)""")
        conn.execute("UPDATE recommendation_calibration SET queue_initialized=2 WHERE singleton=1")
    # Preserve the queue users saw before cache preparation became independent.
    # Run once, before automatic prefetch can create any new cached articles.
    if not conn.execute("SELECT 1 FROM news_version_migrations WHERE name='explicit_read_later'").fetchone():
        conn.execute("""INSERT INTO item_state(item_id,read_later_at,updated_at)
            SELECT ad.item_id,COALESCE(ad.fetched_at,ad.updated_at,datetime('now')),
                COALESCE(ad.updated_at,ad.fetched_at,datetime('now')) FROM news_item_details ad
            LEFT JOIN item_state st ON st.item_id=ad.item_id
            WHERE st.read_later_at IS NULL AND st.read_later_done_at IS NULL
            ON CONFLICT(item_id) DO UPDATE SET read_later_at=excluded.read_later_at""")
        conn.execute("INSERT INTO news_version_migrations VALUES ('explicit_read_later')")
    task_notices.install(conn, ("classification", "topic", "matching", "recommendation_learning"))
    conn.commit()
