from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
from contextlib import closing, contextmanager
from datetime import datetime, timedelta
from time import monotonic
from uuid import uuid4

from flask import jsonify, request

import model_apis
import news_versions
import x_accounts
from feed_sources import visible_news_sql
from llm_client import (
    LLMClientError,
    generate_article_ai,
    generate_body_translation_only,
    generate_pi_fallback_translation,
)
from nr import (
    article_fetch,
    configuration,
    database,
    highlights,
    ideas,
    news_chat,
    reader_items,
)
from oar_client import process_start


@contextmanager
def _queue_transaction(conn: sqlite3.Connection):
    if conn.in_transaction:
        yield
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def enqueue_detail_job(conn: sqlite3.Connection, item_id: str, url: str, source: str, *, refresh: bool = False, auto_translate: bool | None = None) -> bool:
    with _queue_transaction(conn):
        ts = database.now_ts()
        if news_versions.archived(conn, item_id):
            return False
        if auto_translate is None:
            auto_translate = x_accounts.item_auto_translate(conn, item_id) if article_fetch._is_twitter_url(url) else False
        row = conn.execute("SELECT status FROM detail_jobs WHERE url=?", (url,)).fetchone()
        # Duplicate requests must not reset a running attempt or its retry budget.
        if row and row["status"] in ("pending", "running"):
            conn.execute(
                "UPDATE detail_jobs SET item_id=?, source=? WHERE url=?",
                (item_id, source, url),
            )
            return False
        existing_detail = conn.execute(
            "SELECT url FROM article_details WHERE url=?",
            (url,),
        ).fetchone()
        if existing_detail and not refresh:
            if auto_translate:
                enqueue_ai_job(conn, url)
            conn.execute(
                """
                INSERT INTO detail_jobs(url, item_id, source, status, attempts, queued_at, updated_at)
                VALUES (?, ?, ?, 'success', 0, ?, ?)
                ON CONFLICT(url) DO UPDATE SET
                  item_id=excluded.item_id,
                  source=excluded.source,
                  status='success',
                  last_error=NULL,
                  next_attempt_at=NULL,
                  worker_pid=NULL, worker_start=NULL, claim_id=NULL,
                  updated_at=excluded.updated_at
                """,
                (url, item_id, source, ts, ts),
            )
            return False

        conn.execute(
            """
            INSERT INTO detail_jobs(url, item_id, source, status, attempts, queued_at, updated_at, auto_translate)
            VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
            ON CONFLICT(url) DO UPDATE SET
              item_id=excluded.item_id,
              source=excluded.source,
              auto_translate=excluded.auto_translate,
              status='pending',
              attempts=0,
              last_error=NULL,
              started_at=NULL,
              finished_at=NULL,
              next_attempt_at=NULL,
              worker_pid=NULL, worker_start=NULL, claim_id=NULL,
              queued_at=excluded.queued_at,
              updated_at=excluded.updated_at
            """,
            (url, item_id, source, ts, ts, int(auto_translate)),
        )
        return True


def _detail_retry_at(attempts: int, timestamp: str) -> str:
    delay = article_fetch.DETAIL_RETRY_DELAYS[min(max(attempts - 1, 0), len(article_fetch.DETAIL_RETRY_DELAYS) - 1)]
    return (datetime.strptime(timestamp, "%Y-%m-%d %H:%M:%S") + timedelta(seconds=delay)).strftime("%Y-%m-%d %H:%M:%S")


def _validate_detail_claim(conn: sqlite3.Connection, job: dict) -> bool:
    claim = conn.execute(
        "SELECT 1 FROM detail_jobs WHERE url=? AND status='running' AND claim_id=?",
        (job["url"], job["claim_id"]),
    ).fetchone()
    if not claim:
        return False
    if news_versions.cache_token(conn, job["url"]) == job["cache_token"]:
        return True
    finished = database.now_ts()
    conn.execute("""UPDATE detail_jobs SET status='failed', last_error='INTERRUPTED: article version changed',
        finished_at=?, updated_at=?, next_attempt_at=NULL, worker_pid=NULL, worker_start=NULL, claim_id=NULL WHERE url=?""",
        (finished, finished, job["url"]))
    return False


def _finish_detail_failure(conn: sqlite3.Connection, job: dict, error: str) -> None:
    finished = database.now_ts()
    retry = job["attempts"] < article_fetch.DETAIL_MAX_ATTEMPTS and article_fetch._detail_error_is_retryable(error)
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        if not _validate_detail_claim(conn, job):
            return
        conn.execute(
            """UPDATE detail_jobs SET status=?, last_error=?, finished_at=?, updated_at=?,
               next_attempt_at=?, worker_pid=NULL, worker_start=NULL, claim_id=NULL WHERE url=?""",
            ("pending" if retry else "failed", error[:500], None if retry else finished,
             finished, _detail_retry_at(job["attempts"], finished) if retry else None, job["url"]),
        )


def _detail_worker_process_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _worker_owner() -> tuple[int, str]:
    pid = os.getpid()
    return pid, process_start(pid)


def enqueue_ai_job(conn: sqlite3.Connection, url: str, *, refresh: bool = False) -> bool:
    with _queue_transaction(conn):
        ts = database.now_ts()
        row = conn.execute("SELECT status FROM ai_jobs WHERE url=?", (url,)).fetchone()
        if row and (row["status"] in ("pending", "running") or (row["status"] == "success" and not refresh)):
            return False

        if not refresh and conn.execute("SELECT 1 FROM article_ai WHERE url=?", (url,)).fetchone():
            conn.execute(
                """
                INSERT INTO ai_jobs(url, status, attempts, queued_at, updated_at)
                VALUES (?, 'success', 0, ?, ?)
                ON CONFLICT(url) DO UPDATE SET
                  status='success',
                  last_error=NULL,
                  worker_pid=NULL, worker_start=NULL, claim_id=NULL,
                  updated_at=excluded.updated_at
                """,
                (url, ts, ts),
            )
            return False

        conn.execute(
            """
            INSERT INTO ai_jobs(url, status, attempts, queued_at, updated_at)
            VALUES (?, 'pending', 0, ?, ?)
            ON CONFLICT(url) DO UPDATE SET
              status='pending', last_error=NULL,
              worker_pid=NULL, worker_start=NULL, claim_id=NULL,
              queued_at=excluded.queued_at,
              updated_at=excluded.updated_at
            """,
            (url, ts, ts),
        )
        return True


def generate_news_translation(settings: dict, *, title: str, source: str, content: str) -> dict:
    config = settings["llm"]["translation"]
    preferred = model_apis.canonical_provider(config["provider"])
    providers = [preferred]
    if config.get("fallback_enabled", True):
        providers += [provider for provider in model_apis.TRANSLATION_PROVIDERS if provider != preferred]
    translate = generate_body_translation_only if source == "Twitter/X" else generate_article_ai
    attempts = []

    def failed(provider, exc):
        # Never persist upstream response bodies, credentials or prompts.
        code = str(exc).split(":", 1)[0]
        if not re.fullmatch(r"[A-Z0-9_]{1,80}", code):
            code = "TRANSLATION_FAILED"
        attempts.append({"provider": provider, "status": "failed", "error": code})

    def completed(provider, result):
        attempts.append({"provider": provider, "status": "success"})
        raw = json.loads(result.get("raw_json") or "{}")
        if not isinstance(raw, dict):
            raw = {}
        raw["translation_route"] = {"preferred_provider": preferred, "provider": provider,
                                    "fallback": provider != preferred, "attempts": attempts}
        return {**result, "raw_json": json.dumps(raw, ensure_ascii=False)}

    for provider in providers:
        model = config["model"] if provider == "deepseek" else settings["api_models"][provider]["model"]
        try:
            result = translate(title=title, source=source, content=content, model=model, provider=provider)
            return completed(provider, result)
        except LLMClientError as exc:
            failed(provider, exc)
    if config.get("pi_fallback_enabled", True):
        runtime = config.get("fallback_runtime", "pi")
        pi = settings["agent"]["dsh"] if runtime == "dsh" else settings["llm"]["pi_chat"]
        try:
            result = generate_pi_fallback_translation(title=title, source=source, content=content,
                                                      pi_provider=pi["provider"], pi_model=pi["model"],
                                                      **({"runtime": runtime} if runtime == "dsh" else {}),
                                                      **({"reasoning_effort": pi["reasoning_effort"]} if pi.get("reasoning_effort") else {}))
            if source == "Twitter/X":
                result.update(key_points_zh=[], conclusion_zh="")
            return completed(runtime, result)
        except LLMClientError as exc:
            failed(runtime, exc)
    raise LLMClientError("TRANSLATION_PROVIDERS_FAILED: " + " | ".join(
        f"{attempt['provider']}:{attempt['error']}" for attempt in attempts))


class DetailWorker:
    def __init__(self, db, fetcher, start_lock):
        self.db = db
        self.fetcher = fetcher
        self.start_lock = start_lock
        self.thread = None
        self.stop_event = threading.Event()

    def recover_interrupted_jobs(self) -> int:
        """Preserve attempts across restarts, including legacy running rows without an
        owner. A second app sharing the DB must leave another live worker alone.
        """
        columns = "url, attempts, started_at, worker_pid, worker_start, claim_id"
        with closing(self.db.connect()) as conn:
            rows = conn.execute(f"""SELECT 'detail' AS queue, {columns} FROM detail_jobs WHERE status='running'
                UNION ALL SELECT 'ai', {columns} FROM ai_jobs WHERE status='running'""").fetchall()
            current_pid = os.getpid()
            foreign_pids = {r["worker_pid"] for r in rows if r["worker_pid"] and r["worker_pid"] != current_pid}
            live = {pid for pid in foreign_pids if _detail_worker_process_alive(pid)}
            known_starts = {r["worker_pid"] for r in rows if r["worker_start"]}
            starts = {pid: process_start(pid) for pid in live & known_starts}
            interrupted = []
            for row in rows:
                pid = row["worker_pid"]
                current_start = starts.get(pid)
                if pid in live and (not row["worker_start"] or not current_start or current_start == row["worker_start"]):
                    continue
                interrupted.append(row)
            if not interrupted:
                return 0

            same_claim = """ WHERE url=? AND status='running' AND worker_pid IS ? AND worker_start IS ?
                AND claim_id IS ? AND started_at IS ? AND attempts IS ?"""
            recovered = 0
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                ts = database.now_ts()
                for row in interrupted:
                    claim = (row["url"], row["worker_pid"], row["worker_start"], row["claim_id"], row["started_at"], row["attempts"])
                    if row["queue"] == "detail":
                        attempts = max(1, int(row["attempts"] or 0))
                        retry = attempts < article_fetch.DETAIL_MAX_ATTEMPTS
                        result = conn.execute("""UPDATE detail_jobs SET status=?, attempts=?,
                            last_error='INTERRUPTED: previous detail worker stopped before completion', finished_at=?,
                            updated_at=?, next_attempt_at=?, worker_pid=NULL, worker_start=NULL, claim_id=NULL""" + same_claim,
                            ("pending" if retry else "failed", attempts, None if retry else ts, ts,
                             _detail_retry_at(attempts, ts) if retry else None, *claim))
                    else:
                        result = conn.execute("""UPDATE ai_jobs SET status='failed', last_error='AI_INTERRUPTED',
                            attempts=COALESCE(attempts,0)+1, finished_at=?, updated_at=?,
                            worker_pid=NULL, worker_start=NULL, claim_id=NULL""" + same_claim, (ts, ts, *claim))
                    recovered += result.rowcount
            return recovered

    def process_pending_jobs_once(self, owner: tuple[int, str] | None = None) -> bool:
        conn = self.db.connect()
        try:
            due = "status='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=?)"
            if not conn.execute(f"SELECT 1 FROM detail_jobs WHERE {due} LIMIT 1", (database.now_ts(),)).fetchone():
                return False
            if owner is None:
                owner = _worker_owner()
            # Claim atomically, and count the attempt before invoking the subprocess
            # so a crash cannot reset the retry budget.
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                started = database.now_ts()
                row = conn.execute(
                    f"""SELECT url, item_id, source, attempts, auto_translate FROM detail_jobs WHERE {due}
                   ORDER BY queued_at ASC LIMIT 1""", (started,),
                ).fetchone()
                if not row:
                    return False
                job = dict(row)
                job["cache_token"] = news_versions.cache_token(conn, job["url"])
                if int(job["attempts"] or 0) >= article_fetch.DETAIL_MAX_ATTEMPTS:
                    conn.execute(
                        """UPDATE detail_jobs SET status='failed', last_error='RETRY_EXHAUSTED',
                       finished_at=?, updated_at=?, next_attempt_at=NULL, worker_pid=NULL, worker_start=NULL, claim_id=NULL WHERE url=?""",
                        (started, started, job["url"]),
                    )
                    return True
                job["attempts"] = int(job["attempts"] or 0) + 1
                job["claim_id"] = uuid4().hex
                conn.execute(
                    """UPDATE detail_jobs SET status='running', attempts=?, started_at=?, updated_at=?,
                   finished_at=NULL, next_attempt_at=NULL, worker_pid=?, worker_start=?, claim_id=? WHERE url=?""",
                    (job["attempts"], started, started, *owner, job["claim_id"], job["url"]),
                )

            try:
                ok, detail, error = self.fetcher.run_opencli_detail(job["url"])
                if not ok:
                    _finish_detail_failure(conn, job, error)
                    return True
                finished = database.now_ts()
                with conn:
                    conn.execute("BEGIN IMMEDIATE")
                    if not _validate_detail_claim(conn, job):
                        return True
                    conn.execute(
                        """
                    INSERT INTO article_details(
                      url, source, title, author, published_at, content,
                      content_length, raw_json, fetched_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(url) DO UPDATE SET
                      source=excluded.source,
                      title=excluded.title,
                      author=excluded.author,
                      published_at=excluded.published_at,
                      content=excluded.content,
                      content_length=excluded.content_length,
                      raw_json=excluded.raw_json,
                      fetched_at=excluded.fetched_at,
                      updated_at=excluded.updated_at
                    """,
                        (
                            job["url"],
                            detail["source"],
                            detail["title"],
                            detail["author"],
                            detail["published_at"],
                            detail["content"],
                            detail["content_length"],
                            detail["raw_json"],
                            finished,
                            finished,
                        ),
                    )
                    conn.execute(
                        """
                    UPDATE detail_jobs
                    SET status='success',
                        last_error=NULL,
                        next_attempt_at=NULL,
                        worker_pid=NULL, worker_start=NULL, claim_id=NULL,
                        finished_at=?,
                        updated_at=?
                    WHERE url=?
                    """,
                        (finished, finished, job["url"]),
                    )
                    if detail["source"] != "Twitter/X" or job["auto_translate"]:
                        enqueue_ai_job(conn, job["url"])
            except sqlite3.Error:
                raise
            except Exception as exc:
                logging.getLogger(__name__).exception("Detail job failed for %s", job["url"])
                _finish_detail_failure(conn, job, f"DETAIL_JOB_ERROR: {exc}")
            return True
        finally:
            conn.close()

    def process_pending_ai_once(self, translation_owner: tuple[int, str] | None = None) -> bool:
        conn = self.db.connect()
        try:
            if not conn.execute("SELECT 1 FROM ai_jobs WHERE status='pending' LIMIT 1").fetchone():
                return False
            if translation_owner is None:
                translation_owner = _worker_owner()
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                job = conn.execute("""SELECT url, attempts FROM ai_jobs WHERE status='pending'
                ORDER BY queued_at ASC LIMIT 1""").fetchone()
                if not job:
                    return False
                cache_token = news_versions.cache_token(conn, job["url"])
                detail = conn.execute("SELECT title, source, content FROM article_details WHERE url=?",
                                      (job["url"],)).fetchone()
                started = database.now_ts()
                if not detail or not (detail["content"] or "").strip():
                    conn.execute("""UPDATE ai_jobs SET status='failed', attempts=?, last_error=?,
                    finished_at=?, updated_at=?, worker_pid=NULL, worker_start=NULL, claim_id=NULL WHERE url=?""",
                        (int(job["attempts"] or 0) + 1, "MISSING_ARTICLE_DETAILS", started, started, job["url"]))
                    return True
                claim_id = uuid4().hex
                conn.execute("""UPDATE ai_jobs SET status='running',started_at=?,updated_at=?,worker_pid=?,worker_start=?,claim_id=?
                    WHERE url=?""", (started, started, *translation_owner, claim_id, job["url"]))

            ok = False
            payload: dict = {}
            error = ""
            try:
                payload = generate_news_translation(
                    configuration.current_runtime_settings(), title=(detail["title"] or "").strip(),
                    source=(detail["source"] or "").strip(), content=(detail["content"] or "").strip())
                ok = True
            except LLMClientError as exc:
                error = str(exc)
            except Exception:
                error = "AI_UNKNOWN_ERROR"

            finished = database.now_ts()
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                # A source deletion or retry can revoke an in-flight translation.
                if not conn.execute("SELECT 1 FROM ai_jobs WHERE url=? AND status='running' AND claim_id=?",
                                    (job["url"], claim_id)).fetchone():
                    return True
                if news_versions.cache_token(conn, job["url"]) != cache_token:
                    ok = False
                    error = "AI_INTERRUPTED"
                if ok:
                    conn.execute(
                        """
                    INSERT INTO article_ai(
                      url, model, key_points_zh, conclusion_zh, body_zh, raw_json, generated_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(url) DO UPDATE SET
                      model=excluded.model,
                      key_points_zh=excluded.key_points_zh,
                      conclusion_zh=excluded.conclusion_zh,
                      body_zh=excluded.body_zh,
                      raw_json=excluded.raw_json,
                      generated_at=excluded.generated_at,
                      updated_at=excluded.updated_at
                    """,
                        (
                            job["url"],
                            payload.get("model", "deepseek-v4-flash"),
                            json.dumps(payload.get("key_points_zh", []), ensure_ascii=False),
                            payload.get("conclusion_zh", ""),
                            payload.get("body_zh", ""),
                            payload.get("raw_json", "{}"),
                            finished,
                            finished,
                        ),
                    )
                    conn.execute(
                        """
                    UPDATE ai_jobs
                    SET status='success', last_error=NULL, finished_at=?, updated_at=?, worker_pid=NULL, worker_start=NULL, claim_id=NULL
                    WHERE url=?
                    """,
                        (finished, finished, job["url"]),
                    )
                else:
                    conn.execute(
                        """
                    UPDATE ai_jobs
                    SET status='failed', attempts=?, last_error=?, finished_at=?, updated_at=?, worker_pid=NULL, worker_start=NULL, claim_id=NULL
                    WHERE url=?
                    """,
                        (int(job["attempts"] or 0) + 1, error[:500], finished, finished, job["url"]),
                    )
            return True
        finally:
            conn.close()

    def detail_worker_loop(self) -> None:
        owner = _worker_owner()
        queues = (("detail", self.process_pending_jobs_once), ("translation", self.process_pending_ai_once))
        first = 0
        next_fetch = 0
        needs_recovery = False
        while not self.stop_event.is_set():
            if needs_recovery:
                try:
                    self.recover_interrupted_jobs()
                except Exception:
                    logging.getLogger(__name__).exception("Could not recover interrupted article jobs")
                    self.stop_event.wait(2)
                    continue
                needs_recovery = False
            for index in (first, 1 - first):
                queue, process = queues[index]
                if queue == "detail":
                    if monotonic() < next_fetch:
                        continue
                    next_fetch = 0
                try:
                    if not process(owner):
                        continue
                    if queue == "detail":
                        next_fetch = monotonic() + 2
                except Exception:
                    needs_recovery = True
                    logging.getLogger(__name__).exception("Could not process the %s queue", queue)
                    self.stop_event.wait(2)
                first = 1 - index
                break
            else:
                self.stop_event.wait(max(0, next_fetch - monotonic()) if next_fetch else 2)

    def start_detail_worker(self) -> None:
        with self.start_lock:
            if self.thread and self.thread.is_alive():
                return
            self.recover_interrupted_jobs()
            self.stop_event.clear()
            self.thread = threading.Thread(target=self.detail_worker_loop, name="detail-worker", daemon=True)
            self.thread.start()


def legacy_detail_fields(conn, item, detail, ai, note):
    url = item["url"]
    tags = reader_items.load_market_tags_map(conn, [url]).get(url, []) if url else []
    tag_choices = conn.execute("""
        SELECT d.key, d.display_name, d.active, d.sort_order, d.created_at, d.updated_at,
               COALESCE(a.total, 0) AS item_tag_count, COALESCE(n.total, 0) AS trend_note_count
        FROM market_tag_definitions d
        LEFT JOIN (SELECT tag, COUNT(*) AS total FROM article_market_tags GROUP BY tag) a ON a.tag=d.key
        LEFT JOIN (SELECT tag, COUNT(*) AS total FROM market_trend_notes GROUP BY tag) n ON n.tag=d.key
        WHERE d.active=1 ORDER BY d.sort_order, d.created_at, d.key
    """)
    topic_choices = conn.execute("SELECT id, title FROM tracked_topics WHERE active=1 ORDER BY updated_at DESC, id DESC")
    rows = conn.execute("""
        SELECT r.*, items.id IS NOT NULL AS item_exists,
               (r.status='active' AND r.remind_at <= datetime('now','localtime')) AS is_due
        FROM news_reminders r LEFT JOIN items ON items.id=r.item_id WHERE r.item_id=?
        ORDER BY CASE WHEN is_due THEN 0 WHEN r.status='active' THEN 1 WHEN r.status='done' THEN 2 ELSE 3 END,
                 CASE WHEN r.status='active' THEN r.remind_at ELSE r.updated_at END, r.id DESC
    """, (item["id"],))
    reminders = [dict(row, note=row["note"] or "", is_due=bool(row["remind_at"] and row["is_due"])) for row in rows]
    return {
        "market_tags": tags,
        "has_market_tags": int(bool(tags)),
        "market_tag_choices": [dict(row) for row in tag_choices],
        "tracked_topic_choices": [dict(row) for row in topic_choices],
        "reminders": reminders,
        "reminder_summary": {
            "total": len(reminders),
            "active_total": sum(r["status"] == "active" for r in reminders),
            "due_total": sum(r["is_due"] for r in reminders),
            "done_total": sum(r["status"] == "done" for r in reminders),
            "dismissed_total": sum(r["status"] == "dismissed" for r in reminders),
        },
        "chat_context": news_chat.build_news_chat_context(item=item, detail=detail, ai=ai, note_row=note, market_tags=tags),
    }


def register(app, db, store):
    @app.get("/api/news/<item_id>/detail")
    def api_news_detail(item_id: str):
        reader_view = request.args.get("view") == "reader"
        conn = db.connect()
        try:
            item = conn.execute(
                f"""
                SELECT
                  items.id,
                  items.title,
                  items.url,
                  items.source,
                  items.source_name,
                  items.source_type,
                  items.summary,
                  items.published_at
                FROM items
                WHERE items.id=?
                  AND {visible_news_sql(by_id=True)}
                """,
                (item_id,),
            ).fetchone()
            if not item:
                return jsonify({"ok": False, "error": "item_not_found"}), 404
            url = item["url"] or ""
            version_meta = {"id": item_id}
            news_versions.attach(conn, [version_meta])
            related_ids = [version_meta.get(key) for key in ("previous_item_id", "latest_item_id")
                           if version_meta.get(key) and version_meta[key] != item_id]
            related = reader_items.load_news_item_map(conn, related_ids, reader_view=reader_view) if related_ids else {}
            version_meta["previous_version"] = related.get(version_meta.get("previous_item_id"))
            version_meta["latest_version"] = related.get(version_meta.get("latest_item_id"))
            job = None
            notes = ideas.article_note_entries(conn, url) if url else []
            detail = None
            ai_job = None
            ai = None
            note_row = None
            highlight_payload = {
                "body_ready": False,
                "body_kind": highlights.ARTICLE_HIGHLIGHT_BODY_KIND,
                "content_hash": None,
                "highlights": [],
                "highlight_summary": {"total": 0, "active": 0, "orphan": 0},
                "highlight_surfaces": {
                    body_kind: {
                        "body_ready": False,
                        "body_kind": body_kind,
                        "content_hash": None,
                        "highlights": [],
                        "highlight_summary": {"total": 0, "active": 0, "orphan": 0},
                    }
                    for body_kind in sorted(highlights.ARTICLE_HIGHLIGHT_BODY_KINDS)
                },
            }
            state_row = conn.execute(
                "SELECT read_at, important_at, read_later_at, read_later_done_at, favorite_at FROM item_state WHERE item_id=?",
                (item_id,),
            ).fetchone()
            detail_out = None
            if url:
                job = conn.execute(
                    "SELECT status, attempts, last_error, queued_at, started_at, finished_at, next_attempt_at FROM news_item_detail_jobs WHERE item_id=?",
                    (item_id,),
                ).fetchone()
                ai_job = conn.execute(
                    "SELECT status, attempts, last_error, queued_at, started_at, finished_at FROM news_item_ai_jobs WHERE item_id=?",
                    (item_id,),
                ).fetchone()
                detail = conn.execute(
                    "SELECT title, author, published_at, content, content_length, fetched_at, raw_json FROM news_item_details WHERE item_id=?",
                    (item_id,),
                ).fetchone()
                ai = conn.execute(
                    "SELECT model, key_points_zh, conclusion_zh, body_zh, raw_json, generated_at FROM news_item_ai WHERE item_id=?",
                    (item_id,),
                ).fetchone()
                note_row = conn.execute(
                    "SELECT note, created_at, updated_at FROM article_notes WHERE url=?",
                    (url,),
                ).fetchone()
                highlight_payload = highlights.load_article_highlights_response(conn, url, item_id=item_id)

                detail_out = dict(detail) if detail else None
                if detail_out and (article_fetch._is_twitter_url(url) or item["source_type"] == "twitter"):
                    try:
                        raw_payload = json.loads(detail_out.get("raw_json") or "{}")
                        detail_out["media_images"] = article_fetch._sanitize_twitter_media_images(raw_payload.get("media_images"))
                        for image in detail_out["media_images"]:
                            cached = conn.execute(
                                "SELECT cache_key FROM media_cache WHERE url=? AND status='success'",
                                (image["url"],),
                            ).fetchone()
                            if cached:
                                image["cached_url"] = f"/api/media-cache/{cached['cache_key']}"
                    except Exception:
                        detail_out["media_images"] = []
                if detail_out and "raw_json" in detail_out:
                    del detail_out["raw_json"]
            legacy = {} if reader_view else legacy_detail_fields(conn, item, detail, ai, note_row)
        finally:
            conn.close()

        agent_context = news_chat.build_agent_context(item, detail)
        agent_payload = store.load_agent_payload(item_id)
        agent_payload["context_available"] = bool(agent_context)
        agent_payload.update(news_chat.agent_context_metadata(agent_context or {}))
        agent_payload["context_hash"] = agent_context["context_hash"] if agent_context else ""
        if agent_payload.get("session"):
            agent_payload["context_updated"] = bool(
                agent_context and agent_payload["session"].get("context_hash") != agent_context["context_hash"]
            )

        return jsonify(
            {
                "ok": True,
                "item_id": item_id,
                **version_meta,
                "url": item["url"],
                "read_at": (state_row["read_at"] if state_row else None),
                "important_at": (state_row["important_at"] if state_row else None),
                "read_later_at": (state_row["read_later_at"] if state_row else None),
                "read_later_done_at": (state_row["read_later_done_at"] if state_row else None),
                "favorite_at": (state_row["favorite_at"] if state_row else None),
                "detail_status": (job["status"] if job else "none"),
                "job": dict(job) if job else None,
                "detail": detail_out,
                "ai_status": (ai_job["status"] if ai_job else "none"),
                "ai_job": dict(ai_job) if ai_job else None,
                "ai": dict(ai) if ai else None,
                "has_note": 1 if note_row else 0,
                "note": (dict(note_row) if note_row else None),
                "notes": notes,
                "highlights": highlight_payload["highlights"],
                "highlight_summary": highlight_payload["highlight_summary"],
                "highlight_body_ready": highlight_payload["body_ready"],
                "highlight_body_kind": highlight_payload["body_kind"],
                "highlight_content_hash": highlight_payload["content_hash"],
                "highlight_surfaces": highlight_payload["highlight_surfaces"],
                **legacy,
                "agent": agent_payload,
            }
        )

    @app.post("/api/news/<item_id>/detail/retry")
    def api_news_detail_retry(item_id: str):
        conn = db.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT id, url, source, source_type FROM items WHERE id=?", (item_id,)).fetchone()
            if not row:
                return jsonify({"ok": False, "error": "item_not_found"}), 404
            if not row["url"]:
                return jsonify({"ok": False, "error": "missing_url"}), 400
            if news_versions.archived(conn, item_id):
                return jsonify({"ok": False, "error": "news_version_archived"}), 409
            body = request.get_json(silent=True) or {}
            mode = (request.args.get("mode") or body.get("mode") or "").strip().lower()
            url = row["url"]
            is_twitter = article_fetch._is_twitter_url(url) or row["source_type"] == "twitter"
            has_detail = conn.execute("SELECT 1 FROM article_details WHERE url=?", (url,)).fetchone()
            with conn:
                if has_detail and (not is_twitter or mode == "ai"):
                    enqueue_ai_job(conn, url, refresh=True)
                else:
                    # A completed/failed job gets a fresh budget; an active one is
                    # left alone. Existing X content stays readable while refreshing.
                    enqueue_detail_job(conn, row["id"], url, row["source"] or "", refresh=True)
        finally:
            conn.close()
        return jsonify({"ok": True})
