import { openSettingsItem, openSettings } from './helpers.js';
import { test, expect } from '@playwright/test';
import { buildArticleDetailScript } from '../../collection/adapters/ars-home/article.js';

test.beforeEach(async ({request}) => { await request.post('/__test/reset-collection'); });
test.afterEach(async ({request}) => { await request.post('/__test/reset-collection'); });

test('Ars article topic tags retain body paragraphs and embedded video stays excluded', async ({page}) => {
  const opening = 'A report about video platforms describes how the researchers collected their findings.';
  const closing = 'The researchers published a second analysis with their observations and the limits of the study. Readers can consult the underlying evidence for each conclusion.';
  await page.setContent(`
    <main id="main"><article class="h-entry tag-social-media tag-self-harm-video">
      <h1>Research findings</h1>
      <div class="post-content">
        <p>${opening}</p>
        <div class="video-player"><p>Watch another clip</p></div>
        <aside><p>More from this site</p></aside>
        <p>${closing}</p>
      </div>
    </article></main>`);
  const result = await page.evaluate(buildArticleDetailScript());
  expect(result.body.bodyText).toBe([opening, closing].join('\n\n'));
});

async function start(page) {
  await page.goto('/');
  await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
  await expect(page.locator('#pipelineStatus')).not.toContainText('正在连接');
}

test('idle counts reuse the source catalog and a new batch refreshes it', async ({page, request}) => {
  await page.clock.install();
  const catalogs = [];
  await page.route('**/api/sources?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    catalogs.push([params.has('include_catalog'), params.has('source_groups')]);
    const data = await (await route.fetch()).json();
    if (data.groups) data.groups = [];
    await route.fulfill({json:data});
  });
  await start(page);
  await expect(page.locator('[data-source="all"] .nav-badge')).toBeVisible();
  expect(catalogs.at(-1)).toEqual([true, true]);
  const sync = page.waitForResponse(resp => new URL(resp.url()).pathname === '/api/sources');
  await page.clock.fastForward(30000);
  await sync;
  expect(catalogs.at(-1)).toEqual([false, false]);
  await request.post('/__test/new-news');
  const refresh = page.waitForResponse(resp => new URL(resp.url()).searchParams.get('source_groups') === '1');
  await page.evaluate(() => document.dispatchEvent(new Event('collection:changed')));
  await refresh;
  expect(catalogs.at(-1)).toEqual([true, true]);
});

test('unchanged ingestion skips the feed count and an outstanding arrival follows the current filter', async ({page,request}) => {
  const counts = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/news' && url.searchParams.has('after_batch')) counts.push(url);
  });
  async function poll() {
    const status = page.waitForResponse(resp => new URL(resp.url()).pathname === '/api/collection');
    await page.evaluate(() => document.dispatchEvent(new Event('collection:changed')));
    await (await status).finished();
  }
  await start(page);
  await poll();
  await poll();
  await expect(page.locator('#newNewsNotice')).toBeHidden();
  expect(counts).toHaveLength(0);
  await request.post('/__test/new-news');
  await poll();
  await expect(page.locator('#newNewsCount')).toHaveText('有 1 条新新闻');
  await expect(page.locator('#newNewsNotice')).toBeVisible();
  const first = counts.length;
  await request.patch('/api/news/ui-late-arrival/state', {data:{read:true}});
  await poll();
  await expect(page.locator('#newNewsNotice')).toBeHidden();
  expect(counts.length).toBeGreaterThan(first);
});

test('collection only queues work and arrivals preserve rows, scroll and pagination', async ({page,request}) => {
  const errors=[]; page.on('pageerror', error => errors.push(error.message));
  await start(page);
  await page.evaluate(() => {window.firstCard=document.querySelector('#feedCardList .news-card');});
  await openSettings(page);
  await openSettingsItem(page, 'pipeline');
  await page.locator('#settingsCollectBtn').click();
  await expect(page.locator('#settingsCollectBtn')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('#pipelineStatus')).toContainText('正在采集', {timeout:12000});
  await request.post('/__test/new-news',{data:{published_at:'2026-10-01 01:00:00'}});
  await expect(page.locator('#newNewsNotice')).toBeVisible({timeout:12000});
  await expect(page.locator('#newNewsCount')).toHaveText('有 1 条新新闻');
  expect(await page.evaluate(() => window.firstCard === document.querySelector('#feedCardList .news-card'))).toBe(true);
  expect(await page.locator('#feedCardList').evaluate(node=>node.scrollTop)).toBe(0);
  await expect(page.locator('[data-id="ui-late-arrival"]')).toHaveCount(0);
  for(let i=0;i<3;i++) {
    await page.locator('#feedCardList').evaluate(node=>{node.scrollTop=node.scrollHeight;});
    await page.waitForTimeout(400);
  }
  await expect(page.locator('[data-id="ui-late-arrival"]')).toHaveCount(0);
  await page.locator('#viewNewNewsBtn').click();
  await expect(page.locator('#feedCardList .news-card').first()).toHaveAttribute('data-id','ui-late-arrival');
  expect(errors).toEqual([]);
});

test('five second end timer cannot mark a news item published during countdown', async ({page,request}) => {
  await start(page);
  for(let i=0;i<3;i++) {
    await page.locator('#feedCardList').evaluate(node=>{node.scrollTop=node.scrollHeight;});
    await page.waitForTimeout(400);
  }
  await expect(page.locator('.feed-end')).toBeInViewport();
  await request.post('/__test/new-news');
  await expect.poll(async()=> (await (await request.get('/api/news/ui-064/detail')).json()).read_at, {timeout:10000}).toBeTruthy();
  const late = await (await request.get('/api/news/ui-late-arrival/detail')).json();
  expect(late.read_at).toBeNull();
  await expect(page.locator('#newNewsNotice')).toBeVisible();
});

test('bulk confirmation preserves its original set when news arrives', async ({page,request}) => {
  await start(page);
  await page.locator('#markAllReadBtn').click();
  await expect(page.locator('#appConfirmDialog')).toBeVisible();
  await request.post('/__test/new-news');
  await page.locator('#appConfirmDialog').getByRole('button',{name:'全部标为已读',exact:true}).click();
  await expect.poll(async()=> (await (await request.get('/api/news?read_filter=unread&count_only=1')).json()).total).toBe(1);
  expect((await (await request.get('/api/news/ui-late-arrival/detail')).json()).read_at).toBeNull();
});

test('translation retry stays visible until publication and never requests acquisition', async ({page}) => {
  let counts={pending:0,running:0,failed:2,done:0}, acquisitions=0;
  async function refreshCounts(nextCounts) {
    counts = nextCounts;
    const refreshed = page.waitForResponse(async response => {
      if (new URL(response.url()).pathname !== '/api/collection' || response.request().method() !== 'GET') return false;
      const reported = (await response.json()).counts;
      return Object.entries(nextCounts).every(([key, value]) => reported[key] === value);
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
  }
  await page.route('**/api/collection',async route=>{
    if(route.request().method()==='POST') acquisitions++;
    const response=await route.fetch(), data=await response.json();
    await route.fulfill({json:{...data,counts}});
  });
  await page.route('**/api/collection/retry-translation',route=>{
    counts={pending:2,running:0,failed:0,done:0};
    return route.fulfill({status:202,json:{ok:true,retried:2}});
  });
  await start(page);
  await expect(page.locator('#collectionTranslationText')).toContainText('2 条新闻已隔离');
  await page.locator('#retryCollectionTranslationBtn').click();
  await expect(page.locator('#collectionTranslationNotice')).toBeVisible();
  await expect(page.locator('#collectionTranslationText')).toContainText('2 条新闻正在翻译');
  await refreshCounts({pending:0,running:0,failed:0,ready:2,done:0});
  await expect(page.locator('#collectionTranslationNotice')).toBeVisible();
  await expect(page.locator('#collectionTranslationText')).toContainText('2 条新闻已完成翻译');
  await expect(page.locator('#retryCollectionTranslationBtn')).toBeHidden();
  await refreshCounts({pending:0,running:0,failed:0,retry_wait:1,done:1});
  await expect(page.locator('#collectionTranslationText')).toContainText('1 条新闻等待自动重试');
  await expect(page.locator('#retryCollectionTranslationBtn')).toBeHidden();
  await refreshCounts({pending:0,running:0,failed:0,done:2});
  await expect(page.locator('#collectionTranslationNotice')).toBeHidden();
  expect(acquisitions).toBe(0);
});

test('collection schedule validates and saves without changing report time',async({page,request})=>{
  const original=await (await request.get('/api/settings')).json();
  try {
    await start(page);
    await openSettings(page);
    await openSettingsItem(page, 'pipeline');
    await page.locator('[name="collection.daily"]').fill('24:00');
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#toast')).toContainText('HH:MM');
    await page.locator('[name="collection.daily"]').fill('19:00、07:00、07:00');
    await page.locator('[name="collection.translation_concurrency"]').fill('33');
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsStatus')).toContainText('1–32');
    await page.locator('[name="collection.translation_concurrency"]').fill('3');
    await page.locator('[name="collection.enabled"]').uncheck();
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsSaveBtn')).toBeHidden();
    const saved=await (await request.get('/api/settings')).json();
    expect(saved.collection.daily).toEqual(['07:00','19:00']);
    expect(saved.collection.enabled).toBe(false);
    expect(saved.collection.translation_concurrency).toBe(3);
    expect(saved.report_schedule).toEqual(original.report_schedule);
  } finally {
    await request.put('/api/settings',{data:{llm:original.llm,collection:original.collection}});
  }
});

for (const width of [1440,390]) for(const theme of ['light','dark','system','eink']) {
  test.describe(`appearance ${width} ${theme}`, () => {
  test.use({hasTouch:width === 390});
  test(`collection settings and translation notice ${width} ${theme}`, async ({page}) => {
    await page.setViewportSize({width,height:850});
    await page.route('**/api/collection', async route => {
      if(route.request().method()!=='GET') return route.continue();
      const result=await route.fetch(), data=await result.json();
      data.counts.failed=2;
      await route.fulfill({json:data});
    });
    await start(page);
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    await expect(page.locator('#collectionTranslationNotice')).toContainText('2 条新闻');
    await page.screenshot({path:`.ui-artifacts/collection-notice-${width}-${theme}.png`});
    await openSettings(page);
    await openSettingsItem(page, 'pipeline');
    await expect(page.locator('[name="collection.daily"]')).toHaveValue('00:01、04:00、08:00、12:00、18:00、21:00');
    await expect(page.getByText('采集来源', {exact:true})).toHaveCount(0);
    await expect(page.locator('[data-workspace="collection"] #xAccountSettings .section-card-title').getByText('X 账号订阅', {exact:true})).toBeVisible();
    await expect(page.locator('[name="collection.translation_concurrency"]')).toHaveValue('4');
    await page.locator('[name="collection.translation_concurrency"]').fill('6');
    await page.locator('[name="collection.daily"]').fill('07:00、19:00');
    await expect(page.locator('#settingsSaveBtn')).toBeVisible();
    await page.screenshot({path:`.ui-artifacts/collection-${width}-${theme}.png`});
    expect(await page.locator('.settings-main').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  });
  });
}
