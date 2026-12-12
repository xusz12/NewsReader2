import { $, api, escapeHTML as e, errorText, renderDisclosureChevron, singlePane, updateMarkup } from "./ui.js";
import { Calendar, localDate } from "./date-picker.js?v=feature-pickers-1";
import { reminderLabels, reminderTime } from "./personal-reminder-settings.js";
import { ReminderDetail } from "./reminder-detail.js";

const endpoint = "/api/personal-assistant/reminders/calendar";
const dayFormat = new Intl.DateTimeFormat("zh-CN", {year:"numeric", month:"long", day:"numeric", weekday:"short"});
const dateLabel = day => dayFormat.format(localDate(day));
const ended = item => item.status !== "active" && item.status !== "paused";
const planned = item => item.pending_scheduled_for ? reminderTime.format(new Date(item.pending_scheduled_for)) : item.next_run_beijing;
const lastTime = item => item.last_scheduled_for ? "上次 · " + reminderTime.format(new Date(item.last_scheduled_for)) : "";

function card(item, time, status, at = "") {
  const meta = [item.mode === "agent" ? "主动跟进" : "定稿提醒", reminderLabels[status]].filter(Boolean);
  const body = item.mode === "direct" ? item.message_text : item.instruction;
  return `<button type="button" class="news-card" data-reminder-id="${e(item.id)}" data-at="${e(at)}" data-status="${e(status)}" aria-pressed="false">
    <span class="news-card-meta"><span class="meta-source-box">${e(meta.join(" · "))}</span><span class="card-time">${e(time)}</span></span>
    <strong class="news-card-title">${e(item.title)}</strong><span class="news-card-snippet">${e(body)}</span></button>`;
}

const historyCard = item => card(item, lastTime(item), item.status);

export class ReminderCalendar {
  constructor({enterReader, exitReader, onViewChange, openArticle, closeArticle, openReport, openMessage, openIdea}) {
    Object.assign(this, {enterReader, exitReader, onViewChange, openArticle, closeArticle});
    this.olderItems = new Map();
    this.detail = new ReminderDetail({openMessage, openQuote:target => {
      if (target.kind === "idea") return openIdea(target.item);
      if (target.kind === "message") return openMessage(target.item.thread_id, target.item.id, target.item.role);
      if (target.kind === "report") return openReport(target.item);
      this.sourceScroll = this.detail.scroll.scrollTop;
      this.reading = true;
      this.onViewChange();
      this.openArticle(target.item);
    }});
    this.panel = $("#reminderCalendar");
    this.list = $("#reminderAgenda");
    this.historyGroup = $("#reminderHistoryGroup");
    this.history = $("#reminderHistory");
    this.historyToggle = $("#toggleReminderHistory");
    $(".feed-date-title", this.historyToggle).insertAdjacentHTML("afterbegin", renderDisclosureChevron("feed-group-chevron", "right"));
    this.historyToggle.onclick = () => {
      this.setHistoryOpen(this.history.hidden);
      this.renderList();
    };
    this.older = $("#olderCalendarReminders");
    this.error = $("#reminderCalendarError");
    this.all = $("#clearReminderDate");
    this.more = $("#moreCalendarReminders");
    this.all.onclick = () => {
      this.calendar.selection = "";
      this.calendar.render();
      this.renderList();
      this.calendar.focus();
    };
    this.more.onclick = () => this.loadMore();
    $("#refreshReminderCalendar").onclick = () => this.load(true);
    $("#reminderScrollArea").addEventListener("click", event => {
      const button = event.target.closest("[data-reminder-id]");
      if (button) this.select(button, true);
    });
    document.addEventListener("personal-assistant:reminders-changed", () => this.load());
    document.addEventListener("visibilitychange", () => this.load());
    window.addEventListener("focus", () => this.load());
  }

  open(reset = true) {
    if (reset) {
      this.suspend();
      this.data = null;
      this.historyVersion = null;
      this.setHistoryOpen(false);
      this.detail.show(null);
      this.reading = false;
      this.panel.parentElement.hidden = true;
      if (this.calendar) this.calendar.selection = "";
      $("#reminderScrollArea").scrollTop = 0;
      this.renderList();
    }
    this.active = true;
    return this.load(!reset);
  }

  suspend() {
    this.active = false;
    this.request?.abort();
    this.pageRequest?.abort();
    this.detail.suspend();
    clearTimeout(this.timer);
  }

  async load(forceDetail = false) {
    if (!this.active || document.hidden) return;
    clearTimeout(this.timer);
    this.request?.abort();
    const request = this.request = new AbortController();
    const firstLoad = !this.data;
    const params = new URLSearchParams();
    if (!firstLoad) params.set("month", this.calendar.month);
    if (this.calendar?.selection) params.set("day", this.calendar.selection);
    this.error.hidden = true;
    this.list.setAttribute("aria-busy", "true");
    try {
      const data = await api(firstLoad ? endpoint : endpoint + "?" + params, {signal:request.signal});
      if (request.signal.aborted) return;
      const history = data.reminders.filter(ended);
      const version = JSON.stringify([data.summary.history, history.map(item => [item.id, item.updated_at])]);
      if (version !== this.historyVersion) {
        this.pageRequest?.abort();
        this.older.replaceChildren();
        this.olderItems.clear();
        this.historyCursor = null;
        this.historyComplete = false;
      }
      this.historyVersion = version;
      this.data = data;
      this.byId = new Map([...Object.values(data.historical), ...data.reminders].map(item => [item.id, item]));
      const previousDay = this.today;
      this.today = data.today;
      if (!this.calendar) {
        this.calendar = new Calendar({panel:this.panel, getToday:() => this.today, showToday:true,
          getMax:() => "9999-12-31", onSelect:() => this.renderList(), onMonthChange:() => this.load()});
      } else if (firstLoad) {
        this.calendar.cursor = this.today;
        this.calendar.sync();
      } else if (previousDay !== this.today) this.calendar.render();
      this.panel.parentElement.hidden = false;
      const counts = Object.fromEntries(Object.entries(data.dates).map(([day, entries]) => [day,
        Object.values(entries).reduce((total, times) => total + Object.keys(times).length, 0)]));
      this.calendar.setDayCounts(counts);
      this.renderList(forceDetail);
      const midnight = Date.parse(this.today + "T00:00:00+08:00") + 86400000;
      const next = Math.min(midnight, ...data.reminders.filter(item => item.next_run_at).map(item => Date.parse(item.next_run_at)));
      this.timer = setTimeout(() => this.load(), Math.max(15000, next - Date.parse(data.now) + 1000));
    } catch (error) {
      if (!request.signal.aborted) {
        this.showError(error);
        this.renderList();
      }
    } finally {
      if (request === this.request) this.list.removeAttribute("aria-busy");
    }
  }

  showError(error) {
    this.error.textContent = errorText(error);
    this.error.hidden = false;
  }

  setHistoryOpen(open) {
    this.history.hidden = !open;
    this.historyToggle.setAttribute("aria-expanded", String(open));
  }

  async loadMore() {
    if (!this.active || this.more.disabled) return;
    const last = this.historyCursor || this.data.reminders.at(-1);
    const params = new URLSearchParams({before_time:last.updated_at, before_id:last.id});
    const request = this.pageRequest = new AbortController();
    this.more.disabled = true;
    try {
      const data = await api(endpoint + "?" + params, {signal:request.signal});
      if (request.signal.aborted) return;
      this.older.insertAdjacentHTML("beforeend", data.reminders.map(historyCard).join(""));
      for (const item of data.reminders) this.olderItems.set(item.id, item);
      this.historyCursor = data.reminders.at(-1);
      this.historyComplete = !data.more;
      this.error.hidden = true;
      this.renderList();
      if (this.more.hidden && document.activeElement === this.more) this.historyToggle.focus({preventScroll:true});
    } catch (error) {
      if (!request.signal.aborted) this.showError(error);
    } finally {
      this.more.disabled = false;
    }
  }

  returnFromArticle() {
    if (!this.reading) return false;
    this.reading = false;
    this.closeArticle();
    this.onViewChange();
    this.enterReader();
    this.detail.scroll.scrollTop = this.sourceScroll;
    this.detail.focusQuote();
    return true;
  }

  select(button, navigate = false, force = false) {
    const id = button?.dataset.reminderId, at = button?.dataset.at || "";
    const item = this.byId?.get(id) || this.olderItems.get(id);
    if (this.reading && (navigate || this.detail.item?.id !== id || this.detail.at !== at)) this.returnFromArticle();
    for (const active of $("#reminderScrollArea").querySelectorAll(".news-card.is-active")) {
      if (active !== button) { active.classList.remove("is-active"); active.setAttribute("aria-pressed", "false"); }
    }
    if (button) { button.classList.add("is-active"); button.setAttribute("aria-pressed", "true"); }
    if (navigate) {
      this.enterReader();
      if (singlePane.matches) this.detail.paper.focus({preventScroll:true});
    }
    if (!item && this.detail.item && singlePane.matches) this.exitReader();
    this.detail.show(item, at, button?.dataset.status, {force, locate:navigate && !!at});
  }

  reconcile(force = false) {
    const containers = [this.list];
    if (!this.historyGroup.hidden && !this.history.hidden) containers.push(this.history);
    const buttons = containers.flatMap(container => [...container.querySelectorAll("[data-reminder-id]")]);
    const current = buttons.filter(button => button.dataset.reminderId === this.detail.item?.id);
    this.select(current.find(button => button.dataset.at === this.detail.at) || current[0] ||
      (!singlePane.matches ? buttons[0] : null), false, force);
  }

  renderList(force = false) {
    const day = this.calendar?.selection;
    $("#reminderListTitle").textContent = day ? dateLabel(day) : "全部提醒";
    this.all.hidden = !day;
    this.more.hidden = true;
    this.historyGroup.hidden = !!day || !this.data?.summary.history;
    this.older.hidden = !this.older.childElementCount;
    const count = $("#reminderListCount");
    count.textContent = "";
    if (!this.data || (day && this.data.month !== this.calendar.month && !(day in this.data.dates))) {
      updateMarkup(this.list, this.error.hidden ? '<p class="list-message" role="status">正在读取提醒…</p>' : "");
      return;
    }
    if (day) {
      const slots = Object.entries(this.data.dates[day] || {}).flatMap(([id, times]) =>
        Object.entries(times).map(([time, status]) => ({id, time, status})));
      slots.sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
      count.textContent = slots.length + " 次";
      updateMarkup(this.list, slots.map(slot => card(this.byId.get(slot.id), slot.time, slot.status, day + " " + slot.time)).join("") ||
        '<p class="list-message">当天没有提醒</p>');
      this.reconcile(force);
      return;
    }
    const {summary, reminders} = this.data;
    count.textContent = `已启用 ${summary.active} 条`;
    $("#reminderHistoryCount").textContent = `${summary.history} 条`;
    if (!this.history.hidden && summary.history) {
      const history = reminders.filter(ended);
      updateMarkup($("#recentCalendarReminders"), history.map(historyCard).join(""));
      this.more.hidden = this.historyComplete || history.length + this.olderItems.size >= summary.history;
    }
    let previous = "";
    const rows = reminders.filter(item => !ended(item)).map(item => {
      const next = planned(item);
      const group = item.status === "paused" ? "已暂停" : next ? dateLabel(next.slice(0, 10)) : "待排期";
      const pausedCount = item.status === "paused" ? `<span class="feed-date-count">${summary.paused} 条</span>` : "";
      const heading = group === previous ? "" : `<div class="feed-date-heading"><h3 class="feed-date-title">${e(group)}</h3>${pausedCount}</div>`;
      previous = group;
      const time = next ? next.slice(11) : lastTime(item);
      const status = item.status === "active" ? (item.running ? "running" : item.snooze_until ? "snoozed" : "scheduled") : item.status;
      return heading + card(item, time, status);
    });
    updateMarkup(this.list, reminders.length ? rows.join("") : '<p class="list-message">暂无提醒</p>');
    this.reconcile(force);
  }
}
