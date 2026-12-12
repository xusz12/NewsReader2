import { test, expect } from '@playwright/test';
import { chooseTheme, openSettings } from './helpers.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.beforeEach(async ({ page, request }) => {
  await request.post('/__test/reset-reading');
  await page.route('**/api/news/*/agent/session', route => route.fulfill({ json: {
    ok: true, context_available: true, session: { id: 'mobile-agent', runtime: 'codex', model: 'test-model' }, messages: [], jobs: [],
  } }));
  await page.goto('/');
  await page.locator('[data-id="ui-064"]').click();
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#agentSendBtn')).toBeEnabled();
});

async function viewport(page, height, offsetTop = 0) {
  await page.evaluate(({ height, offsetTop }) => {
    Object.defineProperties(visualViewport, {
      height: { configurable: true, get: () => height },
      offsetTop: { configurable: true, get: () => offsetTop },
    });
    visualViewport.dispatchEvent(new Event('resize'));
    visualViewport.dispatchEvent(new Event('scroll'));
  }, { height, offsetTop });
}

async function expectUsable(page, top, bottom) {
  await expect(page.locator('#agentDock')).not.toHaveClass(/minimized/);
  await expect(page.locator('#agentDockToggleBtn')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#agentDock .agent-body')).toHaveJSProperty('inert', false);
  await expect.poll(() => page.locator('#agentDock').evaluate((node, { top, bottom }) => {
    const box = node.getBoundingClientRect();
    return box.top >= top && box.bottom <= bottom + 1;
  }, { top, bottom })).toBe(true);
  for (const selector of ['#agentPromptInput', '#agentModelTrigger', '#agentSendBtn']) {
    await expect.poll(() => page.locator(selector).evaluate((node, { top, bottom }) => {
      const box = node.getBoundingClientRect();
      return box.top >= top && box.bottom <= bottom + 1 &&
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }, { top, bottom })).toBe(true);
  }
  const input = await page.locator('#agentPromptInput').boundingBox();
  for (const selector of ['#agentModelTrigger', '#agentSendBtn']) {
    const button = await page.locator(selector).boundingBox();
    expect(Math.abs(button.y+button.height-input.y-input.height)).toBeLessThan(1);
  }
}

test('mobile starts at one line without opening the keyboard, grows and returns to one line', async ({ page, browserName }) => {
  const input = page.locator('#agentPromptInput');
  await expect(input).toHaveAttribute('rows', '1');
  await expect(input).not.toBeFocused();
  const line = (await input.boundingBox()).height;
  expect(line).toBeCloseTo(40, 0);
  expect((await page.locator('#agentSendBtn').boundingBox()).height).toBeCloseTo(line,0);
  await expect.poll(async () => (await page.locator('#agentDock').boundingBox()).height).toBeCloseTo(844 * .70, 0);
  await page.screenshot({ path: `.ui-artifacts/ios-agent-one-line-${browserName}.png` });
  await input.tap();
  await expect(input).toBeFocused();
  await input.fill('第一行'); await input.press('Enter'); await input.pressSequentially('第二行');
  await expect(input).toHaveValue('第一行\n第二行');
  await expect.poll(async () => (await input.boundingBox()).height).toBeGreaterThan(line);
  expect((await page.locator('#agentSendBtn').boundingBox()).height).toBe(40);
  expect((await page.locator('#agentSendBtn').boundingBox()).width).toBe(40);
  await expectUsable(page, 50, 788);
  await input.fill('');
  await expect.poll(async () => (await input.boundingBox()).height).toBeCloseTo(line, 0);
});

test('keyboard resizing, panning and focus scrolling keep the draft and send button visible', async ({ page }) => {
  const input = page.locator('#agentPromptInput');
  await input.tap();
  const draft = '键盘打开时能看到当前输入\n'.repeat(20);
  await input.fill(draft);
  for (const [height, offset] of [[410, 0], [320, 120], [410, 20]]) {
    await viewport(page, height, offset);
    await expectUsable(page, Math.max(50, offset + 8), height + offset);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
  }
  // Mobile browsers can scroll overflow:hidden ancestors while revealing focus.
  // Provide scrollable overflow so this exercises a real scroll offset.
  await page.evaluate(() => {
    const reader = document.querySelector('#detailPanelFeed');
    const overflow = document.createElement('div');
    overflow.id = 'focus-scroll-fixture';
    overflow.style.cssText = 'position:absolute;top:1200px;width:1px;height:1px;pointer-events:none';
    reader.append(overflow);
    reader.scrollTop = 100;
  });
  await expect(page.locator('#detailPanelFeed')).toHaveJSProperty('scrollTop', 100);
  await expectUsable(page, 50, 430);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await page.evaluate(() => { document.querySelector('#focus-scroll-fixture').remove(); document.querySelector('#detailPanelFeed').scrollTop = 0; });
  await viewport(page, 844);
  await expectUsable(page, 50, 788);
  await expect(input).toHaveValue(draft);
});

test('a resized layout viewport keeps the panel open and input reachable', async ({ page }) => {
  await page.locator('#agentPromptInput').tap();
  const draft = '保留草稿与焦点\n'.repeat(20);
  await page.locator('#agentPromptInput').fill(draft);
  for (const height of [450, 375, 844]) {
    await page.setViewportSize({ width: 390, height });
    await expectUsable(page, 50, height - 56);
    await expect(page.locator('#agentPromptInput')).toBeFocused();
    await expect(page.locator('#agentPromptInput')).toHaveValue(draft);
  }
});

test('the handle is removed and the existing collapse button preserves drafts', async ({ page }) => {
  const dock = page.locator('#agentDock'), input = page.locator('#agentPromptInput');
  await expect(page.locator('.mobile-sheet-handle-bar, .mobile-sheet-handle')).toHaveCount(0);
  await input.fill('收起再展开仍保留的问题');
  await page.locator('#agentDockToggleBtn').tap();
  await expect(dock).toHaveClass(/minimized/);
  await expect(input).not.toBeFocused();
  await expect(page.locator('#detailPanelFeed > #agentDock')).toHaveCount(1);
  await page.locator('#agentDockToggleBtn').tap();
  await expect(input).toHaveValue('收起再展开仍保留的问题');
  await expectUsable(page, 50, 788);
  await page.locator('#agentDockToggleBtn').focus();
  await page.keyboard.press('Enter');
  await expect(dock).toHaveClass(/minimized/);
  await expect(page.locator('#agentDockToggleBtn')).toBeFocused();
});

test('the mobile overlay follows reader/settings navigation and desktop resizing', async ({ page }) => {
  const input = page.locator('#agentPromptInput');
  await input.fill('切换页面不丢草稿');
  await expect(page.locator('body > #agentDock')).toHaveCount(1);
  await page.locator('#mobileReaderBackBtn').tap();
  await expect(page.locator('#agentDock')).toHaveClass(/minimized/);
  await expect(page.locator('#feedView')).toHaveClass(/mobile-reader-active/);
  await page.locator('#mobileReaderBackBtn').tap();
  await expect(page.locator('#agentDock')).toBeHidden();
  await expect(page.locator('#detailPanelFeed > #agentDock')).toHaveCount(1);
  await page.locator('[data-id="ui-064"]').click();
  await page.locator('#agentDockToggleBtn').tap();
  await expect(page.locator('body > #agentDock')).toHaveCount(1);
  await expect(input).toHaveValue('切换页面不丢草稿');
  await page.locator('#agentDockToggleBtn').tap();
  await openSettings(page);
  await expect(page.locator('#agentDock')).toBeHidden();
  await expect(page.locator('#detailPanelFeed > #agentDock')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.locator('#agentDockToggleBtn').tap();
  await expect(page.locator('body > #agentDock')).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('#detailPanelFeed > #agentDock')).toHaveCount(1);
  await expect(input).toHaveAttribute('rows', '1');
  const dock = page.locator('#agentDock');
  const compact = await dock.boundingBox();
  await dock.getByRole('button', {name:'扩大窗口'}).click();
  expect((await dock.boundingBox()).width).toBeGreaterThan(compact.width);
  await dock.getByRole('button', {name:'还原窗口'}).click();
  expect(await dock.boundingBox()).toEqual(compact);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('body > #agentDock')).toHaveCount(1);
  await expect(input).toHaveValue('切换页面不丢草稿');
  await expectUsable(page, 50, 788);
});

test('keyboard layout changes never animate in any theme', async ({ page }) => {
  const dock = page.locator('#agentDock');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const theme of ['light', 'dark', 'eink']) {
    await page.locator('#agentDockToggleBtn').tap();
    await chooseTheme(page, theme);
    await page.locator('#agentDockToggleBtn').tap();
    await expect(dock).toHaveCSS('transition-duration', '0s');
  }
  await viewport(page, 410);
  await expectUsable(page, 50, 410);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(dock).toHaveCSS('transition-duration', '0s');
});

test('新闻问答在触屏上引用双方原话，排除嵌套引文并清空草稿', async ({page}) => {
  const session = {id:'mobile-agent',runtime:'codex',model:'test-model'};
  const messages = [{id:1,role:'user',status:'complete',content:'先问需求和成本。',quotes:[{text:'旧原文',source:'original'}, {text:'旧译文',source:'translated'}]},
    {id:2,role:'assistant',status:'succeeded',content:Array.from({length:9},(_,i) => '证据第 '+i+' 段。').join('\n\n')}];
  await page.route('**/api/news/*/agent/session',route => route.fulfill({json:{ok:true,session,context_available:true,messages,jobs:[]}}));
  await page.locator('#agentDockToggleBtn').tap(); await page.locator('#agentDockToggleBtn').tap();
  const stream = page.locator('#agentChatStream'), action = page.locator('#agentQuoteSelection'), draft = page.locator('#agentQuote');
  async function take(node) {
    await node.evaluate(el => getSelection().selectAllChildren(el)); await expect(action).toBeEnabled(); await action.tap();
  }
  const u = stream.locator('.user .agent-bubble'), a = stream.locator('.assistant .agent-bubble p');
  await expect(u).toBeVisible();
  for (const nested of await u.locator('.agent-message-quote').all()) {
    await nested.evaluate(el => getSelection().selectAllChildren(el)); await expect(action).toBeDisabled();
  }
  await take(u.locator('p')); await take(a.first()); await take(a.first());
  expect(await page.evaluate(() => getSelection().toString())).toContain('证据第 0 段');
  await expect(page.locator('#agentPromptInput')).not.toBeFocused();
  await expect(draft.locator('.agent-quote-label')).toHaveText(['引用你的消息','引用助手回复']);
  for (let i=1;i<9;i++) await take(a.nth(i));
  expect(await draft.evaluate(el => el.clientHeight <= 160 && el.scrollHeight > el.clientHeight)).toBe(true);
  expect(await draft.evaluate(el => getComputedStyle(el.nextElementSibling).borderTopWidth)).toBe('0px');
  await take(a.last()); expect(await page.evaluate(() => getSelection().toString())).toContain('证据第 8 段');
  await expect(page.locator('#agentPromptInput')).toBeInViewport();
  await expect(draft.locator('blockquote').first()).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  await expect(draft.locator('blockquote').first()).toHaveCSS('font-style','italic');
  const input = page.locator('#agentPromptInput');
  await input.fill('正在撰写的问题\n'.repeat(16));
  await viewport(page, 405);
  const height = () => input.evaluate(el => el.getBoundingClientRect().height);
  await expectUsable(page, 50, 405);
  await expect.poll(height).toBeLessThan(405 / 3);
  await expect.poll(() => draft.evaluate(el => el.clientHeight)).toBeGreaterThan(100);
  const compressed = await height();
  await draft.locator('[data-remove-quote="3"]').tap(); await expect(draft.locator('blockquote')).toHaveCount(9);
  await draft.getByRole('button',{name:'清空'}).tap(); await expect(draft).toBeHidden();
  await expect.poll(height).toBeGreaterThan(compressed);
  const expanded = await height();
  await input.blur();
  for (let i = 0; i < 3; i++) await take(a.nth(i));
  await expect.poll(height).toBeLessThan(expanded);
  await expectUsable(page, 50, 405);
  await draft.getByRole('button',{name:'清空'}).tap();
  await viewport(page, 844);
  await take(a.first()); await take(u.locator('p'));
  let sent;
  await page.route('**/api/news/*/agent/jobs',route => {
    sent = route.request().postDataJSON();
    return route.fulfill({json:{ok:true,session,context_available:true,
      messages:[...messages,{id:3,role:'user',status:'complete',content:sent.question,quotes:sent.quotes}],jobs:[]}});
  });
  await page.locator('#agentPromptInput').fill('比较原话'); await page.locator('#agentSendBtn').tap();
  await expect(stream.locator('[data-message-id="3"] .agent-message-quote')).toHaveCount(2);
  expect(sent.quotes).toEqual([{text:'证据第 0 段。',source:'assistant_message',message_id:2},{text:'先问需求和成本。',source:'user_message',message_id:1}]);
});
