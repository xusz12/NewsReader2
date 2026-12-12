import io
import json
import sqlite3
from contextlib import closing

import pytest

import decision_protocol
import news_classification as classification
import news_recommendations as recommendations
from database_schema import apply_schema
from legacy_news_seed import confirm_all_read
from test_news_classification import ROOT, api, classification_api, insert, response
from test_news_collection import service
from test_news_summaries import create, setup, wait


PINNED = {"interests": ["模型发布"], "exclusions": ["融资"]}
ANSWER = {"noul": .6, "provider": "jev", "model": "test", "usage": {"input_tokens": 10}}


def enable(client, pinned=PINNED):
    data = client.put("/api/settings", json={"recommendations": {"enabled": True}, "recommendation_pinned": pinned})
    assert data.status_code == 200


def test_compiled_rules_separate_interests_and_exclusions_by_priority():
    learned = {
        "interests": [{"rule":"新建机组获批", "weight":.6}, {"rule":"开始商运", "weight":1}],
        "exclusions": [{"rule":"重复转载", "weight":.6}],
    }
    compiled = recommendations.compile_rule(PINNED, learned)
    question = compiled["question"]
    yes, no = question["criteria"]["true"], question["criteria"]["false"]
    assert question["type"] == "noul"
    assert yes.index("模型发布") < yes.index("开始商运") < yes.index("新建机组获批")
    assert no.index("融资") < no.index("重复转载") and "默认不推荐" in no
    assert "模型发布" not in no and "重复转载" not in yes and "未命中下列任何排除条件时推荐" not in yes
    order = question["instructions"]
    assert order.index("固定排除最优先") < order.index("命中固定关注即推荐") < order.index("最高权重学习条件")
    assert "同权重排除优先" in order
    equivalent = {**learned, "interests":[dict(rule, weight=float(rule["weight"]), reason="变更理由", evidence=["S1"])
                                         for rule in reversed(learned["interests"])]}
    assert recommendations.compile_rule(PINNED, equivalent) == compiled
    equivalent["interests"][0]["weight"] = .7
    assert recommendations.compile_rule(PINNED, equivalent)["version"] != compiled["version"]
    empty = {"interests":[], "exclusions":[]}
    assert recommendations.compile_rule(empty, empty) is None
    fixed = {"interests":[], "exclusions":["商业广告"]}
    pure = recommendations.compile_rule(fixed, empty)["question"]
    assert "未命中下列任何排除条件时推荐" in pure["criteria"]["true"]
    assert "商业广告" in pure["criteria"]["false"] and "学习" not in str(pure)
    single = recommendations.compile_rule({"interests":["许可"], "exclusions":[]})["question"]
    assert "许可" in single["criteria"]["true"] and "固定排除" not in str(single) and "学习" not in str(single)


def test_compiler_upgrade_requeues_unread_and_freezes_scores_at_first_read(api):
    module, client = api
    fixed = {"interests":["核电进展"], "exclusions":["足球行情"]}
    old_version = "acce7fe7ee357a89fad4d070c8cc2fa766d85c57c345e65edc5eddfd23f8c4f7"
    enable(client, fixed)
    with closing(module.runtime.db.connect()) as conn:
        with conn:
            conn.execute("UPDATE recommendation_pinned SET rule_version=?", (old_version,))
            conn.execute("""UPDATE item_recommendations SET rule_version=?,status='done',recommended=1,probability=.87,
                provider='jev',model='old',attempts=1,updated_at=1234""", (old_version,))
        assert client.post("/api/news/mark-read-by-ids", json={"source":"feed_scroll","item_ids":["n00"]}).status_code == 200
        def record(key):
            return dict(conn.execute("SELECT * FROM item_recommendations WHERE item_id=?", (key,)).fetchone())
        frozen = record("n00")
        module.ensure_db()
        current = recommendations.compile_rule(fixed)["version"]
        queued = record("n01")
        assert current != old_version and recommendations.state(conn)["version"] == current
        assert record("n00") == frozen and recommendations.claim(conn, "n00") is None
        assert queued["rule_version"] == current and queued["status"] == "pending"
        assert queued["probability"] is queued["recommended"] is None
        for key, score in [("n01", .60), ("n02", .5999)]:
            job = recommendations.claim(conn, key)
            assert recommendations.finish(conn, job, {**ANSWER, "noul":score}, None)
            assert record(key)["recommended"] == (key == "n01")
        completed = record("n01")
        module.ensure_db()
        assert record("n00") == frozen and record("n01") == completed


def test_read_source_migration_and_first_acknowledgement(api):
    module, client = api
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("ALTER TABLE item_state DROP COLUMN read_source")
        conn.execute("INSERT INTO item_state(item_id,read_at,updated_at) VALUES('n00','old','old')")
        for _ in range(2):
            apply_schema(conn, ROOT / "schema.sql")
    endpoint = "/api/news/mark-read-by-ids"
    for index, source in enumerate(("feed_scroll", "topic_view", "report_read"), start=1):
        assert client.post(endpoint, json={"item_ids": ["n00", f"n0{index}"], "source": source}).status_code == 200
    client.post(endpoint, json={"item_ids": ["n04"]})
    assert client.post(endpoint, json={"item_ids": ["n05"], "source": "bulk_read"}).status_code == 400
    client.patch("/api/news/n05/state", json={"favorite": False})
    client.patch("/api/news/n06/state", json={"important": True})
    client.patch("/api/news/n00/state", json={"favorite": True})
    confirm_all_read(client, json={"read_filter": "unread"})
    with closing(module.runtime.db.connect()) as conn:
        values = dict(conn.execute("SELECT item_id,read_source FROM item_state"))
        assert [values[f"n0{i}"] for i in range(8)] == [
            None, "feed_scroll", "topic_view", "report_read", "unknown", "bulk_read", "action", "bulk_read"]
        assert conn.execute("SELECT read_at FROM item_state WHERE item_id='n00'").fetchone()[0] == "old"


def test_summary_records_only_new_read_sources(setup):
    path, _, service, *_ = setup
    assert wait(service, create(service)["id"])["status"] == "completed"
    with closing(sqlite3.connect(path)) as conn:
        assert dict(conn.execute("SELECT item_id,read_source FROM item_state")) == {"1":"summary", "2":"summary", "3":None}


def test_newly_published_news_enters_the_current_queue_once(service):
    with closing(service.connect()) as conn, conn:
        recommendations.configure(conn, True, PINNED)
    service.request()
    assert service.collect_once() and service.translate_once() and service.publish_once()
    assert not service.publish_once()
    with closing(service.connect()) as conn:
        job = recommendations.claim(conn)
        assert job["rule_version"] == recommendations.compile_rule(PINNED)["version"]
        assert job["title_hash"] == classification.fingerprint(job["title"])
        assert recommendations.finish(conn, job, {**ANSWER, "noul": .59}, None)
        assert not recommendations.enqueue(conn, [job["item_id"]])
        assert conn.execute("SELECT recommended FROM item_recommendations").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM detail_jobs").fetchone()[0] == 0


def test_settings_queue_versions_and_frozen_history(api):
    module, client = api
    endpoint = "/api/recommendations/pinned"
    assert client.get(endpoint).json["pinned"] == {"interests": [], "exclusions": []}
    assert client.get("/api/settings").json["recommendations"] == {"enabled": False, "learning_interval_months": 2}
    assert client.put(endpoint, json={"interests": "bad", "exclusions": []}).status_code == 400
    assert client.put("/api/settings", json={"recommendations": {"enabled": 1}}).status_code == 400
    enable(client, {"interests": [], "exclusions": []})
    assert not any(client.get("/api/recommendations/progress").json[key] for key in ("pending","running","done","failed"))
    client.patch("/api/news/n00/state", json={"favorite": True})
    assert client.put(endpoint, json=PINNED).json["pinned"] == PINNED
    assert client.get("/api/recommendations/progress").json["pending"] == 35
    with closing(module.runtime.db.connect()) as conn:
        job = recommendations.claim(conn, "n01")
        assert recommendations.finish(conn, job, ANSWER, None)
        in_flight = recommendations.claim(conn, "n02")
        late = recommendations.claim(conn, "n03")
        client.post("/api/news/mark-read-by-ids", json={"item_ids":["n01","n03"], "source":"feed_scroll"})
        assert not recommendations.finish(conn, late, ANSWER, None)
        frozen = list(map(tuple, conn.execute("SELECT * FROM item_recommendations WHERE item_id IN ('n01','n03') ORDER BY item_id")))
        assert client.put(endpoint, json={"interests": [], "exclusions": ["融资"], "edit_base": client.get(endpoint).json["edit_base"]}).status_code == 200
        assert not recommendations.finish(conn, in_flight, ANSWER, None)
        assert conn.execute("SELECT COUNT(*) FROM item_recommendations WHERE item_id='n00'").fetchone()[0] == 0
        assert conn.execute("SELECT status,rule_version FROM item_recommendations WHERE item_id='n02'").fetchone()[0] == "pending"
        assert client.get("/api/recommendations/progress").json["pending"] == 33
        module.ensure_db()
        assert list(map(tuple, conn.execute("SELECT * FROM item_recommendations WHERE item_id IN ('n01','n03') ORDER BY item_id"))) == frozen
        restarted = recommendations.claim(conn, "n02")
        assert restarted["rule_version"] != in_flight["rule_version"]
        assert client.put("/api/settings", json={"recommendations":{"enabled":False}}).status_code == 200
        assert not recommendations.finish(conn, restarted, ANSWER, None)
        assert not recommendations.has_work(conn, 1e12)
        assert conn.execute("SELECT COUNT(*) FROM item_recommendations").fetchone()[0] == 35
        assert list(map(tuple, conn.execute("SELECT * FROM item_recommendations WHERE item_id IN ('n01','n03') ORDER BY item_id"))) == frozen


def test_pause_reuses_finished_results_and_freezes_items_read_while_paused(api):
    module, client = api
    enable(client)
    with closing(module.runtime.db.connect()) as conn:
        def result(item_id):
            return dict(conn.execute("SELECT * FROM item_recommendations WHERE item_id=?", (item_id,)).fetchone())

        for item_id, score in (("n00", .8), ("n01", .2), ("n02", .9)):
            job = recommendations.claim(conn, item_id)
            assert recommendations.finish(conn, job, {**ANSWER, "noul": score}, None)
        saved = {item_id: result(item_id) for item_id in ("n00", "n01", "n02")}
        in_flight = recommendations.claim(conn, "n03")
        assert client.put("/api/settings", json={"recommendations": {"enabled": False}}).status_code == 200
        assert not recommendations.has_work(conn, 1e12)
        assert not recommendations.finish(conn, in_flight, ANSWER, None)
        assert not client.get("/api/news?recommended=1").json["total"]
        insert(conn, "arrived-while-paused")
        with conn:
            assert recommendations.enqueue(conn, ["arrived-while-paused"]) == 0
        client.post("/api/news/mark-read-by-ids", json={"source": "feed_scroll", "item_ids": ["n02"]})
        module.ensure_db()
        assert client.put("/api/settings", json={"recommendations": {"enabled": True}}).status_code == 200
        assert not recommendations.finish(conn, in_flight, ANSWER, None)
        assert {item_id: result(item_id) for item_id in saved} == saved
        assert client.get("/api/news?recommended=1").json["total"] == 1
        assert result("arrived-while-paused")["status"] == "pending"
        assert recommendations.claim(conn, "n00") is None
        assert recommendations.claim(conn, "n01") is None
        assert recommendations.claim(conn, "n03")["attempts"] == 1
        assert client.put("/api/settings", json={"recommendations": {"enabled": False}}).status_code == 200
        assert client.put("/api/recommendations/pinned", json={"interests": ["核电"], "exclusions": [], "edit_base": client.get("/api/recommendations/pinned").json["edit_base"]}).status_code == 200
        assert client.put("/api/settings", json={"recommendations": {"enabled": True}}).status_code == 200
        assert result("n00")["status"] == result("n01")["status"] == "pending"
        assert result("n02") == saved["n02"]


def test_claim_cleans_exhausted_leases_then_takes_latest_eligible_news(api):
    module, client = api
    enable(client)
    with closing(module.runtime.db.connect()) as conn:
        with conn:
            conn.execute("""UPDATE item_recommendations SET status='running',attempts=?,lease_token=item_id,
                lease_until=0 WHERE item_id IN ('n00','n01','n02','n03')""", (classification.MAX_ATTEMPTS,))
            conn.execute("UPDATE item_recommendations SET lease_until=1e12 WHERE item_id='n03'")
            conn.execute("UPDATE items SET published_at='2030' WHERE id IN ('n05','n06','n07')")
        client.post("/api/news/mark-read-by-ids", json={"source": "feed_scroll", "item_ids": ["n02", "n07"]})
        assert recommendations.claim(conn)["item_id"] == "n06"
        expired = conn.execute("""SELECT item_id,lease_token,last_error FROM item_recommendations
            WHERE status='failed' ORDER BY item_id""")
        assert list(map(tuple, expired)) == [("n00", None, "interrupted"), ("n01", None, "interrupted")]
        assert [tuple(row) for row in conn.execute("""SELECT item_id,lease_token FROM item_recommendations
            WHERE item_id IN ('n02','n03') AND status='running' ORDER BY item_id""")] == [("n02","n02"), ("n03","n03")]
        assert recommendations.claim(conn, "n04")["item_id"] == "n04"
        assert recommendations.claim(conn)["item_id"] == "n05"


@pytest.mark.parametrize("provider", decision_protocol.PROVIDERS)
def test_worker_combines_decisions_and_runs_recommendations_alone(tmp_path, monkeypatch, provider):
    module, client = classification_api(tmp_path, monkeypatch)
    service = module.runtime.jobs.classification
    model = "jev-1.14.0" if provider == "jev" else decision_protocol.SUPPORTED_MODELS[provider][0]
    with closing(module.runtime.db.connect()) as conn:
        insert(conn, "one","标题一")
        insert(conn, "two","标题二")
        insert(conn, "three","标题三")
        with conn:
            classification.enqueue(conn)
    enable(client)
    requests = []

    def run(req, **kwargs):
        body = json.loads(req.data)
        qs = body["questions"]
        names = set(qs) if provider != "openai-decisions" else {q["name"] for q in qs}
        requests.append(names)
        base = response()
        base["model"] = model
        base["answers"]["recommended"] = {"type":"noul", "noul":.7}
        if provider != "openai-decisions":
            base["answers"] = {name:base["answers"][name] for name in names}
        else:
            preds = []
            for name in names:
                if name == "topic":
                    a = base["answers"][name]
                    preds.append({"name":name, "type":"choice", "choice":a["choice"], "confidence":a["confidence"],
                                  "probabilities":[{"value":key,"probability":p} for key,p in a["probabilities"].items()]})
                else:
                    preds.append({"name":name, "type":"predicate", "probability":base["answers"][name]["noul"]})
            base["answers"] = preds
        return io.BytesIO(json.dumps(base).encode())

    monkeypatch.setattr(classification, "urlopen", run)
    assert service.process_one("key", model, provider=provider)
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE item_classifications SET status='done' WHERE status='pending'")
    assert service.process_one("key", model, provider=provider)
    service.configure(1, enabled=False, provider=provider)
    assert service.process_one("key", model, provider=provider)
    assert requests == [{"topic","china_focus","recommended"}, {"recommended"}, {"recommended"}]
    with closing(module.runtime.db.connect()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM item_recommendations WHERE status='done' AND recommended=1").fetchone()[0] == 3
        assert conn.execute("SELECT COUNT(*) FROM item_classifications WHERE category IS NOT NULL").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM detail_jobs").fetchone()[0] == 0


@pytest.mark.parametrize("endpoint", ["/api/news","/api/search"])
def test_recommended_facets_cursor_and_frozen_bulk_preview(api, endpoint):
    module, client = api
    enable(client)
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE item_recommendations SET status='done',recommended=1 WHERE item_id<'n22'")
        conn.execute("UPDATE item_recommendations SET title='旧版' WHERE item_id='n02'")
        conn.execute("UPDATE item_recommendations SET rule_version='old' WHERE item_id='n03'")
    params = {"collection":"feed","read_filter":"unread","recommended":"1","include_facets":1,
              "q":"分类共同测试词","feed_filters":1,"per":10}
    page = client.get(endpoint, query_string=params).json
    assert (page["total"],page["recommended_count"],page["filter_total"]) == (20,20,36)
    unfiltered = client.get(endpoint, query_string={"q":params["q"], "recommended":"0", "include_facets":1}).json
    assert (unfiltered["total"], unfiltered["recommended_count"]) == (36, 20)
    assert sum(page["category_counts"].values()) == 34 and all(i["recommended"] is True for i in page["items"])
    params.update({f"cursor_{key if key != 'date_key' else 'date'}":value for key,value in page["next_cursor"].items()})
    following = client.get(endpoint, query_string={**params,"page":2,"batch":page["batch"]}).json
    assert len(following["items"]) == 10
    expected = {i["id"] for i in page["items"] + following["items"]}
    assert len(expected) == 20
    body = {"collection":"feed","read_filter":"unread","recommended":"1","preview":True}
    if endpoint.endswith("search"):
        body["q"] = "分类共同测试词"
    preview = client.post("/api/news/mark-all-read", json=body).json
    assert preview["total"] == 20
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE item_recommendations SET status='done',recommended=1 WHERE item_id='n22'")
    assert client.post("/api/news/mark-all-read", json={"preview_id":preview["preview_id"]}).json["marked"] == 20
    with closing(module.runtime.db.connect()) as conn:
        assert {row[0] for row in conn.execute("SELECT item_id FROM item_state WHERE read_source='bulk_read'")} == expected
    assert client.get(endpoint, query_string={"recommended":"2"}).status_code == 400
    for invalid in ("x", None, True):
        assert client.post("/api/news/mark-all-read", json={**body,"recommended":invalid}).status_code == 400


def test_retries_recover_expired_lease_and_preserve_manual_budget(api):
    module, client = api
    enable(client)
    with closing(module.runtime.db.connect()) as conn:
        first = recommendations.claim(conn, "n00")
        with conn:
            conn.execute("UPDATE item_recommendations SET lease_until=0 WHERE item_id='n00'")
        second = recommendations.claim(conn, "n00")
        assert not recommendations.finish(conn, first, ANSWER, None)
        assert recommendations.finish(conn, second, None, classification.ClassificationError("http_429"))
        assert recommendations.claim(conn, "n00") is None
        with conn:
            conn.execute("UPDATE item_recommendations SET next_attempt_at=0 WHERE item_id='n00'")
        third = recommendations.claim(conn, "n00")
        assert third["attempts"] == second["attempts"]
        recommendations.finish(conn, third, None, classification.ClassificationError("invalid_response"))
        assert client.get("/api/recommendations/progress").json["failed"] == 1
        assert client.post("/api/recommendations/retry").json["retried"] == 1
        assert recommendations.claim(conn, "n00")["attempts"] == 1


def test_pinned_cross_endpoint_field_revision_and_replay(api):
    _, client = api
    url = "/api/recommendations/pinned"
    base = client.get(url).json["edit_base"]
    first = dict(interests=["项目交付"], edit_base=base)
    assert client.put(url, json=first).status_code == 200
    data = dict(recommendation_pinned_base=base, recommendation_pinned=dict(interests=[], exclusions=["目标价"]))
    merged = client.put("/api/settings", json=data).json
    assert merged["recommendation_pinned"] == dict(interests=["项目交付"], exclusions=["目标价"])
    assert merged["recommendation_pinned_base"]["revision"] == base["revision"] + 2
    assert client.put(url, json=first).json["edit_base"] == merged["recommendation_pinned_base"]
    assert client.put(url, json=PINNED).status_code == 409
    assert client.put(url, json=dict(first, interests=["不同"])).status_code == 409
    conflict = client.put("/api/settings", json={**data, "recommendation_pinned":{"interests":["不同"]},
                                                  "recommendations":{"enabled":True}})
    assert conflict.status_code == 409 and conflict.json["fields"] == ["interests"]
    assert client.get("/api/settings").json["recommendations"]["enabled"] is False
    assert client.get(url).json["pinned"] == merged["recommendation_pinned"]


def test_read_entry_open_and_later_intent_are_independent(api):
    module, client = api
    page = client.get("/api/news").json
    row = page['items'][0]
    key = row["id"]
    checkpoint = dict(item_id=key, url=row['url'], title=row['title'], library=page['library'])
    endpoint = "/api/reading-checkpoint"
    assert client.put(endpoint, json=checkpoint).status_code == 200
    with closing(module.runtime.db.connect()) as conn:
        assert not conn.execute("SELECT * FROM item_state WHERE first_opened_at IS NOT NULL").fetchone()
        checkpoint["opened_by_user"] = True
        for patch in ({"title":"错误"}, {"library":"其他"}):
            assert client.put(endpoint, json=checkpoint | patch).status_code == 409
        assert client.put(endpoint, json=checkpoint).status_code == 200
        assert conn.execute("SELECT first_opened_at FROM item_state WHERE read_at IS NULL").fetchone()[0]
        endpoint = "/api/news/mark-read-by-ids"
        mark = dict(source="feed_end", surface="recommended", item_ids=[key], library=page["library"])
        assert client.post(endpoint, json=dict(mark, surface="other")).status_code == 400
        assert client.post(endpoint, json=mark).status_code == 200
        assert client.post(endpoint, json=dict(mark, source="feed_scroll", surface="search")).status_code == 200
        assert tuple(conn.execute("SELECT read_source,read_surface FROM item_state WHERE item_id=?", (key,)).fetchone()) == ("feed_end","recommended")
        endpoint = f"/api/news/{key}/state"
        assert client.patch(endpoint, json={"read_later":True}).status_code == 200
        joined = conn.execute("SELECT read_later_joined_at FROM item_state WHERE item_id=?", (key,)).fetchone()[0]
        assert joined
        assert client.patch(endpoint, json={"read_later":False, "read_later_done":True}).status_code == 200
        assert tuple(conn.execute("SELECT read_later_joined_at,read_later_completion FROM item_state WHERE item_id=?", (key,)).fetchone()) == (joined,"single")
        assert client.patch(endpoint, json={"read_later":False}).status_code == 200
        assert conn.execute("SELECT last_withdrawn_at FROM item_state WHERE item_id=? AND read_later_joined_at IS NULL", (key,)).fetchone()[0]

def test_matching_scores_reused_only_with_same_route_and_question(tmp_path,monkeypatch):
    module, client = classification_api(tmp_path, monkeypatch)
    service = module.runtime.jobs.classification
    service.configure(1,enabled=False)
    with closing(module.runtime.db.connect()) as conn:
        for i in range(3):
            insert(conn,str(i),"重复发布的标题")
    enable(client)
    calls = []
    def run(title, key, model, **options):
        calls.append(model)
        return {"_recommendation_result":dict(ANSWER,model=model)}
    service.runner = run
    assert service.process_one("key","first")
    assert service.process_one("key","first")
    assert service.process_one("key","other")
    assert calls==["first","other"]
    with closing(module.runtime.db.connect()) as conn:
        assert conn.execute("SELECT count(*) FROM item_recommendations WHERE recommended=1").fetchone()[0]==3
        assert conn.execute("SELECT count(*) FROM item_recommendations WHERE json_extract(usage_json,'$.reused')=1").fetchone()[0]==1
        assert not recommendations.has_work(conn,1e12)
        assert not recommendations.reusable(conn,dict(title="重复发布的标题",title_hash=classification.fingerprint("重复发布的标题"),
            rule_version=recommendations.state(conn)["version"]),"openai-decisions","first")


def test_empty_notice_tracks_source_scope_and_service(api,monkeypatch):
    from nr import preferences
    module,client=api
    with closing(module.runtime.db.connect()) as conn:
        for index in range(29):
            insert(conn, f"pending-{index}", f"新增测试稿{index}")
    enable(client)
    def notice(q=""):
        result=client.get("/api/news",query_string=dict(q=q,read_filter="unread",recommended=1,include_facets=1))
        assert result.status_code==200
        return result.json["recommendation_notice"]
    assert notice()["code"] == "missing" and "65 条" in notice()["text"]
    assert notice("模型发布")["code"]=="missing" and "12 条" in notice("模型发布")["text"]
    assert notice("不存在的标题")["code"]=="empty"
    monkeypatch.setattr(preferences,"provider_has_configured_key",lambda key:True)
    assert notice()["code"]=="pending"
    service=module.runtime.jobs.classification
    service.lanes[service.provider].cooldown_until=service.lanes[service.provider].clock()+20
    assert notice()["code"]=="limited"
    service.lanes[service.provider].cooldown_until=0
    service.error='bad_key'
    assert notice()["code"]=="blocked"
    service.error=''
    with closing(module.runtime.db.connect()) as conn,conn:
        conn.execute("UPDATE item_recommendations SET status='failed' WHERE item_id='n01'")
        conn.execute("UPDATE item_recommendations SET status='done',recommended=0 WHERE title='市场新闻'")
    assert notice()["code"]=="partial"
    assert notice("市场新闻")["code"]=="unmatched"


def test_impact_question_is_one_independent_change():
    old=recommendations.compile_rule(PINNED)
    new=recommendations.compile_rule(PINNED,{"policy":{"impact":True}})
    assert old["score_key"]!=new["score_key"] and new["threshold"]==old["threshold"]==.6
    assert new["question"]["type"]=="noul"
    assert "重大证据反转" in new["question"]["criteria"]["true"]
    assert "只有公司名" in new["question"]["criteria"]["false"]
    assert "默认不推荐" not in new["question"]["criteria"]["false"] and "固定排除优先" in new["question"]["instructions"]


def test_invisible_news_do_not_enter_initial_migration_retry_or_reopened_queue(api):
    module, client = api
    with closing(module.runtime.db.connect()) as conn, conn:
        insert(conn, "video", "十分钟快讯")
        insert(conn, "empty", "  ")
        conn.execute("UPDATE items SET url='https://www.bloomberg.com/news/videos/2026-01-01/abc' WHERE id='video'")
        version = recommendations.compile_rule(PINNED)["version"]
        for key, title in (("video", "十分钟快讯"), ("empty", "  ")):
            conn.execute("""INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,updated_at)
                            VALUES (?,?,?,?,1)""", (key, title, recommendations.fingerprint(title), version))
        conn.execute("UPDATE recommendation_calibration SET queue_initialized=1")
    module.ensure_db()
    enable(client)
    with closing(module.runtime.db.connect()) as conn, conn:
        assert recommendations.progress(conn)["pending"] == 36
        assert not conn.execute("SELECT 1 FROM recommendation_due WHERE item_id IN ('video','empty')").fetchone()
        conn.execute("UPDATE item_recommendations SET status='failed' WHERE item_id IN ('video','empty')")
        assert recommendations.retry_failed(conn) == 0
        conn.execute("DELETE FROM item_recommendations WHERE item_id IN ('video','empty')")
        assert recommendations.enqueue(conn) == recommendations.enqueue(conn, ["video", "empty"]) == 0
