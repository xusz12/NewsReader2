import { test, expect } from "@playwright/test";
import { checkReadingAppearances, openNavigation, openSettings } from "./helpers.js";

const api = "/api/personal-assistant/reminders";
const view = "#feedColReminders";

async function openCalendar(page) {
  await openNavigation(page);
  await page.getByRole("button", {name:"提醒日历", exact:true}).click();
  await expect(page.locator(view)).toBeVisible();
}

async function book(request) {
  await request.post("/__test/personal-assistant", {data:{reset:true}});
  await request.post("/__test/personal-reminder", {data:{now:"2026-12-07 08:00"}});
  const {today} = await (await request.get(api + "/calendar")).json();
  const date = new Date(today.slice(0, 7) + "-09T12:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + 1);
  const month = date.toISOString().slice(0, 7);
  const book = [
    {title:"准备电话会", mode:"direct", message_text:"整理上次的会议笔记。", event_at:month + "-10 10:00",
      schedule:{kind:"once", at:month + "-09 16:00"}},
    {title:"每周阅读回顾", mode:"agent", instruction:"整理本周值得再读的三篇报道。",
      schedule:{kind:"weekly", weekdays:[date.getUTCDay() || 7], time:"09:00", until:month + "-23 09:00"}}
  ];
  expect((await request.post("/__test/personal-reminder", {data:{book}})).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get(api)).json()).reminders.length).toBe(2);
  return month;
}

test("日报下方进入总览，翻月、按排期筛选、取消筛选和设置返回", async ({page, request}) => {
  const month = await book(request);
  await page.clock.setFixedTime(new Date("2019-01-01T00:00:00Z"));
  await page.goto("/");
  await expect(page.locator("#navReportsBtn + #navRemindersBtn")).toHaveText("提醒日历");
  await openCalendar(page);
  const calendar = page.locator("#reminderCalendar"), agenda = page.locator("#reminderAgenda");
  await expect(agenda.locator(".news-card")).toHaveCount(2);
  await expect(page.locator("#reminderListCount")).toHaveText("已启用 2 条");
  await expect(calendar.locator('[aria-selected="true"]')).toHaveCount(0);
  const today = calendar.locator('[aria-current="date"]');
  const shortcut = calendar.getByRole("button", {name:"今天", exact:true});
  const thisMonth = await calendar.locator(".calendar-heading strong").innerText();
  await expect(today).toHaveCSS("text-decoration-line","underline");
  await expect(shortcut).toBeHidden();
  await calendar.locator('[data-calendar-month="-1"]').click();
  await calendar.locator('[data-calendar-month="-1"]').click();
  await shortcut.press("Enter");
  await expect(today).toBeFocused();
  await expect(calendar.locator(".calendar-heading strong")).toHaveText(thisMonth);
  await expect(shortcut).toBeHidden();
  await expect(page.locator("#reminderListTitle")).toHaveText("全部提醒");
  await calendar.locator('[data-calendar-month="1"]').click();
  const day = n => calendar.locator('[data-calendar-day="' + month + '-' + n + '"]');
  await expect(day("09")).toHaveAccessibleName(/2 次提醒/);
  await expect(day("10")).toHaveAccessibleName(/0 次提醒/);
  await expect(agenda.locator(".news-card")).toHaveCount(2);
  await day("09").click();
  await expect(agenda.locator(".news-card").first()).toContainText("09:00");
  await expect(agenda.locator(".news-card").last()).toContainText("16:00");
  await agenda.locator(".news-card").last().click();
  await expect(page.locator(".reminder-facts")).toContainText(month + "-10 10:00");
  await day("09").press("ArrowRight");
  await expect(day("10")).toBeFocused();
  await day("10").press("Enter");
  await expect(agenda).toHaveText("当天没有提醒");
  await day("16").click();
  await expect(agenda.locator(".news-card")).toHaveCount(1);
  await expect(agenda).toContainText("每周阅读回顾");
  await openSettings(page);
  await page.locator("#closeSettingsBtn").click();
  await expect(day("16")).toHaveAttribute("aria-selected", "true");
  await calendar.locator('[data-calendar-month="1"]').click();
  await expect(agenda).toContainText("每周阅读回顾");
  await shortcut.click();
  await expect(today).toBeFocused();
  await expect(shortcut).toBeHidden();
  await expect(page.locator("#reminderListCount")).toHaveText("1 次");
  await expect(agenda).toContainText("每周阅读回顾");
  await page.getByRole("button", {name:"查看全部", exact:true}).click();
  await expect(agenda.locator(".news-card")).toHaveCount(2);
  await calendar.locator('[data-calendar-month="1"]').click();
  await day("09").click();
  await day("09").click();
  await expect(page.locator("#reminderListTitle")).toHaveText("全部提醒");
  await page.locator("#navReportsBtn").click();
  await expect(page.locator("#feedColReports")).toBeVisible();
  await openCalendar(page);
  await expect(calendar.locator('[aria-current="date"]')).toHaveCount(1);
});

test("手机抽屉与桌面共用入口，字体和主题切换保持标准列表与详情栏", async ({page, request}) => {
  const month = await book(request);
  await page.setViewportSize({width:390, height:844});
  await page.goto("/");
  await openCalendar(page);
  await expect(page.locator("#navRemindersBtn")).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".mobile-nav-btn")).toHaveCount(3);
  await page.locator('#reminderCalendar [data-calendar-month="1"]').click();
  const selected = page.locator('[data-calendar-day="' + month + '-09"]');
  await expect(selected).toHaveClass(/calendar-has-entries/);
  await selected.click();
  for (const width of [320, 390, 920, 921, 1279, 1280, 1440]) {
    await page.setViewportSize({width, height:900});
    await page.locator("#reminderAgenda .news-card").first().click();
    const detail = page.locator("#detailPanelReminders");
    await expect(detail.locator(".article-title")).toBeInViewport();
    for (const [theme, scheme] of [["light","light"], ["dark","dark"], ["system","light"], ["system","dark"], ["eink","light"]]) {
      await page.emulateMedia({colorScheme:scheme});
      for (const size of ["small", "extra-large"]) {
        await page.evaluate(([theme,size]) => Object.assign(document.documentElement.dataset, {theme, fontSize:size}), [theme,size]);
        expect(await page.locator(view).evaluate(panel => {
          const rect = panel.getBoundingClientRect();
          return rect.width > 0 && rect.right <= innerWidth + 1 &&
            [...panel.querySelectorAll("#reminderCalendar, .news-card")].every(node => node.scrollWidth <= node.clientWidth + 1);
        })).toBe(true);
        expect(await detail.evaluate(panel => {
          const rect = panel.getBoundingClientRect();
          return rect.left >= -1 && rect.right <= innerWidth + 1 &&
            [...panel.querySelectorAll(".detail-toolbar, .article-body, .reminder-facts")].every(node => node.scrollWidth <= node.clientWidth + 1);
        })).toBe(true);
      }
    }
    if (await page.locator("#mobileReaderBackBtn").isVisible()) await page.locator("#mobileReaderBackBtn").click();
    await expect(selected).toHaveAttribute("aria-selected", "true");
  }
});

test("助手在事项当天另设提醒后，已打开的当天列表显示新排期", async ({page, request}) => {
  const month = await book(request);
  await page.goto("/");
  await openCalendar(page);
  await page.locator('#reminderCalendar [data-calendar-month="1"]').click();
  const day = page.locator('[data-calendar-day="' + month + '-10"]');
  await expect(day).toHaveAccessibleName(/0 次提醒/);
  await day.click();
  const agenda = page.locator("#reminderAgenda");
  await expect(agenda).toHaveText("当天没有提醒");
  const at = month + "-10 10:00";
  expect((await request.post("/__test/personal-reminder", {data:{book:[
    {title:"参加电话会", mode:"direct", message_text:"打开电话会议程。", schedule:{kind:"once", at}, event_at:at}
  ]}})).ok()).toBe(true);
  await expect(agenda.locator(".news-card")).toHaveCount(1, {timeout:12000});
  await expect(agenda).toContainText("参加电话会");
  await expect(agenda).not.toContainText("准备电话会");
  await expect(day).toHaveAttribute("aria-selected", "true");
  await expect(day).toHaveAccessibleName(/1 次提醒/);
});

async function bookWithReports(request) {
  await request.post("/__test/personal-assistant", {data:{reset:true}});
  const items = (await (await request.get("/api/news?per=100&read_filter=all")).json()).items;
  const news = items.find(item => item.detail_ready && item.url) || items.find(item => item.url);
  const control = async data => expect((await request.post("/__test/personal-reminder",{data})).ok()).toBe(true);
  const quote = {item_id:news.id,title:news.title,url:news.url,quote_source:"original",quote_text:"主办方将在会前公布安排。",quote_paragraph:1};
  await control({now:"2026-12-02 08:00",quote,book:[
    {title:"跟进季度电话会议程",mode:"agent",instruction:"核对议程及问答顺序。",state_note:"最新核查进展",
      schedule:{kind:"weekly",weekdays:[1,3,5],time:"09:00",until:"2026-12-09 09:00"},event_at:"2026-12-10 10:00"},
    {title:"准备季度电话会",mode:"direct",message_text:"带上预算表。",schedule:{kind:"once",at:"2026-12-09 16:00"},event_at:"2026-12-10 10:00"}
  ]});
  const records = async () => (await (await request.get(api)).json()).reminders;
  await expect.poll(async () => (await records()).length).toBe(2);
  const tracked = (await records()).find(row => row.mode === "agent");
  for (const [day, text] of [["02","尚无具体议题。"],["04","提问顺序尚未公布。"],["07","已确认提问顺序。"]]) {
    await control({advance_to:"2026-12-"+day+" 09:02",answer:"**核查结果**\n\n" + text});
    await expect.poll(async () => (await (await request.get(api + "/" + tracked.id)).json()).runs[0]?.content).toContain(text);
  }
  return news;
}

for (const width of [1440,390]) test("原始新闻与对话可定位，历史汇报和管理操作保留上下文 " + width, async ({page,request}) => {
  const news = await bookWithReports(request);
  await page.setViewportSize({width,height:900});
  await page.goto("/");
  await openCalendar(page);
  const detail = page.locator("#detailPanelReminders"), paper = page.locator("#reminderDetail");
  const date = n => page.locator('#reminderCalendar [data-calendar-day="2026-12-' + n + '"]');
  await expect(date("07")).toHaveAttribute("aria-current","date");
  await expect(date("07")).toHaveClass(/calendar-has-entries/);
  await expect(date("07")).toHaveCSS("text-decoration-line","none");
  await expect(date("07")).toHaveCSS("min-height","36px");
  if (width > 920) {
    await expect(paper.locator("h1")).toHaveText("跟进季度电话会议程");
    await expect(paper.locator(".reminder-run[open]")).toContainText("已确认提问顺序");
  } else await expect(detail).toHaveAttribute("inert","");
  await date("04").click();
  await page.locator("#reminderAgenda .news-card").click();
  const target = paper.locator(".reminder-run.is-current");
  await expect(target).toHaveAttribute("open","");
  await expect(target).toHaveCSS("padding","4px 8px 8px");
  await expect(target).toHaveCSS("border-radius","6px");
  await expect(target.locator("strong")).toHaveText("核查结果");
  await expect(target).toContainText("提问顺序尚未公布");
  await expect(target).toContainText("2026-12-04 09:02");
  await expect(paper.getByText("最新核查进展",{exact:true})).toBeHidden();
  const source = paper.locator('[data-fold="source"]');
  await source.locator("summary").click();
  await expect(source).toContainText("主办方将在会前公布安排");
  await expect(source.getByRole("link",{name:"查看来源网站原文"})).toHaveAttribute("href",news.url);
  await source.getByRole("button",{name:news.title,exact:true}).click();
  await expect(page.locator("#detailContent .article-title")).toContainText(news.title);
  await (width > 920 ? page.locator("#topicReaderBackBtn") : page.locator("#mobileReaderBackBtn")).click();
  await expect(target).toHaveAttribute("open","");
  await expect(source).toHaveAttribute("open","");
  await expect(source.locator("[data-quote-open]")).toBeFocused();
  await source.getByRole("button",{name:"在个人助手中查看"}).click();
  const original = page.locator("#personalAssistantMessages [data-message-id]:focus");
  await expect(original).toContainText("请安排测试会议提醒");
  await expect(original).toContainText("主办方将在会前公布安排");
  await page.getByRole("button",{name:"返回主对话"}).click();
  await page.locator("#personalAssistantBtn").click();
  await detail.getByRole("button",{name:"暂停后续提醒"}).click();
  await expect(page.locator("#reminderStatus")).toHaveText("已暂停");
  await detail.getByRole("button",{name:"恢复",exact:true}).click();
  await expect(page.locator("#reminderStatus")).toHaveText("已启用");
  await detail.getByRole("button",{name:"删除整条提醒"}).click();
  await page.locator("#appConfirmDialog").getByRole("button",{name:"取消",exact:true}).click();
  if (width <= 920) {
    await page.locator("#mobileReaderBackBtn").click();
    await expect(date("04")).toHaveAttribute("aria-selected","true");
    await expect(page.locator("#reminderAgenda .news-card.is-active")).toBeFocused();
  }
  await date("10").click();
  await expect(page.locator("#reminderAgenda")).toHaveText("当天没有提醒");
  await expect(paper.locator(".article-title")).toHaveCount(0);
});

test("总览分开统计已启用、暂停和已结束提醒，日期筛选直接显示历史记录", async ({page,request}) => {
  await bookWithReports(request);
  const {reminders} = await (await request.get(api)).json();
  const follow = reminders.find(item => item.mode === "agent"), direct = reminders.find(item => item.mode === "direct");
  expect((await request.delete(api + "/" + follow.id)).ok()).toBe(true);
  expect((await request.patch(api + "/" + direct.id, {data:{action:"pause"}})).ok()).toBe(true);
  await page.goto("/");
  await openCalendar(page);
  const toggle = page.locator("#toggleReminderHistory"), title = page.locator("#reminderDetail h1");
  await expect(page.locator("#reminderListCount")).toHaveText("已启用 0 条");
  await expect(page.locator("#reminderAgenda .feed-date-heading")).toContainText("已暂停1 条");
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await expect(toggle).toContainText("1 条");
  await expect(title).toHaveText(direct.title);
  await page.locator('#reminderCalendar [data-calendar-day="2026-12-04"]').click();
  await expect(toggle).toBeHidden();
  await expect(page.locator("#reminderListCount")).toHaveText("1 次");
  await page.locator("#reminderAgenda .news-card").click();
  await expect(page.locator("#reminderDetail .is-current[open]")).toContainText("提问顺序尚未公布");
  await page.locator("#clearReminderDate").click();
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  expect((await request.delete(api + "/" + direct.id)).ok()).toBe(true);
  await page.locator("#refreshReminderCalendar").click();
  await expect(toggle).toContainText("2 条");
  await expect(title).toHaveCount(0);
  await toggle.press("Enter");
  await expect(page.locator("#recentCalendarReminders .news-card")).toHaveCount(2);
  await toggle.press("Space");
  await expect(page.locator("#reminderHistory")).toBeHidden();
  await expect(title).toHaveCount(0);
});

test("报告引文可往返，库外新闻保留原话和原站链接",async ({page,request}) => {
  await request.post("/__test/personal-assistant",{data:{reset:true}});
  await request.post("/__test/reports",{data:{}});
  const sources = [
    {id:"report:report-evening",url:"newsreader-report:report-evening",title:"合成晚报"},
    {id:"missing-news",url:"https://example.com/missing-news",title:"未收录的会议预告"}
  ];
  for (const [i,src] of sources.entries()) {
    await request.post("/__test/personal-reminder",{data:{now:"2026-12-07 08:00",
      quote:{item_id:src.id,url:src.url,title:src.title,quote_text:"待核实的安排",quote_source:"original",quote_paragraph:1},
      book:[{mode:"direct",title:"回看"+src.title,message_text:"准备资料。",schedule:{kind:"once",at:"2026-12-09 "+(i?"16:00":"09:00")}}]}});
    await expect.poll(async () => (await (await request.get(api)).json()).reminders.length).toBe(i+1);
  }
  await page.setViewportSize({width:390,height:844});
  await page.goto("/");
  await openCalendar(page);
  const day = page.locator('#reminderCalendar [data-calendar-day="2026-12-09"]');
  await day.click();
  const rows = page.locator("#reminderAgenda .news-card"), source = page.locator('#reminderDetail [data-fold="source"]');
  await rows.first().click();
  await source.locator("summary").click();
  await source.getByRole("button",{name:"合成晚报",exact:true}).click();
  await expect(page.locator("#reportContent .article-title")).toHaveText("合成晚报");
  await page.locator("#mobileReaderBackBtn").click();
  await expect(source).toHaveAttribute("open","");
  await expect(source.locator("[data-quote-open]")).toBeFocused();
  await page.locator("#mobileReaderBackBtn").click();
  await expect(day).toHaveAttribute("aria-selected","true");
  await rows.last().click();
  await source.locator("summary").click();
  await expect(source).toContainText("未收录的会议预告");
  await expect(source).toContainText("待核实的安排");
  await expect(source.locator("[data-quote-open]")).toHaveCount(0);
  await expect(source.getByRole("link",{name:"查看来源网站原文"})).toHaveAttribute("href",sources[1].url);
});

for (const width of [1440,1100,390]) test.describe('提醒多引文 ' + width, () => {
  test.use({viewport:{width,height:900},isMobile:width<=920,hasTouch:width<=920});
  test('同一原始委托中的每段引文分别定位并恢复对应入口',async ({page,request}) => {
    await request.post('/__test/personal-assistant',{data:{reset:true}});
    await request.post('/__test/reports',{data:{}});
    const {items} = await (await request.get('/api/news?per=100&read_filter=all')).json();
    const news = items.find(item => item.detail_ready && item.url);
    const quotes = [{item_id:news.id,title:news.title,url:news.url,quote_text:'新闻引文',quote_source:'original'},
      {item_id:'report:report-evening',url:'newsreader-report:report-evening',title:'合成晚报',quote_source:'original',quote_text:'报告引文'}];
    await request.post('/__test/personal-reminder',{data:{now:'2026-12-07 08:00',quotes,book:[
      {mode:'direct',title:'核对两份材料',message_text:'对照新闻和报告。',schedule:{kind:'once',at:'2026-12-09 09:00'}}]}});
    await expect.poll(async () => (await (await request.get(api)).json()).reminders.length).toBe(1);
    await page.goto('/'); await openCalendar(page);
    if (width <= 920) await page.locator('#reminderAgenda .news-card').first().click();
    const source = page.locator('#reminderDetail [data-fold="source"]');
    await source.locator('summary').click();
    await expect(source.locator('[data-quote-open]')).toHaveText([news.title,'合成晚报']);
    await checkReadingAppearances(page, async scale => {
      const metrics = await source.evaluate(el => [el.scrollWidth-el.clientWidth, Number(getComputedStyle(el).getPropertyValue('--reading-scale')),
        [...el.querySelectorAll('[data-quote-open]')].every(link => link.getBoundingClientRect().width <= el.clientWidth + 1)]);
      expect(metrics[0]).toBeLessThanOrEqual(1); expect(metrics.slice(1)).toEqual([scale,true]);
    });
    const report = source.locator('[data-quote-open="1"]');
    await report.click();
    await expect(page.locator('#reportProse')).toBeVisible();
    await page.locator(width <= 920 ? '#mobileReaderBackBtn' : '#reportReminderBackBtn').click();
    await expect(report).toBeFocused();
  });
});
