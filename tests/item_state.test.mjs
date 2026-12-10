import test from 'node:test';
import assert from 'node:assert/strict';
import { ItemStateQueue, ReadBatchWriter } from '../static/item-state.js';

function fixture() {
  const item = { id: 'article', read_at: null, important_at: null, favorite_at: null, read_later_at: null, read_later_done_at: 'previous' };
  const requests = [], saved = [], errors = [];
  const queue = new ItemStateQueue({
    save: (id, body) => new Promise((resolve, reject) => requests.push({ id, body, resolve, reject })),
    onChange: (id, patch) => Object.assign(item, patch),
    onSaved: (id, changes) => saved.push(changes),
    onError: error => errors.push(error),
  });
  return { item, queue, requests, saved, errors };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const flag of ['important', 'favorite', 'read_later']) {
  test(`${flag} acknowledges browsing, preserves completion and never reverses on removal`, async () => {
    const { item, queue, requests } = fixture();
    const done = queue.set(item, flag, true);
    assert.ok(item.read_at);
    assert.deepEqual(requests[0].body, { read: true, [flag]: true });
    if (flag !== 'read_later') assert.equal(item.read_later_done_at, 'previous');
    requests[0].resolve({ read_at: 'first-read', [`${flag}_at`]: 'flagged' });
    await done;
    const removed = queue.set(item, flag, false);
    assert.deepEqual(requests[1].body, { [flag]: false });
    requests[1].resolve({ [`${flag}_at`]: null });
    await removed;
    assert.equal(item.read_at, 'first-read');
  });

  test(`failed ${flag} activation restores unacknowledged browsing`, async () => {
    const { item, queue, requests } = fixture();
    const done = queue.set(item, flag, true);
    requests[0].reject(new Error('offline'));
    await done;
    assert.equal(item.read_at, null);
    assert.equal(item[`${flag}_at`], null);
    assert.equal(item.read_later_done_at, 'previous');
  });
}

for (const firstFails of [false, true]) {
  test(`later flag keeps acknowledgement through another flag's failure (first fails: ${firstFails})`, async () => {
    const { item, queue, requests } = fixture();
    const first = queue.set(item, 'important', true);
    const second = queue.set(item, 'favorite', true);
    if (firstFails) requests[0].reject(new Error('offline'));
    else requests[0].resolve({ read_at: 'saved', important_at: 'saved' });
    await tick();
    assert.ok(item.read_at);
    assert.deepEqual(requests[1].body, { read: true, favorite: true });
    if (firstFails) requests[1].resolve({ read_at: 'saved', favorite_at: 'saved' });
    else requests[1].reject(new Error('offline'));
    await Promise.all([first, second]);
    assert.equal(item.read_at, 'saved');
    assert.equal(!!item.important_at, !firstFails);
    assert.equal(!!item.favorite_at, firstFails);
  });
}

test('adding read later marks feed read immediately without completing the article; cancel keeps it read', async () => {
  const { item, queue, requests } = fixture();
  const done = queue.set(item, 'read_later', true);
  assert.ok(item.read_at && item.read_later_at);
  assert.equal(item.read_later_done_at, null);
  queue.set(item, 'read_later', false);
  requests[0].resolve({ read_at: 'read', read_later_at: 'queued', read_later_done_at: null });
  await tick();
  assert.deepEqual(requests[1].body, { read_later: false });
  requests[1].resolve({ read_at: 'read', read_later_at: null, read_later_done_at: null });
  await done;
  assert.equal(item.read_at, 'read');
  assert.equal(item.read_later_done_at, null);
});

test('adding an already read article keeps its read timestamp', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'previous-read';
  const done = queue.set(item, 'read_later', true);
  assert.deepEqual(requests[0].body, { read_later: true });
  requests[0].resolve({ read_at: 'previous-read', read_later_at: 'queued', read_later_done_at: null });
  await done;
  assert.equal(item.read_at, 'previous-read');
});

for (const fail of [false, true]) {
  test(`reverse and duplicate reads cannot supersede a pending acknowledgement (failure: ${fail})`, async () => {
    const { item, queue, requests } = fixture();
    const done = queue.set(item, 'read', true);
    const stamp = item.read_at;
    assert.equal(await queue.set(item, 'read', false), false);
    assert.equal(item.read_at, stamp);
    const duplicate = queue.set(item, 'read', true);
    assert.equal(requests.length, 1);
    if (fail) requests[0].reject(new Error('offline'));
    else requests[0].resolve({ read_at: 'saved' });
    assert.equal(await done, !fail);
    assert.equal(await duplicate, !fail);
    assert.equal(item.read_at, fail ? null : 'saved');
    assert.equal(queue.reconcile(item.id, { read_at: null }, queue.version).read_at, fail ? null : 'saved');
    assert.equal(await queue.set(item, 'read', false), false);
    if (!fail) {
      assert.equal(await queue.set(item, 'read', true), true);
      assert.equal(item.read_at, 'saved');
    }
    assert.equal(requests.length, 1);
  });
}

test('reverse reads do not create state for a new article', async () => {
  const { item, queue, requests } = fixture();
  assert.equal(await queue.set(item, 'read', false), false);
  assert.equal(item.read_at, null);
  assert.equal(requests.length, 0);
  assert.equal(queue.pending.size, 0);
});

test('read batches deduplicate IDs and combine new reads during an in-flight save', async () => {
  const requests = [];
  const writer = new ReadBatchWriter(ids => new Promise((resolve, reject) => requests.push({ ids, resolve, reject })));
  const first = writer.add('a');
  const duplicate = writer.add('a');
  await tick();
  assert.deepEqual(requests[0].ids, ['a']);
  const next = [writer.add('b'), writer.add('c')];
  requests[0].resolve();
  assert.ok((await first).read_at);
  await duplicate;
  await tick();
  assert.deepEqual(requests[1].ids, ['b', 'c']);
  requests[1].resolve();
  await Promise.all(next);
});

test('a failed read batch rejects its own callers and still saves later reads', async () => {
  const requests = [];
  const writer = new ReadBatchWriter(ids => new Promise((resolve, reject) => requests.push({ ids, resolve, reject })));
  const failed = assert.rejects(writer.add('a'), /offline/);
  await tick();
  const later = writer.add('b');
  requests[0].reject(new Error('offline'));
  await failed;
  await tick();
  assert.deepEqual(requests[1].ids, ['b']);
  requests[1].resolve();
  assert.ok((await later).read_at);
});

test('optimistic flags save serially and ignore unrelated fields in responses', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'already-browsed';
  const done = queue.set(item, 'important', true);
  queue.set(item, 'favorite', true);
  assert.ok(item.important_at && item.favorite_at);
  assert.equal(requests.length, 1);
  requests[0].resolve({ important_at: 'saved', favorite_at: null });
  await tick();
  assert.ok(item.favorite_at);
  assert.equal(item.important_at, 'saved');
  assert.deepEqual(requests[1].body, { favorite: true });
  requests[1].resolve({ favorite_at: 'saved-favorite' });
  await done;
  assert.equal(item.favorite_at, 'saved-favorite');
  assert.equal(queue.hasAny('favorite'), false);
});

test('rapid toggles retain the latest intent and coalesce unsent clicks', async () => {
  const { item, queue, requests, saved } = fixture();
  item.read_at = 'already-browsed';
  const done = queue.set(item, 'favorite', true);
  queue.set(item, 'favorite', false);
  queue.set(item, 'favorite', true);
  queue.set(item, 'favorite', false);
  requests[0].resolve({ favorite_at: 'old-save' });
  await tick();
  assert.equal(item.favorite_at, null);
  assert.equal(saved.length, 0);
  assert.deepEqual(requests[1].body, { favorite: false });
  requests[1].resolve({ favorite_at: null });
  await done;
  assert.equal(requests.length, 2);
  assert.equal(item.favorite_at, null);
});

test('failure rolls back implicit read and both read-later timestamps', async () => {
  const { item, queue, requests, errors } = fixture();
  const done = queue.set(item, 'read_later', true);
  assert.ok(item.read_later_at);
  assert.ok(item.read_at);
  assert.deepEqual(requests[0].body, { read: true, read_later: true });
  assert.equal(item.read_later_done_at, null);
  requests[0].reject(new Error('offline'));
  await done;
  assert.equal(item.read_later_at, null);
  assert.equal(item.read_at, null);
  assert.equal(item.read_later_done_at, 'previous');
  assert.equal(queue.has(item.id, 'read_later'), false);
  assert.equal(errors.length, 1);
});

test('failed older request does not roll back a newer click or another flag', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'already-browsed';
  const done = queue.set(item, 'favorite', true);
  queue.set(item, 'favorite', false);
  queue.set(item, 'favorite', true);
  queue.set(item, 'important', true);
  const latest = item.favorite_at;
  requests[0].reject(new Error('offline'));
  await tick();
  assert.equal(item.favorite_at, latest);
  assert.ok(item.important_at);
  assert.deepEqual(requests[1].body, { favorite: true, important: true });
  requests[1].resolve({ favorite_at: 'favorite-saved', important_at: 'important-saved' });
  await done;
  assert.equal(item.favorite_at, 'favorite-saved');
  assert.equal(item.important_at, 'important-saved');
});

test('failed later click rolls back to the previous successful save', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'already-browsed';
  const done = queue.set(item, 'favorite', true);
  queue.set(item, 'favorite', false);
  requests[0].resolve({ favorite_at: 'saved' });
  await tick();
  requests[1].reject(new Error('offline'));
  await done;
  assert.equal(item.favorite_at, 'saved');
});

test('stale reads cannot overwrite pending, saved or rolled-back flags; fresh reads still sync', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'already-browsed';
  const before = queue.version;
  const done = queue.set(item, 'important', true);
  const during = queue.version;
  assert.ok(queue.reconcile(item.id, { important_at: null }, during).important_at);
  requests[0].resolve({ important_at: 'saved' });
  await done;
  for (const version of [before, during])
    assert.equal(queue.reconcile(item.id, { important_at: null }, version).important_at, 'saved');
  assert.equal(queue.reconcile(item.id, { important_at: null }, queue.version).important_at, null);
  const failure = queue.set(item, 'important', false);
  const duringFailure = queue.version;
  requests[1].reject(new Error('offline'));
  await failure;
  assert.equal(queue.reconcile(item.id, { important_at: null }, duringFailure).important_at, 'saved');
});

test('different articles save concurrently', async () => {
  const { item, queue, requests } = fixture();
  item.read_at = 'already-browsed';
  const one = queue.set(item, 'important', true);
  const two = queue.set({ id: 'other', read_at: 'already-browsed', favorite_at: null }, 'favorite', true);
  assert.equal(requests.length, 2);
  requests[0].resolve({ important_at: 'saved' });
  requests[1].resolve({ favorite_at: 'saved' });
  await Promise.all([one, two]);
});

test('removing read-later never implies reading completion, even with cached content', async () => {
  const { item, queue, requests } = fixture();
  Object.assign(item, { read_later_at: 'queued', read_later_done_at: null, detail_ready: true });
  const done = queue.set(item, 'read_later', false);
  assert.equal(item.read_later_done_at, null);
  assert.deepEqual(requests[0].body, { read_later: false });
  requests[0].resolve({ read_later_at: null, read_later_done_at: null, detail_status: 'success' });
  await done;
  assert.equal(item.read_later_done_at, null);
  assert.equal(item.detail_status, 'success');
});

test('explicit completion is sent separately and rapid re-add clears it', async () => {
  const { item, queue, requests } = fixture();
  const done = queue.set(item, 'read_later', false, true, true);
  assert.ok(item.read_later_done_at);
  assert.deepEqual(requests[0].body, { read_later: false, read_later_done: true });
  queue.set(item, 'read_later', true);
  requests[0].resolve({ read_later_at: null, read_later_done_at: 'done' });
  await tick();
  assert.equal(item.read_later_done_at, null);
  assert.deepEqual(requests[1].body, { read_later: true, read: true });
  requests[1].resolve({ read_later_at: 'queued', read_later_done_at: null });
  await done;
  assert.equal(item.read_later_done_at, null);
});

test('completion reports persistence failure to bulk callers and settle waits for pending saves', async () => {
  const { item, queue, requests } = fixture();
  Object.assign(item, { read_later_at: 'queued', read_later_done_at: null });
  const failed = queue.set(item, 'read_later', false, true, true);
  let settled = false;
  const draining = queue.settle().then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  requests[0].reject(new Error('offline'));
  assert.equal(await failed, false);
  await draining;
  assert.equal(settled, true);
  const saved = queue.set(item, 'read_later', false, true, true);
  requests[1].resolve({ read_later_at: null, read_later_done_at: 'done' });
  assert.equal(await saved, true);
});

test('a long reading session releases saved versions and protects pending or unsynchronized rows', async () => {
  const unread = new Set(['unseen-copy']);
  const item = id => ({ id, read_at: null });
  let release;
  const queue = new ItemStateQueue({
    save: id => id === 'pending' ? new Promise(resolve => { release = resolve; }) : Promise.resolve({read_at:'saved'}),
    onChange() {}, onSaved() {}, onError: assert.fail,
    loadedUnreadIds: () => unread,
  });
  const pending = queue.set(item('pending'), 'read', true);
  await queue.set(item('unseen-copy'), 'read', true);
  for (let n = 0; n < 2000; n++) await queue.set(item(String(n)), 'read', true);
  assert.ok(queue.changes.size < 128);
  assert.ok(queue.changes.has('unseen-copy') && queue.changes.has('pending'));
  assert.equal(queue.reconcile('unseen-copy', {read_at:null}, queue.version).read_at, 'saved');
  unread.clear();
  release({read_at:'saved'});
  await pending;
  for (let n = 2000; n < 2140; n++) await queue.set(item(String(n)), 'read', true);
  assert.ok(!queue.changes.has('unseen-copy') && !queue.changes.has('pending'));
});

test('out-of-order readers keep saved fields until the oldest response has applied', async () => {
  const queue = new ItemStateQueue({
    save: async () => ({read_at:'saved', favorite_at:'star'}),
    onChange() {}, onSaved() {}, onError: assert.fail,
  });
  const staleList = queue.beginRead(), staleDetail = queue.beginRead();
  for (let n = 0; n < 2000; n++) await queue.set({id:String(n)}, 'favorite', true);
  const currentList = queue.beginRead();
  currentList.reconcile({id:'0', read_at:'saved', favorite_at:'star'});
  currentList.finish();
  for (const reader of [staleDetail, staleList]) {
    const stale = reader.reconcile({id:'0', read_at:null, favorite_at:null});
    assert.equal(stale.read_at, 'saved');
    assert.equal(stale.favorite_at, 'star');
    reader.finish();
  }
  assert.equal(queue.changes.size, 0);
  assert.equal(queue.readers.size, 0);
});

test('read batches group by source and isolate failures between sources', async () => {
  const writes = [];
  const batch = new ReadBatchWriter(async (ids, source) => {
    writes.push([source,ids]);
    if (source === 'topic_view') throw new Error('offline');
  });
  const results = await Promise.allSettled([
    batch.add('a','feed_scroll'), batch.add('b','topic_view'), batch.add('c','report_read'), batch.add('d','feed_scroll'),
  ]);
  assert.deepEqual(writes,[['feed_scroll',['a','d']],['topic_view',['b']],['report_read',['c']]]);
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected','fulfilled','fulfilled']);
});
