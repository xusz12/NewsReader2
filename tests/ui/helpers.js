export async function clearArticleNotes(request, path) {
  const detail = await (await request.get(path + '/detail')).json();
  for (const note of detail.notes) {
    const response = await request.delete(path + '/notes/' + note.id);
    if (!response.ok()) throw new Error('清理测试评论失败');
  }
}

export async function chooseTheme(page, value) {
  const label = await page.locator(`#themeSelect-native option[value="${value}"]`).textContent();
  await page.getByRole('combobox', { name: '外观主题', exact: true }).click();
  await page.getByRole('option', { name: label, exact: true }).click();
}

export function collectionHeatmap(day, today, errorsByDay) {
  const dayMs = 86400000;
  const blocks = Math.floor(Math.max(0, Date.parse(today) - Date.parse(day)) / (365 * dayMs));
  const end = Date.parse(today) - blocks * 365 * dayMs;
  const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
  return { start: isoDay(end - 364 * dayMs), end: isoDay(end), errors_by_day: errorsByDay };
}

export async function openNavigation(page) {
  const menu = page.locator('#openNavBtn');
  if (await menu.isVisible() && !(await page.locator('#leftNavDrawer').evaluate(node => node.classList.contains('drawer-open')))) {
    await menu.click();
  }
}

export async function openSettings(page) {
  await openNavigation(page);
  await page.locator('#leftNavSettingsBtn').click();
}

export async function openSettingsItem(page, id) {
  const nav = page.locator('#feedColSettings');
  if (await nav.evaluate(node => node.inert)) await page.locator('#settingsCategoryBackBtn').click();
  const item = page.locator(`#settingsCategory-${id}`);
  const search = page.locator('#settingsSearchInput');
  if (await search.inputValue()) await search.fill('');
  if (!await item.isVisible()) {
    const group = item.locator('xpath=ancestor::section[1]').locator('[data-settings-page]');
    await group.click();
  }
  await item.click();
}

export async function expandProvider(page, provider) {
  const entry = page.locator(`details[data-api-provider="${provider}"]`);
  if (!await entry.evaluate(element => element.open)) await entry.locator('summary').click();
}
export async function answerConfirm(page, accept = true) {
  const dialog = page.locator('#appConfirmDialog');
  await dialog.waitFor({ state: 'visible' });
  const message = await dialog.locator('#appConfirmMessage').innerText();
  await dialog.locator(accept ? '#appConfirmAccept' : '#appConfirmCancel').click();
  return message;
}

// Most UI fixtures describe a single batch. Explicit batch data can differ from
// library totals when testing the distinction between the two progress views.
export function withClassificationBatch(progress) {
  return {...progress, batch: progress.batch || Object.fromEntries(
    ['total','done','pending','running','failed'].map(key=>[key, progress[key] || 0]))};
}

export async function choosePicker(page, name, label, feature) {
  const scope = feature ? page.locator(`[data-model-feature="${feature}"]`) : page;
  await scope.getByRole('combobox', {name, exact:true}).click();
  await page.getByRole('option', {name:label, exact:true}).click();
}
export async function contrast(button) {
  return button.evaluate(node => {
    const style = getComputedStyle(node);
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function luminance(color) {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
      const values = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(x => {
        const value = x / 255;
        return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      });
      return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
    }
    let background = style.backgroundColor, parent = node.parentElement;
    while ((background === 'rgba(0, 0, 0, 0)' || background === 'transparent') && parent) {
      background = getComputedStyle(parent).backgroundColor;
      parent = parent.parentElement;
    }
    const values = [luminance(style.color), luminance(background)].sort((a, b) => a - b);
    return (values[1] + .05) / (values[0] + .05);
  });
}

export async function checkReadingAppearances(page, check) {
  const initial = await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.fontSize]);
  try {
    for (const [theme, colorScheme] of [['light','light'],['dark','dark'],['system','light'],['system','dark'],['eink','light']]) {
      await page.emulateMedia({colorScheme});
      for (const [fontSize, scale] of [['small',.9],['standard',1],['large',1.15],['extra-large',1.3]]) {
        await page.evaluate(([theme, fontSize]) => { Object.assign(document.documentElement.dataset, {theme,fontSize}); }, [theme,fontSize]);
        await check(scale, theme);
      }
    }
  } finally {
    await page.evaluate(([theme,fontSize]) => {
      document.documentElement.dataset.theme = theme || 'system';
      document.documentElement.dataset.fontSize = fontSize || 'standard';
    }, initial);
  }
}
