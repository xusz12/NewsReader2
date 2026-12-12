"""Changing models keeps the transcript and respects active tasks and explicit overrides."""

import report_model

from nr import configuration
from pathlib import Path
import copy
import json
import pytest
from api_fixtures import _setup_agent_api_fixture


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    app, client, item, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    settings = copy.deepcopy(configuration.current_runtime_settings())
    monkeypatch.setattr(configuration, 'current_runtime_settings', lambda:settings)
    monkeypatch.setattr(report_model, 'catalog', lambda *args, **kwargs: {'options':[{'value':'chosen','provider':'test','reasoning_efforts':['low','high']}], 'error':''})
    monkeypatch.setattr(report_model, 'pi_metadata', lambda *args: {'reasoning_efforts':['low','high']})
    return app, client, '/api/news/' + item['id'] + '/agent', settings


@pytest.mark.parametrize('runtime', ['codex','pi','antigravity'])
def test_change_model_keeps_transcript_and_next_job_uses_choice(fixture, runtime):
    app, client, base, settings = fixture
    first = client.post(base + '/jobs', json={'question':'第一轮问题'}).json
    selection = {'runtime':runtime, 'model':'chosen','reasoning_effort':'high', **({'provider':'test'} if runtime=='pi' else {})}
    request = {'session_id':first['session']['id'], 'selection':selection}
    assert client.patch(base+'/session/model', json=request).status_code == 409
    with app.runtime.db.agent_connect() as conn:
        conn.execute("UPDATE agent_jobs SET status='succeeded'")
        conn.execute("UPDATE agent_messages SET content='已有回答' WHERE role='assistant'")
    before = client.get(base+'/session').json['messages']
    response = client.patch(base+'/session/model', json=request)
    assert response.status_code == 200
    session = response.json['session']
    assert session['id'] == first['session']['id']
    assert response.json['messages'] == before
    assert session['reasoning_effort'] == 'high'
    assert settings['llm']['pi_chat']['model'] != 'chosen'
    next_job = client.post(base + '/jobs', json={'session_id':session['id'], 'question':'接续问题'}).json
    assert next_job['job']['provider'] == runtime
    assert next_job['job']['model'] == 'chosen'
    assert next_job['messages'][0]['content'] == '第一轮问题'
    with app.runtime.db.agent_connect() as conn:
        saved = dict(conn.execute('SELECT * FROM agent_sessions WHERE id=?', (session['id'],)).fetchone())
    assert json.loads(saved['executor_config'])['reasoning_effort'] == 'high'


@pytest.mark.parametrize(("runtime", "provider"), [("dsh", "fixture"), ("antigravity", "antigravity")])
def test_retry_uses_original_binding_after_manual_model_switch(fixture, tmp_path, monkeypatch, runtime, provider):
    import sys
    from nr import agent_jobs

    app, client, base, settings = fixture
    settings["agent"].update({"runtime":runtime, runtime:{"provider":provider,"model":"original","reasoning_effort":"high"}})
    first = client.post(base + "/jobs", json={"question":"原问题"}).json
    thread = first["session"]["id"]
    with app.runtime.db.agent_connect() as conn:
        conn.execute("UPDATE agent_jobs SET status='failed' WHERE id=?", (first["job_id"],))
    assert client.patch(base + "/session/model", json={"session_id":thread,
        "selection":{"runtime":"codex","model":"chosen"}}).status_code == 200
    executor = "newsreader-codex-agent-" + thread
    native = app.runtime.sessions.agent_session_runtime_dir(executor)
    native.mkdir(parents=True, exist_ok=True)
    with app.runtime.db.agent_connect() as conn:
        conn.execute("UPDATE agent_sessions SET executor_session_id=? WHERE id=?", (executor, thread))
    retry = client.post(base + "/jobs/" + first["job_id"] + "/retry", json={})
    assert retry.status_code == 202 and retry.json["job"]["model"] == "original"
    capture = tmp_path / "capture"
    program = ("import json,sys,pathlib\n"
               "r=json.load(sys.stdin);pathlib.Path(sys.argv[1]).write_text(json.dumps(r))\n"
               "print(json.dumps({'type':'oar_result','outcome':'completed','answer':'重试完成'}))")
    monkeypatch.setattr(agent_jobs, "bridge_command", lambda _: [sys.executable, "-c", program, str(capture)])
    assert app.runtime.agent.process_pending_agent_once()
    request = json.loads(capture.read_text())
    assert (request["runtime"], request["provider"], request["model"], request["reasoning_effort"]) == (runtime, provider, "original", "high")
    assert not Path(request["state_dir"]).exists() and not native.exists()
    snapshot = client.get(base + "/session").json
    assert snapshot["session"]["provider"] == "codex" and snapshot["jobs"][-1]["status"] == "succeeded"
    new = client.post(base + "/jobs", json={"question":"下一轮"}).json["job"]
    assert (new["provider"], new["model"]) == ("codex", "chosen")


def test_unused_manual_choice_persists_and_invalid_or_stale_updates_do_not_apply(fixture):
    app, client, base, settings = fixture
    selection = {'runtime':'codex','model':'chosen','reasoning_effort':'low'}
    result = client.patch(base+'/session/model', json={'selection':selection})
    assert result.status_code == 200
    session = result.json['session']
    # Saved defaults change, but the panel's explicit per-session choice stays put.
    settings['agent']['runtime'] = 'pi'
    assert client.post(base+'/session', json={}).json['session']['model'] == 'chosen'
    assert client.patch(base+'/session/model', json={'selection':selection}).status_code == 409
    response = client.patch(base+'/session/model', json={'session_id':session['id'], 'selection':{**selection,'reasoning_effort':'ultra'}})
    assert response.status_code == 400
    assert client.get(base+'/session').json['session']['reasoning_effort'] == 'low'


@pytest.mark.parametrize('field', ['profile', 'provider'])
def test_retired_bound_config_is_visible_and_rejected_without_rewriting_history(fixture, field):
    app, client, base, settings = fixture
    settings['agent']['runtime'] = 'codex'
    first = client.post(base + '/jobs', json={'question': '保留的旧问题'}).json
    ident = first['session']['id']
    legacy = {**settings['agent']['codex'], field: 'retired'}
    with app.runtime.db.agent_connect() as conn:
        conn.execute("UPDATE agent_jobs SET status='succeeded'")
        conn.execute('UPDATE agent_sessions SET executor_config=? WHERE id=?', (json.dumps(legacy), ident))
    loaded = client.get(base + '/session').json
    assert '已停用' in loaded['session']['runtime_compatibility']
    response = client.get(base + '/model-options')
    assert response.status_code == 400 and response.json['error'] == 'codex_advanced_config_removed'
    response = client.patch(base + '/session/model', json={'session_id': ident,
        'selection': {'runtime': 'codex', 'model': 'chosen'}})
    assert response.status_code == 400 and response.json['error'] == 'codex_advanced_config_removed'
    assert client.get(base + '/session').json['messages'] == loaded['messages']
    with app.runtime.db.agent_connect() as conn:
        row = conn.execute('SELECT executor_config FROM agent_sessions WHERE id=?', (ident,)).fetchone()
        assert json.loads(row[0]) == legacy
    replacement = client.post(base + '/session', json={'new_session': True})
    assert replacement.status_code == 200 and replacement.json['session']['id'] != ident


def test_explicit_model_preserves_choice_but_refreshes_unused_context(fixture):
    app, client, base, settings = fixture
    selected = client.patch(base+'/session/model', json={'selection':{'runtime':'codex','model':'chosen','reasoning_effort':'low'}}).json['session']
    with app.runtime.db.connect() as conn:
        conn.execute('UPDATE article_details SET content=? WHERE url=?',('首次发送前已更新的全文',selected['url']))
    settings['agent']['codex']['model'] = 'another-default'
    started = client.post(base+'/jobs', json={'session_id':selected['id'],'question':'根据最新全文解释'})
    assert started.status_code == 202
    assert started.json['job']['model'] == 'chosen'
    with app.runtime.db.agent_connect() as conn:
        row = conn.execute('SELECT context_json FROM agent_sessions WHERE id=?',(selected['id'],)).fetchone()
    assert json.loads(row[0])['content'] == '首次发送前已更新的全文'


@pytest.mark.parametrize('default_runtime', ['codex', 'pi'])
@pytest.mark.parametrize('temporary_runtime', ['codex', 'pi'])
@pytest.mark.parametrize('other_started', [False, True])
def test_temporary_model_is_scoped_to_one_session(fixture, default_runtime, temporary_runtime, other_started):
    app, client, base, settings = fixture
    settings['agent']['runtime'] = default_runtime
    settings['agent']['codex'].update(model='default-codex', reasoning_effort='low')
    settings['llm']['pi_chat'].update(provider='saved-provider', model='default-pi', reasoning_effort='low')
    saved_settings = copy.deepcopy(settings)
    with app.runtime.db.connect() as conn:
        item = dict(conn.execute('SELECT * FROM items LIMIT 1').fetchone())
        item.update(id='other-news', url=item['url'] + '/other', source_file=item['source_file'] + '.other')
        conn.execute(f"INSERT INTO items ({','.join(item)}) VALUES ({','.join('?' for _ in item)})", tuple(item.values()))
    other = '/api/news/other-news/agent'
    existing = client.post(other + '/jobs', json={'question': '其他新闻的对话'}).json if other_started else None

    original = client.post(base + '/session', json={}).json['session']
    selection = {'runtime': temporary_runtime, 'model': 'chosen', 'reasoning_effort': 'high',
                 **({'provider': 'test'} if temporary_runtime == 'pi' else {})}
    response = client.patch(base + '/session/model', json={'session_id': original['id'], 'selection': selection})
    assert response.status_code == 200
    assert settings == saved_settings
    # Reopening the same conversation retains its own temporary choice.
    reopened = client.post(base + '/session', json={}).json['session']
    assert reopened['id'] == original['id']
    assert (reopened['provider'], reopened['model'], reopened['reasoning_effort']) == (temporary_runtime, 'chosen', 'high')

    # Neither an existing conversation nor a first conversation on other news inherits it.
    choices = client.get(other + '/model-options').json['choices']
    assert choices['runtime'] == default_runtime
    assert choices[default_runtime]['model'] == 'default-' + default_runtime
    other_session = client.post(other + '/session', json={}).json['session']
    assert (other_session['provider'], other_session['model'], other_session['reasoning_effort']) == (default_runtime, 'default-' + default_runtime, 'low')
    assert not other_session['model_override']
    if existing:
        assert other_session['id'] == existing['session']['id']
        assert client.get(other + '/session').json['messages'] == existing['messages']

    # New conversation reads the latest saved defaults, not the previous override.
    default_config = settings['agent']['codex'] if default_runtime == 'codex' else settings['llm']['pi_chat']
    default_config['model'] = 'latest-default'
    saved_settings = copy.deepcopy(settings)
    reset = client.post(base + '/session', json={'new_session': True})
    assert reset.status_code == 200
    fresh = reset.json['session']
    assert fresh['id'] != original['id']
    assert (fresh['provider'], fresh['model'], fresh['reasoning_effort']) == (default_runtime, 'latest-default', 'low')
    assert not fresh['model_override']
    assert reset.json['messages'] == reset.json['jobs'] == []
    # A delayed old picker request cannot apply its choice to the new session.
    assert client.patch(base + '/session/model', json={'session_id': original['id'], 'selection': selection}).status_code == 409
    started = client.post(base + '/jobs', json={'session_id': fresh['id'], 'question': '新会话问题'})
    assert started.status_code == 202
    assert (started.json['job']['provider'], started.json['job']['model']) == (default_runtime, 'latest-default')
    assert settings == saved_settings


@pytest.mark.parametrize("level",["report","full_detail"])
def test_antigravity_prompt_reserves_current_utf8_turn_and_complete_rounds(fixture,level,monkeypatch):
    import antigravity_models
    from nr import news_chat
    app,client,base,settings=fixture
    settings["agent"].update(runtime="antigravity",antigravity=dict(provider="antigravity",model="original"))
    quotes = [dict(text=s*4000,source="original") for s in "甲乙丙"]
    history = [m for i in range(5) for m in (dict(role="user",content=f"问题{i}",quotes=quotes),
                                               dict(role="assistant",content=f"回答{i}"))]
    context=dict(content="正文"*4000,context_level=level,title="新闻")
    prompt,skipped=news_chat.bounded_agent_prompt(context,"当前问题🙂",quotes,history)
    assert len(prompt.encode())<=185000 and 0<skipped<5
    assert "当前问题🙂" in prompt and context["content"] in prompt and all(q["text"] in prompt for q in quotes)
    for i in range(5):
        assert (f"问题{i}" in prompt)==(f"回答{i}" in prompt)==(i>=skipped)
    cost=len(news_chat.build_agent_prompt(context,"本轮",quotes).encode())
    monkeypatch.setattr(antigravity_models,"MAX_PROMPT_BYTES",cost)
    assert news_chat.bounded_agent_prompt(context,"本轮",quotes,history)[1]==5
    with pytest.raises(ValueError,match="agent_input_too_large"):
        news_chat.bounded_agent_prompt(context,"本轮a",quotes,history)
    monkeypatch.setattr(antigravity_models,"MAX_PROMPT_BYTES",100)
    result=client.post(base+"/jobs",json=dict(question="限制校验",quotes=quotes))
    assert result.status_code==400 and result.json["error"]=="agent_input_too_large"
    with app.runtime.db.agent_connect() as conn:
        assert not conn.execute("SELECT 1 FROM agent_jobs").fetchone()
