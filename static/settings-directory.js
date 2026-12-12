import { $, $$, escapeHTML as e, renderDisclosureChevron, singlePane } from "./ui.js";

export const settingsPages = {
  application: {title:"通用", first:"system"},
  collection: {title:"采集与处理", first:"pipeline"},
  research: {title:"研读与助手", first:"catchup"},
  services: {title:"API 与运行环境", first:"deepseek"},
};

const entries = [
  ["system", "application", "版本与更新", "systemSettings", "系统 版本记录 升级 检查更新"],
  ["appearance", "application", "主题与字号", "readingAppearance", "外观主题 深色 浅色 跟随系统 墨水屏 夜间 暗色 阅读字号 正文字号 字体 大小"],
  ["access-address", "application", "访问地址", "accessAddressSettings", "手机网址 其他设备 访问链接 复制 Tailscale Surge 尾网 私有 HTTPS HTTP"],
  ["browser-push", "application", "浏览器通知", "browserPushSettings", "推送 系统通知 锁屏 订阅 设备 日报 采集 助手 文章问答"],
  ["display", "application", "新闻流显示", "sourceVisibility", "阅读 来源 信源 隐藏 勾选 Reuters Bloomberg X 账号"],
  ["shortcuts", "application", "阅读快捷键", "shortcutSettings", "键盘 底部快捷键栏 按键 恢复默认"],
  ["storage", "application", "数据库位置", "databaseSettings", "SQLite 存储路径 下次启动 文件"],
  ["cleanup", "application", "数据清理", "dataCleanup", "删除信源 来源数据 清空临时会话 Agent 报告材料快照 清除快照 缓存"],
  ["pipeline", "collection", "采集排期", "collectionSchedule", "自动 定时 北京时间 每天 交易日 A股 立即采集 小时 分钟"],
  ["x", "collection", "X 账号订阅", "xAccountSettings", "来源 信源 抓取 twitter 推特 添加账号 移除账号 帖子 评论 总结 翻译"],
  ["translation", "collection", "正文翻译", "translationRouting", "翻译并发 上限 首选 DeepSeek OpenCode Go 切换 API Pi DSH Antigravity AGY Gemini 后备 重试"],
  ["classification", "collection", "自动分类与判断", "classificationSettings", "新闻分类 判断服务 仅未读 并发 备用 Jev OpenAI Decisions Gemini Decision 1 主题归属"],
  ["progress", "collection", "分类进度", "classificationSettingsProgress", "队列 覆盖率 失败 重试 处理中"],
  ["recommendations", "collection", "新闻推荐", "recommendationSettings", "固定喜好 固定关注 固定排除 推荐评估 队列 重试 自动规则学习 自动学习间隔 每月 双月 每季度 重新学习 定期增量 暂停 草稿 回退 历史版本"],
  ["catchup", "research", "新闻总结", "summaryPreferences", "总结范围 最多自然日 未读条数 限制 总结模型 Pi DSH Antigravity AGY Gemini Codex 推理强度"],
  ["schedules", "research", "日报与周月报", "scheduleSettings", "报告排期 报告生成 早报 午报 晚报 开始生成 新闻窗口 周报 月报 暂停定时"],
  ["report-models", "research", "报告模型", "reportModelSettings", "日报模型 早报模型 午报模型 晚报模型 周报模型 月报模型 推理强度 Pi DSH Codex Antigravity AGY Gemini"],
  ["report-status", "research", "报告运行状态", "reportTaskStatus", "报告任务 调度 队列 失败 交易日历"],
  ["recommendation-model", "research", "推荐规则学习模型", "recommendationModelSettings", "新闻推荐 双月 学习模型 Pi DSH Antigravity AGY Gemini Codex 推理强度 目录"],
  ["topics", "research", "主题追踪", "topicModelSettings", "主题模型 主题归属 重要进展 推理强度 Pi DSH Antigravity AGY Gemini Codex"],
  ["models", "research", "文章问答", "modelSettings", "Chat Agent 文章助手 对话模型 临时会话保留时间 TTL Pi DSH 后备模型 Codex Antigravity AGY Gemini 推理强度"],
  ["deepseek", "services", "API 密钥与连接", "translationSettings", "API key 钥匙串 密钥 服务商 连接测试 获取模型 搜索 抓取 DeepSeek"],
  ["environment", "services", "采集环境检查", "collectionEnvironment", "opencli Chrome Chromium Browser Bridge 扩展 检查 X 登录 twitter 安装 诊断"],
];
const assistantTargets = [
  ["personal-assistant", "个人助手 · 通用", "general", "助手的名字 身份 助手职责 个人助手模型 运行时 服务商 推理强度 Antigravity AGY Gemini"],
  ["memory", "本地工作区与长期记忆", "workspace", "助手长期记忆 编辑记忆 删除记忆 记忆文件 MEMORY.md"],
  ["assistant-reminders", "助手定时提醒", "reminders", "主动跟进 查进展 会前准备 暂停 恢复 删除 历史"],
];
const searchGroup = id => settingsItems[id] ? settingsPages[settingsItems[id].page].title : "个人助手设置";
const targets = [
  ["system", "检查更新", "checkUpdateBtn", "检查新版本 升级"],
  ["deepseek", "测试全部 API 服务", "testAllApisBtn", "测试全部服务 测试所有服务 测试所有API服务 API测试 API连接测试 批量测试 检查所有连接"],
  ["catchup", "新闻总结模型", "summaryModelSettings", "新闻总结模型 摘要 Pi DSH Antigravity AGY Gemini Codex 推理强度"],
  ["report-models", "日报模型（早／午／晚）", "reportDailyModel", "日报模型 早报模型 午报模型 晚报模型"],
  ["report-models", "周报与月报模型", "reportPeriodicModel", "周报模型 月报模型 定期报告"],
  ["models", "临时会话保留时间", "chatRetention", "保留多久 24小时 72小时 TTL"],
  ["classification", "首选与备用判断服务", "decisionPreferences", "首选判断 备用判断 Jev OpenAI Decisions Gemini Decision 1"],
  ["environment", "检查 X 登录", "checkCollectionXBtn", "推特 twitter x登录 账号登录"],
  ["cleanup", "清理来源数据", "sourceCleanup", "删除新闻 信源 删除来源"],
  ["cleanup", "清除报告材料快照", "reportSnapshotSettings", "清理快照 报告快照 材料快照"],
  ["cleanup", "清空临时会话", "sessionCleanup", "清理会话 清除对话 删除聊天 Agent 临时会话"],
  ...[["deepseek","DeepSeek"], ["opencode-go","OpenCode Go"], ["jev","Jev"], ["openai-decisions","OpenAI Decisions"], ["gemini-decisions","Gemini Decision 1"]].map(([id,name]) =>
    ["deepseek", name + " 密钥与连接", "apiTitle-" + id, name + " API Key 密钥 模型 目录 获取 测试 " + (["deepseek","opencode-go"].includes(id) ? "翻译密钥 正文翻译密钥 翻译模型" : "分类密钥 判断密钥 判断模型")]),
];

export const settingsItems = Object.fromEntries(entries.map(([id,page,title,target,keywords]) =>
  [id, {id,page,title,target,keywords}]));
settingsItems.help = {id:"help",page:"help",title:"帮助说明",target:"settingsHelp"};
const normalize = text => text.toLowerCase().replaceAll("个人助理","个人助手").replace(/[\s／/·_-]/g, "");
const arrow = renderDisclosureChevron("settings-category-arrow", "right");

export class SettingsDirectory {
  constructor(host, search, select, selectAssistant) {
    this.host = host;
    this.search = search;
    this.select = select;
    host.innerHTML = Object.entries(settingsPages).map(([page, {title}]) => `<section class="nav-section">
      <button type="button" class="settings-category-card" data-settings-page="${page}" aria-controls="settingsOutline-${page}" aria-expanded="false"><strong class="settings-category-copy">${title}</strong><span class="muted" data-unsaved hidden>未保存</span>${arrow}</button>
      <div class="settings-outline" id="settingsOutline-${page}">${Object.values(settingsItems).filter(item => item.page === page).map(item =>
        `<button type="button" class="settings-category-card" id="settingsCategory-${item.id}" data-settings-tab="${item.id}" aria-controls="settingsContent">${item.title}${item.id === "system" ? '<span class="agent-notifications-dot" data-update-dot aria-hidden="true"></span>' : ""}</button>`).join("")}</div></section>`).join("") +
      '<button class="settings-category-card" id="settingsCategory-help" data-settings-tab="help" aria-controls="settingsContent" type="button">帮助说明</button>';
    this.results = $("#settingsSearchResults");
    host.addEventListener("click", event => {
      const page = event.target.closest("[data-settings-page]")?.dataset.settingsPage;
      const item = event.target.closest("[data-settings-tab]")?.dataset.settingsTab;
      if (page && singlePane.matches && !$("#feedView").classList.contains("settings-detail-active")) {
        const expandPage = event.target.closest("[data-settings-page]").getAttribute("aria-expanded") !== "true";
        for (const button of $$("[data-settings-page]", host)) {
          const expanded = expandPage && button.dataset.settingsPage === page;
          button.setAttribute("aria-expanded", String(expanded));
          document.getElementById(button.getAttribute("aria-controls")).hidden = !expanded;
        }
        return;
      }
      if (page || item) select(item || settingsPages[page].first);
    });
    this.results.onclick = event => {
      const result = event.target.closest("[data-result]");
      if (!result) return;
      if (settingsItems[result.dataset.result]) select(result.dataset.result, result.dataset.target);
      else selectAssistant(result.dataset.target);
    };
    search.oninput = () => this.filter();
    search.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Escape" && search.value) {
        event.preventDefault(); event.stopPropagation(); search.value = ""; this.filter();
      } else if (["Enter","ArrowDown"].includes(event.key) && search.value.trim()) {
        event.preventDefault();
        const first = $("button", this.results);
        if (event.key === "Enter") first?.click(); else first?.focus();
      }
    };
  }
  show(item) {
    for (const button of $$("[data-settings-page]", this.host)) {
      const active = button.dataset.settingsPage === item.page;
      button.classList.toggle("active", active);
      button.setAttribute("aria-expanded", String(active));
      document.getElementById(button.getAttribute("aria-controls")).hidden = !active;
    }
    for (const button of $$("[data-settings-tab]", this.host)) {
      const active = button.dataset.settingsTab === item.id;
      button.setAttribute("aria-current", String(active));
      button.classList.toggle("active", active);
    }
  }
  filter() {
    const terms = this.search.value.toLowerCase().trim().split(/\s+/).filter(Boolean).map(normalize);
    this.host.hidden = !!terms.length;
    this.results.hidden = !terms.length;
    if (!terms.length) { this.results.replaceChildren(); return; }
    const matches = ([id,title,,keywords]) => {
      const haystack = normalize([title,keywords,searchGroup(id)].join(" "));
      return terms.every(term => haystack.includes(term));
    };
    const rows = targets.filter(matches);
    const covered = new Set(rows.map(([id]) => id));
    for (const [id,,title,target,keywords] of entries) {
      const entry = [id,title,target,keywords];
      if (!covered.has(id) && matches(entry)) rows.push(entry);
    }
    rows.push(...assistantTargets.filter(matches));
    this.results.innerHTML = rows.map(([id,title,target]) => `<button type="button" class="settings-category-card" data-result="${id}" data-target="${target}"><span class="settings-category-copy"><strong>${e(title)}</strong><span class="muted">${searchGroup(id)}</span></span>${arrow}</button>`).join("") ||
      '<p class="list-message" role="status">没有匹配的设置</p>';
  }
}
