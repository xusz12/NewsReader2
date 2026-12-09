import { openSettingsItem, expandProvider, openNavigation, openSettings } from './helpers.js';
import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
test.beforeEach(async ({ request }) => { await request.post('/__test/reset-reading'); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

test('bottom navigation stays limited to reading views while other workspaces use the drawer', async ({ page }) => {
  await page.goto('/');
  const bottom = page.locator('#mobileBottomNav');
  await expect(bottom.locator('button > span')).toHaveText(['新闻流', '稍后再看', '收藏']);
  for (const [collection, title] of [['favorites', '收藏'], ['read_later', '稍后再看'], ['feed', '新闻流']]) {
    const loaded = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/news' && url.searchParams.get('collection') === collection;
    });
    await bottom.getByRole('button', { name: title }).click();
    await loaded;
    await expect(bottom.locator('[aria-current="page"]')).toHaveAttribute('data-collection', collection);
    await expect(page.locator(`#leftNavDrawer [data-collection="${collection}"]`)).toHaveAttribute('aria-current', 'page');
  }
  for (const collection of ['notes', 'summaries']) {
    await openNavigation(page);
    await page.locator(`#leftNavDrawer [data-collection="${collection}"]`).click();
    await expect(bottom.locator('[aria-current="page"]')).toHaveCount(0);
    await expect(page.locator('#leftNavDrawer')).toHaveJSProperty('inert', true);
  }
  await openSettings(page);
  await expect(page.locator('#feedColSettings')).toBeVisible();
  await expect(bottom.locator('button > span')).toHaveText(['新闻流', '稍后再看', '收藏']);
  await bottom.getByRole('button', { name: '收藏', exact: true }).click();
  await expect(page.locator('#feedColSettings')).toBeHidden();
  await expect(bottom.getByRole('button', { name: '收藏', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('平板旧内核按可用宽度切换导航、新闻列表和阅读器', async ({ page, request }) => {
  await request.post('/__test/reset-agent');
  await page.setViewportSize({ width: 600, height: 800 });
  await page.goto('/?theme=eink');
  const list = page.locator('#feedColFeed');
  const card = list.locator('.news-card').first();
  await expect(card).toBeVisible();
  await page.evaluate(() => {
    function applyLegacyCSS(group) {
      for (let i = group.cssRules.length - 1; i >= 0; i--) {
        const rule = group.cssRules[i];
        if (rule instanceof CSSMediaRule) applyLegacyCSS(rule);
        if (!(rule instanceof CSSStyleRule)) continue;
        if (rule.selectorText.includes(':has(')) {
          group.deleteRule(i);
          continue;
        }
        while (rule.cssRules?.length) rule.deleteRule(rule.cssRules.length - 1);
        if (rule.style.height.includes('dvh')) rule.style.removeProperty('height');
      }
    }
    applyLegacyCSS(document.querySelector('link[href*="/static/style.css"]').sheet);
  });
  const menu = page.locator('#openNavBtn');
  const nav = page.locator('#leftNavDrawer');
  const bottom = page.locator('#mobileBottomNav');
  const reader = page.locator('#detailPanelFeed');
  for (const [width, height] of [[600, 800], [1024, 768], [768, 1024]]) {
    await page.setViewportSize({ width, height });
    await expect(nav).toHaveJSProperty('inert', width <= 920);
    await expect(list).toHaveCSS('width', width <= 920 ? width + 'px' : '430px');
    const box = await list.boundingBox();
    const article = await card.boundingBox();
    expect(box.x).toBe(width <= 920 ? 0 : 52);
    expect(article.x + article.width).toBeLessThanOrEqual(box.x + box.width);
    if (width <= 920) {
      await expect(menu).toBeVisible();
      await expect.poll(() => nav.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
      await expect(reader).toBeHidden();
      await expect(page.locator('#agentNotificationsBtn')).toBeHidden();
      const bar = await bottom.boundingBox();
      expect(box.y + box.height).toBe(bar.y);
      expect(bar.y + bar.height).toBe(height);
    } else {
      await expect(menu).toBeHidden();
      await expect(nav).toHaveCSS('width', '52px');
      await expect(bottom).toBeHidden();
      await expect(page.locator('#agentNotificationsBtn')).toBeVisible();
      const detail = await reader.boundingBox();
      expect(detail.x).toBe(box.x + box.width);
      expect(detail.x + detail.width).toBe(width);
    }
  }
  await menu.click();
  await expect(nav).toHaveJSProperty('inert', false);
  await nav.getByRole('button', { name: '关闭导航抽屉' }).click();
  const back = page.locator('#mobileReaderBackBtn');
  await card.locator('.news-card-title').click();
  await expect(reader).toBeVisible();
  await expect(reader).toHaveCSS('width', '768px');
  await back.click();
  await expect(back).toBeHidden();
  await expect(card).toBeVisible();
  await openSettings(page);
  await openSettingsItem(page, 'models');
  await expect(page.locator('#detailPanelSettings')).toBeVisible();
  await page.locator('#settingsCategoryBackBtn').click();
  await expect(page.locator('#settingsSearchInput')).toBeVisible();
});

test('mobile settings opens the searchable directory even after remembering a subpage', async ({ page }) => {
  const openDirectory = async () => {
    await openSettings(page);
    await expect(page.locator('#detailPanelSettings')).toBeHidden();
    await expect(page.locator('#feedColSettings')).toHaveJSProperty('inert', false);
    await expect(page.getByRole('searchbox', { name: '搜索全部设置' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeFocused();
  };
  await page.goto('/');
  await openDirectory();
  await openSettingsItem(page, 'models');
  await expect(page.locator('#modelSettings')).toBeVisible();
  await page.keyboard.press('Escape');
  await openDirectory();
  await expect(page.locator('#settingsCategory-models')).toHaveAttribute('aria-current', 'true');
  await page.reload();
  await openDirectory();
  await expect(page.locator('#settingsCategory-models')).toHaveAttribute('aria-current', 'true');
});

async function openReader(page) {
  await page.goto('/');
  await page.locator('#feedCardList .news-card-title').first().click();
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  await expect(page.locator('#detailPanelFeed')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
}

async function swipe(page, { x = 20, dx = 110, dy = 4, releaseDx = dx, cancel = false, multi = false, finish = true, replaceTarget = false, target = '#detailScrollArea' } = {}) {
  return page.evaluate(({ x, dx, dy, releaseDx, cancel, multi, finish, replaceTarget, target }) => {
    const element = document.querySelector(target);
    const touch = (clientX, clientY, identifier = 1) => ({ identifier, target: element, clientX, clientY });
    const dispatch = (type, touches, changedTouches) => {
      // WebKit does not expose a constructible Touch. Supply the same touch
      // payload on a synthetic event so gesture tests run in both engines.
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const start = touch(x, 220), end = touch(x + dx, 220 + dy);
    dispatch('touchstart', [start], [start]);
    if (replaceTarget) element.replaceWith(element.cloneNode(true));
    const consumed = dispatch('touchmove', multi ? [end, touch(x + 20, 230, 2)] : [end], [end]);
    if (finish) dispatch(cancel ? 'touchcancel' : 'touchend', [], [touch(x + releaseDx, 220 + dy)]);
    return consumed;
  }, { x, dx, dy, releaseDx, cancel, multi, finish, replaceTarget, target });
}

test('edge swipe returns to the news list without resetting its scroll position', async ({ page }) => {
  await page.goto('/');
  const list = page.locator('#feedCardList');
  await list.locator('.news-card').first().waitFor();
  await list.evaluate(node => { node.scrollTop = 80; });
  const scroll = await list.evaluate(node => node.scrollTop);
  await list.locator('.news-card-title').nth(1).click();
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  expect(await swipe(page)).toBe(true);
  await expect(page.locator('#detailPanelFeed')).toBeHidden();
  await expect(list).toBeVisible();
  expect(await list.evaluate(node => node.scrollTop)).toBe(scroll);
  await expect(page.locator('#mobileReaderBackBtn')).toBeHidden();
  await expect(page.locator('#openNavBtn')).toBeVisible();
});

test('左缘返回使用抬手位置处理快速滑动和折返', async ({page}) => {
  await openReader(page);
  await swipe(page, {dx:110, releaseDx:45});
  await expect(page.locator('#mobileReaderBackBtn')).toBeVisible();
  await swipe(page, {dx:45, releaseDx:110});
  await expect(page.locator('#mobileReaderBackBtn')).toBeHidden();
});

test('手机左缘按钮上斜起右划可返回，轻点和纵向滚动各自生效', async ({page, browserName}) => {
  test.skip(browserName !== 'chromium', '使用 Chromium 的原生触摸输入');
  await openReader(page);
  const session = await page.context().newCDPSession(page);
  const drag = async points => {
    for (const [index, [x, y]] of points.entries()) {
      await session.send('Input.dispatchTouchEvent', {type:index ? 'touchMove' : 'touchStart', touchPoints:[{x,y}]});
    }
    await session.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  };
  let retries = 0;
  await page.route('**/api/news/*/detail/retry', route => {
    retries++;
    return route.fulfill({json:{ok:true}});
  });
  const button = page.locator('#fetchArticleBtn');
  const box = await button.boundingBox();
  const x = box.x + 4, y = box.y + box.height / 2;
  expect(x).toBeLessThanOrEqual(40);
  await drag([[x,y], [x+18,y+19], [x+72,y+28], [x+127,y+30]]);
  await expect(page.locator('#mobileReaderBackBtn')).toBeHidden();
  expect(retries).toBe(0);
  await openReader(page);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/detail?view=reader')),
    button.tap({position:{x:4, y:box.height / 2}}),
  ]);
  await expect.poll(() => retries).toBe(1);
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  await expect(button).toBeEnabled();
  const refreshed = await button.boundingBox(), left = refreshed.x + 4, middle = refreshed.y + refreshed.height / 2;
  const scroll = page.locator('#detailScrollArea');
  const before = await scroll.evaluate(node => node.scrollTop);
  await drag([[left,middle], [left+3,middle-25], [left+5,middle-65], [left+9,middle-120]]);
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(before);
  await expect(page.locator('#mobileReaderBackBtn')).toBeVisible();
});

test('手机助手左缘右划从设置回到对话，再收起并保留文章和草稿', async ({page}) => {
  await openReader(page);
  const reader = page.locator('#detailScrollArea');
  const scroll = await reader.evaluate(node => { node.scrollTop = 180; return node.scrollTop; });
  expect(scroll).toBeGreaterThan(0);
  const trigger = page.locator('#personalAssistantBtn'), input = page.locator('#personalAssistantInput');
  await trigger.click();
  await input.fill('第一行草稿\n第二行草稿');
  const chat = '#personalAssistantMessages';
  for (const gesture of [{x:70}, {dx:15,dy:100}, {dx:50}, {cancel:true}, {multi:true}, {target:'#personalAssistantInput'}]) {
    await swipe(page, {target:chat, ...gesture});
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  }
  await page.locator(chat).focus();
  const selected = await page.locator(`${chat} :is(.agent-bubble, .agent-empty-caption)`).first().evaluate(node => {
    getSelection().selectAllChildren(node);
    return getSelection().toString();
  });
  expect(selected).not.toBe('');
  expect(await swipe(page, {target:chat})).toBe(false);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.locator('#personalAssistantSettingsBtn').click();
  const name = page.locator('[data-personal-field="name"]');
  await name.fill('待保存的名字');
  expect(await swipe(page, {target:'[data-personal-field="name"]'})).toBe(false);
  const prefs = page.locator('#personalAssistantPreferences');
  expect(await swipe(page, {target:'#personalAssistantSettings .section-card-title span', replaceTarget:true, finish:false})).toBe(true);
  expect((await prefs.boundingBox()).x).toBeCloseTo(110, 0);
  await expect(input).toBeVisible();
  await expect(page.locator('#personalAssistantChat')).toHaveJSProperty('inert', true);
  await prefs.dispatchEvent('touchend');
  await expect(prefs).toBeHidden();
  await expect(page.locator('#personalAssistantSettingsBtn')).toBeFocused();
  await expect(input).toHaveValue('第一行草稿\n第二行草稿');
  await page.locator('#personalAssistantSettingsBtn').click();
  await expect(name).toHaveValue('待保存的名字');
  await page.locator('[data-personal-back]').click();
  expect(await swipe(page, {target:chat})).toBe(true);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).toBeFocused();
  await expect(page.locator('#feedView')).toHaveJSProperty('inert', false);
  await expect(page.locator('#detailPanelFeed')).toBeVisible();
  await expect(reader).toHaveJSProperty('scrollTop', scroll);
  await trigger.click();
  await expect(input).toHaveValue('第一行草稿\n第二行草稿');
});

test('中间单栏只接受从图标轨右侧开始的边缘返回', async ({page}) => {
  await page.setViewportSize({width:1024,height:768});
  await page.goto('/');
  await page.locator('#feedCardList .news-card-title').first().click();
  await page.locator('#personalAssistantBtn').click();
  await expect(page.locator('#mobileReaderBackBtn')).toBeVisible();
  const detail = await page.locator('#detailPanelFeed').boundingBox();
  expect(detail.x).toBe(52);
  const assistant = await page.locator('#personalAssistantPanel').boundingBox();
  expect(await swipe(page,{x:assistant.x + 16,target:'#personalAssistantMessages'})).toBe(false);
  expect(await swipe(page,{x:20})).toBe(false);
  expect(await swipe(page,{x:detail.x + 16})).toBe(true);
  await expect(page.locator('#feedColFeed')).toHaveJSProperty('inert',false);
  await expect(page.locator('#personalAssistantPanel')).toBeVisible();
  await page.locator('#leftNavSettingsBtn').click();
  await openSettingsItem(page,'pipeline');
  expect((await page.locator('#detailPanelSettings').boundingBox()).x).toBe(52);
  expect(await swipe(page,{x:68,target:'#detailPanelSettings .settings-main'})).toBe(true);
  await expect(page.locator('#settingsSearchInput')).toBeVisible();
});

test('short, non-edge, vertical, canceled and multi-touch gestures keep the reader open', async ({ page }) => {
  await openReader(page);
  for (const gesture of [{ dx: 50 }, { x: 60 }, { dx: 12, dy: 100 }, { cancel: true }, { multi: true }]) {
    const consumed = await swipe(page, gesture);
    if (gesture.x || gesture.dy || gesture.multi) expect(consumed).toBe(false);
    await expect(page.locator('#articleBodyContent')).toBeVisible();
    await expect(page.locator('#detailPanelFeed')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    await expect(page.locator('#agentDock')).toHaveCSS('transform', 'none');
  }
});

test('selected text and an open Agent do not trigger swipe navigation', async ({ page }) => {
  await page.route('**/api/news/*/agent/session', route => route.fulfill({ json: {
    ok: true, context_available: true, session: { id: 'mobile-test', runtime: 'codex', model: 'test-model' }, messages: [], jobs: [],
  } }));
  await openReader(page);
  await page.locator('#articleBodyContent p').first().evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  expect(await swipe(page)).toBe(false);
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#agentPromptInput')).toBeEnabled();
  await page.locator('#agentPromptInput').fill('保留输入草稿');
  expect(await swipe(page, { target: '#agentPromptInput' })).toBe(false);
  expect(await swipe(page)).toBe(false);
  await expect(page.locator('#agentPromptInput')).toHaveValue('保留输入草稿');
  await expect(page.locator('#articleBodyContent')).toBeVisible();
});

test('idea detail supports edge return while editing gestures preserve the draft', async ({ page }) => {
  await page.goto('/');
  await openNavigation(page);
  await page.locator('#navNotesBtn').click();
  await page.locator('#newIdeaBtn').click();
  await page.locator('#ideaNote').fill('返回后保留想法草稿');
  expect(await swipe(page, { target: '#ideaNote' })).toBe(false);
  await expect(page.locator('#mobileReaderBackBtn')).toHaveAccessibleName('返回想法列表');
  expect(await swipe(page, { target: '#ideaDetailBody .standalone-meta' })).toBe(true);
  await expect(page.locator('#detailPanelIdeas')).toBeHidden();
  await expect(page.locator('#ideasCardList')).toBeVisible();
  await page.locator('#ideasCardList .news-card').filter({hasText:'返回后保留想法草稿'}).click();
  await expect(page.locator('#ideaNote')).toHaveText('返回后保留想法草稿');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
});

test('the underlying list does not auto-mark news read until the reader is closed', async ({ page, request }) => {
  await page.clock.install();
  await page.route('**/api/news?*', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, ...(data.items ? { items: data.items.slice(0, 1) } : {}), total: 1, has_more: false, next_cursor: null } });
  });
  await openReader(page);
  await page.clock.fastForward(6000);
  expect((await (await request.get('/api/news/ui-064/detail')).json()).read_at).toBeFalsy();
  await swipe(page);
  await page.clock.runFor(50);
  await page.clock.fastForward(6000);
  await expect.poll(async () => (await (await request.get('/api/news/ui-064/detail')).json()).read_at).toBeTruthy();
});

test('every settings subpage swipes back to its category and preserves the original reader', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 450 });
  await openReader(page);
  const title = await page.locator('#articleMainTitle').textContent();
  await openSettings(page);
  const list = page.locator('#settingsDirectory');
  for (const section of await page.locator('[data-settings-tab]').evaluateAll(nodes => nodes.map(node => node.dataset.settingsTab))) {
    const category = page.locator(`[data-settings-tab="${section}"]`);
    await openSettingsItem(page, section);
    await expect(page.locator('#settingsContent > [data-workspace]:visible')).toHaveCount(1);
    await expect.poll(() => page.locator('#detailPanelSettings').evaluate(node => node.contains(document.activeElement))).toBe(true);
    const scroll = await list.evaluate(node => node.scrollTop);
    await expect(page.locator('#feedColSettings')).toBeVisible();
    await expect(page.locator('#feedColSettings')).toHaveJSProperty('inert', true);
    expect(await swipe(page, { target: '.settings-main' })).toBe(true);
    await expect(page.locator('#detailPanelSettings')).toBeHidden();
    await expect(page.locator('#detailPanelSettings')).toHaveJSProperty('inert', true);
    await expect(page.locator('#feedColSettings')).toHaveJSProperty('inert', false);
    await expect(category).toBeFocused();
    await expect(category).toHaveAttribute('aria-current', 'true');
    expect(await list.evaluate(node => node.scrollTop)).toBe(scroll);
    await expect(page.locator('#feedView')).toHaveClass(/settings-active/);
    await expect(page.locator('#detailPanelFeed')).toBeHidden();
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('#detailPanelFeed')).toBeVisible();
  await expect(page.locator('#articleMainTitle')).toHaveText(title);
});

test('settings swipe preserves the draft while ignoring editing and canceled gestures', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  const categories = page.locator('[data-settings-page]');
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page,'deepseek');
  const input = page.locator('input[name="llm.translation.model"]');
  await input.fill('settings-swipe-draft');
  for (const gesture of [{ target: 'input[name="llm.translation.model"]' }, { dx: 50 }, { x: 60 }, { dx: 12, dy: 100 }, { cancel: true }, { multi: true }]) {
    const consumed = await swipe(page, { target: '.settings-main', ...gesture });
    if (gesture.target || gesture.x || gesture.dy || gesture.multi) expect(consumed).toBe(false);
    await expect(page.locator('#detailPanelSettings')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    await expect(input).toHaveValue('settings-swipe-draft');
  }
  await swipe(page, { target: '.settings-main' });
  await expect(page.locator('#detailPanelSettings')).toBeHidden();
  await expect(categories.filter({visible:true})).toHaveCount(4);
  await openSettingsItem(page, 'deepseek');
  await expect(input).toHaveValue('settings-swipe-draft');
  await expect(page.locator('#settingsStatus')).toHaveClass(/dirty-state/);
});

test.describe('original sliding transitions', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('entering every settings category keeps the workspace in place throughout the animation', async ({ page }) => {
    await page.setViewportSize({ width: 402, height: 874 });
    await page.goto('/');
    await openSettings(page);
    await expect(page.locator('#modelSettings')).toBeAttached();
    const panel = page.locator('#detailPanelSettings');
    for (const section of await page.locator('[data-settings-tab]').evaluateAll(nodes => nodes.map(node => node.dataset.settingsTab))) {
      await page.evaluate(() => {
        window.settingsFrames = [];
        window.samplingSettings = true;
        const containers = [document.querySelector('#feedView'), document.querySelector('.workspace-view'), document.querySelector('.app-root')];
        const sample = () => {
          window.settingsFrames.push(containers.map(node => node.scrollLeft));
          if (window.samplingSettings) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await openSettingsItem(page, section);
      await expect.poll(() => page.locator('#detailPanelSettings').evaluate(node => node.contains(document.activeElement))).toBe(true);
      await expect(panel).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
      const scrollOffsets = await page.evaluate(() => {
        window.samplingSettings = false;
        return window.settingsFrames.flat();
      });
      expect(scrollOffsets.length).toBeGreaterThan(0);
      expect(Math.max(...scrollOffsets.map(Math.abs))).toBe(0);
      const rect = await panel.boundingBox();
      expect(rect.x).toBe(0);
      expect(rect.width).toBe(402);
      await expect(page.locator('#settingsContent > [data-workspace]:visible')).toHaveCount(1);
      await page.locator('#settingsCategoryBackBtn').tap();
      await expect(panel).toBeHidden();
    }
  });

  test('settings subpage follows the finger over categories and rebounds or exits in 200ms', async ({ page }) => {
    await page.goto('/');
    await openSettings(page);
    await openSettingsItem(page, 'deepseek');
    const panel = page.locator('#detailPanelSettings');
    await expect(panel).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    for (const dx of [50, 110]) {
      await swipe(page, { target: '.settings-main', dx, finish: false });
      expect((await panel.boundingBox()).x).toBeCloseTo(dx, 1);
      await expect(page.locator('#feedColSettings')).toBeVisible();
      await expect(page.locator('#feedColSettings')).toHaveJSProperty('inert', true);
      expect(await page.evaluate(() => !!document.elementFromPoint(10, 200)?.closest('#detailPanelSettings'))).toBe(false);
      await page.screenshot({ path: `.ui-artifacts/v007-settings-swipe-${dx}.png` });
      const middle = await panel.evaluate(node => {
        node.dispatchEvent(new Event('touchend', { bubbles: true }));
        const animation = node.getAnimations().find(item => item.transitionProperty === 'transform');
        if (!animation) throw new Error('Missing settings transform transition');
        animation.pause();
        animation.currentTime = 100;
        const result = { duration: animation.effect.getTiming().duration, x: node.getBoundingClientRect().x, visible: getComputedStyle(node).visibility };
        for (const item of node.getAnimations()) item.finish();
        return result;
      });
      expect(middle.duration).toBe(200);
      expect(middle.visible).toBe('visible');
      if (dx < 72) {
        expect(middle.x).toBeGreaterThan(0);
        expect(middle.x).toBeLessThan(dx);
        await expect(panel).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
      } else {
        expect(middle.x).toBeGreaterThan(dx);
        expect(middle.x).toBeLessThan(360);
        await expect(panel).toBeHidden();
        await expect(page.locator('#feedColSettings')).toHaveJSProperty('inert', false);
      }
    }
  });

  test('reader follows the finger over the list, then rebounds or exits in 200ms with its Agent', async ({ page }) => {
    await openReader(page);
    const panel = page.locator('#detailPanelFeed');
    const dock = page.locator('#agentDock');
    const before = await dock.boundingBox();
    await expect(page.locator('#feedColFeed')).toHaveJSProperty('inert', true);
    await expect(page.locator('#feedColFeed')).toBeVisible();
    for (const dx of [50, 110]) {
      await swipe(page, { dx, finish: false });
      const rect = await panel.boundingBox(), agent = await dock.boundingBox();
      expect(rect.x).toBeCloseTo(dx, 1);
      expect(agent.x - before.x).toBeCloseTo(dx, 1);
      expect(agent.y).toBeCloseTo(before.y, 1);
      expect(await page.evaluate(() => !!document.elementFromPoint(10, 200)?.closest('#detailPanelFeed'))).toBe(false);
      await page.screenshot({ path: `.ui-artifacts/v007-original-swipe-${dx}.png` });
      const middle = await panel.evaluate(node => {
        node.dispatchEvent(new Event('touchend', { bubbles: true }));
        const animation = node.getAnimations().find(item => item.transitionProperty === 'transform');
        if (!animation) throw new Error('Missing transform transition');
        animation.pause();
        animation.currentTime = 100;
        const result = {
          duration: animation.effect.getTiming().duration,
          x: node.getBoundingClientRect().x,
          visible: getComputedStyle(node).visibility,
          agentY: document.querySelector('#agentDock').getBoundingClientRect().y,
        };
        for (const item of node.getAnimations()) item.finish();
        return result;
      });
      expect(middle.duration).toBe(200);
      expect(middle.visible).toBe('visible');
      expect(middle.agentY).toBeCloseTo(before.y, 1);
      if (dx < 72) {
        expect(middle.x).toBeGreaterThan(0);
        expect(middle.x).toBeLessThan(dx);
        await expect(panel).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
      } else {
        expect(middle.x).toBeGreaterThan(dx);
        expect(middle.x).toBeLessThan(360);
        await expect(panel).toBeHidden();
        await expect(page.locator('#feedColFeed')).toHaveJSProperty('inert', false);
      }
    }
  });

  test('Agent input stays above the bottom tabs in portrait, landscape and a short viewport', async ({ page }) => {
    await page.route('**/api/news/*/agent/session', route => route.fulfill({ json: {
      ok: true, context_available: true, session: { id: 'mobile-test', runtime: 'codex', model: 'test-model' }, messages: [], jobs: [],
    } }));
    await openReader(page);
    await page.locator('#agentDockToggleBtn').click();
    await expect(page.locator('#agentPromptInput')).toBeEnabled();
    await page.locator('#agentPromptInput').fill('定位检查');
    for (const [width, height] of [[360, 800], [390, 844], [812, 375], [360, 450]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await page.locator('#agentDock').boundingBox()).height).toBeCloseTo(Math.min(height * 0.70, height - 52 - 56), 0);
      const rects = await page.locator('#agentPromptInput').evaluate(node => {
        const input = node.getBoundingClientRect();
        const dock = document.querySelector('#agentDock').getBoundingClientRect();
        const tabs = document.querySelector('.mobile-bottom-nav').getBoundingClientRect();
        const header = document.querySelector('.topbar').getBoundingClientRect();
        return { inputBottom: input.bottom, dockBottom: dock.bottom, dockTop: dock.top, tabsTop: tabs.top, headerBottom: header.bottom,
          reachable: document.elementFromPoint(input.x + input.width / 2, input.y + input.height / 2) === node };
      });
      expect(rects.inputBottom).toBeLessThanOrEqual(rects.tabsTop);
      expect(rects.dockBottom).toBeCloseTo(rects.tabsTop, 1);
      expect(rects.dockTop).toBeGreaterThanOrEqual(rects.headerBottom);
      expect(rects.reachable).toBe(true);
      await page.screenshot({ path: `.ui-artifacts/v007-original-agent-${width}-${height}.png` });
    }
  });
});
