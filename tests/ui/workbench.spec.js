import { openSettingsItem, expandProvider, choosePicker, answerConfirm, chooseTheme, openSettings } from './helpers.js';
import { test, expect } from "@playwright/test";
import fs from "node:fs";
const version = JSON.parse(fs.readFileSync(new URL("../../version.json", import.meta.url), "utf8")).version;
test.beforeEach(async ({ request }) => {
  const settings = await (await request.get("/api/settings")).json();
  await request.put("/api/settings", {
    data: {
      llm: settings.llm,
      agent: settings.agent,
      feed: { hidden_source_subkeys: [] },
    },
  });
});
async function ready(page) {
  await page.goto("/");
  await expect(page.locator("#feedCardList .news-card").first()).toBeVisible();
  await page.locator('#feedColFeed [data-filter="all"]').click();
  await expect(page.locator('[data-id="ui-000"]')).toBeVisible();
  await expect(page.locator("#articleBodyContent")).toBeVisible();
}
async function select(page, id = "ui-000") {
  if (!await page.locator(`[data-id="${id}"]`).count()) {
    await page.locator('#feedColFeed [data-filter="all"]').click();
    if ((await page.locator("#sortNewsBtn").getAttribute("aria-label")).includes("旧到新")) await page.locator("#sortNewsBtn").click();
    await expect(page.locator(`[data-id="${id}"]`)).toBeVisible();
  }
  await page.locator(`[data-id="${id}"] .news-card-title`).click();
  await expect(page.locator("#articleBodyContent")).toBeVisible();
}

test("independent release shows its version and disabled update source", async ({
  page,
}) => {
  await page.route("**/api/update/check?*", route => route.fulfill({ json: {
    ok: true, enabled: false, current_version: version, available: false,
    message: "独立项目尚未配置更新仓库，在线更新未启用。",
  } }));
  await ready(page);
  await expect(page).toHaveTitle(`News Reader ${version}`);
  await expect(page.locator(".brand-version")).toHaveText(version);
  await page.keyboard.press(",");
  await openSettingsItem(page, 'system');
  await page.locator("#checkUpdateBtn").click();
  await expect(page.locator("#updateResult")).toContainText(
    "独立项目尚未配置更新仓库",
  );
  await expect(page.locator("#applyUpdateBtn")).toBeHidden();
  const history = page.locator("#releaseNotes");
  await history.getByRole("button", {name:"版本记录", exact:true}).click();
  await expect(history.locator(".release-versions .accordion-trigger")).toHaveCount(10);
  await expect(history.getByRole("button", {name:version, exact:true})).toBeVisible();
  const next = history.getByRole("button", {name:"下一页"});
  while (await next.isEnabled()) await next.click();
  await history.getByRole("button", {name:"v0.0.1", exact:true}).click();
  await expect(history.getByRole("listitem").filter({hasText:"作为独立项目开始版本管理"})).toBeVisible();
});

test("page saves keep other drafts and edits made while the response is pending", async ({page, request}) => {
  const original = (await (await request.get("/api/settings")).json()).news_summary;
  const first = original.max_days === 17 ? 18 : 17;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/settings", async route => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch();
    await pending;
    await route.fulfill({response});
  });
  try {
    await ready(page);
    await openSettings(page);
    await openSettingsItem(page, 'pipeline');
    const field = page.locator('[name="collection.daily"]');
    const initialTimes = await field.inputValue();
    await field.fill("25:99");
    const summary = page.locator('[data-settings-tab="catchup"]');
    await openSettingsItem(page, 'catchup');
    const days = page.locator('[name="news_summary.max_days"]');
    await days.fill(String(first));
    const sent = page.waitForRequest(req => req.url().endsWith("/api/settings") && req.method() === "PUT");
    await page.locator("#settingsSaveBtn").click();
    expect((await sent).postDataJSON()).toEqual({news_summary:{...original, max_days:first}});
    await days.fill(String(first + 1));
    await openSettingsItem(page, 'pipeline');
    const received = page.waitForResponse(res => res.url().endsWith("/api/settings") && res.request().method() === "PUT");
    release();
    await received;
    await expect(field).toHaveValue("25:99");
    await page.locator("#settingsResetBtn").click();
    await expect(field).toHaveValue(initialTimes);
    await expect(page.locator("#settingsSaveBtn")).toBeHidden();
    await expect(page.locator('[data-settings-page="research"] [data-unsaved]')).toBeVisible();
    await openSettingsItem(page, 'catchup');
    await expect(days).toHaveValue(String(first + 1));
    await page.locator("#settingsResetBtn").click();
    await expect(days).toHaveValue(String(first));
    expect((await (await request.get("/api/settings")).json()).news_summary.max_days).toBe(first);
  } finally {
    release();
    await request.put("/api/settings", {data:{news_summary:original}});
  }
});

test("mobile collection times wrap and the shared picker appends to pasted times", async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await page.goto("/");
  await openSettings(page);
  await expect(page.locator('#feedColSettings [data-settings-page] strong')).toHaveText(["通用","采集与处理","研读与助手","API 与运行环境"]);
  await openSettingsItem(page, 'pipeline');
  const manual = await page.locator("#settingsCollectBtn").boundingBox();
  const detail = await page.locator(".settings-main").boundingBox();
  expect(manual.y + manual.height).toBeLessThanOrEqual(detail.y + detail.height);
  const daily = page.locator('[name="collection.daily"]');
  await daily.fill("09:00、11:20、12:30、13:40、14:50、16:00");
  expect(await daily.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  await daily.fill("08:05\n12:05");
  const picker = page.locator('[data-collection-times="daily"]');
  await picker.getByRole("button",{name:"选择每天采集时间"}).click();
  await picker.getByRole("combobox",{name:"每天采集时间小时"}).click();
  await page.getByRole("option",{name:"18 时",exact:true}).click();
  await picker.getByRole("combobox",{name:"每天采集时间分钟"}).click();
  await page.getByRole("option",{name:"40 分",exact:true}).click();
  await picker.getByRole("button",{name:"加入时刻"}).click();
  await expect(daily).toHaveValue("08:05、12:05、18:40");
  await expect(page.locator("#settingsSaveBtn")).toBeVisible();
});

test("three-column shell, real data and retired feature removal", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await ready(page);
  await expect(page.locator("#leftNavDrawer")).toBeVisible();
  await expect(page.locator("#feedColFeed")).toHaveCSS("width", "430px");
  await expect(page.locator("#leftNavDrawer")).toHaveCSS("width", "248px");
  await expect(page.locator("#navFeedBtn")).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    page.getByRole("button", { name: /^(提醒|复盘|跟踪|板块)$/ }),
  ).toHaveCount(0);
  expect(await page.locator('script[src*="news_summaries"]').count()).toBe(0);
  await select(page);
  await expect(page.locator("#articleMainTitle")).toContainText("美联储");
  expect(errors).toEqual([]);
});
test("read flags persist and card/reader stay synchronized", async ({
  page,
  request,
}) => {
  await request.patch("/api/news/ui-000/state", {
    data: { favorite: false },
  });
  await ready(page);
  await select(page);
  await page.locator("#btnToggleStar").click();
  await expect(
    page.locator('[data-id="ui-000"] [data-state="favorite"]'),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("m"); // Retired key leaves the favourite acknowledgement intact.
  await expect(page.locator('[data-id="ui-000"]')).toHaveClass(/read/);
  // The card updates optimistically; persistence completes asynchronously.
  await expect.poll(async () => (await (await request.get("/api/news/ui-000/detail")).json()).read_at).toBeTruthy();
  const detail = await (await request.get("/api/news/ui-000/detail")).json();
  expect(detail.favorite_at).toBeTruthy();
  expect(detail.read_at).toBeTruthy();
  await page.reload();
  await select(page);
  await expect(page.locator("#btnToggleStar")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.locator("#navFavoritesBtn").click();
  await expect(page.locator('[data-id="ui-000"]')).toBeVisible();
});
test("failed state mutation reports error and preserves state", async ({
  page,
  request,
}) => {
  await request.patch("/api/news/ui-000/state", { data: { favorite: false } });
  await ready(page);
  await select(page);
  await page.route("**/api/news/ui-000/state", (route) =>
    route.fulfill({
      status: 500,
      json: { ok: false, error: "database_unavailable" },
    }),
  );
  await page.locator("#btnToggleStar").click();
  await expect(page.locator("#toast")).toHaveClass(/show/);
  await expect(page.locator("#btnToggleStar")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});
test("search, source filters, pagination and unread cursor", async ({
  page,
}) => {
  await ready(page);
  await page.locator("#feedSearchInput").fill("台积电");
  await expect(page.locator("#feedCardList .news-card").first()).toContainText(
    "台积电",
  );
  expect(await page.locator("#feedCardList .news-card").count()).toBe(13);
  await page.locator("#feedSearchInput").fill("不存在的关键词__");
  await expect(page.locator("#feedCardList")).toContainText("当前范围没有新闻");
  await page.locator("#feedSearchInput").fill("");
  await expect(page.locator("#feedCardList .news-card").first()).toBeVisible();
  await page.locator('[data-source="reuters"]').click();
  await expect(page.locator("#feedCardList .news-card").first()).toContainText(
    "Reuters",
  );
  await page.locator('[data-source="all"]').click();
  await page.locator('[data-filter="unread"]').click();
  await page.locator("#loadMoreBtn").click();
  await expect
    .poll(() => page.locator("#feedCardList .news-card").count())
    .toBeGreaterThan(30);
  const ids = await page
    .locator("#feedCardList .news-card")
    .evaluateAll((nodes) => nodes.map((n) => n.dataset.id));
  expect(new Set(ids).size).toBe(ids.length);
});
test("multi-select controls are removed", async ({ page }) => {
  await ready(page);
  await expect(page.locator('[data-select], #batchActionBar')).toHaveCount(0);
});
test("saved article notes remain available without the removed editor", async ({
  page,
  request,
}) => {
  await request.post('/api/news/ui-000/notes', { data: { note: '重构后的阅读笔记 <script>alert(1)</script>' } });
  await ready(page);
  await select(page);
  await expect(page.locator('#articleNote, #saveArticleNoteBtn, .article-note-editor')).toHaveCount(0);
  await select(page, "ui-001");
  await select(page);
  await expect(page.locator('.saved-note').last()).toContainText('重构后的阅读笔记 <script>alert(1)</script>');
  expect(
    (await (await request.get("/api/news/ui-000/detail")).json()).note.note,
  ).toContain("<script>");
  await page.reload();
  await select(page);
  await expect(page.locator('#articleNote, #saveArticleNoteBtn')).toHaveCount(0);
  await expect(page.locator(".saved-note").last()).toContainText("<script>");
});
test("independent ideas create, edit, search and delete", async ({ page }) => {
  await ready(page);
  await page.locator("#navNotesBtn").click();
  await page.locator("#newIdeaBtn").click();
  await page.locator("#ideaNote").fill("独立测试想法：记录跨日变化");
  await page.locator("#saveIdeaBtn").click();
  await expect(page.locator("#ideasCardList")).toContainText("独立测试想法");
  await page.locator("#ideasSearchInput").fill("独立测试想法");
  await expect(page.locator("#ideasCardList .news-card")).toHaveCount(1);
  await page.locator("#ideasCardList .news-card").click();
  await page.locator("#ideaNote").fill("独立测试想法：补充核心证据");
  await page.locator("#saveIdeaBtn").click();
  await expect(page.locator("#ideasCardList")).toContainText("补充核心证据");
  await page.locator("#deleteIdeaBtn").click();
  await answerConfirm(page);
  await expect(page.locator("#ideasCardList")).not.toContainText(
    "独立测试想法",
  );
});
test("settings draft, runtime, connection test and save use real contracts", async ({
  page,
  request,
}) => {
  await ready(page);
  await page.keyboard.press(",");
  await expect(page.locator("#feedColSettings")).toBeVisible();
  await expect(page.locator("#detailPanelSettings")).toBeVisible();
  await openSettingsItem(page, 'models');
  await choosePicker(page,'Runtime','Codex','chat');
  await page.route("**/api/settings/models", (route) =>
    route.fulfill({
      json: {
        ok: true,
        catalog: {
          options: [
            {
              value: "ui-catalog-a",
              label: "Model A",
              reasoning_efforts: ["low", "high"],
            },
          ],
          notice: "Fixture catalog",
        },
      },
    }),
  );
  await page.locator("#refreshModelsBtn").click();
  await page.locator('[data-model-feature="chat"]').getByRole('combobox', { name: '模型', exact: true }).click();
  await page.getByRole('option', { name: 'Model A', exact: true }).click();
  await expect(
    page.locator('select[name="agent.codex.reasoning_effort"] option'),
  ).toHaveCount(3);
  await choosePicker(page,'推理强度','high','chat');
  let tested;
  await page.route("**/api/settings/connection-test", (route) => {
    tested = route.request().postDataJSON();
    return route.fulfill({
      json: {
        ok: true,
        status: "success",
        message: "连接成功",
        elapsed_ms: 12,
        checked_at: "2026-10-15",
      },
    });
  });
  await page.locator("#testConnectionBtn").click();
  await expect(page.locator("#connTestTerminal")).toContainText("[SUCCESS]");
  expect(tested.codex.provider).toBeUndefined();
  expect(tested.codex.profile).toBeUndefined();
  expect(tested.codex.model).toBe("ui-catalog-a");
  await page.keyboard.press("Escape");
  await page.keyboard.press(",");
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue("ui-catalog-a");
  await page.locator("#settingsSaveBtn").click();
  await expect(page.locator("#settingsStatus")).toHaveText("设置已保存");
  const saved = await (await request.get("/api/settings")).json();
  expect(saved.agent.codex.model).toBe("ui-catalog-a");
  expect(saved.agent.runtime).toBe("codex");
});
test("sidebar source filters have no toggles", async ({ page }) => {
  await ready(page);
  await expect(page.locator('#sourceFilters [role="switch"], #sourceFilters input')).toHaveCount(0);
  await page.locator('[data-source="reuters"]').click();
  await expect(page.locator('#feedCardList .news-card').first()).toContainText("Reuters");
});
test("文章问答在停止后清空草稿回复，重试完成后可归档", async ({
  page,
}) => {
  const session = {
    id: "session-ui",
    runtime: "codex",
    model: "fixture-model",
  };
  const job = { id: "job-ui", status: "running", answer_text: "" };
  const payload = {
    session,
    context_available: true,
    messages: [
      { role: "user", content: "解释核心证据", job_id: job.id },
      { role: "assistant", content: "", job_id: job.id },
    ],
    jobs: [job],
  };
  let releaseSend, sendCount = 0;
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  await page.route("**/api/news/*/agent/session", (route) =>
    route.fulfill({
      json: {
        ok: true,
        session,
        context_available: true,
        messages: [],
        jobs: [],
      },
    }),
  );
  await page.route("**/api/news/*/agent/jobs", async (route) => {
    sendCount++;
    await sendGate;
    await route.fulfill({ json: { ok: true, ...payload } });
  });
  await page.route("**/api/news/*/agent/jobs/job-ui/stream", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ ok: true, job: { ...job, answer_text: "已验证的测试回答" } })}\n\n`,
    }),
  );
  await page.route("**/api/news/*/agent/jobs/job-ui?updates=1", (route) =>
    route.fulfill({
      json: { ok: true, job: { ...job, answer_text: "已验证的测试回答" } },
    }),
  );
  await page.route("**/api/news/*/agent/jobs/job-ui/stop", (route) =>
    route.fulfill({
      json: {
        ok: true,
        job: { ...job, status: "stopped", answer_text: "已验证的测试回答" },
      },
    }),
  );
  await ready(page);
  await select(page);
  await page.keyboard.press("q");
  await expect(page.locator("#agentPromptInput")).toBeEnabled();
  await page.locator("#agentPromptInput").fill("解释核心证据");
  await page.locator("#agentSendBtn").click();
  await expect.poll(() => sendCount).toBe(1);
  const prompt = page.locator("#agentPromptInput");
  await expect(prompt).toHaveAttribute("autocomplete", "off");
  await expect(prompt).toBeEditable();
  await expect(prompt).toHaveValue("");
  await prompt.fill("下一条问题的草稿");
  await prompt.press("Enter");
  expect(sendCount).toBe(1);
  await expect(prompt).toHaveValue("下一条问题的草稿");
  releaseSend();
  await expect(page.locator("#agentChatStream .assistant .agent-bubble")).toHaveText("正在整理资料…");
  await expect(page.getByRole("button", { name: "停止研究" })).toBeVisible();
  await expect(prompt).toBeEditable();
  await expect(prompt).toHaveValue("下一条问题的草稿");
  await prompt.fill("生成期间继续修改问题");
  await prompt.press("Enter");
  expect(sendCount).toBe(1);
  await page.getByRole("button", { name: "停止研究" }).click();
  await expect(page.locator('[data-retry-job="job-ui"]')).toBeVisible();
  await expect(page.locator("#agentChatStream .assistant .agent-bubble")).toHaveText("本轮没有生成回复");
  await expect(page.locator("#archiveAgentBtn")).toBeDisabled();
  await expect(prompt).toBeEditable();
  await expect(prompt).toHaveValue("生成期间继续修改问题");
  const retry = {id:"retry-ui", session_id:session.id, status:"running", progress:"writing"};
  const finished = {...retry, status:"succeeded", answer_text:"已验证的测试回答"};
  await page.route("**/agent/jobs/job-ui/retry", route => route.fulfill({json:{
    ok:true, ...payload, jobs:[{...job, status:"stopped"}, retry],
    messages:[...payload.messages, ...payload.messages.map(message => ({...message, job_id:retry.id}))],
  }}));
  await page.route("**/agent/jobs/retry-ui/stream", route => route.fulfill({
    contentType:"text/event-stream", body:`data: ${JSON.stringify({ok:true, job:finished})}\n\n`,
  }));
  await page.locator('[data-retry-job="job-ui"]').click();
  await expect(page.locator("#agentChatStream .assistant .agent-bubble").last()).toHaveText(finished.answer_text);
  let archived;
  await page.route("**/api/news/*/chat/archive", (route) => {
    archived = route.request().postDataJSON();
    return route.fulfill({
      json: {
        ok: true,
        has_note: 1,
        note: { note: "归档结论" },
        note_preview: "归档结论",
      },
    });
  });
  await page.locator("#archiveAgentBtn").click();
  await expect(page.locator("#toast")).toContainText("结论已追加");
  expect(archived.agent_session_id).toBe("session-ui");
  expect(archived.messages.filter(m => m.role === "assistant").map(m => m.content)).toEqual([finished.answer_text]);
  await expect(page.locator(".saved-note").last()).toContainText("归档结论");
});

for (const editNextDraft of [false, true]) {
  test(`Agent failed submission ${editNextDraft ? "preserves the next draft" : "restores the unsent question"}`, async ({ page }) => {
    const session = { id: "failed-send-session", runtime: "codex", model: "fixture" };
    let releaseSend, sendCount = 0;
    const sendGate = new Promise(resolve => { releaseSend = resolve; });
    await page.route("**/api/news/*/agent/session", route => route.fulfill({
      json: { ok: true, session, context_available: true, messages: [], jobs: [] },
    }));
    await page.route("**/api/news/*/agent/jobs", async route => {
      sendCount++;
      await sendGate;
      await route.fulfill({ status: 500, json: { ok: false, error: "request_failed" } });
    });
    await ready(page);
    await select(page);
    await page.locator("#agentDockToggleBtn").click();
    const prompt = page.locator("#agentPromptInput");
    await prompt.fill("尚未成功发送的问题");
    await page.locator("#agentSendBtn").click();
    await expect.poll(() => sendCount).toBe(1);
    await expect(prompt).toHaveValue("");
    if (editNextDraft) await prompt.fill("新写的草稿");
    await select(page, "ui-001");
    await select(page, "ui-000");
    await page.locator("#agentDockToggleBtn").click();
    await expect(page.locator("#agentStatus")).not.toHaveText("正在准备会话…");
    await expect(prompt).toBeEditable();
    await expect(page.locator("#agentSendBtn")).toBeDisabled();
    releaseSend();
    await expect(page.locator("#agentSendBtn")).toBeEnabled();
    await expect(prompt).toHaveValue(editNextDraft ? "新写的草稿" : "尚未成功发送的问题");
  });
}
test("stale detail response cannot overwrite the selected article", async ({
  page,
}) => {
  await ready(page);
  await page.route("**/api/news/ui-000/detail?view=reader", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.locator('[data-id="ui-000"] .news-card-title').click();
  await page.locator('[data-id="ui-001"] .news-card-title').click();
  await expect(page.locator("#articleMainTitle")).toContainText("台积电");
  await page.waitForTimeout(700);
  await expect(page.locator("#articleMainTitle")).toContainText("台积电");
});
test("theme persistence, keyboard shortcuts and modal focus", async ({
  page,
}) => {
  await ready(page);
  await expect(page.locator('#openShortcutsBtn')).toHaveCount(0);
  await chooseTheme(page, "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.keyboard.press("/");
  await expect(page.locator("#feedSearchInput")).toBeFocused();
  await page.locator("#feedSearchInput").blur();
  await page.keyboard.press("?");
  await expect(page.locator("#shortcutsModal")).toHaveClass(/show/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#shortcutsModal")).not.toHaveClass(/show/);
  await chooseTheme(page, "eink");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eink");
});
const viewports = [
  [360, 800],
  [390, 844],
  [430, 932],
  [600, 960],
  [820, 1180],
  [1024, 768],
  [1366, 768],
  [1440, 900],
  [1920, 1080],
];
for (const [width, height] of viewports)
  test(`responsive ${width}×${height}: feed, reader, settings, no overflow`, async ({
    page,
  }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await expect(
      page.locator("#feedCardList .news-card").first(),
    ).toBeVisible();
    if (width <= 920)
      await expect(page.locator("#detailPanelFeed")).not.toBeVisible();
    const overflow = () =>
      page.evaluate(() => {
        const nodes = [
          document.documentElement,
          ...document.querySelectorAll(
            ".feed-column.active,.detail-panel.active",
          ),
        ];
        return nodes
          .filter((n) => n.getClientRects().length)
          .filter((n) => n.scrollWidth > n.clientWidth + 1)
          .map((n) => ({
            id: n.id,
            width: n.clientWidth,
            scroll: n.scrollWidth,
          }));
      });
    expect(await overflow()).toEqual([]);
    fs.mkdirSync(".ui-artifacts", { recursive: true });
    await page.screenshot({
      animations: "disabled",
      path: `.ui-artifacts/feed-${width}.png`,
    });
    await page.locator("#feedCardList .news-card-title").first().click();
    await expect(page.locator("#articleMainTitle")).toBeVisible();
    expect(await overflow()).toEqual([]);
    await page.screenshot({
      animations: "disabled",
      path: `.ui-artifacts/reader-${width}.png`,
    });
    if (width <= 920) {
      await page.locator("#agentDockToggleBtn").click();
      await expect(page.locator("#agentDock")).toHaveClass(/mobile-sheet-open/);
      await page.locator("#agentDockToggleBtn").click();
      await page.locator("#mobileReaderBackBtn").click();
      await expect(page.locator("#feedColFeed")).toBeVisible();
      await openSettings(page);
    } else {
      await page.locator("#leftNavSettingsBtn").click();
    }
    if (width <= 920) {
      await expect(page.locator("#settingsSearchInput")).toBeVisible();
      await expect(page.locator("#detailPanelSettings")).toBeHidden();
      await page.screenshot({
        animations: "disabled",
        path: `.ui-artifacts/settings-categories-${width}.png`,
      });
      await openSettingsItem(page, 'models');
    } else {
      await expect(page.locator("#leftNavDrawer")).toBeInViewport();
      await expect(page.locator("#feedColSettings")).toBeVisible();
      await openSettingsItem(page, 'models');
    }
    await expect(page.locator("#modelSettings")).toBeVisible();
    expect(await overflow()).toEqual([]);
    await page.screenshot({
      animations: "disabled",
      path: `.ui-artifacts/settings-${width}.png`,
    });
    expect(errors).toEqual([]);
  });

test("full-text search includes cached article body", async ({ page }) => {
  await ready(page);
  await page
    .locator("#feedSearchInput")
    .fill("isolated interface test fixture");
  await expect(page.locator("#feedCardList .news-card")).toHaveCount(30);
  await expect(page.locator('#feedColFeed [data-filter="all"]')).toContainText(
    "65",
  );
});
test("late catalog and connection results cannot replace a changed draft", async ({
  page,
}) => {
  await ready(page);
  await page.keyboard.press(",");
  await openSettingsItem(page, 'models');
  await choosePicker(page,'Runtime','Codex','chat');
  let releaseCatalog;
  const catalogGate = new Promise((resolve) => (releaseCatalog = resolve));
  await page.route("**/api/settings/models", async (route) => {
    if (route.request().postDataJSON().runtime === "pi") return route.continue();
    await catalogGate;
    await route.fulfill({
      json: {
        ok: true,
        catalog: { options: [{ value: "stale-model", label: "Stale model" }] },
      },
    });
  });
  await page.locator("#refreshModelsBtn").click();
  await choosePicker(page,'Runtime','Pi','chat');
  releaseCatalog();
  await expect(
    page.locator(
      'select[name="agent.codex.model"] option[value="stale-model"]',
    ),
  ).toHaveCount(0);
  await page.unroute("**/api/settings/models");
  await choosePicker(page,'Runtime','Codex','chat');
  await page.locator("#refreshModelsBtn").click();
  await choosePicker(page,'模型','ui-catalog-a','chat');
  let releaseTest;
  const testGate = new Promise((resolve) => (releaseTest = resolve));
  await page.route("**/api/settings/connection-test", async (route) => {
    await testGate;
    await route.fulfill({
      json: {
        ok: true,
        status: "success",
        message: "STALE_SUCCESS",
        elapsed_ms: 3,
      },
    });
  });
  await page.locator("#testConnectionBtn").click();
  await choosePicker(page,'模型','ui-catalog-b','chat');
  releaseTest();
  await expect(page.locator("#testConnectionBtn")).toBeEnabled();
  await expect(page.locator("#connTestTerminal")).not.toContainText(
    "STALE_SUCCESS",
  );
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue("ui-catalog-b");
});
test("database picker draft survives redraw and is submitted unchanged", async ({
  page,
  request,
}) => {
  const saved = await (await request.get("/api/settings")).json();
  saved.database = {
    ...saved.database,
    environment_override: false,
    native_picker_available: true,
    configured_path: "",
  };
  await page.route("**/api/settings", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: saved })
      : route.fulfill({
          json: {
            ...saved,
            ...route.request().postDataJSON(),
            database: {
              ...saved.database,
              configured_path: route.request().postDataJSON().database.path,
            },
          },
        }),
  );
  await page.route("**/api/settings/database/pick", (route) =>
    route.fulfill({
      json: { ok: true, path: "/tmp/newsreader selected.sqlite3" },
    }),
  );
  await ready(page);
  await page.keyboard.press(",");
  await openSettingsItem(page, 'storage');
  await page.locator("#pickDatabaseBtn").click();
  await expect(page.locator('[name="database.configured_path"]')).toHaveValue(
    "/tmp/newsreader selected.sqlite3",
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press(",");
  await expect(page.locator('[name="database.configured_path"]')).toHaveValue(
    "/tmp/newsreader selected.sqlite3",
  );
  const saving = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/settings") && request.method() === "PUT",
  );
  await page.locator("#settingsSaveBtn").click();
  expect((await saving).postDataJSON().database.path).toBe(
    "/tmp/newsreader selected.sqlite3",
  );
  await expect(page.locator("#settingsStatus")).toHaveText("设置已保存");
});
test("failed settings save keeps draft and allows retry", async ({ page, request }) => {
  const current = await (await request.get('/api/settings')).json();
  const baseline = await request.put('/api/settings', {data:{llm:current.llm,
    agent:{...current.agent,runtime:'codex',codex:{model:'ui-catalog-a',sandbox:'read-only'}}}});
  expect(baseline.ok()).toBe(true);
  await ready(page);
  await page.keyboard.press(",");
  await openSettingsItem(page, 'models');
  await choosePicker(page,'Runtime','Codex','chat');
  await choosePicker(page,'模型','ui-catalog-b','chat');
  await page.route("**/api/settings", (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({
          status: 500,
          json: { ok: false, error: "settings_save_failed" },
        })
      : route.continue(),
  );
  await page.locator("#settingsSaveBtn").click();
  await expect(page.locator("#settingsStatus")).toHaveClass(/error-state/);
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue("ui-catalog-b");
  await expect(page.locator("#settingsSaveBtn")).toBeEnabled();
});
test("unsafe article markup and links remain inert text", async ({ page }) => {
  await page.route("**/api/news/ui-000/detail?view=reader", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.ai.body_zh =
      '<img src=x onerror="window.injected=true">\n\n[unsafe](javascript:alert(1))\n\n[safe](https://example.com)';
    await route.fulfill({ json: data });
  });
  await ready(page);
  await select(page);
  await expect(page.locator("#articleBodyContent")).toContainText("<img");
  await expect(page.locator("#articleBodyContent img")).toHaveCount(0);
  await expect(page.locator("#articleBodyContent a")).toHaveCount(1);
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
});
test("mobile list scroll position survives opening and closing reader", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator("#feedCardList .news-card").first()).toBeVisible();
  await page
    .locator("#feedCardList")
    .evaluate((node) => (node.scrollTop = 450));
  const position = await page
    .locator("#feedCardList")
    .evaluate((node) => node.scrollTop);
  const card = page.locator("#feedCardList .news-card").nth(3);
  await card.locator(".news-card-title").click();
  await expect(page.locator("#articleMainTitle")).toBeVisible();
  await page.locator("#mobileReaderBackBtn").click();
  expect(
    await page.locator("#feedCardList").evaluate((node) => node.scrollTop),
  ).toBe(position);
  await page.locator("#openNavBtn").click();
  await expect(page.locator("#leftNavDrawer")).not.toHaveAttribute("inert", "");
  await page.locator("#navFavoritesBtn").click();
  await expect(page.locator("#leftNavDrawer")).toHaveAttribute("inert", "");
});

test("settings is an inline three-column workspace with compact categories", async ({
  page,
}) => {
  await ready(page);
  await select(page);
  await page.locator("#leftNavSettingsBtn").click();
  await expect(
    page.locator("#settingsRightDrawer, #settingsDrawerBackdrop"),
  ).toHaveCount(0);
  await expect(page.locator("#feedColFeed")).not.toBeVisible();
  await expect(page.locator("#detailPanelFeed")).not.toBeVisible();
  await expect(page.locator("#agentDock")).not.toBeVisible();
  const navigation = await page.locator("#leftNavDrawer").boundingBox();
  const categories = await page.locator("#feedColSettings").boundingBox();
  const detail = await page.locator("#detailPanelSettings").boundingBox();
  expect(navigation.width).toBe(248);
  expect(categories.width).toBe(280);
  expect(categories.x).toBe(navigation.x + navigation.width);
  expect(detail.x).toBe(categories.x + categories.width);
  expect(detail.y).toBe(categories.y);
  await expect(page.locator("#leftNavSettingsBtn")).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator("#navFeedBtn")).not.toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator("#settingsSearchInput")).toBeVisible();
  await expect(page.locator("[data-settings-page]")).toHaveCount(4);
  for (const [task, pageId] of [["storage","application"],["deepseek","services"],["pipeline","collection"],["models","research"]]) {
    await openSettingsItem(page, task);
    await expect(page.locator("#settingsContent > [data-workspace]:visible")).toHaveAttribute("data-workspace",pageId);
  }
  await chooseTheme(page, "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({
    path: ".ui-artifacts/settings-workspace-dark.png",
    animations: "disabled",
  });
  await page.locator("#navFavoritesBtn").click();
  await expect(page.locator("#feedColSettings")).not.toBeVisible();
  await expect(page.locator("#navFavoritesBtn")).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("settings navigation preserves unsaved fields and the reading position", async ({
  page,
}) => {
  await ready(page);
  await select(page);
  await page.locator("#detailScrollArea").evaluate((node) => {
    node.scrollTop = 280;
  });
  const position = await page
    .locator("#detailScrollArea")
    .evaluate((node) => node.scrollTop);
  await page.locator("#leftNavSettingsBtn").click();
  await openSettingsItem(page, 'models');
  await choosePicker(page,'Runtime','Codex','chat');
  await choosePicker(page,'模型','ui-catalog-b','chat');
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page,'deepseek');
  await page
    .locator('input[name="llm.translation.model"]')
    .fill("translation-draft");
  await openSettingsItem(page, 'models');
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue("ui-catalog-b");
  await page.keyboard.press(",");
  await expect(page.locator("#feedColSettings")).not.toBeVisible();
  await expect(page.locator("#articleBodyContent")).toBeVisible();
  expect(
    await page.locator("#detailScrollArea").evaluate((node) => node.scrollTop),
  ).toBe(position);
  await page.keyboard.press(",");
  await expect(page.locator('select[name="agent.codex.model"]')).toHaveValue("ui-catalog-b");
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page,'deepseek');
  await expect(page.locator('input[name="llm.translation.model"]')).toHaveValue(
    "translation-draft",
  );
  await page.locator("#settingsResetBtn").click();
  await expect(page.locator("#settingsStatus")).toHaveText(
    "已撤销本页更改",
  );
  await expect(
    page.locator('input[name="llm.translation.model"]'),
  ).not.toHaveValue("translation-draft");
  await expect(page.locator("#settingsResetBtn")).toBeDisabled();
});

test("mobile settings return to categories and keep the original reader", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await select(page);
  const title = await page.locator("#articleMainTitle").textContent();
  await openSettings(page);
  await expect(page.locator("#feedColSettings")).toBeVisible();
  await expect(page.locator("#detailPanelSettings")).toBeHidden();
  await openSettingsItem(page, 'storage');
  await expect(page.locator('[data-section="storage"]')).toBeVisible();
  await expect(page.locator("#feedColSettings")).toHaveJSProperty("inert", true);
  await page.locator("#settingsCategoryBackBtn").click();
  await expect(page.locator("#feedColSettings")).toBeVisible();
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page,'deepseek');
  await page
    .locator('input[name="llm.translation.model"]')
    .fill("mobile-draft");
  await page.locator("#settingsCategoryBackBtn").click();
  await openSettingsItem(page, 'deepseek');
  await expandProvider(page,'deepseek');
  await expect(page.locator('input[name="llm.translation.model"]')).toHaveValue(
    "mobile-draft",
  );
  await page.keyboard.press("Escape");
  await expect(page.locator("#articleMainTitle")).toHaveText(title);
  await expect(page.locator("#detailPanelFeed")).toBeVisible();
  await expect(page.locator("#leftNavSettingsBtn")).not.toHaveClass(/active/);
  await expect(page.locator("#openNavBtn")).toBeFocused();
});
