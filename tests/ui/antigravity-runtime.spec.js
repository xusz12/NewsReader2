import {test, expect} from '@playwright/test';
import {choosePicker, chooseTheme, openSettings, openSettingsItem} from './helpers.js';

for (const width of [390, 1440]) test('文章问答按需刷新并使用 Gemini 模型 ' + width, async ({page, request}) => {
  const original = await (await request.get('/api/settings')).json();
  const model = {provider:'antigravity',value:'gemini-qa',label:'Gemini QA',reasoning_efforts:['low','high']};
  const chat = page.locator('[data-model-feature="chat"]');
  let refreshed = false;
  await page.route('**/api/settings/models', async route => {
    const body = route.request().postDataJSON();
    if (body.runtime !== 'antigravity') return route.continue();
    if (body.refresh) refreshed = true;
    await route.fulfill({json:{ok:true,catalog:{
      options:refreshed ? [model] : [], notice:refreshed ? '已读取 Gemini 模型。' : '请刷新模型目录。'
    }}});
  });
  await page.route('**/api/settings/connection-test', async route => {
    expect(route.request().postDataJSON()).toMatchObject({
      runtime:'antigravity',antigravity:{provider:'antigravity',model:model.value,reasoning_effort:'high'}
    });
    await route.fulfill({json:{ok:true,status:'success',message:'本次模型请求成功。',elapsed_ms:12}});
  });
  try {
    await page.setViewportSize({width,height:900});
    await page.goto('/');
    await openSettings(page);
    await openSettingsItem(page, 'models');
    await choosePicker(page, 'Runtime', 'Antigravity (AGY)', 'chat');
    await expect(page.locator('#modelsNotice')).toContainText('请刷新模型目录');
    await expect(chat.getByRole('combobox',{name:'服务商',exact:true})).toHaveCount(0);
    await expect(page.locator('#testConnectionBtn')).toBeDisabled();
    expect(refreshed).toBe(false);
    await page.locator('#refreshModelsBtn').click();
    await choosePicker(page, '模型', 'Gemini QA', 'chat');
    await choosePicker(page, '推理强度', 'high', 'chat');
    await page.locator('#testConnectionBtn').click();
    await expect(page.locator('#connTestTerminal')).toContainText('本次模型请求成功');
    for (const feature of ['topics','summaries','recommendations']) {
      await expect(page.locator(`[data-model-feature="${feature}"] option[value="antigravity"]`)).toHaveCount(1);
    }
    await expect(page.locator('[data-model-feature^="reports"] option[value="antigravity"]')).toHaveCount(2);
    await expect(page.locator('select[name="llm.translation.fallback_runtime"] option[value="antigravity"]')).toHaveCount(1);
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
    const saved = await (await request.get('/api/settings')).json();
    expect(saved.agent.antigravity).toMatchObject({provider:'antigravity',model:model.value,reasoning_effort:'high'});
    expect(saved.agent.runtime).toBe('antigravity');
    expect(saved.feature_models).toEqual(original.feature_models);
    for (const [theme,scheme] of [['light','light'],['dark','dark'],['system','dark'],['eink','light']]) {
      await page.emulateMedia({colorScheme:scheme});
      await chooseTheme(page,theme);
      await expect(chat.getByRole('combobox',{name:'模型',exact:true})).toHaveText('Gemini QA');
      expect(await chat.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    }
  } finally {
    const restored = await request.put('/api/settings', {data:{agent:original.agent,feature_models:original.feature_models}});
    expect(restored.ok(), await restored.text()).toBe(true);
  }
});

test('总结、主题、推荐规则及翻译后备独立保存 Antigravity 选择', async ({page,request}) => {
  const original = await (await request.get('/api/settings')).json();
  const selections = {summaries:'low',topics:'high',recommendations:'low'};
  try {
    await page.goto('/');
    await openSettings(page);
    await openSettingsItem(page,'catchup');
    for (const [feature,effort] of Object.entries(selections)) {
      await choosePicker(page,'Runtime','Antigravity (AGY)',feature);
      await choosePicker(page,'模型','Gemini QA',feature);
      await choosePicker(page,'推理强度',effort,feature);
    }
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
    await openSettingsItem(page,'report-models');
    for (const feature of ['reports','reports_periodic']) {
      await choosePicker(page,'Runtime','Antigravity (AGY)',feature);
      await choosePicker(page,'模型','Gemini 4 Hydrogen',feature);
      await choosePicker(page,'推理强度','low',feature);
    }
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
    await openSettingsItem(page,'translation');
    await choosePicker(page,'翻译后备运行时','Antigravity (AGY)');
    await expect(page.locator('#translationRouteDescription')).toContainText('Antigravity (AGY)');
    await page.locator('#settingsSaveBtn').click();
    await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
    const saved = await (await request.get('/api/settings')).json();
    for (const [feature,effort] of Object.entries(selections)) {
      expect(saved.feature_models[feature]).toMatchObject({runtime:'antigravity',antigravity:{model:'gemini-qa',reasoning_effort:effort}});
    }
    expect(saved.llm.translation.fallback_runtime).toBe('antigravity');
    for (const feature of ['reports','reports_periodic']) {
      expect(saved.feature_models[feature]).toMatchObject({runtime:'antigravity',antigravity:{model:'gemini-4-hydrogen',reasoning_effort:'low'}});
    }
    expect(saved.agent).toEqual(original.agent);
  } finally {
    const restored = await request.put('/api/settings',{data:{feature_models:original.feature_models,llm:original.llm}});
    expect(restored.ok(),await restored.text()).toBe(true);
  }
});
