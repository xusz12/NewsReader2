import hashlib
import json
import time
from contextlib import closing
from datetime import datetime, timedelta

import pytest

import news_recommendations as online
import recommendation_learning as learning
import recommendation_rules as rules
import recommendation_samples as samples
from test_news_classification import classification_api, insert


AT = datetime(2028, 4, 3, 12, tzinfo=learning.TZ)
MARK = (AT - timedelta(days=10)).isoformat()
OLD = (AT - timedelta(days=140)).isoformat()
INTEREST = {"id":"nuclear","rule":"核电机组取得许可","weight":.8,"reason":"用户标记了核电进展","evidence":["S1"]}
EMPTY = {"interests": [], "exclusions":[]}
URL = "/api/recommendations/"


@pytest.fixture
def env(tmp_path, monkeypatch):
    module, client = classification_api(tmp_path, monkeypatch)
    service = module.runtime.jobs.learning
    service.clock = lambda: AT.timestamp()
    service.runner = lambda *args, **kwargs: json.dumps(dict(interests=[INTEREST], exclusions=[], removals=[]))
    return module.runtime.db, client, service


def seed(db, positives=15, negatives=50):
    with closing(db.connect()) as conn, conn:
        for i in range(positives + negatives):
            ident = f'event-{i}'
            title = hashlib.blake2s(ident.encode()).hexdigest()[:24]
            insert(conn, ident, title)
            conn.execute("""INSERT INTO item_state(item_id,read_at,read_source,important_at,updated_at,read_surface)
                VALUES (?,?,?,?,?,'feed')""", (ident, OLD if i < positives else MARK, 'action' if i < positives else 'feed_scroll',
                MARK if i < positives else None, MARK))
        insert(conn, 'unread', '核电项目获得许可')


def state(client):
    response = client.get(URL + "learning")
    assert response.status_code == 200
    return response.json


def act(client, version, action='activate', **body):
    return client.post(URL + f'rules/{version}/{action}', json=body)


def generate(client, service):
    assert client.post(URL + 'learn').status_code == 202
    assert client.post(URL + 'learn').status_code == 409
    assert service.process_one()
    return state(client)


@pytest.mark.parametrize(("interval", "due", "start", "following"), [
    (1, "2028-01-01", "2027-12-01", "2028-02-01"),
    (2, "2028-02-01", "2027-12-01", "2028-04-01"),
    (3, "2028-01-01", "2027-10-01", "2028-04-01"),
])
def test_schedule_uses_saved_interval_and_complete_beijing_months(env, interval, due, start, following):
    _, client, service = env
    now = datetime(2027, 12, 15, tzinfo=learning.TZ)
    service.clock = lambda: now.timestamp()
    saved = client.put('/api/settings', json={'recommendations': {'enabled': True, 'learning_interval_months': interval}})
    assert saved.status_code == 200
    slot = datetime.fromisoformat(due + 'T08:00:00+08:00')
    assert state(client)['schedule']['next_at'] == slot.isoformat()
    now = slot - timedelta(seconds=1)
    service.schedule()
    assert state(client)['job'] is None
    now = slot
    service.schedule()
    status = state(client)
    assert status['job']['trigger_kind'] == 'scheduled'
    assert status['job']['period_start'] == start + 'T00:00:00+08:00'
    assert status['job']['period_end'] == due + 'T00:00:00+08:00'
    assert status['schedule']['next_at'] == following + 'T08:00:00+08:00'


def test_feedback_times_unknown_history_notes_legacy_and_independent_events(env):
    db, client, _ = env
    with closing(db.connect()) as conn, conn:
        def story(key, title, read=MARK, source='feed_scroll', important=None, later=None, done=None, match=None):
            insert(conn, key, title)
            conn.execute("""INSERT INTO item_state(item_id,read_at,read_source,important_at,read_later_at,read_later_done_at,updated_at,read_surface,read_later_joined_at)
                VALUES (?,?,?,?,?,?,?,'feed',?)""", (key, read, source, important, later, done, MARK, later))
            if match is not None:
                conn.execute("""INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,status,recommended,updated_at)
                    VALUES (?,?,?,'historic','done',?,0)""", (key,title,online.fingerprint(title),match))
        story('kept','联邦政府批准海上核电示范堆商运', OLD, 'action', important=MARK, match=1)
        story('copy','联邦政府批准海上核电示范堆商运！')
        story('later','旅行者一号重新发回遥测数据', OLD, None, later=MARK, match=0)
        story('later-copy','旅行者一号重新发回遥测数据！', later=MARK, match=0)
        story('done','肾病临床试验达到主要终点', done=MARK)
        story('never','没有浏览过的标题', None, None, important=MARK)
        story('too-old','从前已标记的旧标题', OLD, important=OLD)
        story('skipped','一季度啤酒销售榜公布', match=1)
        story('same-negative','一季度啤酒销售榜公布。')
        story('tn','北方寒潮将持续一周', match=0)
        story('unknown','甲地铁路改道通车')
        story('pending','旗鱼迁徙路线更新')
        conn.execute("""INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,updated_at)
            VALUES ('pending','旗鱼迁徙路线更新','hash','historic',0)""")
        story('late','太空望远镜发现遥远行星', important=MARK, match=1)
        conn.execute("UPDATE item_recommendations SET updated_at=? WHERE item_id='late'", (samples.timestamp(MARK)+1,))
        story('changed','城市公布旧桥修缮日期', match=0)
        conn.execute("UPDATE item_recommendations SET title='另一个标题' WHERE item_id='changed'")
        story('bulk','批量已读的新闻', source='bulk_read')
        story('legacy','早期逐条浏览的标题', (AT-timedelta(days=5)).isoformat(), None)
        batch = AT - timedelta(days=4)
        for i in range(10):
            stamp = batch.replace(tzinfo=None).isoformat() if i < 5 else batch.isoformat()
            story(f'old-batch{i}', '同秒批量记录' + str(i), stamp, None)
        for key, title in [('note-user','金星表面温度测量'),('note-agent','新发掘的玛雅古迹'),('other-title','此链接后来的另一个标题')]:
            story(key, title, OLD, 'action')
        conn.execute("UPDATE items SET url='same-url' WHERE id IN ('note-agent','other-title')")
        for key, author, url in [('note-user','user','https://example.com/note-user'),('note-agent','agent','same-url')]:
            conn.execute("INSERT INTO article_notes VALUES (?,?,?,?)",(url,'想法',MARK,MARK))
            conn.execute("INSERT INTO article_note_entries VALUES (?,?,?,?,?)",(key,url,'想法',MARK,MARK))
            conn.execute("INSERT INTO article_note_metadata(note_id,author,origin_item_id) VALUES (?,?,?)",(key,author,key))
        for key in ('old-note-a', 'old-note-b'):
            story(key, key, OLD, 'action')
        conn.execute("UPDATE items SET url='legacy-ambiguous' WHERE id IN ('old-note-a','old-note-b')")
        conn.execute("INSERT INTO article_notes VALUES ('legacy-ambiguous','旧想法',?,?)", (MARK,MARK))
        story('prefetched','无人标记的已缓存全文', OLD, None)
        conn.execute("""INSERT INTO article_details(url,fetched_at,updated_at) VALUES ('https://example.com/prefetched',?,?)""", (MARK,MARK))
        bounds = ((AT-timedelta(days=60)).isoformat(), AT.isoformat())
        stats, picked = samples.collect(conn, *bounds, True)
        records = {r['item_id']:r for r in picked.values()}
        assert {k for k,r in records.items() if r['signal'] in ('title_interest','confirmed_value')} == {'kept','later','never','note-user','late'}
        assert stats['positive'] == 5 and stats['negative'] == 6
        assert stats['marked_rate'] == .5
        assert stats['signals'] == {'confirmed_value':4, 'title_interest':1, 'historical_unmarked':1, 'unmarked':5}
        material, _ = rules.prompt_material(EMPTY, EMPTY, stats, picked)
        assert material['counts']['marked_rate'] == .5 and material['counts']['signals'] == stats['signals']
        assert stats['historical_negative'] == 1 and stats['duplicates'] == 3
        assert records['kept']['quadrant'] == 'TP' and records['later']['quadrant'] == 'FN'
        assert records['pending']['quadrant'] == records['unknown']['quadrant'] == 'unknown'
        assert records['late']['quadrant'] == records['changed']['quadrant'] == 'unknown'
        assert records['tn']['quadrant'] == 'TN'
        assert samples.collect(conn,*bounds,False)[0]['negative'] == 5


def test_cold_guard_stores_counts_preserves_draft_and_spends_no_call(env):
    db, client, service = env
    seed(db,14,50)
    service.runner = lambda *a, **kw: pytest.fail("unexpected model call")
    result = generate(client,service)
    assert result['job']['skip_reason'] == 'insufficient_samples'
    assert (result['job']['stats']['positive'],result['job']['stats']['negative']) == (14,50)
    assert result['draft'] is result['active'] is None


def test_learning_material_uses_marked_rate_before_title_sampling(env):
    db, _, _ = env
    seed(db, 16, 250)
    with closing(db.connect()) as conn:
        stats, picked = samples.collect(conn, OLD, AT.isoformat(), False)
    material, shown = rules.prompt_material(EMPTY, EMPTY, stats, picked)
    assert material['counts']['signals'] == {'confirmed_value':16, 'unmarked':250}
    assert material['counts']['marked_rate'] == round(16/266, 4)
    assert len(shown) < 266


def test_draft_lifecycle_uses_latest_pinned_and_same_period_decay(env):
    db, client, service = env
    seed(db)
    assert client.put('/api/settings',json={'recommendations':{'enabled': True}}).status_code == 200
    first = generate(client,service)['draft']
    assert first['base_version'] is None and first['changes'][0]['evidence'][0]['title']
    assert (datetime.fromisoformat(first['period_end']) - datetime.fromisoformat(first['period_start'])).days == 90
    assert client.put(URL+'pinned',json={'interests':[],'exclusions':['体育']}).status_code == 200
    assert act(client, first['version']).status_code == 200
    with closing(db.connect()) as conn:
        job = online.claim(conn,'unread')
        assert '核电机组' in job['question']['criteria']['true']
        assert '体育' in job['question']['criteria']['false']
        assert online.finish(conn,job,dict(noul=.9,provider='local',model='test'),None)
        conn.execute("INSERT INTO item_state(item_id,read_at,updated_at) VALUES('unread',?,?)",(MARK,MARK))
        conn.commit()
        frozen = tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='unread'").fetchone())
    with closing(db.connect()) as conn, conn:
        when = AT.replace(month=3).isoformat()
        conn.execute("UPDATE item_state SET important_at=? WHERE important_at IS NOT NULL",(when,))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'",(when,))
        conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?", (AT.replace(month=3).timestamp(),))
    service.runner = lambda *args,**kw: json.dumps({**EMPTY,'removals':[]})
    service.schedule()
    assert service.process_one()
    same_period = state(client)
    assert not same_period['draft'] and same_period['job']['skip_reason'] == 'unchanged'
    assert same_period['active']['version'] == first['version']
    service.clock = lambda: AT.replace(month=6).timestamp()
    with closing(db.connect()) as conn, conn:
        when = AT.replace(day=8).isoformat()
        conn.execute("UPDATE item_state SET important_at=? WHERE important_at IS NOT NULL",(when,))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'",(when,))
    service.schedule()
    assert service.process_one()
    assert not state(client)['draft'] and state(client)['active']['learned']['interests'][0]['weight']==.8
    assert rules.decayed(state(client)['active']['learned'],'2028-06','2028-04')['interests'][0]['weight']==.6
    assert act(client,'pinned-only').status_code == 200
    after = state(client)
    assert after['active'] is None and len(after['history']) == 1
    with closing(db.connect()) as conn:
        assert online.state(conn)['version'] == online.compile_rule(online.pinned(conn))['version']
        assert tuple(conn.execute("SELECT * FROM item_recommendations WHERE item_id='unread'").fetchone()) == frozen


def test_failed_or_stale_generation_never_replaces_current_rules(env):
    db,client,service = env
    seed(db)
    draft = generate(client,service)['draft']
    service.runner = lambda *args,**kwargs: "invalid"
    failed = generate(client,service)
    assert failed['job']['status'] == 'failed' and failed['draft']['version'] == draft['version']
    def switch(*args, **kwargs):
        assert act(client,draft['version']).status_code == 200
        return json.dumps(dict(interests=[INTEREST], exclusions=[],removals=[]))
    service.runner = switch
    result = generate(client,service)
    assert result['job']['skip_reason'] == 'base_changed' and result['draft'] is None
    assert result['active']['version'] == draft['version']
    assert act(client,'pinned-only',expected_active='stale').status_code == 409


@pytest.mark.parametrize('clean', [49, 50])
def test_rebuild_from_empty_baseline_uses_recent_samples_and_can_roll_back(env, clean, monkeypatch):
    db, client, service = env
    seed(db, negatives=51)
    first = generate(client, service)['draft']
    assert act(client, first['version']).status_code == 200
    pinned = dict(interests=[], exclusions=['房产广告'])
    assert client.put(URL + 'pinned', json=pinned).status_code == 200
    with closing(db.connect()) as conn, conn:
        when = (AT - timedelta(days=80)).isoformat()
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'", (when,))
        conn.execute("UPDATE item_state SET read_source=NULL,read_at=? WHERE item_id='event-65'", (MARK,))
        if clean == 49:
            conn.execute("UPDATE items SET title=(SELECT title FROM items WHERE id='event-63') WHERE id='event-64'")
    calls = []
    collect = samples.collect
    def record(conn, start, end, historical, *, include_legacy_later):
        assert include_legacy_later
        calls.append(historical)
        return collect(conn, start, end, historical, include_legacy_later=include_legacy_later)
    monkeypatch.setattr(samples, 'collect', record)
    def rebuild(config, prompt, **kwargs):
        material = json.loads(prompt.splitlines()[-1])
        assert '从零重新构建学习规则' in prompt and INTEREST['rule'] not in prompt
        assert material['decayed'] == EMPTY and material['pinned'] == pinned
        return json.dumps(dict(interests=[dict(INTEREST, id='rail', rule='高铁新线开通')], exclusions=[], removals=[]))
    service.runner = rebuild
    pending = generate(client, service)
    draft = pending['draft']
    assert calls == ([False, True] if clean == 49 else [False])
    assert pending['active']['version'] == first['version']
    assert draft['period_start'] == (AT - timedelta(days=90)).isoformat() and draft['period_end'] == AT.isoformat()
    assert draft['base_version'] == first['version'] and draft['trigger_kind'] == 'manual'
    assert draft['stats']['rebuilt'] is True
    assert draft['stats']['negative'] == 50 and draft['stats']['historical_negative'] == 50 - clean
    assert [rule['id'] for rule in draft['learned']['interests']] == ['rail']
    changes = {entry['id']:entry for entry in draft['changes']}
    assert changes['nuclear']['after'] is None and changes['nuclear']['reason'] == '本次重新学习未保留该旧规则。'
    assert changes['rail']['before'] is None and changes['rail']['evidence']
    assert act(client, draft['version'], expected_active=first['version']).status_code == 200
    activated = state(client)
    assert activated['active']['version'] == draft['version'] and activated['history'][0]['version'] == first['version']
    assert act(client, first['version'], expected_active=draft['version']).status_code == 200
    assert state(client)['active']['learned'] == first['learned']


@pytest.mark.parametrize('expired', [False, True])
def test_legacy_manual_job_rebuilds_from_its_original_request_time(env, expired):
    db, client, service = env
    seed(db)
    first = generate(client, service)['draft']
    assert act(client, first['version']).status_code == 200
    response = client.post(URL + 'learn')
    assert response.status_code == 202
    job_id = response.json['job_id']
    if expired:
        assert service.claim()['id'] == job_id
    with closing(db.connect()) as conn, conn:
        conn.execute("UPDATE recommendation_learning_jobs SET period_start=? WHERE id=?",
                     ((AT - timedelta(days=60)).isoformat(), job_id))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'",
                     ((AT - timedelta(days=75)).isoformat(),))
    service.clock = lambda: (AT + timedelta(days=20)).timestamp()
    assert service.process_one()
    result = state(client)
    for record in (result['job'], result['draft']):
        assert record['period_start'] == (AT - timedelta(days=90)).isoformat()
        assert record['period_end'] == AT.isoformat()
    assert result['draft']['base_version'] == result['active']['version'] == first['version']


@pytest.mark.parametrize('clean', [49, 50])
def test_scheduled_learning_only_uses_historical_fallback_on_first_version(env, clean):
    db, client, service = env
    seed(db, negatives=clean + 1)
    assert client.put('/api/settings', json={'recommendations':{'enabled':True}}).status_code == 200
    with closing(db.connect()) as conn, conn:
        conn.execute("UPDATE item_state SET read_source=NULL,read_at=? WHERE item_id=?",
                     ((AT+timedelta(days=1)).isoformat(), f'event-{15 + clean}'))
        conn.execute("UPDATE item_state SET important_at=? WHERE important_at IS NOT NULL",(AT.isoformat(),))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'",(AT.isoformat(),))
        conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?", (AT.timestamp(),))
    service.clock = lambda: AT.replace(month=6).timestamp()
    service.schedule()
    assert service.process_one()
    first = state(client)['job']
    assert first['stats']['negative'] == 50 and first['stats']['historical_negative'] == 50 - clean
    assert state(client)['draft'] is None
    with closing(db.connect()) as conn, conn:
        within = AT.replace(month=7).isoformat()
        conn.execute("UPDATE item_state SET important_at=? WHERE important_at IS NOT NULL", (within,))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source='feed_scroll'", (within,))
        conn.execute("UPDATE item_state SET read_at=? WHERE read_source IS NULL", (AT.replace(month=7, day=2).isoformat(),))
        if clean == 50:
            conn.execute("UPDATE item_state SET read_source='bulk_read' WHERE item_id='event-15'")
    service.clock = lambda: AT.replace(month=8).timestamp()
    service.schedule()
    assert service.process_one()
    job = state(client)['job']
    assert job['skip_reason'] == 'insufficient_samples'
    assert job['stats']['negative'] == 49 and job['stats']['historical_negative'] == 0


@pytest.mark.parametrize(("runtime", "provider"), [("pi", "test"), ("antigravity", "antigravity")])
def test_job_keeps_model_snapshot_and_latest_fixed_preferences_can_activate(env, runtime, provider):
    db, client, service = env
    seed(db)
    def select_model(name):
        model = {'runtime':runtime,runtime:{'provider':provider,'model':name}}
        assert client.put('/api/settings', json={'feature_models':{'recommendations':model}}).status_code == 200
    select_model('first')
    assert client.post(URL+'learn').status_code == 202
    select_model('second')
    def run(config, prompt, **kwargs):
        assert config == {'runtime':runtime,runtime:{'provider':provider,'model':'first'}}
        assert kwargs['task'] == 'recommendation_rules' and 'confirmed_value' in prompt
        assert client.put(URL+'pinned',json={'interests':[],'exclusions':['商业广告']}).status_code == 200
        return json.dumps(dict(interests=[INTEREST], exclusions=[], removals=[]))
    service.runner = run
    assert service.process_one()
    draft = state(client)['draft']
    assert draft['base_version'] is None and 'first' in draft['model_label']
    if runtime == 'antigravity':
        assert draft['model_label'] == 'Antigravity · first'
    assert act(client,draft['version']).status_code == 200
    with closing(db.connect()) as conn:
        combined = online.compile_rule(online.pinned(conn), online.active_learned(conn))
        assert '商业广告' in combined['question']['criteria']['false']
        assert '核电机组' in combined['question']['criteria']['true']


def test_valid_draft_replaces_previous_and_insufficient_contrasts_preserve_it(env):
    db, client, service = env
    seed(db)
    first = generate(client, service)['draft']
    second = generate(client, service)['draft']
    assert first['version'] != second['version'] and act(client, first['version']).status_code == 409
    with closing(db.connect()) as conn, conn:
        conn.execute("UPDATE item_state SET read_source='bulk_read' WHERE item_id='event-64'")
    service.runner = lambda *args, **kwargs: pytest.fail("unexpected model call")
    skipped = generate(client, service)
    assert skipped['job']['skip_reason'] == 'insufficient_samples'
    assert skipped['job']['stats']['negative'] == 49
    assert skipped['draft']['version'] == second['version'] and skipped['active'] is None


def test_scheduled_window_pause_restart_and_expired_lease(env):
    db,client,service = env
    ts = [AT.replace(month=3).timestamp()]
    service.clock = lambda: ts[0]
    client.put('/api/settings', json={'recommendations':{'enabled':True}})
    with closing(db.connect()) as conn, conn:
        conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?",(ts[0],))
    assert state(client)['schedule']['next_at'] == '2028-04-01T08:00:00+08:00'
    ts[0] = AT.replace(day=1,hour=8).timestamp()
    service.schedule()
    job = state(client)['job']
    assert job['period_start'].startswith('2028-02-01T00:00') and job['period_end'].startswith('2028-04-01T00:00')
    service.schedule()
    first = service.claim()
    assert service.claim() is None
    ts[0] += 601
    replacement = learning.LearningService(db.connect,service.settings,clock=service.clock)
    new = replacement.claim()
    assert first['id'] == new['id'] and first['lease_token'] != new['lease_token']
    service.finish(first,{},error='stale')
    assert state(client)['job']['status'] == 'running'
    replacement.finish(new,{},skip='insufficient_samples')
    client.post(URL+'learning/schedule-pause',json={'paused':True})
    ts[0] = AT.replace(month=7).timestamp()
    service.schedule()
    assert state(client)['job']['id'] == first['id']
    assert generate(client,service)['job']['trigger_kind'] == 'manual'
    for _ in range(2):
        client.post(URL+'learning/schedule-pause',json={'paused':False})
    assert state(client)['schedule']['next_at'] == '2028-08-01T08:00:00+08:00'
    client.put('/api/settings',json={'recommendations':{'enabled':False}})
    ts[0] = AT.replace(month=9).timestamp()
    service.schedule()
    assert not state(client)['schedule']['next_at']
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT count(*) FROM recommendation_learning_jobs WHERE trigger_kind='scheduled'").fetchone()[0] == 1


def test_disabling_recommendations_during_scheduled_inference_discards_its_result(env):
    db, client, service = env
    seed(db)
    assert client.put('/api/settings', json={'recommendations':{'enabled':True}}).status_code == 200
    prior = generate(client,service)['draft']
    with closing(db.connect()) as conn, conn:
        slot = learning.slot_at(AT)
        conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?", ((slot-timedelta(days=1)).timestamp(),))
        conn.execute("UPDATE item_state SET important_at='2028-03-20T16:00:00+08:00' WHERE important_at IS NOT NULL")
        conn.execute("UPDATE item_state SET read_at='2028-03-20T16:00:00+08:00' WHERE read_source='feed_scroll'")
    service.schedule()
    def turn_off(*args, **kwargs):
        assert client.put('/api/settings', json={'recommendations':{'enabled':False}}).status_code == 200
        return json.dumps(dict(interests=[INTEREST], exclusions=[], removals=[]))
    service.runner = turn_off
    assert service.process_one()
    after = state(client)
    assert after['job']['skip_reason'] == 'disabled'
    assert after['draft']['version'] == prior['version'] and after['schedule']['next_at'] is None


def test_long_interruption_recovers_lease_and_enqueues_only_the_latest_slot(env):
    db, client, service = env
    before = AT.replace(year=2027, month=11)
    assert client.put('/api/settings', json={'recommendations':{'enabled':True}}).status_code == 200
    with closing(db.connect()) as conn, conn:
        conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=?", (before.timestamp(),))
    service.clock = lambda: before.replace(month=12).timestamp()
    service.schedule()
    old = service.claim()
    assert old['period_key'] == '2027-12'
    service.clock = lambda: AT.timestamp()
    service.schedule()
    recovered = service.claim()
    assert recovered['id'] == old['id'] and recovered['lease_token'] != old['lease_token']
    service.finish(recovered, {}, skip='insufficient_samples')
    service.schedule()
    assert state(client)['job']['period_start'] == '2028-02-01T00:00:00+08:00'
    assert state(client)['schedule']['next_at'] == '2028-06-01T08:00:00+08:00'
    latest = service.claim()
    service.finish(latest, {}, skip='insufficient_samples')
    service.schedule()
    with closing(db.connect()) as conn:
        periods = conn.execute("SELECT period_key FROM recommendation_learning_jobs ORDER BY period_key")
        assert [row[0] for row in periods] == ['2027-12','2028-04']
        through = conn.execute("SELECT scheduled_through FROM recommendation_learning_schedule").fetchone()[0]
        assert through == learning.slot_at(AT).timestamp()


@pytest.mark.skipif(not hasattr(time, 'tzset'), reason='需要切换进程时区')
def test_naive_read_and_mark_boundaries_follow_beijing_in_another_host_zone(env, monkeypatch):
    db, _, _ = env
    try:
        with monkeypatch.context() as context:
            context.setenv('TZ', 'America/New_York')
            time.tzset()
            midnight = '2028-04-01 00:00:00'
            assert samples.timestamp(midnight) == samples.timestamp('2028-03-31T16:00:00Z')
            assert samples.timestamp(midnight) == samples.timestamp('2028-04-01T00:00:00+08:00')
            end = '2028-04-02 00:00:00'
            with closing(db.connect()) as conn, conn:
                for key, stamp, mark in [('first', midnight, None), ('last', '2028-04-01 23:59:59', None),
                                         ('outside', end, None), ('marked', OLD, midnight), ('late-mark', OLD, end)]:
                    insert(conn, key, key)
                    conn.execute("INSERT INTO item_state(item_id,read_at,read_source,important_at,updated_at,read_surface) VALUES(?,?,'feed_scroll',?,?,'feed')",
                                 (key, stamp, mark, stamp))
                material = samples.read_samples(conn, midnight, end, False)
                assert {row['item_id'] for row in material} == {'marked'}
    finally:
        time.tzset()


def test_similarity_prefilter_preserves_jaccard_containment_and_time_boundaries():
    core = '航天探测器进入预定轨道'
    long = '据报道' + core + '消息'
    base = dict(positive=True,published=0,read=0)
    for first, second, gap, match in [
        (core, long, 72*3600, True), (long, core, 72*3600, True),
        (core, long, 72*3600+1, False), (core+'甲', core+'乙', 0, True),
        ('相同栏目天然气储量公布', '相同栏目冷空气走向变化', 0, False),
    ]:
        rows = [dict(base,url='a',title=first), dict(base,url='b',title=second,published=gap,read=gap)]
        index = samples.EventIndex(rows)
        assert index.add(rows[0])
        assert index.add(rows[1]) is not match


def test_strict_rules_evidence_and_natural_expiry():
    sample = {'S1':dict(item_id='one',title='核电机组取得许可', signal='confirmed_value')}
    active = dict(interests=[dict(id='core',rule='建设进度',weight=.21,reason='历史信号')],exclusions=[])
    baseline = rules.decayed(active,'2028-06','2028-04')
    empty,changes = rules.validated_changes(json.dumps({**EMPTY,'removals':[]}),active,baseline,sample)
    assert empty == EMPTY and changes[0]['after'] is None
    for proposal in ([dict(INTEREST,evidence=['invented'])], [dict(INTEREST,weight=True)],
                     [dict(INTEREST,weight=2)], [dict(INTEREST,weight=float('nan'))], [INTEREST]*9):
        with pytest.raises(ValueError,match='invalid_recommendation_rules'):
            rules.validated_changes(json.dumps(dict(interests=proposal,exclusions=[],removals=[])),{},EMPTY,sample)
    version = online.compile_rule(EMPTY,active)['version']
    assert version == online.compile_rule(EMPTY,{**active,'interests':[{**active['interests'][0],'reason':'不同措辞'}]})['version']


def test_fenced_response_and_exact_baseline_retention_without_evidence():
    original = dict(id='core', rule='建设进度', weight=.8, reason='已标记建设进度')
    active = dict(interests=[original], exclusions=[])
    baseline = rules.decayed(active, '2028-06', '2028-04')
    kept = dict(baseline['interests'][0], reason='原样保留', evidence=[])
    proposal = dict(interests=[kept], exclusions=[], removals=[])
    raw = json.dumps(proposal, ensure_ascii=False)
    expected = rules.validated_changes(json.dumps({**EMPTY, 'removals':[]}), active, baseline, {})
    assert expected[0] == baseline and expected[1][0]['evidence'] == []
    for answer in (raw, '  \n'+raw+'\n ', '```json\n'+raw+'\n```', '\n```\n'+raw+'\n```\n'):
        assert rules.validated_changes(answer, active, baseline, {}) == expected
    invalid = [dict(interests=[dict(kept, **edit)], exclusions=[], removals=[])
               for edit in ({'weight':.59}, {'weight':.8}, {'weight':True}, {'rule':'新建工期'}, {'id':'other'})]
    invalid.extend([dict(interests=[], exclusions=[kept], removals=[]), dict(proposal, interests=[kept,kept]),
                    {**EMPTY, 'removals':[dict(id='core', reason='合并', evidence=[])]}])
    for answer in [*(json.dumps(value) for value in invalid), '说明\n```json\n'+raw+'\n```',
                   '```json\n```json\n'+raw+'\n```\n```', '```json\n'+raw+'\n```\n```json\n'+raw+'\n```']:
        with pytest.raises(ValueError, match='invalid_recommendation_rules'):
            rules.validated_changes(answer, active, baseline, {})


def test_rebuild_requires_empty_removals_and_at_least_one_evidenced_rule():
    active = dict(interests=[{key:value for key, value in INTEREST.items() if key != 'evidence'}], exclusions=[])
    sample = {'S1':dict(item_id='one', title='核电机组取得许可', signal='confirmed_value')}
    new = dict(INTEREST, id='rail', rule='高铁新线开通')
    for additions, removals in [
        ([], []), ([dict(INTEREST, weight=.19)], []), ([dict(INTEREST, evidence=[])], []),
        ([new], [dict(id='nuclear', reason='合并', evidence=['S1'])]),
    ]:
        proposal = json.dumps(dict(interests=additions, exclusions=[], removals=removals))
        with pytest.raises(ValueError, match='invalid_recommendation_rules'):
            rules.validated_changes(proposal, active, EMPTY, sample, rebuild=True)
    proposal = json.dumps(dict(interests=[new, dict(INTEREST, weight=.19)], exclusions=[], removals=[]))
    _, changes = rules.validated_changes(proposal, active, EMPTY, sample, rebuild=True)
    assert next(entry for entry in changes if entry['id'] == 'nuclear')['reason'] == '本次重新学习未保留该旧规则。'


def test_compound_exclusion_can_use_distinct_relevant_words():
    refs = {str(i): dict(item_id=str(i), event=str(i), title=title, reliable=True, signal="unmarked")
            for i, title in enumerate(["券商调整目标价", "年末持仓披露", "跨境物流数据"])}
    def propose(keys):
        row = dict(id="views", rule="分析师目标价调整或机构持仓评论", reason="反复略过的角度", weight=.4, evidence=keys)
        raw = json.dumps(dict(interests=[], exclusions=[row], removals=[]))
        return rules.validated_changes(raw, EMPTY, EMPTY, refs, rebuild=True)
    assert propose(["0", "1"])[0]["exclusions"][0]["id"] == "views"
    with pytest.raises(ValueError):
        propose(["0", "2"])
    refs["1"]["uncertain"] = True
    with pytest.raises(ValueError):
        propose(["0", "1"])


def test_manual_ninety_day_rebuild_with_enough_recent_contrasts_keeps_legacy_interest(env):
    db, client, service = env
    seed(db, positives=14, negatives=50)
    with closing(db.connect()) as conn, conn:
        for key, title in [("queue", "港口扩容"), ("done", "电力市场改革")]:
            insert(conn, key, title)
            conn.execute("""INSERT INTO item_state(item_id,read_at,read_later_at,read_later_done_at,updated_at)
                            VALUES(?,?,?,?,?)""", (key, OLD, MARK if key == "queue" else None, MARK if key == "done" else None, MARK))
    result = generate(client, service)
    assert result["draft"]["stats"]["sent"]["title_interest"] == 2
    assert result["draft"]["stats"]["historical_negative"] == 0
