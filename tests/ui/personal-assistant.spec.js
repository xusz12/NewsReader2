import { test, expect } from "@playwright/test";
import { checkReadingAppearances, chooseTheme, choosePicker, answerConfirm, openSettings } from "./helpers.js";

test.beforeEach(async ({request}) => {
  await request.post("/__test/personal-assistant", {data:{reset:true}});
  const {profile}=await (await request.get("/api/personal-assistant/profile")).json();
  await request.put("/api/personal-assistant/profile", {data:{...profile,name:"测试助手"}});
});

async function ready(page) {
  await page.goto("/");
  await expect(page.locator("#feedCardList .news-card").first()).toBeVisible();
}
async function open(page, name="测试助手") {
  const trigger = page.locator("#personalAssistantBtn");
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  if (await page.locator("[data-personal-back]").isVisible()) await page.locator("[data-personal-back]").click();
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
  await expect(page.locator("#personalAssistantName")).toHaveText(name);
  await expect(page.locator("#personalAssistantStatus")).not.toContainText("正在读取");
}
async function send(page, text) {
  await page.locator("#personalAssistantInput").fill(text);
  await page.locator("#personalAssistantSend").click();
  await expect(page.locator("#personalAssistantMessages")).toContainText("已查询 NR 库内");
  await expect(page.locator("#personalAssistantStatus")).toContainText("本轮已完成");
}
async function openAssistantSettings(page, name="测试助手") {
  if (await page.locator("#personalAssistantBtn").getAttribute("aria-expanded") !== "true") await page.locator("#personalAssistantBtn").click();
  await page.locator("#personalAssistantSettingsBtn").click();
  await expect(page.getByRole("tab",{name:"通用"})).toHaveAttribute("aria-selected","true");
  await expect(page.locator('[data-personal-field="name"]')).toHaveValue(name);
}

for (const width of [390, 1440]) test.describe(`引用对话 · ${width}`, () => {
  test.use({viewport:{width, height:850}, hasTouch:width === 390, isMobile:width === 390});
  const appearances = [
    ["light", "light", "standard"], ["dark", "dark", "large"],
    ["system", "light", "small"], ["system", "dark", "extra-large"], ["eink", "light", "extra-large"],
  ];
  for (const [theme, colorScheme, fontSize] of appearances) test(`选中和取消选中原句时保持阅读位置 · ${theme}/${colorScheme}/${fontSize}`, async ({page}) => {
    await page.emulateMedia({colorScheme});
    await ready(page);
    await chooseTheme(page, theme);
    const sizeLabel = await page.locator(`#fontSizeSelect-native option[value="${fontSize}"]`).textContent();
    await page.getByRole("combobox", {name:"阅读字号", exact:true}).click();
    await page.getByRole("option", {name:sizeLabel, exact:true}).click();
    await open(page);
    await send(page, Array.from({length:45}, (_, i) => `讨论第 ${i + 1} 段的进展。`).join("\n\n"));
    const stream = page.locator("#personalAssistantMessages");
    const action = page.getByRole("button", {name:"引用并追问"});
    const jump = page.getByRole("button", {name:"回到底部"});
    const latest = stream.locator(".assistant .agent-bubble p").last();
    const earlier = stream.locator(".user .agent-bubble p").nth(15);
    for (const paragraph of [latest, earlier]) {
      if (paragraph === earlier) await paragraph.evaluate(el => el.scrollIntoView({block:"center"}));
      await expect(jump).toBeVisible({visible:paragraph === earlier});
      const layout = () => paragraph.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const stream = el.closest('[role="log"]');
        const range = document.createRange();
        range.selectNodeContents(el);
        return {top:stream.getBoundingClientRect().top, height:stream.clientHeight, scroll:stream.scrollTop,
          textTop:range.getBoundingClientRect().top, inputTop:document.getElementById("personalAssistantInput").getBoundingClientRect().top};
      });
      const before = await layout();
      await paragraph.evaluate(el => getSelection().selectAllChildren(el));
      await expect(action).toBeVisible();
      expect((await action.boundingBox()).y).toBeGreaterThanOrEqual(before.top + before.height);
      expect(await layout()).toEqual(before);
      await page.evaluate(() => getSelection().removeAllRanges());
      await expect(action).toBeHidden();
      expect(await layout()).toEqual(before);
    }
  });
  test("选中对话原句引用并追问，发送和刷新保留出处", async ({page, request}) => {
    await ready(page);
    await open(page);
    await send(page, "这周有哪些重要进展？");
    const input = page.locator("#personalAssistantInput"), draft = page.locator("#personalAssistantQuote");
    const action = page.getByRole("button", {name:"引用并追问"});
    await input.fill("可以举个例子吗？");
    for (const [role, fragment, label] of [["user","重要进展","你的消息"], ["assistant","独立工作区","助手回复"]]) {
      const bubble = page.locator(`#personalAssistantMessages .${role} .agent-bubble`).first();
      await bubble.evaluate((node, fragment) => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode, start = text.data.indexOf(fragment);
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(text, start);
          range.setEnd(text, start + fragment.length);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return;
        }
        throw new Error("找不到待选择的原句");
      }, fragment);
      await expect(action).toBeVisible();
      if (width === 390) await action.tap();
      else await action.press("Enter");
      if (width === 390) await expect(input).not.toBeFocused();
      else await expect(input).toBeFocused();
      await expect(draft.locator("p").last()).toHaveText(fragment);
      await expect(draft.locator("strong").last()).toContainText(label);
      await expect(input).toHaveValue("可以举个例子吗？");
    }
    await page.reload();
    await open(page);
    await expect(draft.locator("p")).toHaveText(["重要进展", "独立工作区"]);
    await page.locator("#personalAssistantSend").click();
    const saved = page.locator("#personalAssistantMessages .user").last();
    await expect(saved.locator(".thought-quote p")).toHaveText(["重要进展", "独立工作区"]);
    await expect(saved).toContainText("可以举个例子吗？");
    const {messages} = await (await request.get("/api/personal-assistant/threads/main")).json();
    expect(messages.at(-2).quote).toEqual(messages.at(-2).quotes[0]);
    expect(messages.at(-2).quotes[1]).toMatchObject({item_id:"message:" + messages[1].id,
      quote_source:"assistant_message", quote_text:"独立工作区", url:""});
  });
});

test("Control+Q 连续开合，切换新闻保留讨论和草稿", async ({page}) => {
  await ready(page);
  const panel = page.locator("#personalAssistantPanel");
  const input = page.locator("#personalAssistantInput");
  const trigger = page.locator("#personalAssistantBtn");
  await expect(trigger).toHaveAttribute("aria-keyshortcuts", "Control+q");
  await page.keyboard.press("Control+q");
  await expect(input).toBeFocused();
  await send(page, "对照阅读两篇新闻");
  await input.fill("正在写的下一句");
  await input.press("Control+q");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Control+q");
  await expect(input).toHaveValue("正在写的下一句");
  await expect(page.locator("#personalAssistantMessages")).toContainText("对照阅读两篇新闻");
  const cards = page.locator("#feedCardList .news-card");
  await cards.nth(1).locator(".news-card-title").click();
  await expect(cards.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(panel).toBeVisible();
  await expect(input).toHaveValue("正在写的下一句");
  await cards.nth(1).press("q");
  await expect(page.locator("#agentDock")).not.toHaveClass(/minimized/);
  await expect(panel).toBeVisible();
  await trigger.click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#agentDock")).not.toHaveClass(/minimized/);
});

test("收起期间的已完成回复点亮顶栏，刷新后仍可读", async ({page,request,browserName}) => {
  const trigger = page.locator("#personalAssistantBtn"), dot = page.locator("#personalAssistantDot");
  const status = page.locator("#personalAssistantStatus");
  await page.setViewportSize({width:390,height:844});
  await request.post("/__test/personal-assistant", {data:{mode:"compacting"}});
  await ready(page);
  await open(page);
  await page.locator("#personalAssistantInput").fill("收起后提醒我");
  await page.locator("#personalAssistantSend").click();
  await expect(status).toHaveText("正在整理上下文");
  await trigger.click();
  await expect(dot).toBeHidden();
  await request.post("/__test/personal-assistant", {data:{mode:"success"}});
  await expect(dot).toBeVisible({timeout:10000});
  await expect(trigger).toHaveAccessibleName("个人助手，有新回复");
  await page.locator(".topbar").screenshot({path:`.ui-artifacts/assistant-unread-${browserName}.png`});
  await page.reload();
  await expect(dot).toBeVisible();
  await trigger.click();
  await expect(dot).toBeHidden();
  await expect(status).toContainText("本轮已完成");
  const notice = async () => (await (await request.get("/api/personal-assistant/reply-notice")).json()).unread_job_id;
  await expect.poll(notice).toBeNull();
  await page.keyboard.press("Control+q");
  await expect(dot).toBeHidden();
  await page.reload();
  await expect(trigger).toHaveAccessibleName("个人助手");
});

for (const width of [390,1440]) test(`翻看旧对话时保留位置，浮动按钮回到最新回复 ${width}`, async ({page,request,browserName}) => {
  await page.setViewportSize({width,height:700});
  await ready(page);
  await open(page);
  const stream = page.locator("#personalAssistantMessages"), jump = page.getByRole("button",{name:"回到底部"});
  await expect(jump).toBeHidden();
  await send(page, Array.from({length:40}, (_, i) => `资料第 ${i+1} 段。`).join("\n\n"));
  await expect(jump).toBeHidden();
  await request.post("/__test/personal-assistant",{data:{mode:"compacting"}});
  await page.locator("#personalAssistantInput").fill("再核对一下");
  await page.locator("#personalAssistantSend").click();
  await expect(page.locator("#personalAssistantStatus")).toHaveText("正在整理上下文");
  await stream.evaluate(el => {el.scrollTop = 0;});
  await expect(jump).toBeVisible();
  const input = page.locator("#personalAssistantInput");
  await input.fill("留给下一轮的草稿");
  await page.locator("#personalAssistantSettingsBtn").click();
  await expect(page.getByRole("tab",{name:"通用"})).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab",{name:"工作区"})).toBeFocused();
  await request.post("/__test/personal-assistant",{data:{mode:"success"}});
  await expect.poll(async () => (await (await request.get("/api/personal-assistant/reply-notice")).json()).unread_job_id).toBeTruthy();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#personalAssistantDot")).toBeVisible();
  await page.locator("[data-personal-back]").click();
  await expect(input).toHaveValue("留给下一轮的草稿");
  await expect(page.locator("#personalAssistantStatus")).toContainText("本轮已完成");
  expect(await stream.evaluate(el => el.scrollTop)).toBe(0);
  const notice = async () => (await (await request.get("/api/personal-assistant/reply-notice")).json()).unread_job_id;
  expect(await notice()).toBeTruthy();
  await expect(page.locator("#personalAssistantDot")).toBeHidden();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#personalAssistantStatus")).toContainText("本轮已完成");
  await expect(jump).toBeVisible();
  expect(await stream.evaluate(el => el.scrollTop)).toBe(0);
  await page.locator("#personalAssistantPanel").screenshot({path:`.ui-artifacts/assistant-jump-${width}-${browserName}.png`});
  await jump.click();
  await expect(jump).toBeHidden();
  await expect(stream).toBeFocused();
  expect(await stream.evaluate(el => el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(2);
  await expect.poll(notice).toBeNull();
});

test("长回复仍在屏内时也能跳到末尾", async ({page}) => {
  const answer = Array.from({length:80}, (_, i) => `讨论第 ${i+1} 段。`).join("\n\n");
  await page.route("**/api/personal-assistant/threads/main", route => route.fulfill({json:{
    ok:true, thread:{id:"long",is_main:true}, has_more:false, job:{id:"turn",status:"done"},
    messages:[{id:1,job_id:"turn",role:"user",status:"done",content:"展开说说。"},
      {id:2,job_id:"turn",role:"assistant",status:"done",content:answer}],
  }}));
  await ready(page);
  await open(page);
  const stream = page.locator("#personalAssistantMessages"), jump = page.getByRole("button",{name:"回到底部"});
  await expect(jump).toBeHidden();
  await stream.evaluate(el => {el.scrollTop = el.scrollHeight / 2;});
  await expect(jump).toBeVisible();
  await jump.press("Enter");
  await expect(jump).toBeHidden();
  await expect(stream).toBeFocused();
  expect(await stream.evaluate(el => el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(2);
});

test("工作区按剩余宽度折叠导航和列表，单栏可返回另选新闻", async ({page}) => {
  await page.setViewportSize({width:1720,height:900});
  await ready(page);
  const first = page.locator('#feedCardList .news-card').first();
  await first.locator('.news-card-title').click();
  await open(page);
  const nav = page.locator("#leftNavDrawer"), back = page.locator("#mobileReaderBackBtn");
  await expect(nav).toHaveCSS("width","248px");
  await page.setViewportSize({width:1719,height:900});
  await expect(nav).toHaveCSS("width","52px");
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
  await page.setViewportSize({width:1100,height:900});
  await expect(back).toBeHidden();
  await expect(page.locator("#feedColFeed")).toHaveCSS("width","340px");
  await expect(page.locator("#detailPanelFeed")).toHaveCSS("width","348px");
  await expect(page.locator("#feedColFeed")).toHaveJSProperty("inert",false);
  await page.setViewportSize({width:1099,height:900});
  await expect(back).toBeVisible();
  await expect(page.locator("#feedColFeed")).toHaveJSProperty("inert",true);
  await back.click();
  const next = page.locator("#feedCardList .news-card").nth(1);
  await next.locator(".news-card-title").click();
  await expect(next).toHaveAttribute("aria-current","true");
  await expect(back).toBeVisible();
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
  await page.keyboard.press("Control+q");
  await expect(page.locator("#openNavBtn")).toBeHidden();
  await expect(back).toBeHidden();
  await expect(next).toHaveAttribute("aria-current","true");
});

test("Esc 逐层关闭左侧设置和文章问答，返回单栏列表时保留助手与草稿", async ({page}) => {
  await page.setViewportSize({width:1024,height:900});
  await ready(page);
  await page.locator("#feedCardList .news-card-title").first().click();
  await open(page);
  const workspace = page.locator("#feedView"), panel = page.locator("#personalAssistantPanel");
  const input = page.locator("#personalAssistantInput"), articleChat = page.locator("#agentDockToggleBtn");
  await expect(workspace).toHaveClass(/mobile-reader-active/);
  await input.fill("对照阅读的草稿");

  await openAssistantSettings(page);
  await expect(panel).toBeVisible();
  await expect(input).toBeHidden();
  await page.locator('[data-personal-field="name"]').press("Escape");
  await expect(input).toBeVisible();
  await openSettings(page);
  await input.press("Escape");
  await expect(workspace).toHaveClass(/settings-active/);
  await page.locator("#settingsListTitle").press("Escape");
  await expect(workspace).not.toHaveClass(/settings-active/);
  await expect(workspace).toHaveClass(/mobile-reader-active/);
  await expect(panel).toBeVisible();

  await articleChat.click();
  await expect(articleChat).toHaveAttribute("aria-expanded","true");
  await page.locator("#agentPromptInput").press("Escape");
  await expect(articleChat).toHaveAttribute("aria-expanded","false");
  await expect(articleChat).toBeFocused();
  await expect(workspace).toHaveClass(/mobile-reader-active/);
  await expect(panel).toBeVisible();

  await articleChat.press("Escape");
  await expect(workspace).not.toHaveClass(/mobile-reader-active/);
  await expect(page.locator("#feedColFeed")).toHaveJSProperty("inert",false);
  await expect(panel).toBeVisible();
  await expect(input).toHaveValue("对照阅读的草稿");
});

test("手机收起助手后返回同一篇文章和滚动位置", async ({page}) => {
  await page.setViewportSize({width:390,height:700});
  await ready(page);
  await page.locator('[data-id="ui-064"] .news-card-title').click();
  await expect(page.locator("#articleBodyContent > p").first()).toBeVisible();
  const reader = page.locator("#detailScrollArea");
  const previous = await reader.evaluate(el => { el.scrollTop = 240; return el.scrollTop; });
  expect(previous).toBeGreaterThan(0);
  await page.locator("#personalAssistantBtn").click();
  await expect(page.locator("#personalAssistantInput")).not.toBeFocused();
  await expect(page.locator("#feedView")).toHaveJSProperty("inert",true);
  await expect(page.locator("#mobileBottomNav")).toHaveJSProperty("inert",true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
  await expect(page.locator("#feedView")).toHaveClass(/mobile-reader-active/);
  await page.keyboard.press("Control+q");
  await expect(page.locator("#personalAssistantPanel")).toBeHidden();
  await expect(page.locator("#feedView")).toHaveClass(/mobile-reader-active/);
  await expect(page.locator("#feedView")).toHaveJSProperty("inert",false);
  await expect(page.locator("#mobileBottomNav")).toHaveJSProperty("inert",false);
  await expect(reader).toHaveJSProperty("scrollTop", previous);
});

for (const width of [390,1440]) test(`首次未命名即可开始讨论，之后可以取名 ${width}`, async ({page,request}) => {
  await request.post("/__test/personal-assistant", {data:{reset:true}});
  await page.setViewportSize({width,height:900});await ready(page);await open(page,"个人助手");
  await expect(page.locator("#personalAssistantInput")).toBeEnabled();
  await expect(page.locator("#personalAssistantSend")).toBeDisabled();
  await page.screenshot({path:`.ui-artifacts/personal-unnamed-${width}.png`});
  await send(page,"未命名时的第一轮");
  await openAssistantSettings(page,"");
  const name=page.locator('[data-personal-field="name"]');
  await expect(name).toHaveValue("");
  await expect(page.locator("#personalSettingsStatus")).not.toContainText("名字不能为空");
  await name.fill("我取的名字");
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect(page.locator("#personalSettingsStatus")).toHaveText("个人助手已保存");
  await open(page,"我取的名字");
  await expect(page.locator("#personalAssistantInput")).toBeEnabled();
  await send(page,"从这段讨论开始");
  await page.reload();await open(page,"我取的名字");
  await expect(page.locator("#personalAssistantMessages")).toContainText("从这段讨论开始");
});

test("独立讨论跨新闻、重载保留，自动记忆可查看修改删除", async ({page,request}) => {
  const errors=[];page.on("pageerror",error=>errors.push(error.message));
  await ready(page);await open(page);
  await send(page,"记住：我关注政策的长期影响，而不是只看当天价格");
  const {thread: first} = await (await request.get("/api/personal-assistant/threads/main")).json();
  await expect(page.locator("#personalAssistantNew, #personalThreadPicker")).toHaveCount(0);
  await send(page,"查看最近的新闻");
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#feedCardList .news-card-title").nth(1).click();
  await page.locator("#personalAssistantBtn").click();
  await expect(page.locator("#personalAssistantMessages")).toContainText("查看最近的新闻");
  await page.reload();await open(page);
  await expect(page.locator("#personalAssistantMessages")).toContainText("查看最近的新闻");
  await expect(page.locator("#personalAssistantMessages")).toContainText("而不是只看当天价格");
  await openAssistantSettings(page);
  await page.getByRole("tab",{name:"工作区"}).click();
  await page.getByRole("combobox",{name:"记忆文件",exact:true}).click();
  await page.getByRole("option",{name:"关注方向",exact:true}).click();
  const editor=page.getByRole("textbox",{name:"记忆内容"});
  await expect(editor).toContainText("消息 #");
  await editor.fill("我的观点有修正：关注政策传导的时间差。");
  await page.getByRole("button",{name:"保存记忆",exact:true}).click();
  await expect(page.locator("#personalMemoryEditor")).toContainText("记忆已保存");
  await expect((await request.get("/api/personal-assistant/memory/notes/%E5%85%B3%E6%B3%A8%E6%96%B9%E5%90%91.md")).ok()).toBeTruthy();
  await page.getByRole("button",{name:"删除记忆",exact:true}).click();await answerConfirm(page);
  await expect(page.locator("#personalMemoryEditor")).toContainText("记忆已删除");
  const memories=await (await request.get("/api/personal-assistant/memory")).json();
  expect(memories.files.map(f=>f.path)).not.toContain("notes/关注方向.md");
  expect((await (await request.get("/api/personal-assistant/threads/"+first.id)).json()).messages).toHaveLength(4);
  expect(errors).toEqual([]);
});

test("个人助手按账户目录选择 Gemini 模型和推理强度", async ({page,request}) => {
  await ready(page);
  await openAssistantSettings(page);
  await choosePicker(page, "Runtime", "Antigravity (AGY)");
  const refreshed = page.waitForRequest(request =>
    request.url().endsWith("/personal-assistant/model-options") && request.postDataJSON().refresh === true);
  await page.getByRole("button",{name:"刷新模型",exact:true}).click();
  await refreshed;
  await choosePicker(page, "模型", "Gemini QA");
  await choosePicker(page, "推理强度", "high");
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect(page.locator("#personalSettingsStatus")).toHaveText("个人助手已保存");
  await expect(page.locator("#personalAssistantRuntime")).toHaveText("Antigravity");
  const {profile} = await (await request.get("/api/personal-assistant/profile")).json();
  expect(profile.antigravity).toMatchObject({provider:"antigravity",model:"gemini-qa",reasoning_effort:"high"});
});

test("名字与 runtime 独立保存，原有模型设置不被改动", async ({page,request}) => {
  const original=(await (await request.get("/api/settings")).json()).agent;
  await ready(page);await open(page);await openAssistantSettings(page);
  await page.locator('[data-personal-field="name"]').fill("望远");
  await page.locator("#personalAssistantSettings").getByRole("combobox",{name:"Runtime",exact:true}).click();
  await page.getByRole("option",{name:"Codex",exact:true}).click();
  await expect(page.locator('[data-personal-field="codex.profile"], [data-personal-field="codex.provider"], input[name="personal.codex.model"]')).toHaveCount(0);
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect(page.locator("#personalSettingsStatus")).toHaveText("个人助手已保存");
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
  await expect(page.locator("#personalAssistantName")).toHaveText("望远");
  await expect(page.locator("#personalAssistantRuntime")).toHaveText("Codex");
  const profile=(await (await request.get("/api/personal-assistant/profile")).json()).profile;
  expect(profile.name).toBe("望远");expect(profile.runtime).toBe("codex");
  expect((await (await request.get("/api/settings")).json()).agent).toEqual(original);
});

test("停止与失败有明确状态，关窗继续运行，草稿不会丢失", async ({page,request}) => {
  await request.post("/__test/personal-assistant", {data:{mode:"wait"}});
  await ready(page);await open(page);
  await page.locator("#personalAssistantInput").fill("慢慢整理资料");
  await page.locator("#personalAssistantSend").click();
  await expect(page.getByRole("button",{name:"停止回复",exact:true})).toBeEnabled();
  await expect(page.locator("#personalAssistantMessages .assistant .agent-msg-actions")).toHaveCount(0);
  await page.locator("#personalAssistantInput").fill("下一条讨论的草稿");
  await expect(page.locator("#personalAssistantMessages")).toContainText("慢慢整理资料");
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#personalAssistantBtn").click();
  await expect(page.locator("#personalAssistantInput")).toHaveValue("下一条讨论的草稿");
  await page.getByRole("button",{name:"停止回复",exact:true}).click();
  await expect(page.locator("#personalAssistantStatus")).toContainText("已停止");
  await expect(page.locator("#personalAssistantMessages .assistant .agent-bubble").last()).toHaveText("本轮没有生成回复");
  await request.post("/__test/personal-assistant", {data:{mode:"fail"}});
  await page.locator("#personalAssistantSend").click();
  await expect(page.locator("#personalAssistantStatus")).toContainText("本轮未完成");
  await expect(page.locator("#personalAssistantMessages .assistant .agent-msg-actions")).toHaveCount(0);
  await expect(page.locator("#personalAssistantMessages .assistant .agent-bubble").last()).toHaveText("本轮没有生成回复");
  await request.post("/__test/personal-assistant", {data:{mode:"success"}});
  await send(page,"继续讨论");
});

test("生成期间只请求阶段，墨水屏气泡在完成时一次显示全文", async ({page,request}) => {
  const setMode = mode => request.post("/__test/personal-assistant", {data:{mode}});
  await setMode("web_search");
  await ready(page);
  await chooseTheme(page, "eink");
  await open(page);
  const gets = [];
  page.on("request", req => {
    const url = new URL(req.url());
    if (req.method() === "GET" && /\/api\/personal-assistant\/(profile|threads\/[^/]+)$/.test(url.pathname)) gets.push(url);
  });
  const status = page.locator("#personalAssistantStatus"), stream = page.locator("#personalAssistantMessages");
  await page.locator("#personalAssistantInput").fill("查询后再给我完整结论");
  await page.locator("#personalAssistantSend").click();
  const pending = stream.locator(".assistant").last();
  await expect(pending.locator(".agent-bubble")).toHaveText("正在整理资料…");
  const replyId = Number(await pending.getAttribute("data-message-id"));
  await stream.evaluate(el => {
    window.bubbleUpdates = [];
    new MutationObserver(() => window.bubbleUpdates.push(el.querySelector(".assistant .agent-bubble").innerText))
      .observe(el, {childList:true, subtree:true, characterData:true});
  });
  await expect(status).toHaveText("正在搜索网页…");
  await setMode("web_fetch");await expect(status).toHaveText("正在抓取来源网页…");
  await setMode("tool");await expect(status).toHaveText("正在查阅新闻库与记忆…");
  await setMode("writing");await expect(status).toHaveText("正在回复…");
  await status.evaluate(el => {
    window.stageChanges = 0;
    new MutationObserver(records => {window.stageChanges += records.length;})
      .observe(el, {childList:true, subtree:true, characterData:true});
  });
  const polls = gets.length;
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => gets.length).toBeGreaterThanOrEqual(polls + 2);
  expect(gets.every(url => url.search === "?status_only=1")).toBe(true);
  expect(await page.evaluate(() => window.bubbleUpdates)).toEqual([]);
  expect(await page.evaluate(() => window.stageChanges)).toBe(0);
  await setMode("success");
  await expect(status).toContainText("本轮已完成");
  const paragraphs = pending.locator(".agent-bubble p");
  await expect(paragraphs.first()).toHaveText(/已查询 NR 库内 \d+ 条新闻。/);
  await expect(paragraphs.last()).toHaveText("你的关注方向会保存在独立工作区，讨论可以随时继续。");
  expect(await page.evaluate(() => window.bubbleUpdates)).toEqual([await pending.locator(".agent-bubble").innerText()]);
  expect(gets.filter(url => url.search !== "?status_only=1").map(url => url.search)).toEqual(["?after=" + replyId]);
  const beforeResume = gets.length;
  const resumed = page.waitForResponse(res => new URL(res.url()).search === "?after=" + (replyId + 1));
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect((await (await resumed).json()).messages).toEqual([]);
  expect(gets.slice(beforeResume).map(url => url.search)).toEqual(["?after=" + (replyId + 1)]);
  await expect(stream.locator(".assistant")).toHaveCount(1);
});

test("历史每页 30 条，前台增量保留已载入的旧消息和阅读位置", async ({page,request}) => {
  test.setTimeout(60000);
  const base = "/api/personal-assistant/threads/main";
  async function anotherTurn(text) {
    const response = await request.post(base + "/messages", {data:{text, request_id:crypto.randomUUID()}});
    expect(response.ok()).toBe(true);
    await expect.poll(async () => (await (await request.get(base + "?status_only=1")).json()).job.status,
      {intervals:[50,100]}).toBe("done");
  }
  for (let n = 1; n <= 17; n++) await anotherTurn("历史问题 " + n);
  await ready(page);await open(page);
  const stream = page.locator("#personalAssistantMessages"), rows = stream.locator("[data-message-id]");
  const jump = page.getByRole("button",{name:"回到底部"});
  await expect(rows).toHaveCount(30);
  await stream.evaluate(el => {el.scrollTop=0;});
  await expect(jump).toBeVisible();
  const firstId = await rows.first().getAttribute("data-message-id");
  const anchor = stream.locator(`[data-message-id="${firstId}"]`);
  const position = () => anchor.evaluate(el => el.getBoundingClientRect().top);
  const top = await position();
  const older = page.waitForResponse(res => new URL(res.url()).search === "?before=" + firstId);
  await stream.getByRole("button",{name:"载入更早消息"}).click();
  expect((await (await older).json()).messages).toHaveLength(4);
  await expect(rows).toHaveCount(34);
  await expect.poll(async () => Math.abs(await position() - top)).toBeLessThanOrEqual(2);
  await anotherTurn("另一个窗口提交的消息");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(rows).toHaveCount(36);
  await expect(stream.locator(".user").last()).toContainText("另一个窗口提交的消息");
  expect(await rows.evaluateAll(nodes => new Set(nodes.map(node => node.dataset.messageId)).size)).toBe(36);
  await expect(rows.first()).toContainText("历史问题 1");
  expect(Math.abs(await position() - top)).toBeLessThanOrEqual(2);
  await expect(jump).toBeVisible();
  const unread = async () => (await (await request.get("/api/personal-assistant/reply-notice")).json()).unread_job_id;
  expect(await unread()).toBeTruthy();
  await jump.click();
  await expect(jump).toBeHidden();
  await expect.poll(unread).toBeNull();
  const lastId = Number(await rows.last().getAttribute("data-message-id"));
  await page.locator("#personalAssistantBtn").click();
  for (let n = 1; n <= 16; n++) await anotherTurn("离开期间的问题 " + n);
  const reset = page.waitForResponse(res => new URL(res.url()).search === "?after=" + (lastId + 1));
  await open(page);
  const latest = await (await reset).json();
  expect(latest.reset).toBe(true);
  expect(latest.messages).toHaveLength(30);
  await expect(rows).toHaveCount(30);
  await expect(rows.first()).toHaveAttribute("data-message-id", String(latest.messages[0].id));
  await expect(stream.getByRole("button",{name:"载入更早消息"})).toBeAttached();
});

test("另一窗口原轮重试后，最终增量请求可从断线恢复", async ({page,request}) => {
  await request.post("/__test/personal-assistant", {data:{mode:"fail"}});
  await ready(page);await open(page);
  const stream = page.locator("#personalAssistantMessages"), status = page.locator("#personalAssistantStatus");
  await page.locator("#personalAssistantInput").fill("重新核对来源");
  await page.locator("#personalAssistantSend").click();
  await expect(status).toContainText("本轮未完成");
  const base = "/api/personal-assistant/threads/main";
  const failed = await (await request.get(base)).json();
  const [user, reply] = failed.messages;
  await request.post("/__test/personal-assistant", {data:{mode:"writing"}});
  const newJob = crypto.randomUUID();
  const sent = await request.post(base + "/messages", {data:{retry_job:failed.job.id,request_id:newJob}});
  expect(sent.ok()).toBe(true);
  const retry = page.waitForResponse(res => new URL(res.url()).search === "?after=" + user.id);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  expect((await (await retry).json()).messages.map(m => [m.id, m.job_id])).toEqual([[user.id,newJob],[reply.id,newJob]]);
  await expect(status).toHaveText("正在回复…");
  await expect(stream.locator(".assistant .agent-bubble")).toHaveText("正在整理资料…");
  let attempts = 0;
  await page.route(url => url.pathname.endsWith("/threads/" + failed.thread.id) && url.search === "?after=" + reply.id,
    route => ++attempts === 1 ? route.abort("connectionreset") : route.continue());
  await request.post("/__test/personal-assistant", {data:{mode:"success"}});
  await expect(status).toContainText("本轮已完成", {timeout:10000});
  expect(attempts).toBe(2);
  await expect(stream.locator("[data-message-id]")).toHaveCount(2);
  await expect(stream.locator(".assistant")).toHaveAttribute("data-message-id", String(reply.id));
  await expect(stream.locator(".assistant")).toContainText("讨论可以随时继续");
});

for (const width of [390,1440]) test(`联网进度和停止后的重试保留草稿 ${width}`, async ({page,request}) => {
  await request.post("/__test/personal-assistant",{data:{mode:"web_search"}});
  await page.setViewportSize({width,height:900});await ready(page);await open(page);
  const input=page.locator("#personalAssistantInput"), status=page.locator("#personalAssistantStatus");
  await input.fill("上次那条新闻后来怎么样了？");await page.locator("#personalAssistantSend").click();
  await expect(status).toContainText("正在搜索网页");
  await request.post("/__test/personal-assistant",{data:{mode:"web_fetch"}});
  await expect(status).toContainText("正在抓取来源网页");
  await input.fill("下一条问题的草稿");
  await page.getByRole("button",{name:"停止回复",exact:true}).click();await expect(status).toContainText("已停止");
  await request.post("/__test/personal-assistant",{data:{mode:"success"}});
  await page.locator("#personalAssistantRetry").click();await expect(status).toContainText("本轮已完成");
  await expect(input).toHaveValue("下一条问题的草稿");
  await expect(page.locator("#personalAssistantMessages .user")).toHaveCount(1);
});

for (const width of [390,1440]) test(`已停止的空回复不会在下一轮重新显示为生成中 ${width}`, async ({page,request}) => {
  await request.post("/__test/personal-assistant", {data:{mode:"wait_empty"}});
  await page.setViewportSize({width,height:900});await ready(page);await open(page);
  await page.locator("#personalAssistantInput").fill("第一轮");
  await page.locator("#personalAssistantSend").click();
  await expect(page.locator("#personalAssistantMessages")).toContainText("正在整理资料");
  await page.getByRole("button",{name:"停止回复",exact:true}).click();
  await expect(page.locator("#personalAssistantStatus")).toContainText("已停止");
  await expect(page.locator("#personalAssistantMessages .assistant").first()).toContainText("本轮没有生成回复");
  await page.locator("#personalAssistantInput").fill("第二轮");
  await page.locator("#personalAssistantSend").click();
  await expect(page.getByRole("button",{name:"停止回复",exact:true})).toBeEnabled();
  await expect(page.locator("#personalAssistantMessages .assistant").first()).toContainText("本轮没有生成回复");
  await expect(page.locator("#personalAssistantMessages .assistant").last()).toContainText("正在整理资料");
  await page.getByRole("button",{name:"停止回复",exact:true}).click();
  await expect(page.locator("#personalAssistantStatus")).toContainText("已停止");
});

for (const [width,assistantWidth] of [[320,320],[390,390],[920,920],[921,360],[1024,360],[1279,400],[1280,400],[1440,403.2],[1512,423.36],[1720,440]]) test(`个人助手在主题与屏宽 ${width} 下可操作`,async({page})=>{
  await page.setViewportSize({width,height:900});await ready(page);
  for(const [theme,colorScheme] of [["light","light"],["dark","dark"],["system","light"],["system","dark"],["eink","light"]]) {
    await page.emulateMedia({colorScheme});await chooseTheme(page,theme);await open(page);
    const panel=page.locator("#personalAssistantPanel");
    const bounds=await panel.boundingBox();
    expect(bounds.x + bounds.width).toBe(width);
    expect(bounds.width).toBeCloseTo(assistantWidth,1);
    expect(bounds.y).toBe(await page.locator(".topbar").evaluate(el => el.getBoundingClientRect().bottom));
    expect(bounds.y + bounds.height).toBe(900);
    expect(await page.locator(".topbar-right").evaluate(el => el.lastElementChild.id)).toBe("personalAssistantBtn");
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await expect(page.locator("#personalAssistantSend")).toBeVisible();
    await expect(page.locator("#personalAssistantInput")).toBeVisible();
    const input=page.locator("#personalAssistantInput");
    await input.fill("正在整理的草稿");
    await expect(panel.getByRole("button",{name:"个人助手设置",exact:true})).toBeVisible();
    if (width > 920) {
      expect(await page.locator(".workspace-view").evaluate(el=>el.getBoundingClientRect().right)).toBe(bounds.x);
    } else {
      expect(await page.locator("#feedView").evaluate(el=>el.inert)).toBe(true);
    }
    await expect(input).toHaveValue("正在整理的草稿");
    if (width === 390 || width === 1440) {
      await page.screenshot({path:`.ui-artifacts/personal-${width}-${theme}-${colorScheme}.png`});
      await openAssistantSettings(page);
      const tabs = page.getByRole("tablist",{name:"个人助手设置"});
      const bounds = await tabs.getByRole("tab").evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
      expect(Math.max(...bounds) - Math.min(...bounds)).toBeLessThan(1);
      await expect(page.locator("#feedView")).not.toHaveClass(/settings-active/);
      if (theme === "light") await page.screenshot({path:`.ui-artifacts/assistant-general-${width}.png`});
      await tabs.getByRole("tab",{name:"工作区"}).click();
      await expect(page.getByRole("textbox",{name:"记忆内容"})).toBeVisible();
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.locator("[data-personal-back]").click();
      await expect(input).toHaveValue("正在整理的草稿");
    }
    await page.locator("#personalAssistantBtn").click();
    await expect(page.locator("#personalAssistantBtn")).toBeFocused();
  }
  await open(page);await openAssistantSettings(page);
  const back = page.getByRole("button",{name:"返回对话",exact:true});
  await expect(back).toHaveText("");
  await expect(back).toHaveClass(/topbar-ghost-btn/);
  await expect(back.locator("svg")).toBeVisible();
  const tabs = page.getByRole("tablist",{name:"个人助手设置"});
  for (const name of ["工作区","提醒","通用"]) {
    await tabs.getByRole("tab",{name,exact:true}).click();
    const area = page.getByRole("tabpanel",{name,exact:true});
    await expect(area.locator(".settings-section-card").first()).toBeVisible();
    await expect.poll(() => area.evaluate(node => {
      const slider = node.parentElement.querySelector("[role=tablist]").getBoundingClientRect();
      const cards = [...node.querySelectorAll(".settings-sheet > .settings-section-card")];
      if (!cards.length) return Infinity;
      return Math.max(...cards.map(card => {
        const rect = card.getBoundingClientRect();
        return Math.max(Math.abs(rect.left - slider.left), Math.abs(rect.right - slider.right));
      }));
    })).toBeLessThan(0.1);
  }
  await page.locator('[data-personal-field="name"]').fill("等待保存的名字");
  expect(await page.locator("#personalAssistantSettings").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.screenshot({path:`.ui-artifacts/personal-settings-${width}.png`});
});

test("大字号、手机键盘缩小视口与输入法不触发误发送", async({page,request})=>{
  await page.setViewportSize({width:390,height:844});await ready(page);await open(page);
  await page.locator("#personalAssistantInput").fill("一段很长的想法\n".repeat(10));
  await page.locator("#personalAssistantInput").dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true});
  expect((await (await request.get("/api/personal-assistant/threads/main")).json()).thread).toBeNull();
  for(const height of [460,390,844]) {
    await page.setViewportSize({width:390,height});
    await expect.poll(async()=>{const box=await page.locator("#personalAssistantSend").boundingBox();return box.y+box.height;}).toBeLessThanOrEqual(height);
  }
  await page.locator("#personalAssistantBtn").click();
  await page.getByRole("combobox",{name:"阅读字号",exact:true}).click();await page.getByRole("option",{name:"特大（130%）",exact:true}).click();
  await open(page);await send(page,"展示正文阅读字号");
  expect(await page.locator("#personalAssistantMessages .agent-bubble").first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(14);
});

test("整理上下文期间可继续写草稿并停止",async({page,request})=>{
  await request.post("/__test/personal-assistant",{data:{mode:"compacting"}});
  await ready(page);await open(page);
  const input=page.locator("#personalAssistantInput");
  await input.fill("继续讨论");await page.locator("#personalAssistantSend").click();
  await expect(page.locator("#personalAssistantStatus")).toHaveText("正在整理上下文");
  await input.fill("下一条草稿");await page.getByRole("button",{name:"停止回复"}).click();
  await expect(page.locator("#personalAssistantStatus")).toContainText("已停止");
  await expect(input).toHaveValue("下一条草稿");
});

const excerpt = (text, n = 1) => ({item_id:"ui-064",title:"会议纪要",url:"https://example.test/meeting",
  quote_source:"original",quote_paragraph:n,quote_text:text});

for (const width of [1440, 1100, 390]) test.describe("消息操作 " + width, () => {
  test.use({viewport:{width,height:850}, isMobile:width <= 920, hasTouch:width <= 920});
  test("复制原文、多选排序、分享格式与草稿恢复",async ({page, request}) => {
    const quotes = [excerpt("第一段\n第二行"), excerpt("另一条依据", 2)];
    await page.addInitScript(quotes => {
      sessionStorage.setItem("nr_personal_assistant_draft", JSON.stringify({text:"**核对依据**",quotes}));
      Object.defineProperty(navigator,"clipboard",{value:undefined,configurable:true});
      document.execCommand = command => {
        if (command !== "copy") return false;
        window.copied = document.activeElement.value;
        return !window.copyFails;
      };
      Object.defineProperty(navigator,"share",{configurable:true,value:async value => {window.shared = value;}});
    }, quotes);
    await ready(page); await open(page);
    const toggle = page.locator('#personalSelectMessages'), stream = page.locator('#personalAssistantMessages');
    const bar = page.locator('#personalMessageBar'), input = page.locator('#personalAssistantInput');
    const draft = page.locator('#personalAssistantQuote');
    await expect(toggle).toBeDisabled();
    await send(page, "**核对依据**");
    const {messages} = await (await request.get("/api/personal-assistant/threads/main")).json();
    const user = stream.locator('.user').first(), assistant = stream.locator('.assistant').first();
    for (const [node, raw] of [[user,messages[0].content],[assistant,messages[1].content]]) {
      if (width > 920) await node.hover();
      await node.getByRole("button",{name:"复制消息"}).click();
      expect(await page.evaluate(() => window.copied)).toBe(raw);
      await expect(node.locator('[data-copy-message] polyline')).toBeAttached();
    }
    await input.fill("保留给下一轮的问题");
    for (const node of [user, assistant]) {
      await node.locator('.agent-bubble > p').first().evaluate(el => getSelection().selectAllChildren(el));
      await page.locator('#personalAssistantQuoteSelection').click();
    }
    await expect(draft.locator('.draft-quote')).toHaveCount(2);
    for (const quote of await user.locator('.thought-quote p').all()) {
      await quote.evaluate(node => getSelection().selectAllChildren(node));
      await expect(page.locator('#personalAssistantQuoteSelection')).toBeDisabled();
    }
    await page.evaluate(() => getSelection().removeAllRanges());
    await checkReadingAppearances(page, async scale => {
      const metrics = await assistant.locator('[data-copy-message]').evaluate(el => {
        const box = el.getBoundingClientRect(), actions = el.parentElement;
        return {size:[box.width,box.height],scale:Number(getComputedStyle(el).getPropertyValue('--reading-scale')),
          touch:matchMedia('(pointer:coarse)').matches, opacity:getComputedStyle(actions).opacity,
          inset:parseFloat(getComputedStyle(el,'::after').left), overflow:el.closest('.personal-assistant-view').scrollWidth-el.closest('.personal-assistant-view').clientWidth};
      });
      expect(metrics.size).toEqual([24,24]); expect(metrics.scale).toBe(scale); expect(metrics.overflow).toBeLessThanOrEqual(1);
      if (width <= 920) { expect(metrics.touch).toBe(true); expect(metrics.opacity).toBe("1"); expect(metrics.size[0]-2*metrics.inset).toBeGreaterThanOrEqual(44); }
    });
    await assistant.locator('[data-select-message]').click();
    await expect(toggle).toHaveAttribute('aria-pressed','true');
    await expect(assistant.getByRole('checkbox')).toBeChecked();
    await expect(input).toBeHidden(); await expect(draft).toBeHidden();
    await user.locator('.agent-bubble').evaluate(el => {window.originalBubble=el;});
    await user.getByRole('checkbox').check();
    expect(await user.locator('.agent-bubble').evaluate(el => el === window.originalBubble)).toBe(true);
    await checkReadingAppearances(page, async (scale, theme) => {
      const layout = await bar.evaluate(node => {
        const bubble = document.querySelector('#personalAssistantMessages .message-selected .agent-bubble');
        const box = node.getBoundingClientRect();
        return [box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, node.scrollWidth-node.clientWidth,
          getComputedStyle(bubble).outlineStyle, getComputedStyle(bubble).transitionDuration];
      });
      expect(layout[0]).toBe(true); expect(layout[1]).toBeLessThanOrEqual(1); expect(layout[2]).toBe('solid');
      if (theme === 'eink') expect(layout[3]).toBe('0s');
    });
    const expected = '### 你\n\n' + quotes.map(q => '> 会议纪要 · 引用原文第 ' + q.quote_paragraph + ' 段 · ' + q.url + '\n> ' + q.quote_text.replaceAll('\n','\n> ')).join('\n\n') +
        '\n\n**核对依据**\n\n---\n\n### 测试助手\n\n' + messages[1].content;
    await bar.getByRole('button',{name:'分享'}).click();
    expect((await page.locator('#personalMessageShare').boundingBox()).width).toBeLessThan(240);
    await page.keyboard.press("Control+q");
    await expect(page.locator('#personalMessageShare')).toBeVisible();
    await page.getByRole('button',{name:'系统分享'}).click();
    expect(await page.evaluate(() => window.shared.text)).toBe(expected);
    await page.evaluate(() => {
      Object.defineProperty(navigator,'share',{configurable:true,value:async () => {throw new DOMException('cancelled','AbortError');}});
      document.querySelector('#toast').textContent='';
    });
    await bar.getByRole('button',{name:'分享'}).click();
    await page.getByRole('button',{name:'系统分享'}).click();
    await expect(page.locator('#toast')).toHaveText('');
    await expect(bar).toContainText('已选 2 条');
    await page.evaluate(() => {window.copyFails=true;});
    await bar.getByRole('button',{name:'复制'}).click();
    await expect(bar).toContainText('已选 2 条');
    await page.evaluate(() => {window.copyFails=false;});
    await bar.getByRole('button',{name:'复制'}).click();
    expect(await page.evaluate(() => window.copied)).toBe(expected);
    await expect(bar).toBeHidden(); await expect(draft.locator('.draft-quote')).toHaveCount(2);
    await expect(input).toHaveValue("保留给下一轮的问题");
    await toggle.click();
    if (width > 920) {
      await openSettings(page); await page.locator("#settingsListTitle").press("Escape");
      await expect(bar).toBeVisible();
      await expect(toggle).not.toBeFocused();
    }
    await expect(bar.getByRole('button',{name:'复制'})).toBeDisabled();
    await user.locator('.agent-bubble > p').click();
    await expect(bar).toContainText('已选 1 条');
    await page.evaluate(() => Object.defineProperty(navigator,'share',{configurable:true,value:undefined}));
    const download = page.waitForEvent('download');
    await bar.getByRole('button',{name:'分享'}).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.md$/);
    const {readFile} = await import('node:fs/promises');
    expect(await readFile(await file.path(),'utf8')).toBe(expected.split('\n\n---\n\n')[0]+'\n');
    await expect(page.locator('#personalMessageShare')).toBeHidden();
    await page.keyboard.press('Escape'); await expect(bar).toBeHidden(); await expect(input).toBeVisible();
    await expect(page.locator('#personalAssistantPanel')).toBeVisible();
    await draft.getByRole('button',{name:'移除引文'}).first().click();
    await expect(draft.locator('.draft-quote')).toHaveCount(1);
  });
});

test('多引文发送快照保留在途新摘录，去重、上限与清空',async ({page}) => {
  const source = excerpt('发送时取这段');
  const originalRequest = crypto.randomUUID();
  await page.addInitScript(({quote,id}) => {
    sessionStorage.setItem('nr_personal_assistant_draft',JSON.stringify({text:'第一轮',quote,
      pendingRequest:{id,key:JSON.stringify({text:'第一轮',quote})}}));
  },{quote:source,id:originalRequest});
  await ready(page); await open(page);
  const firstSend = page.waitForRequest(r => r.method()==='POST' && r.url().endsWith('/threads/main/messages'));
  await send(page, '第一轮');
  expect((await firstSend).postDataJSON()).toMatchObject({request_id:originalRequest,quotes:[source]});
  const stream = page.locator('#personalAssistantMessages'), draft = page.locator('#personalAssistantQuote');
  const ask = page.locator('#personalAssistantQuoteSelection');
  async function attach(node) {
    await node.evaluate(el => getSelection().selectAllChildren(el)); await expect(ask).toBeEnabled(); await ask.click();
  }
  const earlier = stream.locator('.user .agent-bubble > p').first();
  await attach(earlier); await attach(earlier);
  await expect(draft.locator('blockquote')).toHaveCount(1);
  let release, reached;
  const held = new Promise(resolve => {release=resolve;});
  const sending = new Promise(resolve => {reached=resolve;});
  await page.route('**/api/personal-assistant/threads/main/messages',async route => {
    const response = await route.fetch();
    reached(route.request().postDataJSON()); await held; await route.fulfill({response});
  },{times:1});
  await page.locator('#personalAssistantInput').fill('第二轮');
  await page.locator('#personalAssistantSend').click();
  const payload = await sending;
  const later = stream.locator('.assistant .agent-bubble > p').last();
  try {
    await attach(later); await expect(draft.locator('blockquote')).toHaveCount(2);
  } finally {release();}
  await expect(draft.locator('blockquote')).toHaveCount(1);
  expect(payload.quotes.map(q => q.quote_text)).toEqual(['第一轮']);
  await expect(draft).toContainText('独立工作区');
  await expect(page.locator('#personalAssistantStatus')).toContainText('本轮已完成');
  await send(page,Array.from({length:12}, (_,i) => '资料第 ' + i + ' 段。').join('\n\n'));
  const paragraphs = stream.locator('.user').last().locator('.agent-bubble > p');
  for(let i=0;i<11;i++) await attach(paragraphs.nth(i));
  await expect(draft.locator('blockquote')).toHaveCount(10);
  expect(await draft.evaluate(el => el.clientHeight <= 160 && el.scrollHeight > el.clientHeight)).toBe(true);
  await expect(page.locator('#personalAssistantSend')).toBeInViewport();
  await draft.getByRole('button',{name:'清空'}).click();
  await expect(draft).toBeHidden();
});

test('跨页多选在增量中保留，重置裁剪已离开消息',async ({page}) => {
  const row = id => ({id, role:id % 2 ? 'user':'assistant',status:'done',content:'讨论消息 '+id});
  const packet = {thread:{id:"selection-thread",runtime:"codex"}, job:null, queued_chat:null};
  let incremental = {messages:[],has_more:false};
  await page.route('**/api/personal-assistant/threads/*', route => {
    const params = new URL(route.request().url()).searchParams;
    const data = params.has('status_only') ? {} : params.has('before') ? {messages:[row(1),row(2)],has_more:false} :
      params.has('after') ? incremental : {messages:[row(3),row(4)],has_more:true};
    return route.fulfill({json:{ok:true,...packet,...data}});
  });
  await ready(page); await open(page);
  const stream = page.locator('#personalAssistantMessages'), bar = page.locator('#personalMessageBar');
  await stream.locator('[data-message-id="4"] [data-select-message]').click();
  await stream.getByRole('button',{name:'载入更早消息'}).click();
  await stream.locator('[data-message-id="1"] input').check();
  await expect(bar).toContainText('已选 2 条');
  incremental = {messages:[row(5),row(6)],has_more:true};
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(stream.locator('[data-message-id="6"]')).toBeAttached();
  await expect(bar).toContainText('已选 2 条');
  incremental = {messages:[row(4), row(5),row(6)],has_more:true,reset:true};
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(bar).toContainText('已选 1 条');
  await expect(stream.locator('[data-message-id="4"] input')).toBeChecked();
  await page.locator('#personalAssistantSettingsBtn').click();
  await expect(page.locator('#personalSelectMessages')).toHaveAttribute('aria-pressed','false');
});
