import { openSettingsItem, expandProvider, answerConfirm, openSettings, chooseTheme, contrast } from './helpers.js';
import { test, expect } from '@playwright/test';

const current = { ok: true, version: 'v0.0.6', commit: 'a'.repeat(40), repository: 'https://github.com/xusz12/NewsReader2.git' };
const latest = { tag: 'v0.0.7', version: 'v0.0.7', commit: 'b'.repeat(40) };
const available = { ok: true, enabled: true, current_version: current.version, current_commit: current.commit,
  repository: current.repository, latest, available: true, can_update: true, managed_launcher: true,
  release_note: { version: latest.version, lines: ['新增功能', '可以查看更新内容', '问题修复', '正文保留 <br> 标记'] },
  check_token: 'checked-target', blockers: [], checked_at: 1792152000, status: 'update_available' };

async function setup(page, checked = available) {
  await page.route('**/api/version', route => route.fulfill({ json: current }));
  await page.route('**/api/update/status', route => route.fulfill({ json: { ok: true, status: 'idle' } }));
  await page.route('**/api/update/check?force=1', route => route.fulfill({ json: checked }));
  await page.goto('/');
  await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
  await openSystem(page);
}
async function openSystem(page) {
  await openSettings(page);
  await openSettingsItem(page, 'system');
  await expect(page.locator('#updateRepository')).toHaveText(current.repository);
}

for (const width of [320, 1440]) test(`版本记录每页十版，按标题展开分类与条目 ${width}`, async ({page}) => {
  await page.setViewportSize({width,height:800});
  await page.addInitScript(() => localStorage.setItem('newsreader_workbench_font_size','extra-large'));
  const items = Array.from({length:11}, (_,index) => ({
    version:`v1.2.${10-index}`, lines:['新增功能','支持本地查询','支持跨页阅读','体验优化','保留展开位置','问题修复','修复窄屏换行'],
  }));
  let reads = 0;
  await page.route('**/api/release-notes', route => { reads++; return route.fulfill({json:{items}}); });
  await setup(page);
  const history = page.locator('#releaseNotes'), toggle = history.getByRole('button',{name:'版本记录',exact:true});
  await expect(page.locator('.settings-detail-header').getByRole('button',{name:'帮助',exact:true})).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded','false');
  expect(reads).toBe(0);
  await toggle.press('Enter');
  const versions = history.locator('.release-versions .accordion-trigger');
  await expect(versions).toHaveText(items.slice(0,10).map(item=>item.version));
  await expect(history.getByRole('listitem')).toHaveCount(0);
  await toggle.press('End');
  await expect(toggle).toBeFocused();
  await versions.first().press('End');
  await expect(versions.last()).toBeFocused();
  await versions.last().press('Home');
  await versions.first().press('Space');
  const headings = history.getByRole('heading',{level:5});
  await expect(headings).toHaveText(['新增功能','体验优化','问题修复']);
  await expect(history.getByRole('list').first().getByRole('listitem')).toHaveText(['支持本地查询','支持跨页阅读']);
  for (const [theme,scheme] of [['light','light'],['dark','dark'],['system','dark'],['system','light'],['eink','light']]) {
    await page.emulateMedia({colorScheme:scheme});
    await chooseTheme(page, theme);
    await expect(versions.first()).toHaveCSS('font-weight','700');
    await expect(headings.first()).toHaveCSS('font-weight','700');
    await expect(history.getByRole('list').first()).toHaveCSS('list-style-type','disc');
    expect(await page.locator('#systemSettings').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const gaps = await history.evaluate(node => {
      const title = node.querySelector('#release-history');
      const card = node.closest('.settings-section-card');
      const last = node.querySelector('.release-versions .accordion-item:last-child');
      return {
        arrow: title.querySelector('svg').getBoundingClientRect().left - title.querySelector('span').getBoundingClientRect().right,
        bottom: card.getBoundingClientRect().bottom - parseFloat(getComputedStyle(card).borderBottomWidth) - last.getBoundingClientRect().bottom,
      };
    });
    expect(gaps.arrow).toBeCloseTo(8,1);
    expect(gaps.bottom).toBeCloseTo(12,1);
  }
  const previous = history.getByRole('button',{name:'上一页'}), next = history.getByRole('button',{name:'下一页'});
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(versions).toHaveText(['v1.2.0']);
  await expect(next).toBeDisabled();
  await expect(previous).toBeFocused();
  await toggle.click(); await toggle.click();
  await expect(history.getByText('第 2 / 2 页')).toBeVisible();
  await previous.click();
  await expect(versions.first()).toHaveAttribute('aria-expanded','true');
  await expect(history.getByRole('listitem')).toHaveCount(4);
  expect(reads).toBe(1);
});

test('版本记录读取失败可重试，空记录及单页隐藏分页',async({page})=>{
  let response = {status:503,json:{error:'暂时无法读取'}};
  await page.route('**/api/release-notes', route => route.fulfill(response));
  await setup(page);
  const history = page.locator('#releaseNotes');
  await history.getByRole('button',{name:'版本记录'}).click();
  const retry = history.getByRole('button',{name:'重新读取'});
  await expect(retry).toBeVisible();
  response = {status:200,json:{items:[]}};
  await retry.click();
  await expect(history.getByText('暂无版本记录')).toBeVisible();
  await expect(history.getByRole('navigation')).toHaveCount(0);
  response.json.items = Array.from({length:10}, (_,index) => ({version:`v0.0.${10-index}`,lines:['历史说明']}));
  await page.reload(); await openSystem(page);
  await history.getByRole('button',{name:'版本记录'}).click();
  await history.getByRole('button',{name:'v0.0.1',exact:true}).click();
  await expect(history.getByRole('listitem')).toHaveText('历史说明');
  await expect(history.getByRole('navigation')).toHaveCount(0);
});

test('update results stay hidden until checking, then show progress and the result', async ({ page }) => {
  await setup(page);
  await expect(page.locator('#updateResult')).toBeHidden();
  await expect(page.locator('#settingsSaveBtn')).toBeHidden();
  await expect(page.locator('#settingsResetBtn')).toBeHidden();
  let finish;
  await page.route('**/api/update/check?force=1', async route => {
    await new Promise(resolve => { finish = resolve; });
    await route.fulfill({ json: available });
  });
  await page.locator('#checkUpdateBtn').click();
  await expect(page.locator('#updateResult')).toBeVisible();
  await expect(page.locator('#updateResult')).toHaveAttribute('data-state', 'checking');
  await page.locator('#settingsSearchInput').fill('检查更新');
  await page.locator('#settingsSearchInput').press('Enter');
  await expect(page.locator('#checkUpdateBtn')).toBeDisabled();
  await expect(page.locator('#settingsDetailTitle')).toBeFocused();
  finish();
  await expect(page.locator('#applyUpdateBtn')).toBeVisible();
  await expect(page.locator('#checkUpdateBtn')).toBeHidden();
  await page.locator('#settingsSearchInput').press('Enter');
  await expect(page.locator('#applyUpdateBtn')).toBeFocused();
  await expect(page.locator('#updateChanges').getByRole('heading', { name: '更新内容' })).toBeVisible();
  await expect(page.locator('#updateChanges h5')).toHaveText(['新增功能','问题修复']);
  await expect(page.locator('#updateChanges li')).toHaveText(['可以查看更新内容','正文保留 <br> 标记']);
  await expect(page.locator('#updateChanges br')).toHaveCount(0);
  await expect(page.locator('#updateResult')).toBeVisible();
});

for (const [status, text, remote] of [
  ['no_releases', '尚未发布稳定版本', null],
  ['up_to_date', '已是最新稳定版本', { ...latest, version: 'v0.0.6' }],
  ['ahead', '高于已发布的 v0.0.5', { ...latest, version: 'v0.0.5' }],
]) {
  test(`update distinguishes ${status}`, async ({ page }) => {
    await setup(page, { ...available, available: false, status, latest: remote, check_token: undefined });
    await page.locator('#checkUpdateBtn').click();
    await expect(page.locator('#updateResult')).toContainText(text);
    await expect(page.locator('#applyUpdateBtn')).toBeHidden();
    await expect(page.locator('#updateChanges')).toBeHidden();
  });
}

test('update blockers explain local changes and launcher requirements', async ({ page }) => {
  await setup(page, { ...available, can_update: false, blockers: ['dirty_worktree', 'managed_launcher_required'] });
  await page.locator('#checkUpdateBtn').click();
  await expect(page.locator('#updateResult')).toContainText('未提交的修改');
  await expect(page.locator('#updateResult')).toContainText('启动NewsReader.command');
  await expect(page.locator('#applyUpdateBtn')).toBeHidden();
  await expect(page.locator('#checkUpdateBtn')).toBeVisible();
  await expect(page.locator('#updateChanges li').first()).toHaveText('可以查看更新内容');
});

test('failed recheck clears the previous update action and can be retried', async ({ page }) => {
  await setup(page, {...available, release_note:null});
  await page.locator('#checkUpdateBtn').click();
  await expect(page.locator('#updateChanges')).toContainText('暂未取得此版本的更新说明');
  await page.route('**/api/update/apply', route => route.fulfill({status:409,json:{ok:false,error:'expired_check_token'}}));
  await page.locator('#applyUpdateBtn').click();
  await answerConfirm(page);
  await expect(page.locator('#updateResult')).toContainText('检查结果已过期');
  await expect(page.locator('#checkUpdateBtn')).toBeVisible();
  await expect(page.locator('#applyUpdateBtn')).toBeHidden();
  await page.route('**/api/update/check?force=1', route => route.fulfill({ status: 502, json: { ok: false, error: 'update_check_failed' } }));
  await page.locator('#checkUpdateBtn').click();
  await expect(page.locator('#updateResult')).toContainText('无法读取 GitHub');
  await expect(page.locator('#applyUpdateBtn')).toBeHidden();
  await expect(page.locator('#checkUpdateBtn')).toBeEnabled();
  await page.route('**/api/update/check?force=1', route => route.fulfill({json:available}));
  await page.locator('#checkUpdateBtn').click();
  await expect(page.locator('#applyUpdateBtn')).toBeVisible();
});

test('unsaved settings prevent applying an update', async ({ page }) => {
  await setup(page);
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page, 'deepseek');
  await page.locator('input[name="llm.translation.model"]').fill('unsaved-test-model');
  await openSettingsItem(page, 'system');
  await page.locator('#checkUpdateBtn').click();
  let submitted = false;
  await page.route('**/api/update/apply', route => { submitted = true; return route.abort(); });
  await page.locator('#applyUpdateBtn').click();
  await expect(page.locator('#updateResult')).toContainText('请先保存或重置');
  expect(submitted).toBe(false);
});

test('rollback progress survives navigating away and is shown in Chinese', async ({ page }) => {
  await setup(page);
  let applied = 0, complete = false;
  await page.route('**/api/update/apply', async route => {
    expect(route.request().postDataJSON()).toEqual({ check_token: 'checked-target', ...latest });
    applied++;
    await route.fulfill({ status: 202, json: { ok: true, run_id: 'rollback-run' } });
  });
  await page.route('**/api/update/status', route => route.fulfill({ json: applied ? {
    ok: true, run_id: 'rollback-run', status: complete ? 'rolled_back' : 'fetching', error: complete ? 'health_check_failed' : undefined,
  } : { ok: true, status: 'idle' } }));
  await page.locator('#checkUpdateBtn').click();
  await page.locator('#applyUpdateBtn').click();
  await answerConfirm(page);
  await expect(page.locator('#updateResult')).toContainText('正在下载目标版本');
  await expect(page.locator('#checkUpdateBtn')).toBeDisabled();
  await page.locator('#closeSettingsBtn').click();
  await openSystem(page);
  await expect(page.locator('#checkUpdateBtn')).toBeDisabled();
  complete = true;
  await expect(page.locator('#updateResult')).toContainText('已恢复旧版本');
  await expect(page.locator('#checkUpdateBtn')).toBeEnabled();
  await expect(page.locator('#refreshUpdateBtn')).toBeHidden();
  expect(applied).toBe(1);
});

for (const width of [360, 1440]) {
  test(`successful update resumes after reload and verifies the running version at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page);
    let applied = false, complete = false, servingTarget = false;
    await page.route('**/api/update/apply', route => {
      applied = true;
      return route.fulfill({ status: 202, json: { ok: true, run_id: 'success-run' } });
    });
    await page.route('**/api/update/status', route => route.fulfill({ json: applied ? {
      ok: true, run_id: 'success-run', status: complete ? 'healthy' : 'fetching', ...latest,
    } : { ok: true, status: 'idle' } }));
    await page.route('**/api/version', route => route.fulfill({ json: servingTarget ? { ...current, ...latest } : current }));
    await page.locator('#checkUpdateBtn').click();
    await page.locator('#applyUpdateBtn').click();
    await answerConfirm(page);
    await expect(page.locator('#updateResult')).toContainText('正在下载目标版本');
    await page.reload();
    await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
    await openSystem(page);
    await expect(page.locator('#checkUpdateBtn')).toBeDisabled();
    complete = true;
    await expect(page.locator('#updateResult')).toContainText('等待目标版本');
    await expect(page.locator('#refreshUpdateBtn')).toBeHidden();
    servingTarget = true;
    await expect(page.locator('#updateResult')).toContainText('更新完成');
    await expect(page.locator('#updateCurrent')).toHaveText('News Reader v0.0.7');
    await expect(page.locator('#refreshUpdateBtn')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('newsreader:update-run'))).toBe('');
    expect(await page.locator('[data-section="system"]').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: `.ui-artifacts/v006-update-success-${width}.png`, animations: 'disabled' });
  });
}

for (const width of [390, 1440]) test(`daily update badges acknowledge only the viewed version at ${width}`, async ({page}) => {
  await page.setViewportSize({width, height:844});
  await page.addInitScript(() => localStorage.setItem('newsreader_workbench_font_size','extra-large'));
  let version = latest.version, seen, manual = 0, applied = 0;
  await page.route('**/api/update/notice', async route => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({version});
      seen = version;
    }
    await route.fulfill({json:{ok:true, available:true, latest_version:version, unseen:seen !== version}});
  });
  await page.route('**/api/update/apply', route => { applied++; return route.abort(); });
  page.on('request', req => { if (req.url().includes('/api/update/check')) manual++; });
  await setup(page);
  const check = page.locator('#checkUpdateBtn');
  const dots = page.locator('[data-update-dot]');
  await expect(dots).toHaveText(['1','1']);
  await expect(check).toHaveClass(/update-available/);
  await expect(page.locator('#applyUpdateBtn')).toBeHidden();
  const typography = node => {
    const {fontSize, fontFamily, fontWeight, lineHeight} = getComputedStyle(node);
    return [fontSize, fontFamily, fontWeight, lineHeight, node.offsetHeight];
  };
  const themes = [['light','light'],['dark','dark'],['system','light'],['system','dark'],['eink','light']];
  const fonts = new Map();
  for (const [theme, scheme] of themes) {
    await page.emulateMedia({colorScheme:scheme});
    await chooseTheme(page, theme);
    fonts.set(theme + scheme, await check.evaluate(typography));
    await expect.poll(() => contrast(check)).toBeGreaterThanOrEqual(4.5);
  }
  expect(manual).toBe(0);
  await check.click();
  await expect(page.locator('#updateConclusion')).toContainText(version);
  await expect(dots).toHaveText(['','']);
  await expect(check).toBeHidden();
  const apply = page.locator('#applyUpdateBtn');
  await expect(apply).toBeVisible();
  for (const [theme, scheme] of themes) {
    await page.emulateMedia({colorScheme:scheme});
    await chooseTheme(page, theme);
    expect(await apply.evaluate(typography)).toEqual(fonts.get(theme + scheme));
    await expect.poll(() => contrast(apply)).toBeGreaterThanOrEqual(4.5);
    expect(await page.locator('#updateResult').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await page.reload();
  await openSystem(page);
  await expect(dots).toHaveText(['','']);
  await expect(check).toHaveClass(/update-available/);
  version = 'v0.0.8';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(dots).toHaveText(['1','1']);
  await expect(check).toHaveAttribute('aria-description', /v0\.0\.8/);
  expect(manual).toBe(1);
  expect(applied).toBe(0);
});
