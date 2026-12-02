from __future__ import annotations

import settings
from settings import default_app_settings
from nr import agent_jobs, news_chat

from nr import configuration, database
import json
import os
from pathlib import Path
import subprocess
import sqlite3
import sys
import threading
import uuid

import pytest
import codex_client as codex
from api_fixtures import _setup_agent_api_fixture, _install_fake_oar

THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a53'
CONFIG = {'model': 'test-model', 'sandbox': 'read-only'}


def fake_codex(tmp_path, monkeypatch):
    script = tmp_path / 'fake-codex'
    log = tmp_path / 'codex-invocations.jsonl'
    script.write_text('''#!/usr/bin/env python3
import json,os,sys,time,signal
args=sys.argv[1:]
mode=os.environ.get('CODEX_TEST_MODE','success')
if args==['login','status']:
 print('unexpected private DO_NOT_EXPOSE' if mode=='probe_unknown' else 'Not logged in' if mode in ('auth','custom_provider') else 'Logged in using ChatGPT', file=sys.stderr)
 sys.exit(1 if mode in ('auth','custom_provider','probe_unknown') else 0)
if '--help' in args:
 print('app-server --listen')
 sys.exit(0)
prompt=sys.stdin.read()
with open(os.environ['CODEX_TEST_LOG'],'a') as out:
 out.write(json.dumps({'args':args,'prompt':prompt,'cwd':os.getcwd()})+'\\n')
thread='0199a213-81c0-7800-8aa1-bbab2a035a53'
if 'resume' in args: thread=args[args.index('resume')+1]
def emit(value): print(json.dumps(value),flush=True)
emit({'type':'thread.started','thread_id':thread})
if mode.startswith('diagnostics'):
 for index in range(2):
  emit({'type':'item.completed','item':{'id':'diagnostic_'+str(index),'type':'error',
       'message':'startup diagnostic private secret=DO_NOT_EXPOSE'}})
 mode=mode.removeprefix('diagnostics_')
emit({'type':'turn.started'})
if mode=='auth':
 emit({'type':'turn.failed','error':{'message':'401 unauthorized private DO_NOT_EXPOSE'}});sys.exit(1)
if mode=='malformed': print('not json',flush=True);sys.exit()
if mode=='unknown': emit({'type':'unknown'});sys.exit()
if mode=='runtime_error':
 print('secret=DO_NOT_EXPOSE',file=sys.stderr)
 emit({'type':'error','message':'private secret=DO_NOT_EXPOSE'})
 emit({'type':'turn.failed','error':{'message':'private secret=DO_NOT_EXPOSE'}});sys.exit(1)
if mode=='hang':
 emit({'type':'item.updated','item':{'id':'a','type':'agent_message','text':'partial'}})
 time.sleep(20);sys.exit()
emit({'type':'item.updated','item':{'id':'a','type':'agent_message','text':'partial'}})
if mode=='missing': sys.exit()
emit({'type':'item.completed','item':{'id':'a','type':'agent_message','text':'' if mode=='empty' else '有效最终结论'}})
if mode=='duplicate_item': emit({'type':'item.completed','item':{'id':'a','type':'agent_message','text':'重复'}})
emit({'type':'turn.completed','usage':{}})
if mode=='duplicate': emit({'type':'turn.completed','usage':{}})
if mode=='nonzero': sys.exit(1)
''')
    script.chmod(0o755)
    monkeypatch.setenv('NEWS_READER_CODEX', str(script))
    monkeypatch.setenv('CODEX_TEST_LOG', str(log))
    monkeypatch.setenv('CODEX_TEST_MODE', 'success')
    # Keep application tests at NR's stable JSONL boundary. Separate integration
    # tests run the installed OAR adapter against app-server and real Codex.
    import oar_client
    native_bridge, app_bridge = oar_client.bridge_command, news_chat.bridge_command
    fixture = Path(__file__).parent / 'fixtures/fake_oar_codex.py'
    def bridge(session_id, original):
        if session_id.startswith('newsreader-codex-'):
            return [sys.executable, str(fixture), '--session-id', session_id]
        return original(session_id)
    monkeypatch.setattr(oar_client, 'bridge_command', lambda session_id: bridge(session_id, native_bridge))
    monkeypatch.setattr(news_chat, 'bridge_command', lambda session_id: bridge(session_id, app_bridge))
    monkeypatch.setattr(agent_jobs, 'bridge_command', lambda session_id: bridge(session_id, native_bridge))
    return log


def select_codex(app, monkeypatch, config=None):
    config = CONFIG if config is None else config
    settings = default_app_settings()
    settings['agent'].update(runtime='codex', codex=dict(config))
    monkeypatch.setattr(configuration, 'load_app_settings', lambda: settings)
    return settings


@pytest.mark.parametrize('config', [None, {'model': []}, {'model': '--unsafe'}, {'profile':'../../unsafe'},
                                   {'profile':'bad name'}, {'sandbox':'danger-full-access'}, {'model':'x'*121}])
def test_invalid_config_rejected(config):
    with pytest.raises(ValueError): codex.normalize_config(config)


@pytest.mark.parametrize('mode,error', [('auth','codex_auth_required'),('malformed','codex_protocol_error'),
 ('unknown','codex_protocol_error'),('empty','codex_empty_answer'),('missing','codex_protocol_error'),
 ('duplicate','codex_protocol_error'),('duplicate_item','codex_protocol_error'),
 ('runtime_error','codex_turn_failed'),('nonzero','codex_protocol_error')])
def test_sync_strict_failure_and_redaction(tmp_path, monkeypatch, mode, error):
    fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE',mode)
    with pytest.raises(RuntimeError) as raised:
        codex.run_archive(CONFIG, 'private prompt', timeout=4)
    assert str(raised.value)==error
    assert 'DO_NOT_EXPOSE' not in str(raised.value)


@pytest.mark.parametrize('mode', ['success', 'diagnostics_success'])
def test_sync_archives_start_independent_turns(tmp_path, monkeypatch, mode):
    log = fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', mode)
    for prompt in ('private prompt', 'second archive'):
        assert codex.run_archive(CONFIG, prompt) == ('有效最终结论', THREAD)
    rows = [json.loads(line) for line in log.read_text().splitlines()]
    assert [row['prompt'] for row in rows] == ['private prompt', 'second archive']
    for row in rows:
        assert row['task'] == 'chat_archive' and not row['resume']
        assert row['prompt'] not in row['args']


def test_state_mapping_is_private_atomic_and_runtime_isolated(tmp_path):
    codex.write_thread(tmp_path,CONFIG,THREAD)
    assert codex.read_thread(tmp_path,CONFIG)==THREAD
    assert (tmp_path/'codex-session.json').stat().st_mode & 0o777 == 0o600
    with pytest.raises(RuntimeError): codex.read_thread(tmp_path,{**CONFIG,'model':'changed'})
    (tmp_path/'codex-session.json').write_text(json.dumps({'runtime':'pi','config':CONFIG,'thread_id':THREAD}))
    with pytest.raises(RuntimeError,match='codex_session_invalid'): codex.read_thread(tmp_path,CONFIG)


def test_settings_defaults_persistence_and_invalid_runtime(tmp_path, monkeypatch):
    import settings
    path=tmp_path/'settings.json'
    monkeypatch.setenv('NEWS_READER_APP_SETTINGS_PATH',str(path))
    assert settings.load_app_settings()['agent']['runtime']=='pi'
    value=settings.default_app_settings();value['agent'].update(runtime='codex',codex=CONFIG)
    settings.save_app_settings(value)
    assert settings.load_app_settings()['agent']['codex']==CONFIG
    assert settings.load_app_settings()['agent']['runtime']=='codex'
    import app
    monkeypatch.setattr(configuration,'load_app_settings',settings.load_app_settings)
    assert configuration.current_runtime_settings()['agent']['runtime']=='codex'
    assert app.runtime.preferences.validate_runtime_settings(value)['agent']==value['agent']
    for bad in ('other',[],{}):
        value['agent']['runtime']=bad
        with pytest.raises(ValueError): app.runtime.preferences.validate_runtime_settings(value)


@pytest.mark.parametrize('mode,error',[('empty','codex_empty_answer'),('missing','codex_protocol_error'),
 ('unknown','codex_protocol_error'),('duplicate','codex_protocol_error'),('auth','codex_auth_required'),
 ('runtime_error','codex_turn_failed'),('diagnostics_empty','codex_empty_answer'),
 ('diagnostics_duplicate_item','codex_protocol_error')])
def test_background_failure_no_session_promotion_and_safe_retry(tmp_path,monkeypatch,mode,error):
    app,client,item,_,_=_setup_agent_api_fixture(tmp_path,monkeypatch)
    fake_codex(tmp_path,monkeypatch);select_codex(app,monkeypatch)
    first=client.post(f"/api/news/{item['id']}/agent/jobs",json={'question':'request'}).get_json()
    monkeypatch.setenv('CODEX_TEST_MODE',mode)
    assert app.runtime.agent.process_pending_agent_once()
    payload=app.runtime.sessions.load_agent_payload(item['id']);job=payload['jobs'][-1]
    assert (job['status'],job['error'])==('failed',error)
    assert 'DO_NOT_EXPOSE' not in json.dumps(payload)
    with app.runtime.db.agent_connect() as conn:
        assert conn.execute('SELECT executor_session_id FROM agent_sessions').fetchone()[0]==''
    monkeypatch.setenv('CODEX_TEST_MODE','success')
    assert client.post(f"/api/news/{item['id']}/agent/jobs/{first['job_id']}/retry").status_code==202
    assert app.runtime.agent.process_pending_agent_once()
    assert app.runtime.sessions.load_agent_payload(item['id'])['jobs'][-1]['status']=='succeeded'


@pytest.mark.parametrize('mode', ['success', 'diagnostics_success'])
def test_background_resume_settings_sticky_archive_and_new_session(tmp_path,monkeypatch,mode):
    app,client,item,_,_=_setup_agent_api_fixture(tmp_path,monkeypatch)
    log=fake_codex(tmp_path,monkeypatch);settings=select_codex(app,monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', mode)
    first=client.post(f"/api/news/{item['id']}/agent/jobs",json={'question':'first'}).get_json()
    assert first['session']['provider']=='codex' and first['session']['executor_config']==CONFIG
    assert app.runtime.agent.process_pending_agent_once()
    payload=client.get(f"/api/news/{item['id']}/agent/session").get_json()
    assert payload['jobs'][-1]['answer_text']=='有效最终结论'
    assert 'DO_NOT_EXPOSE' not in json.dumps(payload)
    settings['agent']['runtime']='pi';settings['agent']['codex']['model']='changed'
    settings['llm']['pi_chat']={'provider':'ollama','model':'minimax-m3:cloud'}
    second=client.post(f"/api/news/{item['id']}/agent/jobs",json={'question':'second','session_id':first['session']['id']})
    assert second.status_code==202 and second.get_json()['session']['provider']=='codex'
    assert app.runtime.agent.process_pending_agent_once()
    archive=client.post(f"/api/news/{item['id']}/chat/archive",json={'agent_session_id':first['session']['id'],
        'messages':[{'role':'user','content':'question'},{'role':'assistant','content':'answer'}]})
    assert archive.status_code==200 and archive.get_json()['provider']=='codex'
    rows=[json.loads(line) for line in log.read_text().splitlines()]
    assert rows[1]['transport'] == 'oar' and rows[1]['resume'] == THREAD
    assert rows[1]['codex']['model'] == 'test-model'
    assert rows[2]['transport'] == 'oar' and rows[2]['task'] == 'chat_archive'
    assert rows[2]['resume'] == '' and rows[2]['web_search'] == 'disabled'
    assert app.runtime.sessions.load_agent_payload(item['id'])['session']['id']==first['session']['id']
    fresh=client.post(f"/api/news/{item['id']}/agent/session",json={'new_session':True})
    assert fresh.status_code==200 and fresh.get_json()['session']['provider']=='pi'


@pytest.mark.parametrize('window',['command','registration','cleanup'])
def test_codex_stop_during_launch_or_cleanup_blocks_retry_until_reaped(tmp_path,monkeypatch,window):
    app,client,item,_,_=_setup_agent_api_fixture(tmp_path,monkeypatch)
    fake_codex(tmp_path,monkeypatch);select_codex(app,monkeypatch)
    submitted=client.post(f"/api/news/{item['id']}/agent/jobs",json={'question':'request'}).get_json()
    entered,release=threading.Event(),threading.Event()
    if window=='command':
        original=app.runtime.agent._agent_process_command
        def held(*a,**kw):
            entered.set();assert release.wait(8);return original(*a,**kw)
        monkeypatch.setattr(app.runtime.agent,'_agent_process_command',held)
    elif window=='registration':
        original=subprocess.Popen
        def held(*a,**kw):
            proc=original(*a,**kw)
            if len(a[0])>1 and a[0][1].endswith('fake_oar_codex.py'):
                entered.set();assert release.wait(8)
            return proc
        monkeypatch.setattr(subprocess,'Popen',held)
    else:
        original=agent_jobs.terminate_group
        def held(*a,**kw):
            result=original(*a,**kw)
            if threading.current_thread() is worker:
                entered.set();assert release.wait(8)
            return result
        monkeypatch.setattr(agent_jobs,'terminate_group',held)
    worker=threading.Thread(target=app.runtime.agent.process_pending_agent_once);worker.start()
    try:
        assert entered.wait(5)
        response=client.post(f"/api/news/{item['id']}/agent/jobs/{submitted['job_id']}/stop")
        assert response.get_json()['job']['status']=='stopping'
        assert client.post(f"/api/news/{item['id']}/agent/jobs/{submitted['job_id']}/retry").status_code==409
        assert client.post(f"/api/news/{item['id']}/agent/jobs",json={'question':'overlap'}).status_code==409
    finally:
        release.set();worker.join(8)
    assert not worker.is_alive()
    assert app.runtime.sessions.load_agent_payload(item['id'])['jobs'][-1]['status']=='stopped'
    assert client.post(f"/api/news/{item['id']}/agent/jobs/{submitted['job_id']}/retry").status_code==202
    assert app.runtime.agent.process_pending_agent_once()
    assert app.runtime.sessions.load_agent_payload(item['id'])['jobs'][-1]['status']=='succeeded'


@pytest.mark.parametrize('field', ['profile', 'provider'])
def test_retired_overrides_cannot_run_or_resume_via_any_adapter(tmp_path, monkeypatch, field):
    log = fake_codex(tmp_path, monkeypatch)
    retired = {**CONFIG, field: 'saved'}
    for call in (lambda: codex.normalize_config(retired),
                 lambda: codex.oar_request(retired, 'question', state_dir=tmp_path)):
        with pytest.raises(ValueError, match='codex_advanced_config_removed'):
            call()
    (tmp_path / 'codex-session.json').write_text(json.dumps({'runtime': 'codex', 'config': retired, 'thread_id': THREAD}))
    with pytest.raises(RuntimeError, match='codex_session_invalid'):
        codex.read_thread(tmp_path, CONFIG)
    assert not log.exists()


def test_old_empty_overrides_keep_existing_native_session(tmp_path):
    (tmp_path / 'codex-session.json').write_text(json.dumps({'runtime': 'codex',
        'config': {**CONFIG, 'profile': '', 'provider': ''}, 'thread_id': THREAD}))
    assert codex.read_thread(tmp_path, CONFIG) == THREAD
    assert codex.saved_config(tmp_path) == CONFIG


def test_pi_saved_session_and_archive_remain_pi_after_runtime_change(tmp_path, monkeypatch):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    pi_log = _install_fake_oar(tmp_path, monkeypatch)
    codex_log = fake_codex(tmp_path, monkeypatch)
    settings = select_codex(app, monkeypatch)
    settings['agent']['runtime'] = 'pi'
    settings['llm']['pi_chat'] = {'provider':'ollama','model':'minimax-m3:cloud'}
    first = client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'Pi first'}).get_json()
    assert first['session']['provider'] == 'pi'
    assert app.runtime.agent.process_pending_agent_once()
    settings['agent']['runtime'] = 'codex'
    second = client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'Pi next', 'session_id': first['session']['id']})
    assert second.get_json()['session']['provider'] == 'pi'
    assert app.runtime.agent.process_pending_agent_once()
    archived = client.post(f"/api/news/{item['id']}/chat/archive", json={
        'agent_session_id': first['session']['id'], 'runtime': 'codex',
        'messages': [{'role': 'user', 'content': 'question'}, {'role': 'assistant', 'content': 'answer'}]})
    assert archived.status_code == 200 and archived.get_json()['provider'] == 'pi'
    assert not codex_log.exists()
    assert len(pi_log.read_text().splitlines()) == 3


def test_failed_archive_leaves_saved_note_and_session_unchanged(tmp_path, monkeypatch):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch)
    first = client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'first'}).get_json()
    assert app.runtime.agent.process_pending_agent_once()
    with app.runtime.db.connect() as conn:
        conn.execute('INSERT INTO article_notes(url,note,created_at,updated_at) VALUES(?,?,?,?)',
                     (item['url'], '保留的旧笔记', database.now_ts(), database.now_ts()))
        conn.commit()
    before = app.runtime.sessions.load_agent_payload(item['id'])
    monkeypatch.setenv('CODEX_TEST_MODE', 'empty')
    failed = client.post(f"/api/news/{item['id']}/chat/archive", json={
        'agent_session_id': first['session']['id'],
        'messages': [{'role': 'user', 'content': 'question'}, {'role': 'assistant', 'content': 'answer'}]})
    assert failed.status_code == 502 and failed.get_json()['error'] == 'codex_empty_answer'
    with app.runtime.db.connect() as conn:
        assert conn.execute('SELECT note FROM article_notes WHERE url=?', (item['url'],)).fetchone()[0] == '保留的旧笔记'
    assert app.runtime.sessions.load_agent_payload(item['id']) == before


@pytest.mark.parametrize('orphan', [False, True])
def test_missing_or_orphaned_native_mapping_fails_without_starting_new_turn(tmp_path, monkeypatch, orphan):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    log = fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch)
    first = client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'first'}).get_json()
    assert app.runtime.agent.process_pending_agent_once()
    session_id = first['session']['id']
    if orphan:
        with app.runtime.db.agent_connect() as conn:
            conn.execute("UPDATE agent_sessions SET executor_session_id='' WHERE id=?", (session_id,))
            conn.commit()
    else:
        (app.runtime.sessions.agent_session_runtime_dir('newsreader-codex-agent-' + session_id) / 'codex-session.json').unlink()
    assert client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'next', 'session_id': session_id}).status_code == 202
    assert app.runtime.agent.process_pending_agent_once()
    assert app.runtime.sessions.load_agent_payload(item['id'])['jobs'][-1]['error'] == 'codex_session_invalid'
    assert len(log.read_text().splitlines()) == 1


def test_sync_timeout_reaps_process_group(tmp_path, monkeypatch):
    import time
    fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', 'hang')
    start = time.monotonic()
    with pytest.raises(RuntimeError, match='codex_timeout'):
        codex.run_archive(CONFIG, 'request', timeout=0.3)
    assert time.monotonic() - start < 5


def test_macos_zombie_leader_permission_error_reaps_and_retries(monkeypatch):
    import oar_client
    import signal
    calls = []
    class Child:
        pid = 987654
        reaped = False
        def poll(self):
            self.reaped = True
            return 0
        def wait(self, timeout):
            self.reaped = True
            return 0
    child = Child()
    def killpg(pid, sig):
        assert pid == child.pid
        calls.append(sig)
        if not child.reaped:
            raise PermissionError('zombie leader')
    monkeypatch.setattr(oar_client.os, 'killpg', killpg)
    oar_client.terminate_group(child)
    assert calls == [signal.SIGTERM, signal.SIGTERM, signal.SIGKILL]


def test_permission_error_for_live_process_is_not_ignored(monkeypatch):
    import oar_client
    class Child:
        pid = 987654
        def poll(self): return None
        def wait(self, timeout): raise subprocess.TimeoutExpired('live child', timeout)
    def denied(*args): raise PermissionError('live child')
    monkeypatch.setattr(oar_client.os, 'killpg', denied)
    with pytest.raises(PermissionError): oar_client.terminate_group(Child())


def test_sync_archive_keeps_saved_codex_config_after_default_changes(tmp_path, monkeypatch):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    log = fake_codex(tmp_path, monkeypatch)
    settings = select_codex(app, monkeypatch)
    session_id = 'newsreader-codex-chat-' + THREAD
    codex.write_thread(app.runtime.sessions.agent_session_runtime_dir(session_id), CONFIG, THREAD)
    settings['agent']['runtime'] = 'pi'
    settings['agent']['codex']['model'] = 'changed'
    result = client.post(f"/api/news/{item['id']}/chat/archive", json={
        'session_id': session_id,
        'messages': [{'role': 'assistant', 'content': '已保存的历史回答'}]})
    assert result.status_code == 200 and result.get_json()['provider'] == 'codex'
    rows = [json.loads(line) for line in log.read_text().splitlines()]
    assert rows[-1]['transport'] == 'oar' and rows[-1]['task'] == 'chat_archive'
    assert rows[-1]['resume'] == '' and rows[-1]['web_search'] == 'disabled'
    assert rows[-1]['codex']['model'] == 'test-model'


def test_sync_pi_archive_does_not_change_family_after_default_changes(tmp_path, monkeypatch):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    log = fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch)
    calls = []
    monkeypatch.setattr(app.runtime.chat, 'run_pi_chat_archive', lambda **kw: calls.append(kw) or {
        'summary': 'Pi saved archive', 'provider': 'pi', 'model': kw['pi_model']})
    result = client.post(f"/api/news/{item['id']}/chat/archive", json={
        'session_id': 'newsreader-oar-chat-saved-id',
        'messages': [{'role': 'assistant', 'content': 'Pi saved answer for archival.'}]})
    assert result.status_code == 200 and result.get_json()['provider'] == 'pi'
    assert len(calls) == 1 and not log.exists()


def test_codex_background_timeout_does_not_promote_session(tmp_path, monkeypatch):
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', 'hang')
    monkeypatch.setattr(agent_jobs, 'AGENT_JOB_TIMEOUT_SECONDS', 0.3)
    client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'timeout'})
    assert app.runtime.agent.process_pending_agent_once()
    saved = app.runtime.sessions.load_agent_payload(item['id'])
    assert saved['jobs'][-1]['status'] == 'failed' and saved['jobs'][-1]['error'] == 'agent_timeout'
    with app.runtime.db.agent_connect() as conn:
        assert conn.execute('SELECT executor_session_id FROM agent_sessions WHERE id=?', (saved['session']['id'],)).fetchone()[0] == ''
    assert not app.runtime.agent.processes
    assert not list(app.runtime.db.agent_dir.glob('*/codex-session.json'))


@pytest.mark.parametrize('mode,error', [
    ('empty', 'codex_empty_answer'), ('missing', 'codex_protocol_error'),
    ('duplicate_item', 'codex_protocol_error'), ('duplicate', 'codex_protocol_error'),
    ('unknown', 'codex_protocol_error'), ('nonzero', 'codex_protocol_error'),
    ('runtime_error', 'codex_turn_failed'),
])
def test_sync_diagnostics_do_not_bypass_terminal_and_exit_checks(tmp_path, monkeypatch, mode, error):
    fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', 'diagnostics_' + mode)
    with pytest.raises(RuntimeError, match='^' + error + '$'):
        codex.run_archive(CONFIG, 'request', timeout=4)


@pytest.mark.parametrize('mode', ['custom_provider', 'probe_unknown'])
def test_custom_provider_runs_without_login_probe(tmp_path, monkeypatch, mode):
    log = fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('CODEX_TEST_MODE', mode)
    answer, native_id = codex.run_archive(CONFIG, 'hello')
    assert answer == '有效最终结论' and native_id == THREAD
    invocation = json.loads(log.read_text().splitlines()[0])
    assert not any(arg.startswith('model_provider=') for arg in invocation['args'])


def test_retired_preferences_are_removed_without_changing_default_session(tmp_path, monkeypatch):
    import settings
    monkeypatch.setenv('NEWS_READER_APP_SETTINGS_PATH', str(tmp_path / 'settings.json'))
    fake_codex(tmp_path, monkeypatch)
    assert codex.normalize_config(CONFIG) == CONFIG
    codex.write_thread(tmp_path, CONFIG, THREAD)
    assert codex.read_thread(tmp_path, {**CONFIG, 'provider': ''}) == THREAD
    configured = {**CONFIG, 'provider': 'old-service', 'profile': 'old-profile'}
    value = settings.default_app_settings()
    original_pi = dict(value['llm']['pi_chat'])
    value['agent'].update(runtime='codex', codex=configured)
    settings.save_app_settings(value)
    loaded = settings.load_app_settings()
    assert loaded['agent']['codex'] == CONFIG
    assert loaded['llm']['pi_chat'] == original_pi
    with pytest.raises(RuntimeError, match='codex_session_invalid'):
        codex.read_thread(tmp_path, configured)
    for provider in ([], 'bad name', '--evil', 'x' * 81, 'bad"provider'):
        with pytest.raises(ValueError):
            codex.normalize_config({**CONFIG, 'provider': provider})


def test_status_missing_cli_is_not_confused_with_auth(monkeypatch):
    monkeypatch.setenv('NEWS_READER_CODEX', '/nonexistent/task407-codex')
    with pytest.raises(RuntimeError, match='codex_missing'):
        codex.require_ready()


def test_run_does_not_call_login_status(tmp_path, monkeypatch):
    fake_codex(tmp_path, monkeypatch)
    original = codex.subprocess.run
    def run(args, **kwargs):
        if args[-2:] == ['login', 'status']:
            pytest.fail('News execution probed login status')
        return original(args, **kwargs)
    monkeypatch.setattr(codex.subprocess, 'run', run)
    assert codex.run_archive(CONFIG, 'hello')[0] == '有效最终结论'


@pytest.mark.parametrize('mode', ['custom_provider', 'probe_unknown'])
def test_background_execution_not_gated_by_openai_login(tmp_path, monkeypatch, mode):
    import time
    app, client, item, _, _ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch, CONFIG)
    monkeypatch.setenv('CODEX_TEST_MODE', mode)
    response = client.post(f"/api/news/{item['id']}/agent/jobs", json={'question': 'hello'})
    assert response.status_code == 202
    assert app.runtime.agent.process_pending_agent_once()
    job = app.runtime.sessions.load_agent_payload(item['id'])['jobs'][-1]
    assert job['status'] == 'succeeded', job['error']


def test_restart_after_codex_mapping_write_before_database_commit(tmp_path, monkeypatch):
    app, client, item, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    log = fake_codex(tmp_path, monkeypatch)
    select_codex(app, monkeypatch)
    path = f"/api/news/{item['id']}/agent"
    job = client.post(path + "/jobs", json={"question": "中断前的问题"}).json
    session_id = job["session"]["id"]
    directory = app.runtime.sessions.agent_session_runtime_dir("newsreader-codex-agent-" + session_id)
    with app.runtime.db.agent_connect() as conn:
        conn.execute("""CREATE TRIGGER interrupt_codex_binding BEFORE UPDATE OF executor_session_id ON agent_sessions
            WHEN NEW.executor_session_id <> '' BEGIN SELECT RAISE(ABORT, 'interrupt_codex_binding'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="interrupt_codex_binding"):
        app.runtime.agent.process_pending_agent_once()
    assert codex.read_thread(directory, CONFIG) == THREAD
    with app.runtime.db.agent_connect() as conn:
        assert conn.execute("SELECT executor_session_id FROM agent_sessions WHERE id=?", (session_id,)).fetchone()[0] == ""
        assert conn.execute("SELECT status FROM agent_jobs WHERE id=?", (job["job_id"],)).fetchone()[0] in {"running", "streaming"}
        assert conn.execute("SELECT COUNT(*) FROM agent_notifications").fetchone()[0] == 0
        conn.execute("DROP TRIGGER interrupt_codex_binding")

    restarted = app.create_app()
    runtime = restarted.extensions["newsreader"]
    runtime.initialize()
    assert runtime.sessions.mark_agent_jobs_interrupted() == 1
    assert runtime.sessions.mark_agent_jobs_interrupted() == 0
    client = restarted.test_client()
    interrupted, = client.get(path + "/session").json["jobs"]
    assert (interrupted["status"], interrupted["error"], interrupted["answer_text"]) == ("interrupted", "service_restarted", "")
    assert client.post(path + "/jobs/" + job["job_id"] + "/retry").status_code == 202
    assert runtime.agent.process_pending_agent_once()
    failed = client.get(path + "/session").json["jobs"][-1]
    assert (failed["status"], failed["error"], failed["answer_text"]) == ("failed", "codex_session_invalid", "")
    assert len(log.read_text().splitlines()) == 1
    fresh = client.post(path + "/session", json={"new_session": True}).json["session"]
    assert fresh["id"] != session_id
    assert client.post(path + "/jobs", json={"question":"从新会话继续", "session_id":fresh["id"]}).status_code == 202
    assert runtime.agent.process_pending_agent_once()
    assert client.get(path + "/session").json["jobs"][-1]["status"] == "succeeded"
    assert [json.loads(line)["resume"] for line in log.read_text().splitlines()] == ["", ""]
