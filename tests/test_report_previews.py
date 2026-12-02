"""Manual tests reuse the production pipeline, without advancing its schedule."""
from contextlib import closing
import json
import uuid

import pytest

import periodic_reports as pr
from test_periodic_reports import db, news, due, runner, SETTINGS


@pytest.fixture
def service(db, monkeypatch):
    monkeypatch.setattr(pr, "now", lambda: pr.local("2026-10-30T16:00:00+08:00"))
    return pr.Service(db, lambda: SETTINGS, runner=runner)


def seed_trial(service, kind="morning"):
    period = next(p for p in pr.preview_periods(schedule=pr.report_schedule.Schedule(service.settings())) if p["kind"] == kind)
    ident = uuid.uuid4().hex
    config = pr.report_model.configuration(service.settings(), resolve=False, feature=pr.report_model_feature(kind))
    with closing(service.connect()) as conn, conn:
        conn.execute("""INSERT INTO periodic_reports(id,edition_key,kind,title,period_start,period_end,scheduled_at,
            created_at,updated_at,config_json) VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (ident, "trial:" + ident, kind, period["title"], period["period_start"], period["period_end"],
             period["scheduled_at"], pr.stamp(pr.now()), pr.stamp(pr.now()), json.dumps(config)))
        return pr.serialize(conn.execute("SELECT * FROM periodic_reports WHERE id=?", (ident,)).fetchone())


def test_offers_complete_periods_without_waiting_for_schedule(service, db):
    options = {p["kind"]: p for p in pr.preview_periods(schedule=pr.report_schedule.Schedule(service.settings()))}
    assert set(options) == set(pr.KINDS)
    assert options["morning"]["scheduled_at"] == "2026-10-30T08:30:00+08:00"
    assert options["noon"]["scheduled_at"] == "2026-10-30T14:30:00+08:00"
    assert options["evening"]["scheduled_at"] == "2026-10-29T21:30:00+08:00"
    assert options["weekly"]["period_start"] == "2026-10-19T00:00:00+08:00"
    assert options["weekly"]["period_end"] == "2026-10-26T00:00:00+08:00"
    assert options["monthly"]["period_start"] == "2026-09-01T00:00:00+08:00"
    with closing(db()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM periodic_reports").fetchone()[0] == 0


@pytest.mark.parametrize("kind,at", [("weekly", "2026-11-02T07:00:00+08:00"), ("monthly", "2026-11-01T07:00:00+08:00")])
def test_completed_week_or_month_can_be_tested_before_0830(service, monkeypatch, kind, at):
    monkeypatch.setattr(pr, "now", lambda: pr.local(at))
    row = seed_trial(service, kind)
    assert pr.local(row["period_end"]) < pr.now() < pr.local(row["scheduled_at"])


def test_trial_uses_published_news_for_full_window_even_before_activation(service, db):
    with closing(db()) as conn:
        before = tuple(conn.execute("SELECT * FROM periodic_report_meta").fetchone())
    calls = []
    def refresh():
        calls.append("refresh")
        with closing(db()) as conn: news(conn, "newly-indexed", "2026-10-30T07:00:00+08:00")
    def model(config, prompt): calls.append("model"); return runner(config, prompt)
    refresh()
    calls.clear()
    service.runner = model
    row = seed_trial(service)
    assert row["status"] == "pending" and row["is_preview"]
    assert service.run_one()
    with closing(db()) as conn:
        job = conn.execute("SELECT * FROM periodic_reports WHERE id=?", (row["id"],)).fetchone()
        assert job["status"] == "done"
        snapshot = pr.stored_snapshot(conn, job)
        assert snapshot["period_start"] == "2026-10-29T21:30:00+08:00"
        assert [s["id"] for s in snapshot["sources"]] == ["newly-indexed"]
        assert tuple(conn.execute("SELECT * FROM periodic_report_meta").fetchone()) == before
        assert conn.execute("SELECT COUNT(*) FROM item_state").fetchone()[0] == 0
    assert calls == ["model", "model"]


def test_restart_keeps_requested_intraday_trial_and_skips_automatic_intraday(service, db):
    automatic = due(db)
    manual = seed_trial(service)
    with closing(db()) as conn:
        pr.enqueue_due(conn, pr.now(), intraday_since=pr.now())
        assert conn.execute("SELECT status FROM periodic_reports WHERE id=?", (manual["id"],)).fetchone()[0] == "pending"
        assert conn.execute("SELECT status FROM periodic_reports WHERE id=?", (automatic["id"],)).fetchone()[0] == "skipped"


def test_delete_trial_cleans_only_its_steps_and_protects_formal_reports(service, db):
    formal = due(db)
    preview = seed_trial(service)
    token = service.manual_options()["database_token"]
    with closing(db()) as conn, conn:
        conn.execute("INSERT INTO periodic_report_steps VALUES (?, 'step', '{}')", (preview["id"],))
    with pytest.raises(ValueError, match="report_database_changed"):
        service.delete(preview["id"], "different-database")
    service.delete(preview["id"], token)
    with closing(db()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM periodic_report_steps").fetchone()[0] == 0
        assert conn.execute("SELECT id FROM periodic_reports").fetchone()[0] == formal["id"]


def test_cannot_delete_running_trial(service):
    preview = seed_trial(service)
    assert service.claim()["id"] == preview["id"]
    with pytest.raises(ValueError, match="report_delete_running"):
        service.delete(preview["id"], service.manual_options()["database_token"])
