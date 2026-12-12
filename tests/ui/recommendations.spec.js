import { test, expect } from '@playwright/test';
import { answerConfirm, openNavigation, openSettings, openSettingsItem } from './helpers.js';

const pinned = {interests:['模型发布'], exclusions:['融资']};
const empty = {interests:[], exclusions:[]};
const chip = '[data-category="recommended"]';

async function configure(request, enabled, rules) {
  const result = await request.put('/api/settings', {data:{recommendations:{enabled}, recommendation_pinned_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, recommendation_pinned:rules}});
  expect(result.ok()).toBe(true);
}

async function resetRecommendations(request) {
  await request.post('/__test/reset-reading', {data:{reset_recommendations:true}});
  await configure(request, false, empty);
}

test.beforeEach(async ({page,request}) => {
  await resetRecommendations(request);
  await page.clock.install();
});

test.afterEach(async ({request}) => resetRecommendations(request));

for (const width of [1440, 921, 920, 390, 320]) {
  test(`recommendation navigation and category styles at ${width}px`, async ({browser,request}) => {
    const context = await browser.newContext({baseURL:'http://127.0.0.1:'+(process.env.UI_TEST_PORT || '8765'), viewport:{width,height:880},hasTouch:width<=920});
    try {
      const page = await context.newPage();
      await page.clock.install();
      await configure(request, true, pinned);
      await request.post('/__test/recommendation-results');
      await page.goto('/');
      const row = page.locator('#newsCategoryFilters');
      const button = row.locator(chip);
      await expect(button).toBeVisible();
      await expect(row.getByRole('button').nth(1)).toHaveText('推荐');
      await expect(row.getByRole('button').nth(2)).toHaveText('中国');
      await expect(button).toHaveClass(/has-news/);
      for (const [theme,scheme] of [['light','light'],['dark','dark'],['system','light'],['system','dark'],['eink','light']]) {
        await page.emulateMedia({colorScheme:scheme});
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; },theme);
        for (const size of ['small','standard','large','extra-large']) {
          await page.evaluate(size => { document.documentElement.dataset.fontSize = size; },size);
          const reference = row.locator('[data-category="china"]');
          const styles = await reference.evaluate(el => [getComputedStyle(el).borderTopColor,getComputedStyle(el).fontSize,el.clientHeight]);
          expect(await button.evaluate(el => [getComputedStyle(el).borderTopColor,getComputedStyle(el).fontSize,el.clientHeight])).toEqual(styles);
        }
      }
      if (width<=920) await button.tap(); else await button.click();
      await expect(button).toHaveText('推荐 (45)');
      await expect(page.locator('#feedCardList .news-card')).toHaveCount(30);
      await expect(page.locator('#feedCardList .news-card').getByText('推荐',{exact:true})).toHaveCount(0);
      await page.locator('#feedColFeed [data-filter="all"]').click();
      await expect(button).toBeHidden();
      const all = row.locator('[data-category="all"]');
      await expect(all).toHaveAttribute('aria-pressed','true');
      await all.focus();
      await page.keyboard.press('ArrowRight');
      await expect(row.locator('[data-category="china"]')).toBeFocused();
      await page.keyboard.press('End');
      await expect(row.locator('[data-category="other"]')).toBeFocused();
      await page.keyboard.press('Home');
      await expect(all).toBeFocused();
      await page.locator('#feedColFeed [data-filter="unread"]').click();
      await button.click();
      await openNavigation(page);
      await page.locator('#navFavoritesBtn').click();
      await expect(button).toBeHidden();
      await openNavigation(page);
      await page.locator('#navFeedBtn').click();
      await expect(all).toHaveAttribute('aria-pressed','true');
    } finally { await context.close(); }
  });
}

for (const width of [1440, 390]) test(`editing fixed interests, cancellation, empty-state link and disabling recommendations at ${width}px`,async ({page,request}) => {
  await page.setViewportSize({width,height:880});
  await page.goto('/');
  await expect(page.locator(chip)).toBeHidden();
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const toggle = page.locator('[name="recommendations.enabled"]');
  const interests = page.locator('[name="recommendation_pinned.interests"]');
  const exclusions = page.locator('[name="recommendation_pinned.exclusions"]');
  const returnToFeed = page.locator(width <= 920 ? '#mobNavFeed' : '#closeSettingsBtn');
  await toggle.check();
  await interests.fill('临时关注');
  await exclusions.fill('临时排除');
  await page.locator('#settingsResetBtn').click();
  await expect(toggle).not.toBeChecked();
  await expect(interests).toHaveValue('');
  await toggle.check();
  await page.locator('#settingsSaveBtn').click();
  await expect(page.locator('#settingsDraftStatus')).toBeEmpty();
  await returnToFeed.click();
  await page.locator(chip).click();
  await page.locator('#openRecommendationSettings').click();
  await expect(page.locator('#settingsCategory-recommendations')).toHaveAttribute('aria-current','true');
  await interests.fill('模型发布\n核电');
  await exclusions.fill('融资');
  await page.locator('#settingsSaveBtn').click();
  await expect(page.locator('#settingsDraftStatus')).toBeEmpty();
  expect((await (await request.get('/api/recommendations/pinned')).json()).pinned).toEqual({interests:['模型发布','核电'],exclusions:['融资']});
  await expect(page.locator('[data-recommendation-count="pending"]')).toHaveText('65');
  await toggle.uncheck();
  await page.locator('#settingsSaveBtn').click();
  await expect(page.locator('#settingsDraftStatus')).toBeEmpty();
  await returnToFeed.click();
  await expect(page.locator(chip)).toBeHidden();
  await expect(page.locator('[data-category="all"]')).toHaveAttribute('aria-pressed','true');
});

for (const width of [1440, 390]) test(`a paused recommendation queue can be retried with inline errors and one pending request at ${width}px`,async ({page,request}) => {
  await page.setViewportSize({width,height:880});
  await configure(request,true,pinned);
  let attempts = 0, error = 'http_401', release;
  const gate = new Promise(resolve => { release = resolve; });
  const errors = [];
  page.on('pageerror',failure => errors.push(failure.message));
  await page.route('**/api/recommendations/progress',route => route.fulfill({
    json:{ok:true,pending:1,running:0,done:0,failed:0,blocked_error:error},
  }));
  await page.route('**/api/recommendations/retry',async route => {
    attempts += 1;
    if (attempts === 1) {
      await gate;
      return route.fulfill({status:503,json:{ok:false,error:'insufficient_quota'}});
    }
    error = null;
    return route.fulfill({json:{ok:true,retried:1}});
  });
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const message = page.locator('#recommendationQueueError');
  const button = page.getByRole('button',{name:'恢复推荐评估'});
  await expect(message).toContainText('判断服务已暂停');
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute('aria-busy','true');
  await button.dispatchEvent('click');
  await expect.poll(() => attempts).toBe(1);
  release();
  await expect(message).toContainText('额度');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(message).toBeHidden();
  await expect(page.locator('#recommendationRetryBtn')).toBeHidden();
  expect(attempts).toBe(2);
  expect(errors).toEqual([]);
});

test('scroll acknowledgements roll back and bulk confirmation freezes just recommended unread items',async ({page,request}) => {
  await configure(request, true, pinned);
  await request.post('/__test/recommendation-results');
  await page.goto('/');
  await page.locator(chip).click();
  await expect(page.locator(chip)).toHaveText('推荐 (45)');
  let release, receive;
  const gate = new Promise(resolve => { release = resolve; });
  const submitted = new Promise(resolve => { receive = resolve; });
  await page.route('**/api/news/mark-read-by-ids',async route => {
    receive(route.request().postDataJSON());
    await gate;
    await route.fulfill({status:503,json:{ok:false,error:'test_failure'}});
  });
  await page.clock.runFor(50);
  await page.locator('#feedCardList').evaluate(el=>{el.scrollTop=380;el.dispatchEvent(new Event('scroll'));});
  await page.clock.runFor(50);
  const {source,item_ids:ids} = await submitted;
  expect(source).toBe('feed_scroll');
  expect(ids.length).toBeGreaterThan(0);
  await expect(page.locator(chip)).toHaveText(`推荐 (${45-ids.length})`);
  release();
  await expect(page.locator(chip)).toHaveText('推荐 (45)');
  await page.unroute('**/api/news/mark-read-by-ids');
  const preview = page.waitForRequest(req => req.url().endsWith('/api/news/mark-all-read') && req.postDataJSON()?.preview);
  await page.locator('#markAllReadBtn').click();
  expect((await preview).postDataJSON().recommended).toBe('1');
  const confirm = page.waitForRequest(req => req.url().endsWith('/api/news/mark-all-read') && req.postDataJSON()?.preview_id);
  expect(await answerConfirm(page)).toContain('45 条推荐未读新闻');
  expect((await confirm).postDataJSON().recommended).toBe('1');
  await expect(page.locator(chip)).toHaveText('推荐 (0)');
  await expect(page.locator('#feedColFeed [data-filter="unread"]')).toHaveText('未读 (20)');
});

test('a background recommendation can be opened and the five-second tail saves feed_scroll',async ({page,request}) => {
  await configure(request, true, pinned);
  await request.post('/__test/recommendation-results', {data:{ids:['ui-064']}});
  await page.goto('/');
  await page.locator(chip).click();
  await expect(page.locator(chip)).toHaveText('推荐 (1)');
  await request.post('/__test/recommendation-results', {data:{ids:['ui-001']}});
  const progress = page.waitForResponse(response => response.url().endsWith('/api/news/classification'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await progress;
  await page.clock.runFor(500);
  await expect(page.locator('#newNewsCount')).toHaveText('有 1 条新推荐');
  await page.locator('#viewNewNewsBtn').click();
  await expect(page.locator('#feedCardList .news-card')).toHaveCount(2);
  const write = page.waitForRequest(req => req.url().endsWith('/api/news/mark-read-by-ids'));
  await page.clock.runFor(5100);
  const body = (await write).postDataJSON();
  expect(body.source).toBe('feed_scroll');
  expect(body.item_ids.sort()).toEqual(['ui-001','ui-064']);
});

test('scrolling in an ordinary category updates both counts and restores them on failure',async ({page,request}) => {
  await configure(request, true, pinned);
  const result = await request.get('/api/news?read_filter=unread&collection=feed&category=economy');
  const {items,total} = await result.json();
  await request.post('/__test/recommendation-results', {data:{ids:[items[0].id]}});
  await page.goto('/');
  const category = page.locator('[data-category="economy"]');
  await category.click();
  await expect(category).toHaveText(`经济与金融 (${total})`);
  await expect(page.locator('#feedCardList .news-card').first()).toHaveAttribute('data-id',items[0].id);
  await expect(page.locator(chip)).toHaveClass(/has-news/);
  let release, receive;
  const gate = new Promise(resolve => { release = resolve; });
  const submitted = new Promise(resolve => { receive = resolve; });
  await page.route('**/api/news/mark-read-by-ids',async route => {
    receive(route.request().postDataJSON().item_ids);
    await gate;
    await route.fulfill({status:503,json:{ok:false}});
  });
  await page.clock.runFor(100);
  await page.locator('#feedCardList').evaluate(el => {
    el.scrollTop = 380;
    el.dispatchEvent(new Event('scroll'));
  });
  await page.clock.runFor(100);
  const ids = await submitted;
  expect(ids).toContain(items[0].id);
  await expect(category).toHaveText(`经济与金融 (${total-ids.length})`);
  await expect(page.locator(chip)).not.toHaveClass(/has-news/);
  release();
  await expect(category).toHaveText(`经济与金融 (${total})`);
  await expect(page.locator(chip)).toHaveClass(/has-news/);
});

test('跳到页尾只把首尾经过的六条推荐记为滚动，其余二十二条保留补标来源', async ({page,request}) => {
  await page.setViewportSize({width:390,height:844});
  await configure(request,true,pinned);
  await request.post('/__test/recommendation-results',{data:{ids:Array.from({length:28},(_,i)=>'ui-'+String(i).padStart(3,'0'))}});
  const batches = [];
  page.on('request', req => { if (req.url().endsWith('/api/news/mark-read-by-ids')) batches.push(req.postDataJSON()); });
  await page.goto('/');
  await page.addStyleTag({content:'#feedCardList .news-card {height:26vh!important;min-height:26vh!important;flex-shrink:0}'});
  await page.locator(chip).click();
  const list = page.locator('#feedCardList');
  await expect(list.locator('.news-card')).toHaveCount(28);
  await page.clock.runFor(100);
  const visible = () => list.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    return Array.from(el.querySelectorAll('.news-card')).filter(card => {
      const rect = card.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    }).map(card=>card.dataset.id);
  });
  const seen = await visible();
  await list.evaluate(el=>{el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event('scroll'));});
  await page.clock.runFor(100);
  seen.push(...await visible());
  expect(seen).toHaveLength(6);
  await page.clock.runFor(5100);
  await expect.poll(()=>batches.flatMap(b=>b.item_ids).length).toBe(28);
  expect(batches.every(b=>b.surface==='recommended')).toBe(true);
  expect(batches.filter(b=>b.source==='feed_scroll').flatMap(b=>b.item_ids).sort()).toEqual(seen.sort());
  expect(batches.filter(b=>b.source==='feed_end').flatMap(b=>b.item_ids)).toHaveLength(22);
});

test('固定喜好同栏冲突保留输入，核对后才允许覆盖', async ({page,request})=>{
  await configure(request,true,pinned);
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const field=page.locator('[name="recommendation_pinned.interests"]');
  await expect(field).toHaveValue('模型发布');
  await configure(request,true,{...pinned,interests:['对端更新']});
  await field.fill('本机更新');
  await page.locator('#settingsSaveBtn').click();
  await expect(page.getByText('固定喜好已在另一端修改',{exact:true})).toBeVisible();
  await expect(field).toHaveValue('本机更新');
  await answerConfirm(page);
  const get=async ()=>(await (await request.get('/api/recommendations/pinned')).json()).pinned.interests;
  expect(await get()).toEqual(['对端更新']);
  await page.locator('#settingsSaveBtn').click();
  await expect.poll(get).toEqual(['本机更新']);
});
