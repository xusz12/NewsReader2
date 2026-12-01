import {test, expect} from "@playwright/test";
import {chooseTheme} from "./helpers.js";

const preference = "newsreader_workbench_nav_collapsed";

test("宽屏偏好持久化，助手和中屏的临时展开各自结束时恢复", async ({page}) => {
  await page.goto("/");
  const toggle = page.locator("#toggleNavBtn"), nav = page.locator("#leftNavDrawer");
  const assistant = page.locator("#personalAssistantBtn");
  await expect(toggle).toHaveAccessibleName("收起左侧导航");
  await toggle.click();
  await expect(nav).toHaveCSS("width","52px");
  expect(await page.evaluate(key => localStorage.getItem(key), preference)).toBe("true");
  await page.route("**/static/app.js?*", route => route.abort());
  await page.reload();
  await expect(nav).toHaveCSS("width","52px");
  await page.unroute("**/static/app.js?*");
  await page.reload();
  await expect(toggle).toHaveAccessibleName("展开左侧导航");
  await assistant.click();
  await expect(nav).toHaveCSS("width","52px");
  await toggle.click();
  await expect(nav).toHaveCSS("width","248px");
  await assistant.click();
  await expect(nav).toHaveCSS("width","52px");
  await toggle.click();
  await assistant.click();
  await expect(nav).toHaveCSS("width","52px");
  await assistant.click();
  await expect(nav).toHaveCSS("width","248px");
  await page.setViewportSize({width:1100,height:820});
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await toggle.click();
  await assistant.click();
  await expect(nav).toHaveCSS("width","52px");
  await toggle.click();
  await expect(page.locator("html")).toHaveClass(/single-pane/);
  await expect(page.locator("#detailPanelFeed")).toHaveCSS("width","492px");
  await expect(nav).toHaveJSProperty("inert",false);
  await assistant.click();
  await expect(nav).toHaveCSS("width","52px");
  expect(await page.evaluate(key => localStorage.getItem(key), preference)).toBe("false");
  await page.setViewportSize({width:1800,height:820});
  await assistant.click();
  await expect(nav).toHaveCSS("width","248px");
  await expect(page.locator("#feedColFeed")).toHaveCSS("width","430px");
});

test("紧凑轨仅显示有更新的三类红点，保留图标位置、焦点与完整名称", async ({page,browserName}) => {
  await page.setViewportSize({width:1024,height:768});
  const summary = {feed_unread:125,read_later_unread:2,topics_unseen:132,favorites:14};
  await page.route("**/api/nav-summary?view=reader", route => route.fulfill({json:{ok:true,summary}}));
  await page.goto("/");
  const nav = page.locator("#leftNavDrawer");
  await expect(nav.locator(".has-updates")).toHaveCount(3);
  await expect(page.locator("#navTopicsBtn")).toHaveAccessibleName("主题追踪，132 个主题有更新");
  await expect(page.locator("#navFeedBtn")).toHaveAttribute("title","新闻流，125 条未浏览");
  await expect(page.locator("#navReadLaterBtn")).toHaveAccessibleName("稍后再看，2 条待阅读");
  await expect(page.locator("#navFavoritesBtn")).toHaveAccessibleName("收藏，14 条收藏");
  await expect(nav.locator(".source-filter-button").first()).toHaveAttribute("aria-pressed","true");
  const dots = () => nav.locator("button").evaluateAll(items => items.filter(el => {
    const css = getComputedStyle(el,"::after");
    return css.content !== "none" && css.width === "6px";
  }).map(el => el.id));
  expect(await dots()).toEqual(["navFeedBtn","navReadLaterBtn","navTopicsBtn"]);
  await expect(nav.locator('#sourceFilters [data-source="x"]')).toBeAttached();
  const positions = [];
  for (const collapsed of [true,false]) {
    if (!collapsed) await page.locator("#toggleNavBtn").click();
    await expect(nav).toHaveCSS("width", collapsed ? "52px" : "248px");
    const icons = await nav.locator(".nav-rail-toggle svg,.nav-item svg,.source-icon-badge,.nav-settings-btn svg").evaluateAll(items =>
      items.map(el => {const r=el.getBoundingClientRect();return [r.x + r.width / 2, r.y + r.height / 2];}));
    expect(icons.every(([x]) => Math.abs(x - 26) < 0.1)).toBe(true);
    positions.push(icons);
    const bottomGap = await nav.locator('#sourceFilters [data-source="x"]').evaluate(el =>
      el.closest(".nav-scroll").getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
    expect(bottomGap).toBeGreaterThanOrEqual(4);
  }
  expect(positions[1]).toEqual(positions[0]);
  await page.locator("#toggleNavBtn").click();
  await page.locator("#toggleNavBtn").focus();
  await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
  const focused = page.locator("#navFeedBtn");
  await expect(focused).toBeFocused();
  expect(await focused.evaluate(el => {
    const r=el.getBoundingClientRect(), outer=el.closest(".nav-scroll").getBoundingClientRect();
    const css=getComputedStyle(el), ring=parseFloat(css.outlineOffset)+parseFloat(css.outlineWidth);
    return css.outlineStyle==="solid" && ring>=4 && r.left-ring>=outer.left && r.right+ring<=outer.right;
  })).toBe(true);
  await chooseTheme(page,"eink");
  expect(await focused.evaluate(el => getComputedStyle(el,"::after").backgroundColor)).toBe("rgb(0, 0, 0)");
  await page.locator("#navReportsBtn").click();
  await expect(nav.locator(".nav-section").last()).toBeHidden();
  Object.assign(summary,{feed_unread:0,read_later_unread:0,topics_unseen:0});
  await page.reload();
  await expect(page.locator("#navFavoritesBtn")).toHaveAccessibleName("收藏，14 条收藏");
  expect(await dots()).toEqual([]);
  const badges = await page.evaluate(async () => {
    const {sourceBadge} = await import("/static/ui.js");
    const host = document.createElement("div");
    return ["host:www.example.org","name:· 新来源","techcrunch","other"].map(key => {
      host.innerHTML = sourceBadge(key);
      return host.textContent;
    });
  });
  expect(badges).toEqual(["E","新","TC","N"]);
});

test("左栏展开、收起和中途反向时各图标逐帧保持原位", async ({page}) => {
  await page.setViewportSize({width:1024,height:768});
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/");
  await expect(page.locator('#sourceFilters [data-source="x"]')).toBeVisible();
  const result = await page.locator("#leftNavDrawer").evaluate(nav => {
    const toggle = nav.querySelector("#toggleNavBtn");
    const icons = [...nav.querySelectorAll(".nav-rail-toggle svg,.nav-item svg,.source-icon-badge,.nav-settings-btn svg")];
    const headings = [...nav.querySelectorAll(".nav-title")];
    const geometry = () => ({
      centers:icons.map(icon => {
        const box = icon.getBoundingClientRect();
        return [box.x + box.width / 2, box.y + box.height / 2];
      }),
      headings:headings.map(heading => heading.getBoundingClientRect().height),
      separator:getComputedStyle(headings[1],"::after").width,
      scroll:nav.querySelector(".nav-scroll").scrollTop,
    });
    const baseline = geometry(), frames = [], widths = [];
    const sample = fractions => {
      toggle.click();
      frames.push(geometry());
      const animation = nav.getAnimations().find(item => item.transitionProperty === "width");
      animation.pause();
      for (const fraction of fractions) {
        animation.currentTime = animation.effect.getTiming().duration * fraction;
        frames.push(geometry());
        widths.push(nav.getBoundingClientRect().width);
      }
      if (fractions.at(-1) === 1) animation.finish();
      else animation.play();
    };
    const sweep = [0,0.015,0.045,0.1,0.25,0.5,0.85,1];
    sample(sweep);
    sample(sweep);
    sample([0.25]);
    sample(sweep);
    return {baseline, frames, widths};
  });
  for (const frame of result.frames) expect(frame).toEqual(result.baseline);
  expect(result.widths.some(width => width > 52 && width < 62)).toBe(true);
  expect(Math.max(...result.widths)).toBe(248);
  expect(result.widths.at(-1)).toBe(52);
});

test("助手与展开导航并排时，窄正文工具栏仍能操作原文、重要和收藏", async ({page}) => {
  await page.setViewportSize({width:1367,height:820});
  await page.goto("/");
  const toolbar = page.locator("#detailPanelFeed .detail-toolbar");
  const source = toolbar.locator("#articleSourceLink");
  await expect(source.locator("span")).toBeVisible();
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#toggleNavBtn").click();
  await expect(toolbar).toHaveCSS("width","348px");
  await expect(source.locator("span")).toBeHidden();
  for (const target of [source, toolbar.locator("#btnToggleImportant"), toolbar.locator("#btnToggleStar")]) {
    await expect(target).toHaveAccessibleName(/\S/);
    await target.click({trial:true});
    const inside = await target.evaluate(el => {
      const button = el.getBoundingClientRect(), bar = el.closest(".detail-toolbar").getBoundingClientRect();
      return button.left >= bar.left && button.right <= bar.right;
    });
    expect(inside).toBe(true);
  }
  await page.locator("#personalAssistantBtn").click();
  await expect(source.locator("span")).toBeVisible();
});

test("280px 设置目录可并排，离开设置回到原来停留的新闻列表", async ({page}) => {
  await page.setViewportSize({width:1279,height:820});
  await page.goto("/");
  await expect(page.locator("#articleMainTitle")).toBeVisible();
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#toggleNavBtn").click();
  await page.locator("#mobileReaderBackBtn").click();
  await page.locator("#leftNavSettingsBtn").click();
  await expect(page.locator("#feedColSettings")).toHaveCSS("width","280px");
  await expect(page.locator("#detailPanelSettings")).toHaveCSS("width","351px");
  await page.locator("#leftNavSettingsBtn").click();
  await expect(page.locator("#feedColFeed")).toHaveJSProperty("inert",false);
  await expect(page.locator("#detailPanelFeed")).toBeHidden();
  await expect(page.locator("#personalAssistantPanel")).toBeVisible();
});

test("手机软键盘偏移同步到顶栏、助手输入框和收起入口", async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await page.goto("/");
  const trigger=page.locator("#personalAssistantBtn"), panel=page.locator("#personalAssistantPanel");
  await trigger.click();
  await page.locator("#personalAssistantInput").fill("输入草稿");
  await page.evaluate(()=>{
    for (const [key,value] of Object.entries({height:360,offsetTop:120,width:390,offsetLeft:0}))
      Object.defineProperty(visualViewport,key,{configurable:true,get:()=>value});
    visualViewport.dispatchEvent(new Event("resize"));
  });
  await expect(page.locator(".topbar")).toHaveCSS("top","120px");
  const area=await panel.boundingBox(), button=await page.locator("#personalAssistantSend").boundingBox();
  expect(area.y).toBe(170);
  expect(area.y+area.height).toBe(480);
  expect(button.y+button.height).toBeLessThanOrEqual(480);
  await trigger.click();
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(page.locator("#personalAssistantInput")).toHaveValue("输入草稿");
});

test("助手裁剪中途面板与输入框固定，反向开合沿用草稿和目标布局", async ({page}) => {
  await page.setViewportSize({width:1024,height:820});
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/");
  await expect(page.locator("#articleMainTitle")).toBeVisible();
  const sample = await page.evaluate(async () => {
    const slot=document.querySelector(".personal-assistant-slot"), panel=document.querySelector("#personalAssistantPanel");
    const input=document.querySelector("#personalAssistantInput"), button=document.querySelector("#personalAssistantBtn");
    const rect=el=>el.getBoundingClientRect();
    const read=()=>({slot:rect(slot).width, edge:rect(document.querySelector(".workspace-view")).right, panel:rect(panel).x,
      input:rect(input).x, inputWidth:rect(input).width, single:document.documentElement.classList.contains("single-pane")});
    const toggleHalf=()=> {
      button.click();
      const transition=slot.getAnimations().find(animation=>animation.transitionProperty==="width");
      transition.pause();
      transition.currentTime=transition.effect.getTiming().duration/2;
      return {transition, sample:read()};
    };
    const open=toggleHalf();
    open.transition.play();
    await open.transition.finished;
    const full=read();
    input.value="保留本次讨论"; input.dispatchEvent(new Event("input",{bubbles:true}));
    const close=toggleHalf();
    const closing={inert:panel.inert, expanded:button.getAttribute("aria-expanded"), focus:document.activeElement===button};
    button.click();
    return {opening:open.sample,full,closing:close.sample,closingState:closing};
  });
  for (const frame of [sample.opening,sample.closing]) {
    expect(frame.slot).toBeGreaterThan(0);
    expect(frame.slot).toBeLessThan(360);
    expect(frame.edge+frame.slot).toBeCloseTo(1024);
    expect(frame.panel).toBe(sample.full.panel);
    expect(frame.input).toBe(sample.full.input);
    expect(frame.inputWidth).toBe(sample.full.inputWidth);
  }
  expect(sample.opening.single).toBe(true);
  expect(sample.closing.single).toBe(false);
  expect(sample.closingState).toEqual({inert:true,expanded:"false",focus:true});
  await expect(page.locator(".personal-assistant-slot")).toHaveCSS("width","360px");
  await expect(page.locator("#personalAssistantInput")).toBeFocused();
  await expect(page.locator("#personalAssistantInput")).toHaveValue("保留本次讨论");
  await page.keyboard.press("Control+q");
  await expect(page.locator("#personalAssistantPanel")).toBeHidden();
  for (const mode of ["reduce","eink"]) {
    if (mode==="eink") await chooseTheme(page,"eink");
    await page.emulateMedia({reducedMotion:mode==="reduce"?"reduce":"no-preference"});
    const instant=await page.evaluate(()=>{
      const button=document.querySelector("#personalAssistantBtn"),panel=document.querySelector("#personalAssistantPanel");
      button.click();
      const width=panel.parentElement.getBoundingClientRect().width;
      button.click();
      return [width,panel.parentElement.getBoundingClientRect().width,getComputedStyle(panel).visibility,getComputedStyle(document.querySelector("#leftNavDrawer")).transitionDuration];
    });
    expect(instant).toEqual([360,0,"hidden","0s"]);
  }
});
