import { openSettingsItem, expandProvider, answerConfirm, choosePicker, chooseTheme, openSettings } from './helpers.js';
import { test, expect } from '@playwright/test';

const card = (page, provider) => page.locator(`[data-api-provider="${provider}"]`);
const action = (page, provider, name) => card(page, provider).locator(`[data-api-action="${name}"]`);
const terminal = (page, provider) => card(page, provider).locator('.terminal-box');
const providers = ['deepseek', 'opencode-go', 'jev', 'openai-decisions', 'gemini-decisions'];

async function setup(page, request, { configured = true, expand = true, configure } = {}) {
  const saved = await (await request.get('/api/settings')).json();
  for (const provider of providers) saved.api_status[provider] = { configured, masked_key: configured ? `${provider}••••1234` : '' };
  saved.llm.translation = {provider:'deepseek', model:'deepseek-saved', fallback_enabled:true, pi_fallback_enabled:true};
  saved.api_models = { jev: { model: 'jev-saved' }, 'opencode-go': { model: 'opencode-go-saved' } };
  saved.agent.runtime = 'codex';
  saved.agent.codex.model = 'chat-model';
  saved.agent.codex.reasoning_effort = '';
  saved.feature_models.reports = { runtime: 'pi', pi: { provider: 'opencode-go', model: 'report-model' }, codex: {} };
  configure?.(saved);
  await page.route('**/api/settings', route => route.request().method() === 'GET' ? route.fulfill({ json: saved }) : route.continue());
  await page.goto('/');
  await openSettings(page);
  await openSettingsItem(page, 'deepseek');
  if (expand) for (const id of providers) await expandProvider(page, id);
  return saved;
}

test('expanded provider sections, preserve independent drafts, and save only models', async ({ page, request }) => {
  await setup(page, request, {configured: false});
  await expect(page.locator('#settingsDetailTitle')).toHaveText('API 与运行环境');
  await expect(page.getByRole('combobox', { name: 'API 服务', exact: true })).toHaveCount(0);
  await expect(page.locator('#translationSettings [data-api-provider]')).toHaveCount(5);
  await expect(card(page, 'jev')).toBeVisible();
  await expect(page.locator('#translationSettings [name^="classification."]')).toHaveCount(0);
  for (const provider of ['deepseek', 'jev', 'opencode-go']) {
    await expect(card(page, provider)).toBeVisible();
    await card(page, provider).locator('input[name]').fill(`${provider}-draft`);
    await page.locator(`#${provider}Secret`).fill(`${provider}-secret-draft`);
    await expect(action(page, provider, 'translationTestBtn')).toBeDisabled();
  }
  await page.locator('#closeSettingsBtn').click();
  await openSettings(page);
  for (const provider of ['deepseek', 'jev', 'opencode-go']) {
    await expect(page.locator(`#${provider}Secret`)).toHaveValue(`${provider}-secret-draft`);
    await expect(card(page, provider).locator('input[name]')).toHaveValue(`${provider}-draft`);
  }
  const saving = page.waitForRequest(r => r.url().endsWith('/api/settings') && r.method() === 'PUT');
  await page.locator('#settingsSaveBtn').click();
  const body = (await saving).postDataJSON();
  expect(body.api_models).toEqual({ jev: { model: 'jev-draft' }, 'opencode-go': { model: 'opencode-go-draft' } });
  expect(body.llm.translation.model).toBe('deepseek-draft');
  expect(JSON.stringify(body)).not.toContain('secret-draft');
  await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
  expect((await (await request.get('/api/settings')).json()).api_models['opencode-go'].model).toBe('opencode-go-draft');
});

for (const provider of ['jev', 'opencode-go']) test(`${provider} key save and delete preserve other providers and model drafts`, async ({ page, request }) => {
  const saved = await setup(page, request, {configured: false});
  const calls = [];
  await page.route('**/api/settings/secrets/*', async route => {
    calls.push({ url: route.request().url(), method: route.request().method() });
    await route.fulfill({ json: { ...saved, api_status: { ...saved.api_status, [provider]: { configured: route.request().method() !== 'DELETE', masked_key: 'new-••••5678' } } } });
  });
  await card(page, 'deepseek').locator('input[name]').fill('deepseek-keep');
  await card(page, provider).locator('input[name]').fill('model-keep');
  await page.locator(`#${provider}Secret`).fill('isolated-test-secret');
  await action(page, provider, 'saveSecretBtn').click();
  await expect(card(page, provider).locator('.masked-secret')).toHaveText('new-••••5678');
  await expect(card(page, provider).locator('input[name]')).toHaveValue('model-keep');
  await expect(action(page, provider, 'translationTestBtn')).toBeEnabled();
  await action(page, provider, 'deleteSecretBtn').click();
  await expect(page.getByRole('dialog')).toContainText(`删除 ${provider === 'jev' ? 'Jev' : 'OpenCode Go 订阅'} 密钥`);
  await answerConfirm(page, false);
  expect(calls).toHaveLength(1);
  await action(page, provider, 'deleteSecretBtn').click();
  await answerConfirm(page);
  await expect(page.locator(`#${provider}Secret`)).toBeVisible();
  await expect(action(page, provider, 'translationTestBtn')).toBeDisabled();
  expect(calls.map(c => c.method)).toEqual(['PUT', 'DELETE']);
  expect(calls.every(c => c.url.endsWith(`/secrets/${provider}`))).toBe(true);
  await expect(card(page, 'deepseek').locator('input[name]')).toHaveValue('deepseek-keep');
});

test('late secret save preserves another provider input, focus and open model menu', async ({ page, request }) => {
  const saved = await setup(page, request, {configured: false});
  let pending;
  await page.route('**/api/settings/secrets/opencode-go', route => { pending = route; });
  await page.locator('#opencode-goSecret').fill('opencode-go-key-to-save');
  await action(page, 'opencode-go', 'saveSecretBtn').click();
  await expect.poll(() => !!pending).toBe(true);
  await page.locator('#deepseekSecret').fill('deepseek-keep-draft');
  await pending.fulfill({ json: { ...saved, api_status: { ...saved.api_status, 'opencode-go': { configured: true, masked_key: 'open••••saved' } } } });
  await expect(page.locator('#toast')).toContainText('OpenCode Go 订阅 密钥已保存');
  await expect(page.locator('#deepseekSecret')).toHaveValue('deepseek-keep-draft');
  await expect(page.locator('#deepseekSecret')).toBeFocused();
  await expect(page.locator('#opencode-goSecret')).toHaveCount(0);
  let modelRequest;
  await page.route('**/api/settings/apis/opencode-go/models', route => { modelRequest = route; });
  await action(page, 'opencode-go', 'translationModelsBtn').click();
  await expect.poll(() => !!modelRequest).toBe(true);
  const picker = card(page, 'deepseek').getByRole('combobox');
  await picker.scrollIntoViewIfNeeded();
  await picker.click();
  await modelRequest.fulfill({ json: { ok: true, catalog: { options: [{ value: 'new-model', source: 'official' }] } } });
  await expect(card(page, 'opencode-go')).toContainText('已获取 1 个模型');
  await expect(picker).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
});

test('translation providers explain what a passing connection test checked', async ({ page, request }) => {
  await setup(page, request);
  await page.route('**/api/settings/apis/*/test', route => route.fulfill({ json: {
    ok: true, message: '模型连接成功', model: route.request().postDataJSON().model, elapsed_ms: 12,
  } }));
  for (const provider of ['deepseek', 'opencode-go']) {
    const panel = card(page, provider);
    const testButton = panel.getByRole('button', { name: '测试连接', exact: true });
    await expect(terminal(page, provider)).toBeHidden();
    await testButton.click();
    await expect(terminal(page, provider)).toHaveText(`[PASS] 模型连接成功 · ${provider}-saved · 12ms · 仅验证连接`);
    await expect(testButton).toBeEnabled();
  }
});

async function captureProbes(page) {
  const calls = [];
  await page.route('**/api/settings/apis/*/test', route => {
    const provider = new URL(route.request().url()).pathname.split('/').at(-2);
    calls.push({provider, route, body: route.request().postDataJSON()});
  });
  return calls;
}

function passProbe(call, model = call.body.model, message = '模型连接成功') {
  return call.route.fulfill({json: {ok: true, message, model, elapsed_ms: 12}});
}

for (const width of [1440, 390]) test(`bulk API test identifies failures and incomplete configurations at ${width}px`, async ({page, request}) => {
  await page.setViewportSize({width, height: 844});
  const calls = await captureProbes(page);
  await setup(page, request, {expand: false, configure(saved) {
    saved.api_status['openai-decisions'].configured = false;
    saved.api_status['gemini-decisions'].configured = false;
    saved.api_models['opencode-go'].model = '';
  }});
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  if (await page.locator('#feedColSettings').evaluate(node => node.inert)) await page.locator('#settingsCategoryBackBtn').click();
  await page.locator('#settingsSearchInput').fill(width === 390 ? 'API连接测试' : '测试全部服务');
  await page.locator('[data-target="testAllApisBtn"]').click();
  await expect(button).toBeFocused();
  await expect(report).toBeHidden();
  expect(calls).toHaveLength(0);
  await button.press('Enter');
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => calls.length).toBe(2);
  expect(calls.map(call => call.provider).sort()).toEqual(['deepseek', 'jev']);
  const jev = calls.find(call => call.provider === 'jev');
  expect(jev.body).toEqual({model: 'jev-saved'});
  const message = '模型测试失败（HTTP 401）。密钥鉴权失败，请检查密钥是否有效。';
  await jev.route.fulfill({status: 502, json: {ok: false, error: 'api_test_failed', reason: 'authentication_failed', message}});
  await expect(report).toContainText('已完成 4/5');
  await expect(report).toContainText(message);
  await passProbe(calls.find(call => call.provider === 'deepseek'));
  await expect(report).toContainText('共 5 项服务，1 项通过，1 项连接失败，3 项未测试。');
  await expect(report).toContainText(`Jev · 连接失败 · ${message}`);
  await expect(report).toContainText('OpenCode Go 订阅 · 未测试 · 尚未选择或填写模型');
  await expect(report).toContainText('OpenAI Decisions · 未测试 · 未配置 API 密钥');
  await expect(report).toHaveAttribute('data-status', 'failed');
  await expect(button).toBeEnabled();
  await expect(page.locator('details[data-api-provider][open]')).toHaveCount(0);
  await expect(page.locator('#settingsSaveBtn')).toBeHidden();
  await expandProvider(page, 'jev');
  await expect(terminal(page, 'jev')).toHaveText(`[FAIL] ${message}`);
  await action(page, 'jev', 'translationTestBtn').click();
  await expect.poll(() => calls.length).toBe(3);
  await passProbe(calls[2]);
  await expect(report).toContainText('2 项通过，3 项未测试');
  await expect(report).not.toContainText('连接失败');
});

test('bulk API test shares in-flight requests and uses current models without saving drafts', async ({page, request}) => {
  const calls = await captureProbes(page), writes = [];
  page.on('request', req => {
    if (req.method() === 'PUT' && new URL(req.url()).pathname.startsWith('/api/settings')) writes.push(req.url());
  });
  await setup(page, request, {expand: false});
  await expandProvider(page, 'opencode-go');
  await card(page, 'opencode-go').locator('input[name]').fill('go-draft');
  await action(page, 'opencode-go', 'editSecretBtn').click();
  await page.locator('#opencode-goSecret').fill('unsaved-test-key');
  await action(page, 'opencode-go', 'translationTestBtn').click();
  await expect.poll(() => calls.length).toBe(1);
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  await button.click();
  await expect.poll(() => calls.length).toBe(5);
  expect(calls.map(call => call.provider).sort()).toEqual([...providers].sort());
  const models = {'opencode-go': 'go-draft', deepseek: 'deepseek-saved', jev: 'jev-saved', 'openai-decisions': '', 'gemini-decisions': ''};
  for (const call of calls) expect(call.body).toEqual({model: models[call.provider]});
  await expect(report).toContainText('已完成 0/5');
  await Promise.all(calls.map(call => passProbe(call, call.body.model || 'gpt-6-luna')));
  await expect(report).toHaveText('全部 5 项 API 服务连接成功。');
  await expect(report).toHaveAttribute('data-status', 'success');
  await expect(button).toBeEnabled();
  await expect(terminal(page, 'opencode-go')).toContainText('go-draft');
  await expect(page.locator('#opencode-goSecret')).toHaveValue('unsaved-test-key');
  await expect(page.locator('#settingsSaveBtn')).toBeEnabled();
  expect(writes).toEqual([]);
});

test('bulk API test reports every missing key and leaves unsaved credentials private', async ({page, request}) => {
  const calls = await captureProbes(page);
  await setup(page, request, {configured: false, expand: false});
  await expandProvider(page, 'deepseek');
  await page.locator('#deepseekSecret').fill('unsaved-test-key');
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  await button.click();
  await expect(report).toContainText('共 5 项服务，0 项通过，5 项未测试。');
  expect((await report.innerText()).match(/未配置 API 密钥/g)).toHaveLength(5);
  await expect(button).toBeEnabled();
  expect(calls).toHaveLength(0);
});

test('bulk API test reports independent transport and response errors and retries every service', async ({page, request}) => {
  const calls = await captureProbes(page);
  await setup(page, request, {expand: false});
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  await button.click();
  await expect.poll(() => calls.length).toBe(5);
  const byId = Object.fromEntries(calls.map(call => [call.provider, call]));
  await byId.deepseek.route.abort('connectionrefused');
  await byId.jev.route.fulfill({status: 504, json: {ok: false, error: 'api_test_timeout'}});
  await byId['openai-decisions'].route.fulfill({json: {ok: true}});
  await passProbe(byId['opencode-go']);
  await passProbe(byId['gemini-decisions'], 'gemini-decision-1');
  await expect(report).toContainText('2 项通过，3 项连接失败');
  await expect(report).toContainText('DeepSeek · 连接失败 · 网络请求失败');
  await expect(report).toContainText('Jev · 连接失败 · 模型连接测试超时');
  await expect(report).toContainText('OpenAI Decisions · 连接失败 · 未收到完整的连接测试结果');
  await button.click();
  await expect.poll(() => calls.length).toBe(10);
  for (const call of calls.slice(5)) await passProbe(call, call.body.model || 'gpt-6-luna');
  await expect(report).toHaveText('全部 5 项 API 服务连接成功。');
});

test('bulk API test ignores obsolete responses after a model edit or page reset', async ({page, request}) => {
  const calls = await captureProbes(page);
  await setup(page, request, {configured: false, expand: false, configure(saved) { saved.api_status.jev.configured = true; }});
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  await button.click();
  await expect.poll(() => calls.length).toBe(1);
  await expandProvider(page, 'jev');
  await card(page, 'jev').locator('input[name]').fill('new-model');
  await passProbe(calls[0], 'jev-saved', '过期结果');
  await expect(report).toContainText('Jev · 未测试 · 请重新测试当前配置');
  await expect(terminal(page, 'jev')).toBeHidden();
  await button.click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls[1].body).toEqual({model: 'new-model'});
  await page.locator('#settingsResetBtn').click();
  await passProbe(calls[1]);
  await expect(report).toBeHidden();
  await expect(terminal(page, 'jev')).toBeHidden();
  await expect(button).toBeEnabled();
});

test('bulk API test does not reuse an earlier success after skipping a key update', async ({page, request}) => {
  const calls = await captureProbes(page);
  await setup(page, request, {configured: false, expand: false, configure(saved) { saved.api_status.jev.configured = true; }});
  const button = page.locator('#testAllApisBtn'), report = page.locator('#apiTestSummary');
  await button.click();
  await expect.poll(() => calls.length).toBe(1);
  await passProbe(calls[0]);
  await expect(report).toContainText('1 项通过，4 项未测试');
  let saving;
  await page.route('**/api/settings/secrets/jev', route => { saving = route; });
  await expandProvider(page, 'jev');
  await action(page, 'jev', 'editSecretBtn').click();
  await page.locator('#jevSecret').fill('new-test-key');
  await action(page, 'jev', 'saveSecretBtn').click();
  await expect.poll(() => !!saving).toBe(true);
  await button.click();
  await expect(report).toContainText('Jev · 未测试 · 密钥正在更新');
  await saving.fulfill({status: 500, json: {ok: false, error: 'secret_save_failed'}});
  await expect(report).toContainText('Jev · 未测试 · 请重新测试当前配置');
  await expect(report).toContainText('0 项通过，5 项未测试');
  expect(calls).toHaveLength(1);
});

test('concurrent provider tests stay isolated and model edits invalidate late answers', async ({ page, request }) => {
  await setup(page, request);
  const pending = {};
  await page.route('**/api/settings/apis/*/test', route => { pending[route.request().url().split('/').at(-2)] = route; });
  for (const provider of ['jev', 'opencode-go']) {
    await action(page, provider, 'translationTestBtn').click();
    await expect.poll(() => !!pending[provider]).toBe(true);
    expect(pending[provider].request().postDataJSON()).toEqual({ model: `${provider}-saved` });
  }
  await card(page, 'opencode-go').locator('input[name]').fill('opencode-go-next');
  await pending.jev.fulfill({ json: { ok: true, message: 'Jev 已连接', model: 'jev-saved', elapsed_ms: 12 } });
  await pending['opencode-go'].fulfill({ json: { ok: true, message: 'OLD RESULT', model: 'opencode-go-saved', elapsed_ms: 12 } });
  await expect(terminal(page, 'jev')).toContainText('Jev 已连接');
  await expect(terminal(page, 'deepseek')).not.toContainText('Jev 已连接');
  await expect(terminal(page, 'opencode-go')).toBeHidden();
  await expect(terminal(page, 'opencode-go')).not.toContainText('OLD RESULT');
  await expect(action(page, 'opencode-go', 'translationTestBtn')).toBeEnabled();
  await card(page, 'opencode-go').locator('input[name]').fill('');
  await expect(action(page, 'opencode-go', 'translationTestBtn')).toBeDisabled();
});

test('reset ignores outstanding tests and failed model lookups retain the catalog', async ({ page, request }) => {
  await setup(page, request);
  let failed = false;
  await page.route('**/api/settings/apis/opencode-go/models', route => route.fulfill(failed
    ? { status: 502, json: { ok: false, error: 'models_unavailable' } }
    : { json: { ok: true, catalog: { options: [{ value: 'model-found', source: 'official' }] } } }));
  await action(page, 'opencode-go', 'translationModelsBtn').click();
  await expect(card(page, 'opencode-go')).toContainText('已获取 1 个模型');
  failed = true;
  await action(page, 'opencode-go', 'translationModelsBtn').click();
  await expect(card(page, 'opencode-go')).toContainText('获取模型列表失败');
  await expect(page.locator('select[name="api_models.opencode-go.model"] option[value="model-found"]')).toHaveCount(1);
  let pending;
  await page.route('**/api/settings/apis/opencode-go/test', route => { pending = route; });
  await card(page, 'opencode-go').locator('input[name]').fill('unsaved-model');
  await action(page, 'opencode-go', 'translationTestBtn').click();
  await expect.poll(() => !!pending).toBe(true);
  await page.locator('#settingsResetBtn').click();
  await pending.fulfill({ json: { ok: true, message: 'STALE SUCCESS', model: 'unsaved-model', elapsed_ms: 12 } });
  await expect(card(page, 'opencode-go').locator('input[name]')).toHaveValue('opencode-go-saved');
  await expect(terminal(page, 'opencode-go')).not.toContainText('STALE SUCCESS');
});

for (const width of [1440, 390]) test(`catalog error details preserve drafts and allow retry at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  let failure = null, calls = 0;
  await page.route('**/api/settings/apis/opencode-go/models', route => {
    calls++;
    return route.fulfill(failure || { json: { ok: true, catalog: { options: [{ value: 'model-found', source: 'official' }] } } });
  });
  await action(page, 'opencode-go', 'translationModelsBtn').click();
  const status = card(page, 'opencode-go').locator('[id$="translationStatus"]');
  await expect(status).toHaveText('已获取 1 个模型');
  await card(page, 'opencode-go').locator('input[name]').fill('unsaved-model');
  const errors = [
    [504, 'connection_timeout', '模型目录请求超时（25 秒，含连接、HTTPS 握手或响应读取），请检查网络后重试。'],
    [502, 'authentication_failed', '获取模型失败（HTTP 401）。密钥鉴权失败，请检查密钥是否有效。'],
    [502, 'access_denied', '获取模型失败（HTTP 403）。服务端拒绝访问，请检查所选模型、账户权限及客户端限制。'],
    [502, 'response_parse_failed', '模型目录响应解析失败：返回内容不是有效的 JSON 或模型目录格式，请稍后重试。'],
  ];
  for (const [httpStatus, reason, message] of errors) {
    failure = { status: httpStatus, json: { ok: false, error: 'models_unavailable', reason, message } };
    await action(page, 'opencode-go', 'translationModelsBtn').click();
    await expect(status).toHaveText(message);
    await expect(action(page, 'opencode-go', 'translationModelsBtn')).toBeEnabled();
    await expect(card(page, 'opencode-go').locator('input[name]')).toHaveValue('unsaved-model');
    await expect(page.locator('select[name="api_models.opencode-go.model"] option[value="model-found"]')).toHaveCount(1);
  }
  failure = null;
  await action(page, 'opencode-go', 'translationModelsBtn').click();
  await expect(status).toHaveText('已获取 1 个模型');
  await expect(card(page, 'opencode-go').locator('input[name]')).toHaveValue('unsaved-model');
  expect(calls).toBe(6);
});

test('OpenCode Go 订阅 filtered catalog and 429 reason preserve model drafts', async ({page, request}) => {
  await setup(page, request);
  await page.route('**/api/settings/apis/opencode-go/models', route => route.fulfill({json:{ok:true,catalog:{options:[
    {value:'paid-model',label:'paid-model',source:'official'},
  ]}}}));
  await action(page,'opencode-go','translationModelsBtn').click();
  const picker = card(page,'opencode-go').getByRole('combobox');
  await picker.click();
  await expect(page.getByRole('option',{name:/big-pickle|free/})).toHaveCount(0);
  await page.getByRole('option',{name:'paid-model',exact:true}).click();
  let calls = 0;
  await page.route('**/api/settings/apis/opencode-go/test', route => {
    calls++;
    expect(route.request().postDataJSON()).toEqual({model:'paid-model'});
    return route.fulfill({status:502,json:{ok:false,error:'api_test_failed',reason:'rate_limit',
      message:'模型测试失败（HTTP 429）。服务端请求频率限制已触发。服务端建议等待 2 分钟后再试。'}});
  });
  await action(page,'opencode-go','translationTestBtn').click();
  await expect(terminal(page,'opencode-go')).toContainText('请求频率限制已触发');
  await expect(terminal(page,'opencode-go')).toContainText('等待 2 分钟');
  await expect(picker).toContainText('paid-model');
  await expect(card(page,'deepseek').locator('input[name]')).toHaveValue('deepseek-saved');
  await expect(action(page,'opencode-go','translationTestBtn')).toBeEnabled();
  expect(calls).toBe(1);
});

test('service help and feature defaults open from API connections without saving other drafts', async ({page, request}) => {
  await setup(page, request);
  await expect(page.locator('[data-api-usage]')).toHaveCount(0);
  await openSettingsItem(page,'help');
  await page.locator('#help-services-api').click();
  await expect(page.locator('#help-services-api-content')).toBeVisible();
  await expect(page.locator('#help-services-api-content')).toContainText('翻译后备按所选的 Pi、DSH 或 Antigravity');
  await openSettingsItem(page,'deepseek');
  await expect(page.locator('#settingsDetailTitle')).toHaveText('API 与运行环境');
  await openSettingsItem(page,'translation');
  await page.locator('#apiFeatureSettingsBtn').click();
  await expect(page.locator('#settingsDetailTitle')).toHaveText('研读与助手');
  await page.locator('#refreshModelsBtn').click();
  await choosePicker(page,'模型','ui-catalog-b','chat');
  await openSettingsItem(page, 'deepseek');
  await expect(page.locator('#settingsSaveBtn')).toBeHidden();
  await openSettingsItem(page, 'models');
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue('ui-catalog-b');
});

for (const width of [1440, 390]) for (const theme of ['light', 'dark', 'system-light', 'system-dark', 'eink']) {
  test(`API management at ${width}px in ${theme}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    if (theme.startsWith('system')) await page.emulateMedia({ colorScheme: theme.split('-')[1] });
    await setup(page, request);
    await chooseTheme(page, theme.startsWith('system') ? 'system' : theme);
    await openSettingsItem(page, 'translation');
    await openSettingsItem(page,'translation');
  const primary = page.getByRole('radio', {name:'OpenCode Go 订阅',exact:true});
    await primary.focus();
    await primary.press('Space');
    await expect(primary).toBeChecked();
    await expect(page.locator('#translationRouteDescription')).toContainText('OpenCode Go 订阅 → DeepSeek → Pi');
    await page.locator('#translationRouting').scrollIntoViewIfNeeded();
    await page.screenshot({path:`.ui-artifacts/translation-routing-${width}-${theme}.png`});
    await expect(page.locator('#apiFeatureSettingsBtn')).toBeVisible();
    await openSettingsItem(page,'deepseek');
    for (const provider of ['deepseek', 'jev', 'opencode-go']) {
      await expect(card(page, provider)).toBeVisible();
      await card(page, provider).locator('input[name]').scrollIntoViewIfNeeded();
      await expect(card(page, provider).locator('input[name]')).toBeInViewport();
      if (provider === 'jev') await page.screenshot({path:`.ui-artifacts/classification-api-${width}-${theme}.png`});
    }
    const picker = card(page, 'opencode-go').getByRole('combobox');
    await picker.scrollIntoViewIfNeeded();
    await picker.focus();
    await picker.press('ArrowDown');
    await picker.press('End');
    await picker.press('Enter');
    await expect(picker).toBeFocused();
    const fontSize = await card(page, 'opencode-go').locator('.field-input').evaluate(node => getComputedStyle(node).fontSize);
    await page.evaluate(() => document.documentElement.dataset.fontSize = 'extra-large');
    await expect(card(page, 'opencode-go').locator('.field-input')).toHaveCSS('font-size', fontSize);
    // Same shared text-field styles as the collection settings section.
    const styles = await card(page, 'opencode-go').locator('.field-input').evaluate(node => {
      const s = getComputedStyle(node); return {fontSize:s.fontSize, borderRadius:s.borderRadius, padding:s.padding, color:s.color};
    });
    const existing = await page.locator('[name="collection.translation_concurrency"]').evaluate(node => {
      const s = getComputedStyle(node); return {fontSize:s.fontSize, borderRadius:s.borderRadius, padding:s.padding, color:s.color};
    });
    expect(styles).toEqual(existing);
    await expect(picker).toBeInViewport();
    const panel = await page.locator('#detailPanelSettings').boundingBox();
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const timeoutMessage = '模型目录请求超时（25 秒，含连接、HTTPS 握手或响应读取），请检查网络后重试。';
    await page.route('**/api/settings/apis/opencode-go/models', route => route.fulfill({ status: 504,
      json: { ok: false, error: 'models_unavailable', reason: 'connection_timeout', message: timeoutMessage } }));
    await action(page, 'opencode-go', 'translationModelsBtn').click();
    const notice = card(page, 'opencode-go').locator('[id$="translationStatus"]');
    await expect(notice).toHaveText(timeoutMessage);
    await notice.scrollIntoViewIfNeeded();
    await expect(notice).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `.ui-artifacts/api-catalog-timeout-${width}-${theme}.png` });
    await page.locator('#apiTitle-opencode-go').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `.ui-artifacts/api-management-${width}-${theme}.png` });
  });
}

test('translation preference and fallback switches preserve both models and persist on save', async ({page, request}) => {
  await setup(page, request);
  await openSettingsItem(page,'translation');
  const primary = page.getByRole('radio', {name:'OpenCode Go 订阅',exact:true});
  await primary.check();
  await expect(page.locator('#translationRouteDescription')).toContainText('OpenCode Go 订阅 → DeepSeek → Pi');
  await expect(card(page,'deepseek').locator('input[name]')).toHaveValue('deepseek-saved');
  await expect(card(page,'opencode-go').locator('input[name]')).toHaveValue('opencode-go-saved');
  await page.getByRole('switch', {name:'API 均失败后使用后备运行时',exact:true}).uncheck();
  await expect(page.locator('#translationRouteDescription')).toHaveText('调用顺序：OpenCode Go 订阅 → DeepSeek。');
  await openSettingsItem(page,'deepseek');
  await card(page,'jev').locator('input[name]').fill('jev-independent');
  await openSettingsItem(page,'translation');
  await expect(primary).toBeChecked();
  await page.locator('#closeSettingsBtn').click();
  await openSettings(page);
  await expect(primary).toBeChecked();
  const saving = page.waitForRequest(r => r.url().endsWith('/api/settings') && r.method() === 'PUT');
  await page.locator('#settingsSaveBtn').click();
  const data = (await saving).postDataJSON();
  expect(data).toEqual({llm:{translation:{provider:'opencode-go',pi_fallback_enabled:false}}});
  await expect(page.locator('#settingsStatus')).toHaveText('设置已保存');
  await openSettingsItem(page,'deepseek');
  await expect(card(page,'jev').locator('input[name]')).toHaveValue('jev-independent');
  await expect(page.locator('#settingsSaveBtn')).toBeEnabled();
  await openSettingsItem(page,'translation');
  await page.getByRole('switch', {name:'失败后切换其他 API',exact:true}).uncheck();
  await expect(page.locator('#translationRouteDescription')).toContainText('调用顺序：OpenCode Go 订阅。');
  await page.locator('#settingsResetBtn').click();
  await expect(page.locator('#translationRouteDescription')).toContainText('调用顺序：OpenCode Go 订阅 → DeepSeek。');
});
