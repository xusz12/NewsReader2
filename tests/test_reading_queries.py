"""Reading filters share statistics without changing scopes or paging rules."""

import feed_sources
import sqlite3
from contextlib import closing

from nr import configuration, reading
from urllib.parse import urlencode

import pytest

from test_news_classification import api


@pytest.mark.parametrize("endpoint,query", [("news", ""), ("search", "分类共同测试词")])
def test_combined_facets_match_legacy_queries_and_cursor_pages(api, endpoint, query):
    module, client = api
    base = dict(q=query, read_filter="unread", feed_filters="1", per=10)
    get = lambda **args: client.get(f"/api/{endpoint}?" + urlencode({**base, **args})).json
    all_categories = get()
    scoped = get(category="economy")
    combined = get(category="economy", include_facets="1")
    assert combined["total"] == scoped["total"] == 24
    assert combined["filter_total"] == all_categories["total"] == 36
    assert combined["date_counts"] == scoped["date_counts"]
    assert combined["category_counts"]["economy"] == 24
    assert combined["category_counts"]["ai"] == 10
    assert combined["items"] == scoped["items"]
    ids = {item["id"] for item in combined["items"]}
    # Removing the preceding page must not skip rows in search or ordinary lists.
    client.post("/api/news/mark-read-by-ids", json={"item_ids": sorted(ids)})
    cursor = combined["next_cursor"]
    second = get(category="economy", include_facets="1", page=2, batch=combined["batch"],
                 cursor_id=cursor["id"], cursor_date=cursor["date_key"], cursor_published_at=cursor["published_at"])
    assert len(second["items"]) == 10
    assert not ids.intersection(item["id"] for item in second["items"])
    assert second["total"] == 14
    assert second["filter_total"] == 26


def test_list_evaluates_visibility_once_then_only_hydrates_page(api, monkeypatch):
    module, client = api
    original = feed_sources.is_bloomberg_video_url
    calls = []
    def visible(url):
        calls.append(url)
        return original(url)
    monkeypatch.setattr(feed_sources, 'is_bloomberg_video_url', visible)
    data = client.get("/api/news?read_filter=unread&include_facets=1&per=10").json
    assert data["total"] == 36 and len(data["items"]) == 10
    assert len(calls) <= 46  # One filtered scope plus the 10 visible page rows.


def test_materialized_filters_serve_nav_feed_and_search_without_python_callbacks(api, monkeypatch):
    module, client = api
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE items SET url='https://x.com/reader/status/1',source='X',source_name='X' WHERE id='n00'")
        conn.execute("UPDATE items SET url='https://bloomberg.com/news/videos/story' WHERE id='n01'")
        feed_sources.resolve_pending_feed_keys(conn)
    config = configuration.current_runtime_settings()
    monkeypatch.setattr(configuration, "current_runtime_settings",
                        lambda: {**config, "feed": {**config["feed"], "hidden_source_subkeys": ["x/reader"]}})
    def unexpected(*args):
        raise AssertionError("unexpected feed filter callback")
    monkeypatch.setattr(feed_sources, "is_bloomberg_video_url", unexpected)
    monkeypatch.setattr(feed_sources, "feed_source_subkey_sql", unexpected)
    assert client.get("/api/nav-summary").json["summary"]["feed_unread"] == 34
    for endpoint in ("/api/news", "/api/search"):
        params = {"include_facets": 1, "feed_filters": 1, "q": "分类共同测试词", "per": 10}
        page = client.get(endpoint, query_string=params).json
        assert page["total"] == 34 and len(page["items"]) == 10


def test_combined_sources_keep_read_sources_available_and_nav_counts_live(api):
    _, client = api
    first = client.get("/api/news?per=10").json["items"][0]
    client.patch(f"/api/news/{first['id']}/state", json={"favorite": True, "important": True})
    combined = client.get("/api/sources?collection=feed&read_filter=unread&include_catalog=1").json
    assert combined["sources"] == client.get("/api/sources?collection=feed&read_filter=unread").json["sources"]
    assert combined["catalog"] == client.get("/api/sources?collection=feed&read_filter=all").json["sources"]
    nav = client.get("/api/nav-summary").json["summary"]
    for key, collection, read_filter in [("feed_unread", "feed", "unread"), ("read_later_unread", "read_later", "unread"), ("favorites", "favorites", "all")]:
        assert nav[key] == client.get("/api/news?" + urlencode(dict(collection=collection, read_filter=read_filter, count_only="1"))).json["total"]


def test_read_later_counts_do_not_open_article_bodies(api, monkeypatch):
    module, client = api
    first = client.get("/api/news?per=10").json["items"][0]
    client.patch(f"/api/news/{first['id']}/state", json={"read_later": True})
    connect = module.runtime.db.connect

    def counts_connection():
        conn = connect()
        conn.set_authorizer(lambda op, table, *_: sqlite3.SQLITE_DENY
                            if op == sqlite3.SQLITE_READ and table in {"article_details", "news_version_snapshots"}
                            else sqlite3.SQLITE_OK)
        return conn

    monkeypatch.setattr(module.runtime.db, "connect", counts_connection)
    assert client.get("/api/nav-summary").json["summary"]["read_later_unread"] == 1
    assert client.get("/api/news?collection=read_later&read_filter=unread&count_only=1").json["total"] == 1
    sources = client.get("/api/sources?collection=read_later&read_filter=unread&include_catalog=1").json
    assert sum(row["count"] for row in sources["sources"]) == 1


def test_reader_view_skips_legacy_queries_and_keeps_reader_data(api, monkeypatch):
    module, client = api
    statements = []
    connect = module.runtime.db.connect

    def traced():
        conn = connect()
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(module.runtime.db, "connect", traced)
    legacy_fields = {"market_tags", "has_market_tags", "market_tag_choices", "tracked_topic_choices",
                     "reminders", "reminder_summary", "chat_context"}
    url = "/api/news/n00/detail"
    full = client.get(url).json
    reader = client.get(url, query_string={"view": "reader"}).json
    assert reader == full
    assert legacy_fields.isdisjoint(full)
    for endpoint in ("/api/nav-summary", "/api/news", "/api/news/status?ids=n00"):
        regular = client.get(endpoint)
        response = client.get(endpoint + ("&" if "?" in endpoint else "?") + "view=reader")
        assert regular.status_code == response.status_code == 200 and regular.json == response.json
    sql = " ".join(statements).lower()
    assert all(table not in sql for table in ("news_reminders", "market_tag_definitions", "tracked_topics", "review_chains"))


def test_retired_collection_cannot_expand_a_bulk_write(api):
    module, client = api
    assert client.patch("/api/news/n00/state", json={"read_later": True}).status_code == 200

    def saved():
        with module.runtime.db.connect() as conn:
            return {name: list(map(tuple, conn.execute(f"SELECT * FROM {name} ORDER BY rowid")))
                    for name in ("item_state", "detail_jobs", "ai_jobs")}

    before = saved()
    for path in ("/api/news/clear-read-later", "/api/news/mark-all-read"):
        response = client.post(path, json={"collection": "market_tags", "preview": True})
        assert response.status_code == 400 and response.json["error"] == "invalid_collection"
    assert saved() == before


@pytest.mark.parametrize("collection,flag", [("favorites", "favorite"), ("important", "important")])
def test_sparse_saved_collections_preserve_both_batch_boundaries(api, collection, flag):
    module, client = api
    with module.runtime.db.connect() as conn:
        boundary = conn.execute("SELECT MAX(seq) FROM topic_ingestions").fetchone()[0]
        saved_id = conn.execute("SELECT item_id FROM topic_ingestions WHERE seq=?", (boundary,)).fetchone()[0]
    client.patch(f"/api/news/{saved_id}/state", json={flag: True})
    base = f"/api/news?collection={collection}&count_only=1"
    assert client.get(base + f"&batch={boundary}").json["total"] == 1
    assert client.get(base + f"&batch={boundary - 1}").json["total"] == 0
    assert client.get(base + f"&after_batch={boundary - 1}").json["total"] == 1
    assert client.get(base + f"&after_batch={boundary}").json["total"] == 0


def test_ideas_search_includes_unloaded_pages_and_paginates_retained_types(api):
    _, client = api
    for index in range(35):
        client.post("/api/standalone-ideas", json={"title": f"分页 {index}", "note": f"想法 {index}"})
    first = client.get("/api/ideas?reading_only=1&per=10").json
    second = client.get("/api/ideas?reading_only=1&per=10&page=2").json
    assert first["total"] == second["total"] == 35
    assert len(first["items"]) == len(second["items"]) == 10
    assert not {item["idea_id"] for item in first["items"]}.intersection(item["idea_id"] for item in second["items"])
    missing = client.get("/api/ideas?reading_only=1&q=分页%20不存在").json
    assert missing["total"] == 0 and missing["items"] == []
    result = client.get("/api/ideas?reading_only=1&q=想法%200").json
    assert result["total"] == 1 and result["items"][0]["title"] == "分页 0"


def test_idea_cursor_keeps_unseen_rows_after_saving_boundary_and_deleting_loaded_row(api):
    module, client = api
    for index in range(35):
        client.post("/api/standalone-ideas", json={"title": f"续页 {index}", "note": "同秒创建"})
    with module.runtime.db.connect() as conn:
        conn.execute("UPDATE standalone_ideas SET updated_at='2026-01-01 00:00:00'")
    base = dict(type="standalone", q="续页", cursor_mode=1, per=10)
    get = lambda **args: client.get("/api/ideas?" + urlencode({**base, **args})).json
    original = get(per=100)["items"]
    first = get()
    assert first["items"] == original[:10]
    boundary = first["items"][-1]
    client.patch(f"/api/standalone-ideas/{boundary['standalone_id']}", json={"note": "保存后移到最新位置", "edit_base": boundary["edit_base"]})
    client.delete(f"/api/standalone-ideas/{first['items'][0]['standalone_id']}",json={"edit_base":first['items'][0]['edit_base']})
    client.post("/api/standalone-ideas", json={"title": "续页 新增", "note": "新想法"})
    data, remaining, page = first, [], 1
    while data["has_more"]:
        cursor = data["next_cursor"]
        page += 1
        data = get(page=page, cursor_id=cursor["idea_id"], cursor_updated_at=cursor["updated_at"])
        remaining.extend(item["idea_id"] for item in data["items"])
        assert data["total"] == sum(data["date_counts"].values()) == 35
    assert remaining == [item["idea_id"] for item in original[10:]]
    assert data["next_cursor"] is None


@pytest.mark.parametrize("sort_order", ["default", "reverse"])
def test_idea_cursor_survives_deleted_boundary_in_both_directions(api, sort_order):
    module, client = api
    for index in range(25):
        client.post("/api/standalone-ideas", json={"note": f"边界 {index}"})
    with module.runtime.db.connect() as conn:
        conn.execute("UPDATE standalone_ideas SET updated_at='2026-01-01 00:00:00'")
    base = dict(reading_only=1, cursor_mode=1, per=10, sort_order=sort_order)
    get = lambda **args: client.get("/api/ideas?" + urlencode({**base, **args})).json
    original, first = get(per=100), get()
    cursor = first["next_cursor"]
    for idea in first["items"]:
        client.delete(f"/api/standalone-ideas/{idea['standalone_id']}",json={"edit_base":idea["edit_base"]})
    second = get(page=2, cursor_id=cursor["idea_id"], cursor_updated_at=cursor["updated_at"])
    assert second["items"] == original["items"][10:20]
    assert second["has_more"] and second["total"] == 15
    cursor = second["next_cursor"]
    last = get(page=3, cursor_id=cursor["idea_id"], cursor_updated_at=cursor["updated_at"])
    assert last["items"] == original["items"][20:] and not last["has_more"]


@pytest.mark.parametrize("cursor", ["cursor_id=standalone:1", "cursor_updated_at=2026-01-01", "cursor_id=&cursor_updated_at="])
def test_idea_cursor_rejects_incomplete_boundary(api, cursor):
    _, client = api
    response = client.get("/api/ideas?cursor_mode=1&" + cursor)
    assert response.status_code == 400 and response.json["error"] == "invalid_cursor"


def test_lightweight_source_groups_keep_hidden_sources_without_settings_catalogs(api, monkeypatch):
    module, client = api
    with module.runtime.db.connect() as conn:
        conn.execute("UPDATE items SET url='https://www.reuters.com/world/example',source='Reuters',source_name='World' WHERE id='n00'")
    hidden = feed_sources.derive_source_subkey("https://www.reuters.com/world/example", "news", "Reuters", "World")["key"]
    settings = configuration.current_runtime_settings()
    settings["feed"]["hidden_source_subkeys"] = [hidden]
    monkeypatch.setattr(configuration, 'current_runtime_settings', lambda: settings)
    result = client.get("/api/sources?collection=feed&read_filter=unread&include_catalog=1&source_groups=1").json
    assert "reuters" in [group["source_key"] for group in result["groups"]]
    assert "reuters" not in [source["key"] for source in result["sources"]]


@pytest.mark.parametrize("later", [False, True])
def test_search_bulk_freezes_complete_filtered_results_and_isolates_actions(api, later):
    module, client = api
    query = "只在资料中出现的词"
    params = {"q": query, "range": "notes", "time": "7d", "has_note": "1", "category": "economy",
              "collection": "read_later" if later else "feed", "read_filter": "unread", "source_filter": "host:example.com"}
    with closing(module.runtime.db.connect()) as conn, conn:
        for n in range(32):
            ident = f"n{n:02}"
            url = f"https://example.com/{ident}"
            conn.execute("UPDATE items SET date=date('now','localtime') WHERE id=?", (ident,))
            if n != 28:
                conn.execute("INSERT INTO article_notes VALUES (?,?,?,?)", (url, query if n % 3 == 2 and n != 23 else "无关想法", "old", "old"))
            if n % 3 == 0:
                conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES (?,?,'old','old')", (url, query))
            if n % 3 == 1:
                conn.execute("INSERT INTO article_ai(url,body_zh,updated_at) VALUES (?,?,?)", (url, query, "old"))
            if later:
                conn.execute("INSERT INTO item_state(item_id,read_later_at,updated_at) VALUES (?,'pending','old')", (ident,))
                for table in ("ai_jobs", "detail_jobs"):
                    conn.execute(f"INSERT INTO {table}(url,status,updated_at) VALUES (?,'pending','old')", (url,))
        conn.execute("UPDATE items SET date='1999-01-01' WHERE id='n25'")
        conn.execute("UPDATE items SET url='https://elsewhere.example/n26' WHERE id='n26'")
        conn.execute("UPDATE article_details SET content='新版正文' WHERE url='https://example.com/n18'")
        conn.execute("""INSERT INTO news_version_snapshots(item_id,detail_json)
            VALUES ('n18',json_object('content',?))""", (query,))
        params["batch"] = conn.execute("SELECT seq FROM topic_ingestions WHERE item_id='n29'").fetchone()[0]
    expected = {f"n{i:02}" for i in range(12,30)} - {"n23", "n25", "n26", "n28"}
    search = client.get("/api/search", query_string={**params,"feed_filters":"1","per":"10"}).json
    assert search["total"] == len(expected) and len(search["items"]) == 10
    read, clear = "/api/news/mark-all-read", "/api/news/clear-read-later"
    path, other = (clear, read) if later else (read, clear)
    preview = client.post(path, json={**params, "preview": True}).json
    assert preview == {"ok":True, "total":len(expected), "preview_id":preview["preview_id"]}
    receipt = {"preview_id": preview["preview_id"]}
    assert client.post(other, json=receipt).status_code == 409
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE article_notes SET note=? WHERE url='https://example.com/n23'", (query,))
        conn.execute("UPDATE article_ai SET body_zh='资料已修订' WHERE url='https://example.com/n19'")
        if later:
            conn.execute("UPDATE item_state SET read_later_at=NULL WHERE item_id='n20'")
        else:
            conn.execute("DELETE FROM items WHERE id='n20'")
    result = client.post(path, json=receipt).json
    assert result["cleared" if later else "marked"] == len(expected) - 1
    if later:
        assert client.post(path, json=receipt).json["cleared"] == 0
    with closing(module.runtime.db.connect()) as conn, conn:
        column = "read_later_done_at" if later else "read_at"
        assert {r[0] for r in conn.execute(f"SELECT item_id FROM item_state WHERE {column} IS NOT NULL")} == expected - {"n20"}
        if later:
            for table in ("ai_jobs", "detail_jobs"):
                canceled = {r[0].rsplit("/",1)[1] for r in conn.execute(f"SELECT url FROM {table} WHERE status='canceled'")}
                assert canceled == expected - {"n20", "n18"}
        conn.execute("UPDATE news_read_previews SET created_at=0")
    assert client.post(path, json=receipt).status_code == 409


def test_search_preview_respects_legacy_source_names_and_hidden_feed_sources(api, monkeypatch):
    module, client = api
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE items SET url='',source='历史通讯 · 国内' WHERE id='n00'")
        conn.execute("UPDATE items SET url='https://x.com/reader/status/1',source='X',source_name='X' WHERE id='n01'")
        feed_sources.resolve_pending_feed_keys(conn)
    settings = configuration.current_runtime_settings()
    monkeypatch.setattr(configuration, "current_runtime_settings", lambda: {
        **settings, "feed": {**settings["feed"], "hidden_source_subkeys": ["x/reader"]},
    })
    for source, expected in (("name:历史通讯", 1), ("name:其他通讯", 0), ("x", 0), ("all", 35)):
        params = {"q": "分类共同测试词", "source_filter": source, "read_filter": "unread"}
        assert client.get("/api/search", query_string={**params, "feed_filters": "1"}).json["total"] == expected
        assert client.post("/api/news/mark-all-read", json={**params, "preview": True}).json["total"] == expected


def test_recommendation_source_and_preview_stay_scoped_across_reads_and_rule_changes(api):
    module, client = api
    settings = {"recommendations": {"enabled": True},
                "recommendation_pinned": {"interests": ["市场"], "exclusions": []}}
    assert client.put("/api/settings", json=settings).status_code == 200
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE items SET url='',source='历史通讯 · 国内' WHERE id IN ('n01','n02','n03')")
        conn.execute("UPDATE item_recommendations SET status='done',recommended=1 WHERE item_id BETWEEN 'n00' AND 'n02'")
    scope = {"recommended": "1", "read_filter": "unread", "source_filter": "name:历史通讯"}
    endpoint = "/api/news/mark-all-read"
    for path, extra in (("news", {}), ("search", {"q":"分类共同测试词", "feed_filters":"1"})):
        page = client.get("/api/" + path, query_string={**scope, **extra, "include_facets":1}).json
        assert page["recommended_count"] == page["total"] == 2
        assert {row["id"] for row in page["items"]} == {"n01", "n02"}
    preview = client.post(endpoint, json={**scope, "preview":True}).json
    ordinary = client.post(endpoint, json={"read_filter":"unread", "preview":True}).json
    assert preview["total"] == 2 and ordinary["total"] == 36
    assert client.post(endpoint, json={"preview_id":ordinary["preview_id"], "recommended":"1"}).status_code == 409
    assert client.post("/api/news/mark-read-by-ids", json={"item_ids":["n01"], "source":"feed_scroll"}).status_code == 200
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE item_state SET updated_at='first' WHERE item_id='n01'")
        frozen = tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='n01'").fetchone())
    settings["recommendation_pinned_base"] = client.get("/api/settings").json["recommendation_pinned_base"]
    settings["recommendation_pinned"]["interests"] = ["其他进展"]
    assert client.put("/api/settings", json=settings).status_code == 200
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE item_recommendations SET status='done',recommended=1 WHERE item_id='n03'")
    receipt = {"preview_id":preview["preview_id"], "recommended":"1"}
    assert client.post(endpoint, json=receipt).json["marked"] == 1
    assert client.post(endpoint, json=receipt).json["marked"] == 0
    with closing(module.runtime.db.connect()) as conn:
        assert dict(conn.execute("SELECT item_id,read_source FROM item_state WHERE read_at IS NOT NULL")) == {
            "n01":"feed_scroll", "n02":"bulk_read"}
        assert conn.execute("SELECT updated_at FROM item_state WHERE item_id='n01'").fetchone()[0] == "first"
        assert tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='n01'").fetchone()) == frozen


def test_source_filter_uses_indexed_keys_after_upgrade_and_resolves_external_edits(api):
    module, client = api
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE items SET url='http://assets.reuters.com/report' WHERE id='n00'")
        conn.execute("UPDATE items SET url='https://[invalid',source='旧通讯' WHERE id='n01'")
        conn.execute("UPDATE items SET url='https://notreuters.com/report' WHERE id='n02'")
        conn.execute("DROP INDEX idx_feed_keys_source_key")
        conn.execute("ALTER TABLE item_feed_keys DROP COLUMN source_key")
    module.ensure_db()
    with closing(module.runtime.db.connect()) as conn:
        stmt, args = reading.build_source_filter_clause("reuters")
        plans = [row[-1] for row in conn.execute("EXPLAIN QUERY PLAN SELECT items.id FROM items WHERE " + stmt, args)]
        assert any("idx_feed_keys_source_key" in detail for detail in plans)
        conn.create_function("news_source_key", 3, None)
        assert [row[0] for row in conn.execute("SELECT items.id FROM items WHERE " + stmt, args)] == ["n00"]
    for source, expected in (("name:旧通讯", ["n01"]), ("host:notreuters.com", ["n02"]), ("unknown", []), ("name:未归档", [])):
        result = client.get("/api/news", query_string={"source_filter":source}).json
        assert [row["id"] for row in result["items"]] == expected
    with closing(module.runtime.db.connect()) as conn, conn:
        conn.execute("UPDATE items SET url='',source='' WHERE id='n00'")
    page = client.get("/api/news", query_string={"source_filter":"unknown"}).json
    assert [row["id"] for row in page["items"]] == ["n00"]
