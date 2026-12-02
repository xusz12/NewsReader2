from __future__ import annotations

import importlib
import json
from pathlib import Path

import pytest

from api_fixtures import _isolate_app_settings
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
