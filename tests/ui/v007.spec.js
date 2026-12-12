import { openSettingsItem, openSettings } from './helpers.js';
import {test,expect} from '@playwright/test';

test('opening the page reads the library without collecting', async({page})=>{
  const actions=[];
  page.on('request',request=>{if(request.method()==='POST' && /\/api\/(collection|reindex)$/.test(request.url())) actions.push(request.url());});
  await page.goto('/');
  await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
  await expect(page.locator('.topbar button[aria-label="立即采集"]')).toHaveCount(0);
  expect(actions).toEqual([]);
});

test('collection request failure leaves existing news and scroll intact',async({page})=>{
  await page.goto('/');
  await expect(page.locator('#feedCardList .news-card').first()).toBeVisible();
  await expect(page.locator('#articleBodyContent')).toBeVisible();
  const feed=page.locator('#feedCardList');
  await feed.evaluate(list=>{window.row=list.querySelector('.news-card');list.scrollTop=72;});
  await expect(feed).toHaveJSProperty('scrollTop',72);
  await page.route('**/api/collection',route=>route.request().method()==='POST' ? route.fulfill({status:503,json:{error:'采集暂不可用'}}) : route.continue());
  await openSettings(page);
  await openSettingsItem(page, 'pipeline');
  await page.locator('#settingsCollectBtn').click();
  await expect(page.locator('#toast')).toContainText('采集暂不可用');
  await page.keyboard.press('Escape');
  await expect(feed).toBeVisible();
  await expect(feed).toHaveJSProperty('scrollTop',72);
  expect(await page.evaluate(()=>window.row===document.querySelector('#feedCardList .news-card'))).toBe(true);
});
