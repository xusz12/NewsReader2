import {test, expect} from "@playwright/test";
import {chooseTheme, openSettings, openSettingsItem} from "./helpers.js";

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => {
    window.sampleTransition = (element, property, action, read) => {
      const before = read();
      action();
      const immediate = read();
      const animations = element.getAnimations({subtree:true});
      const transition = animations.find(animation => animation.transitionProperty === property);
      const duration = transition?.effect.getTiming().duration ?? 0;
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = duration / 2;
      }
      const middle = read();
      for (const animation of animations) animation.finish();
      return {before, immediate, middle, end:read(), duration};
    };
    window.sliderOffset = element => {
      const transform = getComputedStyle(element, "::before").transform;
      return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m41;
    };
  });
});

for (const mode of ["标准动效", "减少动态效果", "墨水屏"]) {
  test(`开关、采集滑块与帮助折叠遵循${mode}`, async ({page}) => {
    const animate = mode === "标准动效";
    await page.emulateMedia({reducedMotion:mode === "减少动态效果" ? "reduce" : "no-preference"});
    await page.goto("/");
    if (mode === "墨水屏") await chooseTheme(page, "eink");
    await page.locator("#upstreamErrorsBtn").click();
    const filter = await page.locator(".upstream-dim-switcher").evaluate(group => {
      const [all, attention] = group.querySelectorAll("button");
      attention.focus();
      const read = () => window.sliderOffset(group);
      const slide = window.sampleTransition(group, "transform", () => attention.click(), read);
      const selected = attention.getAttribute("aria-pressed");
      const focused = document.activeElement === attention;
      const distance = attention.getBoundingClientRect().left - all.getBoundingClientRect().left;
      const indicator = getComputedStyle(group, "::before");
      const reverse = window.sampleTransition(group, "transform", () => all.click(), read);
      return {slide, reverse, selected, focused, distance, stable:all.isConnected && attention.isConnected,
        duration:indicator.transitionDuration, border:indicator.borderTopStyle, shadow:indicator.boxShadow};
    });
    expect(filter.stable && filter.focused).toBe(true);
    expect(filter.selected).toBe("true");
    expect(filter.slide.duration).toBe(animate ? 200 : 0);
    expect(filter.reverse.duration).toBe(filter.slide.duration);
    expect(filter.slide.before).toBe(0);
    expect(filter.slide.end).toBeCloseTo(filter.distance, 1);
    expect(filter.reverse.end).toBe(0);
    if (animate) {
      for (const sample of [filter.slide, filter.reverse]) {
        expect(sample.middle).toBeGreaterThan(0);
        expect(sample.middle).toBeLessThan(filter.distance);
      }
    } else {
      expect(filter.duration).toBe("0s");
      expect(filter.slide.immediate).toBe(filter.slide.end);
      expect(filter.reverse.immediate).toBe(0);
    }
    if (mode === "墨水屏") expect([filter.border, filter.shadow]).toEqual(["solid", "none"]);
    await page.locator("#upstreamErrorsBtn").click();

    await openSettings(page);
    await openSettingsItem(page, "classification");
    const toggle = await page.locator('[name="classification.enabled"]').evaluate(input => {
      const read = () => ({x:window.sliderOffset(input), track:getComputedStyle(input).backgroundColor,
        thumb:getComputedStyle(input, "::before").backgroundColor});
      const sample = window.sampleTransition(input, "transform", () => input.click(), read);
      return {sample, durations:[getComputedStyle(input).transitionDuration, getComputedStyle(input, "::before").transitionDuration]};
    });
    expect(toggle.sample.duration).toBe(animate ? 120 : 0);
    expect([toggle.sample.end.x, toggle.sample.before.x].sort((a,b) => a-b)).toEqual([0,14]);
    if (animate) {
      expect(toggle.sample.middle.x).toBeGreaterThan(0);
      expect(toggle.sample.middle.x).toBeLessThan(14);
      for (const key of ["track","thumb"]) {
        expect(toggle.sample.middle[key]).not.toBe(toggle.sample.before[key]);
        expect(toggle.sample.middle[key]).not.toBe(toggle.sample.end[key]);
      }
    } else {
      expect(toggle.sample.immediate).toEqual(toggle.sample.end);
      expect(toggle.durations).toEqual(["0s","0s"]);
    }

    await openSettingsItem(page, "help");
    const question = page.locator("#help-collection-environment");
    const answer = await question.evaluate(button => {
      const content = document.getElementById(button.getAttribute("aria-controls"));
      const panel = content.closest(".accordion-panel"), link = content.querySelector("a");
      const read = () => ({height:panel.getBoundingClientRect().height, inert:content.inert,
        visibility:getComputedStyle(panel).visibility, expanded:button.getAttribute("aria-expanded")});
      const open = window.sampleTransition(panel, "grid-template-rows", () => button.click(), read);
      link.focus();
      const linkFocused = document.activeElement === link;
      const close = window.sampleTransition(panel, "grid-template-rows", () => button.click(), read);
      link.focus();
      return {open, close, linkFocused, focusRestored:document.activeElement === button, duration:getComputedStyle(panel).transitionDuration};
    });
    expect(answer.open.duration).toBe(animate ? 200 : 0);
    expect(answer.close.duration).toBe(answer.open.duration);
    expect(answer.open.immediate).toMatchObject({inert:false, expanded:"true"});
    expect(answer.close.immediate).toMatchObject({inert:true, expanded:"false"});
    expect(answer.linkFocused && answer.focusRestored).toBe(true);
    expect(answer.close.end).toMatchObject({height:0, visibility:"hidden"});
    if (animate) {
      for (const sample of [answer.open, answer.close]) {
        expect(sample.middle.height).toBeGreaterThan(0);
        expect(sample.middle.height).toBeLessThan(answer.open.end.height);
        expect(sample.middle.visibility).toBe("visible");
      }
    } else {
      expect(answer.duration).toBe("0s");
      expect(answer.open.immediate).toEqual(answer.open.end);
      expect(answer.close.immediate).toEqual(answer.close.end);
    }
  });
}

test("个人助手三项标签可用键盘跨项滑动，滑块、焦点和面板同步", async ({page}) => {
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/");
  await page.locator("#personalAssistantBtn").click();
  await page.locator("#personalAssistantSettingsBtn").click();
  const tabs = page.getByRole("tablist", {name:"个人助手设置"});
  const first = tabs.getByRole("tab", {name:"通用"});
  const last = tabs.getByRole("tab", {name:"提醒"});
  await expect(first).toBeFocused();
  const result = await tabs.evaluate(group => {
    const [first, , last] = group.querySelectorAll('[role="tab"]');
    const slide = window.sampleTransition(group, "transform", () => {
      first.dispatchEvent(new KeyboardEvent("keydown", {key:"End", bubbles:true}));
    }, () => window.sliderOffset(group));
    const distance = last.getBoundingClientRect().left - first.getBoundingClientRect().left;
    const width = parseFloat(getComputedStyle(group, "::before").width);
    return {slide, distance, width, buttonWidth:last.getBoundingClientRect().width};
  });
  expect(result.slide.duration).toBe(200);
  expect(result.slide.before).toBe(0);
  expect(result.slide.middle).toBeGreaterThan(0);
  expect(result.slide.middle).toBeLessThan(result.distance);
  expect(result.slide.end).toBeCloseTo(result.distance, 1);
  expect(result.width).toBeCloseTo(result.buttonWidth, 1);
  await expect(last).toBeFocused();
  await expect(tabs.getByRole("tab", {selected:true})).toHaveText("提醒");
  await expect(page.getByRole("tabpanel", {name:"提醒"})).toBeVisible();
  await expect(first).toHaveAttribute("tabindex", "-1");
  await last.press("Home");
  await expect(first).toBeFocused();
  await expect(page.getByRole("tabpanel", {name:"通用"})).toBeVisible();
});

test("设置目录按钮与原生详情的展开箭头共用时长并保持各自朝向", async ({page}) => {
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/");
  await openSettings(page);
  const directory = page.locator('[data-settings-page="services"]');
  const summary = page.locator("details[data-api-provider]:not([open]) > summary").first();
  for (const [trigger, degrees] of [[directory, 90], [summary, 180]]) {
    await expect(trigger).toBeVisible();
    const sample = await trigger.evaluate(node => {
      const arrow = node.querySelector(".disclosure-chevron");
      const angle = () => {
        const transform = getComputedStyle(arrow).transform;
        if (transform === "none") return 0;
        const matrix = new DOMMatrixReadOnly(transform);
        return Math.abs(Math.atan2(matrix.b, matrix.a) * 180 / Math.PI);
      };
      return window.sampleTransition(arrow, "transform", () => node.click(), angle);
    });
    expect(sample.duration).toBe(120);
    expect(sample.before).toBe(0);
    expect(sample.middle).toBeGreaterThan(0);
    expect(sample.middle).toBeLessThan(degrees);
    expect(sample.end).toBeCloseTo(degrees);
  }
});

test("帮助展开中途反向操作，回到帮助页时直接呈现保存的展开项", async ({page}) => {
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/");
  await openSettings(page);
  await openSettingsItem(page, "help");
  const question = page.locator("#help-collection-environment");
  const result = await question.evaluate(button => {
    const content = document.getElementById(button.getAttribute("aria-controls"));
    const panel = content.closest(".accordion-panel");
    panel.getBoundingClientRect();
    button.click();
    const opening = panel.getAnimations().find(animation => animation.transitionProperty === "grid-template-rows");
    opening.pause();
    opening.currentTime = 70;
    const mid = panel.getBoundingClientRect().height;
    button.click();
    const reversing = panel.getBoundingClientRect().height;
    const inert = content.inert;
    button.click();
    return {mid, reversing, inert, reopened:!content.inert};
  });
  expect(result.mid).toBeGreaterThan(0);
  expect(result.reversing).toBeCloseTo(result.mid, 0);
  expect(result.inert && result.reopened).toBe(true);
  await openSettingsItem(page, "shortcuts");
  await openSettingsItem(page, "help");
  await expect(question).toHaveAttribute("aria-expanded", "true");
  const restored = await question.evaluate(button => {
    const panel = document.getElementById(button.getAttribute("aria-controls")).closest(".accordion-panel");
    return {height:panel.getBoundingClientRect().height, animations:panel.getAnimations().length};
  });
  expect(restored.height).toBeGreaterThan(result.mid);
  expect(restored.animations).toBe(0);
});
