import { $, api, busy, errorText, escapeHTML as e, markdown, quoteSourceLabel, toast, updateMarkup } from "./ui.js";
import { sourceDetailsSummary, sourceURL } from "./reader-sources.js?v=0.5.18";
import { runtimeOptions } from "./form-controls.js";
import { changeReminder, confirmReminderChange, reminderLabels, reminderTime } from "./personal-reminder-settings.js";

const base = "/api/personal-assistant/reminders/";
const localTime = value => value && reminderTime.format(new Date(value));
const plain = value => e(value).replace(/\r?\n/g, "<br>");
const mode = item => item.mode === "direct" ? "定稿提醒" : "主动跟进";
const labels = {...reminderLabels, scheduled:"待提醒"};
const action = (key, text) => `<button type="button" class="reader-tool-btn reader-action-btn--meta" data-reminder-action="${key}">${e(text)}</button>`;
const fact = (title, value) => value ? `<dt>${e(title)}</dt><dd>${e(value)}</dd>` : "";
const section = (title, html) => `<section class="section-stack section-stack--compact"><h2 class="reader-section-heading">${e(title)}</h2>${html}</section>`;
const prose = html => `<div class="article-body article-body--compact">${html}</div>`;
const disclosure = (key, label, body, open = false, classes = "") =>
  `<details class="reader-sources ${classes}" data-fold="${e(key)}" ${open ? "open" : ""}>${sourceDetailsSummary(label)}<div class="section-stack">${body}</div></details>`;

function sourceMarkup(source, targets, open) {
  if (!source) return "";
  const quotes = source.quotes || (source.quote ? [source.quote] : []);
  let content = prose(`<blockquote>${plain(source.content)}</blockquote>`);
  for (const [index, quote] of quotes.entries()) {
    const target = targets[index];
    const url = sourceURL(quote.url);
    const title = quote.title || target?.item.title || "所引内容";
    const link = target ? `<button type="button" class="news-card-open reader-source-open" data-quote-open="${index}">${e(title)}</button>` : e(title);
    content += `<div class="section-stack section-stack--compact"><div class="article-meta-top">${e(quoteSourceLabel(quote.quote_source, quote.quote_paragraph))}</div>
      ${prose(`<blockquote>${plain(quote.quote_text)}</blockquote>`)}<div>${link}</div>
      ${url ? `<a class="reader-tool-btn reader-action-btn--meta" href="${e(url)}" target="_blank" rel="noopener noreferrer">查看来源网站原文</a>` : ""}</div>`;
  }
  return disclosure("source", "原始委托", content + `<div class="button-row">${action("source","在个人助手中查看")}</div>`, open);
}

export class ReminderDetail {
  constructor({openQuote, openMessage}) {
    this.openQuote = openQuote;
    this.openMessage = openMessage;
    this.panel = $("#detailPanelReminders");
    this.paper = $("#reminderDetail");
    this.scroll = $("#reminderDetailScroll");
    this.panel.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (button?.hasAttribute("data-quote-open")) {
        const target = (this.data?.targets || [this.data?.target])[Number(button.dataset.quoteOpen)];
        if (target) {
          this.quoteIndex = Number(button.dataset.quoteOpen);
          this.openQuote(target);
        }
      }
      if (button?.dataset.reminderAction) void this.act(button);
    });
  }

  focusQuote() {
    this.paper.querySelector(`[data-quote-open="${this.quoteIndex ?? 0}"]`)?.focus({preventScroll:true});
  }

  suspend() {
    this.request?.abort();
    this.pageRequest?.abort();
    this.request = this.pageRequest = null;
  }

  show(item, at = "", slotStatus = "", {force = false, locate = false} = {}) {
    const same = this.item?.id === item?.id && this.at === at;
    const refresh = !same || this.item?.revision !== item?.revision || this.item?.running !== item?.running || this.slotStatus !== slotStatus;
    this.item = item;
    this.at = at;
    this.slotStatus = slotStatus;
    if (!same) {
      this.suspend();
      this.data = null;
      this.paged = false;
      this.error = "";
      this.pendingLocate = false;
      this.scroll.scrollTop = 0;
      this.render();
    }
    if (!item) return;
    if (locate && this.data) this.locate();
    else if (locate) this.pendingLocate = true;
    if (force || refresh || !this.data && !this.request) void this.load();
  }

  async load() {
    this.suspend();
    const request = this.request = new AbortController();
    const params = this.at ? "?" + new URLSearchParams({at:this.at}) : "";
    try {
      const data = await api(base + encodeURIComponent(this.item.id) + params, {signal:request.signal});
      if (request.signal.aborted) return;
      const boundary = data.runs.at(-1)?.scheduled_for;
      const retain = this.paged && data.more && data.runs.some(run => this.runs.has(run.scheduled_for));
      if (retain) {
        for (const at of this.runs.keys()) if (at >= boundary) this.runs.delete(at);
        data.more = this.data.more;
      } else {
        this.cursor = boundary;
        this.runs = new Map();
        this.paged = false;
      }
      this.data = data;
      for (const run of data.runs) this.runs.set(run.scheduled_for, run);
      if (data.selected_run) this.runs.set(data.selected_run.scheduled_for, data.selected_run);
      this.error = "";
      this.render();
      if (this.pendingLocate) this.locate();
    } catch (error) {
      if (!request.signal.aborted) { this.error = errorText(error); this.render(); }
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  async more() {
    if (!this.data?.more || this.pageRequest) return;
    const request = this.pageRequest = new AbortController();
    try {
      const params = new URLSearchParams({before:this.cursor});
      const page = await api(base + encodeURIComponent(this.item.id) + "?" + params, {signal:request.signal});
      if (request.signal.aborted) return;
      for (const run of page.runs) this.runs.set(run.scheduled_for, run);
      this.cursor = page.runs.at(-1)?.scheduled_for;
      this.data.more = page.more;
      this.paged = true;
      this.render();
    } finally { if (this.pageRequest === request) this.pageRequest = null; }
  }

  locate() {
    this.pendingLocate = false;
    const run = this.paper.querySelector(".reminder-run.is-current");
    if (!run) return;
    run.open = true;
    run.scrollIntoView({block:"nearest"});
    run.querySelector("summary").focus({preventScroll:true});
  }

  async act(button) {
    const key = button.dataset.reminderAction, item = this.data?.reminder || this.item;
    if (!item) return;
    if (key === "reload") return this.load();
    if (key === "more") return busy(button, () => this.more());
    if (key === "source") {
      const src = this.data?.source;
      if (src && !await this.openMessage(src.thread_id, src.id, "user")) toast("原始消息已不可用");
      return;
    }
    if (this.changing || !await confirmReminderChange(item, key, button)) return;
    this.changing = true;
    try { await busy(button, () => changeReminder(item, key)); }
    finally { this.changing = false; }
  }

  render() {
    const item = this.data?.reminder || this.item;
    const active = item?.status === "active", paused = item?.status === "paused";
    $("#reminderStatus").textContent = item ? labels[active && this.item?.running ? "running" : item.status] : "提醒详情";
    updateMarkup($("#reminderActions"), !item ? "" : active || paused ?
      action(active ? "pause" : "resume", active ? (this.at ? "暂停后续提醒" : "暂停") : "恢复") +
        action("delete",this.at ? "删除整条提醒" : "删除") : action("purge","彻底删除"));
    if (!this.data || this.error) {
      const empty = this.error ? `<div class="error-state" role="alert">${e(this.error)} ${action("reload","重新加载")}</div>` :
        `<div class="reader-empty"><h2>${item ? "正在读取提醒…" : "选择一条提醒"}</h2></div>`;
      updateMarkup(this.paper, empty);
      return;
    }
    const folds = new Map([...this.paper.querySelectorAll("[data-fold]")].map(node => [node.dataset.fold, node.open]));
    const focused = document.activeElement;
    const fold = focused?.closest("[data-fold]")?.dataset.fold;
    let restoreFocus;
    if (this.paper.contains(focused)) {
      if (focused.matches("[data-quote-open]")) restoreFocus = `[data-quote-open="${CSS.escape(focused.dataset.quoteOpen)}"]`;
      else if (focused.dataset.reminderAction) restoreFocus = `[data-reminder-action="${CSS.escape(focused.dataset.reminderAction)}"]`;
      else if (focused.matches("a[href]") && fold) restoreFocus = `[data-fold="${CSS.escape(fold)}"] a[href="${CSS.escape(focused.getAttribute("href"))}"]`;
      else if (fold) restoreFocus = `[data-fold="${CSS.escape(fold)}"] > summary`;
    }
    const savedScroll = this.scroll.scrollTop;
    const targeted = this.data.selected_run?.scheduled_for;
    const next = item.next_run_beijing;
    const timing = fact("本次提醒",this.at && this.at + " · " + (labels[this.slotStatus] || "待提醒")) +
      fact(item.snooze_until ? "下次提醒（顺延）" : "下次提醒",next !== this.at ? next : "") +
      fact("事项时间",item.event_at) + fact("截至",item.schedule.until);
    const brief = section(item.mode === "direct" ? "提醒内容" : "跟进指令", prose(`<p>${plain(item.message_text || item.instruction)}</p>`)) +
      (item.state_note ? section("最新进展", prose(`<p>${plain(item.state_note)}</p>`)) : "");
    const runs = [...this.runs.values()].sort((a,b) => b.scheduled_for.localeCompare(a.scheduled_for));
    const records = runs.map((run,index) => {
      const label = localTime(run.scheduled_for) + " · " + (run.retry_at ? "等待重试" : labels[run.status]);
      const selected = run.scheduled_for === targeted;
      const open = folds.get(run.scheduled_for) ?? (selected || !this.at && index === 0 && item.mode === "agent");
      const runtime = runtimeOptions.find(option => option.value === run.runtime)?.label || run.runtime;
      const receipt = [run.delivered_at && "实际送达 " + localTime(run.delivered_at), runtime,
        run.retry_at && "下次重试 " + localTime(run.retry_at)].filter(Boolean).join(" · ");
      const body = run.content && (item.mode === "agent" || selected || run.content !== item.message_text) ?
        prose(item.mode === "agent" ? markdown(run.content) : `<p>${plain(run.content)}</p>`) : "";
      const detail = receipt || (run.status === "running" ? "正在执行…" : "此记录没有送达正文");
      return disclosure(run.scheduled_for,label,body + `<p class="muted">${e(detail)}</p>`,open,
        "reminder-run" + (selected ? " is-current" : ""));
    }).join("");
    const history = records ? section(item.mode === "agent" ? "执行与汇报" : "送达记录",
      records + (this.data.more ? `<div class="button-row">${action("more","加载更早的记录")}</div>` : "")) : "";
    const content = targeted && item.mode === "agent" ? history +
      disclosure("current",item.state_note ? "当前指令与最新进展" : "当前跟进指令",brief,folds.get("current")) : brief + history;
    const html = `<header class="article-header"><div class="article-meta-top">${e(mode(item))} · ${e(item.schedule_text)}</div>
      <h1 class="article-title">${e(item.title)}</h1><dl class="reminder-facts">${timing}</dl>
      ${item.last_error ? `<p class="muted">${e(item.last_error)}</p>` : ""}</header><div class="section-stack">${content}
      ${sourceMarkup(this.data.source,this.data.targets || [this.data.target],folds.get("source"))}</div>`;
    if (updateMarkup(this.paper, html)) {
      this.scroll.scrollTop = savedScroll;
      if (restoreFocus) this.paper.querySelector(restoreFocus)?.focus({preventScroll:true});
    }
  }
}
