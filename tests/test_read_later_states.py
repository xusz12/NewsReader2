"""Queue removal, cached bodies and explicit reading completion are independent."""

from nr import database
import threading
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest
from api_fixtures import _setup_agent_api_fixture


@pytest.fixture
def setup(tmp_path, monkeypatch):
    app, client, item, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    return app, client, item, f'/api/news/{item["id"]}/state'


def test_adding_read_later_acknowledges_feed_without_completing_article(setup):
    app, client, item, path = setup
    unread_before = client.get('/api/nav-summary').json['summary']['feed_unread']
    added = client.patch(path, json={'read_later': True}).json
    assert added['read_at'] and added['read_later_at']
    assert added['read_later_done_at'] is None
    assert client.get('/api/nav-summary').json['summary']['feed_unread'] == unread_before - 1
    assert client.get('/api/news?collection=read_later&read_filter=unread').json['total'] == 1
    removed = client.patch(path, json={'read_later': False}).json
    assert removed['read_at'] == added['read_at']
    assert removed['read_later_done_at'] is None
    # A rejected reverse request cannot requeue the article as a partial write.
    unread = client.patch(path, json={'read_later': True, 'read': False})
    assert unread.status_code == 400
    with app.runtime.db.connect() as conn:
        saved = conn.execute('SELECT * FROM item_state WHERE item_id=?', (item['id'],)).fetchone()
    assert saved['read_at'] == added['read_at'] and saved['read_later_at'] is None


def test_adding_read_later_preserves_existing_read_timestamp(setup):
    app, client, item, path = setup
    client.patch(path, json={'read': True})
    with app.runtime.db.connect() as conn:
        conn.execute("UPDATE item_state SET read_at='2026-01-01 12:00:00' WHERE item_id=?", (item['id'],))
    added = client.patch(path, json={'read_later': True}).json
    assert added['read_at'] == '2026-01-01 12:00:00'
    assert added['read_later_done_at'] is None


def test_pending_cancel_does_not_complete_and_can_requeue(setup, monkeypatch):
    app, client, item, path = setup
    with app.runtime.db.connect() as conn:
        conn.execute('DELETE FROM article_details')
    monkeypatch.setattr(app.runtime.fetcher, 'run_opencli_detail', lambda url: pytest.fail('Canceled job must not run'))
    added = client.patch(path, json={'read_later': True}).json
    assert added['detail_status'] == 'pending'
    removed = client.patch(path, json={'read_later': False}).json
    assert removed['detail_status'] == 'canceled'
    assert removed['read_later_at'] is removed['read_later_done_at'] is None
    assert app.runtime.details.process_pending_jobs_once() is False
    assert client.get('/api/news?collection=read_later&read_filter=read').json['total'] == 0
    added = client.patch(path, json={'read_later': True}).json
    assert added['read_later_at'] and added['read_later_done_at'] is None
    assert added['detail_status'] == 'pending'


def test_cancel_racing_with_running_fetch_keeps_it_pending_until_explicit_completion(setup, monkeypatch):
    app, client, item, path = setup
    with app.runtime.db.connect() as conn:
        original = dict(conn.execute('SELECT * FROM article_details WHERE url=?', (item['url'],)).fetchone())
        conn.execute('DELETE FROM article_details')
    entered, release = threading.Event(), threading.Event()
    def fetch(url):
        entered.set()
        assert release.wait(10)
        return True, original, ''
    monkeypatch.setattr(app.runtime.fetcher, 'run_opencli_detail', fetch)
    client.patch(path, json={'read_later': True})
    with ThreadPoolExecutor(max_workers=1) as pool:
        work = pool.submit(app.runtime.details.process_pending_jobs_once)
        try:
            assert entered.wait(10)
            removed = client.patch(path, json={'read_later': False}).json
            assert removed['detail_status'] == 'running'
            assert removed['read_later_at']
            assert removed['read_later_done_at'] is None
        finally:
            release.set()
        assert work.result(timeout=10)
    detail = client.get(f'/api/news/{item["id"]}/detail').json
    assert detail['detail_status'] == 'success' and detail['detail']['content']
    assert detail['read_later_at']
    assert detail['read_later_done_at'] is None and detail['read_at']
    assert client.get('/api/news?collection=read_later&read_filter=unread').json['total'] == 1
    assert client.get('/api/news?collection=read_later&read_filter=read').json['total'] == 0


def test_cache_is_independent_of_queue_in_lists_search_counts_and_sources(setup):
    app, client, item, path = setup
    read = '/api/news?collection=read_later&read_filter=read'
    search = '/api/search?q=authoritative&feed_filters=1&collection=read_later&read_filter=read'
    assert client.get(read).json['total'] == 0
    unread = read.replace('read_filter=read', 'read_filter=unread')
    unread_search = search.replace('read_filter=read', 'read_filter=unread')
    for url in (unread, unread + '&count_only=1', unread_search, unread_search + '&count_only=1'):
        assert client.get(url).json['total'] == 0
    assert client.get('/api/nav-summary').json['summary']['read_later_unread'] == 0
    assert client.get('/api/sources?collection=read_later&read_filter=unread').json['sources'] == []
    client.patch(path, json={'read_later': True})
    assert client.get(unread).json['total'] == 1
    removed = client.patch(path, json={'read_later': False}).json
    assert removed['detail_status'] == 'success' and removed['read_later_done_at'] is None
    assert client.get(unread).json['total'] == 0
    for url in (read, read + '&count_only=1', search, search + '&count_only=1'):
        assert client.get(url).json['total'] == 0
    assert client.get('/api/sources?collection=read_later&read_filter=read').json['sources'] == []
    completed = client.patch(path, json={'read_later': False, 'read_later_done': True}).json
    assert completed['read_later_done_at'] and completed['read_at']
    assert client.get(unread).json['total'] == 0
    assert client.get('/api/nav-summary').json['summary']['read_later_unread'] == 0
    for url in (read, read + '&count_only=1', search, search + '&count_only=1'):
        assert client.get(url).json['total'] == 1
    readded = client.patch(path, json={'read_later': True}).json
    assert readded['read_later_at'] and readded['read_later_done_at'] is None
    assert client.get(read).json['total'] == 0


def test_bulk_completion_excludes_cache_without_explicit_queue_flag(setup):
    app, client, item, path = setup
    result = client.post('/api/news/clear-read-later', json={'read_filter': 'unread'}).json
    assert result['cleared'] == 0
    detail = client.get(f'/api/news/{item["id"]}/detail').json
    assert detail['read_later_done_at'] is None and detail['read_at'] is None
    assert client.get('/api/nav-summary').json['summary']['read_later_unread'] == 0
    assert client.get('/api/news?collection=read_later&read_filter=read').json['total'] == 0


def test_late_cache_arrival_inherits_explicit_completion_instead_of_reopening(setup):
    app, client, item, path = setup
    client.patch(path, json={'read_later': False, 'read_later_done': True})
    with app.runtime.db.connect() as conn:
        conn.execute('UPDATE article_details SET content=content || ? WHERE url=?', (' refreshed', item['url']))
    assert client.get('/api/news?collection=read_later&read_filter=unread').json['total'] == 0


@pytest.mark.parametrize('status,expected', [('pending', 'canceled'), ('running', 'running')])
def test_removal_preserves_body_and_only_cancels_queued_translation(setup, status, expected):
    app, client, item, path = setup
    client.patch(path, json={'read_later': True})
    with app.runtime.db.connect() as conn:
        conn.execute('INSERT INTO ai_jobs(url,status,updated_at) VALUES(?,?,?)', (item['url'], status, database.now_ts()))
    result = client.patch(path, json={'read_later': False}).json
    assert result['ai_status'] == expected
    assert result['read_later_done_at'] is None
    assert client.get(f'/api/news/{item["id"]}/detail').json['detail']['content']


@pytest.mark.parametrize('body', [
    {'read_later': True, 'read_later_done': True},
    {'read_later': False, 'read_later_done': 'true'},
    {'favorite': True, 'read_later_done': True},
])
def test_completion_requires_explicit_valid_removal(setup, body):
    _, client, _, path = setup
    assert client.patch(path, json=body).status_code == 400


@pytest.mark.parametrize('status', ['success', 'skipped'])
def test_retry_recovers_legacy_terminal_jobs_without_cached_body(setup, status):
    app, client, item, path = setup
    with app.runtime.db.connect() as conn:
        conn.execute('DELETE FROM article_details')
        conn.execute('INSERT INTO detail_jobs(url,item_id,status,updated_at) VALUES(?,?,?,?)',
                     (item['url'], item['id'], status, database.now_ts()))
    result = client.patch(path, json={'read_later': True}).json
    assert result['detail_status'] == 'pending'
    assert result['read_later_at'] and result['read_later_done_at'] is None


@pytest.mark.parametrize('read_filter', ['unread', 'read', 'all'])
@pytest.mark.parametrize('sort_order', ['default', 'reverse'])
def test_read_later_paging_does_not_skip_after_rows_leave_current_filter(setup, read_filter, sort_order):
    app, client, item, _ = setup
    with app.runtime.db.connect() as conn:
        template = dict(conn.execute('SELECT * FROM items WHERE id=?', (item['id'],)).fetchone())
        if read_filter == 'all':
            conn.execute('DELETE FROM article_details')
        for index in range(35):
            row = {**template, 'id': f'paging-{index:02d}'}
            conn.execute(f"INSERT INTO items({','.join(row)}) VALUES ({','.join('?' for _ in row)})", list(row.values()))
            conn.execute('INSERT INTO item_state(item_id,read_later_at,read_later_done_at,updated_at) VALUES(?,?,?,?)',
                         (row['id'], None if read_filter == 'read' else database.now_ts(),
                          database.now_ts() if read_filter == 'read' else None, database.now_ts()))
    params = {'collection': 'read_later', 'read_filter': read_filter, 'sort_order': sort_order}
    expected = [row['id'] for row in client.get('/api/news', query_string={**params, 'per': 100}).json['items']]
    legacy_page = client.get('/api/news', query_string={**params, 'per': 10, 'page': 2}).json
    assert [row['id'] for row in legacy_page['items']] == expected[10:20]
    first = client.get('/api/news', query_string={**params, 'per': 10}).json
    assert first['next_cursor']
    for row in first['items'][:5]:
        body = {'read_later': read_filter == 'read'}
        if read_filter == 'unread':
            body['read_later_done'] = True
        assert client.patch(f'/api/news/{row["id"]}/state', json=body).status_code == 200
    cursor = first['next_cursor']
    second = client.get('/api/news', query_string={**params, 'per': 10, 'page': 2,
        'cursor_date': cursor['date_key'], 'cursor_published_at': cursor['published_at'], 'cursor_id': cursor['id']}).json
    assert [row['id'] for row in second['items']] == expected[10:20]


def test_large_bulk_completion_stays_atomic_with_legacy_sqlite_variable_limit(setup, monkeypatch):
    app, client, item, _ = setup
    client.patch(f'/api/news/{item["id"]}/state', json={'read_later': True})
    with app.runtime.db.connect() as conn:
        template = dict(conn.execute('SELECT * FROM items WHERE id=?', (item['id'],)).fetchone())
        ts = database.now_ts()
        for index in range(1001):
            row = {**template, 'id': f'bulk-{index}', 'url': f'https://example.com/bulk-{index}'}
            conn.execute(f"INSERT INTO items({','.join(row)}) VALUES ({','.join('?' for _ in row)})", list(row.values()))
            conn.execute('INSERT INTO item_state(item_id,read_later_at,read_at,favorite_at,updated_at) VALUES(?,?,?,?,?)',
                         (row['id'], ts, ts, ts, ts))
            conn.execute('INSERT INTO detail_jobs(url,item_id,status,updated_at) VALUES(?,?,?,?)',
                         (row['url'], row['id'], 'pending', ts))
    connect = app.runtime.db.connect
    def limited_connection():
        conn = connect()
        conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
        return conn
    monkeypatch.setattr(app.runtime.db, 'connect', limited_connection)
    response = client.post('/api/news/clear-read-later', json={})
    assert response.status_code == 200
    assert response.json['cleared'] == 1002
    with app.runtime.db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM detail_jobs WHERE status='pending'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM item_state WHERE read_later_done_at IS NOT NULL").fetchone()[0] == 1002
        assert conn.execute("SELECT COUNT(*) FROM item_state WHERE read_at IS NOT NULL AND favorite_at IS NOT NULL").fetchone()[0] == 1001


def test_first_open_surface_and_bulk_completion_keep_original_signal(setup):
    app, client, item, path = setup
    library = client.get('/api/news?collection=feed&read_filter=unread&include_facets=1').json['library']
    checkpoint = dict(item_id=item['id'], url=item['url'], title=item['title'])
    url = '/api/reading-checkpoint'

    def stored():
        with app.runtime.db.connect() as conn:
            row = conn.execute('SELECT * FROM item_state WHERE item_id=?', (item['id'],)).fetchone()
            return dict(row) if row else {}

    assert client.put(url, json=checkpoint).status_code == 200
    assert client.put(url, json=dict(checkpoint, library='other', opened_by_user=True)).status_code == 409
    assert not stored().get('first_opened_at')
    assert client.put(url, json=dict(checkpoint, library=library, opened_by_user=True)).status_code == 200
    opened = stored()
    assert opened['first_opened_at'] and not opened['read_at']
    for source, surface in [('feed_end', 'recommended'), ('feed_scroll', 'feed')]:
        request = dict(item_ids=[item['id']], source=source, surface=surface, library=library)
        assert client.post('/api/news/mark-read-by-ids', json=request).status_code == 200
    assert client.patch(path, json={'read_later': True}).status_code == 200
    assert stored()['read_later_joined_at']
    with app.runtime.db.connect() as conn:
        conn.execute("UPDATE item_state SET read_later_joined_at='2026-10-01' WHERE item_id=?", (item['id'],))
    assert client.post('/api/news/clear-read-later', json={'read_filter': 'unread'}).json['cleared'] == 1
    done = stored()
    assert done['read_later_completion'] == 'bulk' and done['read_later_joined_at'] == '2026-10-01'
    assert done['first_opened_at'] == opened['first_opened_at']
    assert (done['read_source'], done['read_surface']) == ('feed_end', 'recommended')
    assert client.patch(path, json={'read_later': False}).status_code == 200
    assert stored()['last_withdrawn_at'] and not stored()['read_later_joined_at']


def test_removing_last_personal_note_records_withdrawal_on_origin(setup):
    app, client, item, _ = setup
    url = f"/api/news/{item['id']}/notes"
    note_id = client.post(url, json={'note': '值得留意的约束'}).json['notes'][-1]['id']
    with app.runtime.db.connect() as conn:
        origin = conn.execute('SELECT origin_item_id FROM article_note_metadata WHERE note_id=?', (note_id,)).fetchone()
        assert origin[0] == item['id']
    assert client.delete(f'{url}/{note_id}').json['note_count'] == 0
    with app.runtime.db.connect() as conn:
        assert conn.execute('SELECT last_withdrawn_at FROM item_state WHERE item_id=?', (item['id'],)).fetchone()[0]


@pytest.mark.parametrize('bulk', [False, True])
def test_finishing_legacy_queue_item_preserves_accurate_join_time(setup, bulk):
    app, client, item, path = setup
    client.patch(path, json={'read_later': True})
    with app.runtime.db.connect() as conn:
        conn.execute("UPDATE item_state SET read_later_joined_at=NULL,read_later_at='2026-09-14' WHERE item_id=?", (item['id'],))
    if bulk:
        assert client.post('/api/news/clear-read-later', json={'read_filter': 'unread'}).json['cleared'] == 1
    else:
        assert client.patch(path, json=dict(read_later=False, read_later_done=True)).status_code == 200
    with app.runtime.db.connect() as conn:
        saved = conn.execute('SELECT read_later_joined_at,read_later_completion FROM item_state WHERE item_id=?', (item['id'],)).fetchone()
        assert tuple(saved) == ('2026-09-14', 'bulk' if bulk else 'single')
