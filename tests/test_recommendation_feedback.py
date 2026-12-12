import json
from contextlib import closing
from datetime import timedelta

import pytest

import recommendation_samples as samples
import recommendation_rules as rules
import recommendation_events as events
from test_recommendation_learning import AT, EMPTY, MARK, OLD, env, insert, online


def story(
    conn,
    key,
    title,
    match=None,
    *,
    read=MARK,
    mark=None,
    surface="recommended",
    source="feed_scroll",
    lag=-10,
):
    insert(conn, key, title)
    conn.execute("UPDATE items SET created_at=?,published_at=? WHERE id=?", (OLD, MARK, key))
    if read:
        conn.execute(
            """INSERT INTO item_state(item_id,read_at,read_surface,read_source,important_at,updated_at)
                VALUES(?,?,?,?,?,?)""",
            (key, read, surface, source, mark, MARK),
        )
    if match is not None:
        conn.execute(
            """INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,status,recommended,updated_at)
            VALUES (?,?,?,'stable','done',?,?)""",
            (key, title, online.fingerprint(title), match, samples.timestamp(MARK) + lag),
        )


@pytest.mark.parametrize("chosen,expected", [(True, "TP"), (False, "FN"), (None, "unknown")])
def test_multisource_coverage_and_first_discovery(env, chosen, expected):
    with closing(env[0].connect()) as conn:
        story(conn, "a", "宁德时代宣布在匈牙利建设电池工厂", chosen, read=None)
        story(conn, "b", "宁德时代在匈牙利新建电池厂", False, mark=MARK, surface="feed")
        story(conn, "c", "匈牙利迎来宁德时代电池厂建设", False, surface="feed")
        rows = samples.read_samples(conn, OLD, AT.isoformat(), False)
        assert len(rows) == 1 and rows[0]["members"] == ["a", "b", "c"]
        assert rows[0]["quadrant"] == expected and rows[0]["important"] and not rows[0]['reliable']
        conn.execute("UPDATE item_recommendations SET recommended=1")
        assert samples.read_samples(conn, OLD, AT.isoformat(), False)[0]["quadrant"] == "TP"


@pytest.mark.parametrize(
    "first,second",
    [
        ("建设项目获批", "建设项目未获批"),
        ("建设项目启动", "建设项目暂停"),
        ("合作项目取消", "合作项目恢复"),
        ("一季度营收10亿元", "二季度营收10亿元"),
        ("营收10亿元", "营收10万元"),
        ("核电项目延期", "调查披露核电项目延期原因"),
        ("工厂暂停生产", "工厂暂停生产后重新启动"),
    ],
)
def test_fact_changes_survive_same_url(first, second):
    def key(title):
        return events.features(dict(title="上海新建产业园区" + title, published=1, url="https://example.com"))

    assert events.compare(key(first), key(second)) != 2


def test_first_open_delayed_marks_withdrawals_and_no_false_misses(env):
    with closing(env[0].connect()) as conn:
        story(conn, 'p', '远洋航运成本上升', 1)
        story(conn, 'q', '手机销售预期改善', 1, source='feed_end')
        story(conn, 'r', '近海风电项目批复', 0, lag=0, mark=MARK, surface='feed')
        story(conn, 's', '天然气价格数据', 1, surface=None)
        story(conn, 't', '投行点评机构持仓', 1, surface="feed")
        story(conn, 'u', '海洋调查新结论', 1)
        conn.execute("UPDATE item_state SET first_opened_at=? WHERE item_id='u'", (MARK,))

        def current(after=AT, before=OLD):
            return {r["item_id"]: r for r in samples.read_samples(conn, before, after.isoformat(), False)}

        assert set(current(AT - timedelta(days=5))) == {"r"}
        assert set(current(before=(AT - timedelta(days=4)).isoformat())) == {"p", "t"}
        assert current()['p']['quadrant'] == "FP" and current()['t']['quadrant'] == "unknown"
        assert current()['r']['quadrant'] == "unknown"
        conn.execute(
            "UPDATE item_state SET favorite_at=? WHERE item_id='p'", ((AT - timedelta(days=1)).isoformat(),)
        )
        assert current()['p']['quadrant'] == "TP" and current()['p']['favorite']
        conn.execute("UPDATE item_state SET favorite_at=NULL,last_withdrawn_at=? WHERE item_id='p'", (MARK,))
        assert 'p' not in current()


def example(i, signal, **extra):
    return dict(
        dict(
            item_id=str(i),
            event=str(i),
            title='宁德时代' + '影响' * 55 + str(i),
            source="测试",
            category="行业",
            version="v",
            signal=signal,
            positive=signal in samples.POSITIVE,
            at=1,
            uncertain=False,
            reliable=signal == 'unmarked',
            quadrant="TP" if signal in samples.POSITIVE else "FP",
        ),
        **extra,
    )


def test_balanced_examples_utf8_real_pairs_and_counts():
    rows = [example(i, "confirmed_value") for i in range(150)]
    rows += [
        example(200, "title_interest", quadrant="FN"),
        example(201, "unmarked", title="宁德时代目标价调高"),
    ]
    stats, picks = samples.select(rows, {})
    assert stats["selected"]["title_interest"] == 1
    assert any(r['quadrant'] == 'FN' for r in picks.values())
    rows += [example(i, "title_interest") for i in range(202, 260)]
    stats, picks = samples.select(rows, {})
    assert stats["selected"] == {"confirmed_value": 100, "title_interest": 50, "unmarked": 1}
    material, shown = rules.prompt_material(EMPTY, EMPTY, stats, picks)
    assert stats["sent"]["title_interest"] and stats["sent"]["confirmed_value"]
    assert stats["sent_bytes"]["positive"] <= 32000 and stats["sent_bytes"]["negative"] <= 40000
    assert stats["pairs"] == 1 and len([e for e in material["titles"] if e.get('pair')]) == 2
    assert "200" in {row["item_id"] for row in shown.values()}
    assert stats["marked_rate"] == round(209 / 210, 4)
    after, _ = samples.select(rows + [example(500, 'historical_unmarked')], {})
    assert after["marked_rate"] == stats["marked_rate"]


def test_distinct_evidence_rewrite_and_deletion_guards():
    items = dict(
        P=example(1, "confirmed_value"),
        H=example(2, "historical_unmarked"),
        A=example(3, "unmarked", title="券商调整芯片股目标价"),
        B=example(4, "unmarked", title="机构上调车企目标价"),
        C=example(5, "unmarked", event='3', title="芯片股目标价调整"),
        D=example(6, "unmarked", title="汽车工厂投产"),
    )

    def change(refs, weight=0.5, active=EMPTY, group="exclusions"):
        proposal = dict(**EMPTY, removals=[])
        row = dict(id="x", reason="反向核对", evidence=refs)
        if group != "removals":
            row.update(rule="仅目标价调整", weight=weight)
        proposal[group] = [row]
        return rules.validated_changes(json.dumps(proposal), active, rules.decayed(active, "2", "1"), items)

    old = dict(id="x", rule="观点", weight=0.8, reason="从前")
    for refs, weight in [
        (["H"], 1),
        (["A"], 0.4),
        (["A", "C"], 0.4),
        (["A", "D"], 0.4),
        (["P"], 0.4),
        (["A", "B"], 0.51),
    ]:
        with pytest.raises(ValueError):
            change(refs, weight)
    for weight in (0.4, 0.6, 0.7):
        with pytest.raises(ValueError):
            change(["P"], weight, dict(interests=[], exclusions=[old]))
    for kind in ("removals", "exclusions"):
        with pytest.raises(ValueError):
            change(["H"], 0.4, dict(interests=[old], exclusions=[]), kind)
    assert change(["A", "B"])[0]['exclusions'][0]['weight'] == 0.5


@pytest.mark.parametrize('weight', [0.6, 0.7])
def test_adjustment_compares_with_live_weight_not_only_decay(weight):
    row = dict(id='core', rule='券商目标价调整', reason='核对实际影响', weight=0.8)
    samples = dict(
        P=example(1, 'confirmed_value', title='券商目标价调整'),
        A=example(2, 'unmarked', title='机构调整芯片股目标价'),
        B=example(3, 'unmarked', title='券商调整车企目标价'),
    )
    for group in ('interests', 'exclusions'):
        active = {**EMPTY, group: [row]}
        baseline = rules.decayed(active, '2', '1')
        supported, opposite = (['A', 'B'], ['P']) if group == 'interests' else (['P'], ['A', 'B'])

        def adjust(refs):
            item = dict(row, weight=weight, evidence=refs)
            answer = json.dumps({**EMPTY, group: [item], 'removals': []})
            return rules.validated_changes(answer, active, baseline, samples)

        with pytest.raises(ValueError):
            adjust(opposite)
        assert adjust(supported)[0][group][0]['weight'] == weight


def test_legacy_later_signals_are_independent_of_historical_contrasts(env):
    with closing(env[0].connect()) as conn, conn:
        for key, title in (("open", "海外订单"), ("done", "港口建设"), ("bulk", "地铁运行")):
            story(conn, key, title, surface="feed")
        conn.execute("UPDATE item_state SET read_later_at=? WHERE item_id='open'", (MARK,))
        conn.execute("UPDATE item_state SET read_later_done_at=? WHERE item_id IN ('done','bulk')", (MARK,))
        conn.execute("UPDATE item_state SET read_later_completion='bulk' WHERE item_id='bulk'")
        batch = AT - timedelta(days=5)
        for i in range(10):
            key = "batch" + str(i)
            story(conn, key, f"批量完成{i}")
            stamp = (batch if i < 5 else batch.replace(tzinfo=None)).isoformat()
            conn.execute("UPDATE item_state SET read_later_done_at=? WHERE item_id=?", (stamp, key))
        window = (conn, (AT - timedelta(days=90)).isoformat(), AT.isoformat())
        ordinary = samples.read_samples(*window, False)
        assert [row["item_id"] for row in ordinary] == ["open"]
        assert ordinary[0]["signal"] == "title_interest" and ordinary[0]["at"] == samples.timestamp(MARK)
        for historical in (True, False):
            rows, info = samples.events(*window, historical=historical, include_legacy_later=True)
            assert {row["item_id"] for row in rows} == {"open", "done"}
            assert all(row["signal"] == "title_interest" for row in rows)
            assert info["excluded"]["legacy_batch"] == 11
            assert next(row for row in rows if row["item_id"] == "done")["legacy_later"]
        assert not conn.execute("SELECT 1 FROM item_state WHERE read_later_joined_at IS NOT NULL").fetchone()


@pytest.mark.parametrize(
    "amount,number", [("十亿", "10亿"), ("两千三百万", "2300万"), ("一百零二亿", "102亿")]
)
def test_investment_amounts_in_chinese_merge_without_losing_units(amount, number):
    def value(text):
        return events.features(dict(title=text, published=1))

    a = value(f"宁德时代斥资{amount}元在匈牙利建设电池厂")
    b = value(f"宁德时代总投资{number}元在匈牙利建设电池厂")
    assert a["facts"] == b["facts"] and events.compare(a, b) == 2
    assert events.compare(a, value("宁德时代总投资10万元在匈牙利建设电池厂")) == 0


@pytest.mark.parametrize(
    "own,other,expected", [(False, False, "FN"), (False, True, "unknown"), (True, True, "TP")]
)
def test_uncertain_neighbor_only_disqualifies_unmarked_event(env, own, other, expected):
    import recommendation_calibration as auto

    with closing(env[0].connect()) as conn:
        story(conn, "p", "华北风力发电工程获批", own, mark=MARK, surface="feed")
        story(conn, "n", "华北风力发电工程的各方报道", other, surface="recommended" if other else "feed")
        story(conn, "m", "风力发电机构上调目标价", True)
        rows = samples.read_samples(conn, OLD, AT.isoformat(), False)
        assert {row["item_id"] for row in rows} == {"p", "m"}
        positive = next(row for row in rows if row["item_id"] == "p")
        assert positive["important"] and not positive["uncertain"] and positive["quadrant"] == expected
        fit, held = auto.partition(rows)
        assert positive in fit + held
        assert samples.select(rows, {})[1]["S1"]["pair"]
        assert auto.aggregate([(positive, True, False)])["core_lost"] == 1
