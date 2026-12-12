import { DatePicker, dateKey, localDate } from "./date-picker.js?v=feature-pickers-1";
import { $, api, escapeHTML as e, errorText, toast, updateMarkup } from "./ui.js";
import { selectSegment } from "./form-controls.js?v=0.6.6";
import { dismissOnOutsidePress } from "./outside-dismiss.js?v=report-layout-1";
import { classificationStatus } from "./classification-progress.js?v=0.6.4";
import { CollectionHeatmap, heatStatus } from "./collection-heatmap.js?v=0.5.18";
import { sourceDetailsSummary, sourceURL } from "./reader-sources.js?v=0.5.18";
import { confirmAction } from "./confirm-dialog.js";

const classificationReasons = { http_401: "鉴权失败（HTTP 401）", http_403: "无调用权限（HTTP 403）", http_429: "请求限流（HTTP 429）",
  http_529: "服务过载（HTTP 529）", network_error: "网络连接失败", invalid_response: "模型返回格式异常",
  authentication_failed: "API 密钥鉴权失败", insufficient_quota: "账户额度不足", decision_refused: "模型拒绝回答，未保存判断结果",
  unsupported_decision_model: "判断模型不受支持", classification_failed: "模型调用失败", worker_unavailable: "分类服务暂不可用", interrupted: "分类任务中断" };

const recordsFrom = data => (data.records || (data.days || []).flatMap(day => day.groups.flatMap(group =>
  (group.entries || (group.labels || []).map(label => ({ label: label.replace(/ error$/, "") })))
    .map(entry => ({ ...entry, date: day.date, time: group.time, status: "failed", error_count: 1, error: entry.error || "未记录具体错误" }))
))).sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`))
  .map((record, index) => ({ ...record, index }));

const countText = (value, unit = " 条") => Number.isFinite(value) ? `${value}${unit}` : "未记录";
const aggregateCountText = (value, incomplete = false) => incomplete
  ? value > 0 ? `≥ ${countText(value)}` : "未记录"
  : countText(value);

const hasSourceError = record => record.error_count > 0 || record.status === "failed" || !!record.error;
const noticesFrom = record => (record.notices || []).filter(notice => ["translation", "publication"].includes(notice.stage));
const needsAttention = record => hasSourceError(record) || noticesFrom(record).length > 0;
const sourcePending = record => record.source_pending ?? (record.publication_status === "pending");
const showSourceDetails = record => record.ingested_count !== 0 || record.status !== "done"
  || sourcePending(record) || needsAttention(record);
const batchKey = record => record.run_id || `${record.date}T${record.time}`;
const actionKey = (record, stage, itemId) => `${batchKey(record)}:${stage}:${stage === "translation" ? record.source_id : ""}${itemId ? ":" + itemId : ""}`;

function originalLink(item, key) {
  const href = sourceURL(item.url);
  if (!href) return "";
  const url = new URL(href);
  const host = url.host.replace(/^www\./i, "");
  const parts = url.pathname.split("/").filter(Boolean);
  const slug = parts.at(-1) || "";
  const label = (host.length > 28 ? "…" + host.slice(-26) : host) + (parts.length > 1 ? "/…/" : slug ? "/" : "")
    + (slug.length > 18 ? slug.slice(0, 17) + "…" : slug);
  return `<a href="${e(href)}" target="_blank" rel="noopener noreferrer" data-upstream-link="${e(key)}"
    title="${e(href)}" aria-label="打开原文 · ${e(item.title)}（新标签页）">原文 · ${e(label)}</a>`;
}

function batchesFrom(records) {
  const batches = new Map();
  for (const record of records) {
    const key = batchKey(record);
    if (!batches.has(key)) batches.set(key, { key, started: record.batch_started_at || `${record.date}T${record.time}+08:00`, records: [] });
    batches.get(key).records.push(record);
  }
  return [...batches.values()].sort((a, b) => b.started.localeCompare(a.started));
}

function metricText(records, key) {
  const known = records.map(record => record[key]).filter(Number.isFinite);
  return known.length ? aggregateCountText(known.reduce((sum, count) => sum + count, 0), known.length < records.length) : "未记录";
}

function recordStatus(record, showErrorDetails) {
  if (hasSourceError(record)) return showErrorDetails ? `错误 · ${errorBadge(record.error || "")}` : "采集错误";
  if (record.kind === "publication") return "跨日入库";
  if (record.status === "pending") return "等待采集";
  if (record.status === "running") return "采集中";
  if (record.status === "canceled") return "账号已移除 · 已取消采集";
  const translation = noticesFrom(record).find(notice => notice.stage === "translation");
  if (translation) return translation.items?.length
    ? translation.items.some(item => item.status === "failed") ? "有新闻已隔离" : "自动重试中"
    : "提示 · 翻译失败";
  if (record.publication_status === "failed") return "提示 · 入库失败";
  if (sourcePending(record)) return "处理中";
  if (record.published_at && !record.published_at.startsWith(record.date)) return `${record.published_at.slice(0, 10)} 已入库`;
  return record.ingested_count > 0 ? "已入库" : "采集完成";
}

function sourceTable(records, showErrorDetails) {
  const metrics = [["抓取", "fetched_count"], ["去重", "duplicate_count"]];
  if (records.some(record => record.filtered_count > 0)) metrics.push(["过滤", "filtered_count"]);
  const rows = records.map(record => {
    const counts = metrics.map(([label, key]) => ({ label, value: countText(record[key], "") }));
    return `<tr data-upstream-source="${e(record.source_id || record.label)}">
      <th scope="row">
        <div class="upstream-source-title status-text"${hasSourceError(record) ? ' data-status="failed"' : ""}><strong>${e(record.label)}</strong><span class="card-tag">${e(recordStatus(record, showErrorDetails))}</span></div>
        <div class="muted collection-source-meta">${counts.map(({ label, value }) => `${label} ${value}`).join(" · ")}</div>
      </th>
      ${counts.map(({ value }) => `<td class="collection-source-metric">${value}</td>`).join("")}
      <td><strong class="metric-value">${countText(record.ingested_count)}</strong></td>
    </tr>`;
  }).join("");
  return `<div class="data-table-card data-table-card--compact collection-source-table"><table aria-label="来源明细，数量单位为条">
    <thead><tr><th scope="col">来源</th>${metrics.map(([label]) => `<th scope="col" class="collection-source-metric">${label}</th>`).join("")}<th scope="col">纳入条数</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function errorBadge(log) {
  const code = log.match(/\bHTTP(?:Error)?[\s:/]*(?:[12](?:\.\d)?\s+)?([45]\d\d)\b/i)?.[1];
  if (code) return `HTTP ${code}`;
  return /timeout|timed?\s*out|超时/i.test(log) ? "连接超时" : "采集异常";
}

function shiftDay(day, offset) {
  const date = localDate(day);
  date.setDate(date.getDate() + offset);
  return dateKey(date);
}

export class UpstreamErrors {
  constructor({ onClassificationRefresh, onClassificationRetry, onClassificationSettings, onBadgeChange } = {}) {
    Object.assign(this, { onClassificationRefresh, onClassificationRetry, onClassificationSettings, onBadgeChange });
    this.panel = $("#upstreamErrorsPanel");
    this.backdrop = $("#upstreamErrorsBackdrop");
    this.button = $("#upstreamErrorsBtn");
    this.content = $("#upstreamErrorsContent");
    this.dailyRecords = $("#upstreamDailyRecords");
    this.heatmap = new CollectionHeatmap($("#upstreamHeatmap"), day => this.selectDay(day));
    this.loadMessage = $("#upstreamLoadMessage");
    this.retryButton = $("[data-upstream-retry]", this.panel);
    this.retryButton.onclick = () => this.load(this.requestedDay, this.requestedView);
    this.loadedDay = "";
    this.sequence = 0;
    this.badgeRevision = 0;
    this.view = "all";
    this.expandedDetails = new Set();
    this.retrying = new Set();
    this.actionFeedback = new Map();
    this.today = dateKey(new Date());
    this.button.onclick = event => this.open ? this.close() : this.show(event.detail === 0);
    this.button.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") { event.preventDefault(); this.show(true); }
    });
    $("#closeUpstreamErrorsBtn").onclick = () => this.close(true);
    dismissOnOutsidePress({
      panel: this.panel, trigger: this.button, priority: 1,
      isOpen: () => this.open,
      dismiss: () => this.close(true),
    });
    document.addEventListener("keydown", event => {
      if (this.open && event.key === "Escape" && !document.querySelector("#appConfirmDialog[open]")) {
        event.preventDefault(); event.stopImmediatePropagation();
        if (this.datePicker.open) this.datePicker.close(true);
        else this.close(true);
      }
    }, true);
    document.addEventListener("topbar:popover-open", event => {
      if (event.detail !== this.panel.id && !(this.confirmingAbandon && event.detail === "appConfirmDialog")) this.close();
    });
    window.addEventListener("resize", () => this.position());
    window.visualViewport?.addEventListener("resize", () => this.position());
    window.visualViewport?.addEventListener("scroll", () => this.position());
    this.datePicker = new DatePicker({ input: $("#upstreamErrorDate"), button: $("#upstreamCalendarBtn"), panel: $("#upstreamCalendar"), error: $("#upstreamDateError"), getToday: () => this.today, onSelect: day => this.selectDay(day), onInvalid: () => { ++this.sequence; this.content.setAttribute("aria-busy", "false"); this.setLoadStatus(""); } });
    $(".upstream-error-controls", this.panel).addEventListener("focusin", event => {
      if (!event.target.closest(".date-calendar")) event.target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    });
    $(".upstream-date-shortcuts").onclick = event => {
      const shortcut = event.target.closest("[data-upstream-day-offset]");
      if (shortcut) {
        const offset = Number(shortcut.dataset.upstreamDayOffset);
        if (offset === 0) this.showToday();
        else this.selectDay(shiftDay(this.today, offset));
      }
    };
    const stepDate = offset => {
      const day = $("#upstreamErrorDate").value;
      if (this.datePicker.setValue(day)) this.selectDay(shiftDay(day, offset));
    };
    $("#upstreamPreviousDayBtn").onclick = () => stepDate(-1);
    $("#upstreamNextDayBtn").onclick = () => stepDate(1);
    this.updateDateControls();
    this.content.onclick = event => {
      const view = event.target.closest("[data-upstream-view]");
      const copy = event.target.closest("[data-upstream-copy]");
      const action = event.target.closest("[data-upstream-action]");
      const abandon = event.target.closest("[data-upstream-abandon]");
      const classification = event.target.closest("[data-upstream-classification]");
      if (view) {
        this.view = view.dataset.upstreamView;
        this.render();
        if (this.view === "attention" && this.loadedDay === this.today) void this.markViewed(this.loadedAlertView);
      } else if (copy) this.copyLog(copy);
      else if (abandon) void this.abandonNotice(abandon);
      else if (action) void this.retryNotice(action);
      else if (classification) void this.classificationAction(classification);
    };
    this.content.addEventListener("toggle", event => {
      const details = event.target;
      if (!this.content.contains(details) || details.dataset.upstreamDetails === undefined) return;
      if (details.open) this.expandedDetails.add(details.dataset.upstreamDetails);
      else this.expandedDetails.delete(details.dataset.upstreamDetails);
    }, true);
    const sync = () => { if (!document.hidden) { this.refreshBadge(); this.refreshRecords(); } };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    setInterval(sync, 60000);
    sync();
  }

  get open() { return !this.panel.hidden; }

  show(keyboard = false, day) {
    document.dispatchEvent(new CustomEvent("topbar:popover-open", { detail: this.panel.id }));
    this.panel.hidden = false;
    this.backdrop.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    this.position();
    void this.onClassificationRefresh?.();
    if (keyboard) $("#upstreamErrorDate").focus({ preventScroll: true });
    return day ? this.load(day) : this.showToday();
  }

  async openBatch(id, day) {
    this.view = "attention";
    this.expandedDetails.add(id);
    if (!await this.show(false, day)) return false;
    const batch = $(`[data-upstream-batch="${CSS.escape(id)}"]`, this.dailyRecords);
    if (!batch || this.loadedDay !== day) return false;
    const details = $(`[data-upstream-details="${CSS.escape(id)}"]`, batch);
    if (details) details.open = true;
    batch.tabIndex = -1;
    batch.scrollIntoView({block:"nearest"});
    batch.focus({preventScroll:true});
    void this.markViewed(this.loadedAlertView, id);
    return true;
  }

  close(restoreFocus = false) {
    if (!this.open) return;
    this.datePicker.close();
    this.panel.hidden = true;
    this.backdrop.hidden = true;
    ++this.sequence;
    this.content.setAttribute("aria-busy", "false");
    this.setLoadStatus("");
    this.button.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.button.focus({ preventScroll: true });
    document.dispatchEvent(new Event("agent:rendered"));
  }

  position() {
    if (!this.open) return;
    const anchor = this.button.getBoundingClientRect(), viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    this.panel.style.width = `${Math.min(640, width - 24)}px`;
    this.panel.style.left = `${Math.max(left + 12, Math.min(anchor.left + anchor.width / 2 - this.panel.offsetWidth / 2, left + width - this.panel.offsetWidth - 12))}px`;
    this.panel.style.top = `${Math.max(top + 12, anchor.bottom + 10)}px`;
    const available = Math.max(0, top + height - this.panel.getBoundingClientRect().top - 12);
    this.panel.style.maxHeight = `${Math.min(640, available)}px`;
    this.datePicker?.position();
  }

  showToday() {
    // Omit the day so the server resolves today's date afresh, including after midnight.
    this.datePicker.setValue(this.today);
    this.updateDateControls();
    this.refreshBadge();
    return this.load("", true);
  }

  selectDay(day) {
    if (!this.datePicker.setValue(day)) return;
    this.load(day, day === this.today);
  }

  updateDateControls() {
    const date = $("#upstreamErrorDate");
    const selected = date.value || this.today;
    date.dataset.max = this.today;
    this.datePicker.render();
    document.querySelectorAll("[data-upstream-day-offset]").forEach(button => {
      const offset = Number(button.dataset.upstreamDayOffset);
      const day = shiftDay(this.today, offset);
      const shortDate = `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
      const label = button.querySelector(".upstream-date-label") || button;
      label.textContent = offset === 0 ? `今天 (${shortDate})` : offset === -1 ? `昨天 (${shortDate})` : shortDate;
      button.setAttribute("aria-pressed", String(selected === day));
      button.setAttribute("aria-label", `${offset === 0 ? "今天" : offset === -1 ? "昨天" : "前天"}，${day}`);
    });
    $("#upstreamNextDayBtn").disabled = selected >= this.today;
  }

  async refreshBadge() {
    if (this.badgeRequest) return this.badgeRequest;
    const revision = this.badgeRevision;
    this.badgeRequest = (async () => {
      try {
        const data = await api("/api/error-stats?details=0");
        if (revision === this.badgeRevision) this.updateBadge(data);
      } catch {
        if (revision === this.badgeRevision) {
          this.badgeError = true;
          this.renderBadge();
        }
      }
    })();
    try { await this.badgeRequest; } finally { this.badgeRequest = null; }
  }

  updateBadge(data) {
    this.badgeData = data;
    this.badgeError = false;
    this.today = data.today || data.day || this.today;
    this.updateDateControls();
    this.renderBadge();
    this.onBadgeChange?.();
  }

  async markViewed(view, runId) {
    if (!view?.receipt || !this.open || document.hidden) return;
    const keys = runId ? view.receipt.keys.filter(key => key.split(":")[1] === runId) : view.receipt.keys;
    const issue = runId ? null : this.displayedClassification;
    if (issue?.readError) {
      this.classificationReadSeen = true;
      this.renderBadge();
    }
    const classification = issue?.key || "";
    if (!keys.length && (!classification || classification === (this.badgeData?.alert_view?.classification ?? view.classification))) return;
    const revision = ++this.badgeRevision;
    try {
      const data = await api("/api/error-stats/seen", {method:"POST", body:{
        ...view.receipt, keys, classification, previous_classification:view.classification,
      }});
      const acknowledged = new Set(keys);
      view.receipt.keys = view.receipt.keys.filter(key => !acknowledged.has(key));
      view.classification = data.alert_view.classification;
      if (revision === this.badgeRevision) {
        ++this.badgeRevision;
        this.updateBadge(data);
      }
    } catch {
      if (revision === this.badgeRevision) toast("未能保存查看状态，可重新打开采集记录再试");
    }
  }

  classificationIssue() {
    const { progress: p, error } = this.classificationSnapshot || {};
    if (p?.enabled === false) return null;
    if (error) return { readError: true, message: error, retry: false };
    if (!p || !(p.pending || p.running || p.failed || (p.error && !p.abandoned))) return null;
    const errors = p.errors || [];
    if (p.configured && !p.waiting_for_service && !p.error && !p.failed && !p.throttle?.rate_limited && !errors.length) return null;
    const codes = [...new Set([p.error, ...errors.map(row => row.code)].filter(Boolean))];
    const status = p.configured && !p.waiting_for_service && !p.error && errors.length && !p.failed && !p.throttle?.rate_limited
      ? "分类请求失败，正在自动重试" : classificationStatus(p);
    const key = JSON.stringify([p.database_token, p.batch?.id, p.provider_label, p.configured, !!p.waiting_for_service,
      !!p.throttle?.rate_limited, p.error, p.notices?.classification, !!p.failed, [...codes].sort()]);
    return { key, message: [status, p.failed ? `${p.failed} 条新闻分类失败` : "",
      ...codes.map(code => classificationReasons[code] || code)].filter(Boolean).join("；"), retry: !!(p.failed || p.error) };
  }

  updateClassification(snapshot) {
    const previous = this.classificationSnapshot?.progress;
    if (!snapshot.error) this.classificationReadSeen = false;
    this.classificationSnapshot = snapshot;
    this.renderBadge();
    if (this.open && this.records && !this.confirmingAbandon && !this.datePicker.open && document.activeElement !== $("#upstreamErrorDate")) {
      this.render();
      const current = snapshot.progress;
      if (previous && current && (previous.failed !== current.failed || previous.unread_only !== current.unread_only ||
          previous.notices?.classification !== current.notices?.classification ||
          JSON.stringify(previous.errors) !== JSON.stringify(current.errors))) void this.refreshRecords();
    }
  }

  renderBadge() {
    const data = this.badgeData;
    if (!data && !this.badgeError) return;
    const sources = data?.unresolved_count ?? (data ? recordsFrom(data).reduce((sum, row) => sum + (row.error_count || 0), 0) : 0);
    const notices = data?.notice_count || 0, classification = this.classificationIssue();
    const active = sources + notices + Number(!!classification);
    const view = data?.alert_view;
    const unseenSources = view?.unseen_sources ?? sources, unseenNotices = view?.unseen_notices ?? notices;
    const unseenClassification = classification && (classification.readError ? !this.classificationReadSeen : classification.key !== view?.classification);
    const count = unseenSources + unseenNotices + Number(!!unseenClassification);
    $("#upstreamErrorSummary").hidden = count === 0 && !this.badgeError;
    $("#upstreamErrorBadge").textContent = this.badgeError ? "?" : count > 99 ? "99+" : count ? String(count) : "";
    this.button.classList.toggle("has-errors", active > 0);
    this.button.classList.toggle("no-errors", active === 0 && !this.badgeError);
    const parts = [unseenSources ? `${unseenSources} 个采集来源尚未恢复` : "", unseenNotices ? `${unseenNotices} 处翻译或入库问题待处理` : "",
      unseenClassification ? `新闻分类 · ${classification.message}` : "", this.badgeError ? "采集记录统计暂不可用" : ""].filter(Boolean);
    this.button.title = `${parts.join("；") || (active ? "当前异常已查看" : "当前无采集或模型处理异常")} · 点击查看采集记录`;
    this.button.setAttribute("aria-label", `采集记录：${this.button.title}`);
  }

  classificationCard() {
    const issue = this.classificationIssue();
    this.displayedClassification = issue;
    if (!issue) return "";
    return `<article class="upstream-error-card" data-upstream-model="classification">
      <div class="upstream-card-head"><div class="upstream-source-title"><strong>新闻分类 · ${e(this.classificationSnapshot?.progress?.provider_label || "Jev")}</strong></div><span class="upstream-error-tag">当前异常</span></div>
      <div class="section-stack section-stack--compact"><div class="muted">${e(issue.message)}</div>
      <div class="button-row"><button class="reader-tool-btn" type="button" data-upstream-classification="settings">检查分类设置</button>
      <button class="reader-tool-btn" type="button" data-upstream-classification="${issue.retry ? "retry" : "refresh"}" aria-busy="${!!this.classificationBusy}"${this.classificationBusy ? " disabled" : ""}>${issue.retry ? "重试分类" : "刷新状态"}</button></div>
      ${(this.classificationItems || []).map(item => {
        const key = "classification:" + item.item_id;
        return `<div class="field-item collection-record-notice"><strong class="field-label">${e(item.title)}</strong>
          <div class="button-row"><span class="muted">${e(classificationReasons[item.last_error] || item.last_error || "分类失败")}</span>
          ${this.abandonButton("classification", item, key)}</div>${this.feedback(key)}</div>`;
      }).join("")}
      ${this.classificationPage > 1 || this.moreClassification ? `<div class="button-row">
        <button type="button" class="reader-tool-btn reader-action-btn--meta" data-upstream-classification="previous" aria-label="上一页分类异常"${this.classificationPage === 1 ? " disabled" : ""}>上一页</button>
        <span class="muted">第 ${this.classificationPage} 页</span>
        <button type="button" class="reader-tool-btn reader-action-btn--meta" data-upstream-classification="next" aria-label="下一页分类异常"${this.moreClassification ? "" : " disabled"}>下一页</button></div>` : ""}
      ${this.classificationFeedback ? `<div class="inline-error" role="alert">${e(this.classificationFeedback)}</div>` : ""}</div>
    </article>`;
  }

  async classificationAction(button) {
    const action = button.dataset.upstreamClassification;
    if (action === "settings") { this.close(); await this.onClassificationSettings?.(); return; }
    if (action === "previous" || action === "next") {
      await this.load(this.loadedDay, false, this.classificationPage + (action === "next" ? 1 : -1));
      return;
    }
    if (this.classificationBusy) return;
    const restoreFocus = document.activeElement === button;
    this.classificationBusy = true;
    this.classificationFeedback = "";
    this.render();
    try {
      if (action === "retry") await this.onClassificationRetry?.();
      else await this.onClassificationRefresh?.();
    } catch (error) { this.classificationFeedback = errorText(error); }
    finally {
      this.classificationBusy = false;
      this.render();
      if (restoreFocus && this.open && (document.activeElement === document.body || this.content.contains(document.activeElement)))
        (this.content.querySelector(`[data-upstream-classification="${action}"]`) || this.content.querySelector(`[data-upstream-view="${this.view}"]`))?.focus({ preventScroll: true });
    }
  }

  activeNoticeCards() {
    const records = (this.activeNotices || []).map((record, index) => ({ ...record, index:`active-${index}`, batch_started_at:record.date }));
    return batchesFrom(records).map(batch => `<article class="upstream-error-card" data-upstream-current-notice>
      <div class="upstream-card-head"><div class="upstream-source-title"><strong>${e(batch.started.slice(0, 10))} 采集</strong></div><span class="upstream-error-tag">仍待处理</span></div>
      <div class="section-stack section-stack--compact">${batch.records.flatMap(record => noticesFrom(record).map(notice => this.notice(record, notice))).join("")}</div>
    </article>`).join("");
  }

  setLoadStatus(message, failed = false) {
    this.loadMessage.textContent = message;
    this.loadMessage.parentElement.hidden = !message;
    this.loadMessage.parentElement.classList.toggle("is-error", failed);
    this.retryButton.hidden = !failed;
  }

  refreshRecords() {
    if (!this.open || !this.loadedDay || this.confirmingAbandon || this.retrying.size || this.content.getAttribute("aria-busy") === "true" || this.datePicker.open
      || $("#upstreamErrorDate").value !== this.loadedDay || document.activeElement === $("#upstreamErrorDate")) return;
    return this.load(this.loadedDay);
  }

  async load(day = $("#upstreamErrorDate").value, markViewed = false, classificationPage = this.classificationPage || 1) {
    const sequence = ++this.sequence;
    const dateRevision = this.datePicker.inputRevision;
    this.requestedDay = day;
    this.requestedView = markViewed;
    this.updateDateControls();
    this.content.setAttribute("aria-busy", "true");
    // Keep the last successful view in place until the next date is ready.
    this.setLoadStatus("");
    if (!this.loadedDay) this.dailyRecords.replaceChildren();
    try {
      const params = new URLSearchParams({ details: "1" });
      if (day) params.set("day", day);
      if (classificationPage > 1) params.set("classification_page", classificationPage);
      const data = await api(`/api/error-stats?${params}`);
      if (sequence !== this.sequence || !this.open) return;
      this.today = data.today || this.today;
      if (dateRevision === this.datePicker.inputRevision) this.datePicker.setValue(data.day);
      else this.datePicker.selectedDay = data.day;
      this.updateDateControls();
      this.records = recordsFrom(data);
      this.classificationItems = data.classification_items || [];
      this.classificationPage = data.classification_page || 1;
      this.moreClassification = data.classification_has_more;
      this.loadedAlertView = data.alert_view;
      const shownNotices = new Set(this.records.flatMap(record => noticesFrom(record).map(notice => actionKey(record, notice.stage))));
      this.activeNotices = (data.active_notices || []).filter(record =>
        noticesFrom(record).some(notice => !shownNotices.has(actionKey(record, notice.stage))));
      this.stats = data.stats || {};
      this.heatmap.update(data.heatmap, data.day, this.today);
      this.render();
      if (this.loadedDay !== data.day) this.content.scrollTop = 0;
      this.loadedDay = data.day;
      this.content.setAttribute("aria-label", `${data.day} 的采集记录`);
      this.setLoadStatus("");
      if (markViewed && data.day === this.today) void this.markViewed(data.alert_view);
      return true;
    } catch (error) {
      if (sequence === this.sequence && this.open) {
        this.setLoadStatus(`${errorText(error)}${this.loadedDay ? `；仍显示 ${this.loadedDay}` : ""}`, true);
        if (!this.loadedDay) this.dailyRecords.innerHTML = '<div class="upstream-empty">暂时无法显示采集记录，请重新读取。</div>';
      }
    } finally {
      if (sequence === this.sequence) this.content.setAttribute("aria-busy", "false");
    }
  }

  render() {
    const focusedAction = document.activeElement?.dataset.upstreamActionKey;
    const focusedLink = document.activeElement?.dataset.upstreamLink;
    const focusedDetails = document.activeElement?.closest("summary")?.parentElement?.dataset.upstreamDetails;
    const focusedClassification = document.activeElement?.dataset.upstreamClassification;
    const records = this.records;
    const { fetched_count, duplicate_count, duplicate_unknown, ingested_count } = this.stats;
    const errorCount = this.stats.error_count ?? records.reduce((sum, row) => sum + (row.error_count || 0), 0);
    const batches = batchesFrom(records);
    const visible = this.view === "attention" ? batches.filter(batch => batch.records.some(needsAttention)) : batches;
    let switcher = $(".upstream-dim-switcher", this.dailyRecords);
    if (!switcher) {
      this.dailyRecords.innerHTML = `<div class="upstream-health-strip" role="group" aria-label="当日采集统计（北京时间）" tabindex="0"></div>
        <div class="upstream-classifier-bar"><div class="upstream-dim-switcher segmented-control" role="group" aria-label="采集记录筛选">
          <button class="upstream-dim-btn segmented-button" type="button" data-upstream-view="all">全部信息</button>
          <button class="upstream-dim-btn segmented-button" type="button" data-upstream-view="attention">仅错误与提示</button>
        </div></div><div class="upstream-errors-list"></div>`;
      switcher = $(".upstream-dim-switcher", this.dailyRecords);
    }
    if (switcher.dataset.activeView !== this.view) {
      switcher.dataset.activeView = this.view;
      selectSegment(switcher.querySelector(`[data-upstream-view="${this.view}"]`));
    }
    updateMarkup($(".upstream-health-strip", this.dailyRecords), `
        <div title="所选日期各来源返回的新闻候选，包含重复内容"><span class="upstream-stat-label">抓取</span><strong class="upstream-stat-value metric-value">${countText(fetched_count)}</strong></div>
        <div title="${duplicate_unknown ? `${duplicate_unknown} 条旧记录未保存去重数，无法还原完整数量${duplicate_count > 0 ? '；仅显示已知部分' : ''}` : "已存在于新闻库、待翻译或删除账本的重复新闻；不含内容过滤"}"><span class="upstream-stat-label">去重</span><strong class="upstream-stat-value metric-value">${aggregateCountText(duplicate_count, duplicate_unknown > 0)}</strong></div>
        <div title="所选日期实际新增入库的新闻；跨日完成的批次计入实际入库日"><span class="upstream-stat-label">纳入数据库</span><strong class="upstream-stat-value metric-value">${countText(ingested_count)}</strong></div>
        <div title="所选日期失败的来源采集记录数，后续恢复不删除历史错误；翻译和入库问题在提示旁处理"><span class="upstream-stat-label">错误</span><strong class="upstream-stat-value metric-value status-text" data-status="${heatStatus(records.length ? errorCount : null)}">${errorCount} 条</strong></div>
    `);
    const list = $(".upstream-errors-list", this.dailyRecords);
    const html = `${this.classificationCard()}${this.activeNoticeCards()}
      ${visible.length ? visible.map(batch => this.card(batch)).join("")
        : records.length ? '<div class="upstream-empty"><strong>当天没有错误或提示。</strong></div>'
        : '<div class="upstream-empty"><strong>当天没有记录采集活动。</strong><p>可切换日期查看历史记录。</p></div>'}`;
    if (updateMarkup(list, html)) {
      for (const details of list.querySelectorAll("[data-upstream-details]"))
        details.open = this.expandedDetails.has(details.dataset.upstreamDetails);
      if (focusedAction !== undefined)
        [...this.content.querySelectorAll("[data-upstream-action-key]")].find(button => button.dataset.upstreamActionKey === focusedAction && !button.disabled)?.focus({ preventScroll: true });
      if (focusedLink !== undefined)
        (this.content.querySelector(`[data-upstream-link="${CSS.escape(focusedLink)}"]`) || this.content.querySelector(`[data-upstream-view="${this.view}"]`))?.focus({ preventScroll: true });
      if (focusedDetails !== undefined) {
        const summary = [...this.content.querySelectorAll("[data-upstream-details]")].find(details => details.dataset.upstreamDetails === focusedDetails)?.querySelector("summary");
        (summary || this.content.querySelector(`[data-upstream-view="${this.view}"]`))?.focus({ preventScroll: true });
      }
      if (focusedClassification !== undefined)
        (this.content.querySelector(`[data-upstream-classification="${focusedClassification}"]:not(:disabled)`) || this.content.querySelector(`[data-upstream-view="${this.view}"]`))?.focus({ preventScroll: true });
    }
  }

  card(batch) {
    const records = batch.records;
    const failures = records.filter(hasSourceError);
    const sources = records.filter(showSourceDetails);
    const showErrorDetails = this.view === "attention";
    const notices = new Map();
    for (const record of records) for (const notice of noticesFrom(record)) notices.set(actionKey(record, notice.stage), { record, notice });
    const status = failures.length && notices.size ? "错误与提示" : failures.length ? "采集错误" : notices.size ? "待处理提示"
      : records.every(record => record.status === "pending") ? "等待采集"
      : records.some(record => ["pending", "running"].includes(record.status)) ? "采集中"
      : records.some(record => record.publication_status === "pending") ? "处理中" : "已完成";
    const statusTag = failures.length ? 'class="upstream-error-tag status-text" data-status="failed"'
      : `class="card-tag${notices.size ? " highlight" : ""}"`;
    return `<article class="upstream-error-card" data-upstream-batch="${e(batch.key)}">
      <div class="upstream-card-head">
        <div class="upstream-source-title"><strong>${e(batch.started.slice(0, 19).replace("T", " "))} 采集</strong></div>
        <span ${statusTag}>${status}</span>
        <span class="muted collection-record-summary">抓取 ${metricText(records, "fetched_count")} · 去重 ${metricText(records, "duplicate_count")} · 纳入数据库 ${metricText(records, "ingested_count")} · 错误 ${records.reduce((sum, record) => sum + (record.error_count || 0), 0)} 条</span>
      </div>
      ${sources.length ? `<div class="section-stack section-stack--compact">
        ${showErrorDetails ? failures.map(record => `<div class="upstream-log-box">
          <div class="upstream-log-head"><span>错误 · ${e(record.label)} · 等待下次采集</span><button class="upstream-log-copy-btn" type="button" data-upstream-copy="${record.index}" aria-label="复制 ${e(record.label)} 的报错日志">复制日志</button></div>
          <pre>${e(record.error || "未记录具体错误")}</pre><span class="upstream-copy-feedback" role="status"></span>
        </div>`).join("") : ""}
        ${[...notices.values()].map(({ record, notice }) => this.notice(record, notice)).join("")}
        <details data-upstream-details="${e(batch.key)}">
          ${sourceDetailsSummary(`来源明细（${sources.length}）`)}
          ${sourceTable(sources, showErrorDetails)}
        </details>
      </div>` : ""}
    </article>`;
  }

  notice(record, notice) {
    return notice.items?.length ? notice.items.map(item => this.noticeRow(record, notice, item)).join("")
      : this.noticeRow(record, notice);
  }

  noticeRow(record, notice, item) {
    const key = actionKey(record, notice.stage, item?.item_id), pending = this.retrying.has(key);
    const translation = notice.stage === "translation";
    const label = item ? "重试此条" : translation ? "重试翻译" : "重试入库";
    const status = item?.status === "failed" ? "已隔离" : item?.retry_at
      ? `${item.retry_at.slice(5, 16).replace("T", " ")} 自动重试` : "自动重试中";
    const message = item ? `${record.label} · ${status} · 已尝试 ${item.attempts} 次`
      : translation ? `${record.label} · ${notice.count} 条新闻翻译失败` : "入库失败，已入库新闻不受影响，待入库译文已保留";
    const ariaLabel = item ? `${label} · ${item.title}` : translation ? `${label} · ${record.label}` : label;
    const error = item?.error || notice.error;
    const reason = item?.reason || "未取得可用译文。";
    const link = translation && item && this.view === "attention" ? originalLink(item, key) : "";
    return `<div class="field-item collection-record-notice">
      ${item ? `<strong class="field-label">${e(item.title)}</strong>` : ""}
      <div class="button-row"><span class="muted"><strong>提示</strong> · ${e(message)}</span>
        ${!item || item.status === "failed" ? `<button type="button" class="reader-tool-btn" data-upstream-action="${notice.stage}" data-upstream-action-key="${e(key)}" data-upstream-record="${record.index}" ${item ? `data-upstream-item="${e(item.item_id)}"` : ""} aria-label="${e(ariaLabel)}" aria-busy="${pending}"${pending ? " disabled" : ""}>${pending ? "正在提交…" : label}</button>` : ""}
        ${translation && item ? this.abandonButton("translation", item, key, record.index) : ""}</div>
      ${translation ? `<div class="muted">${e(reason)}${item ? "其他新闻可继续入库。" : ""}</div>
        ${link ? `<div class="muted">${link}</div>` : ""}
        ${error ? `<details data-upstream-details="${e(key)}">
          ${sourceDetailsSummary("技术详情")}<div class="upstream-log-box"><pre>${e(error)}</pre></div></details>` : ""}`
        : `<div class="muted">${e(error).replace(/\n/g, "<br>")}</div>`}
      ${this.feedback(key)}
    </div>`;
  }

  feedback(key) {
    return this.actionFeedback.has(key) ? `<div class="inline-error" role="alert">${e(this.actionFeedback.get(key))}</div>` : "";
  }

  abandonButton(stage, item, key, index = "") {
    if (!this.loadedAlertView?.receipt?.database_token) return "";
    return `<button type="button" class="reader-tool-btn reader-action-btn--meta" data-upstream-abandon="${stage}"
      data-upstream-record="${index}" data-upstream-item="${e(item.item_id)}" data-upstream-action-key="abandon:${e(key)}"
      aria-label="放弃处理 · ${e(item.title)}"${this.retrying.has(key) ? " disabled" : ""}>放弃处理</button>`;
  }

  noticeRecord(button) {
    const index = button.dataset.upstreamRecord;
    return index.startsWith("active-") ? this.activeNotices[Number(index.slice(7))] : this.records[Number(index)];
  }

  async abandonNotice(button) {
    const stage = button.dataset.upstreamAbandon, itemId = button.dataset.upstreamItem;
    const translation = stage === "translation";
    const record = translation && this.noticeRecord(button);
    const items = translation ? noticesFrom(record).find(entry => entry.stage === stage)?.items : this.classificationItems;
    const item = items?.find(row => row.item_id === itemId);
    const key = translation ? actionKey(record, stage, itemId) : "classification:" + itemId;
    if (!item || this.confirmingAbandon || this.retrying.has(key)) return;
    const body = {database_token:this.loadedAlertView.receipt.database_token, stage, item_id:itemId,
      ...(translation ? {run_id:record.run_id, source_id:record.source_id, attempts:item.attempts} : {updated_at:item.updated_at})};
    this.confirmingAbandon = true;
    const confirmed = await confirmAction({title:"放弃处理这条新闻？", action:"放弃处理", trigger:button,
      message:`《${item.title}》\n${translation ? "这条新闻将跳过入库，以后再次采集到同一链接也会跳过。" : "停止这条新闻当前的分类任务，新闻仍可阅读。"}`});
    this.confirmingAbandon = false;
    if (!confirmed) return;
    this.retrying.add(key);
    this.actionFeedback.delete(key);
    this.render();
    try {
      const data = await api("/api/collection/abandon", {method:"POST", body});
      toast(data.abandoned ? "已放弃处理这条新闻" : "这条新闻的处理状态已变化");
      if (!translation) await this.onClassificationRefresh?.();
      if (this.open) await this.load(this.requestedDay);
      ++this.badgeRevision;
      await this.badgeRequest;
      await this.refreshBadge();
      document.dispatchEvent(new Event("collection:changed"));
    } catch (error) {
      this.actionFeedback.set(key, errorText(error));
    } finally {
      this.retrying.delete(key);
      this.render();
      if (this.open && (document.activeElement === document.body || document.activeElement === button))
        (this.content.querySelector(`[data-upstream-action-key="${CSS.escape("abandon:" + key)}"]`) ||
          this.content.querySelector(`[data-upstream-view="${this.view}"]`))?.focus({preventScroll:true});
    }
  }

  async retryNotice(button) {
    const record = this.noticeRecord(button);
    const stage = button.dataset.upstreamAction;
    const itemId = button.dataset.upstreamItem;
    const notice = record && noticesFrom(record).find(entry => entry.stage === stage);
    if (!record?.run_id || !notice || (itemId && !notice.items?.some(item => item.item_id === itemId && item.status === "failed"))) return;
    const key = actionKey(record, stage, itemId);
    if (this.retrying.has(key)) return;
    const restoreFocus = document.activeElement === button;
    this.retrying.add(key);
    this.actionFeedback.delete(key);
    this.render();
    try {
      const data = await api("/api/collection/retry-translation", { method: "POST", body: {
        run_id: record.run_id, stage, ...(stage === "translation" ? { source_id: record.source_id } : {}), ...(itemId ? { item_id: itemId } : {}),
      } });
      toast(!data.retried ? "该问题已处理，记录已更新" : itemId ? "已安排重试此条新闻"
        : stage === "translation" ? "已加入翻译重试队列" : "已加入入库重试队列");
      this.retrying.delete(key);
      await this.refreshRecords();
      await this.refreshBadge();
      document.dispatchEvent(new Event("collection:changed"));
    } catch (error) {
      this.actionFeedback.set(key, errorText(error));
    } finally {
      this.retrying.delete(key);
      this.render();
      if (restoreFocus && this.open && (document.activeElement === document.body || this.content.contains(document.activeElement))) {
        const next = [...this.content.querySelectorAll("[data-upstream-action-key]")].find(node => node.dataset.upstreamActionKey === key)
          || this.content.querySelector(`[data-upstream-view="${this.view}"]`);
        next?.focus({ preventScroll: true });
      }
    }
  }

  async copyLog(button) {
    const log = this.records[Number(button.dataset.upstreamCopy)]?.error;
    const feedback = $(".upstream-copy-feedback", button.closest(".upstream-log-box"));
    try {
      await navigator.clipboard.writeText(log);
      feedback.textContent = "日志已复制";
    } catch {
      // Keep raw text selectable when clipboard permission or HTTPS is unavailable.
      const range = document.createRange();
      range.selectNodeContents($("pre", button.closest(".upstream-log-box")));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      feedback.textContent = "无法自动复制，已选中日志，请手动复制。";
    }
  }
}
