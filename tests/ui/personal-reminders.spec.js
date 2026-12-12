import { test, expect } from "@playwright/test";
import { answerConfirm, openSettings } from "./helpers.js";

const base = "/api/personal-assistant";
const quote = {item_id:"n1", title:"会议公告", url:"https://example.test/meeting", quote_text:"周四公布议程",
  quote_source:"original", quote_paragraph:2};

async function control(request, data) {
  expect((await request.post("/__test/personal-reminder",{data})).ok()).toBe(true);
}

async function list(request) {
  return (await (await request.get(base+"/reminders")).json()).reminders;
}

async function thread(request) {
  return (await request.get(base+"/threads/main")).json();
}

test.beforeEach(async ({request}) => {
  await request.post("/__test/personal-assistant",{data:{reset:true}});
  await control(request,{book:["会前核查"]});
  await expect.poll(async () => (await list(request)).length).toBe(1);
});

async function drawer(page) {
  await page.goto("/");
  await page.locator("#personalAssistantBtn").click();
  await expect(page.locator("#personalAssistantMessages")).toContainText("已建立会议提醒。");
}

async function settings(page) {
  await page.goto("/");
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#personalAssistantSettingsBtn").click();
  await page.getByRole("tab",{name:"提醒"}).click();
  await expect(page.locator("#personalReminderSettings")).toContainText("会前核查");
}

test("抽屉常开时发现提醒、显示引文队列、允许撤回并优先回复",async ({page,request}) => {
  const quotes = [quote, {...quote,quote_text:"议程中的第二项",quote_paragraph:3}];
  await page.addInitScript(quotes => sessionStorage.setItem("nr_personal_assistant_draft",JSON.stringify({text:"结合引文再讲讲",quotes})),quotes);
  await drawer(page);
  const profile = (await (await request.get(base+"/profile")).json()).profile;
  const runtime = (await thread(request)).thread.runtime === "codex" ? "pi" : "codex";
  expect((await request.put(base+"/profile",{data:{...profile,runtime}})).ok()).toBe(true);
  await control(request,{hold:true,advance:true});
  const status=page.locator("#personalAssistantStatus"), stream=page.locator("#personalAssistantMessages");
  await expect(status).toHaveText("正在执行定时提醒「会前核查」 · 正在搜索网页…",{timeout:8000});
  await expect(page.locator("#personalAssistantRuntime")).toHaveText(runtime === "codex" ? "Codex" : "Pi");
  expect((await thread(request)).job.runtime).toBe(runtime);
  const reminderBubble = stream.locator("article").filter({hasText:"提醒：会前核查"});
  await expect(reminderBubble.locator(".agent-msg-actions")).toHaveCount(0);
  const id = await reminderBubble.getAttribute("data-message-id");
  await reminderBubble.evaluate(node => {window.observedReminder = node;});
  await expect(page.getByRole("button",{name:"停止回复",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"发送消息",exact:true}).click();
  await expect(status).toContainText("已排队");
  await expect(stream.locator('[data-message-id^="pending-user"]')).toContainText(quote.quote_text);
  await expect(stream.locator('[data-message-id^="pending-assistant"]')).toContainText("等待当前定时提醒完成后回复");
  await page.getByRole("button",{name:"取消排队消息"}).click();
  await expect(stream.locator('[data-message-id^="pending-"]')).toHaveCount(0);
  const input = page.locator("#personalAssistantInput"), draftQuote = page.locator("#personalAssistantQuote");
  await expect(input).toHaveValue("结合引文再讲讲");
  await expect(draftQuote.locator("blockquote p")).toHaveText(quotes.map(q => q.quote_text));
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("nr_personal_assistant_draft")).quotes)).toEqual(quotes);
  await page.getByRole("button",{name:"发送消息",exact:true}).click();
  await expect(status).toContainText("已排队");
  await input.fill("查询完成再回复我");
  await page.getByRole("button",{name:"取消排队消息"}).click();
  await expect(stream.locator('[data-message-id^="pending-"]')).toHaveCount(0);
  await expect(input).toHaveValue("查询完成再回复我");
  await expect(draftQuote).toBeHidden();
  await page.getByRole("button",{name:"发送消息",exact:true}).click();
  await expect(status).toContainText("已排队");
  await control(request,{hold:false});
  await expect(stream.locator('[data-message-id="'+id+'"]')).toContainText("公告已公布");
  expect(await reminderBubble.evaluate(node => node === window.observedReminder)).toBe(true);
  await page.evaluate(() => Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.copied=text;}}}));
  await reminderBubble.getByRole("button",{name:"复制消息"}).click();
  expect(await page.evaluate(() => window.copied)).toContain("公告已公布");
  await reminderBubble.getByRole("button",{name:"多选消息"}).click();
  await page.locator("#personalMessageBar [data-copy-selected]").click();
  expect(await page.evaluate(() => window.copied)).toContain(" · 提醒：会前核查");
  await expect(stream.locator("article").last()).toContainText("已查询 NR 库内");
  await expect(stream.locator('[data-message-id^="pending-"]')).toHaveCount(0);
  await expect.poll(async () => (await thread(request)).unread_job_id).toBeNull();
});

test("撤回请求抵达前已转为聊天时，输入区保持空白",async ({page,request}) => {
  await drawer(page);
  await control(request,{hold:true,advance:true});
  await expect(page.locator("#personalAssistantStatus")).toContainText("正在执行定时提醒",{timeout:8000});
  const input = page.locator("#personalAssistantInput");
  await input.fill("只发送一次的排队提问");
  await page.getByRole("button",{name:"发送消息",exact:true}).click();
  const cancel = page.getByRole("button",{name:"取消排队消息"});
  await expect(cancel).toBeVisible();
  const queued = (await thread(request)).queued_chat;
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  await page.route("**/threads/*/stop",async route => {await gate; await route.continue();});
  const response = page.waitForResponse(res => res.url().endsWith("/stop"));
  try {
    await cancel.click();
    await control(request,{hold:false});
    await expect.poll(async () => (await thread(request)).job.id).toBe(queued.request_id);
  } finally { release(); }
  expect((await (await response).json()).cancelled_request_id).toBeNull();
  await expect(page.locator("#personalAssistantMessages article").last()).toContainText("已查询 NR 库内");
  await expect(input).toHaveValue("");
});

test("历史聊天重试在原位可见时确认已读，请求期间禁用内联按钮",async ({page,request}) => {
  await page.setViewportSize({width:390,height:740});
  await request.post("/__test/personal-assistant",{data:{mode:"fail"}});
  await request.post(base+"/threads/main/messages",{data:{text:"重新核查这条消息",request_id:crypto.randomUUID()}});
  await expect.poll(async () => (await thread(request)).job.status).toBe("failed");
  const failed = await thread(request);
  const old = failed.messages.find(message => message.job_id === failed.job.id && message.role === "assistant");
  await control(request,{advance:true,answer:Array.from({length:64},(_,i) => "第"+(i+1)+"项会议准备进展。").join("\n\n")});
  await expect.poll(async () => (await thread(request)).job.kind).toBe("reminder");
  await expect.poll(async () => (await thread(request)).job.status).toBe("done");
  await request.post("/__test/personal-assistant",{data:{mode:"success"}});
  await drawer(page);
  const inline = page.locator('[data-retry-chat="'+failed.job.id+'"]');
  const stream = page.locator("#personalAssistantMessages");
  const bubble = stream.locator('[data-message-id="'+old.id+'"] .agent-bubble');
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  await page.route("**/api/personal-assistant/threads/main/messages",async route => {
    await gate;
    await route.continue();
  });
  try {
    await inline.click();
    await expect(inline).toBeDisabled();
    await stream.evaluate(node => {node.scrollTop = node.scrollHeight;});
  } finally { release(); }
  await expect(bubble).toContainText("已查询 NR 库内",{timeout:8000});
  const retried = await thread(request);
  expect(retried.job.kind).toBe("chat");
  expect(retried.unread_job_id).toBe(retried.job.id);
  const covered = await bubble.evaluate(node => node.getBoundingClientRect().bottom <= node.closest('[role="log"]').getBoundingClientRect().top);
  expect(covered).toBe(true);
  await bubble.evaluate(node => node.scrollIntoView({block:"center"}));
  expect(await stream.evaluate(node => node.scrollHeight-node.scrollTop-node.clientHeight)).toBeGreaterThan(2);
  await expect.poll(async () => (await thread(request)).unread_job_id).toBeNull();
  await page.locator("#personalAssistantBtn").click();
  await expect(page.locator("#personalAssistantBtn")).not.toHaveClass(/has-unread/);
});

for (const action of ["暂停","删除"]) test("设置中"+action+"运行中的提醒后，另一页抽屉移除气泡",async ({page,request,context}) => {
  await drawer(page);
  await control(request,{hold:true,advance:true});
  const bubble = page.locator("#personalAssistantMessages article").filter({hasText:"提醒：会前核查"});
  await expect(bubble).toBeVisible({timeout:8000});
  const other = await context.newPage();
  await settings(other);
  await other.locator("#personalReminderSettings").getByRole("button",{name:action,exact:true}).click();
  if (action === "删除") await answerConfirm(other);
  await expect.poll(async () => (await list(request))[0].status).toBe(action === "暂停" ? "paused" : "cancelled");
  await other.close();
  await page.bringToFront();
  await control(request,{hold:false});
  await expect(bubble).toHaveCount(0,{timeout:8000});
  const snap=await thread(request);
  expect(snap.messages).toHaveLength(2);
  expect(snap.unread_job_id).toBeNull();
});

test("失败提醒沿用回复红点，推送链接定位送达消息并消除未读",async ({page,request}) => {
  await control(request,{advance:true,failure:true});
  await expect.poll(async () => (await list(request))[0].status).toBe("failed");
  const state=await thread(request), reply=state.messages.at(-1);
  await page.goto("/");
  await expect(page.locator("#personalAssistantBtn")).toHaveClass(/has-unread/);
  await page.goto("/?nr_push=personal_reply&id="+state.thread.id+"&message="+reply.id);
  const article=page.locator('#personalAssistantMessages [data-message-id="'+reply.id+'"]');
  await expect(article).toBeFocused();
  await expect(article).toContainText("提醒：会前核查 · 未完成");
  await expect(article).toContainText("未登录");
  await expect(page.locator("#personalAssistantRetry")).toBeHidden();
  await expect.poll(async () => (await thread(request)).unread_job_id).toBeNull();
});

test("目录搜索可定位提醒；轮询和操作保留两处草稿与焦点",async ({page,request}) => {
  await page.goto("/");
  await openSettings(page);
  await page.locator("#settingsSearchInput").fill("会前准备");
  await page.locator("#settingsSearchResults").getByRole("button",{name:/助手定时提醒/}).click();
  const card=page.locator("#personalReminderSettings");
  await expect(card).toContainText("会前核查");
  const name=page.locator('[data-personal-field="name"]'), memory=page.locator("[data-personal-memory]");
  await page.getByRole("tab",{name:"通用"}).click();
  await name.fill("暂存的名字");
  await page.getByRole("tab",{name:"工作区"}).click();
  await memory.fill("暂存的长期记忆。");
  const reminders = page.getByRole("tab",{name:"提醒"});
  await reminders.click();
  await card.getByRole("button",{name:"暂停",exact:true}).click();
  await expect(card.getByRole("button",{name:"恢复",exact:true})).toBeFocused();
  await card.getByRole("button",{name:"恢复",exact:true}).click();
  await expect(card.getByRole("button",{name:"暂停",exact:true})).toBeFocused();
  const id = (await list(request))[0].id;
  await reminders.focus();
  await request.patch(base+"/reminders/"+id,{data:{action:"pause"}});
  await expect(card).toContainText("已暂停",{timeout:15000});
  await expect(reminders).toBeFocused();
  await expect(memory).toHaveValue("暂存的长期记忆。");
  await expect(name).toHaveValue("暂存的名字");
  await card.getByRole("button",{name:"删除",exact:true}).click();
  await answerConfirm(page,false);
  await expect(card.getByRole("button",{name:"删除",exact:true})).toBeFocused();
  await card.getByRole("button",{name:"删除",exact:true}).click();
  await answerConfirm(page);
  await card.locator("summary").click();
  await expect(card.locator("details")).toContainText("已删除");
  const purge = card.getByRole("button",{name:"彻底删除",exact:true});
  await purge.click();
  await expect(page.locator("#appConfirmMessage")).toContainText("执行记录");
  await answerConfirm(page,false);
  await expect(purge).toBeFocused();
  await purge.click();
  await answerConfirm(page);
  await expect(card.locator("details")).toHaveCount(0);
  await expect.poll(async () => (await list(request)).length).toBe(0);
  await page.getByRole("tab",{name:"工作区"}).click();
  await expect(memory).toHaveValue("暂存的长期记忆。");
  await page.getByRole("tab",{name:"通用"}).click();
  await expect(name).toHaveValue("暂存的名字");
  await expect(memory).toHaveValue("暂存的长期记忆。");
});

test("历史折叠区展示最近五十条，并更新可见范围外的清理计数",async ({page,request}) => {
  let oldest;
  for (let batch = 0; batch < 3; batch++) {
    const titles = Array.from({length:18}, (_,i) => "历史排期 " + (batch * 18 + i));
    await control(request,{book:titles});
    const pending = async () => (await list(request)).filter(item => item.status === "active" && titles.includes(item.title));
    await expect.poll(async () => (await pending()).length).toBe(titles.length);
    for (const item of await pending()) {
      oldest ??= item.id;
      expect((await request.delete(base+"/reminders/"+item.id)).ok()).toBe(true);
    }
  }
  await settings(page);
  const card = page.locator("#personalReminderSettings"), summary = card.locator("summary");
  await expect(summary).toContainText("最近 50 条，共 54 条");
  await summary.click();
  await expect(card.getByRole("button",{name:"彻底删除",exact:true})).toHaveCount(50);
  await expect(card.locator('[data-reminder="'+oldest+'"]')).toHaveCount(0);
  expect((await request.delete(base+"/reminders/"+oldest,{data:{expected_status:"cancelled"}})).ok()).toBe(true);
  await card.getByRole("button",{name:"刷新",exact:true}).click();
  await expect(summary).toContainText("最近 50 条，共 53 条");
  await expect(card.getByRole("button",{name:"彻底删除",exact:true})).toHaveCount(50);
  await page.goto("/");
  await page.locator("#navRemindersBtn").click();
  const toggle = page.locator("#toggleReminderHistory"), firstPage = page.locator("#recentCalendarReminders .news-card");
  await expect(page.locator("#reminderAgenda .news-card")).toHaveCount(1);
  await expect(page.locator("#reminderListCount")).toHaveText("已启用 1 条");
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await expect(toggle).toContainText("53 条");
  await expect(page.locator("#reminderHistory")).toBeHidden();
  await expect(page.getByRole("button", {name:"加载更早的提醒"})).toBeHidden();
  await toggle.click();
  await expect(firstPage).toHaveCount(50);
  await firstPage.first().evaluate(node => {window.firstCalendarReminder = node;});
  await page.getByRole("button", {name:"加载更早的提醒"}).click();
  const older = page.locator("#olderCalendarReminders .news-card");
  await expect(older).toHaveCount(3);
  await expect(page.locator("#reminderListCount")).toHaveText("已启用 1 条");
  await page.locator("#refreshReminderCalendar").click();
  await expect(toggle).toHaveAttribute("aria-expanded","true");
  expect(await firstPage.first().evaluate(node => node === window.firstCalendarReminder)).toBe(true);
  await expect(page.getByRole("button", {name:"加载更早的提醒"})).toBeHidden();
  await older.last().click();
  await expect(page.locator("#reminderDetail h1")).toHaveText(await older.last().locator(".news-card-title").innerText());
  await toggle.click();
  await expect(page.locator("#reminderDetail h1")).toHaveText("会前核查");
  await toggle.click();
  await expect(older.last()).toBeVisible();
});

for (const width of [320,390,920,921,1280,1440]) test("提醒布局与按钮可达 "+width+"px",async ({page,request}) => {
  await page.setViewportSize({width,height:900});
  await control(request,{book:["已结束的排期"]});
  await expect.poll(async () => (await list(request)).length).toBe(2);
  const history = (await list(request)).find(item => item.title === "已结束的排期");
  expect((await request.delete(base+"/reminders/"+history.id)).ok()).toBe(true);
  await settings(page);
  const card=page.locator("#personalReminderSettings");
  await card.locator("summary").click();
  for (const theme of ["light","dark","system","eink"]) {
    for (const font of ["small","standard","large","extra-large"]) {
      await page.evaluate(([theme,font]) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.dataset.fontSize = font;
      },[theme,font]);
      const overflow = await card.evaluate(element => [element,...element.querySelectorAll("article,button")].some(node =>
        node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().right > innerWidth + 1));
      expect(overflow,theme+" "+font).toBe(false);
      await expect(card.getByRole("button",{name:"暂停",exact:true})).toBeVisible();
      await expect(card.getByRole("button",{name:"彻底删除",exact:true})).toBeVisible();
    }
  }
  expect((await list(request))[0].status).toBe("active");
  await drawer(page);
  await control(request,{advance:true});
  const bubble=page.locator("#personalAssistantMessages article").filter({hasText:"提醒：会前核查"});
  await expect(bubble).toContainText("公告已公布",{timeout:8000});
  for (const theme of ["light","dark","system","eink"]) {
    await page.emulateMedia({colorScheme:theme === "system" || theme === "dark" ? "dark" : "light"});
    for (const font of ["small","standard","large","extra-large"]) {
      await page.evaluate(([theme,font]) => {
        document.documentElement.dataset.theme=theme;
        document.documentElement.dataset.fontSize=font;
      },[theme,font]);
      expect(await bubble.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1)).toBe(true);
      await expect(page.locator("#personalAssistantSend")).toBeVisible();
    }
  }
});
