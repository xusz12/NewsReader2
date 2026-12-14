import {test,expect} from '@playwright/test';
import {openNavigation,chooseTheme,choosePicker,contrast,checkReadingAppearances} from './helpers.js';

async function openReports(page) {
  await openNavigation(page); await page.locator('#navReportsBtn').click();
  await page.locator('[data-report-id="report-evening"]').click();
  await expect(page.locator('#reportProse')).toBeVisible();
}
async function selectReportText(page) {
  const paragraph = page.locator('#reportProse [data-quote-paragraph]').first();
  await paragraph.scrollIntoViewIfNeeded();
  return paragraph.evaluate(node=>{
    const range=document.createRange(); range.selectNodeContents(node);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup',{bubbles:true})); return node.textContent;
  });
}
async function openAgentModels(page) {
  await page.locator('#agentModelTrigger').click();
  await expect(page.locator('#agentModelPopover')).toBeVisible();
}
test.beforeEach(async({request})=>{
  await request.post('/__test/reset-reading');
  await request.post('/__test/reports',{data:{linked_sources:true,briefs:true,source_count:120,generation_seconds:125}});
  await request.delete('/api/news/report:report-evening/agent/session');
  const reader=(await (await request.get('/api/reports/report-evening')).json()).report.reader;
  for(const row of reader.highlight_surfaces.original.highlights) await request.delete('/api/news/report:report-evening/highlights/'+row.id);
  for(const row of reader.notes) await request.delete('/api/news/report:report-evening/notes/'+row.id);
});

test('日报周报月报元信息区分取材与实际去重收录，旧记录不编造数量',async({page,request})=>{
  await page.goto('/'); await openReports(page);
  for(const kind of ['evening','weekly','monthly']) {
    if(kind !== 'evening') {
      await page.locator(`[data-report-kind="${kind}"]`).click();
      await page.locator(`[data-report-id="report-${kind}"]`).click();
    }
    const metadata=page.locator('#reportContent .report-masthead .article-meta-bottom').last();
    await expect(metadata).toContainText('取材 120 条');
    await expect(metadata).toContainText('收录 2 条');
    await expect(metadata).toContainText('生成用时 2 分 5 秒');
  }
  await request.post('/__test/reports',{data:{briefs_only:true}});
  await page.reload(); await openReports(page);
  const metadata=page.locator('#reportContent .report-masthead .article-meta-bottom').last();
  await expect(metadata).toContainText('取材 未记录');
  await expect(metadata).toContainText('收录 2 条');
});

for(const width of [390,1440]) test('日报保留高亮与引用 Agent、独立草稿，不提供写想法入口 '+width,async({page,request})=>{
  await page.setViewportSize({width,height:900});
  await page.goto('/'); await openReports(page);
  const text=await selectReportText(page);
  await page.getByRole('button',{name:'红色高亮',exact:true}).click();
  await expect(page.locator('#reportProse mark')).not.toHaveCount(0);
  const saved=(await (await request.get('/api/reports/report-evening')).json()).report.reader;
  expect(saved.highlight_surfaces.original.highlights[0].selected_text).toBe(text);
  expect(saved.highlight_surfaces.original.highlights[0].color).toBe('red');
  await page.reload(); await openReports(page);
  await expect(page.locator('#reportProse mark').first()).toHaveClass(/highlight-red/);
  await page.locator('#reportProse mark').first().click();
  await page.getByRole('button',{name:'蓝色高亮',exact:true}).click();
  await expect(page.locator('#reportProse mark').first()).toHaveClass(/highlight-blue/);
  await page.locator('#reportProse mark').first().click();
  await page.getByRole('button',{name:'蓝色高亮',exact:true}).click();
  await expect(page.locator('#reportProse mark')).toHaveCount(0);
  await selectReportText(page);
  await expect(page.locator('#quoteNoteBtn')).toBeHidden();
  await expect(page.locator('#reportContent .research-notes, #reportNotesMount')).toHaveCount(0);
  await page.getByRole('button',{name:'递给个人助手'}).click();
  await expect(page.locator('#personalAssistantQuote')).toContainText(text);
  await page.locator('#personalAssistantInput').fill('报告摘录');
  await page.locator('#personalAssistantSend').click();
  await expect(page.locator('#personalAssistantMessages .thought-quote').last()).toContainText(text);
  const main = (await (await request.get('/api/personal-assistant/threads/main')).json());
  expect(main.messages.at(-2).quote).toMatchObject({item_id:saved.item.id, title:saved.item.title, url:saved.item.url, quote_source:'original', quote_text:text});
  await page.locator('#personalAssistantBtn').click();
  await selectReportText(page); await page.locator('#quoteAgentBtn').click();
  await expect(page.locator('#agentQuote')).toContainText(text);
  await expect(page.locator('#archiveAgentBtn')).toBeHidden();
  await expect(page.locator('#agentSendBtn')).toBeEnabled();
  await page.locator('#agentPromptInput').fill('日报草稿');
  await page.locator('#agentDockToggleBtn').click();
  await page.locator('.report-sources summary').first().click();
  await page.locator('[data-source-item="ui-000"]').first().click();
  await expect(page.locator('#detailPanelFeed')).toHaveClass(/active/);
  await expect(page.locator('#quoteNoteBtn')).not.toHaveAttribute('hidden');
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#archiveAgentBtn')).toBeVisible();
  await expect(page.locator('#agentPromptInput')).toHaveValue('');
  await page.locator('#agentDockToggleBtn').click();
  await page.locator(width === 390 ? '#mobileReaderBackBtn' : '#topicReaderBackBtn').click();
  await expect(page.locator('.report-sources').first()).toHaveJSProperty('open',true);
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#archiveAgentBtn')).toBeHidden();
  await expect(page.locator('#agentPromptInput')).toHaveValue('日报草稿');
  await expect(page.locator('#agentQuote')).toContainText(text);
  await page.locator('#agentSendBtn').click();
  await expect(page.locator('#agentChatStream .user')).toContainText('日报草稿');
  const session=(await (await request.get('/api/news/report:report-evening/agent/session')).json());
  expect(session.messages[0].quote_text).toBe(text);
  expect(session.messages[0].quotes).toEqual([{text,source:'original',paragraph:1}]);
  await request.post('/api/news/report:report-evening/agent/jobs/'+session.jobs[0].id+'/stop');
});

test('日报来源状态同步、失败恢复、连续点击及返回位置',async({page,request})=>{
  await request.patch('/api/news/ui-000/state',{data:{important:false,read_later:false,read_later_done:true}});
  const before=(await (await request.get('/api/news/ui-000/detail')).json());
  await page.goto('/'); await openReports(page);
  const details=page.locator('.report-sources').first(); await details.locator('summary').click();
  const important=details.locator('[data-source-state="important"][data-source-id="ui-000"]');
  await page.route('**/api/news/ui-000/state', route=>route.fulfill({status:500,json:{ok:false,error:'test_failure'}}));
  await important.click(); await expect(important).toHaveAttribute('aria-pressed','false');
  await expect(page.locator('#toast')).toBeVisible(); await page.unroute('**/api/news/ui-000/state');
  expect((await (await request.get('/api/news/ui-000/detail')).json()).read_at).toBe(before.read_at);
  await important.click(); await expect(important).toHaveAttribute('aria-busy','false');
  await expect(important).toHaveAttribute('aria-pressed','true');
  const acknowledged=(await (await request.get('/api/news/ui-000/detail')).json());
  expect(acknowledged.read_at).toBeTruthy();
  expect(acknowledged.read_later_done_at).toBe(before.read_later_done_at);
  const scroll=await page.locator('#reportScrollArea').evaluate(node=>node.scrollTop);
  await details.locator('[data-source-item="ui-000"]').click();
  await expect(page.locator('#detailPanelFeed [data-state="important"]')).toHaveAttribute('aria-pressed','true');
  await page.keyboard.press('m');
  expect((await (await request.get('/api/news/ui-000/detail')).json()).read_at).toBe(acknowledged.read_at);
  await page.locator('#detailPanelFeed [data-state="important"]').click();
  await page.locator('#topicReaderBackBtn').click();
  await expect(important).toHaveAttribute('aria-pressed','false');
  expect(await page.locator('#reportScrollArea').evaluate(node=>node.scrollTop)).toBe(scroll);
  expect((await (await request.get('/api/news/ui-000/detail')).json()).read_at).toBe(acknowledged.read_at);
  await important.click({clickCount:3}); await expect(important).toHaveAttribute('aria-busy','false');
  const state=(await (await request.get('/api/news/ui-000/detail')).json());
  await expect(important).toHaveAttribute('aria-pressed',String(!!state.important_at));
  const later=details.locator('[data-source-state="read_later"][data-source-id="ui-000"]');
  await later.click(); await expect(later).toHaveAttribute('aria-busy','false');
  const changed=(await (await request.get('/api/news/ui-000/detail')).json());
  expect(changed.read_at).toBeTruthy(); expect(changed.read_later_at).toBeTruthy();
  // News cards and reports use the same two flags in both directions, including reload.
  if (await important.getAttribute('aria-pressed') !== 'true') await important.click();
  await expect(important).toHaveAttribute('aria-busy','false');
  await page.locator('#navFeedBtn').click();
  await page.locator('#feedColFeed [data-filter="all"]').click();
  await page.locator('#feedSearchInput').fill('美联储');
  const card=page.locator('#feedCardList [data-id="ui-000"]');
  await expect(card.locator('[data-state="important"]')).toHaveAttribute('aria-pressed','true');
  await expect(card.locator('[data-state="read_later"]')).toHaveAttribute('aria-pressed','true');
  await card.locator('[data-state="important"]').click();
  await card.locator('[data-state="read_later"]').click();
  await expect(card.locator('[aria-busy="true"]')).toHaveCount(0);
  await openReports(page); await page.locator('.report-sources summary').first().click();
  await expect(important).toHaveAttribute('aria-pressed','false');
  await expect(later).toHaveAttribute('aria-pressed','false');
  await page.reload(); await openReports(page); await page.locator('.report-sources summary').first().click();
  await expect(important).toHaveAttribute('aria-pressed','false');
  await expect(later).toHaveAttribute('aria-pressed','false');
});

for(const width of [390,1440]) test('Agent 面板直接切换模型与推理，保留历史且不修改默认设置 '+width,async({page,request})=>{
  await page.setViewportSize({width,height:900});
  const original=await (await request.get('/api/settings')).json();
  await page.goto('/'); await openReports(page); await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#agentDock [role="combobox"]')).toHaveCount(0);
  await openAgentModels(page);
  await choosePicker(page,'Agent Runtime','Pi');
  await expect(page.getByRole('combobox',{name:'Agent 模型',exact:true})).toBeEnabled();
  await choosePicker(page,'Agent 模型','comparison-model · test');
  await expect(page.locator('#agentRuntimeBadge')).toContainText('comparison-model');
  await expect(page.getByRole('combobox',{name:'Agent 推理程度',exact:true})).toBeEnabled();
  await choosePicker(page,'Agent 推理程度','high');
  await expect.poll(async()=> (await (await request.get('/api/news/report:report-evening/agent/session')).json()).session.reasoning_effort).toBe('high');
  await page.locator('[data-agent-model-close]').click();
  await expect(page.locator('#agentModelTrigger')).toHaveAttribute('title','当前会话模型：comparison-model · high');
  await expect(page.locator('#agentModelTrigger')).toHaveText('');
  await page.locator('#agentPromptInput').fill('选择后的问题'); await page.locator('#agentSendBtn').click();
  await expect(page.locator('#agentChatStream .user')).toContainText('选择后的问题');
  await expect(page.locator('#agentModelTrigger')).toBeDisabled();
  const session=(await (await request.get('/api/news/report:report-evening/agent/session')).json());
  expect(session.jobs[0].model).toBe('comparison-model');
  await page.locator('#agentSendBtn').click();
  await openAgentModels(page);
  await expect(page.getByRole('combobox',{name:'Agent Runtime',exact:true})).toBeEnabled();
  await choosePicker(page,'Agent Runtime','Codex');
  await expect(page.getByRole('combobox',{name:'Agent 模型',exact:true})).toBeEnabled();
  await choosePicker(page,'Agent 模型','ui-catalog-a');
  await expect(page.locator('#agentRuntimeBadge')).toContainText('ui-catalog-a');
  await expect(page.locator('#agentChatStream .user')).toContainText('选择后的问题');
  const settings=await (await request.get('/api/settings')).json();
  expect(settings.agent).toEqual(original.agent);
  expect(settings.llm.pi_chat).toEqual(original.llm.pi_chat);
  expect(settings.feature_models).toEqual(original.feature_models);
  // Nested menus, Escape and outside presses close only the relevant surface.
  await page.getByRole('combobox',{name:'Agent 模型',exact:true}).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#agentModelPopover')).toBeVisible();
  await expect(page.getByRole('listbox')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#agentModelPopover')).toBeHidden();
  await expect(page.locator('#agentModelTrigger')).toBeFocused();
  await openAgentModels(page);
  await page.locator('#agentPromptInput').click();
  await expect(page.locator('#agentModelPopover')).toBeHidden();
  await expect(page.locator('#agentDock')).not.toHaveClass(/minimized/);
  await expect(page.locator('#agentPromptInput')).not.toBeFocused();
  await page.locator('#agentPromptInput').click();
  await expect(page.locator('#agentPromptInput')).toBeFocused();
});

for(const width of [390,1440]) for(const theme of ['light','dark','system-light','system-dark','eink']) test('日报来源与 Agent 主题字号 '+width+' '+theme,async({page})=>{
  await page.setViewportSize({width,height:900}); await page.emulateMedia({colorScheme:theme==='system-dark'?'dark':'light'});
  await page.goto('/'); await chooseTheme(page,theme.startsWith('system')?'system':theme); await openReports(page);
  const metadata=page.locator('#reportContent .report-masthead .article-meta-bottom').last();
  await expect(metadata).toContainText('取材 120 条');
  await expect(metadata).toContainText('收录 2 条');
  for(const scale of [.9,1,1.15,1.3]) {
    await page.evaluate(scale=>document.documentElement.style.setProperty('--reading-scale',String(scale)),scale);
    expect(await metadata.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  }
  const readButton=page.locator('#markReportReadBtn'), shareButton=page.locator('#shareReportBtn');
  await expect(readButton).toBeEnabled();
  const buttonSize=await readButton.boundingBox();
  expect(buttonSize.height).toBe((await shareButton.boundingBox()).height);
  await shareButton.click();
  const sharePanel=page.getByRole('dialog',{name:'分享报告'});
  await expect(sharePanel.getByRole('radio',{name:'完整报告（附来源）'})).toBeFocused();
  const downloadButton=sharePanel.getByRole('button',{name:'下载 Markdown'});
  await expect(downloadButton).toBeInViewport();
  await downloadButton.focus();
  await page.keyboard.press(',');
  await expect(downloadButton).toBeFocused();
  await page.screenshot({path:`.ui-artifacts/report-share-${width}-${theme}.png`});
  expect(await sharePanel.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sharePanel).toBeHidden();
  await expect(shareButton).toBeFocused();
  await readButton.focus(); await expect(readButton).toBeFocused();
  await page.locator('.report-sources summary').first().click();
  await page.getByRole('combobox',{name:'阅读字号',exact:true}).click(); await page.getByRole('option',{name:/特大/}).click();
  expect((await readButton.boundingBox()).height).toBe(buttonSize.height);
  await expect(readButton).toBeInViewport();
  expect(await page.locator('#detailPanelReports .detail-toolbar').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await expect(page.locator('.report-sources[open] [data-source-state="important"]').first()).toBeVisible();
  const source=page.locator('.report-sources[open] .reader-source-open').first();
  await expect(source).toHaveCSS('text-decoration-line','none');
  await source.hover(); await expect(source).toHaveCSS('text-decoration-line','none');
  expect(await page.locator('#reportContent').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.screenshot({path:'.ui-artifacts/v046-sources-'+width+'-'+theme+'.png'});
  await readButton.click();
  await expect(readButton).toHaveClass(/is-complete/);
  await expect(readButton).toHaveText('已完成');
  await expect(readButton).toHaveCSS('opacity','1');
  await expect(readButton.locator('svg')).toBeVisible();
  await expect(page.locator('#reportContent [data-report-read-badge]')).toBeVisible();
  await expect(page.locator('[data-report-id="report-evening"] [data-report-read-badge]')).not.toHaveAttribute('hidden');
  expect(await contrast(readButton)).toBeGreaterThanOrEqual(4.5);
  expect(await contrast(page.locator('#reportContent [data-report-read-badge]'))).toBeGreaterThanOrEqual(4.5);
  expect(await page.locator('#detailPanelReports .detail-toolbar').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.screenshot({path:'.ui-artifacts/report-read-complete-'+width+'-'+theme+'.png'});
  await page.locator('#agentDockToggleBtn').click();
  await expect(page.locator('#agentModelTrigger')).toBeEnabled();
  await expect(page.locator('#agentDock [role="combobox"]')).toHaveCount(0);
  await expect(page.locator('#agentPromptInput')).toHaveAttribute('rows','1');
  await expect(page.locator('#agentModelTrigger')).toHaveText('');
  const input=await page.locator('#agentPromptInput').boundingBox(), send=await page.locator('#agentSendBtn').boundingBox(), model=await page.locator('#agentModelTrigger').boundingBox();
  expect(send.height).toBe(40);
  expect(send.width).toBe(40);
  await page.locator('#agentPromptInput').fill('第一行\n第二行\n第三行\n第四行');
  await expect.poll(async()=>(await page.locator('#agentPromptInput').boundingBox()).height).toBeGreaterThan(input.height);
  const grownSend=await page.locator('#agentSendBtn').boundingBox(), grownModel=await page.locator('#agentModelTrigger').boundingBox(), grownInput=await page.locator('#agentPromptInput').boundingBox();
  expect([grownSend.width,grownSend.height]).toEqual([40,40]);
  expect(Math.abs(grownSend.y+grownSend.height-grownInput.y-grownInput.height)).toBeLessThan(1);
  expect(Math.abs(grownModel.y+grownModel.height-grownInput.y-grownInput.height)).toBeLessThan(1);
  await page.screenshot({path:'.ui-artifacts/agent-bottom-'+width+'-'+theme+'.png'});
  await page.locator('#agentPromptInput').fill('');
  expect(model.width).toBeLessThanOrEqual(32);
  expect(model.x).toBeGreaterThan(input.x+input.width);
  expect(model.x+model.width).toBeLessThan(send.x);
  expect(Math.abs(model.y+model.height-send.y-send.height)).toBeLessThan(1);
  expect(await page.locator('#agentModelControls').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.screenshot({path:'.ui-artifacts/v046-'+width+'-'+theme+'.png'});
  await openAgentModels(page);
  await expect(page.getByRole('combobox',{name:'Agent 模型',exact:true})).toBeEnabled();
  await expect(page.locator('[data-agent-model-close]')).toBeInViewport();
  expect(await page.locator('#agentModelPopover').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.screenshot({path:'.ui-artifacts/v046-models-'+width+'-'+theme+'.png'});
});

test('周报回复通知从新闻流进入正确报告并定位回复',async({page,request})=>{
  await request.post('/__test/reset-agent');
  const completed=await request.post('/__test/agent-complete',{data:{item_id:'report:report-weekly',answer:'周报中的独立回复'}});
  expect(completed.ok()).toBe(true);
  const job=(await completed.json()).job_id;
  await page.goto('/');
  await page.locator('#agentNotificationsBtn').click();
  await page.locator(`[data-open-notice="${job}"]`).click();
  await expect(page.locator('#detailPanelReports')).toHaveClass(/active/);
  await expect(page.locator('[data-report-kind="weekly"]')).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('#agentChatStream')).toContainText('周报中的独立回复');
  await expect.poll(async()=>(await (await request.get('/api/agent/notifications')).json()).notifications.length).toBe(0);
});

test('模型目录失败可重试，切换阅读目标恢复可用目录',async({page})=>{
  let fail=true;
  await page.route(/\/api\/news\/report(?:%3A|:)report-evening\/agent\/model-options/,async route=>{
    if(fail) await route.fulfill({status:503,json:{ok:false,error:'report_model_catalog_failed'}});
    else await route.continue();
  });
  await page.goto('/'); await openReports(page); await page.locator('#agentDockToggleBtn').click();
  await openAgentModels(page);
  await expect(page.locator('#agentModelPopover')).toContainText('模型目录读取失败');
  fail=false; await page.locator('[data-agent-model-retry]').click();
  await expect(page.getByRole('combobox',{name:'Agent 模型',exact:true})).toBeEnabled();
  await page.locator('[data-agent-model-close]').click();
  await page.locator('#agentDockToggleBtn').click();
  await page.locator('.report-sources summary').first().click();
  await page.locator('[data-source-item="ui-000"]').first().click();
  await page.locator('#agentDockToggleBtn').click();
  await openAgentModels(page);
  await expect(page.getByRole('combobox',{name:'Agent 模型',exact:true})).toBeEnabled();
  await expect(page.locator('#agentModelPopover')).not.toContainText('模型目录读取失败');
});

test('切换 Runtime 等待目录时阻止旧模型发送，完成后使用新选择',async({page})=>{
  let release, entered;
  const gate=new Promise(resolve=>release=resolve), entry=new Promise(resolve=>entered=resolve);
  await page.route(/\/agent\/model-options\?.*runtime=codex/,async route=>{entered(); await gate; await route.continue();});
  await page.goto('/'); await openReports(page); await page.locator('#agentDockToggleBtn').click();
  await page.locator('#agentPromptInput').fill('切换后再发送');
  await openAgentModels(page);
  await choosePicker(page,'Agent Runtime','Pi');
  await expect(page.locator('#agentRuntimeBadge')).toContainText('pi');
  await choosePicker(page,'Agent Runtime','Codex'); await entry;
  await expect(page.locator('#agentSendBtn')).toBeDisabled();
  release();
  await expect(page.locator('#agentRuntimeBadge')).toContainText('codex');
  await expect(page.locator('#agentSendBtn')).toBeEnabled();
  await expect(page.locator('#agentPromptInput')).toHaveValue('切换后再发送');
});

for (const width of [1440,1100,390]) test.describe('报告多引文 ' + width, () => {
  test.use({viewport:{width,height:880},isMobile:width<=920,hasTouch:width<=920});
  test('报告划词与对话划词能在同一轮引用并保留段落和消息 ID', async ({page}) => {
    const session = {id:'report-history',runtime:'pi',model:'fixture'};
    const messages = [{id:18,role:'assistant',status:'complete',content:'报告里的两项证据都需要交叉核实。'}];
    await page.route('**/api/news/*/agent/session',route => route.fulfill({json:{ok:true,session,messages,jobs:[],context_available:true}}));
    await page.goto('/'); await openReports(page);
    const text = await selectReportText(page), quoteButton = page.locator('#quoteAgentBtn');
    if (width <= 920) await quoteButton.tap(); else await quoteButton.click();
    const stream = page.locator('#agentChatStream'), draft = page.locator('#agentQuote');
    await stream.locator('.assistant p').evaluate(el => getSelection().selectAllChildren(el));
    const followup = page.locator('#agentQuoteSelection');
    if (width > 920) {
      await followup.focus();
      await followup.evaluate(() => getSelection().collapseToStart());
      await expect(followup).toBeEnabled();
      await followup.press('Enter');
      await expect(page.locator('#agentPromptInput')).toBeFocused();
    } else {
      await followup.tap();
      await expect(page.locator('#agentPromptInput')).not.toBeFocused();
    }
    await expect(draft.locator('.agent-quote-label')).toHaveText(['引用原文第 1 段','引用助手回复']);
    await checkReadingAppearances(page, async scale => {
      const layout = await draft.locator('blockquote').first().evaluate(node => {
        const style = getComputedStyle(node), host = node.parentElement;
        return [style.fontStyle, style.backgroundColor, style.borderLeftWidth, parseFloat(style.fontSize),
          parseFloat(style.getPropertyValue('--fs-meta')), host.scrollWidth - host.clientWidth,
          document.getElementById('agentPromptInput').getBoundingClientRect().bottom <= innerHeight];
      });
      expect(layout.slice(0,3)).toEqual(['italic','rgba(0, 0, 0, 0)','3px']);
      expect(layout[3]).toBeCloseTo(layout[4] * scale, 2);
      expect(layout[5]).toBeLessThanOrEqual(1); expect(layout[6]).toBe(true);
    });
    await page.route('**/api/news/*/agent/jobs', route => {
      const data = route.request().postDataJSON();
      return route.fulfill({json:{ok:true,session,jobs:[],context_available:true,
        messages:[...messages,{id:19,role:'user',status:'complete',content:data.question,quotes:data.quotes}]}});
    });
    await page.locator('#agentPromptInput').fill('核实两项证据');
    const sent = page.waitForRequest(req => req.url().endsWith('/agent/jobs') && req.method()==='POST');
    await page.locator('#agentSendBtn').click();
    expect((await sent).postDataJSON().quotes).toEqual([{text,source:'original',paragraph:1},{text:messages[0].content,source:'assistant_message',message_id:18}]);
    await expect(stream.locator('.user .agent-quote-label')).toHaveText(['引用原文第 1 段','引用助手回复']);
  });
});

for (const width of [390, 1440]) test('周月报本期主线、按日换行综述与简讯领起词支持高亮和分享 ' + width, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await request.post('/__test/reports', { data: { linked_sources: true, briefs: true, highlights: true, source_count: 120, generation_seconds: 125 } });
  const existing = (await (await request.get('/api/reports/report-monthly')).json()).report.reader;
  for (const row of existing.highlight_surfaces.original.highlights) await request.delete('/api/news/report:report-monthly/highlights/' + row.id);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedMonthly = text; } } }));
  await page.goto('/');
  await openNavigation(page);
  await page.locator('#navReportsBtn').click();
  await page.locator('[data-report-id="report-evening"]').click();
  await expect(page.locator('#reportProse .report-highlights')).toHaveCount(0);
  await expect(page.locator('section[aria-labelledby="report-briefs"] strong').first()).toHaveText('次重点');
  if (width <= 920) await page.locator('#mobileReaderBackBtn').click();
  await page.locator('[data-report-kind="monthly"]').click();
  await page.locator('[data-report-id="report-monthly"]').click();
  const highlights = page.locator('#reportProse .report-highlights');
  await expect(highlights).toBeVisible();
  await expect(highlights.locator('.article-body li')).toHaveCount(2);
  const roundup = page.locator('#reportProse .report-section').nth(1).locator('p').nth(1);
  await expect(roundup.locator('strong')).toHaveText('其他算力与数据中心交易持续落地');
  await expect(roundup.locator('time.prose-date')).toHaveText(['2026-10-20', '2026-10-22']);
  await expect(roundup.locator('br')).toHaveCount(2);
  await roundup.scrollIntoViewIfNeeded();
  await roundup.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByRole('button', { name: '黄色高亮', exact: true }).click();
  await expect(roundup.locator('mark')).not.toHaveCount(0);
  const saved = (await (await request.get('/api/reports/report-monthly')).json()).report.reader;
  expect(saved.highlight_surfaces.original.highlights[0].selected_text).toBe(
    '其他算力与数据中心交易持续落地：\n2026-10-20，迪拜伙伴签约AI数据中心协议；\n2026-10-22，数据中心运营商增持资产。'
  );
  await page.reload();
  await openNavigation(page);
  await page.locator('#navReportsBtn').click();
  await page.locator('[data-report-kind="monthly"]').click();
  await page.locator('[data-report-id="report-monthly"]').click();
  await expect(page.locator('#reportProse .report-section').nth(1).locator('p').nth(1).locator('mark')).not.toHaveCount(0);
  const reloadedRoundup = page.locator('#reportProse .report-section').nth(1).locator('p').nth(1);
  const expectedMultiline = '其他算力与数据中心交易持续落地：\n2026-10-20，迪拜伙伴签约AI数据中心协议；\n2026-10-22，数据中心运营商增持资产。';
  await reloadedRoundup.locator('mark').first().click();
  await page.locator('#quoteAgentBtn').click();
  await expect(page.locator('#agentQuote blockquote').first()).toContainText(expectedMultiline);
  await page.locator('#agentDockToggleBtn').click();
  await reloadedRoundup.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByRole('button', { name: '递给个人助手' }).click();
  await expect(page.locator('#personalAssistantQuote p').last()).toHaveText(expectedMultiline);
  await page.locator('#personalAssistantBtn').click();
  await page.getByRole('button', { name: '分享', exact: true }).click();
  await page.getByRole('dialog', { name: '分享报告' }).getByRole('button', { name: '复制全文' }).click();
  const copied = await page.evaluate(() => window.copiedMonthly);
  expect(copied).toContain('本期主线');
  expect(copied).toContain('全期主线聚焦存储试产与算力基建落地。');
  expect(copied).toContain('2026-10-20，迪拜伙伴签约AI数据中心协议；\n2026-10-22，数据中心运营商增持资产。');
  for (const theme of ['light', 'dark', 'system', 'eink']) {
    await chooseTheme(page, theme);
    expect(await page.locator('#reportContent').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
});
