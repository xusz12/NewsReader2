"""Durable native collection: source acquisition and translation are independent.

Only publication writes items. No Markdown, daily sidecar or agent scheduling.
"""
from collections import Counter
from contextlib import closing, contextmanager
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from email.utils import parsedate_to_datetime
import hashlib
import json
import logging
from pathlib import Path
import re
import sqlite3
import threading
import time
import uuid

import collection_sources as adapters
import collection_translation
from feed_sources import feed_item_keys, is_bloomberg_video_url
import news_classification
import news_recommendations
import periodic_reports
from report_schedule import TZ
from source_deletion import item_fingerprint
import topic_tracking
import news_versions
import x_accounts
from news_identity import canonical_url, identity_key

ROOT = Path(__file__).resolve().parent
from collection_schedule import normalize_schedule
LEASE_SECONDS = 180
ITEM_RETRY_DELAYS = (60, 300)
TRANSLATION_DUE = """status='pending' OR (status='retry_wait' AND retry_at<=:clock)
                     OR (status='running' AND lease_until<=:clock)"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS collection_meta (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), database_token TEXT NOT NULL,
 activated_at TEXT NOT NULL, checked_at TEXT NOT NULL, schedule_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS collection_alert_views (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), keys_json TEXT NOT NULL, classification_key TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS collection_runs (
 id TEXT PRIMARY KEY, slot TEXT UNIQUE, trigger TEXT NOT NULL, status TEXT NOT NULL,
 created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, lease TEXT, lease_until REAL DEFAULT 0,
 publication_status TEXT NOT NULL DEFAULT 'pending', publication_error TEXT NOT NULL DEFAULT '', published_at TEXT,
 publication_failures INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS collection_run_sources (
 run_id TEXT NOT NULL, source_id TEXT NOT NULL, config_json TEXT NOT NULL, status TEXT NOT NULL,
 count INTEGER DEFAULT 0, added INTEGER DEFAULT 0, error TEXT DEFAULT '', started_at TEXT, finished_at TEXT,
 duplicate_count INTEGER, filtered_count INTEGER, ingested_count INTEGER NOT NULL DEFAULT 0, ingested_at TEXT,
 PRIMARY KEY(run_id,source_id));
CREATE TABLE IF NOT EXISTS collection_source_cooldowns (source_id TEXT PRIMARY KEY, until REAL NOT NULL);
CREATE TABLE IF NOT EXISTS news_identities (
 identity_key TEXT PRIMARY KEY, item_id TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_news_identity_item ON news_identities(item_id);
CREATE TABLE IF NOT EXISTS collection_items (
 item_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, raw_json TEXT NOT NULL,
 translation_json TEXT, status TEXT NOT NULL, error TEXT DEFAULT '', attempts INTEGER DEFAULT 0,
 collected_at TEXT NOT NULL, published_at TEXT NOT NULL, ingested_at TEXT,
 lease TEXT, lease_until REAL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0,
 retry_at REAL NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_collection_items_status ON collection_items(status,collected_at);
CREATE INDEX IF NOT EXISTS idx_collection_items_run ON collection_items(run_id,status);
CREATE TRIGGER IF NOT EXISTS items_record_ingestion AFTER INSERT ON items BEGIN
 INSERT OR IGNORE INTO topic_ingestions(item_id) VALUES (NEW.id);
END;
CREATE TABLE IF NOT EXISTS news_read_previews (
 id TEXT PRIMARY KEY, item_ids TEXT NOT NULL, created_at REAL NOT NULL);
"""


def now():
    return datetime.now(TZ)


def stamp(value=None):
    return (value or now()).astimezone(TZ).isoformat(timespec="microseconds")


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def published_time(value):
    text = str(value or "").strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        try:
            parsed = parsedate_to_datetime(text)
        except (ValueError, TypeError, OverflowError):
            return ""  # Unknown is not the collection date.
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=TZ)
    return parsed.astimezone(TZ).strftime("%Y-%m-%d %H:%M:%S")


def initialize(conn):
    conn.executescript(SCHEMA)
    conn.execute("BEGIN IMMEDIATE")
    x_accounts.initialize(conn)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(collection_runs)")}
    for name, definition in (("publication_status", "TEXT NOT NULL DEFAULT 'pending'"),
                             ("publication_error", "TEXT NOT NULL DEFAULT ''"), ("published_at", "TEXT"),
                             ("publication_failures", "INTEGER NOT NULL DEFAULT 0")):
        if name not in columns:
            conn.execute(f"ALTER TABLE collection_runs ADD COLUMN {name} {definition}")
    if "publication_status" not in columns:
        conn.execute("""UPDATE collection_runs SET publication_status='done', published_at=COALESCE(
            (SELECT MAX(ingested_at) FROM collection_items WHERE run_id=collection_runs.id), finished_at)
            WHERE status IN ('done','partial','failed') AND NOT EXISTS (
              SELECT 1 FROM collection_items WHERE run_id=collection_runs.id AND status NOT IN ('done','deleted','duplicate','abandoned'))""")
    source_columns = {row[1] for row in conn.execute("PRAGMA table_info(collection_run_sources)")}
    for name, definition in (("duplicate_count", "INTEGER"), ("filtered_count", "INTEGER"),
                             ("ingested_count", "INTEGER NOT NULL DEFAULT 0"), ("ingested_at", "TEXT")):
        if name not in source_columns:
            conn.execute(f"ALTER TABLE collection_run_sources ADD COLUMN {name} {definition}")
    if "ingested_count" not in source_columns:
        conn.execute("""UPDATE collection_run_sources SET (ingested_count,ingested_at)=(
            SELECT COUNT(*),MAX(i.ingested_at) FROM collection_items i
            WHERE i.run_id=collection_run_sources.run_id AND i.source_id=collection_run_sources.source_id
              AND i.ingested_at IS NOT NULL)""")
    # Old count - added also included filtered and invalid items. Only zero is
    # recoverable with certainty; never invent historical duplicate counts.
    if "duplicate_count" not in source_columns:
        conn.execute("""UPDATE collection_run_sources SET duplicate_count=0,filtered_count=0
            WHERE status IN ('done','failed') AND count=added""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_collection_sources_started ON collection_run_sources(started_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_collection_sources_ingested ON collection_run_sources(ingested_at)")
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collection_ingestion_days'").fetchone():
        conn.execute("""CREATE TABLE collection_ingestion_days (
            day TEXT NOT NULL, run_id TEXT NOT NULL, source_id TEXT NOT NULL, count INTEGER NOT NULL,
            ingested_at TEXT NOT NULL, PRIMARY KEY(day,run_id,source_id))""")
        if "ingested_count" in source_columns:
            conn.execute("""INSERT INTO collection_ingestion_days
                SELECT substr(ingested_at,1,10),run_id,source_id,ingested_count,ingested_at
                FROM collection_run_sources WHERE ingested_count>0 AND ingested_at IS NOT NULL""")
        else:
            conn.execute("""INSERT INTO collection_ingestion_days
                SELECT substr(ingested_at,1,10),run_id,source_id,COUNT(*),MAX(ingested_at)
                FROM collection_items WHERE ingested_at IS NOT NULL GROUP BY 1,run_id,source_id""")
    item_columns = {row[1] for row in conn.execute("PRAGMA table_info(collection_items)")}
    if "failure_count" not in item_columns:
        conn.execute("ALTER TABLE collection_items ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0")
        conn.execute("ALTER TABLE collection_items ADD COLUMN retry_at REAL NOT NULL DEFAULT 0")
        conn.execute("""UPDATE collection_items SET failure_count=MAX(1,COALESCE(attempts,0)),
            status=CASE WHEN COALESCE(attempts,0)<=? THEN 'retry_wait' ELSE 'failed' END WHERE status='failed'""",
            (len(ITEM_RETRY_DELAYS),))
    topic_tracking.seed_ingestions(conn)
    first = conn.execute("SELECT 1 FROM collection_meta").fetchone() is None
    if first:
        # Preserve all existing IDs and state; one canonical identity may have
        # multiple historical date-based IDs. Do not merge or delete that history.
        for row in conn.execute("SELECT id,url FROM items ORDER BY created_at,id").fetchall():
            try:
                url = canonical_url(row[1])
            except (ValueError, TypeError):
                continue
            conn.execute("INSERT OR IGNORE INTO news_identities VALUES (?,?,0)", (hashlib.sha256(url.encode()).hexdigest(),row[0]))
        ts = stamp()
        conn.execute("INSERT INTO collection_meta VALUES (1,?,?,?,?)", (uuid.uuid4().hex,ts,ts,""))
    news_versions.retire_duplicate_jobs(conn)
    conn.commit()


def batch_boundary(conn):
    return conn.execute("SELECT COALESCE(MAX(seq),0) FROM topic_ingestions").fetchone()[0]


def batch_clause(value, *, newer=False, item_lookup=False):
    try:
        number = int(value)
        if not 0 <= number <= 9223372036854775807 or str(number) != str(value):
            raise ValueError()
    except (ValueError, TypeError):
        raise ValueError("invalid_news_batch") from None
    comparison = '>' if newer else '<='
    if item_lookup:
        # Saved collections start with their sparse state index, then check
        # each ID's horizon instead of building a list of the whole library.
        return f" AND EXISTS (SELECT 1 FROM topic_ingestions ti WHERE ti.item_id=items.id AND ti.seq {comparison} ?)", [number]
    return f" AND items.id IN (SELECT item_id FROM topic_ingestions WHERE seq {comparison} ?)", [number]


def acquire_source(source):
    def attempt(command):
        return adapters.execute_command_once(section=source["section"], command=command,
            timeout_seconds=source.get("command_timeout_seconds") or 300,
            min_valid_items=source.get("min_valid_items", 1), treat_empty_as_failure=source.get("treat_empty_as_failure", False),
            translation_policy=source["translation_policy"], output_timezone="Asia/Shanghai",
            source_type=source["source_type"], source_handle=source.get("source_handle", ""), source_name=source["source_name"])
    result = attempt(source["command"])
    if not result["ok"] and source.get("retry_once"):
        delay = adapters.retry_delay(result)
        if delay is not None:
            _, ready = adapters.wait_for_retry(delay, result.get("retry_at"))
            if ready:
                result = attempt(source["command"])
    return result


def source_error(result):
    # Never persist raw CLI output, browser cookies, headers or stack traces.
    code = str(result.get("error_code") or "COLLECTION_FAILED")
    return code if re.fullmatch(r"[A-Z0-9_]{1,80}", code) else "COLLECTION_FAILED"


def item_raw(job):
    try:
        raw = json.loads(job["raw_json"])
    except (TypeError, ValueError):
        raise ValueError("collection_invalid_item") from None
    if not isinstance(raw, dict) or not all(isinstance(raw.get(key), str)
            for key in ("title", "url", "source", "source_name", "source_type")):
        raise ValueError("collection_invalid_item")
    return raw


def record_item_failure(conn, job, exc, *, lease, discard_translation):
    code = str(exc)
    allowed = r"HTTP_\d{3}|TIMEOUT|" + collection_translation.ERROR_CODE_PATTERN
    if len(code) > 500 or not re.fullmatch(rf"(?:collection_invalid_item|{allowed})"
                        rf"(?: \| [a-z0-9_-]+: (?:REQUEST_FAILED|{allowed}))*", code):
        code = "collection_invalid_item" if not discard_translation else "translation_failed"
    failures = job["failure_count"] + 1
    retry_at = time.time() + ITEM_RETRY_DELAYS[failures-1] if failures <= len(ITEM_RETRY_DELAYS) else 0
    conn.execute("""UPDATE collection_items SET status=?,error=?,failure_count=?,retry_at=?,lease=NULL,lease_until=0,
        translation_json=CASE WHEN ? THEN NULL ELSE translation_json END
        WHERE item_id=? AND lease IS ? AND status IN ('running','ready')""",
        ("retry_wait" if retry_at else "failed",code,failures,retry_at,discard_translation,job["item_id"],lease))


def translation_notice_item(row):
    try:
        raw = json.loads(row["raw_json"])
    except (TypeError, ValueError):
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    title, url = raw.get("title"), raw.get("url")
    error = row["error"] or "translation_failed"
    return {"item_id": row["item_id"], "title": title if isinstance(title, str) and title else "无标题新闻",
            "url": periodic_reports.safe_url(url.strip()) if isinstance(url, str) else "",
            "reason": collection_translation.failure_reason(error, raw), "error": error,
            "status": row["status"], "attempts": row["attempts"],
            "retry_at": stamp(datetime.fromtimestamp(row["retry_at"], TZ)) if row["retry_at"] else None}


def collection_heatmap(conn, day, today):
    days_ago = max(0, (today - date.fromisoformat(day)).days)
    last = today - timedelta(days=days_ago // 365 * 365)
    first = date.fromordinal(max(date.min.toordinal(), last.toordinal() - 364))
    counts = dict(conn.execute("""
        SELECT day, SUM(errors) FROM (
            SELECT substr(started_at, 1, 10) AS day, status = 'failed' AS errors
            FROM collection_run_sources WHERE started_at >= :start AND started_at < :end
            UNION ALL
            SELECT substr(r.created_at, 1, 10), s.status = 'failed'
            FROM collection_run_sources s JOIN collection_runs r ON r.id = s.run_id
            WHERE s.started_at IS NULL AND r.created_at >= :start AND r.created_at < :end
            UNION ALL
            SELECT day, 0 FROM collection_ingestion_days WHERE day >= :start AND day < :end
        ) GROUP BY day
    """, {"start": first.isoformat(), "end": f"{last.isoformat()}T24:00:00"}))
    return {"start": first.isoformat(), "end": last.isoformat(), "errors_by_day": counts}


def unresolved_sources(conn):
    return conn.execute("""
        SELECT run_id,source_id FROM collection_run_sources WHERE status='failed' AND rowid IN (
            SELECT MAX(rowid) FROM collection_run_sources WHERE status IN ('done','failed') GROUP BY source_id)""").fetchall()


def collection_alert_summary(conn, today, *, details=False, viewed=None):
    stored = conn.execute("""SELECT m.database_token,v.keys_json,v.classification_key FROM collection_meta m
        LEFT JOIN collection_alert_views v USING(singleton) WHERE m.singleton=1""").fetchone()
    token, keys_json, classification = stored
    seen = set(json.loads(keys_json)) if keys_json else set()
    classification = classification or ""
    sources = {f"source:{run}:{source}" for run, source in unresolved_sources(conn)}
    notices = {}
    for run, source, item, attempt in conn.execute("""
            SELECT run_id,source_id,item_id,attempts-(status='running') FROM collection_items
            WHERE status IN ('failed','retry_wait') OR (status='running' AND failure_count>0)"""):
        notices.setdefault((run, source), set()).add(f"translation:{run}:{item}:{attempt}")
    for run, failures in conn.execute("SELECT id,publication_failures FROM collection_runs WHERE publication_status='failed'"):
        notices[(run, "")] = {f"publication:{run}:{failures}"}
    last = conn.execute("SELECT id,status FROM collection_runs ORDER BY created_at DESC,rowid DESC LIMIT 1").fetchone()
    failed_run = last[0] if last and last[1] in ("partial", "failed") else None
    active = sources.union(*notices.values())
    if failed_run:
        active.add(f"run:{failed_run}")
    if viewed is not None:
        if viewed["database_token"] != token:
            raise ValueError("collection_database_changed")
        seen = active.intersection(seen.union(viewed["keys"]))
        if viewed.get("classification") and classification == viewed.get("previous_classification", ""):
            classification = viewed["classification"]
        conn.execute("INSERT OR REPLACE INTO collection_alert_views VALUES (1,?,?)", (encoded(sorted(seen)), classification))
    today_has_errors = bool(conn.execute("""SELECT 1 FROM collection_run_sources WHERE status='failed'
        AND started_at>=:day AND started_at<:end UNION ALL
        SELECT 1 FROM collection_run_sources s JOIN collection_runs r ON r.id=s.run_id WHERE s.status='failed'
        AND s.started_at IS NULL AND r.created_at>=:day AND r.created_at<:end LIMIT 1""",
        {"day": today, "end": f"{today}T24:00:00"}).fetchone())
    view = {"unseen_sources": len(sources - seen), "unseen_notices": sum(bool(keys - seen) for keys in notices.values()),
            "seen_run": failed_run if f"run:{failed_run}" in seen else None, "classification": classification}
    if details:
        view["receipt"] = {"database_token": token, "keys": sorted(active - seen)}
    return {"unresolved_count": len(sources), "notice_count": len(notices), "today_has_errors": today_has_errors, "alert_view": view}


class Service:
    def __init__(self, connect, settings, collector=acquire_source, translator=collection_translation.translate, sources=None, enqueue_detail=None):
        self.connect, self.settings = connect, settings
        self.collector, self.translator = collector, translator
        self.fixed_sources = sources if sources is not None else [s for s in adapters.load_config(ROOT / "collection/sources.json") if s["source_type"] != "twitter"]
        self.dynamic_accounts = sources is None
        self.enqueue_detail = enqueue_detail
        self.stopped = threading.Event()
        self.wake = threading.Event()
        self.lock = threading.Lock()
        self.threads = []
        self.schedule_error = ""
        self.last_check = None
        self.calendar_wait_since = None

    def sources_for(self, conn):
        return self.fixed_sources + (x_accounts.sources(conn) if self.dynamic_accounts else [])

    @property
    def sources(self):
        with closing(self.connect()) as conn:
            return self.sources_for(conn)

    @sources.setter
    def sources(self, value):
        self.fixed_sources, self.dynamic_accounts = value, False

    def start(self):
        with self.lock:
            if any(t.is_alive() for t in self.threads):
                return
            self.stopped.clear()
            self.threads = [threading.Thread(target=self.loop, args=(action,), daemon=True, name=name)
                            for name, action in (("news-collection-schedule", self.schedule_once),
                                                 ("news-collection", self.collect_once))]
            self.threads.append(threading.Thread(target=self.translation_loop, daemon=True,
                                                name="news-collection-translation"))
            for thread in self.threads:
                thread.start()

    def stop(self):
        with self.lock:
            self.stopped.set()
            self.wake.set()

    def wait_for_work(self, timeout):
        self.wake.wait(timeout)
        with self.lock:
            if not self.stopped.is_set():
                self.wake.clear()

    def loop(self, action):
        while not self.stopped.is_set():
            try:
                worked = action()
            except Exception:
                logging.getLogger(__name__).exception("Collection worker failed")
                worked = False
            if not worked:
                self.wait_for_work(5)

    def translation_loop(self):
        # Only in-flight calls occupy pool slots; a settings change affects the
        # next claim, while already running requests are allowed to finish.
        active = set()
        with ThreadPoolExecutor(max_workers=32, thread_name_prefix="news-translation") as pool:
            while not self.stopped.is_set():
                try:
                    completed = {future for future in active if future.done()}
                    active -= completed
                    for future in completed:
                        future.result()
                    self.publish_once()
                    limit = normalize_schedule(self.settings().get("collection", {}))["translation_concurrency"]
                    with closing(self.connect()) as conn:
                        available = conn.execute(f"SELECT COUNT(*) FROM collection_items WHERE {TRANSLATION_DUE}",
                                                 {"clock": time.time()}).fetchone()[0]
                    for _ in range(min(available, max(0, limit-len(active)))):
                        future = pool.submit(self.translate_once)
                        future.add_done_callback(lambda _: self.wake.set())
                        active.add(future)
                except Exception:
                    logging.getLogger(__name__).exception("Collection translation coordinator failed")
                self.wait_for_work(1)

    @contextmanager
    def heartbeat(self, table, key, ident, lease):
        finished = threading.Event()
        def renew():
            while not finished.wait(30):
                try:
                    with closing(self.connect()) as conn, conn:
                        conn.execute(f"UPDATE {table} SET lease_until=? WHERE {key}=? AND lease=? AND status='running'",
                                     (time.time()+LEASE_SECONDS,ident,lease))
                except Exception:
                    logging.getLogger(__name__).warning("Collection lease renewal failed")
        thread = threading.Thread(target=renew, daemon=True)
        thread.start()
        try:
            yield
        finally:
            finished.set()
            thread.join(timeout=1)

    def enqueue(self, conn, *, trigger="manual", slot=None):
        existing = conn.execute("SELECT id FROM collection_runs WHERE status IN ('pending','running') ORDER BY created_at LIMIT 1").fetchone()
        if existing:
            return existing[0]
        ident = uuid.uuid4().hex
        if not conn.execute("INSERT OR IGNORE INTO collection_runs(id,slot,trigger,status,created_at) VALUES (?,?,?,'pending',?)",
                            (ident,slot,trigger,stamp())).rowcount:
            return conn.execute("SELECT id FROM collection_runs WHERE slot=?", (slot,)).fetchone()[0]
        conn.executemany("INSERT INTO collection_run_sources(run_id,source_id,config_json,status,duplicate_count,filtered_count) VALUES (?,?,?,'pending',0,0)",
                         [(ident, s["section"], encoded(s)) for s in self.sources_for(conn)])
        return ident

    def request(self):
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            ident = self.enqueue(conn)
        self.wake.set()
        return ident

    def times(self, day, config, calendar=None):
        values = set(config["daily"])
        try:
            trading = periodic_reports.trading_day(day, periodic_reports.calendar_data() if calendar is None else calendar)
        except (OSError, ValueError, KeyError, TypeError):
            trading = None
        if trading is None:
            self.schedule_error = "collection_calendar_unavailable"
        if trading:
            values.update(config["trading"])
        return [datetime.fromisoformat(f"{day.isoformat()}T{value}").replace(tzinfo=TZ) for value in sorted(values)]

    def schedule_once(self, at=None):
        at = (at or now()).astimezone(TZ)
        config = normalize_schedule(self.settings().get("collection", {}))
        # Changing only translation throughput must not reset schedule catch-up.
        schedule = {key: config[key] for key in ("enabled", "daily", "trading")}
        self.schedule_error = ""
        try:
            calendar = periodic_reports.calendar_data()
        except (OSError, ValueError, KeyError, TypeError):
            calendar = {}
        missing = str(at.year) not in calendar
        if missing:
            self.schedule_error = "collection_calendar_unavailable"
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            meta = conn.execute("SELECT * FROM collection_meta").fetchone()
            previous = datetime.fromisoformat(meta["checked_at"])
            previous_config = json.loads(meta["schedule_json"] or "{}")
            changed = any(previous_config.get(key) != value for key, value in schedule.items())
            if changed or not config["enabled"]:
                self.calendar_wait_since = None
            if config["enabled"] and not changed and at > previous:
                if missing and self.calendar_wait_since is None:
                    self.calendar_wait_since = previous
                if not missing and self.calendar_wait_since is not None:
                    previous = min(previous, self.calendar_wait_since)
                due = [slot for day in (at.date()-timedelta(days=1), at.date()) for slot in self.times(day, config, calendar)
                       if previous < slot <= at]
                if due:
                    self.enqueue(conn, trigger="catchup" if (at-previous).total_seconds()>90 else "scheduled", slot=stamp(max(due)))
            conn.execute("UPDATE collection_meta SET checked_at=?,schedule_json=? WHERE singleton=1",
                         (stamp(max(at,previous)),encoded(schedule)))
        if not missing:
            self.calendar_wait_since = None
        self.last_check = stamp(at)
        return False

    def stage(self, conn, run_id, source, raw):
        """Return the observed disposition without conflating filtering and deduplication."""
        if not str(raw.get("title") or "").strip() or is_bloomberg_video_url(raw.get("url")):
            return "filtered"
        ident = identity_key(raw["url"])
        if conn.execute("SELECT 1 FROM news_identities WHERE identity_key=?", (ident,)).fetchone():
            return "duplicate"
        published = published_time(raw.get("time"))
        # Honour legacy deletion fingerprints without changing any historical ID.
        legacy = hashlib.sha256(f"{published[:10]}|{raw['url']}".encode()).hexdigest()
        deleted = bool(conn.execute("SELECT 1 FROM deleted_news_items WHERE fingerprint IN (?,?)",
                                    (item_fingerprint(legacy), item_fingerprint(ident))).fetchone())
        conn.execute("INSERT INTO news_identities VALUES (?,?,?)", (ident,ident,int(deleted)))
        if deleted:
            return "duplicate"
        raw = {**raw, "source": source["display_name"], "source_type": source["source_type"],
               "source_name": source["source_name"], "translation_policy": source["translation_policy"]}
        if source["source_type"] == "twitter":
            raw.update(source_handle=source.get("source_handle", ""),
                       auto_fulltext=source.get("auto_fulltext", False), auto_translate=source.get("auto_translate", False))
        conn.execute("""INSERT INTO collection_items(item_id,run_id,source_id,raw_json,status,collected_at,published_at)
                        VALUES (?,?,?,?,'pending',?,?)""", (ident,run_id,source["section"],encoded(raw),stamp(),published))
        return "added"

    def collect_once(self):
        lease = uuid.uuid4().hex
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM collection_runs WHERE status='running' AND lease_until>?", (time.time(),)).fetchone():
                return False
            row = conn.execute("SELECT * FROM collection_runs WHERE status='pending' OR (status='running' AND lease_until<=?) ORDER BY created_at LIMIT 1", (time.time(),)).fetchone()
            if not row:
                return False
            ident = row["id"]
            conn.execute("UPDATE collection_runs SET status='running',started_at=COALESCE(started_at,?),lease=?,lease_until=? WHERE id=?",
                         (stamp(),lease,time.time()+LEASE_SECONDS,ident))
            sources = conn.execute("SELECT * FROM collection_run_sources WHERE run_id=? AND status IN ('pending','running') ORDER BY rowid", (ident,)).fetchall()
        with self.heartbeat("collection_runs", "id", ident, lease):
            for source_row in sources:
                if self.stopped.is_set():
                    break
                source = json.loads(source_row["config_json"])
                with closing(self.connect()) as conn, conn:
                    cooldown = conn.execute("SELECT until FROM collection_source_cooldowns WHERE source_id=?", (source["section"],)).fetchone()
                    if not conn.execute("UPDATE collection_run_sources SET status='running',started_at=? WHERE run_id=? AND source_id=? AND status IN ('pending','running')", (stamp(),ident,source["section"])).rowcount:
                        continue
                try:
                    result = ({"ok":False,"error_code":"RETRY_AFTER","retry_at":datetime.fromtimestamp(cooldown[0],TZ).isoformat(),"items":[]}
                              if cooldown and cooldown[0]>time.time() else self.collector(source))
                except Exception:
                    result = {"ok":False,"error_code":"COLLECTION_FAILED","items":[]}
                with closing(self.connect()) as conn, conn:
                    conn.execute("BEGIN IMMEDIATE")
                    if not conn.execute("SELECT 1 FROM collection_runs WHERE id=? AND lease=? AND status='running'", (ident,lease)).fetchone():
                        return True
                    if not conn.execute("SELECT 1 FROM collection_run_sources WHERE run_id=? AND source_id=? AND status='running'", (ident,source["section"])).fetchone():
                        continue
                    added = duplicates = filtered = 0
                    if result["ok"]:
                        for raw in result.get("items", []):
                            try:
                                disposition = self.stage(conn,ident,source,raw)
                                added += disposition == "added"
                                duplicates += disposition == "duplicate"
                                filtered += disposition == "filtered"
                            except (ValueError, KeyError, TypeError):
                                result = {**result, "ok":False, "error_code":"INVALID_ITEM"}
                    retry_at = adapters.parse_retry_at(result.get("retry_at"))
                    if retry_at:
                        conn.execute("INSERT OR REPLACE INTO collection_source_cooldowns VALUES (?,?)", (source["section"],retry_at))
                    conn.execute("UPDATE collection_run_sources SET status=?,count=?,added=?,duplicate_count=?,filtered_count=?,error=?,finished_at=? WHERE run_id=? AND source_id=?",
                                 ("done" if result["ok"] else "failed",len(result.get("items",[])),added,duplicates,filtered,
                                  "" if result["ok"] else source_error(result),stamp(),ident,source["section"]))
                self.wake.set()
            with closing(self.connect()) as conn, conn:
                conn.execute("BEGIN IMMEDIATE")
                states = [r[0] for r in conn.execute("SELECT status FROM collection_run_sources WHERE run_id=?", (ident,))]
                status = "pending" if any(s in {"pending","running"} for s in states) else (
                    "done" if all(s=="done" for s in states) else "failed" if all(s=="failed" for s in states) else "partial")
                conn.execute("UPDATE collection_runs SET status=?,finished_at=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?",
                             (status,None if status=="pending" else stamp(),ident,lease))
        self.wake.set()
        return True

    def publish(self, conn, job, translation, ts):
        raw = json.loads(job["raw_json"])
        ident = job["item_id"]
        if conn.execute("SELECT 1 FROM news_identities WHERE identity_key=? AND deleted=1",
                        (identity_key(raw["url"]),)).fetchone() or conn.execute(
                "SELECT 1 FROM deleted_news_items WHERE fingerprint=?", (item_fingerprint(ident),)).fetchone():
            conn.execute("UPDATE collection_items SET status='deleted',lease=NULL,lease_until=0 WHERE item_id=?", (ident,))
            return 0
        if news_versions.skip_duplicate_job(conn, job):
            return 0
        published = job["published_at"]
        quoted = "引用推文：" + translation["quoted_text"] if translation["quoted_text"] else ""
        summary = "\n\n".join(x for x in (translation["summary"], quoted) if x)
        inserted = conn.execute("""INSERT INTO items(id,source_file,item_order,published_at,date,time,source,source_type,
                      source_name,title,summary,url,created_at,updated_at) VALUES (?,'',0,?,?,?,?,?,?,?,?,?,?,?)
                      ON CONFLICT(id) DO NOTHING""",
                     (ident,published,published[:10],published[11:16],raw["source"],raw["source_type"],raw["source_name"],
                      translation["title"],summary,raw["url"],ts,ts)).rowcount
        conn.execute("UPDATE collection_items SET status='done',ingested_at=?,lease=NULL,lease_until=0 WHERE item_id=?", (ts,ident))
        if inserted:
            keys = feed_item_keys(raw["url"], raw["source_type"], raw["source"], raw["source_name"])
            conn.execute("UPDATE item_feed_keys SET is_video=?,source_subkey=?,source_key=? WHERE item_id=?", (*keys, ident))
            if raw.get("auto_fulltext") and self.enqueue_detail:
                self.enqueue_detail(conn, ident, raw["url"], raw["source"], auto_translate=bool(raw.get("auto_translate")))
            conn.execute("""UPDATE collection_run_sources SET ingested_count=ingested_count+?,ingested_at=?
                WHERE run_id=? AND source_id=?""", (inserted,ts,job["run_id"],job["source_id"]))
            conn.execute("""INSERT INTO collection_ingestion_days(day,run_id,source_id,count,ingested_at) VALUES (?,?,?,1,?)
                ON CONFLICT(day,run_id,source_id) DO UPDATE SET count=count+1,ingested_at=excluded.ingested_at""",
                (ts[:10],job["run_id"],job["source_id"],ts))
        return inserted

    def publish_ready_item(self, conn, job, ts):
        conn.execute("SAVEPOINT publish_item")
        translation = None
        try:
            translation = collection_translation.validate(json.loads(job["translation_json"]), item_raw(job))
            inserted = self.publish(conn, job, translation, ts)
        except (ValueError, TypeError, KeyError, sqlite3.IntegrityError, sqlite3.DataError) as exc:
            conn.execute("ROLLBACK TO publish_item")
            record_item_failure(conn, job, exc, lease=job["lease"], discard_translation=translation is None)
            inserted = 0
        conn.execute("RELEASE publish_item")
        return inserted

    def publish_once(self):
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            run = conn.execute("""SELECT r.id FROM collection_runs r
                WHERE r.status IN ('done','partial','failed') AND r.publication_status='pending'
                AND (EXISTS (SELECT 1 FROM collection_items WHERE run_id=r.id AND status='ready')
                     OR NOT EXISTS (SELECT 1 FROM collection_items WHERE run_id=r.id AND status IN ('pending','running','retry_wait')))
                ORDER BY r.created_at,r.id LIMIT 1""").fetchone()
            if not run:
                return False
            ident, ts = run[0], stamp()
            conn.execute("SAVEPOINT publish_ready")
            try:
                jobs = conn.execute("SELECT * FROM collection_items WHERE run_id=? AND status='ready' ORDER BY collected_at,rowid", (ident,)).fetchall()
                inserted = sum(self.publish_ready_item(conn, job, ts) for job in jobs)
                if inserted:
                    news_classification.enqueue(conn)
                    news_recommendations.enqueue(conn, [job["item_id"] for job in jobs])
                    topic_tracking.enqueue_checks(conn)
                outstanding = conn.execute("""SELECT 1 FROM collection_items WHERE run_id=?
                    AND status IN ('pending','running','retry_wait','ready') LIMIT 1""", (ident,)).fetchone()
                conn.execute("""UPDATE collection_runs SET publication_status=?,publication_error='',
                    published_at=COALESCE(?,published_at) WHERE id=?""",
                    ("pending" if outstanding else "done",ts if inserted else None,ident))
            except Exception:
                conn.execute("ROLLBACK TO publish_ready")
                logging.getLogger(__name__).exception("Collection publication failed")
                conn.execute("""UPDATE collection_runs SET publication_status='failed',publication_error='collection_publish_failed',
                    publication_failures=publication_failures+1
                    WHERE id=? AND publication_status='pending'""", (ident,))
            conn.execute("RELEASE publish_ready")
        return True

    def translate_once(self):
        lease = uuid.uuid4().hex
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if self.stopped.is_set():
                return False
            limit = normalize_schedule(self.settings().get("collection", {}))["translation_concurrency"]
            running = conn.execute("SELECT COUNT(*) FROM collection_items WHERE status='running' AND lease_until>?", (time.time(),)).fetchone()[0]
            if running >= limit:
                return False
            job = conn.execute(f"""SELECT * FROM collection_items WHERE {TRANSLATION_DUE}
                ORDER BY CASE status WHEN 'retry_wait' THEN julianday(retry_at,'unixepoch')
                    WHEN 'running' THEN julianday(lease_until,'unixepoch') ELSE julianday(collected_at) END,
                    collected_at,item_id LIMIT 1""", {"clock": time.time()}).fetchone()
            if not job:
                return False
            job = dict(job)
            conn.execute("UPDATE collection_items SET status='running',lease=?,lease_until=?,retry_at=0,attempts=attempts+1 WHERE item_id=?",
                         (lease,time.time()+LEASE_SECONDS,job["item_id"]))
        with self.heartbeat("collection_items", "item_id", job["item_id"], lease):
            try:
                raw = item_raw(job)
                translation = (json.loads(job["translation_json"]) if job["translation_json"]
                               else self.translator(raw,self.settings()))
                translation = collection_translation.validate(translation,raw)
            except Exception as exc:
                with closing(self.connect()) as conn, conn:
                    record_item_failure(conn, job, exc, lease=lease, discard_translation=True)
            else:
                with closing(self.connect()) as conn, conn:
                    conn.execute("""UPDATE collection_items SET translation_json=?,status='ready',lease=NULL,lease_until=0
                        WHERE item_id=? AND lease=? AND status='running'""", (encoded(translation),job["item_id"],lease))
        self.wake.set()
        return True

    def retry(self, *, run_id=None, source_id=None, stage=None, item_id=None):
        scoped = any(value is not None for value in (run_id, source_id, stage, item_id))
        if scoped and (not isinstance(run_id, str) or not run_id or not isinstance(stage, str) or stage not in {"translation", "publication"}
                       or (stage == "translation" and (not isinstance(source_id, str) or not source_id))
                       or (stage == "publication" and (source_id is not None or item_id is not None))
                       or (item_id is not None and (not isinstance(item_id, str) or not item_id))):
            raise ValueError("collection_retry_invalid")
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if scoped:
                target = (conn.execute("SELECT 1 FROM collection_run_sources WHERE run_id=? AND source_id=?", (run_id,source_id)).fetchone()
                          if stage == "translation" else conn.execute("SELECT 1 FROM collection_runs WHERE id=?", (run_id,)).fetchone())
                if not target:
                    raise ValueError("collection_retry_target_missing")
                if item_id is not None and not conn.execute("""SELECT 1 FROM collection_items
                        WHERE run_id=? AND source_id=? AND item_id=?""", (run_id,source_id,item_id)).fetchone():
                    raise ValueError("collection_retry_target_missing")
            count = 0
            if stage in (None, "translation"):
                scope, args = (" AND run_id=? AND source_id=?", (run_id,source_id)) if scoped else ("", ())
                if item_id is not None:
                    scope, args = scope + " AND item_id=?", (*args,item_id)
                selection = "status='failed'" + scope
                conn.execute(f"""UPDATE collection_runs SET publication_status='pending' WHERE publication_status='done'
                    AND id IN (SELECT run_id FROM collection_items WHERE {selection})""", args)
                count = conn.execute(f"""UPDATE collection_items SET status='pending',failure_count=0,retry_at=0
                    WHERE {selection}""", args).rowcount
            if stage in (None, "publication"):
                scope, args = (" AND id=?", (run_id,)) if scoped else ("", ())
                count += conn.execute("UPDATE collection_runs SET publication_status='pending',publication_error='' WHERE publication_status='failed'" + scope, args).rowcount
        self.wake.set()
        return count

    def status(self):
        config = normalize_schedule(self.settings().get("collection", {}))
        at = now()
        upcoming = [slot for delta in range(8) for slot in self.times(at.date()+timedelta(days=delta),config) if slot>at] if config["enabled"] else []
        with closing(self.connect()) as conn:
            meta = dict(conn.execute("SELECT * FROM collection_meta").fetchone())
            counts = dict(conn.execute("SELECT status,COUNT(*) FROM collection_items GROUP BY status"))
            run = conn.execute("SELECT * FROM collection_runs ORDER BY created_at DESC,rowid DESC LIMIT 1").fetchone()
            rows = conn.execute("SELECT * FROM collection_run_sources WHERE run_id=? ORDER BY rowid", (run["id"] if run else "",)).fetchall()
            unresolved = unresolved_sources(conn)
            boundary = batch_boundary(conn)
            publication_failed = conn.execute("SELECT COUNT(*) FROM collection_runs WHERE publication_status='failed'").fetchone()[0]
            awaiting_batches = conn.execute("""SELECT COUNT(*) FROM collection_runs r WHERE r.publication_status<>'done'
                AND EXISTS (SELECT 1 FROM collection_items i WHERE i.run_id=r.id AND i.status IN ('pending','running','ready','retry_wait'))""").fetchone()[0]
        return {"database_token":meta["database_token"],"schedule":config,
                "next_run_at":stamp(min(upcoming)) if upcoming else None,"schedule_error":self.schedule_error,
                "last_check":self.last_check,"running":bool(run and run["status"] in {"pending","running"}),
                "last_run":{k:run[k] for k in ("id","status","created_at","started_at","finished_at","publication_status","published_at")} if run else None,
                "counts":{s:counts.get(s,0) for s in ("pending","running","ready","retry_wait","failed","done")},
                "publication_failed":publication_failed,"awaiting_batches":awaiting_batches,
                "batch":boundary,"source_errors":len(unresolved),
                "sources":[{"id":s["section"],"label":s["display_name"],
                            **next(({k:r[k] for k in ("status","count","added","error")} for r in rows if r["source_id"]==s["section"]), {"status":"none"})} for s in self.sources]}

    def mark_errors_seen(self, viewed):
        today = now().date().isoformat()
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            return {"ok": True, "today": today, **collection_alert_summary(conn, today, viewed=viewed)}

    def abandon(self, target, *, unread_only=False):
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            token = conn.execute("SELECT database_token FROM collection_meta WHERE singleton=1").fetchone()[0]
            if target["database_token"] != token:
                raise ValueError("collection_database_changed")
            if target["stage"] == "classification":
                return news_classification.abandon_issue(conn, target["item_id"], target["updated_at"], unread_only)
            count = conn.execute("""UPDATE collection_items SET status='abandoned',lease=NULL,lease_until=0,retry_at=0
                WHERE item_id=:item_id AND run_id=:run_id AND source_id=:source_id AND attempts=:attempts
                AND (status IN ('failed','retry_wait') OR (status='running' AND failure_count>0))""", target).rowcount
            if count:
                conn.execute("""UPDATE collection_runs SET publication_status='done' WHERE id=:run_id
                    AND status IN ('done','partial','failed') AND publication_status='pending' AND NOT EXISTS (
                        SELECT 1 FROM collection_items WHERE run_id=:run_id AND status IN ('pending','running','retry_wait','ready'))""", target)
        if count:
            self.wake.set()
        return count

    def errors(self, day, *, details=True, classification_unread_only=None, classification_page=1):
        # Timestamps are persisted in Shanghai ISO format. A lexical day bound
        # also handles 9999-12-31 without overflowing datetime's supported range.
        end = f"{day}T24:00:00"
        with closing(self.connect()) as conn:
            conn.execute("BEGIN")
            today = now().date()
            payload = {"ok":True,"day":day,"today":today.isoformat(),
                       **collection_alert_summary(conn, today.isoformat(), details=details)}
            if not details:
                return payload
            if classification_unread_only is not None:
                payload.update(news_classification.issue_page(conn, classification_unread_only, classification_page))
            payload["heatmap"] = collection_heatmap(conn, day, today)
            active_notices = {}
            for failure in conn.execute("""SELECT i.run_id,i.source_id,i.item_id,i.status,i.error,i.attempts,i.retry_at,i.raw_json,
                       s.config_json,COALESCE(s.started_at,r.created_at) AS started_at
                FROM collection_items i JOIN collection_runs r ON r.id=i.run_id
                JOIN collection_run_sources s ON s.run_id=i.run_id AND s.source_id=i.source_id
                WHERE i.status IN ('failed','retry_wait') OR (i.status='running' AND i.failure_count>0)
                ORDER BY started_at DESC,i.run_id,i.source_id,i.collected_at,i.item_id"""):
                key = (failure["run_id"], failure["source_id"])
                record = active_notices.setdefault(key, {
                    "run_id":failure["run_id"], "source_id":failure["source_id"],
                    "label":json.loads(failure["config_json"]).get("display_name", failure["source_id"]),
                    "date":failure["started_at"][:10], "notices":[{"stage":"translation", "items":[]}]})
                notice = record["notices"][0]
                notice["items"].append(translation_notice_item(failure))
            for record in active_notices.values():
                notice = record["notices"][0]
                notice["count"] = len(notice["items"])
                codes = Counter(item["error"] for item in notice["items"])
                notice["error"] = "\n".join(f"{count} 条：{code}" for code, count in sorted(codes.items()))
            for failure in conn.execute("""SELECT id,COALESCE(started_at,created_at) AS started_at,publication_error
                FROM collection_runs WHERE publication_status='failed' ORDER BY started_at DESC,id"""):
                active_notices[(failure["id"], "")] = {"run_id":failure["id"], "source_id":"", "label":"新闻入库",
                    "date":failure["started_at"][:10],
                    "notices":[{"stage":"publication", "error":failure["publication_error"] or "collection_publish_failed"}]}
            payload["active_notices"] = list(active_notices.values())
            rows = conn.execute("""SELECT s.*,r.created_at,r.started_at AS run_started_at,
                       r.publication_status,r.publication_error,d.count AS day_count,d.ingested_at AS day_ingested_at,
                       r.publication_status='pending' AND EXISTS (SELECT 1 FROM collection_items i
                           WHERE i.run_id=s.run_id AND i.source_id=s.source_id
                           AND i.status IN ('pending','running','retry_wait','ready')) AS source_pending
                FROM collection_run_sources s JOIN collection_runs r ON r.id=s.run_id
                LEFT JOIN collection_ingestion_days d ON d.day=? AND d.run_id=s.run_id AND d.source_id=s.source_id
                WHERE (s.started_at>=? AND s.started_at<?)
                   OR (s.started_at IS NULL AND r.created_at>=? AND r.created_at<?)
                   OR d.day IS NOT NULL
                ORDER BY COALESCE(s.started_at,r.created_at) DESC,s.rowid DESC""", (day,day,end,day,end)).fetchall()
        records, failures = [], []
        latest = {}
        for r in rows:
            started = r["started_at"] or r["created_at"]
            collected_today = started[:10] == day
            label = json.loads(r["config_json"]).get("display_name", r["source_id"])
            notices = []
            if collected_today:
                failed = active_notices.get((r["run_id"],r["source_id"]))
                if failed:
                    notices.extend(failed["notices"])
                if r["publication_status"] == "failed":
                    notices.append({"stage":"publication","error":r["publication_error"] or "collection_publish_failed"})
            record = {"run_id":r["run_id"],"source_id":r["source_id"],"label":label,
                "batch_started_at":r["run_started_at"] or r["created_at"],"notices":notices,
                "date":day,"time":(started if collected_today else r["day_ingested_at"])[11:19],
                "kind":"collection" if collected_today else "publication",
                "status":r["status"] if collected_today else "done",
                "publication_status":r["publication_status"],"source_pending":bool(r["source_pending"]),
                "published_at":r["day_ingested_at"] or r["ingested_at"],
                "fetched_count":r["count"] if collected_today else 0,
                "duplicate_count":r["duplicate_count"] if collected_today else 0,
                "filtered_count":r["filtered_count"] if collected_today else 0,
                "ingested_count":r["day_count"] or 0,
                "error_count":int(collected_today and r["status"]=="failed"),
                "error":r["error"] if collected_today else ""}
            records.append(record)
            if record["error_count"]:
                failures.append({"time":record["time"],"entries":[{"label":label,"error":r["error"]}]})
            if collected_today and r["status"] in {"done","failed"}:
                latest.setdefault(r["source_id"],r["status"])
        available = sum(s=="done" for s in latest.values())
        return {**payload,"records":records,
                "days":[{"date":day,"groups":failures}] if failures else [],
                "stats":{"available_sources":available,"total_sources":len(latest),
                         "availability":round(100*available/len(latest),1) if latest else None,
                         **{key:sum(r[key] or 0 for r in records) for key in
                            ("fetched_count","duplicate_count","ingested_count","error_count")},
                         "duplicate_unknown":sum(r["duplicate_count"] is None and r["status"] in {"done","failed"} for r in records)}}
