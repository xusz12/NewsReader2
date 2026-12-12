from contextlib import closing

from api_fixtures import _setup_agent_api_fixture
from nr import preferences, tasks


def test_empty_queues_only_read_and_do_not_request_credentials(tmp_path, monkeypatch):
    module, _, item, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    runtime = module.runtime
    classification = runtime.jobs.classification
    reports = runtime.jobs.reports
    topics = runtime.jobs.topics
    connect = runtime.db.connect
    with closing(connect()) as conn, conn:
        conn.execute("UPDATE item_classifications SET status='done'")
    statements = []

    def traced():
        conn = connect()
        conn.set_trace_callback(statements.append)
        return conn

    keys = []
    def config(provider="jev"):
        assert not classification.lock._is_owned()
        keys.append(provider)
        return "", "fixture", provider

    monkeypatch.setattr(classification, "config", config)
    monkeypatch.setattr(classification, "backup_config", config)
    classification.configure(8, fallback_enabled=True)
    for owner in (runtime.db, classification, reports, topics):
        monkeypatch.setattr(owner, "connect", traced)
    assert not runtime.details.process_pending_jobs_once()
    assert not runtime.details.process_pending_ai_once()
    assert not reports.claim()
    assert not topics.process_one()
    assert not classification.process_configured()
    assert not keys
    assert not any(sql.startswith("BEGIN") for sql in statements)

    with closing(connect()) as conn, conn:
        conn.execute("UPDATE item_classifications SET status='pending' WHERE item_id=?", (item["id"],))
    assert not classification.process_configured()
    assert keys == ["jev", "openai-decisions", "gemini-decisions"]
    monkeypatch.setattr(preferences, "provider_has_configured_key", lambda provider: bool(config(provider)[0]))
    assert not tasks.decision_service_status(classification)["configured"]
    assert keys[-3:] == ["jev", "openai-decisions", "gemini-decisions"]
