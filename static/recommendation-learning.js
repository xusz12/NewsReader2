import { $, api, busy, escapeHTML as e, errorText, updateMarkup } from "./ui.js";
import { confirmAction } from "./confirm-dialog.js";
import { disclosureChevron } from "./accordion.js";
import { selectField } from "./form-controls.js?v=0.6.6";

const format = new Intl.DateTimeFormat("zh-CN", {timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});
const at = stamp => format.format(new Date(stamp));
const groups = {interests:"关注", exclusions:"排除"};
const skips = {insufficient_samples:"独立事件不足", base_changed:"学习规则版本已切换", disabled:"新闻推荐已关闭", paused:"自动学习已暂停"};
const states = {pending:"等待学习", running:"正在学习", done:"草稿已生成", failed:"学习失败", skipped:"已跳过"};

function ruleList(learned) {
  const rows = Object.entries(groups).flatMap(([key,label]) => learned[key].map(row =>
    `<li>${label} · ${e(row.rule)} <span class="muted">权重 ${e(row.weight)}</span></li>`));
  return rows.length ? `<ul>${rows.join("")}</ul>` : '<p class="muted">学习层为空，仅使用固定喜好。</p>';
}

function sampleCounts(stats) {
  return Number.isInteger(stats?.positive) ? `已标记 ${stats.positive} 个事件，未标记对照 ${stats.negative} 个事件` : "";
}

function versionButton(action, version, label) {
  return `<button type="button" class="btn-secondary" data-learning-action="${action}" data-version="${e(version)}">${label}</button>`;
}

export const learningControls = interval => `<div class="section-stack" id="recommendationLearning">
  <h3 class="nav-title">自动规则学习</h3>
  ${selectField("自动学习间隔", "recommendations.learning_interval_months", interval, [1, 2, 3].map(value => ({value, label:`每 ${value} 个月`})), null)}
  <p class="muted" data-learning-schedule role="status">正在读取排期…</p>
  <div class="button-row"><button type="button" class="btn-secondary" data-learning-action="learn" disabled>重新学习</button>
  <button type="button" class="reader-tool-btn" data-learning-action="pause" disabled>暂停自动学习</button></div>
  <p class="muted" role="status" data-learning-job hidden></p><p class="inline-error" role="alert" data-learning-error hidden></p>
  <div class="section-stack" data-learning-draft hidden></div><div class="section-stack" data-learning-active hidden></div>
  <details class="settings-disclosure" data-learning-history hidden><summary class="section-card-title"><span>历史版本</span>${disclosureChevron}</summary>
  <div class="section-stack" data-learning-versions></div></details></div>`;

export class RecommendationLearning {
  constructor(isVisible, onVersion) {
    this.isVisible = isVisible;
    this.onVersion = onVersion;
    this.sequence = 0;
    document.addEventListener("visibilitychange", () => this.sync());
  }
  sync(force = false) {
    const host = $("#recommendationLearning");
    if (document.hidden || !host || !this.isVisible()) {
      clearTimeout(this.timer);
      this.host = null;
      this.sequence++;
      return;
    }
    if (host !== this.host || force) {
      this.host = host;
      void this.refresh();
    }
  }
  async refresh() {
    const host = this.host;
    if (!host) return;
    const sequence = ++this.sequence;
    clearTimeout(this.timer);
    try {
      const data = await api("/api/recommendations/learning");
      if (!host.isConnected || sequence !== this.sequence) return;
      this.data = data;
      this.render(host, data);
      $("[data-learning-error]",host).hidden = true;
    } catch (err) {
      if (sequence !== this.sequence) return;
      this.error(host, err);
    } finally {
      if (sequence === this.sequence && this.isVisible() && !document.hidden) {
        const working = ["pending","running"].includes(this.data?.job?.status);
        this.timer = setTimeout(() => this.refresh(), working ? 2000 : 30000);
      }
    }
  }
  error(host, error) {
    const box = $("[data-learning-error]",host);
    box.textContent = errorText(error);
    box.hidden = false;
  }
  render(host,{schedule,job,draft,active,history}) {
    $("[data-learning-schedule]",host).textContent = schedule.next_at ? `下次自动学习 · 北京时间 ${at(schedule.next_at)}` :
      !schedule.enabled ? "启用新闻推荐后开始自动排期。" : "自动学习已暂停。";
    const pause = $("[data-learning-action=pause]",host);
    pause.textContent = schedule.paused ? "恢复自动学习" : "暂停自动学习";
    pause.disabled = false;
    $("[data-learning-action=learn]",host).disabled = ["pending","running"].includes(job?.status);
    const progress = $("[data-learning-job]",host);
    progress.hidden = !job;
    if (job) progress.textContent = [states[job.status],skips[job.skip_reason],job.error && errorText(job.error),sampleCounts(job.stats)].filter(Boolean).join(" · ");
    const box = $("[data-learning-draft]",host);
    box.hidden = !draft;
    if (draft) {
      const kind = draft.trigger_kind === "scheduled" ? "定期增量草稿" :
        draft.base_version && !draft.stats?.rebuilt ? "旧版手动学习草稿" : "重新学习草稿";
      const changes = draft.changes.map(change => {
        const rule = change.after || change.before;
        const action = !change.after ? "移除" : !change.before ? "新增" : "调整";
        return `<li><strong>${action} · ${e(rule.rule)}</strong> <span class="muted">${e(change.before?.weight ?? "—")} → ${e(change.after?.weight ?? "—")}</span>
          <p>${e(change.reason)}</p>${change.evidence.map(article => `<p class="muted">${e(article.title)}</p>`).join("")}</li>`;
      });
      updateMarkup(box, `<h3 class="nav-title">待确认草稿</h3><p class="muted">${kind} · 北京时间 ${at(draft.period_start)} 至 ${at(draft.period_end)} · ${e(draft.model_label)}</p>
        <p>${sampleCounts(draft.stats)}</p>${ruleList(draft.learned)}${changes.length ? `<ul>${changes.join("")}</ul>` : '<p class="muted">本次规则与权重相同。</p>'}
        <div class="button-row">${versionButton("activate",draft.version,"启用草稿")}${versionButton("discard",draft.version,"放弃草稿")}</div>`);
    }
    const current = $("[data-learning-active]",host);
    current.hidden = !active;
    if (active) updateMarkup(current,'<h3 class="nav-title">当前生效的学习规则</h3>' + ruleList(active.learned));
    $("[data-learning-history]",host).hidden = !active && !history.length;
    updateMarkup($("[data-learning-versions]",host), (active ? versionButton("restore","pinned-only","退回仅用固定喜好") : "") +
      history.map(row => `<div class="section-stack"><strong>${at(row.activated_at)} · ${e(row.model_label)}</strong>${ruleList(row.learned)}${versionButton("restore",row.version,"回退到此版本")}</div>`).join(""));
  }
  click(button) {
    const data = this.data, host = this.host;
    if (!data || !host || this.acting) return;
    const {learningAction:action,version} = button.dataset;
    this.acting = true;
    void busy(button, async () => {
      const body = {};
      let path;
      if (action === "learn") path = "learn";
      else if (action === "pause") {
        path = "learning/schedule-pause";
        body.paused = !data.schedule.paused;
      } else {
        const label = button.textContent;
        const message = action === "discard" ? "放弃这份待确认草稿？" :
          version === "pinned-only" ? "停用当前学习规则，按已保存的固定喜好筛选未浏览新闻？" :
          "将所选学习规则与最新固定喜好组合，用于筛选未浏览新闻？";
        if (!await confirmAction({title:label, message, action:label, trigger:button})) return;
        path = `rules/${encodeURIComponent(version)}/${action === "discard" ? "discard" : "activate"}`;
        body.expected_active = data.active?.version || null;
      }
      try {
        const result = await api("/api/recommendations/" + path, {method:"POST",body});
        if (result.recommendation_state) this.onVersion(result.recommendation_state, action !== "discard");
        document.dispatchEvent(new Event("tasks:changed"));
      } catch (err) {
        await this.refresh();
        if (host.isConnected) this.error(host,err);
        return;
      }
      await this.refresh();
    }).finally(() => {
      this.acting = false;
      if (host.isConnected && this.data) this.render(host,this.data);
    });
  }
}
