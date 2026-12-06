import { api, escapeHTML as e, errorText } from "./ui.js";
import { confirmAction } from "./confirm-dialog.js";

const base = "/api/personal-assistant/reminders";
export const reminderLabels = {active:"已启用", paused:"已暂停", completed:"已完成", cancelled:"已删除", missed:"已错过", failed:"未完成", done:"已送达", running:"执行中", snoozed:"已顺延"};
export const reminderTime = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Shanghai", dateStyle:"short", timeStyle:"short"});

export function confirmReminderChange(item, action, trigger) {
  if (action !== "delete" && action !== "purge") return true;
  const purge = action === "purge";
  const message = purge ? `彻底删除「${item.title}」及其执行记录？此操作无法撤销。已送达的消息仍可在主对话查看。` :
    `删除「${item.title}」后将结束后续提醒。已送达的消息仍可在主对话查看。`;
  return confirmAction({title:purge ? "彻底删除提醒" : "删除提醒", message, action:purge ? "彻底删除" : "确认删除", trigger});
}

export async function changeReminder(item, action) {
  const remove = action === "delete" || action === "purge";
  const removalAction = ["active","paused"].includes(item.status) ? "delete" : "purge";
  if (remove && action !== removalAction) throw new Error("提醒状态已变化，请刷新后重试。");
  const data = await api(base + "/" + encodeURIComponent(item.id), {method:remove ? "DELETE" : "PATCH",
    body:remove ? {expected_status:item.status} : {action, expected_status:item.status}});
  document.dispatchEvent(new Event("personal-assistant:reminders-changed"));
  return data;
}

export class PersonalReminderSettings {
  constructor() {
    this.card = document.createElement("section");
    this.card.id = "personalReminderSettings";
    this.card.tabIndex = -1;
    this.card.className = "settings-section-card";
    this.card.innerHTML = `<div class="section-card-title"><span>助手定时提醒</span><button class="reader-tool-btn reader-action-btn--meta" type="button" data-action="refresh">刷新</button></div>
      <p class="muted" role="status"></p><div class="section-stack" data-reminder-list></div>`;
    this.list = this.card.querySelector("[data-reminder-list]");
    this.notice = this.card.querySelector("[role=status]");
    this.notice.textContent = "在个人助手主对话中交代提醒或跟进事项。时间均为北京时间。";
    this.card.onclick = event => {
      const button = event.target.closest("button[data-action]");
      if (button?.dataset.action === "refresh") void this.load();
      else if (button) void this.change(button);
    };
    this.revision = 0;
    this.observer = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.poll();
    });
    this.observer.observe(this.card);
    document.addEventListener("visibilitychange", () => this.poll());
  }

  mount(host) {
    host.append(this.card);
  }

  poll() {
    clearInterval(this.timer);
    if (this.visible && !document.hidden && this.card.isConnected) {
      void this.load();
      this.timer = setInterval(() => this.load(), 10000);
    }
  }

  async load() {
    if (this.loading || this.mutating) return;
    const revision = this.revision;
    this.loading = true;
    try {
      const data = await api(base);
      if (revision === this.revision) this.show(data);
    } catch (error) {
      if (revision === this.revision) this.notice.textContent = errorText(error);
    } finally { this.loading = false; }
  }

  row(item) {
    const live = item.status === "active" || item.status === "paused";
    const action = item.status === "active" ? "pause" : "resume";
    const note = item.instruction || item.message_text || "";
    const button = (op, label) => `<button type="button" class="reader-tool-btn reader-action-btn--meta" data-reminder="${e(item.id)}" data-action="${op}">${label}</button>`;
    const local = value => e(reminderTime.format(new Date(value)));
    return `<article class="settings-section-card settings-section-card--compact section-stack">
      <div class="section-card-title"><strong>${e(item.title)}</strong><span class="muted">${item.status === "active" && item.running ? "执行中" : reminderLabels[item.status]}</span></div>
      <p class="muted">${e(item.schedule_text)}${item.schedule.until ? " · 截至 " + e(item.schedule.until) : item.schedule.kind !== "once" ? " · 无固定截止" : ""}${item.event_at ? " · 事项 " + e(item.event_at) : ""}</p>
      ${item.next_run_at ? `<p>下次${item.snooze_until ? "（顺延）" : ""} · ${local(item.next_run_at)}</p>` : ""}
      ${item.last_run_at ? `<p class="muted">上次 · ${local(item.last_run_at)} · ${reminderLabels[item.last_status] || ""}</p>` : ""}
      ${item.last_error ? `<p class="muted">${e(item.last_error)}</p>` : ""}
      <p>${e(note.length > 160 ? note.slice(0,160)+"…" : note)}</p>
      <div class="button-row">${live ? button(action, action === "pause" ? "暂停" : "恢复") + button("delete","删除") : button("purge","彻底删除")}</div></article>`;
  }

  show(data) {
    const items = data.reminders;
    if (!Array.isArray(items)) return;
    this.notice.textContent = "在个人助手主对话中交代提醒或跟进事项。时间均为北京时间。";
    const signature = JSON.stringify([items, data.summary?.history]);
    if (signature === this.signature) return;
    const navigating = this.signature === undefined && document.activeElement === this.card;
    this.signature = signature;
    this.items = items;
    const open = this.list.querySelector("details")?.open;
    const focus = this.list.contains(document.activeElement) ? document.activeElement : null;
    const current = [], history = [];
    for (const item of items) (["active","paused"].includes(item.status) ? current : history).push(this.row(item));
    const total = data.summary?.history ?? history.length;
    const count = total > history.length ? `最近 ${history.length} 条，共 ${total} 条` : total;
    this.list.innerHTML = (current.join("") || '<p class="muted">暂无进行中的提醒</p>') +
      (history.length ? `<details class="settings-section-card settings-section-card--compact settings-disclosure" ${open ? "open" : ""}>
        <summary>已结束的提醒（${e(count)}）</summary><div class="section-stack">${history.join("")}</div></details>` : "");
    if (navigating) this.card.scrollIntoView({block:"start"});
    if (focus) {
      const buttons = [...this.list.querySelectorAll("button")].filter(button => button.dataset.reminder === focus.dataset.reminder && !button.closest("details:not([open])"));
      const next = buttons.find(button => button.dataset.action === focus.dataset.action) || buttons[0] ||
        this.list.querySelector("summary") || this.card.querySelector("button");
      next.focus({preventScroll:true});
    }
  }

  async change(button) {
    if (this.mutating) return;
    const {action, reminder} = button.dataset;
    const item = this.items.find(row => row.id === reminder);
    if (!await confirmReminderChange(item, action, button)) return;
    this.mutating = true;
    this.revision++;
    button.setAttribute("aria-busy","true");
    try {
      this.show(await changeReminder(item, action));
    } catch (error) {
      this.notice.textContent = errorText(error);
    } finally {
      button.removeAttribute("aria-busy");
      this.mutating = false;
    }
  }
}
