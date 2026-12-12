import { test, expect } from '@playwright/test';
import { answerConfirm, checkReadingAppearances, clearArticleNotes, chooseTheme, openNavigation } from './helpers.js';

const path = '/api/news/ui-064';
const linked = page => page.locator('[data-idea-id="article:ui-064"]');
const conversation = [{ role: 'user', content: '如何判断流动性传导？' }, { role: 'assistant', content: '关注准备金与融资利率。' }];
let standalone;

async function start(page, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/');
  await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
  await openNavigation(page);
  await page.locator('#navNotesBtn').click();
  await expect(linked(page)).toBeVisible();
}
const standaloneCard = page => page.locator(`[data-idea-id="${standalone.idea_id}"]`);

for (const width of [390, 1440]) {
  test(`历史板块想法支持搜索、引用和确认删除 ${width}`, async ({ page, request }) => {
    await request.post('/__test/seed-trend-note');
    await page.addInitScript(() => localStorage.setItem('newsreader_workbench_font_size', 'extra-large'));
    await start(page, width);
    const card = page.locator('[data-idea-id="trend:73"]');
    await expect(card).toBeVisible();
    await page.locator('[data-idea-type="article"]').click();
    await expect(card).toHaveCount(0);
    await page.locator('[data-idea-type="standalone"]').click();
    await page.locator('#ideasSearchInput').fill('库存');
    await expect(page.locator('#ideasCardList .news-card')).toHaveCount(1);
    await card.click();
    const body = page.locator('#ideaDetailBody');
    await expect(body.getByRole('heading')).toHaveText('历史板块 · 看空');
    await expect(body.locator('time')).toHaveText('2026-06-01');
    await expect(body.locator('.standalone-body')).toContainText('观察库存变化。');
    const fontSize = await body.locator('.standalone-body').evaluate(node => parseFloat(getComputedStyle(node).fontSize));
    expect(fontSize).toBeCloseTo(20.8, 3);
    await expect(page.locator('#ideaToolbarTime')).toHaveText('只读');
    await expect(body.locator('input, textarea, [contenteditable=true]')).toHaveCount(0);
    await expect(page.locator('#saveIdeaBtn')).toBeHidden();
    const remove = page.locator('#deleteIdeaBtn');
    await expect(remove).toBeVisible();
    await expect(page.locator('#detailPanelIdeas .detail-toolbar-right button:visible').last()).toHaveText('删除');
    for (const theme of ['light', 'dark', 'eink', 'system']) {
      await chooseTheme(page, theme);
      await expect(body).toBeVisible();
      expect(await body.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    await page.locator('#quoteIdeaBtn').click();
    const quote = page.locator('#personalAssistantQuote');
    await expect(quote).toContainText('历史板块 · 看空 · 引用想法');
    await expect(quote.locator('p')).toContainText('观察库存变化。');
    await page.locator('#personalAssistantBtn').click();
    await remove.click();
    await answerConfirm(page, false);
    await expect(remove).toBeEnabled();
    const endpoint = '**/api/ideas/trend/73';
    await page.route(endpoint, route => route.fulfill({status:503, json:{ok:false, error:'request_failed'}}));
    await remove.click();
    await answerConfirm(page);
    await expect(body.getByRole('alert')).toBeVisible();
    await page.unroute(endpoint);
    if (width === 390) expect((await request.delete('/api/ideas/trend/73')).ok()).toBe(true);
    await remove.click();
    await answerConfirm(page);
    await expect(card).toHaveCount(0);
    expect((await (await request.get('/api/ideas?type=trend')).json()).items).toHaveLength(0);
    await expect(page.locator('#ideasSearchInput')).toBeVisible();
    await page.locator('#ideasSearchInput').fill('');
    await standaloneCard(page).click();
    await expect(page.locator('#ideaNote')).toBeEditable();
    await expect(page.locator('#saveIdeaBtn')).toBeHidden();
    await expect(page.locator('#deleteIdeaBtn')).toBeVisible();
  });
}

test.beforeEach(async ({ request }) => {
  await request.post('/__test/reset-reading');
  const settings = await (await request.get('/api/settings')).json();
  await request.put('/api/settings', { data: { llm: { ...settings.llm, pi_chat: { provider: 'test', model: 'test-model' } }, agent: { ...settings.agent, runtime: 'pi' }, feed: { hidden_source_subkeys: [] } } });
  await clearArticleNotes(request, path);
  await request.post(path + '/notes', { data: { note: '既有研究判断', quote: { text: '原文引用证据', source: 'original', paragraph: 2 } } });
  const ideas = (await (await request.get('/api/ideas?type=standalone&per=100')).json()).items;
  for (const idea of ideas) await request.delete(`/api/standalone-ideas/${idea.standalone_id}`, {data:{edit_base:idea.edit_base}});
  standalone = (await (await request.post('/api/standalone-ideas', { data: {
    title: '研究备忘', note: '政策信号与市场定价之间仍有距离。\n\n- 继续观察融资利率\n- 核实准备金变化',
  } })).json()).idea;
  const highlights = (await (await request.get(path + '/highlights')).json()).highlight_surfaces;
  for (const surface of Object.values(highlights))
    for (const entry of surface.highlights) await request.delete(path + `/highlights/${entry.id}`);
});

test('独立想法引用当前输入，撤销的修改不发起保存', async ({ page, request }) => {
  await request.post('/__test/personal-assistant', {data:{reset:true}});
  await start(page);
  await standaloneCard(page).click();
  const title = page.locator('#ideaTitle'), status = page.locator('#ideaToolbarTime');
  const writes = [];
  page.on('request', req => { if (req.url().includes('/api/standalone-ideas')) writes.push(req.method()); });
  await expect(page.locator('#saveIdeaBtn')).toHaveCount(0);
  await title.fill('标题草稿');
  await expect(status).toHaveText('待保存');
  await expect(page.locator('#detailPanelIdeas .detail-toolbar-right button:visible').last()).toHaveText('删除');
  await title.fill(standalone.title);
  await expect(status).toHaveText('已保存');
  const editor = page.locator('#ideaNote');
  await editor.press('End');
  await editor.press('x');
  await expect(status).toHaveText('待保存');
  await editor.press('ControlOrMeta+z');
  await expect(status).toHaveText('已保存');
  await page.waitForTimeout(850);
  expect(writes).toEqual([]);
  await title.fill('待讨论的标题');
  await editor.fill('暂未保存的判断');
  await page.locator('#quoteIdeaBtn').click();
  const quote = page.locator('#personalAssistantQuote');
  await expect(quote.locator('strong')).toHaveText('待讨论的标题 · 引用想法');
  await expect(quote.locator('p')).toHaveText('暂未保存的判断');
  await expect(page.locator('#personalAssistantMessages .user')).toHaveCount(0);
  await page.locator('#personalAssistantInput').fill('有哪些反例？');
  await page.locator('#personalAssistantSend').click();
  await expect(page.locator('#personalAssistantMessages .user .thought-quote')).toContainText('暂未保存的判断');
  const {messages} = await (await request.get('/api/personal-assistant/threads/main')).json();
  expect(messages[0].quote).toMatchObject({item_id:standalone.idea_id, title:'待讨论的标题', quote_text:'暂未保存的判断', quote_source:'idea'});
  await page.locator('#personalAssistantBtn').click();
  await expect(status).toHaveText('已保存');
  expect(writes).toEqual(['PATCH']);
  const [saved] = (await (await request.get('/api/ideas?type=standalone')).json()).items;
  expect(saved).toMatchObject({title:'待讨论的标题', note:'暂未保存的判断'});
  await page.locator('#newIdeaBtn').click();
  await expect(page.locator('#quoteIdeaBtn')).toBeDisabled();
  await expect(status).toHaveText('新想法');
  await expect(page.locator('#deleteIdeaBtn')).toBeHidden();
  await editor.fill('新想法的正文');
  await page.locator('#quoteIdeaBtn').click();
  await expect(quote.locator('p')).toHaveText('新想法的正文');
  await quote.getByRole('button', {name:'移除引文'}).click();
  await expect(quote).toBeHidden();
});

test('linked idea reuses full reader, retains highlights and authorship, and archives in place', async ({ page, request }) => {
  await page.route('**/api/news/ui-064/agent/session', route => route.fulfill({ json: {
    ok: true, session: null, context_available: true, messages: conversation, jobs: [],
  } }));
  await start(page);
  await linked(page).click();
  await expect(page.locator('#feedColIdeas')).toBeVisible();
  await expect(page.locator('#navNotesBtn')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  await expect(page.locator('.digest-lead')).toBeVisible();
  await expect(page.locator('.saved-note .thought-quote')).toContainText('原文引用证据');
  const paragraph = page.locator('#articleBodyContent > p').nth(1);
  await paragraph.scrollIntoViewIfNeeded();
  await paragraph.evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByRole('button', { name: '黄色高亮', exact: true }).click();
  await expect(paragraph.locator('mark')).not.toHaveCount(0);
  await page.locator('[data-body-mode="bilingual"]').click();
  await page.locator('#detailScrollArea').evaluate(node => node.scrollTop = 210);
  const scroll = await page.locator('#detailScrollArea').evaluate(node => node.scrollTop);
  await standaloneCard(page).click();
  await expect(page.locator('#ideaNote')).toBeVisible();
  await linked(page).click();
  await expect(page.locator('[data-body-mode="bilingual"]')).toHaveClass(/active/);
  await expect.poll(() => page.locator('#detailScrollArea').evaluate(node => node.scrollTop)).toBe(scroll);
  await page.locator('[data-body-mode="translated"]').click();
  await expect(paragraph.locator('mark')).not.toHaveCount(0);
  await page.getByRole('button', { name: '查看想法', exact: true }).click();
  await page.getByRole('button', { name: '写想法', exact: true }).click();
  await page.locator('#researchNoteInput').fill('从想法页继续补充');
  await page.locator('#researchNoteInput').press('Control+Enter');
  await expect(page.locator('.saved-note')).toHaveCount(2);
  await expect(linked(page).locator('.note-badge')).toHaveText('2');
  await expect(linked(page).locator('.news-card-snippet')).toContainText('从想法页继续补充');
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#archiveAgentBtn')).toBeEnabled();
  await page.locator('#archiveAgentBtn').click();
  await expect(page.locator('.agent-note')).toHaveCount(1);
  await expect(linked(page).locator('.note-badge')).toHaveText('3');
  const notes = (await (await request.get(path + '/detail')).json()).notes;
  expect(notes.map(note => note.author)).toEqual(['user', 'user', 'agent']);
  expect(notes[0].quote_text).toBe('原文引用证据');
  await page.locator('#agentDockToggleBtn').click();
  await page.locator('.saved-note').nth(1).hover();
  await page.locator('.saved-note').nth(1).getByRole('button', { name: '删除想法' }).click();
  await expect(linked(page).locator('.note-badge')).toHaveText('2');
  await expect(page.locator('#feedColIdeas')).toBeVisible();
});

test('lightweight editor keeps drafts and retries without overwriting newer input', async ({ page, request }) => {
  await start(page);
  await standaloneCard(page).click();
  await expect(page.locator('#ideaNote')).toBeVisible();
  await expect(page.locator('#saveIdeaBtn')).toHaveCount(0);
  await page.locator('#ideaTitle').fill('我的标题');
  await page.locator('#ideaNote').fill('**第一稿**\n\n<script>不会执行</script>');
  await linked(page).click();
  await standaloneCard(page).click();
  await expect(page.locator('#ideaNote')).toHaveText(/\*\*第一稿\*\*[\s\S]*<script>不会执行<\/script>/);
  await page.locator('#ideaNote').blur();
  await page.keyboard.press(',');
  await expect(page.locator('#detailPanelSettings')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#ideaTitle')).toHaveValue('我的标题');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  const url = `**/api/standalone-ideas/${standalone.standalone_id}`;
  let release, requests = 0;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(url, async route => {
    if (++requests === 1) return route.fulfill({status:503, json:{ok:false, error:'request_failed'}});
    await gate;
    await route.continue();
  });
  await page.locator('#ideaNote').fill('需要重试的第一稿');
  await expect(page.locator('#ideaSaveError')).toBeVisible();
  await expect(page.locator('#ideaToolbarTime')).toHaveText('等待重试');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('保存中…');
  await page.locator('#ideaNote').fill('请求期间写入的第二稿');
  await linked(page).click();
  release();
  await expect(standaloneCard(page).locator('.news-card-title')).toHaveText('我的标题');
  await expect(page.locator('#detailPanelFeed')).toBeVisible();
  await standaloneCard(page).click();
  await expect(page.locator('#ideaNote')).toHaveText('请求期间写入的第二稿');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  expect(requests).toBe(3);
  const saved = (await (await request.get('/api/ideas?type=standalone')).json()).items[0];
  expect(saved.note).toBe('请求期间写入的第二稿');
  expect(saved.title).toBe('我的标题');
});

test('new idea resolves to one saved record even when the selection changes during creation', async ({ page, request }) => {
  await start(page);
  await page.locator('#newIdeaBtn').click();
  await page.locator('#ideaNote').fill('无标题的新想法');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/standalone-ideas', async route => { await gate; await route.continue(); });
  await expect(page.locator('#ideaToolbarTime')).toHaveText('保存中…');
  await standaloneCard(page).click();
  release();
  const created = page.locator('#ideasCardList .news-card').filter({ hasText: '无标题的新想法' });
  await expect(created).toHaveCount(1);
  await expect(page.locator('#ideaTitle')).toHaveValue('研究备忘');
  await created.click();
  await page.locator('#ideaNote').fill('无标题的新想法，继续补充');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  const saved = (await (await request.get('/api/ideas?type=standalone')).json()).items;
  expect(saved).toHaveLength(2);
  expect(saved.filter(idea => idea.note.startsWith('无标题的新想法'))).toHaveLength(1);
});

test('快速新建两条想法时，迟到的创建响应保留各自的标题和正文', async ({ page, request }) => {
  await start(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/standalone-ideas', async route => {
    if (route.request().postDataJSON().title === '第一条') await gate;
    await route.continue();
  });
  const add = page.locator('#newIdeaBtn'), title = page.locator('#ideaTitle');
  try {
    await add.click();
    await title.fill('第一条');
    await add.click();
    await expect(title).toHaveValue('');
    await page.locator('#ideaNote').fill('第二条的正文');
    await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  } finally { release(); }
  const first = page.locator('#ideasCardList [data-idea-id]').filter({hasText:'第一条'});
  await expect(first).toHaveAttribute('data-idea-id', /^standalone:\d+$/);
  await expect(page.locator('#ideaNote')).toHaveText('第二条的正文');
  const {items} = await (await request.get('/api/ideas?type=standalone')).json();
  expect(items).toHaveLength(3);
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({title:'第一条', note:''}), expect.objectContaining({title:'', note:'第二条的正文'}),
  ]));
});

test('手机离线返回列表后能继续编辑同一草稿，联网后自动保存', async ({ page, context, request }) => {
  await start(page, 390);
  await page.locator('#newIdeaBtn').click();
  const note = page.locator('#ideaNote'), status = page.locator('#ideaToolbarTime');
  await expect(note).toBeEditable();
  await context.setOffline(true);
  try {
    await note.fill('途中写下的想法');
    await page.locator('#mobileReaderBackBtn').click();
    const card = page.locator('#ideasCardList [data-idea-id]').filter({hasText:'途中写下的想法'});
    await card.click();
    await expect(note).toHaveText('途中写下的想法');
    await expect(status).toHaveText('等待联网');
    await note.fill('途中补全的想法');
  } finally { await context.setOffline(false); }
  await expect(status).toHaveText('已保存');
  const {items} = await (await request.get('/api/ideas?type=standalone')).json();
  expect(items.map(row => row.note)).toContain('途中补全的想法');
});

test('连续输入合并保存，长时间输入也会提交，修改标题只发送标题', async ({ page }) => {
  await start(page);
  await page.locator('#newIdeaBtn').click();
  const writes = [];
  page.on('request', req => {
    if (req.url().includes('/api/standalone-ideas')) writes.push({method:req.method(), body:req.postDataJSON()});
  });
  const note = page.locator('#ideaNote'), title = page.locator('#ideaTitle'), status = page.locator('#ideaToolbarTime');
  await note.pressSequentially('abcd'.repeat(10), {delay:20});
  await expect(status).toHaveText('已保存');
  const card = page.locator('#ideasCardList [data-idea-id].is-active');
  const originalCard = await card.elementHandle();
  await title.pressSequentially('abc'.repeat(10) + ' ', {delay:15});
  await expect(status).toHaveText('已保存');
  await expect(title).toHaveValue('abc'.repeat(10) + ' ');
  expect(writes.map(write => write.method)).toEqual(['POST','PATCH']);
  expect(Object.keys(writes[1].body).sort()).toEqual(['edit_base','title']);
  expect(Object.keys(writes[1].body.edit_base.fields)).toEqual(['title']);
  expect(await card.evaluate((node, original) => node === original, originalCard)).toBe(true);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 300));
  for (let i = 0; i < 12; i++) {
    await title.press('x');
    await page.clock.runFor(500);
  }
  await expect.poll(() => writes.length).toBe(3);
  await page.clock.runFor(700);
  await expect(status).toHaveText('已保存');
  expect(writes).toHaveLength(4);
});

for (const [field, selector, width, theme, remoteTags] of [
  ['note', '#ideaNote', 390, 'light', false], ['title', '#ideaTitle', 1440, 'dark', false],
  ['note', '#ideaNote', 1440, 'system', true], ['title', '#ideaTitle', 390, 'eink', true],
]) test(`独立想法清空唯一内容后可继续自动保存 ${field} ${width}`, async ({ page, request }) => {
  await start(page, width);
  await chooseTheme(page, theme);
  await page.locator('#newIdeaBtn').click();
  const input = page.locator(selector), status = page.locator('#ideaToolbarTime');
  const created = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/standalone-ideas'));
  await input.fill('准备重写');
  const {idea} = await (await created).json();
  await expect(status).toHaveText('已保存');
  const path = '/api/standalone-ideas/' + idea.standalone_id;
  if (remoteTags) {
    const tagged = await request.patch(path, {data:{tags:['备忘'], edit_base:idea.edit_base}});
    expect(tagged.ok()).toBeTruthy();
  }
  const patch = () => page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(path));
  const clearing = patch();
  await input.press('ControlOrMeta+a');
  await input.press('Backspace');
  const cleared = await clearing;
  expect(cleared.status()).toBe(200);
  const {title, note} = idea.edit_base.fields;
  expect(cleared.request().postDataJSON()).toEqual({[field]:'', edit_base:{...idea.edit_base, fields:{title, note}}});
  expect((await cleared.json()).idea).toMatchObject({title:'', note:'', tags:remoteTags ? ['备忘'] : []});
  await expect(status).toHaveText('已保存');
  await expect(page.locator('#ideaSaveError')).toBeHidden();
  const rewriting = patch();
  await input.fill('重写完成');
  const rewritten = await rewriting;
  expect(rewritten.status()).toBe(200);
  expect(Object.keys(rewritten.request().postDataJSON().edit_base.fields)).toEqual([field]);
  expect((await rewritten.json()).idea[field]).toBe('重写完成');
  await expect(status).toHaveText('已保存');
});

test('两端分别清空想法标题和正文时保留最后的内容', async ({ page, request }) => {
  await start(page);
  await standaloneCard(page).click();
  await expect(page.locator('#ideaTitle')).toHaveValue(standalone.title);
  const path = '/api/standalone-ideas/' + standalone.standalone_id;
  const remote = await request.patch(path, {data:{title:'', edit_base:standalone.edit_base}});
  expect(remote.ok()).toBeTruthy();
  const saving = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(path));
  const note = page.locator('#ideaNote');
  await note.press('ControlOrMeta+a');
  await note.press('Backspace');
  const response = await saving;
  expect(response.status()).toBe(409);
  expect(Object.keys(response.request().postDataJSON().edit_base.fields)).toEqual(['note']);
  expect((await response.json()).idea).toEqual((await remote.json()).idea);
  await expect(page.locator('#ideaToolbarTime')).toHaveText('本机草稿');
  await expect(page.locator('#ideaTitle')).toHaveValue(standalone.title);
  await page.getByRole('button', {name:'采用最新内容'}).click();
  await answerConfirm(page);
  await expect(page.locator('#ideaTitle')).toHaveValue('');
  await expect(note).toContainText('政策信号与市场定价之间仍有距离');
});

test('创建响应丢失后刷新标签页会补存最新输入，数据库只有一条新记录', async ({ page, request }) => {
  await start(page);
  const keys = new Set();
  let loseResponse = true;
  await page.route('**/api/standalone-ideas', async route => {
    keys.add(route.request().postDataJSON().request_id);
    const response = await route.fetch();
    if (loseResponse) return route.abort('failed');
    return route.fulfill({response});
  });
  await page.locator('#newIdeaBtn').click();
  await page.locator('#ideaNote').fill('第一次发出的正文');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('等待重试');
  await page.locator('#ideaNote').fill('刷新前的最新正文');
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  loseResponse = false;
  await page.locator('#navNotesBtn').click();
  const card = page.locator('#ideasCardList [data-idea-id]').filter({hasText:'刷新前的最新正文'});
  await expect(card).toHaveAttribute('data-idea-id', /^standalone:\d+$/);
  await card.click();
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  expect(keys.size).toBe(1);
  const {items} = await (await request.get('/api/ideas?type=standalone')).json();
  expect(items).toHaveLength(2);
  expect(items.map(row => row.note)).toContain('刷新前的最新正文');
});

test('删除确认期间暂停自动保存，取消后恢复，确认后不再写回', async ({ page, request }) => {
  await start(page);
  await standaloneCard(page).click();
  const requests = [];
  page.on('request', req => { if (req.url().includes('/api/standalone-ideas/')) requests.push(req.method()); });
  const note = page.locator('#ideaNote'), remove = page.locator('#deleteIdeaBtn');
  await note.fill('取消删除后应保存');
  await remove.click();
  await page.waitForTimeout(850);
  expect(requests).toEqual([]);
  await answerConfirm(page, false);
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  await note.fill('随后删除这条想法');
  await remove.click();
  await answerConfirm(page);
  await expect(standaloneCard(page)).toHaveCount(0);
  await page.waitForTimeout(850);
  expect(requests).toEqual(['PATCH','DELETE']);
  expect((await (await request.get('/api/ideas?type=standalone')).json()).items).toHaveLength(0);
});

test('missing article body retains notes and late article responses cannot replace standalone editing', async ({ page }) => {
  await page.route('**/api/news/ui-064/detail?view=reader', async route => {
    const data = await (await route.fetch()).json();
    data.detail = null; data.ai = null; data.detail_status = 'failed'; data.ai_status = 'none';
    await route.fulfill({ json: data });
  });
  await start(page);
  await linked(page).click();
  await expect(page.locator('.saved-note')).toContainText('既有研究判断');
  await expect(page.locator('#articleBodyContent')).toHaveCount(0);
  await expect(page.locator('#fetchArticleBtn')).toBeEnabled();
  await page.unroute('**/api/news/ui-064/detail?view=reader');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/news/ui-064/detail?view=reader', async route => { await gate; await route.continue(); });
  await linked(page).click();
  await standaloneCard(page).click();
  await page.locator('#ideaNote').fill('迟到响应不应覆盖此草稿');
  const response = page.waitForResponse(r => r.url().endsWith('/ui-064/detail?view=reader'));
  release();
  await response;
  await expect(page.locator('#detailPanelFeed')).toBeHidden();
  await expect(page.locator('#ideaNote')).toHaveText('迟到响应不应覆盖此草稿');
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
});

for (const width of [1440, 390, 360]) {
  test(`lightweight layout and mobile return at ${width}px`, async ({ page }) => {
    await start(page, width);
    await standaloneCard(page).click();
    await expect(page.locator('#ideaTitle')).toHaveValue('研究备忘');
    await page.locator('#ideaNote').fill('政策信号与市场定价之间仍有距离。\n\n下次阅读时，重点观察：\n\n- 融资利率的实际变化\n- 准备金规模与政策预期\n\n先记录判断，再逐步补充依据。');
    for (const theme of ['light', 'dark', 'eink']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      await expect(page.locator('#ideaToolbarTime')).toBeVisible();
      expect(await page.locator('#detailPanelIdeas').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.locator('#quoteIdeaBtn').evaluate(node => {
        const r = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })).toBe(true);
      await page.locator('#ideaNote').blur();
      await page.screenshot({ path: `.ui-artifacts/ideas-editor-${width}-${theme}.png` });
    }
    if (width <= 920) {
      await expect(page.locator('.mobile-bottom-nav button')).toHaveText([/新闻流/, /稍后再看/, /收藏/]);
      await page.locator('#mobileReaderBackBtn').click();
      await expect(page.locator('#feedColIdeas')).toBeVisible();
      await linked(page).click();
      await expect(page.locator('#articleBodyContent')).toBeVisible();
      await expect(page.locator('#mobileReaderBackBtn')).toHaveAttribute('aria-label', '返回想法列表');
      await page.locator('#mobileReaderBackBtn').click();
      await standaloneCard(page).click();
      await expect(page.locator('#ideaNote')).toContainText('先记录判断');
    }
  });
}

for (const width of [1440, 1100, 390]) test.describe('独立标签 ' + width, () => {
  test.use({viewport:{width,height:900}, isMobile:width <= 920, hasTouch:width <= 920});
  test('标签联想、自动保存、筛选与编辑器布局', async ({page, request}) => {
    await start(page, width);
    const filters = page.locator('#ideaTagFilters'), input = page.locator('#ideaTagInput');
    await expect(filters).toBeHidden();
    const candidates = Array.from({length:10}, (_,i) => '候选标签跨市场研究长名称' + i);
    await request.post('/api/standalone-ideas', {data:{title:'已有材料', tags:['政策','利率',...candidates]}});
    await page.reload();
    await openNavigation(page);
    await page.locator('#navNotesBtn').click();
    await expect(filters).toBeVisible();
    const chips = filters.getByRole('button');
    await chips.first().press('End'); await expect(chips.last()).toBeFocused();
    await chips.last().press('ArrowRight'); await expect(chips.first()).toBeFocused();
    await chips.first().press('ArrowLeft'); await expect(chips.last()).toBeFocused();
    await chips.last().press('Home'); await expect(chips.first()).toBeFocused();
    await standaloneCard(page).click();
    await input.fill('政');
    await expect(page.locator('.standalone-markdown-help')).toBeHidden();
    await expect(page.getByRole('option',{name:'政策', exact:true})).toBeVisible();
    await input.press('ArrowDown');
    await input.press('Enter');
    await input.fill('利');
    const rate = page.getByRole('option',{name:'利率',exact:true});
    if (width <= 920) await rate.tap(); else await rate.click();
    for (const tag of ['信用','汇率','债券']) {
      await input.fill(tag);
      await input.press(',');
    }
    await input.press('Backspace');
    await expect(page.locator('#ideaTagChips .card-tag')).toHaveCount(4);
    await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
    const saved = (await (await request.get('/api/ideas?tag=信用')).json()).items;
    expect(saved.map(row => row.tags)).toEqual([['政策','利率','信用','汇率']]);
    await input.evaluate(node => {node.parentElement.style.marginInlineStart='auto';});
    await input.fill('候选');
    const menu = page.locator('#ideaTagOptions');
    await expect(menu.getByRole('option')).toHaveCount(10);
    const geometry = await menu.evaluate(node => {
      const row = node.closest('.standalone-tags').getBoundingClientRect(), box = node.getBoundingClientRect();
      return [box.left >= row.left - 1 && box.right <= row.right + 1, box.height <= 241, node.scrollHeight > node.clientHeight];
    });
    expect(geometry).toEqual([true,true,true]);
    await input.press('Escape'); await expect(menu).toBeHidden();
    await checkReadingAppearances(page, async scale => {
      const metrics = await input.evaluate(node => {
        const editor = node.closest('.standalone-editor');
        return [Number(getComputedStyle(editor).getPropertyValue('--reading-scale')), editor.scrollWidth-editor.clientWidth,
          node.getBoundingClientRect().right <= innerWidth];
      });
      expect(metrics).toEqual([scale,0,true]);
    });
    if (width <= 920) await page.locator('#mobileReaderBackBtn').click();
    await expect(standaloneCard(page).locator('.card-tag')).toHaveText(['独立','政策','利率','信用','+1']);
    await filters.getByRole('button',{name:'政策',exact:true}).click();
    await expect(page.locator('#ideasCardList [data-idea-id]')).toHaveCount(2);
    await page.locator('[data-idea-type="article"]').click();
    await expect(filters).toBeHidden();
    await page.locator('[data-idea-type="standalone"]').click();
    await expect(filters.getByRole('button',{name:'全部',exact:true})).toHaveAttribute('aria-pressed','true');
    await filters.getByRole('button',{name:'政策',exact:true}).click();
    await standaloneCard(page).click();
    await page.getByRole('button',{name:'移除标签 政策',exact:true}).click();
    await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
    await expect(page.locator('#ideaTitle')).toHaveValue('研究备忘');
    await expect(standaloneCard(page)).toHaveCount(0);
  });
});

test('仅填写标签保留本机草稿，可清除或补充后保存一次', async ({page}) => {
  await start(page, 390);
  const writes = [];
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/api/standalone-ideas')) writes.push(req.postDataJSON()); });
  for (const save of [false,true]) {
    await page.locator('#newIdeaBtn').click();
    await page.locator('#ideaTagInput').fill('研发');
    await page.locator('#ideaTagInput').press('Enter');
    await expect(page.locator('#ideaToolbarTime')).toHaveText('填写标题或正文后自动保存');
    await page.locator('#ideaTitle').press('ControlOrMeta+Enter');
    expect(writes).toHaveLength(0);
    if (save) {
      await page.locator('#ideaTitle').fill('补充标题');
      await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
      expect(writes).toHaveLength(1);
      expect(writes[0].tags).toEqual(['研发']);
    } else {
      await page.locator('#deleteIdeaBtn').click();
      await answerConfirm(page);
    }
  }
});

test('同一字段跨端冲突后可另存，列表与编辑器同时定位到副本', async ({page,request}) => {
  await start(page);
  await standaloneCard(page).click();
  const title = page.locator('#ideaTitle');
  await expect(title).toHaveValue(standalone.title);
  const other = await request.patch('/api/standalone-ideas/'+standalone.standalone_id,
    {data:{title:'另一端的标题',edit_base:standalone.edit_base}});
  expect(other.ok()).toBeTruthy();
  await title.fill('本机的标题');
  const copy = page.getByRole('button',{name:'另存本机副本'});
  await expect(copy).toBeVisible();
  await expect(title).toHaveValue('本机的标题');
  await copy.click();
  await expect(page.locator('#ideaToolbarTime')).toHaveText('已保存');
  await expect(standaloneCard(page)).toContainText('另一端的标题');
  await expect(page.locator('#ideasCardList .is-active').first()).toContainText('本机的标题');
  await expect(title).toHaveValue('本机的标题');
  const {items}=await (await request.get('/api/ideas?type=standalone')).json();
  expect(items.map(row=>row.title).sort()).toEqual(['另一端的标题','本机的标题'].sort());
});


for (const dirty of [false, true]) test('跨端修改后删除冲突可继续处理 ' + (dirty ? '保留本机草稿' : '刷新最新内容'), async ({page,request}) => {
  await start(page,dirty ? 390 : 1440);
  await standaloneCard(page).click();
  const title = page.locator('#ideaTitle');
  await expect(title).toHaveValue(standalone.title);
  const path = '/api/standalone-ideas/'+standalone.standalone_id;
  const result = await request.patch(path,{data:{edit_base:standalone.edit_base,title:'对端更新',note:'最新正文'}});
  expect(result.ok()).toBeTruthy();
  if (dirty) await title.fill('本机修改');
  const remove = page.locator('#deleteIdeaBtn');
  await remove.click();
  const conflict = page.waitForResponse(r=>r.request().method()==='DELETE' && r.url().endsWith(path));
  await answerConfirm(page);
  expect((await conflict).status()).toBe(409);
  if (dirty) {
    await expect(page.getByRole('button',{name:'另存本机副本'})).toBeVisible();
    await expect(title).toHaveValue('本机修改');
    await page.getByRole('button',{name:'采用最新内容'}).click();
    await answerConfirm(page);
  }
  await expect(title).toHaveValue('对端更新');
  await expect(page.locator('#ideaNote')).toContainText('最新正文');
  await expect(standaloneCard(page)).toContainText('对端更新');
  await remove.click();
  await answerConfirm(page);
  await expect(standaloneCard(page)).toHaveCount(0);
});
