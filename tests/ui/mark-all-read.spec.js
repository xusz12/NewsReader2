import { answerConfirm } from "./helpers.js";
import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page, request }) => {
  await request.post('/__test/reset-reading');
  await page.clock.install();
});
async function start(page) {
  await page.goto('/');
  await expect(page.locator('#feedColFeed [data-filter="unread"]')).toHaveText('未读 (65)');
}
const unreadCount = async request => (await (await request.get('/api/news?collection=feed&read_filter=unread&count_only=1')).json()).total;

test('confirmation uses fresh unread counts across pages, supports cancel and skips empty scopes', async ({ page, request }) => {
  await start(page);
  await page.locator('#feedColFeed [data-filter="all"]').click();
  await expect(page.locator('#feedColFeed [data-filter="all"]')).toHaveText('全部 (65)');
  await expect(page.locator('#feedCardList .news-card')).toHaveCount(30);
  await request.patch('/api/news/ui-000/state', { data: { read: true } });
  const readAt = (await (await request.get('/api/news/ui-000/detail')).json()).read_at;
  const writes = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/news\/mark-(all-read|read-by-ids)$/.test(new URL(req.url()).pathname) && !req.postDataJSON()?.preview)
      writes.push(req.postDataJSON());
  });
  await page.locator('#markAllReadBtn').click();
  const confirmation = await answerConfirm(page, false);
  expect(confirmation).toContain('全部来源的 64 条未读新闻');
  expect(confirmation).toContain('尚未加载');
  await expect(page.locator('#markAllReadBtn')).toBeEnabled();
  expect(writes).toHaveLength(0);
  expect(await unreadCount(request)).toBe(64);

  await page.locator('#markAllReadBtn').click();
  await answerConfirm(page);
  await expect(page.locator('#toast')).toHaveText('全部来源：已将 64 条新闻标为已读');
  await expect(page.locator('#appConfirmDialog')).toBeHidden();
  expect(writes).toEqual([{preview_id:expect.any(String)}]);
  expect(await unreadCount(request)).toBe(0);
  expect((await (await request.get('/api/news/ui-000/detail')).json()).read_at).toBe(readAt);
  await page.locator('#markAllReadBtn').click();
  await expect(page.locator('#toast')).toHaveText('全部来源：当前范围没有未读新闻');
  await expect(page.locator('#appConfirmDialog')).toBeHidden();
  expect(writes).toHaveLength(1);
});

test('confirmation includes the selected source and full-text query, and marks only matching unread IDs', async ({ page, request }) => {
  await start(page);
  await page.locator('[data-source="reuters"]').click();
  const query = 'isolated interface test fixture';
  await page.locator('#feedSearchInput').fill(query);
  await page.clock.runFor(300);
  const result = await (await request.get(`/api/search?${new URLSearchParams({
    q: query, feed_filters: '1', collection: 'feed', source_filter: 'reuters', read_filter: 'unread', per: '100',
  })}`)).json();
  expect(result.total).toBeGreaterThan(0);
  await expect(page.locator('#feedColFeed [data-filter="unread"]')).toHaveText(`未读 (${result.total})`);
  const expectedIds = result.items.map(item => item.id).sort();
  const writes = [], bulkSearches = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/news/mark-all-read') writes.push(req.postDataJSON());
    if (url.pathname === '/api/search' && url.searchParams.get('per') === '100') bulkSearches.push(url);
  });
  await page.locator('#markAllReadBtn').click();
  const confirmation = await answerConfirm(page);
  await expect(page.locator('#toast')).toContainText(`已将 ${result.total} 条新闻标为已读`);
  expect(confirmation).toContain('Reuters');
  expect(confirmation).toContain(`${result.total} 条未读新闻`);
  expect(confirmation).toContain(`搜索条件：「${query}」`);
  expect(writes).toEqual([
    expect.objectContaining({q:query, source_filter:'reuters', preview:true, batch:expect.any(Number)}),
    {preview_id:expect.any(String)},
  ]);
  expect(bulkSearches).toEqual([]);
  const marked = await (await request.get('/api/news?read_filter=read&per=100')).json();
  expect(marked.items.map(item => item.id).sort()).toEqual(expectedIds);
  expect(await unreadCount(request)).toBe(65 - result.total);
});

test('a changed source cancels a pending count preview instead of marking the old scope', async ({ page, request }) => {
  await start(page);
  let release, reached;
  const gate = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { reached = resolve; });
  await page.route('**/api/news/mark-all-read', async route => {
    const response = await route.fetch();
    reached();
    await gate;
    await route.fulfill({ response });
  });
  await page.locator('#markAllReadBtn').click();
  await requested;
  await page.locator('[data-source="reuters"]').click();
  release();
  await expect(page.locator('#toast')).toHaveText('新闻范围已变化，请重新点击全部已读');
  await expect(page.locator('#appConfirmDialog')).toBeHidden();
  expect(await unreadCount(request)).toBe(65);
});
