import {test,expect} from '@playwright/test';
import {answerConfirm,openSettings,openSettingsItem,chooseTheme,choosePicker} from './helpers.js';

const fixture = (request,action) => request.post('/__test/recommendation-learning',{data:{action}});
const observed = async request => (await request.get('/api/recommendations/learning')).json();
const pinned = {interests:[],exclusions:[]};
let original;
test.beforeEach(async ({request}) => {
  original = await (await request.get('/api/settings')).json();
  await fixture(request,'reset');
  await fixture(request,'seed');
  const saved = await request.put('/api/settings',{data:{recommendations:{enabled:true,learning_interval_months:2},recommendation_pinned_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, recommendation_pinned:pinned}});
  expect(saved.ok()).toBeTruthy();
});
test.afterEach(async ({request}) => {
  await fixture(request,'reset');
  await request.put('/api/settings',{data:{recommendations:original.recommendations,recommendation_pinned_base:(await (await request.get('/api/recommendations/pinned')).json()).edit_base, recommendation_pinned:original.recommendation_pinned}});
});

for (const [width,interval] of [[390,3],[1440,1]]) test('自动学习间隔的撤销、保存和排期刷新 '+width,async({page,request})=>{
  expect((await fixture(request,'overdue')).ok()).toBeTruthy();
  await page.setViewportSize({width,height:900});
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const host=page.locator('#recommendationLearning');
  const picker=host.getByRole('combobox',{name:'自动学习间隔'});
  const schedule=host.locator('[data-learning-schedule]');
  const save=page.locator('#settingsSaveBtn');
  await expect(host.getByRole('heading',{name:'自动规则学习'})).toBeVisible();
  await expect(picker).toHaveText('每 2 个月');
  await expect(schedule).toContainText('下次自动学习');
  const previous=await schedule.innerText();
  await picker.click();
  await expect(page.getByRole('listbox',{name:'自动学习间隔'}).getByRole('option')).toHaveText(['每 1 个月','每 2 个月','每 3 个月']);
  await page.getByRole('option',{name:'每 1 个月',exact:true}).click();
  await page.locator('#settingsResetBtn').click();
  await expect(picker).toHaveText('每 2 个月');
  await expect(save).toBeHidden();
  await expect(schedule).toHaveText(previous);

  await choosePicker(page,'自动学习间隔',`每 ${interval} 个月`);
  await expect(schedule).toHaveText(previous);
  const saveRequest=page.waitForRequest(request=>request.method()==='PUT' && request.url().endsWith('/api/settings'));
  const nextState=page.waitForResponse(response=>response.url().endsWith('/api/recommendations/learning'));
  await save.click();
  expect((await saveRequest).postDataJSON().recommendations).toEqual({learning_interval_months:interval});
  const {schedule:{next_at}}=await (await nextState).json();
  await expect(schedule).toContainText(next_at.slice(0,10).replaceAll('-','/')+' 08:00');
  await expect(schedule).not.toHaveText(previous);
  await expect(save).toBeHidden();
  const saved=await (await request.get('/api/settings')).json();
  expect(saved.recommendations.learning_interval_months).toBe(interval);
});

test('推荐开关和学习间隔分别保存，保留其他设备的修改',async({page,request})=>{
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const toggle=page.getByRole('switch',{name:'启用新闻推荐'});
  const save=async(local,remote)=>{
    expect((await request.put('/api/settings',{data:{recommendations:remote}})).ok()).toBeTruthy();
    const savedResponse=page.waitForResponse(response=>response.request().method()==='PUT' && response.url().endsWith('/api/settings'));
    await page.locator('#settingsSaveBtn').click();
    const response=await savedResponse;
    expect(response.request().postDataJSON().recommendations).toEqual(local);
    expect((await response.json()).recommendations).toEqual({...local,...remote});
  };
  await toggle.uncheck();
  await save({enabled:false},{learning_interval_months:3});
  await expect(page.getByRole('combobox',{name:'自动学习间隔'})).toHaveText('每 3 个月');
  await choosePicker(page,'自动学习间隔','每 1 个月');
  await save({learning_interval_months:1},{enabled:true});
  await expect(toggle).toBeChecked();
});

test('设置搜索定位新闻推荐且定期学习不占用手动草稿',async({page,request})=>{
  await fixture(request,'overdue');
  expect(await (await fixture(request,'run')).json()).toEqual({ok:true});
  await page.goto('/');
  await openSettings(page);
  await page.locator('#settingsSearchInput').fill('重新学习 自动学习间隔 每月 双月 每季度');
  await page.locator('#settingsSearchResults [data-result="recommendations"]').click();
  await expect(page.locator('[data-learning-job]')).toContainText(/定期学习完成|已跳过/);
  await expect(page.locator('[data-learning-draft]')).toBeHidden();
});

for (const width of [390,1440]) test('重新学习、草稿确认、纯学习推荐与历史回退 '+width,async({page,request})=>{
  await page.setViewportSize({width,height:900});
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const host=page.locator('#recommendationLearning');
  const pending=page.locator('#recommendationSettings [data-recommendation-count="pending"]');
  const button=name=>host.getByRole('button',{name,exact:true});
  await button('暂停自动学习').click();
  await expect(host).toContainText('自动学习已暂停');
  const learn=async()=>{
    await button('重新学习').click();
    await expect(host.locator('[data-learning-job]')).toContainText('等待学习');
    await expect(button('重新学习')).toBeDisabled();
    expect((await fixture(request,'run')).ok()).toBeTruthy();
    await page.locator('#recommendationRefreshBtn').click();
    await expect(host.locator('[data-learning-draft]')).toContainText('重新学习草稿');
  };
  await learn();
  const progress=host.locator('[data-learning-job]');
  await expect(progress).not.toContainText('个事件');
  const draftBox=host.locator('[data-learning-draft]');
  await expect(draftBox).toContainText('未标记对照');
  expect((await draftBox.innerText()).match(/核电技术取得进展/g)).toHaveLength(1);
  for(const [theme,scheme,size] of [['light','light','small'],['dark','dark','standard'],['system','dark','large'],['eink','light','extra-large']]){
    await page.emulateMedia({colorScheme:scheme});
    await chooseTheme(page,theme);
    await page.evaluate(value=>{document.documentElement.dataset.fontSize=value;},size);
    await expect(host.locator('[data-learning-draft]')).toContainText('多个独立事件获得标记');
    expect(await host.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
  }
  const first=(await observed(request)).draft.version;
  await expect(pending).toHaveText('0');
  await button('启用草稿').click();
  await answerConfirm(page);
  await expect(host.locator('[data-learning-active]')).toContainText('核电技术取得进展');
  await expect(progress).not.toContainText('草稿已生成');
  await expect(pending).toHaveText(/^[1-9]\d*$/);
  expect((await observed(request)).active.version).toBe(first);
  await request.post('/__test/recommendation-results',{data:{ids:['ui-001']}});
  const matched=await (await request.get('/api/news?collection=feed&read_filter=unread&recommended=1')).json();
  expect(matched.items.map(row=>row.id)).toContain('ui-001');
  await learn();
  expect((await fixture(request,'legacy-draft')).ok()).toBeTruthy();
  await page.locator('#recommendationRefreshBtn').click();
  await expect(host.locator('[data-learning-draft]')).toContainText('旧版手动学习草稿');
  await button('放弃草稿').click();
  await answerConfirm(page);
  await expect(host.locator('[data-learning-draft]')).toBeHidden();
  await expect(progress).not.toContainText('草稿已生成');
  await host.getByText('历史版本',{exact:true}).click();
  await button('退回仅用固定喜好').click();
  await answerConfirm(page);
  await expect(host.locator('[data-learning-active]')).toBeHidden();
  await expect(pending).toHaveText('0');
  await button('回退到此版本').click();
  await answerConfirm(page);
  await expect(host.locator('[data-learning-active]')).toBeVisible();
  await expect(pending).toHaveText(/^[1-9]\d*$/);
  await button('恢复自动学习').click();
  await expect(host).toContainText('下次自动学习');
  await page.locator(width<=920?'#mobNavFeed':'#closeSettingsBtn').click();
  await page.locator('[data-category=recommended]').click();
  await request.post('/__test/recommendation-results',{data:{ids:['ui-001']}});
  await page.reload();
  await page.locator('[data-category=recommended]').click();
  await expect(page.locator('#feedCardList .news-card').first()).toHaveAttribute('data-id','ui-001');
});

test('独立学习模型卡片、目录刷新、连接与设置草稿',async({page,request})=>{
  const config={...original.feature_models.recommendations,runtime:'codex',codex:{model:'ui-catalog-a',sandbox:'read-only'}};
  try{
    expect((await request.put('/api/settings',{data:{feature_models:{recommendations:config}}})).ok()).toBeTruthy();
    await page.goto('/');
    await openSettings(page);
    await openSettingsItem(page,'recommendation-model');
    await expect(page.locator('#recommendationModelSettings')).toContainText('推荐规则学习模型');
    await page.locator('#refreshModelsBtn-recommendations').click();
    await expect(page.locator('#modelsNotice-recommendations')).toContainText('刷新');
    await choosePicker(page,'模型','ui-catalog-b','recommendations');
    await page.locator('#settingsResetBtn').click();
    await expect(page.locator('#recommendationModelSettings').getByRole('combobox',{name:'模型',exact:true})).toHaveText('ui-catalog-a');
    await page.locator('#refreshModelsBtn-recommendations').click();
    await expect(page.locator('#modelsNotice-recommendations')).toContainText('刷新');
    await choosePicker(page,'模型','ui-catalog-b','recommendations');
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsDraftStatus')).toBeEmpty();
    const saved=await (await request.get('/api/settings')).json();
    expect(saved.feature_models.recommendations.codex.model).toBe('ui-catalog-b');
    expect(saved.feature_models.reports_periodic).toEqual(original.feature_models.reports_periodic);
    await page.route('**/api/settings/connection-test',route=>route.fulfill({json:{status:'success',message:'连接成功',elapsed_ms:1}}));
    await page.locator('#testConnectionBtn-recommendations').click();
    await expect(page.locator('#connTestTerminal-recommendations')).toContainText('[SUCCESS]');
  }finally{
    const prior=original.feature_models.recommendations;
    const restored=await request.put('/api/settings',{data:{feature_models:{recommendations:{
      ...prior,pi:{...prior.pi,reasoning_effort:prior.pi.reasoning_effort || ''}}}}});
    expect(restored.ok(),await restored.text()).toBeTruthy();
  }
});

test('任务进度直接进入推荐学习设置',async({page,request})=>{
  expect((await request.post('/api/recommendations/learn')).status()).toBe(202);
  await page.goto('/');
  const indicator=page.locator('#classificationProgressIndicator');
  await expect(indicator).toBeVisible();
  await expect(page.locator('#taskProgressSummary')).toContainText('等待学习');
  await indicator.press('Enter');
  await expect(indicator).toHaveAttribute('aria-expanded','true');
  await page.locator('#taskProgressLearning [data-task-id]').click();
  await expect(page.locator('#settingsCategory-recommendations')).toHaveAttribute('aria-current','true');
  await expect(page.locator('#recommendationLearning')).toContainText('等待学习');
});

for (const width of [320,1440]) test('自动调整按需显示依据和撤回的生效版本 '+width,async({page})=>{
  await page.setViewportSize({width,height:810});
  let reverted;
  await page.route('**/api/recommendations/learning',async route=>{
    const result=await (await route.fetch()).json();
    result.automatic=reverted ? {status:'withdrawn'} : {status:'important',at:'2026-12-12T08:00:00+08:00',restore:'pinned-only',
      change:{reason:'查证影响',before:{rule:'入选门槛',weight:0.6},after:{rule:'入选门槛',weight:0.57},
        evidence:[{title:'沿海发电项目完成首批交付'}]},
      counts:{events:8,important:3,important_before:1,important_after:3,gained:2,inventory:40,inventory_before:20,inventory_after:21},
      held:6,validation:0,prepared:0};
    if (!reverted) result.active={version:'auto1',learned:{interests:[],exclusions:[],policy:{threshold:.57}}};
    await route.fulfill({json:result});
  });
  await page.route('**/api/recommendations/rules/pinned-only/activate',route=>{
    reverted=route.request().postDataJSON();
    return route.fulfill({json:{ok:true}});
  });
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const block=page.locator('[data-learning-automatic]');
  await expect(block.locator('summary')).toContainText('找回重要进展');
  await expect(block.locator('p').first()).toBeHidden();
  await block.locator('summary').press('Enter');
  await expect(block).toContainText('沿海发电项目完成首批交付');
  await expect(block).toContainText('覆盖从 1 个变为 3 个');
  const undo=block.getByRole('button',{name:'撤回本次调整'});
  await expect(undo).toBeVisible();
  expect(await block.evaluate(n=>n.scrollWidth<=n.clientWidth+1)).toBeTruthy();
  await undo.click();
  await answerConfirm(page);
  await expect.poll(()=>reverted).toEqual({expected_active:'auto1'});
  await expect(block.locator('summary')).toContainText('已撤回');
});


test('区分未读补评超额、服务退避与缺少阅读反馈',async({page})=>{
  let reason = 'inventory';
  await page.route('**/api/recommendations/learning',async route=>{
    const result=await (await route.fetch()).json();
    result.automatic={status:'waiting',wait_reason:reason,counts:{inventory:400,remaining:320}};
    await route.fulfill({json:result});
  });
  await page.setViewportSize({width:390,height:844});
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page,'recommendations');
  const block=page.locator('[data-learning-automatic]');
  await expect(block.locator('summary')).toContainText('等待未读补评量减少');
  await block.locator('summary').click();
  await expect(block).toContainText('320 个不同标题');
  await expect(block).not.toContainText('undefined');
  reason = 'retry';
  await page.locator('#recommendationRefreshBtn').click();
  await expect(block.locator('summary')).toContainText('稍后重试');
  reason = null;
  await page.locator('#recommendationRefreshBtn').click();
  await expect(block.locator('summary')).toContainText('等待新的阅读反馈');
});
