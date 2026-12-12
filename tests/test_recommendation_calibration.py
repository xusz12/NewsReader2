import json
from contextlib import closing
from datetime import timedelta

import pytest

import recommendation_calibration as auto
import recommendation_samples as samples
from test_recommendation_learning import (
    AT,
    MARK,
    OLD,
    INTEREST,
    EMPTY,
    env,
    insert,
    online,
    seed,
    state,
    generate,
    act,
    URL,
)


class Decisions:
    def __init__(self):
        self.calls = []
        self.scores = {}
        self.callback = None

    def validation_identity(self):
        return ["jev", "test"]

    def validation_score(self, title, question, expected):
        self.calls.append(title)
        if self.callback:
            self.callback()
        assert expected == self.validation_identity()
        if title in self.scores:
            return self.scores[title]
        return 0.85 if any(w in title for w in ("固定许可", "交付", "重要", "许可")) else 0.12


@pytest.mark.parametrize(
    "before,after,counts,expected",
    [
        (100, 100, dict(gained=2), "recall"),
        (100, 70, dict(avoided=2), "quieter"),
        (100, 105, dict(gained=2, important_gained=1), "important"),
        (100, 110, dict(gained=2, important_gained=1), "important"),
        (5, 6, dict(gained=2, extra=2), "insufficient_feedback"),
        (5, 6, dict(gained=2), "recall"),
        (0, 0, dict(avoided=2), "quieter"),
        (100, 70, dict(unknown=30), "insufficient_feedback"),
        (100, 70, dict(avoided=2, lost=1), "protected_loss"),
        (0, 20, dict(gained=2), "recall"),
        (20, 0, dict(avoided=2), "quieter"),
        (20, 20, dict(gained=1), "insufficient_feedback"),
    ],
)
def test_gates(before, after, counts, expected):
    assert auto.decision(dict(value=5, retained=5, contrast=2, **counts), before, after) == expected
    assert auto.decision(dict(value=2, contrast=2, gained=2), 0, 1, cold=True) == "cold_start"
    assert auto.decision(dict(value=2, gained=2), 20, 20) == "insufficient_feedback"


def prepare(env, *, cold=False, threshold=False, paused=False, weighted=False):
    db, client, service = env
    seed(db, positives=20, negatives=60)
    now = [AT.timestamp()]
    service.clock = lambda: now[0]
    service.decisions = Decisions()
    fixed = EMPTY if cold else dict(interests=["固定许可"], exclusions=[])
    client.put("/api/settings", json={"recommendations": {"enabled": True}, "recommendation_pinned": fixed})
    if weighted:
        service.runner = lambda *a, **kw: json.dumps(
            dict(interests=[dict(INTEREST, weight=0.61)], exclusions=[], removals=[])
        )
        previous = generate(client, service)["draft"]
        assert act(client, previous["version"]).status_code == 200
        service.runner = lambda *a, **kw: json.dumps(
            dict(interests=[dict(INTEREST, weight=0.6)], exclusions=[], removals=[])
        )
        with closing(db.connect()) as conn, conn:
            for i in range(9):
                insert(conn, f"queued-{i}", f"工程许可第{i}号")
            online.enqueue(conn)
            conn.execute(
                """UPDATE item_recommendations SET status='done',probability=.75,provider='jev',model='test',
                         recommended=1,updated_at=? WHERE item_id LIKE 'queued-%'""",
                (now[0] - 50,),
            )
    draft = generate(client, service)["draft"]
    with closing(db.connect()) as conn, conn:
        conn.execute(
            "UPDATE recommendation_learning_schedule SET scheduled_through=?",
            ((AT - timedelta(days=20)).timestamp(),),
        )
        conn.execute("UPDATE items SET published_at=?,created_at=? WHERE id LIKE 'event-%'", (MARK, OLD))
        conn.execute("UPDATE item_state SET read_at=? WHERE important_at IS NOT NULL", (MARK,))
        conn.execute(
            "UPDATE items SET title='重要'||title WHERE id IN (SELECT item_id FROM item_state WHERE important_at IS NOT NULL)"
        )
        if not cold:
            version = online.state(conn)["version"]
            for row in conn.execute("SELECT id,title FROM items WHERE id LIKE 'event-%'").fetchall():
                pos = row[1].startswith("重要")
                score = 0.58 if threshold and pos else 0.8 if pos else 0.12
                conn.execute(
                    """INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,status,recommended,
                    probability,provider,model,updated_at) VALUES(?,?,?,?,'done',?,?,'jev','test',?)""",
                    (
                        *row,
                        online.fingerprint(row[1]),
                        version,
                        int(score >= 0.6),
                        score,
                        samples.timestamp(MARK) - 2,
                    ),
                )
            conn.execute(
                """UPDATE item_recommendations SET status='done',probability=.8,provider='jev',model='test',
                         recommended=1,updated_at=? WHERE item_id='unread'""",
                (now[0] - 50,),
            )
    if weighted:
        with closing(db.connect()) as conn, conn:
            conn.execute(
                "UPDATE items SET title='核电机构观点'||item_order||id WHERE id LIKE 'event-%' AND title NOT LIKE '重要%'"
            )
            conn.create_function("fingerprint", 1, online.fingerprint)
            conn.execute(
                """UPDATE item_recommendations SET title=i.title,title_hash=fingerprint(i.title)
                FROM items i WHERE item_recommendations.item_id=i.id"""
            )

        def lower(config, prompt, **kwargs):
            rows = json.loads(prompt.splitlines()[-1])["titles"]
            refs = [row["id"] for row in rows if row.get("reliable")][:2]
            return json.dumps(
                dict(interests=[dict(INTEREST, weight=0.6, evidence=refs)], exclusions=[], removals=[])
            )

        service.runner = lower
    service.schedule()
    if paused:

        def stop(*a, **kw):
            client.post(URL + "learning/schedule-pause", json={"paused": True})
            return json.dumps(dict(interests=[INTEREST], exclusions=[], removals=[]))

        service.runner = stop
    assert service.process_one()
    assert state(client)['draft']['version'] == draft['version']
    return db, client, service, now, draft


def arrival(db, now, rows, cold=False):
    with closing(db.connect()) as conn, conn:
        for item, title, prob in rows:
            insert(conn, item, title)
            conn.execute(
                "UPDATE items SET published_at=?,created_at=? WHERE id=?",
                (auto.stamp(now), auto.stamp(now), item),
            )
            if not cold:
                online.enqueue(conn, [item])
                conn.execute(
                    """UPDATE item_recommendations SET provider='jev',model='test',probability=?,recommended=?,
                    updated_at=?,status='done' WHERE item_id=?""",
                    (prob, int(prob >= 0.60), now, item),
                )


def mature(db, now, rows):
    with closing(db.connect()) as conn, conn:
        for item, title, _ in rows:
            mark = auto.stamp(now)
            conn.execute(
                """INSERT INTO item_state(item_id,read_at,important_at,read_surface,read_source,updated_at)
                VALUES(?,?,?,'feed','feed_scroll',?)""",
                (item, mark, mark if '交付' in title else None, mark),
            )


def trigger(service, now):
    for i in range(10):
        if not service.process_one():
            break
        now[0] += 20


def verify(env, *, cold=False, threshold=False):
    db, client, service, now, draft = prepare(env, cold=cold, threshold=threshold)
    assert state(client)["automatic"]["status"] == "checking", state(client)["job"]
    trigger(service, now)
    assert state(client)["automatic"]["status"] == "waiting", state(client)["automatic"]
    now[0] += 100
    items = [
        ("aa", "重要海港1号交付", 0.58),
        ("bb", "重要电厂2号交付", 0.58),
        ("cc", "上周基金仓位3", 0.1),
        ("dd", "城市马拉松4", 0.2),
    ]
    arrival(db, now[0], items, cold)
    now[0] += 5
    trigger(service, now)
    assert state(client)["automatic"]["assessed"] == 4, state(client)["automatic"]
    assert not state(client)["active"]
    now[0] += 30
    mature(db, now[0], items)
    now[0] += auto.WINDOW + 1
    trigger(service, now)
    result = state(client)
    assert result["active"] and result["automatic"]["status"] in ("recall", "cold_start"), result["automatic"]
    assert result["automatic"]["counts"]["gained"] == 2 and result["automatic"]["validation"] <= 32
    assert result["draft"]["version"] == draft["version"] and result["draft"]["rebased"]
    with closing(db.connect()) as conn:
        assert not online.has_work(conn, 1e12)
        assert conn.execute("SELECT recommended FROM item_recommendations WHERE item_id='unread'").fetchone()[
            0
        ]
        assert not conn.execute(
            "SELECT 1 FROM item_recommendations WHERE item_id='aa' AND recommended=1"
        ).fetchone()
    return db, client, service, now, draft, result


@pytest.mark.parametrize("kind", ["rule", "cold", "threshold"])
def test_forward_validation_atomic_switch_and_idempotent_restore(env, kind):
    db, client, service, now, draft, result = verify(env, cold=kind == "cold", threshold=kind == "threshold")
    if kind == "threshold":
        assert not service.decisions.calls
    assert act(client, draft["version"], expected_active=None).status_code == 409
    for _ in range(2):
        assert act(client, "pinned-only", expected_active=result["active"]["version"]).status_code == 200
    assert not state(client)["active"] and state(client)["draft"]["version"] == draft["version"]
    with closing(db.connect()) as conn:
        assert not online.has_work(conn, 1e12)
        assert auto.record(conn)["cooldown_json"]
        if kind != "cold":
            assert tuple(
                conn.execute(
                    "SELECT recommended,probability FROM item_recommendations WHERE item_id='unread'"
                ).fetchone()
            ) == (1, 0.8)


def test_automatic_core_loss_withdraws_and_keeps_draft(env):
    db, client, service, now, draft, result = verify(env)
    now[0] += 100
    rows = [("late", "重要许可5号交付", 0.1)]
    arrival(db, now[0], rows)
    now[0] += 10
    trigger(service, now)
    mature(db, now[0] + 10, rows)
    now[0] += 20
    trigger(service, now)
    assert state(client)["active"] is None and state(client)["automatic"]["status"] == "core_lost"
    assert state(client)["draft"]["version"] == draft["version"]


def test_pause_cancels_generation_and_validation(env):
    db, client, service, now, draft = prepare(env, paused=True)
    assert state(client)["job"]["skip_reason"] == "paused"
    assert not state(client)["automatic"] and not state(client)["active"]


@pytest.mark.parametrize("kind", ["pause", "pinned", "expired", "budget", "off", "route", "evidence"])
def test_stale_or_unaffordable_response_cannot_activate(env, kind):
    db, client, service, now, draft = prepare(env)
    if kind == "pause":
        service.decisions.callback = lambda: client.post(
            URL + "learning/schedule-pause", json={"paused": True}
        )
    if kind == "pinned":
        base = client.get(URL + "pinned").json["edit_base"]
        service.decisions.callback = lambda: client.put(
            URL + "pinned", json=dict(interests=["已改"], edit_base=base)
        )
    if kind == "expired":
        now[0] += 90 * 86400
    if kind == "budget":
        with closing(db.connect()) as conn, conn:
            conn.execute(
                "UPDATE recommendation_calibration SET candidate_json=json_set(candidate_json,'$.budget',0)"
            )
    if kind == "off":
        service.decisions.callback = lambda: client.put(
            "/api/settings", json={"recommendations": {"enabled": False}}
        )
    if kind == "route":
        service.decisions.validation_identity = lambda: ["other", "test"]
    if kind == "evidence":
        with closing(db.connect()) as conn, conn:
            conn.execute("UPDATE item_state SET important_at=NULL")
    trigger(service, now)
    result = state(client)
    assert not result["active"] and result["draft"]["version"] == draft["version"]
    with closing(db.connect()) as conn:
        assert auto.record(conn)["candidate_json"] is None
        if kind in {"expired", "budget", "route", "off"}:
            assert not json.loads(auto.record(conn)["cooldown_json"] or "[]")


@pytest.mark.parametrize("kind", ["restore", "cancel", "late_loss"])
def test_point_change_with_ten_ready_one_frozen_and_manual_draft(env, kind):
    db, client, service, now, draft = prepare(env, weighted=True)
    old = state(client)["active"]
    assert old['learned']['interests'][0]['weight'] == 0.61

    def inventory():
        with closing(db.connect()) as conn:
            frozen = tuple(
                conn.execute("SELECT * FROM item_recommendations WHERE item_id='event-0'").fetchone()
            )
            ready = conn.execute(
                """SELECT item_id,rule_version,probability,recommended FROM item_recommendations
                WHERE (item_id LIKE 'queued-%' OR item_id='unread') AND status='done' ORDER BY item_id"""
            )
            return frozen, list(map(tuple, ready))

    original = inventory()
    assert len(original[1]) == 10
    trigger(service, now)
    items = [
        ("a1", "重要海港1号交付", 0.1),
        ("b1", "重要电厂2号交付", 0.1),
        ("c1", "上周基金仓位3", 0.1),
        ("d1", "城市马拉松4", 0.2),
    ]
    now[0] += 100
    arrival(db, now[0], items)
    now[0] += 5
    trigger(service, now)
    mature(db, now[0] + 30, items)
    now[0] += 31 + auto.WINDOW
    if kind == "late_loss":
        service.decisions.scores["工程许可第0号"] = 0.1

    def preparing():
        assert inventory() == original

    service.decisions.callback = preparing
    assert service.process_one()
    assert inventory() == original
    if kind == "cancel":
        assert client.post(URL + "learning/schedule-pause", json={"paused": True}).status_code == 200
    now[0] += 25
    trigger(service, now)
    service.decisions.callback = None
    result = state(client)
    if kind != "cancel":
        assert result["active"]["learned"]["interests"][0]["weight"] == 0.60
        assert inventory()[0] == original[0] and len(inventory()[1]) == 10
        assert result["automatic"]["prepared"] == 10
        if kind == "restore":
            assert act(client, old["version"], expected_active=result["active"]["version"]).status_code == 200
        else:
            now[0] += 30
            with closing(db.connect()) as conn, conn:
                conn.execute(
                    "INSERT INTO item_state(item_id,read_at,important_at,updated_at) VALUES('queued-0',?,?,?)",
                    (auto.stamp(now[0]),) * 3,
                )
            now[0] += 30
            trigger(service, now)
            assert state(client)["automatic"]["status"] == "core_lost"
            assert inventory()[1][0][3] == 0
    assert state(client)["active"]["version"] == old["version"]
    assert state(client)["draft"]["version"] == draft["version"]
    assert inventory()[0] == original[0] and inventory()[1][1:] == original[1][1:]
    if kind != "late_loss":
        assert inventory() == original


def test_expired_validation_lease_discards_late_result_and_resumes_after_restart(env):
    db, client, service, now, draft = prepare(env)

    def late():
        now[0] += auto.LEASE + 1

    service.decisions.callback = late
    assert not service.process_one()
    service.decisions.callback = None
    assert service.process_one()
    trigger(service, now)
    assert state(client)["automatic"]["status"] == "waiting"
    assert service.decisions.calls.count(service.decisions.calls[0]) == 2 and not state(client)["active"]
    with closing(db.connect()) as conn:
        record = auto.record(conn)
        assert not json.loads(record["cooldown_json"] or "[]")
        assert json.loads(record["candidate_json"])["validation"] == len(service.decisions.calls)
    assert state(client)["draft"]["version"] == draft["version"]


def test_library_copy_cannot_take_original_candidate(env, tmp_path):
    import sqlite3

    db, client, service, now, draft = prepare(env)
    target = tmp_path / "switched.db"
    with closing(db.connect()) as source, closing(sqlite3.connect(target)) as copy:
        source.backup(copy)
        original = auto.record(source)

    def other():
        conn = sqlite3.connect(target)
        conn.row_factory = sqlite3.Row
        return conn

    service.connect = other
    assert not service.process_one()
    with closing(other()) as conn:
        assert auto.record(conn) == original
    assert not service.decisions.calls and not state(client)["active"]


def test_late_evidence_changes_during_preparation_are_rechecked(env):
    db, client, service, now, draft = prepare(env)

    def remove():
        with closing(db.connect()) as conn, conn:
            conn.execute("UPDATE item_state SET important_at=NULL WHERE important_at IS NOT NULL")
        service.decisions.callback = None

    service.decisions.callback = remove
    trigger(service, now)
    assert state(client)["automatic"]["status"] == "evidence_changed"
    assert not state(client)["active"] and state(client)["draft"]["version"] == draft["version"]


def test_finished_monitor_frees_evidence_without_losing_undo(env):
    db, client, service, now, draft, result = verify(env)
    now[0] += 3 * auto.WINDOW + 100
    trigger(service, now)
    with closing(db.connect()) as conn:
        row = auto.record(conn)
        previous = json.loads(row["previous_json"])
        assert row["next_check"] is None and previous["phase"] == "settled"
        assert not any(previous[key] for key in ("cache", "trained", "holdout", "predictions", "evidence"))
        assert previous["decision"]["counts"]["gained"] == 2
    calls = list(service.decisions.calls)
    for paused in (True, False):
        assert client.post(URL + "learning/schedule-pause", json={"paused": paused}).status_code == 200
    with closing(db.connect()) as conn:
        assert auto.record(conn)["next_check"] is None
    assert not auto.run(service) and calls == service.decisions.calls
    assert act(client, "pinned-only", expected_active=result["active"]["version"]).status_code == 200
    assert not state(client)["active"] and state(client)["draft"]["version"] == draft["version"]


def test_lowering_interest_cannot_give_an_exclusion_precedence():
    before = dict(id="core", weight=0.61, rule="项目获批")
    after = dict(before, weight=0.60)
    old = dict(interests=[before], exclusions=[dict(id="other", weight=0.60, rule="项目进展")])
    change = dict(
        after_group="interests",
        before_group="interests",
        before=before,
        after=after,
        evidence=[dict(item_id="a")],
    )
    assert auto.change_one(old, [change], {}, EMPTY, online.compile_rule(EMPTY, old)) is None


@pytest.mark.parametrize("before", range(6))
def test_low_baseline_never_limits_important_recall(before):
    counts = dict(value=2, gained=2, important_gained=2, contrast=2, extra=1)
    assert auto.decision(counts, before, before + 1) == "important"


def proven(env, *, threshold=False):
    db, client, service, now, draft = prepare(env, threshold=threshold)
    trigger(service, now)
    now[0] += 60
    items = [
        ("gain1", "重要海港1号交付", 0.58),
        ("gain2", "重要电厂2号交付", 0.58),
        ("other1", "上周基金仓位3", 0.1),
        ("other2", "城市马拉松4", 0.2),
    ]
    arrival(db, now[0], items)
    now[0] += 5
    trigger(service, now)
    mature(db, now[0] + 30, items)
    now[0] += 31 + auto.WINDOW
    return db, client, service, now, draft


def fill_inventory(db, now, n, same=False):
    arrival(db, now - 20, [(f"large{i}", "项目许可" if same else f"工程许可{i}号", 0.58) for i in range(n)])


def test_empty_inventory_switch_when_validation_already_passed(env):
    db, client, service, now, draft = proven(env)
    with closing(db.connect()) as conn, conn:
        conn.execute(
            "INSERT INTO item_state(item_id,read_at,read_source,updated_at) VALUES('unread',?,'bulk_read',?)",
            (auto.stamp(now[0]),) * 2,
        )
    calls = len(service.decisions.calls)
    trigger(service, now)
    result = state(client)
    assert result["active"] and result["automatic"]["counts"]["inventory"] == 0
    assert len(service.decisions.calls) == calls and result["draft"]["version"] == draft["version"]
    assert act(client, "pinned-only", expected_active=result["active"]["version"]).status_code == 200


@pytest.mark.parametrize("mode", ["threshold", "distinct", "identical"])
def test_large_inventory_budget_counts_only_new_model_calls(env, mode):
    db, client, service, now, draft = proven(env, threshold=mode == "threshold")
    fill_inventory(db, now[0], 300, same=mode == "identical")
    calls = len(service.decisions.calls)
    trigger(service, now)
    result = state(client)
    with closing(db.connect()) as conn, conn:
        row = auto.record(conn)
        assert not json.loads(row["cooldown_json"] or "[]")
        if mode == "distinct":
            assert not result["active"] and result["automatic"]["status"] == "waiting"
            assert row["candidate_json"] and calls == len(service.decisions.calls)
            conn.execute(
                """INSERT INTO item_state(item_id,read_at,read_source,updated_at)
                         SELECT id,?,'bulk_read',? FROM items WHERE id LIKE 'large%'""",
                (auto.stamp(now[0]),) * 2,
            )
        else:
            assert result["active"] and result["automatic"]["counts"]["inventory"] == 301
            assert result["automatic"]["prepared"] == (0 if mode == "threshold" else 2)
            assert (
                conn.execute(
                    "SELECT COUNT(*) FROM item_recommendations WHERE item_id LIKE 'large%' AND recommended=1"
                ).fetchone()[0]
                == 300
            )
            if mode == "threshold":
                assert not service.decisions.calls
            return
    now[0] += 60
    trigger(service, now)
    assert state(client)["active"] and state(client)["draft"]["version"] == draft["version"]


@pytest.mark.parametrize("kind", ["failed", "different_route"])
def test_inventory_gaps_get_new_queue_without_blocking_switch(env, kind):
    db, client, service, now, draft = proven(env)
    fill_inventory(db, now[0], 1)
    with closing(db.connect()) as conn, conn:
        if kind == "failed":
            conn.execute(
                "UPDATE item_recommendations SET status='failed',probability=NULL,recommended=NULL WHERE item_id='large0'"
            )
        else:
            conn.execute("UPDATE item_recommendations SET provider='other' WHERE item_id='large0'")
        insert(conn, 'empty', '   ')
        insert(conn, 'video', '视频标题')
        conn.execute(
            "UPDATE items SET url='https://www.bloomberg.com/news/videos/2026-11-13/anything' WHERE id='video'"
        )
    trigger(service, now)
    result = state(client)
    assert result["active"] and result["draft"]["version"] == draft["version"]
    with closing(db.connect()) as conn:
        assert [r[0] for r in conn.execute("SELECT item_id FROM recommendation_due")] == ["large0"]
        assert online.has_work(conn, now[0], "large0")
        assert not conn.execute(
            "SELECT 1 FROM item_recommendations WHERE item_id IN ('empty','video')"
        ).fetchall()


@pytest.mark.parametrize("code", ["http_429", "http_503", "network_error"])
def test_validation_retries_transient_failure_within_budget(env, code):
    import news_classification as classification

    db, client, service, now, draft = prepare(env)
    decisions = service.decisions
    attempts = []

    def run(title, key, model, **options):
        attempts.append(title)
        if len(attempts) == 1:
            raise classification.ClassificationError(code, retryable=code != "http_429", retry_after=35)
        value = decisions.validation_score(title, options["recommendation"], ["jev", "test"])
        return dict(_recommendation_result=dict(provider="jev", model="test", noul=value))

    service.decisions = classification.Service(
        db.connect, lambda: ("key", "test", "jev"), runner=run, clock=lambda: now[0]
    )
    assert service.process_one()
    now[0] += 20
    assert not service.process_one() and len(attempts) == 1
    now[0] += 40
    trigger(service, now)
    with closing(db.connect()) as conn:
        row = auto.record(conn)
        assert not json.loads(row["cooldown_json"] or "[]") and row["candidate_json"]
        data = json.loads(row["candidate_json"])
        assert data["validation"] == len(attempts) and attempts.count(attempts[0]) == 2
        assert not data["pending"] and state(client)["automatic"]["status"] == "waiting"


def test_ambiguous_neighbor_does_not_mask_core_loss_in_monitor(env):
    db, client, service, now, draft, result = verify(env)
    now[0] += 100
    rows = [("late", "重要许可5号交付", 0.1), ("neighbor", "重要许可5号最新进度", 0.1)]
    arrival(db, now[0], rows)
    now[0] += 10
    trigger(service, now)
    mature(db, now[0] + 10, rows)
    now[0] += 20
    trigger(service, now)
    assert not state(client)["active"] and state(client)["automatic"]["status"] == "core_lost"


def test_retry_limit_releases_candidate_without_cooling_rule(env):
    db, client, service, now, draft = prepare(env)

    def always_fails():
        raise BlockingIOError("network_error")

    service.decisions.callback = always_fails
    for _ in range(auto.RETRY_LIMIT + 3):
        service.process_one()
        now[0] += 180
    assert len(service.decisions.calls) == auto.RETRY_LIMIT + 1
    assert state(client)["automatic"]["status"] == "validation_failed"
    with closing(db.connect()) as conn:
        row = auto.record(conn)
        assert not row["candidate_json"] and not row["next_check"] and not row["cooldown_json"]


def test_route_change_after_switch_can_still_expire_and_undo(env):
    db, client, service, now, draft, result = verify(env)
    service.decisions.validation_identity = lambda: ["other", "model"]
    now[0] += 3 * auto.WINDOW + 1
    trigger(service, now)
    with closing(db.connect()) as conn:
        row = auto.record(conn)
        assert not row["next_check"] and not row["cooldown_json"]
        assert json.loads(row["previous_json"])["phase"] == "settled"
    assert act(client, "pinned-only", expected_active=result["active"]["version"]).status_code == 200


def test_newly_recommended_skip_counts_as_extra_noise():
    row = dict(positive=False, reliable=True, quadrant="FP", members=["item"], opportunity=True)
    counts = auto.aggregate([(row, False, True)])
    assert counts["extra"] == counts["skips"] == 1 and not counts["avoided"]


def test_later_reprint_cannot_hide_already_observed_core_loss(env):
    db, client, service, now, draft, result = verify(env)
    now[0] += 100
    rows = [("early", "重要海上项目第58号交付", 0.1)]
    arrival(db, now[0], rows)
    now[0] += 10
    trigger(service, now)
    mature(db, now[0] + 10, rows)
    now[0] += 30
    arrival(db, now[0], [("later", "重要海上项目第58号交付！", 0.8)])
    now[0] += 5
    trigger(service, now)
    assert state(client)["automatic"]["status"] == "core_lost"


def test_large_switch_keeps_room_to_monitor_future_core_losses(env):
    db, client, service, now, draft = proven(env)
    fill_inventory(db, now[0], 300, same=True)
    trigger(service, now)
    assert state(client)["active"]
    now[0] += 100
    rows = [("late", "重要许可92号交付", 0.1)]
    arrival(db, now[0], rows)
    now[0] += 10
    trigger(service, now)
    mature(db, now[0] + 10, rows)
    now[0] += 20
    trigger(service, now)
    assert not state(client)["active"] and state(client)["automatic"]["status"] == "core_lost"
    assert state(client)["draft"]["version"] == draft["version"]


@pytest.mark.parametrize("monitoring,late", [(False, True), (True, True), (False, False)])
def test_reprint_only_keeps_unchanged_evidence_after_discovery(env, monitoring, late):
    if monitoring:
        db, client, service, now, draft, _ = verify(env)
    else:
        db, client, service, now, draft = prepare(env)
        trigger(service, now)
    key = "previous_json" if monitoring else "candidate_json"
    with closing(db.connect()) as conn, conn:
        ref = json.loads(auto.record(conn)[key])["evidence"][0]
        insert(conn, "late-copy", ref["title"])
        conn.execute(
            "UPDATE items SET created_at=?,published_at=? WHERE id='late-copy'",
            (auto.stamp(now[0]) if late else OLD, MARK),
        )
        conn.execute(
            "UPDATE item_state SET updated_at=? WHERE item_id=?", (auto.stamp(now[0]), ref["item_id"])
        )
    now[0] += 5
    trigger(service, now)
    with closing(db.connect()) as conn:
        row = auto.record(conn)
        assert bool(row[key]) == late
        assert not json.loads(row["cooldown_json"] or "[]")
    if not late:
        assert state(client)["automatic"]["status"] == "evidence_changed"
    assert bool(state(client)["active"]) == monitoring
    assert state(client)["draft"]["version"] == draft["version"]
