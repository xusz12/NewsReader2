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

for (const change of ['关闭推荐', '更换固定喜好']) {
  test(`其他窗口${change}后计数刷新和续页使用当前的推荐范围`, async ({ page, request }) => {
    const preferences = {interests:[change], exclusions:[]};
    const settings = {recommendations:{enabled:true}, recommendation_pinned_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, recommendation_pinned:preferences};
    await request.put('/api/settings', {data:settings});
    try {
      await request.post('/__test/recommendation-results');
      await start(page);
      const chip = page.locator('[data-category="recommended"]');
      await chip.click();
      await expect(chip).toHaveText('推荐 (45)');
      const oldProgress = await (await request.get('/api/news/classification')).json();
      await page.route('**/api/news/classification', route => route.fulfill({json:oldProgress}));
      const cards = page.locator('#feedCardList .news-card');
      if (change === '关闭推荐') {
        await request.put('/api/settings', {data:{recommendations:{enabled:false}}});
        const counts = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/news' && url.searchParams.get('recommended') === '1' && url.searchParams.has('count_only');
        });
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.clock.runFor(300);
        await counts;
        await expect(chip).toBeHidden();
        await expect(page.locator('[data-category="all"]')).toHaveAttribute('aria-pressed','true');
        const all = await (await request.get('/api/news?read_filter=unread')).json();
        await expect(cards.first()).toHaveAttribute('data-id', all.items[0].id);
      } else {
        await request.put('/api/recommendations/pinned', {data:{edit_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, interests:['新版固定关注'],exclusions:[]}});
        await request.post('/__test/recommendation-results', {data:{ids:['ui-064']}});
        await page.locator('#loadMoreBtn').press('Enter');
        await expect(cards).toHaveCount(1);
        await expect(cards).toHaveAttribute('data-id','ui-064');
        await expect(chip).toHaveText('推荐 (1)');
      }
    } finally {
      await request.post('/__test/reset-reading');
      await request.put('/api/settings', {data:{recommendations:{enabled:false},recommendation_pinned_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, recommendation_pinned:{interests:[],exclusions:[]}}});
    }
  });
}
