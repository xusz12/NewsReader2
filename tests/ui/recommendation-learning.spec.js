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
  const saved = await request.put('/api/settings',{data:{recommendations:{enabled:true},recommendation_pinned:pinned}});
  expect(saved.ok()).toBeTruthy();
});
test.afterEach(async ({request}) => {
  await fixture(request,'reset');
  await request.put('/api/settings',{data:{recommendations:original.recommendations,recommendation_pinned:original.recommendation_pinned}});
});

for (const width of [390,1440]) test('双月学习、草稿确认、纯学习推荐与历史回退 '+width,async({page,request})=>{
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
    await button('立即学习').click();
    await expect(host.locator('[data-learning-job]')).toContainText('等待学习');
    expect((await fixture(request,'run')).ok()).toBeTruthy();
    await page.locator('#recommendationRefreshBtn').click();
    await expect(host.locator('[data-learning-draft]')).toBeVisible();
  };
  await learn();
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
  await expect(pending).toHaveText(/^[1-9]\d*$/);
  expect((await observed(request)).active.version).toBe(first);
  await request.post('/__test/recommendation-results',{data:{ids:['ui-001']}});
  const matched=await (await request.get('/api/news?collection=feed&read_filter=unread&recommended=1')).json();
  expect(matched.items.map(row=>row.id)).toContain('ui-001');
  await learn();
  await button('放弃草稿').click();
  await answerConfirm(page);
  await expect(host.locator('[data-learning-draft]')).toBeHidden();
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
  await indicator.press('Enter');
  await page.locator('#taskProgressLearning [data-task-id]').click();
  await expect(page.locator('#settingsCategory-recommendations')).toHaveAttribute('aria-current','true');
  await expect(page.locator('#recommendationLearning')).toContainText('等待学习');
});
