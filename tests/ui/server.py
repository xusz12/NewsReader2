"""Isolated UI fixture server: real SQLite/API, no model calls or background workers."""

import hashlib
import json
import os
import sys
import tempfile
import threading
import uuid
import re
import time
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))
from legacy_title_seed import seed_title, title_id
TEMP = tempfile.TemporaryDirectory(prefix='newsreader-ui-')
RUNTIME = Path(TEMP.name)
for name, path in {
    'DB_PATH': RUNTIME / 'news.sqlite3',
    'APP_SETTINGS_PATH': RUNTIME / 'settings.json',
    'AGENT_DB_PATH': RUNTIME / 'agent.sqlite3',
    'AGENT_RUNTIME_DIR': RUNTIME / 'agent',
    'PERSONAL_ASSISTANT_DIR': RUNTIME / 'personal-assistant',
    'UPDATER_DIR': RUNTIME / 'updater',
    'MEDIA_CACHE_DIR': RUNTIME / 'media',
    'DAILY_NEWS_DIR': RUNTIME / 'daily',
    'DAILY_BRIEFING_DIR': RUNTIME / 'briefings',
}.items():
    os.environ['NEWS_READER_' + name] = str(path)
(RUNTIME / 'daily').mkdir()
(RUNTIME / 'settings.json').write_text(json.dumps({'llm': {'pi_chat': {'provider': 'test', 'model': 'test-model'}}}))
import agent_notifications
import antigravity_models
import database_schema
import dsh_models
import flask
import model_catalogs
import news_classification
import news_collection
import news_summaries
import news_versions
import periodic_reports
import pi_models
import recommendation_learning
import source_deletion
import topic_tracking
import x_accounts
from nr import database, news_chat, preferences
import app as module
module.ensure_db()
# Personal assistant fixtures keep the real persistence/tool APIs, replacing
# only model generation. No CLI, credentials or live library are touched.
personal_mode = {"value": "success"}
reminder_fixture = {"book": [], "release": threading.Event(), "failure": False}
reminder_fixture["release"].set()
import personal_assistant_tools

class ReminderFixtureTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return module.app.extensions["personal_assistant"].scheduler.clock().astimezone(tz)

personal_assistant_tools.datetime = ReminderFixtureTime
def fixture_personal(**kwargs):
    if kwargs["state_dir"].parent.name == "_reminders":
        kwargs["emit"]({"type":"oar_progress","phase":"searching"})
        if not reminder_fixture["release"].wait(22):
            raise TimeoutError()
        if reminder_fixture["failure"]:
            raise RuntimeError("oar_auth_required")
        return reminder_fixture.get("answer", "公告已公布，请带好会议资料。")
    mode = personal_mode["value"]
    if mode == "compacting":
        kwargs["emit"]({"type":"oar_progress","phase":"compacting"})
        while personal_mode["value"] == "compacting":
            if kwargs["stopped"]():
                raise RuntimeError("assistant_stopped")
            time.sleep(.02)
    if mode == "web_search":
        for phase, tool in (("web_search", "mcp__nr_web__web_search"), ("web_fetch", "mcp__nr_web__web_fetch"), ("tool", "nr_query")):
            kwargs["emit"]({"type":"oar_tool", "tool":tool})
            while personal_mode["value"] == phase:
                if kwargs["stopped"]():
                    raise RuntimeError("assistant_stopped")
                time.sleep(.02)
    until = time.monotonic() + (30 if mode in ("wait", "wait_empty") else .2)
    if mode != "wait_empty":
        kwargs["emit"]({"type":"text_delta", "delta":"正在查阅 NR…"})
    while time.monotonic() < until or personal_mode["value"] == "writing":
        if kwargs["stopped"]():
            raise RuntimeError("assistant_stopped")
        time.sleep(.02)
    if mode == "fail":
        raise RuntimeError("assistant_failed")
    from personal_assistant_tools import ToolServer
    tools = ToolServer(kwargs["db"], kwargs["workspace"], kwargs["state_db"], kwargs["job_id"])
    count = tools.call("nr_query", {"sql":"SELECT count(*) FROM items"})["rows"][0][0]
    with module.app.extensions["personal_assistant"].connect() as conn:
        message = conn.execute("SELECT id,content FROM messages WHERE role='user' ORDER BY id DESC LIMIT 1").fetchone()
    if message["content"] == "请安排测试会议提醒":
        for spec in reminder_fixture["book"]:
            tools.call("reminder_schedule", spec)
        return "已建立会议提醒。"
    if "记住" in message["content"]:
        memory = tools.call("memory_read", {"path":"notes/关注方向.md"})
        tools.call("memory_write", {"path":"notes/关注方向.md", "revision":memory["revision"],
            "content":"用户关注政策的长期影响；依据 → 传导过程 → 预判。", "source_message_ids":[message["id"]]})
    return f"已查询 NR 库内 {count} 条新闻。\n\n你的关注方向会保存在独立工作区，讨论可以随时继续。"
module.app.extensions["personal_assistant"].runner = fixture_personal

@module.app.post('/__test/personal-assistant')
def configure_personal_fixture():
    value = flask.request.get_json() or {}
    personal_mode["value"] = value.get("mode", "success")
    if value.get("reset"):
        service = module.app.extensions["personal_assistant"]
        from personal_assistant_reminders import BEIJING
        reminder_fixture["release"].set()
        reminder_fixture["failure"] = False
        reminder_fixture.pop("answer", None)
        service.scheduler.clock = lambda: datetime.now(BEIJING)
        service.ensure()
        with service.connect() as conn:
            conn.execute("UPDATE jobs SET stop_requested=1 WHERE status IN ('queued','running')")
        import shutil
        with service.work_lock(wait=True), service.guard:
            shutil.rmtree(service.root)
            service.initialized = False
    return flask.jsonify(ok=True)
@module.app.post("/__test/personal-reminder")
def control_fixture_reminder():
    from personal_assistant_reminders import BEIJING, local_input
    value = flask.request.get_json()
    service = module.app.extensions["personal_assistant"]
    at = datetime.now(BEIJING)
    if value.get("now"):
        service.scheduler.clock = lambda: local_input(value["now"])
    if value.get("book"):
        planned = (at + timedelta(hours=1)).strftime("%Y-%m-%d %H:%M")
        reminder_fixture["book"] = [item if isinstance(item, dict) else
                                    {"title":item, "mode":"agent", "instruction":"查询会议公告和会前准备",
                                     "schedule":{"kind":"once","at":planned}} for item in value["book"]]
        service.send("main","请安排测试会议提醒",str(uuid.uuid4()), quote=value.get("quote"), quotes=value.get("quotes", ()))
    if "hold" in value:
        if value["hold"]:
            reminder_fixture["release"].clear()
        else:
            reminder_fixture["release"].set()
    if "failure" in value:
        reminder_fixture["failure"] = value["failure"]
    if "answer" in value:
        reminder_fixture["answer"] = value["answer"]
    if value.get("advance") or value.get("advance_to"):
        service.scheduler.clock = lambda: local_input(value["advance_to"]) if value.get("advance_to") else at + timedelta(hours=2)
        threading.Thread(target=service.scheduler.drain, kwargs={"wait":True}, daemon=True).start()
    return flask.jsonify(ok=True)

# Summary UI exercises real preview/transaction APIs against this temporary DB.
# Only model execution is replaced; never invoke a user's CLI from this server.
summary_mode = {"value": "success"}
# The fixture news is dated October 10–14; its selection window must not age
# with the machine's clock while the real preview/selection code is exercised.
class SummaryFixtureDate(date):
    @classmethod
    def today(cls):
        return cls(2026, 10, 14)

news_summaries.selection.date = SummaryFixtureDate
news_summaries.native_config_stamp = lambda config: []
def fixture_summary(config, prompt, cancel, diagnostics):
    mode = summary_mode["value"]
    end = time.monotonic() + (30 if mode == "wait" else .25)
    while time.monotonic() < end:
        if cancel():
            raise RuntimeError("summary_cancelled")
        time.sleep(.02)
    if mode == "fail":
        raise RuntimeError("summary_runtime_failed")
    refs = re.findall(r"^(N\d+) \|", prompt, re.M)
    ref = refs[0]
    if mode == "multiline":
        second = refs[1] if len(refs) > 1 else ref
        return (
            "## 本期主要变化\n\n"
            "2026-10-14，算力基建投资与数据中心交易持续落地。[[" + ref + "]]\n\n"
            "## 算力与数据中心\n\n"
            "**其他算力与数据中心交易在2026-10-13至2026-10-14持续落地**：\n"
            "2026-10-13，示例公司签约AI数据中心初步协议，推进算力部署；[[" + ref + "]]\n"
            "2026-10-14，另一基建商增持数据中心资产并谈判收购；[[" + second + "]]\n"
            "报道日期不明，配套冷却与供电方案同步扩展。[[" + second + "]]"
        )
    return ("## 本期主要变化\n\n准备金变化、先进制程与开源推理模型构成本期关注的三条线索。[[" + ref + "]]\n\n"
            "## 科技与流动性的发展脉络\n\n- **宏观政策**：材料讨论了准备金水平及短期融资压力。[[" + ref + "]]\n"
            "- **科技产业**：报道涉及先进制程试产与推理模型部署。[[" + ref + "]]\n\n"
            "## 继续观察\n\n当前材料不足以判断后续效果，需要继续跟踪披露。[[" + ref + "]]")
module.runtime.jobs.summaries.runner = fixture_summary
# Do not inspect local credentials or call model catalogs in UI tests.
preferences.provider_secret_value = lambda provider: ''
preferences.provider_has_configured_key = lambda provider: False
preferences.deepseek_settings_snapshot = lambda model, *, refresh=False: {
    'service': {'configured': False, 'status_text': '未配置密钥'},
    'catalog': {'options': []},
}
preferences.pi_chat_settings_snapshot = lambda *args: {
    'service': {'configured': True},
    'catalog': {'provider_options': [{'value': 'test', 'label': 'Test provider'}], 'options': [{'value': 'test-model', 'label': 'Test model'}], 'model_options_by_provider': {'test': [{'value': 'test-model', 'label': 'Test model', 'reasoning_efforts': ['off', 'low', 'high']}]}},
}
model_catalogs.codex_catalog = lambda config: {
    'source': 'fixture-codex', 'error': '', 'default_label': '沿用本机默认', 'resolved_default_model': '',
    'options': [
        {'value': 'ui-catalog-a', 'label': 'ui-catalog-a', 'reasoning_efforts': ['low', 'high']},
        {'value': 'ui-catalog-b', 'label': 'ui-catalog-b', 'reasoning_efforts': ['medium']},
        *[{'value': name, 'label': name, 'reasoning_efforts': ['low', 'high']} for name in (
            'ui-running', 'ui-failed', 'ui-success', 'report-model', 'chat-model',
            'daily-default', 'periodic-default', 'daily-edited', 'periodic-edited',
        )],
    ],
}
# Deterministic archive generation; the real archive API still persists and tags the card.
def fixture_archive(**kwargs):
    return {'provider': 'pi', 'model': 'fixture', 'summary': '关注准备金与融资利率。\n传导仍待核实。'}
module.runtime.chat.run_pi_chat_archive = fixture_archive
news_chat.run_codex_chat_archive = fixture_archive
@module.app.post('/__test/seed-trend-note')
def seed_trend_note():
    with module.runtime.db.connect() as conn:
        conn.execute("""INSERT OR IGNORE INTO market_trend_notes(id, date_key, tag, direction, note, created_at, updated_at)
            VALUES (73, '2026-06-01', '历史板块', 'bearish', ?, '2026-06-01', '2026-06-02')""",
            ("观察库存变化。\n\nhttps://example.test/" + "evidence" * 30,))
    return {"ok": True}


fixtures = json.loads((ROOT / 'tests/ui/articles.json').read_text())
with module.runtime.db.connect() as conn:
    for index in range(65):
        item = fixtures[index % len(fixtures)]
        ident = f'ui-{index:03}'
        date = f'2026-10-{14 - index // 15:02}'
        published = f'{date} {14 - index % 12:02}:02:18'
        url = item['url'] + f'/ui-{index}'
        original = item['original']
        if index == 64:
            original += '\n\n📌 **重复判断** 与 [引用](https://example.com/重复判断) 和 `code`。\n\n重复判断。'
        title = item['title'] if index < len(fixtures) else f'{item["title"]} · 历史 {index}'
        conn.execute('INSERT INTO items(id,source_file,item_order,published_at,date,time,source,source_type,source_name,title,summary,url,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                     (ident, f'dailyFreshNews_{date}.md', index, published,date,published[11:16],item['source'],'news',item['source'],title,item['summary'],url,published,published))
        conn.execute('INSERT INTO article_details(url,title,author,published_at,content,content_length,fetched_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
                     (url,title,'News desk',published,original,len(original),published,published))
        conn.execute('INSERT INTO article_ai(url,model,key_points_zh,conclusion_zh,body_zh,generated_at,updated_at) VALUES (?,?,?,?,?,?,?)',
                     (url,'deepseek-v4-flash',json.dumps(item['points'],ensure_ascii=False),item['conclusion'],item['body'],published,published))
        if index == 0:
            conn.execute('INSERT INTO item_state(item_id,important_at,updated_at) VALUES (?,?,?)',(ident,published,published))
            conn.execute('INSERT INTO article_notes(url,note,created_at,updated_at) VALUES (?,?,?,?)',(url,'关注准备金变化与流动性传导。',published,published))
        if index == 4:
            conn.execute('INSERT INTO item_state(item_id,favorite_at,updated_at) VALUES (?,?,?)',(ident,published,published))
with module.runtime.db.connect() as conn:
    # Existing fixture bodies represent the pre-upgrade reading queue. Exercise
    # its one-time migration; new prefetched fixtures below remain independent.
    conn.execute("DELETE FROM news_version_migrations WHERE name='explicit_read_later'")
    database_schema.apply_schema(conn, module.runtime.db.schema_path)
    news_classification.enqueue(conn)
    for index in range(65):
        category = 'economy' if index < 40 else ['china', 'ai', 'politics', 'business', 'science', 'other'][(index - 40) % 6]
        conn.execute("UPDATE item_classifications SET status='done',category=?,model='fixture',updated_at=? WHERE item_id=?",
                     (category, time.time(), f'ui-{index:03}'))

@module.app.post('/__test/legacy-highlight/<int:ident>')
def seed_legacy_highlight(ident):
    with module.runtime.db.connect() as conn:
        conn.execute("UPDATE article_highlights SET annotation_text=? WHERE id=?", ("保留原来的批注", ident))
    return flask.jsonify(ok=True)


@module.app.post('/__test/recommendation-learning')
def recommendation_learning_fixture():
    action = flask.request.get_json()['action']
    learn = module.runtime.jobs.learning
    if action == 'run':
        learn.schedule()
        learn.runner = lambda *args, **kwargs: json.dumps({'interests':[{'id':'energy','rule':'核电技术取得进展',
            'weight':.8,'reason':'多个独立事件获得标记','evidence':['S1']}], 'exclusions':[], 'removals':[]})
        return {'ok':learn.process_one()}
    with module.runtime.db.connect() as conn:
        if action == 'reset':
            conn.execute("DELETE FROM recommendation_learning_jobs")
            conn.execute("DELETE FROM recommendation_rule_versions")
            conn.execute("UPDATE recommendation_learning_schedule SET paused=0,paused_at=NULL")
            conn.execute("DELETE FROM item_state WHERE item_id LIKE 'learning-fixture-%'")
            conn.execute("DELETE FROM items WHERE id LIKE 'learning-fixture-%'")
            import news_recommendations
            news_recommendations.configure(conn, news_recommendations.state(conn)['enabled'])
        elif action == 'overdue':
            conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?", (time.time() - 365 * 86400,))
        elif action == 'legacy-draft':
            conn.execute("UPDATE recommendation_rule_versions SET stats_json=json_remove(stats_json,'$.rebuilt') WHERE status='draft'")
        elif action == 'seed':
            slot = recommendation_learning.slot_at(datetime.now(recommendation_learning.TZ), 2)
            stamp = (slot - timedelta(days=10)).isoformat(' ',timespec='seconds')
            for i in range(68):
                key = f'learning-fixture-{i}'
                title = hashlib.sha256(key.encode()).hexdigest()[:20]
                conn.execute("""INSERT INTO items(id,source_file,item_order,published_at,date,title,url,created_at,updated_at)
                    VALUES (?,'fixture',0,?,?,?,?,?,?)""", (key,stamp,stamp[:10],title,'https://example.com/'+key,stamp,stamp))
                conn.execute("""INSERT INTO item_state(item_id,read_at,read_source,important_at,updated_at,read_surface)
                    VALUES (?,?,?,?,?,'feed')""", (key,stamp,'action' if i<16 else 'feed_scroll',stamp if i<16 else None,stamp))
        else:
            return {'ok':False},400
    return {'ok':True}


@module.app.post('/__test/recommendation-results')
def recommendation_results():
    ids = (flask.request.get_json(silent=True) or {}).get('ids', [f'ui-{i:03}' for i in range(45)])
    with module.runtime.db.connect() as conn:
        changed = conn.execute("""UPDATE item_recommendations SET status='done',recommended=1,probability=.9,updated_at=?
            WHERE status='pending' AND item_id IN (SELECT value FROM json_each(?))""",
            (time.time(), json.dumps(ids))).rowcount
        if changed:
            conn.execute("UPDATE recommendation_pinned SET result_revision=result_revision+1 WHERE singleton=1")
    return {"ok": True}


@module.app.post('/__test/reset-reading')
def reset_reading():
    body = flask.request.get_json(silent=True) or {}
    ids = body.get('item_ids')
    with module.runtime.db.connect() as conn:
        if ids is None:
            conn.execute("UPDATE item_state SET read_at=NULL,read_source=NULL")
        else:
            conn.executemany("UPDATE item_state SET read_at=NULL,read_source=NULL WHERE item_id=?", [(item_id,) for item_id in ids])
        if body.get('reset_recommendations'):
            conn.execute("DELETE FROM item_recommendations")
    return {"ok": True}

@module.app.post('/__test/summary-mode')
def set_summary_mode():
    summary_mode["value"] = flask.request.get_json()["mode"]
    return {"ok": True}

@module.app.post('/__test/new-news')
def new_news():
    body = flask.request.get_json(silent=True) or {}
    with module.runtime.db.connect() as conn:
        row = dict(conn.execute("SELECT * FROM items WHERE id='ui-000'").fetchone())
        row.update(id='ui-late-arrival', url='https://example.com/ui-late-arrival', title='快照创建后的新新闻')
        if body.get('published_at'):
            row.update(published_at=body['published_at'], date=body['published_at'][:10])
        conn.execute(f"INSERT INTO items ({','.join(row)}) VALUES ({','.join('?' for _ in row)})", tuple(row.values()))
    return {"ok": True, "item_id": row['id']}

@module.app.post('/__test/reset-collection')
def reset_collection():
    with module.runtime.db.connect() as conn:
        for table in ('items', 'item_state', 'topic_ingestions'):
            key = 'id' if table == 'items' else 'item_id'
            conn.execute(f"DELETE FROM {table} WHERE {key}='ui-late-arrival'")
        for table in ('collection_items','collection_ingestion_days','collection_run_sources','collection_runs','collection_alert_views','news_read_previews'):
            conn.execute(f'DELETE FROM {table}')
        conn.execute('UPDATE item_state SET read_at=NULL')
    return {"ok": True}


@module.app.post('/__test/collection-result')
def collection_result():
    success = flask.request.get_json()["success"]
    source = {"section": "test", "display_name": "测试来源"}
    service = news_collection.Service(module.runtime.db.connect, module.runtime.jobs.collection.settings, sources=[source],
                                      collector=lambda _: {"ok": success, "items": [], "error_code": "TIMEOUT"})
    run = service.request()
    service.collect_once()
    return {"ok": True, "run_id": run}


@module.app.post('/__test/x-fixture')
def x_fixture():
    body = flask.request.get_json(silent=True) or {}
    handle, ident, url = 'uixtestcache', 'ui-x-prefetch', 'https://x.com/uixtestcache/status/99001'
    with module.runtime.db.connect() as conn:
        for table in ('article_details', 'article_ai', 'detail_jobs', 'ai_jobs', 'article_notes'):
            conn.execute(f'DELETE FROM {table} WHERE url=?', (url,))
        conn.execute('DELETE FROM items WHERE id=?', (ident,))
        conn.execute('DELETE FROM item_state WHERE item_id=?', (ident,))
        conn.execute('DELETE FROM topic_ingestions WHERE item_id=?', (ident,))
        conn.execute('DELETE FROM x_accounts WHERE handle=?', (handle,))
        if not body.get('clear'):
            conn.execute('INSERT INTO x_accounts(handle,name,section) VALUES (?,?,?)', (handle, handle, 'x/' + handle))
            conn.execute("""INSERT INTO items VALUES (?,'',0,'2026-10-01 08:00:00','2026-10-01','08:00',?,'twitter',?,
                'X 自动预取测试新闻','原始推文内容',?,'now','now')""", (ident, handle, handle, url))
            conn.execute("INSERT INTO article_details(url,title,content,fetched_at,updated_at) VALUES (?,'推文','自动预取的完整推文正文','now','now')", (url,))
            conn.execute("INSERT INTO article_notes VALUES (?,'测试历史想法','now','now')", (url,))
            if body.get('interrupted_translation'):
                conn.execute("INSERT INTO article_ai(url,body_zh,updated_at) VALUES (?,'上次保存的译文','now')", (url,))
                conn.execute("INSERT INTO ai_jobs(url,status,last_error,updated_at) VALUES (?,'failed','AI_INTERRUPTED','now')", (url,))
        x_accounts.changed(conn)
    return {'ok': True, 'item_id': ident, 'handle': handle}

@module.app.post('/__test/reset-summaries')
def reset_summaries():
    service = module.runtime.jobs.summaries
    service.context()
    for event, worker in list(service.workers.values()):
        event.set()
        worker.join(timeout=3)
    with module.runtime.db.connect() as conn:
        conn.execute('DELETE FROM news_summaries')
        conn.execute('DELETE FROM news_summary_jobs')
        conn.execute('DELETE FROM news_summary_previews')
        conn.execute("DELETE FROM items WHERE id='ui-late-arrival'")
        conn.execute("DELETE FROM item_state WHERE item_id='ui-late-arrival'")
        conn.execute('UPDATE item_state SET read_at=NULL')
    summary_mode["value"] = "success"
    return {"ok": True}

# Notification fixtures use real persistence and result transactions, never a model.

agent_article_fixtures = {}

@module.app.post('/__test/agent-article')
def agent_article():
    body = flask.request.get_json()
    item, _ = module.runtime.sessions._load_visible_agent_article(body.get('item_id', 'ui-064'))
    url = item['url']
    with module.runtime.db.connect() as conn:
        if url not in agent_article_fixtures:
            agent_article_fixtures[url] = {
                table: dict(row) if (row := conn.execute('SELECT * FROM ' + table + ' WHERE url=?', (url,)).fetchone()) else None
                for table in ['article_details', 'article_ai']
            }
        for table, original in agent_article_fixtures[url].items():
            conn.execute('DELETE FROM ' + table + ' WHERE url=?', (url,))
            if not body.get('missing') and original:
                columns = ','.join(original)
                conn.execute(f"INSERT INTO {table} ({columns}) VALUES ({','.join('?' for _ in original)})", tuple(original.values()))
    return {'ok': True}

@module.app.post('/__test/reset-agent')
def reset_agent():
    with module.runtime.db.agent_connect() as conn:
        for table in ['agent_notifications', 'agent_messages', 'agent_jobs', 'agent_sessions']:
            conn.execute('DELETE FROM ' + table)
    return {'ok': True}

@module.app.post('/__test/agent-complete')
def complete_agent():
    body = flask.request.get_json()
    item, detail = module.runtime.sessions._load_visible_agent_article(body.get('item_id', 'ui-064'))
    with module.runtime.db.agent_connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if body.get('job_id'):
            job = conn.execute('SELECT * FROM agent_jobs WHERE id=?', (body['job_id'],)).fetchone()
        else:
            session = module.runtime.sessions._agent_active_session(conn, item['id'])
            if not session or body.get('new_session'):
                session = module.runtime.sessions._agent_create_session(conn, item, detail)
            job = module.runtime.sessions._agent_insert_job(conn, session, question='隔离测试问题')
        stamp = database.now_ts()
        if body.get('progress'):
            conn.execute("UPDATE agent_jobs SET status='running',progress=?,updated_at=? WHERE id=?", (body['progress'], stamp, job['id']))
            return {'ok': True, 'job_id': job['id']}
        status = body.get('status', 'succeeded')
        answer = body.get('answer', '通知样例：这是一轮已经完成的研究回复。')
        error = 'oar_auth_required' if status == 'failed' else ''
        conn.execute('UPDATE agent_jobs SET status=?, answer_text=?, error=?, finished_at=?, updated_at=? WHERE id=?', (status, answer, error, stamp, stamp, job['id']))
        conn.execute("UPDATE agent_messages SET status=?, content=?, updated_at=? WHERE job_id=? AND role='assistant'", (status, answer, stamp, job['id']))
        agent_notifications.record(conn, job['id'])
        if body.get('expire'):
            conn.execute("UPDATE agent_sessions SET expires_at='2000-01-01 00:00:00' WHERE id=?", (job['session_id'],))
    return {'ok': True, 'job_id': job['id'], 'session_id': job['session_id']}


# Topic prototypes exercise actual creation/matching storage with a deterministic
# research runner. No real search, Jev requests, or native agents are used.
topic_fixture_mode = {"value": "success"}
def fixture_topic_research(config, prompt, cancel, diagnostics, *, web):
    time.sleep(.08)
    if topic_fixture_mode["value"] == "fail":
        raise RuntimeError("topic_runtime_failed")
    sources = [{"title": "隔离测试公告", "url": "https://example.com/topic-source"}]
    if web:
        diagnostics.append({"research_tools": 1})
    if "用户事件：" in prompt:
        return json.dumps({"name": "云杉芯片上市进程", "definition": "追踪云杉芯片的上市进程",
            "include_scope": "上市筹备、申请、审核、发行和挂牌", "exclude_scope": "无关产品发布",
            "start_date": "2026-01-01", "sources": sources}, ensure_ascii=False)
    if "1–12 个历史阶段里程碑" in prompt:
        return json.dumps({"overview": "已递交申请，正在等待审核结果。", "sources": sources, "nodes": [
            {"date": "2026-01-01", "title": "启动筹备", "body": "公司启动上市筹备。", "sources": sources},
            {"date": "2026-09-01", "title": "递交申请", "body": "公司递交上市申请。", "sources": sources}
        ]}, ensure_ascii=False)
    if "精简现有事件脉络" in prompt:
        nodes = json.loads(prompt.split("\n已有节点：")[1])
        return json.dumps({"nodes":[{"date":nodes[-1]["date"],"title":"交易进入监管审查阶段",
            "body":"收购公布后进入监管审查，等待最终结论。","node_ids":[n["id"] for n in nodes]}]},ensure_ascii=False)
    if "\n定义对话：" in prompt:
        messages = json.loads(prompt.split("\n定义对话：")[1])
        draft = json.loads(prompt.split("\n当前定义：")[1].split("\n初始研究来源：")[0])
        message = messages[-1]["content"]
        time.sleep(.4)
        if "修订失败" in message and not topic_fixture_mode.get("chat_failed"):
            topic_fixture_mode["chat_failed"] = True
            raise RuntimeError("topic_runtime_failed")
        if "仅追踪审核" in message:
            draft.update(definition="仅追踪云杉芯片的审核进程",include_scope="上市审核及正式决定")
            return json.dumps({"reply":"已缩小到审核进程，保留其他规则。","definition":draft},ensure_ascii=False)
        return json.dumps({"reply":"一般股价波动不属于上市审核进展；当前定义保持不变。","definition":None},ensure_ascii=False)
    return json.dumps({"overview": "新新闻已整理。", "nodes": []}, ensure_ascii=False)
module.runtime.jobs.topics.runner = fixture_topic_research

@module.app.post('/__test/topics')
def fixture_topics():
    body = flask.request.get_json(silent=True) or {}
    topic_fixture_mode["value"] = body.get("mode", "success")
    topic_fixture_mode.pop("chat_failed", None)
    with module.runtime.db.connect() as conn:
        for table in ("topic_node_items", "topic_nodes", "topic_checks", "topic_jobs", "topic_definition_messages", "topic_refinements", "event_topics"):
            conn.execute("DELETE FROM " + table)
        topic_tracking.seed_ingestions(conn)
        cutoff = conn.execute("SELECT COALESCE(MAX(seq),0) FROM topic_ingestions").fetchone()[0]
        if body.get("empty"):
            return {"ok": True}
        for ident, name in (("test-acquisition", "北辰科技收购远川数据"), ("test-industry", "数据基础设施并购")):
            conn.execute("""INSERT INTO event_topics(id,request_id,query,name,definition,include_scope,exclude_scope,
                start_date,timeline_mode,status,cutoff_seq,overview,created_at,updated_at,activated_at)
                VALUES (?,?,?,?,'追踪交易及监管审查','交易进展','无关产品','2026-01-01',?,'ready',?,
                '交易仍在审查中，等待最终批准。','2026-09-01','2026-10-24','2026-09-01')""",
                (ident,ident,name,name,body.get("timeline_mode","events"),cutoff))
            for number,stamp,title in ((0,"2026-01-01","公布收购"),(1,"2026-10-24","审查进展")):
                node_id=ident+"-node-"+str(number)
                conn.execute("INSERT INTO topic_nodes(id,topic_id,kind,date,title,body,updated_at) VALUES (?,?,'history',?,?,?,'2026-10-24')",
                             (node_id,ident,stamp,title,body.get("node_summary") or title+"的详细内容。"))
            if body.get("long_timeline"):
                for number in range(2,14):
                    conn.execute("INSERT INTO topic_nodes(id,topic_id,kind,date,title,body,updated_at) VALUES (?,?,'history',?,?,?,'2026-10-24')",
                        (ident+"-node-"+str(number),ident,f"2026-10-{number:02}",f"阶段进展 {number}","测试历史节点。"))
            for index in range(65 if body.get("many") else 2):
                item=dict(conn.execute("SELECT * FROM items WHERE id=?",(f"ui-{index:03}",)).fetchone())
                snapshot=topic_tracking.item_snapshot(item)
                conn.execute("""INSERT INTO topic_checks(topic_id,item_id,revision,fingerprint,item_json,status,matched,processed,updated_at)
                    VALUES (?,?,1,?,?,'done',1,1,?)""",
                    (ident,item["id"],topic_tracking.fingerprint(snapshot),json.dumps(snapshot,ensure_ascii=False),time.time()))
                conn.execute("INSERT INTO topic_node_items(node_id,item_id) VALUES (?,?)",(ident+"-node-"+str(index % 2),item["id"]))
            if body.get("refined_recently"):
                stamp=topic_tracking.now()
                conn.execute("""INSERT INTO topic_jobs(id,topic_id,kind,status,revision,config_json,created_at,updated_at)
                    VALUES (?,?,'refine','done',1,'{}',?,?)""",(ident+'-refine',ident,stamp,stamp))
        if body.get("failed_matching"):
            conn.execute("DELETE FROM topic_node_items WHERE item_id='ui-000'")
            conn.execute("""UPDATE topic_checks SET status='failed',matched=0,processed=0,attempts=1,
                last_error='decision_refused' WHERE item_id='ui-000'""")
        if body.get("many_topics"):
            for index in range(14):
                ident=f"extra-topic-{index}"
                conn.execute("""INSERT INTO event_topics(id,request_id,query,name,status,cutoff_seq,created_at,updated_at)
                    VALUES (?,?,?,?,'ready',?,'2026-09-01','2026-10-24')""",(ident,ident,'其他事件',f'其他追踪主题 {index}',cutoff))
    return {"ok": True}

@module.app.post('/__test/topic-mode')
def fixture_topic_mode():
    topic_fixture_mode["value"] = flask.request.get_json()["mode"]
    return {"ok": True}


@module.app.post('/__test/topic-update')
def fixture_topic_update():
    body = flask.request.get_json(silent=True) or {}
    ident = body.get('id', 'test-acquisition')
    with module.runtime.db.connect() as conn:
        if body.get('news'):
            item_id = body.get('item_id')
            if item_id and not conn.execute('SELECT 1 FROM topic_checks WHERE topic_id=? AND item_id=?', (ident, item_id)).fetchone():
                item = dict(conn.execute('SELECT * FROM items WHERE id=?', (item_id,)).fetchone())
                snapshot = topic_tracking.item_snapshot(item)
                conn.execute("""INSERT INTO topic_checks(topic_id,item_id,revision,fingerprint,item_json,status,matched,processed,updated_at)
                    VALUES (?,?,1,?,?,'done',1,1,?)""",
                    (ident,item_id,topic_tracking.fingerprint(snapshot),json.dumps(snapshot,ensure_ascii=False),time.time()))
            conn.execute("UPDATE topic_checks SET updated_at=? WHERE topic_id=?" + (" AND item_id=?" if item_id else ""),
                         (time.time(), ident, item_id) if item_id else (time.time(), ident))
        else:
            conn.execute("UPDATE topic_nodes SET title='新增监管进展',updated_at=? WHERE id=?",
                         (topic_tracking.now(), ident+'-node-1'))
    return {'ok': True}


@module.app.post('/__test/bilingual')
def fixture_bilingual():
    body = flask.request.get_json(silent=True) or {}
    fixture = fixtures[63 % len(fixtures)]
    with module.runtime.db.connect() as conn:
        url = conn.execute("SELECT url FROM items WHERE id='ui-063'").fetchone()[0]
        conn.execute('UPDATE article_details SET content=? WHERE url=?', (body.get('original', fixture['original']), url))
        conn.execute('UPDATE article_ai SET body_zh=?,conclusion_zh=?,key_points_zh=? WHERE url=?',
                     (body.get('translated', fixture['body']), '' if body.get('body_only') else fixture['conclusion'],
                      '[]' if body.get('body_only') else json.dumps(fixture['points']), url))
        conn.execute('DELETE FROM article_highlights WHERE url=?', (url,))
    return {'ok': True}

# Periodic reports never invoke a real model or scheduler in the fixture server.
module.runtime.jobs.reports.start = lambda: None
periodic_reports.now = lambda: periodic_reports.local('2026-10-30T16:00:00+08:00')
periodic_reports.report_model.capacity = lambda config: {
    'context_window': 128000, 'input_tokens': 100000, 'output_tokens': 16000, 'source': 'ui-fixture'}
pi_models.metadata = periodic_reports.report_model.pi_metadata = lambda request: {
    'options': [{'value': name, 'label': name, 'provider': provider, 'reasoning_efforts': ['off', 'low', 'high']}
                for provider in ('test', 'test-provider') for name in ('test-model', 'comparison-model')],
    'reasoning_efforts': ['off', 'low', 'high']}


dsh_models.catalog = lambda **kwargs: {'error': '', 'notice': '', 'options': [
    {'provider': 'fixture', 'value': 'news-model', 'label': 'news-model', 'reasoning_efforts': ['low', 'high']}]}
dsh_models.metadata = lambda request: {'contextWindow': 65536, 'maxTokens': 8192, 'reasoning_efforts': ['low', 'high']}
antigravity_models.catalog = lambda **kwargs: {'error': '', 'notice': '', 'options': [
    {'provider': 'antigravity', 'value': 'gemini-4-hydrogen', 'label': 'Gemini 4 Hydrogen', 'reasoning_efforts': ['low', 'high']},
    {'provider': 'antigravity', 'value': 'gemini-qa', 'label': 'Gemini QA', 'reasoning_efforts': ['low', 'high']}]}
antigravity_models.report_capacities = lambda: {
    'gemini-4-hydrogen': {'contextWindow': 1048576, 'maxTokens': 65536}}


def fixture_report_model(config, prompt):
    materials = json.loads(prompt.rsplit('\n新闻资料：', 1)[1])
    refs = [ref for item in materials for ref in item['refs']]
    payload = {'overview': [], 'sections': [{'title': '合成试生成完成', 'paragraphs': [
        {'text': '这是隔离测试服务器生成的合成内容。', 'refs': refs[:1]}]}], 'briefs': [], 'omitted': refs[1:]}
    if '"highlights"' in prompt and refs:
        payload['highlights'] = [{'text': '合成主线变化。', 'refs': refs[:1]}]
    return json.dumps(payload, ensure_ascii=False)


module.runtime.jobs.reports.runner = fixture_report_model


@module.app.post('/__test/reports/run')
def fixture_run_report():
    return {'ok': True, 'worked': module.runtime.jobs.reports.run_one()}


@module.app.post('/__test/reports')
def fixture_reports():
    body = flask.request.get_json(silent=True) or {}
    periodic_reports.calendar_data = lambda: {} if body.get("no_calendar") else {"2026":{"closed_ranges":[]}}
    with module.runtime.db.connect() as conn:
        conn.execute("UPDATE periodic_report_meta SET activated_at='2026-10-01T08:00:00+08:00'")
        conn.execute('DELETE FROM periodic_report_schedule_pauses')
        conn.execute('DELETE FROM periodic_report_deletions')
        conn.execute('DELETE FROM periodic_report_steps')
        conn.execute('DELETE FROM periodic_reports')
        conn.execute('DELETE FROM periodic_report_snapshots')
        if body.get('empty'):
            return {'ok': True}
        for index, kind in enumerate(('morning', 'noon', 'evening', 'weekly', 'monthly')):
            sources = [{'ref': 'N1', 'id': 'ui-000', 'title': '合成资料：存储新工艺进入试产', 'source_name': '示例媒体', 'published_at': '2026-10-22T07:00:00+08:00', 'url': 'https://example.com/source'},
                       {'ref': 'N2', 'id': 'ui-001', 'title': '合成资料：技术验证与规模交付的差距', 'source_name': '示例媒体', 'published_at': '2026-10-22T07:10:00+08:00', 'url': ''}]
            content = {'overview': [{'text': '产线取得技术进展，规模交付仍待验证。', 'refs': ['N1']}],
                'sections': [{'title': '试产取得进展，交付能力仍待验证', 'paragraphs': [{'text': '示例公司公布试产计划，规模交付仍待验证。<script>window.reportInjected=true</script>', 'emphasis': '规模交付仍待验证', 'refs': ['N1', 'N2']}]},
                             {'title': '需求扩张与成本压力同时存在', 'paragraphs': [{'text': '示例行业需求增长，同时面临生产成本压力。' * 15, 'emphasis': '生产成本压力', 'refs': ['N1']}]}],
                'sources': sources, 'reading_minutes': 3}
            if body.get('long_sources'):
                for number in range(3, 17):
                    ref = f'N{number}'
                    sources.append({**sources[0], 'ref': ref, 'id': f'ui-{number - 1:03d}',
                                    'title': f'试产跟踪报道 {number}', 'url': f'https://example.com/source/{number}'})
                    content['sections'][0]['paragraphs'][0]['refs'].append(ref)
                content['sections'].insert(1, {'title': '试产时间更新', 'paragraphs': [
                    {'text': '供应商公布了试产时间。', 'refs': ['N1']}]})
            if body.get('linked_sources'):
                for source in sources:
                    source['url'] = conn.execute('SELECT url FROM items WHERE id=?', (source['id'],)).fetchone()[0]
            if body.get('briefs') or body.get('briefs_only'):
                content['briefs'] = [{'text': '次重点：新产线进入验证阶段，交付时间尚未确定。', 'emphasis': '次重点', 'refs': ['N2']},
                                     {'text': '合成资料 <script>window.reportInjected=true</script>', 'refs': ['N1']}]
            if body.get('highlights') and kind in ('weekly', 'monthly'):
                content['highlights'] = [{'text': '全期主线聚焦存储试产与算力基建落地。', 'refs': ['N1']},
                                         {'text': '规模交付节奏仍存在分歧。', 'refs': ['N2']}]
                content['sections'][0]['paragraphs'].append({
                    'text': '其他算力与数据中心交易持续落地：\n2026-10-20，迪拜伙伴签约AI数据中心协议；\n2026-10-22，数据中心运营商增持资产。',
                    'emphasis': '其他算力与数据中心交易持续落地',
                    'refs': ['N1', 'N2'],
                })
            if body.get('briefs_only'):
                content['sections'] = []
                content['overview'] = []
            status = ('pending' if body.get('pending') else 'failed') if body.get('failed') and kind == 'evening' else 'done'
            if body.get('running') and kind == 'evening': status = 'running'
            error = body.get('error', 'report_index_failed') if status in ('failed','pending') else ''
            ts = f'2026-10-{index+22}T21:30:00+08:00'
            conn.execute('''INSERT INTO periodic_reports(id,edition_key,kind,title,period_start,period_end,scheduled_at,status,result_json,error,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''', ('report-'+kind, kind+':fixture',kind, '合成'+periodic_reports.KINDS[kind], '2026-10-19T00:00:00+08:00',ts,ts,status,
                json.dumps(content,ensure_ascii=False) if status == 'done' else None, error,ts,ts))
            if 'started_at' in body:
                conn.execute('UPDATE periodic_reports SET started_at=? WHERE id=?', (body['started_at'], 'report-'+kind))
            if 'generation_seconds' in body:
                conn.execute('UPDATE periodic_reports SET model_label=?,generation_seconds=? WHERE id=?',
                    ('Pi · test-model', body['generation_seconds'], 'report-'+kind))
            if 'source_count' in body:
                conn.execute('UPDATE periodic_reports SET source_count=? WHERE id=?', (body['source_count'], 'report-'+kind))
            if status == 'pending':
                conn.execute('UPDATE periodic_reports SET attempts=1,next_attempt=? WHERE id=?', (time.time()+60, 'report-'+kind))
            if status == 'running':
                conn.execute("UPDATE periodic_reports SET progress_json=?,started_at=?,lease_until=? WHERE id=?", (json.dumps(body.get('progress', {'stage':'writing','source_count':65})), body.get('started_at',periodic_reports.stamp(periodic_reports.now())),time.time()+1200,'report-'+kind))
        if body.get('snapshots'):
            for kind in ('evening','weekly'):
                report = conn.execute('SELECT period_start,period_end FROM periodic_reports WHERE id=?', ('report-'+kind,)).fetchone()
                raw = json.dumps({'sources':[{'title':'合成快照材料' * 100}]}, ensure_ascii=False)
                conn.execute('INSERT INTO periodic_report_snapshots(id,period_start,period_end,captured_at,snapshot_json) VALUES (?,?,?,?,?)',
                    ('snapshot-'+kind,report['period_start'],report['period_end'],'2026-10-30T15:00:00+08:00',raw))
                conn.execute('UPDATE periodic_reports SET snapshot_id=? WHERE id=?',('snapshot-'+kind,'report-'+kind))
            conn.execute("UPDATE periodic_reports SET status='pending' WHERE id='report-weekly'")
        if body.get('archive'):
            archive = [('archive-daily-'+str(index), 'evening', '2026-09-29T21:30:00+08:00', '2026-09-30T21:30:00+08:00') for index in range(35)]
            archive += [('archive-weekly', 'weekly', '2026-09-28T00:00:00+08:00', '2026-10-05T00:00:00+08:00'),
                        ('archive-monthly', 'monthly', '2025-12-01T00:00:00+08:00', '2026-01-01T00:00:00+08:00')]
            for ident, kind, start, end in archive:
                conn.execute('''INSERT INTO periodic_reports(id,edition_key,kind,title,period_start,period_end,scheduled_at,status,result_json,created_at,updated_at)
                    VALUES (?,?,?,?,?,?,?,'done',?,?,?)''', (ident, 'manual:'+ident, kind, '历史'+periodic_reports.KINDS[kind], start, end, end,
                    json.dumps(content,ensure_ascii=False),'2026-10-30T15:00:00+08:00','2026-10-30T15:00:00+08:00'))
    return {'ok': True}


@module.app.post('/__test/source-deletion')
def source_deletion_fixture():
    with module.runtime.db.connect() as conn:
        for index in range(3):
            ident, url = f'source-delete-{index}', f'https://reuters.com/test/source-delete-{index}'
            conn.execute('DELETE FROM items WHERE id=?', (ident,))
            for table in ('article_details', 'article_ai', 'article_notes', 'detail_jobs', 'ai_jobs'):
                conn.execute(f'DELETE FROM {table} WHERE url=?', (url,))
            conn.execute('DELETE FROM item_state WHERE item_id=?', (ident,))
            conn.execute('DELETE FROM deleted_news_items WHERE fingerprint=?', (source_deletion.item_fingerprint(ident),))
            if (flask.request.get_json(silent=True) or {}).get('clear'):
                continue
            stamp = '2026-10-12 09:00:00'
            conn.execute('''INSERT INTO items(id,source_file,item_order,published_at,date,source,source_type,source_name,title,summary,url,created_at,updated_at)
                VALUES (?,?,?,?,'2026-10-12','Reuters · Deletion Test','news','Deletion Test',?,'删除测试合成摘要',?,?,?)''',
                (ident,'test-source.md',index,stamp,f'删除测试合成新闻 {index}',url,stamp,stamp))
            conn.execute('INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES (?,?,?,?)', (url,'Source deletion fixture. '*120,stamp,stamp))
    return {'ok': True}


@module.app.post('/__test/news-versions')
def news_versions_fixture():
    url = 'https://www.reuters.com/world/ui-title-versions/'
    titles = ['版本验收：原稿', '版本验收：第二次进展', '版本验收：最新进展']
    ids = [title_id(url, title) for title in titles]
    with module.runtime.db.connect() as conn:
        for table in ('news_title_versions', 'news_version_snapshots', 'item_state', 'topic_ingestions',
                      'collection_items', 'item_classifications', 'classification_progress_items'):
            conn.execute(f"DELETE FROM {table} WHERE item_id IN (?,?,?)", ids)
        conn.execute('DELETE FROM items WHERE id IN (?,?,?)', ids)
        for table in ('news_identities', 'news_article_heads'):
            conn.execute(f'DELETE FROM {table} WHERE identity_key=?', (news_versions.identity_key(url),))
        for table in ('article_details', 'article_ai', 'detail_jobs', 'ai_jobs'):
            conn.execute(f'DELETE FROM {table} WHERE url=?', (url,))
    if (flask.request.get_json(silent=True) or {}).get('clear'):
        return {'ok': True}
    for index,title in enumerate(titles):
        with module.runtime.db.connect() as conn:
            seed_title(conn,url,title,root=ids[0],previous=ids[index-1] if index else None,source_id='versions-ui')
        if index == 0:
            with module.runtime.db.connect() as conn:
                conn.execute("INSERT INTO item_state(item_id,read_at,favorite_at,updated_at) VALUES (?,'original-read','original-favorite','old')", (ids[0],))
                conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES (?,'Saved original body.','2026-10-15 09:00:00','old')", (url,))
                conn.execute("INSERT INTO article_ai(url,body_zh,generated_at,updated_at) VALUES (?,'原稿的已缓存正文。','2026-10-15 09:00:00','old')", (url,))
        if index == 1 and (flask.request.get_json(silent=True) or {}).get('cache_middle'):
            with module.runtime.db.connect() as conn:
                conn.execute("INSERT INTO article_details(url,content,fetched_at,updated_at) VALUES (?,'Saved middle version.','2026-10-15 10:00:00','old')", (url,))
    return {'ok':True,'ids':ids}


module.app.run(host='127.0.0.1', port=int(os.environ.get('UI_TEST_PORT', '8765')), debug=False, threaded=True)
