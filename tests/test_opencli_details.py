"""Exercise the CLI boundary and persisted queue, without a browser or live DB."""
from __future__ import annotations

from nr import article_fetch, database, details

import json
import os
import sqlite3
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
from unittest.mock import Mock

import pytest

from database_schema import apply_schema
from news_identity import identity_key


STAMP = "2026-10-18 13:00:00"
URL = "https://techcrunch.com/2026/10/17/example/"
BODY = ("An actual article paragraph with enough content to pass validation. " * 5).strip()


@pytest.fixture
def reader(tmp_path, monkeypatch):
    import app

    monkeypatch.setattr(app.runtime.db, 'path', tmp_path / "news.sqlite3")
    monkeypatch.setattr(app.runtime.db, 'media_dir', tmp_path / "media")
    monkeypatch.setenv("NEWS_READER_APP_SETTINGS_PATH", str(tmp_path / "settings.json"))
    monkeypatch.setattr(database, 'now_ts', lambda: STAMP)
    monkeypatch.setattr(details, 'process_start', lambda pid: 'fixture worker start')
    with app.runtime.db.connect() as conn:
        apply_schema(conn, app.runtime.db.schema_path)
    return app


def cli_response(payload, returncode=0, stderr=""):
    return subprocess.CompletedProcess(["opencli"], returncode, json.dumps(payload), stderr)


def queue(reader, url=URL):
    with reader.runtime.db.connect() as conn:
        details.enqueue_detail_job(conn, "item", url, "test")


def job(reader, url=URL):
    with reader.runtime.db.connect() as conn:
        return dict(conn.execute("SELECT * FROM detail_jobs WHERE url=?", (url,)).fetchone())


def advance(reader, monkeypatch, seconds):
    timestamp = datetime.strptime(STAMP, "%Y-%m-%d %H:%M:%S") + timedelta(seconds=seconds)
    monkeypatch.setattr(database, "now_ts", lambda: timestamp.strftime("%Y-%m-%d %H:%M:%S"))


@pytest.mark.parametrize("payload, expected", [
    ([{"content": BODY}], [{"content": BODY}]),
    ({"content": BODY}, {"content": BODY}),
    ({"ok": True, "data": [{"content": BODY}]}, [{"content": BODY}]),
    ({"ok": True, "data": {"body": BODY}}, {"body": BODY}),
    ({"ok": True, "data": []}, []),
])
def test_cli_legacy_and_v2_results(reader, monkeypatch, payload, expected):
    run = Mock(return_value=cli_response(payload, stderr="Extension update available"))
    monkeypatch.setattr(subprocess, "run", run)
    assert article_fetch._run_opencli_json_command(["opencli"], 45) == (True, expected, "")
    assert run.call_count == 1


@pytest.mark.parametrize("returncode", [0, 1])
def test_structured_error_beats_stderr_update_notice(reader, monkeypatch, returncode):
    payload = {"ok": False, "error": {"code": "COMMAND_EXEC", "message": "Navigation rejected.",
                                      "hint": "Check the browser", "exitCode": 1}}
    monkeypatch.setattr(subprocess, "run", Mock(return_value=cli_response(payload, returncode, "Extension update available")))
    ok, data, error = article_fetch._run_opencli_json_command(["opencli"], 45)
    assert not ok and data is None
    assert error == "COMMAND_EXEC: Navigation rejected. | Check the browser"


@pytest.mark.parametrize("stdout, returncode, stderr, prefix", [
    ('{"ok":true}', 0, "", "INVALID_JSON:"),
    ('{"ok":false,"error":"broken"}', 0, "", "OPENCLI_ERROR: broken"),
    ("not json", 0, "", "INVALID_JSON:"),
    ("", 0, "", "INVALID_JSON:"),
    ("", 1, "old CLI error", "old CLI error"),
    ('{"ok":true,"data":[]}', 1, "process failed", "process failed"),
])
def test_cli_invalid_and_legacy_errors(reader, monkeypatch, stdout, returncode, stderr, prefix):
    monkeypatch.setattr(subprocess, "run", Mock(return_value=subprocess.CompletedProcess([], returncode, stdout, stderr)))
    ok, data, error = article_fetch._run_opencli_json_command(["opencli"], 45)
    assert not ok and data is None and error.startswith(prefix)


@pytest.mark.parametrize("exc, error", [
    (subprocess.TimeoutExpired("opencli", 45), "TIMEOUT"),
    (FileNotFoundError("opencli"), "SUBPROCESS_ERROR:"),
])
def test_subprocess_failures(reader, monkeypatch, exc, error):
    monkeypatch.setattr(subprocess, "run", Mock(side_effect=exc))
    assert article_fetch._run_opencli_json_command(["opencli"], 45)[2].startswith(error)


@pytest.mark.parametrize("host, command, field", [
    ("arstechnica.com", ["ArsPublic", "article"], "content"),
    ("techcrunch.com", ["TechcrunchPublic", "article"], "content"),
    ("www.reuters.com", ["reuters", "article-detail"], "body"),
    ("www.bloomberg.com", ["bloomberg", "news"], "content"),
])
def test_v2_article_runs_through_worker_to_database(reader, monkeypatch, host, command, field):
    url = f"https://{host}/news/example/"
    record = {"title": "Article", "authors": "Reporter", field: BODY}
    run = Mock(return_value=cli_response({"ok": True, "data": [record]}))
    monkeypatch.setattr(subprocess, "run", run)
    queue(reader, url)
    assert reader.runtime.details.process_pending_jobs_once()
    assert run.call_args.args[0] == article_fetch.resolve_opencli_command(["opencli", *command, url, "-f", "json"])
    row = job(reader, url)
    assert (row["status"], row["attempts"], row["last_error"], row["worker_pid"]) == ("success", 1, None, None)
    with reader.runtime.db.connect() as conn:
        saved = conn.execute("SELECT * FROM article_details WHERE url=?", (url,)).fetchone()
        assert saved["content"] == BODY
        assert json.loads(saved["raw_json"]) == record
        assert conn.execute("SELECT status FROM ai_jobs WHERE url=?", (url,)).fetchone()[0] == "pending"


@pytest.mark.parametrize("has_article", [False, True])
def test_v2_x_thread_and_optional_article(reader, monkeypatch, has_article):
    url = "https://x.com/example/status/123"
    image = "https://pbs.twimg.com/media/example.jpg"
    tweets = [{"id": "123", "author": "example", "text": "短帖", "quoted_tweet": {"text": "引用内容"},
               "media_urls": [image]}, {"id": "124", "author": "reply", "text": "评论"}]
    def respond(cmd, **kwargs):
        if cmd[3] == "thread":
            return cli_response({"ok": True, "data": tweets})
        if has_article:
            return cli_response({"ok": True, "data": [{"content": BODY}]})
        return cli_response({"ok": False, "error": {"code": "COMMAND_EXEC", "message": "Tweet has no article content"}}, 1)
    run = Mock(side_effect=respond)
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(reader.runtime.fetcher, "_cache_twitter_image", lambda *args, **kwargs: None)
    queue(reader, url)
    assert reader.runtime.details.process_pending_jobs_once()
    assert job(reader, url)["status"] == "success"
    assert run.call_count == 2
    with reader.runtime.db.connect() as conn:
        saved = conn.execute("SELECT * FROM article_details WHERE url=?", (url,)).fetchone()
        assert all(s in saved["content"] for s in ["短帖", "引用内容", "评论"])
        assert (BODY in saved["content"]) == has_article
        payload = json.loads(saved["raw_json"])
        assert payload["media_images"][0]["url"] == image
        assert bool(payload["article_error"]) != has_article
        assert conn.execute("SELECT count(*) FROM ai_jobs").fetchone()[0] == 0


def test_transient_failure_backoff_then_success(reader, monkeypatch):
    run = Mock(side_effect=[cli_response({"ok": False, "error": {"code": "COMMAND_EXEC", "message": "Navigation rejected."}}, 1),
                            cli_response({"ok": True, "data": [{"content": BODY}]})])
    monkeypatch.setattr(subprocess, "run", run)
    queue(reader)
    assert reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert (row["status"], row["attempts"], row["next_attempt_at"]) == ("pending", 1, "2026-10-18 13:00:05")
    assert row["finished_at"] is None
    assert not reader.runtime.details.process_pending_jobs_once()
    advance(reader, monkeypatch, 5)
    assert reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert (row["status"], row["attempts"], row["last_error"], row["next_attempt_at"]) == ("success", 2, None, None)
    assert run.call_count == 2


def test_transient_failure_stops_at_three_attempts(reader, monkeypatch):
    run = Mock(side_effect=subprocess.TimeoutExpired("opencli", 45))
    monkeypatch.setattr(subprocess, "run", run)
    queue(reader)
    for seconds in (0, 5, 20):
        advance(reader, monkeypatch, seconds)
        assert reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert (row["status"], row["attempts"], row["last_error"]) == ("failed", 3, "TIMEOUT")
    assert row["next_attempt_at"] is None and row["finished_at"] is not None
    advance(reader, monkeypatch, 100)
    assert not reader.runtime.details.process_pending_jobs_once()
    assert run.call_count == 3


@pytest.mark.parametrize("error, retry", [
    ("BROWSER_CONNECT: Browser Bridge extension not connected", True),
    ("UNKNOWN: Browser connection dropped after the navigate command was dispatched", True),
    ("HTTP_ERROR: HTTP 503", True), ("NETWORK_ERROR: fetch failed", True),
    ("HTTP_ERROR: HTTP 404", False), ("AUTH_REQUIRED: login required", False),
    ("FETCH_ERROR: Bloomberg served the bot-protection page", False),
    ("CONTENT_TOO_SHORT: 0", False), ("EMPTY_TWITTER_THREAD", False),
    ("INVALID_JSON: Expecting value", False), ("SUBPROCESS_ERROR: executable missing", False),
    ("COMMAND_EXEC: Tweet has no article content", False),
])
def test_retry_only_transient_failures(reader, monkeypatch, error, retry):
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", lambda url: (False, {}, error))
    queue(reader)
    reader.runtime.details.process_pending_jobs_once()
    assert job(reader)["status"] == ("pending" if retry else "failed")


def test_uncaught_adapter_exception_does_not_leave_running(reader, monkeypatch):
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", Mock(side_effect=RuntimeError("invalid adapter output")))
    queue(reader)
    reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert row["status"] == "failed" and row["worker_pid"] is None
    assert row["last_error"].startswith("DETAIL_JOB_ERROR:")


def test_storage_exception_rolls_back_and_marks_failure(reader, monkeypatch):
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", lambda url: (True, {"source": "test"}, ""))
    queue(reader)
    reader.runtime.details.process_pending_jobs_once()
    assert job(reader)["status"] == "failed"
    with reader.runtime.db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM article_details").fetchone()[0] == 0


def test_interruptions_preserve_budget_across_worker_restarts(reader, monkeypatch):
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", Mock(side_effect=KeyboardInterrupt))
    queue(reader)
    for attempt, seconds in enumerate((0, 5, 20), 1):
        advance(reader, monkeypatch, seconds)
        with pytest.raises(KeyboardInterrupt):
            reader.runtime.details.process_pending_jobs_once()
        assert job(reader)["status"] == "running"
        assert job(reader)["attempts"] == attempt
        assert reader.runtime.details.recover_interrupted_jobs() == 1
        assert reader.runtime.details.recover_interrupted_jobs() == 0
    assert job(reader)["status"] == "failed"
    assert job(reader)["last_error"].startswith("INTERRUPTED:")


def test_recovery_leaves_live_and_terminal_jobs_alone(reader, monkeypatch):
    monkeypatch.setattr(details, "_detail_worker_process_alive", lambda pid: pid == 999999)
    with reader.runtime.db.connect() as conn:
        for url, status, owner in [("legacy", "running", None), ("dead", "running", 999998),
                                   ("live", "running", 999999), ("failed", "failed", None),
                                   ("success", "success", None), ("cancel", "canceled", None),
                                   ("pending", "pending", None)]:
            conn.execute("INSERT INTO detail_jobs(url,status,attempts,worker_pid,updated_at) VALUES(?,?,0,?,?)",
                         (url, status, owner, STAMP))
    assert reader.runtime.details.recover_interrupted_jobs() == 2
    assert job(reader, "legacy")["attempts"] == 1
    assert job(reader, "dead")["status"] == "pending"
    for url, status in [("live", "running"), ("failed", "failed"), ("success", "success"),
                        ("cancel", "canceled"), ("pending", "pending")]:
        assert job(reader, url)["status"] == status


def test_recovered_job_can_finish_without_resetting_attempts(reader, monkeypatch):
    queue(reader)
    with reader.runtime.db.connect() as conn:
        conn.execute("UPDATE detail_jobs SET status='running', attempts=1, worker_pid=NULL")
    assert reader.runtime.details.recover_interrupted_jobs() == 1
    monkeypatch.setattr(subprocess, "run", Mock(return_value=cli_response({"ok": True, "data": [{"content": BODY}]})))
    advance(reader, monkeypatch, 5)
    assert reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert (row["status"], row["attempts"], row["last_error"]) == ("success", 2, None)


def test_interrupted_translations_are_retryable_and_live_workers_keep_their_claim(reader, monkeypatch):
    db = reader.runtime.db
    monkeypatch.setattr(details, "_detail_worker_process_alive", lambda pid: pid == 1234)
    monkeypatch.setattr(details, "process_start", lambda pid: "current process")
    with db.connect() as conn:
        conn.executemany("INSERT INTO ai_jobs(url,status,attempts,worker_pid,worker_start,updated_at) VALUES(?,'running',1,?,?,?)",
                         [(URL, None, None, STAMP), ("dead", 4321, None, STAMP), ("live", 1234, "current process", STAMP),
                          ("reused", 1234, "old process", STAMP)])
        conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES(?,?,?,?)",
                     (URL, BODY, STAMP, STAMP))
    worker = reader.runtime.details
    assert worker.recover_interrupted_jobs() == 3
    assert worker.recover_interrupted_jobs() == 0
    with db.connect() as conn:
        assert tuple(conn.execute("SELECT status,attempts,last_error FROM ai_jobs WHERE url=?", (URL,)).fetchone()) == (
            "failed", 2, "AI_INTERRUPTED")
        assert conn.execute("SELECT status FROM ai_jobs WHERE url='live'").fetchone()[0] == "running"
        assert conn.execute("SELECT last_error FROM ai_jobs WHERE url='reused'").fetchone()[0] == "AI_INTERRUPTED"
        assert details.enqueue_ai_job(conn, URL)
    monkeypatch.setattr(details, "generate_news_translation", lambda *args, **kwargs: {"body_zh": "译文"})
    assert worker.process_pending_ai_once()
    with db.connect() as conn:
        assert conn.execute("SELECT body_zh FROM article_ai WHERE url=?", (URL,)).fetchone()[0] == "译文"


def insert_article_item(conn, item_id, title):
    conn.execute("""INSERT INTO items(id,source_file,item_order,published_at,date,title,url,created_at,updated_at)
        VALUES(?,'test',1,?,?,?,?,?,?)""", (item_id, STAMP, STAMP[:10], title, URL, STAMP, STAMP))


@pytest.fixture
def translation_client(reader):
    with reader.runtime.db.connect() as conn:
        insert_article_item(conn, "item", "Article")
        conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES(?,?,?,?)", (URL, BODY, STAMP, STAMP))
        conn.execute("INSERT INTO article_ai(url,body_zh,updated_at) VALUES(?,?,?)", (URL, "旧译文", STAMP))
    return reader.app.test_client()


def assert_translation_interrupted(db):
    with db.connect() as conn:
        state = conn.execute("""SELECT status,last_error,attempts,worker_pid,worker_start,claim_id,body_zh
            FROM ai_jobs LEFT JOIN article_ai USING (url) WHERE url=?""", (URL,)).fetchone()
        assert tuple(state) == ("failed", "AI_INTERRUPTED", 1, None, None, None, "旧译文")


@pytest.fixture
def reject_translation_commit(reader):
    with reader.runtime.db.connect() as conn:
        conn.execute("""CREATE TRIGGER interrupt_finish BEFORE UPDATE OF status ON ai_jobs
            WHEN NEW.status='success' BEGIN SELECT RAISE(ABORT, 'test write failure'); END""")


def test_repeated_translation_requests_share_the_active_attempt(reader, translation_client, monkeypatch):
    db = reader.runtime.db
    path = "/api/news/item/detail/retry"
    assert translation_client.post(path, json={"mode": "ai"}).status_code == 200
    assert translation_client.post(path, json={"mode": "ai"}).status_code == 200

    def translate(*args, **kwargs):
        assert translation_client.post(path, json={"mode": "ai"}).status_code == 200
        with db.connect() as conn:
            assert not details.enqueue_ai_job(conn, URL)
            assert conn.execute("SELECT status FROM ai_jobs WHERE url=?", (URL,)).fetchone()[0] == "running"
        return {"body_zh": "新译文"}

    monkeypatch.setattr(details, "generate_news_translation", translate)
    assert reader.runtime.details.process_pending_ai_once()
    assert not reader.runtime.details.process_pending_ai_once()
    with db.connect() as conn:
        assert conn.execute("SELECT body_zh FROM article_ai WHERE url=?", (URL,)).fetchone()[0] == "新译文"


def test_new_article_version_interrupts_only_the_outdated_translation(reader, translation_client, monkeypatch):
    db = reader.runtime.db
    worker = reader.runtime.details
    key = identity_key(URL)
    with db.connect() as conn:
        conn.execute("INSERT INTO news_article_heads VALUES (?, 'item')", (key,))
    assert translation_client.post("/api/news/item/detail/retry", json={"mode": "ai"}).status_code == 200

    def publish_during_translation(*args, **kwargs):
        with db.connect() as conn:
            insert_article_item(conn, "updated", "Updated article")
            conn.execute("UPDATE news_article_heads SET item_id='updated' WHERE identity_key=?", (key,))
            conn.execute("UPDATE article_details SET content='Updated original' WHERE url=?", (URL,))
        return {"body_zh": "过期结果"}

    monkeypatch.setattr(details, "generate_news_translation", publish_during_translation)
    assert worker.process_pending_ai_once()
    assert_translation_interrupted(db)

    translate = Mock(return_value={"body_zh": "新版译文"})
    monkeypatch.setattr(details, "generate_news_translation", translate)
    assert translation_client.post("/api/news/updated/detail/retry", json={"mode": "ai"}).status_code == 200
    assert worker.process_pending_ai_once()
    assert translate.call_args.kwargs["content"] == "Updated original"
    assert not worker.process_pending_ai_once()
    with db.connect() as conn:
        assert conn.execute("SELECT status FROM ai_jobs WHERE url=?", (URL,)).fetchone()[0] == "success"
        assert conn.execute("SELECT body_zh FROM article_ai WHERE url=?", (URL,)).fetchone()[0] == "新版译文"


def test_restart_in_same_process_releases_failed_write_and_allows_http_retry(
    reader, translation_client, reject_translation_commit, monkeypatch
):
    db = reader.runtime.db
    worker = details.DetailWorker(db, reader.runtime.fetcher, threading.Lock())
    results = iter(("未提交的译文", "重试译文"))

    def translate(*args, **kwargs):
        worker.stop_event.set()
        return {"body_zh": next(results)}

    monkeypatch.setattr(details, "generate_news_translation", translate)
    path = "/api/news/item/detail/retry"
    assert translation_client.post(path, json={"mode": "ai"}).status_code == 200
    worker.start_detail_worker()
    try:
        worker.thread.join(10)
        assert not worker.thread.is_alive()
        with db.connect() as conn:
            state = conn.execute("SELECT status,worker_pid,claim_id FROM ai_jobs WHERE url=?", (URL,)).fetchone()
            assert state["status"] == "running" and state["worker_pid"] == os.getpid() and state["claim_id"]
            assert conn.execute("SELECT body_zh FROM article_ai WHERE url=?", (URL,)).fetchone()[0] == "旧译文"
            conn.execute("DROP TRIGGER interrupt_finish")

        worker.start_detail_worker()
        assert_translation_interrupted(db)
        assert translation_client.post(path, json={"mode": "ai"}).status_code == 200
        worker.thread.join(10)
        assert not worker.thread.is_alive()
        with db.connect() as conn:
            assert conn.execute("SELECT status FROM ai_jobs WHERE url=?", (URL,)).fetchone()[0] == "success"
            assert conn.execute("SELECT body_zh FROM article_ai WHERE url=?", (URL,)).fetchone()[0] == "重试译文"
    finally:
        worker.stop_event.set()
        worker.thread.join(10)


@pytest.mark.parametrize("busy_detail_queue", [False, True])
def test_translation_worker_recovers_on_next_poll_after_a_write_error(
    reader, translation_client, reject_translation_commit, monkeypatch, busy_detail_queue
):
    worker = details.DetailWorker(reader.runtime.db, reader.runtime.fetcher, threading.Lock())
    worker.stop_event = Mock(spec=threading.Event)
    worker.stop_event.is_set.side_effect = (False, False, True)
    monkeypatch.setattr(worker, "process_pending_jobs_once", Mock(side_effect=(False, busy_detail_queue)))
    translate = Mock(return_value={"body_zh": "未提交的译文"})
    monkeypatch.setattr(details, "generate_news_translation", translate)
    assert translation_client.post("/api/news/item/detail/retry", json={"mode": "ai"}).status_code == 200
    worker.detail_worker_loop()
    assert_translation_interrupted(reader.runtime.db)
    translate.assert_called_once()


def test_translation_owner_is_read_once_at_worker_start_outside_the_write_lock(reader, monkeypatch):
    db = reader.runtime.db
    worker = details.DetailWorker(db, reader.runtime.fetcher, threading.Lock())
    worker.stop_event = Mock(spec=threading.Event)
    worker.stop_event.is_set.side_effect = (False, False, True)
    events = []

    def lookup_start(pid):
        assert pid == os.getpid()
        with sqlite3.connect(db.path, timeout=0) as writer:
            writer.execute("BEGIN IMMEDIATE")
        events.append("owner")
        return "worker start"

    def poll(owner):
        assert owner == (os.getpid(), "worker start")
        events.append("poll")
        return False

    def translate(*args, **kwargs):
        with db.connect() as conn:
            claim = conn.execute("SELECT worker_pid,worker_start FROM ai_jobs WHERE status='running'").fetchone()
        events.append(tuple(claim))
        return {"body_zh": "译文"}

    monkeypatch.setattr(details, "process_start", lookup_start)
    monkeypatch.setattr(worker, "process_pending_jobs_once", poll)
    monkeypatch.setattr(details, "generate_news_translation", translate)
    with db.connect() as conn:
        for url in (URL, URL + "second"):
            conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES(?,?,?,?)", (url, BODY, STAMP, STAMP))
            details.enqueue_ai_job(conn, url)
    worker.detail_worker_loop()
    owner = (os.getpid(), "worker start")
    assert events == ["owner", "poll", owner, "poll", owner]
    worker.stop_event.wait.assert_not_called()


@pytest.mark.parametrize("version_changed", [False, True])
def test_revoked_translation_cannot_overwrite_a_new_claim_in_the_same_second(reader, monkeypatch, version_changed):
    db = reader.runtime.db
    with db.connect() as conn:
        conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES(?,?,?,?)",
                     (URL, BODY, STAMP, STAMP))
        details.enqueue_ai_job(conn, URL)

    def replaced(*args, **kwargs):
        with db.connect() as conn:
            row = conn.execute("SELECT started_at,claim_id FROM ai_jobs WHERE url=?", (URL,)).fetchone()
            assert row["started_at"] == STAMP and row["claim_id"]
            conn.execute("UPDATE ai_jobs SET claim_id='new-claim' WHERE url=?", (URL,))
            if version_changed:
                conn.execute("INSERT INTO news_article_heads VALUES (?, 'new-version')", (identity_key(URL),))
        return {"body_zh": "旧结果"}

    monkeypatch.setattr(details, "generate_news_translation", replaced)
    assert reader.runtime.details.process_pending_ai_once()
    with db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM article_ai").fetchone()[0] == 0
        assert tuple(conn.execute("SELECT status,claim_id FROM ai_jobs WHERE url=?", (URL,)).fetchone()) == (
            "running", "new-claim")


def test_adapter_failure_inside_success_envelope_is_not_saved(reader, monkeypatch):
    record = {"status": "failed", "error_code": "NETWORK_ERROR", "reason": "fetch failed"}
    monkeypatch.setattr(subprocess, "run", Mock(return_value=cli_response({"ok": True, "data": [record]})))
    queue(reader)
    reader.runtime.details.process_pending_jobs_once()
    assert job(reader)["status"] == "pending"
    assert job(reader)["last_error"] == "NETWORK_ERROR: fetch failed"
    with reader.runtime.db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM article_details").fetchone()[0] == 0


def test_start_worker_recovers_once_before_thread_start(reader, monkeypatch):
    events = []
    worker = Mock()
    worker.start.side_effect = lambda: events.append("start")
    worker.is_alive.return_value = True
    monkeypatch.setattr(reader.runtime.details, "thread", None)
    monkeypatch.setattr(reader.runtime.details, "recover_interrupted_jobs", lambda: events.append("recover"))
    monkeypatch.setattr(threading, "Thread", Mock(return_value=worker))
    reader.runtime.details.start_detail_worker()
    reader.runtime.details.start_detail_worker()
    assert events == ["recover", "start"]


def test_concurrent_workers_cannot_claim_same_job(reader, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    def fetch(url):
        entered.set()
        assert release.wait(5)
        return False, {}, "CONTENT_TOO_SHORT: 0"
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", fetch)
    queue(reader)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(reader.runtime.details.process_pending_jobs_once)
        try:
            assert entered.wait(5)
            assert pool.submit(reader.runtime.details.process_pending_jobs_once).result(timeout=5) is False
        finally:
            release.set()
        assert first.result(timeout=5)
    assert job(reader)["attempts"] == 1


@pytest.mark.parametrize("status", ["failed", "pending", "running"])
@pytest.mark.parametrize("twitter", [False, True])
def test_retry_api_resets_only_finished_jobs(reader, status, twitter):
    url = "https://x.com/example/status/123" if twitter else URL
    with reader.runtime.db.connect() as conn:
        conn.execute("INSERT INTO items(id,source_file,item_order,published_at,date,title,url,created_at,updated_at) VALUES('item','test',1,?,?,?,?,?,?)",
                     (STAMP, STAMP[:10], "Article", url, STAMP, STAMP))
        conn.execute("INSERT INTO detail_jobs(url,status,attempts,last_error,started_at,finished_at,next_attempt_at,worker_pid,updated_at) VALUES(?,?,3,'old',?,?,?,?,?)",
                     (url, status, STAMP, STAMP, STAMP, os.getpid(), STAMP))
        if twitter:
            conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES(?,?,?,?)", (url, BODY, STAMP, STAMP))
    assert reader.app.test_client().post("/api/news/item/detail/retry").status_code == 200
    row = job(reader, url)
    if status == "failed":
        assert row["status"] == "pending" and row["attempts"] == 0
        assert all(row[k] is None for k in ["last_error", "started_at", "finished_at", "next_attempt_at", "worker_pid"])
    else:
        assert row["status"] == status and row["attempts"] == 3 and row["last_error"] == "old"


def test_schema_migration_preserves_legacy_jobs_and_content(reader):
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE detail_jobs(url TEXT PRIMARY KEY,item_id TEXT,source TEXT,status TEXT NOT NULL,attempts INTEGER DEFAULT 0,last_error TEXT,queued_at TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT NOT NULL)")
    conn.execute("INSERT INTO detail_jobs(url,status,attempts,last_error,updated_at) VALUES('old','running',2,'old error',?)", (STAMP,))
    conn.execute("CREATE TABLE ai_jobs(url TEXT PRIMARY KEY,status TEXT NOT NULL,attempts INTEGER DEFAULT 0,last_error TEXT,queued_at TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT NOT NULL)")
    conn.execute("INSERT INTO ai_jobs(url,status,attempts,updated_at) VALUES('old','running',1,?)", (STAMP,))
    apply_schema(conn, reader.runtime.db.schema_path)
    conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES('old',?,?,?)", (BODY, STAMP, STAMP))
    conn.commit()
    apply_schema(conn, reader.runtime.db.schema_path)
    assert conn.execute("SELECT status,attempts,last_error,next_attempt_at,worker_pid FROM detail_jobs").fetchone() == ("running", 2, "old error", None, None)
    assert conn.execute("SELECT status,attempts,worker_pid,worker_start,claim_id FROM ai_jobs").fetchone() == ("running", 1, None, None, None)
    assert conn.execute("SELECT content FROM article_details").fetchone()[0] == BODY
    conn.close()


@pytest.mark.parametrize("table", ["detail_jobs", "ai_jobs"])
@pytest.mark.parametrize("autocommit", [False, pytest.param(True, marks=pytest.mark.skipif(
    not hasattr(sqlite3.Connection, "autocommit"), reason="sqlite3 autocommit requires Python 3.12"))])
def test_enqueue_owns_only_standalone_transactions(reader, table, autocommit):
    db = reader.runtime.db

    def enqueue(conn, url):
        if table == "ai_jobs":
            return details.enqueue_ai_job(conn, url)
        return details.enqueue_detail_job(conn, "item", url, "test")

    with closing(db.connect()) as conn, closing(sqlite3.connect(db.path, timeout=0)) as observer:
        if autocommit:
            conn.autocommit = True
        assert enqueue(conn, URL)
        assert not enqueue(conn, URL)
        assert not conn.in_transaction
        with observer:
            observer.execute("BEGIN IMMEDIATE")
            assert observer.execute(f"SELECT status FROM {table} WHERE url=?", (URL,)).fetchone() == ("pending",)

        conn.execute("BEGIN IMMEDIATE")
        assert enqueue(conn, "another")
        assert not enqueue(conn, URL)
        assert conn.in_transaction
        conn.execute("ROLLBACK")
        assert not observer.execute(f"SELECT 1 FROM {table} WHERE url='another'").fetchone()

        conn.execute(f"""CREATE TRIGGER reject_queue BEFORE INSERT ON {table}
            BEGIN SELECT RAISE(ABORT, 'rejected'); END""")
        with pytest.raises(sqlite3.IntegrityError, match="rejected"):
            enqueue(conn, "another")
        assert not conn.in_transaction
        with observer:
            observer.execute("BEGIN IMMEDIATE")


def test_recovery_checks_each_foreign_process_outside_the_lock_and_rechecks_claims(reader, monkeypatch):
    db = reader.runtime.db
    pid = os.getpid() + 1
    queues = ("detail_jobs", "ai_jobs")
    with db.connect() as conn:
        for table in queues:
            conn.executemany(f"""INSERT INTO {table}(url,status,attempts,worker_pid,worker_start,claim_id,updated_at)
                VALUES(?,'running',1,?,?,?,?)""", [
                    (url, pid, start, "first", STAMP) for url, start in
                    (("interrupted", "old"), ("reclaimed", "old"), ("live", "current"), ("legacy", None))
                ])

    def lookup(foreign_pid):
        assert foreign_pid == pid
        with closing(sqlite3.connect(db.path, timeout=0)) as writer, writer:
            writer.execute("BEGIN IMMEDIATE")
            for table in queues:
                writer.execute(f"UPDATE {table} SET claim_id='second' WHERE url='reclaimed'")
        return "current"

    alive = Mock(return_value=True)
    start = Mock(side_effect=lookup)
    monkeypatch.setattr(details, "_detail_worker_process_alive", alive)
    monkeypatch.setattr(details, "process_start", start)
    assert reader.runtime.details.recover_interrupted_jobs() == 2
    alive.assert_called_once_with(pid)
    start.assert_called_once_with(pid)
    with db.connect() as conn:
        for table, status, attempts in (("detail_jobs", "pending", 1), ("ai_jobs", "failed", 2)):
            row = conn.execute(f"SELECT status,attempts,worker_pid,worker_start,claim_id FROM {table} WHERE url='interrupted'").fetchone()
            assert tuple(row) == (status, attempts, None, None, None)
            running = conn.execute(f"SELECT url,claim_id FROM {table} WHERE status='running'").fetchall()
            assert dict(running) == {"legacy": "first", "live": "first", "reclaimed": "second"}


def test_detail_write_failure_recovers_and_retries_in_the_same_thread(reader, monkeypatch):
    db = reader.runtime.db
    worker = details.DetailWorker(db, reader.runtime.fetcher, threading.Lock())
    queue(reader)
    payload = dict(source="Twitter/X", title="test", author="", published_at=STAMP, content=BODY,
                   content_length=len(BODY), raw_json="{}")
    fetch = Mock(return_value=(True, payload, ""))
    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", fetch)
    with db.connect() as conn:
        conn.execute("""CREATE TRIGGER reject_finish BEFORE UPDATE OF status ON detail_jobs
            WHEN OLD.status='running' AND NEW.status IN ('success','pending') BEGIN SELECT RAISE(ABORT, 'write failure'); END""")

    worker.stop_event = Mock(spec=threading.Event)
    worker.stop_event.is_set.side_effect = (False, False, False, False, True)
    states = []

    def after_poll(seconds):
        row = job(reader)
        states.append((row["status"], row["attempts"], bool(row["claim_id"])))
        if len(states) == 2:
            with db.connect() as conn:
                conn.execute("DROP TRIGGER reject_finish")
        if len(states) == 3:
            advance(reader, monkeypatch, 5)

    worker.stop_event.wait.side_effect = after_poll
    worker.detail_worker_loop()
    assert states == [("running", 1, True), ("running", 1, True), ("pending", 1, False)]
    assert fetch.call_count == 2
    saved = job(reader)
    assert (saved["status"], saved["attempts"], saved["worker_start"]) == ("success", 2, None)


@pytest.mark.parametrize("replace_claim", [False, True])
@pytest.mark.parametrize("fetch_succeeds", [False, True])
def test_detail_writeback_cannot_publish_a_stale_version_or_finish_a_replaced_claim(
    reader, monkeypatch, replace_claim, fetch_succeeds
):
    db = reader.runtime.db
    queue(reader)

    def changed_during_fetch(url):
        with db.connect() as conn:
            claim = conn.execute("SELECT worker_pid,worker_start,claim_id FROM detail_jobs WHERE url=?", (url,)).fetchone()
            assert claim["claim_id"] and (claim["worker_pid"], claim["worker_start"]) == (os.getpid(), "fixture worker start")
            if replace_claim:
                conn.execute("UPDATE detail_jobs SET claim_id='new' WHERE url=?", (url,))
            else:
                conn.execute("INSERT INTO news_article_heads VALUES (?, 'new-version')", (identity_key(url),))
        payload = dict(source="test", title="old", author="", published_at=STAMP, content=BODY,
                       content_length=len(BODY), raw_json="{}")
        return fetch_succeeds, payload, "NETWORK_ERROR: temporary"

    monkeypatch.setattr(reader.runtime.fetcher, "run_opencli_detail", changed_during_fetch)
    assert reader.runtime.details.process_pending_jobs_once()
    row = job(reader)
    assert (row["status"], row["attempts"], row["claim_id"]) == (("running", 1, "new") if replace_claim else ("failed", 1, None))
    if not replace_claim:
        assert row["worker_pid"] is None and row["worker_start"] is None and row["last_error"].startswith("INTERRUPTED:")
    with db.connect() as conn:
        assert not conn.execute("SELECT 1 FROM article_details UNION ALL SELECT 1 FROM ai_jobs").fetchone()


def test_migrate_running_detail_job_twice(tmp_path, reader):
    with closing(sqlite3.connect(tmp_path / "legacy.db")) as conn:
        conn.execute("""CREATE TABLE detail_jobs(url TEXT PRIMARY KEY,item_id TEXT,source TEXT,status TEXT NOT NULL,
            attempts INTEGER,last_error TEXT,queued_at TEXT,started_at TEXT,finished_at TEXT,next_attempt_at TEXT,
            worker_pid INTEGER,auto_translate INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL)""")
        conn.execute("INSERT INTO detail_jobs(url,status,attempts,worker_pid,updated_at) VALUES(?,'running',2,123,?)", (URL, STAMP))
        for _ in range(2):
            apply_schema(conn, reader.runtime.db.schema_path)
        assert conn.execute("SELECT status,attempts,worker_pid,worker_start,claim_id FROM detail_jobs").fetchone() == (
            "running", 2, 123, None, None)


def test_worker_alternates_between_backlogged_queues(reader, monkeypatch):
    worker = details.DetailWorker(reader.runtime.db, reader.runtime.fetcher, threading.Lock())
    worker.stop_event = Mock(spec=threading.Event)
    worker.stop_event.is_set.side_effect = (False, False, False, False, True)
    calls = []
    clock = 0
    monkeypatch.setattr(details, "monotonic", lambda: clock)

    def detail(owner):
        calls.append("detail")
        return True

    def translate(owner):
        nonlocal clock
        clock += 10
        calls.append("translation")
        return True

    monkeypatch.setattr(worker, "process_pending_jobs_once", detail)
    monkeypatch.setattr(worker, "process_pending_ai_once", translate)
    worker.detail_worker_loop()
    assert calls == ["detail", "translation", "detail", "translation"]
    worker.stop_event.wait.assert_not_called()


def test_fetch_cooldown_runs_short_translations_then_waits_only_the_remainder(reader, monkeypatch):
    worker = reader.runtime.details
    clock = 0
    events = []
    stop = threading.Event()
    monkeypatch.setattr(details, "monotonic", lambda: clock)
    monkeypatch.setattr(worker, "stop_event", stop)

    def fetch(owner):
        events.append(("fetch", clock))
        if clock:
            stop.set()
        return True

    def translate(owner):
        nonlocal clock
        if clock >= 1:
            return False
        events.append(("translation", clock))
        clock += 0.5
        return True

    def wait(seconds):
        nonlocal clock
        events.append(("wait", seconds))
        clock += seconds

    monkeypatch.setattr(worker, "process_pending_jobs_once", fetch)
    monkeypatch.setattr(worker, "process_pending_ai_once", translate)
    monkeypatch.setattr(stop, "wait", wait)
    worker.detail_worker_loop()
    assert events == [("fetch", 0), ("translation", 0), ("translation", 0.5), ("wait", 1), ("fetch", 2)]
