from __future__ import annotations

import importlib
import json
from pathlib import Path

import pytest

from api_fixtures import _isolate_app_settings, _setup_agent_api_fixture
from legacy_news_seed import seed_news
from nr import news_chat


def test_news_chat_archive_rejects_missing_assistant(tmp_path: Path, monkeypatch):
    daily_dir = tmp_path / "DailyNews" / "2026年6月"
    daily_dir.mkdir(parents=True)
    (daily_dir / "dailyFreshNews_2026-06-11.md").write_text(
        """## Reuters · World（1条）
### [Chat Archive Missing](https://example.com/chat-archive-missing)
- 发布时间：2026-06-11 09:00:00
""",
        encoding="utf-8",
    )
    db_path = tmp_path / "news_index.sqlite3"
    monkeypatch.setenv("NEWS_READER_DAILY_NEWS_DIR", str(tmp_path / "DailyNews"))
    monkeypatch.setenv("NEWS_READER_DB_PATH", str(db_path))

    import app as app_module

    importlib.reload(app_module)
    app_module.ensure_db()
    client = app_module.app.test_client()
    assert seed_news(client, json={}).status_code == 200

    item = client.get("/api/news?per=20").get_json()["items"][0]
    res = client.post(
        f"/api/news/{item['id']}/chat/archive",
        json={"messages": [{"role": "user", "content": "还没回答"}]},
    )
    assert res.status_code == 400
    assert res.get_json()["error"] == "empty_archive_source"


def test_run_pi_chat_archive_success(tmp_path: Path, monkeypatch):
    import app as app_module
    monkeypatch.setattr(app_module.runtime.db, 'agent_dir', tmp_path / "runtime")
    calls = []
    def fake_run(command, request, env, timeout):
        calls.append((command, request, env))
        return "归档结论"
    monkeypatch.setattr(news_chat, 'run_oar_once', fake_run)
    args = dict(title="News", source="Reuters", published_at="2026-06-11",
        messages=[{"role": "user", "content": "总结"}, {"role": "assistant", "content": "结论"}],
        pi_provider="ollama", pi_model="minimax-m3:cloud")
    result = app_module.runtime.chat.run_pi_chat_archive(**args)
    app_module.runtime.chat.run_pi_chat_archive(**args)
    assert result == {"provider": "pi", "model": "minimax-m3:cloud", "summary": "归档结论",
        "runtime": "oar-pi", "runtime_compatibility": ""}
    assert calls[0][1]["state_dir"] != calls[1][1]["state_dir"]
    assert "newsreader-oar-archive-" in calls[0][1]["state_dir"]
    assert not Path(calls[0][1]["state_dir"]).exists()
    assert calls[0][2].get("PI_PACKAGE_DIR") is None


def test_run_pi_chat_archive_empty_raises(tmp_path: Path, monkeypatch):
    import app as app_module
    monkeypatch.setattr(app_module.runtime.db, 'agent_dir', tmp_path / "runtime")
    monkeypatch.setattr(news_chat, 'run_oar_once', lambda *args: "")
    with pytest.raises(RuntimeError, match="pi_empty_archive"):
        app_module.runtime.chat.run_pi_chat_archive(title="News", source="Reuters", published_at="2026-06-11",
            messages=[{"role": "user", "content": "总结"}, {"role": "assistant", "content": "结论"}],
            pi_provider="ollama", pi_model="minimax-m3:cloud")
    assert not list((tmp_path / "runtime").iterdir())


def test_news_chat_archive_always_uses_pi_and_appends_note(tmp_path: Path, monkeypatch):
    daily_dir = tmp_path / "DailyNews" / "2026年6月"
    daily_dir.mkdir(parents=True)
    db_path = tmp_path / "news_index.sqlite3"
    monkeypatch.setenv("NEWS_READER_DAILY_NEWS_DIR", str(tmp_path / "DailyNews"))
    monkeypatch.setenv("NEWS_READER_DB_PATH", str(db_path))

    (daily_dir / "dailyFreshNews_2026-06-11.md").write_text(
        """## Reuters · World（1条）
### [Chat Archive](https://example.com/chat-archive)
- 发布时间：2026-06-11 09:00:00
""",
        encoding="utf-8",
    )
    import app as app_module

    importlib.reload(app_module)
    app_module.ensure_db()
    client = app_module.app.test_client()
    assert seed_news(client, json={}).status_code == 200
    item = client.get("/api/news?per=20").get_json()["items"][0]
    captured = {}

    def fake_archive(**kwargs):
        captured.update(kwargs)
        return {"provider": "pi", "model": kwargs["pi_model"], "summary": "归档结论。"}

    monkeypatch.setattr(app_module.runtime.chat, 'run_pi_chat_archive', fake_archive)
    response = client.post(
        f"/api/news/{item['id']}/chat/archive",
        json={"messages": [{"role": "user", "content": "总结"}, {"role": "assistant", "content": "归档结论。"}]},
    )
    assert response.status_code == 200
    payload = response.get_json()
    assert payload["provider"] == "pi"
    assert payload["archive_summary"] == "归档结论。"
    assert captured["pi_provider"] == ""
    assert captured["pi_model"] == ""
    assert "归档结论。" in payload["note"]["note"]


def test_pi_archive_uses_oar_and_cleans_private_state(tmp_path, monkeypatch):
    import app as app_module
    monkeypatch.setattr(app_module.runtime.db, 'agent_dir', tmp_path / 'runtime')
    states = []
    def fake_run(command, request, env, timeout):
        state = Path(request['state_dir'])
        states.append(state)
        (state / 'route.json').write_text(json.dumps({'runtime': 'cli'}))
        return '归档结论'
    monkeypatch.setattr(news_chat, 'run_oar_once', fake_run)
    result = app_module.runtime.chat.run_pi_chat_archive(title='Fixture', source='Fixture', published_at='2026-10-10',
        messages=[{'role': 'user', 'content': '归档'}, {'role': 'assistant', 'content': '结论'}],
        pi_provider='fixture', pi_model='fixture')
    assert result['runtime'] == 'oar-pi'
    assert result['runtime_compatibility'] == ''
    assert all(not state.exists() for state in states)

def test_news_chat_quote_validation_is_scoped_to_completed_session_messages(tmp_path, monkeypatch):
    app, client, item, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    path = f"/api/news/{item['id']}/agent"
    session = client.post(path + "/session", json={}).json["session"]["id"]
    with app.runtime.db.agent_connect() as conn:
        conn.execute("""INSERT INTO agent_sessions(id,item_id,url,provider,context_hash,context_json,created_at,last_activity_at,expires_at,updated_at)
            SELECT 'other','other',url,provider,context_hash,context_json,created_at,last_activity_at,expires_at,updated_at FROM agent_sessions WHERE id=?""", (session,))
        ids = [conn.execute("""INSERT INTO agent_messages(session_id,role,content,status,created_at,updated_at)
            VALUES(?,?,'对话原句',?,'now','now')""", row).lastrowid for row in
            ((session,"user","complete"),(session,"assistant","succeeded"),(session,"assistant","failed"),("other","assistant","complete"))]
    first = {"text":"原文第一段","source":"original","paragraph":1}
    quoted = {"text":"对话原句","source":"assistant_message","message_id":ids[1]}
    def submit(quotes):
        return client.post(path + "/jobs", json={"question":"比较材料","session_id":session,"quotes":quotes})
    for invalid in (None, [first]*11, [first | {"paragraph":0}], [first | {"text":"a"*4001}],
                    [first | {"message_id":ids[1]}], [quoted | {"paragraph":1}], [first | {"paragraph":2**31}],
                    [first | {"text":"a"*3001}]*4, [first | {"source":"bad"}],
                    [first,{"source":"user_message","text":"缺编号"}],
                    [first,quoted | {"message_id":ids[0]}], [first,quoted | {"message_id":ids[2]}],
                    [first,quoted | {"message_id":ids[3]}], [first,quoted | {"message_id":False}]):
        assert submit(invalid).status_code == 400
    assert client.get(path + "/session").json["jobs"] == []
    quotes = [first, quoted, quoted | {"source":"user_message","message_id":ids[0]}]
    created = submit(quotes)
    assert created.status_code == 202 and created.json["job"]["quotes"] == quotes
    job = created.json["job_id"]
    client.post(path + f"/jobs/{job}/stop")
    retried = client.post(path + f"/jobs/{job}/retry", json={})
    assert retried.status_code == 202 and retried.json["job"]["quotes"] == quotes
    data = client.get(path + "/session").json
    user, reply = [m for m in data["messages"] if m["job_id"] == retried.json["job_id"]]
    assert user["quote_text"] == first["text"] and user["quote_source"] == "original"
    assert user["quotes"] == quotes and reply["quotes"] == []
    with app.runtime.db.agent_connect() as conn:
        for table in ("agent_jobs","agent_messages"):
            conn.execute(f"ALTER TABLE {table} DROP COLUMN quotes_json")
    upgraded = client.get(path + "/session").json
    legacy = [m for m in upgraded["messages"] if m["job_id"] == job and m["role"] == "user"][0]
    assert legacy["quotes"] == [{"text":first["text"],"source":"original"}]
    assert next(j for j in upgraded["jobs"] if j["id"] == job)["quotes"] == legacy["quotes"]


def test_stored_quote_metadata_matches_its_source_after_upgrade():
    rows = [{"source":"points","text":"第一条","paragraph":2,"message_id":72},
            {"source":"assistant_message","text":"答复","message_id":19,"paragraph":1},
            {"source":"original","text":"段落越界","paragraph":2**31}]
    quotes = news_chat.stored_quotes({"quotes_json":json.dumps(rows)})
    assert quotes == [{"source":"points","text":"第一条","paragraph":2},
                      {"source":"assistant_message","text":"答复","message_id":19},
                      {"source":"original","text":"段落越界"}]
    assert news_chat.normalize_agent_quotes({"quotes":quotes}) == quotes
    assert "精读要点第 2 条" in news_chat.agent_quote_block(quotes)


def test_agy_omission_count_skips_unanswered_questions_and_blank_replies():
    history = [
        dict(role="user", content="已停止"),
        dict(role="user", content="助手失败"),
        dict(role="assistant", content="  "),
        dict(role="user", content="保留问题"),
        dict(role="assistant", content="保留回答"),
    ]
    prompt, omitted = news_chat.bounded_agent_prompt({}, "追问", [], history)
    assert omitted == 0
    assert "已停止" not in prompt and "助手失败" not in prompt
    assert "保留问题" in prompt and "保留回答" in prompt
