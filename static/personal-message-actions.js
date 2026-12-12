import { $, copyText, downloadMarkdown, icon, quoteSourceLabel, toast } from "./ui.js";
import { personalQuotes } from "./chat-quotes.js";
import { AnchoredPopover } from "./anchored-popover.js";

export const selectableMessage = message => message.status === "done" && Number.isInteger(message.id) && !!message.content && !message.pending;

export function messageActions() {
  return `<div class="agent-msg-actions"><button type="button" class="note-delete-btn" data-copy-message aria-label="复制消息" title="复制消息">${icon("copy")}</button><button type="button" class="note-delete-btn" data-select-message aria-label="多选消息" title="多选消息">${icon("select")}</button></div>`;
}

function formatMessages(messages, name) {
  return messages.map(message => {
    let title = message.role === "user" ? "你" : name;
    if (message.reminder) title += ` · 提醒：${message.reminder.title}`;
    const quotes = message.role === "user" ? personalQuotes(message).map(quote => {
      const label = quoteSourceLabel(quote.quote_source, quote.quote_paragraph);
      const source = [quote.title || quote.item_id, label, quote.url].filter(Boolean).join(" · ");
      return (source + "\n" + quote.quote_text).split(/\r?\n/).map(line => "> " + line).join("\n");
    }) : [];
    return [`### ${title}`, ...quotes, message.content].join("\n\n");
  }).join("\n\n---\n\n");
}

export class PersonalMessageActions {
  constructor(assistant) {
    this.assistant = assistant;
    this.selectedMessageIds = new Set();
    this.active = false;
    this.toggle = $("#personalSelectMessages");
    this.bar = $("#personalMessageBar");
    const share = $("[data-share-selected]", this.bar);
    this.share = new AnchoredPopover({trigger:share, panel:$("#personalMessageShare")});
    this.toggle.onclick = () => this.setActive(!this.active);
    $("[data-cancel-selected]", this.bar).onclick = () => this.setActive(false, null, true);
    $("[data-copy-selected]", this.bar).onclick = () => this.copySelection();
    share.onclick = () => {
      if (typeof navigator.share !== "function") this.download();
      else if (this.share.open) this.share.close(true);
      else { this.share.show(); $("[data-system-share]", this.share.panel).focus(); }
    };
    $("[data-system-share]", this.share.panel).onclick = () => this.systemShare();
    $("[data-download-selected]", this.share.panel).onclick = () => this.download();
    assistant.stream.addEventListener("click", event => this.clickMessage(event));
  }
  setActive(active, id = null, focus = false) {
    if (this.active === active && id === null) return;
    this.active = active;
    this.selectedMessageIds.clear();
    if (active && id !== null) this.selectedMessageIds.add(id);
    this.share.close();
    this.assistant.chat.classList.toggle("selecting-messages", active);
    this.toggle.setAttribute("aria-pressed", String(active));
    this.bar.hidden = !active;
    this.assistant.quoteSelectionButton.hidden = active;
    this.assistant.renderQuote();
    this.assistant.renderStatus();
    this.assistant.updateQuoteSelection();
    this.sync();
    this.assistant.resize();
    if (active && id !== null) this.assistant.stream.querySelector(`[data-message-id="${id}"] input`)?.focus({preventScroll:true});
    if (focus) this.toggle.focus({preventScroll:true});
  }
  clickMessage(event) {
    const node = event.target.closest("[data-message-id]");
    if (!node) return;
    const id = Number(node.dataset.messageId);
    const message = this.assistant.snapshot?.messages.find(row => row.id === id);
    if (!message || !selectableMessage(message)) return;
    const target = event.target;
    if (target.closest("[data-copy-message]")) return void this.copyMessage(message, target.closest("button"));
    if (target.closest("[data-select-message]")) return this.setActive(true, id);
    const checkbox = target.matches("[data-select-checkbox]");
    if (!this.active || target.closest("a,button") || !checkbox && !getSelection()?.isCollapsed) return;
    if (this.selectedMessageIds.has(id)) this.selectedMessageIds.delete(id);
    else this.selectedMessageIds.add(id);
    this.updateNode(node);
    this.updateBar();
  }
  updateNode(node) {
    const checkbox = node.querySelector("[data-select-checkbox]");
    if (!checkbox) return;
    const checked = this.selectedMessageIds.has(Number(node.dataset.messageId));
    node.classList.toggle("message-selected", checked);
    checkbox.checked = checked;
  }
  sync() {
    const valid = new Set((this.assistant.snapshot?.messages || []).filter(selectableMessage).map(m => m.id));
    for (const id of this.selectedMessageIds) if (!valid.has(id)) this.selectedMessageIds.delete(id);
    this.toggle.disabled = !valid.size;
    for (const node of this.assistant.stream.querySelectorAll("[data-message-id]")) this.updateNode(node);
    this.updateBar();
  }
  updateBar() {
    const count = this.selectedMessageIds.size;
    $("#personalSelectedCount").textContent = `已选 ${count} 条`;
    for (const button of this.bar.querySelectorAll("[data-copy-selected],[data-share-selected]")) button.disabled = !count;
    if (!count) this.share.close();
  }
  async copyMessage(message, button) {
    if (!await copyText(message.content)) return toast("复制失败，请手动选择消息正文复制");
    button.innerHTML = icon("read");
    clearTimeout(button.copyTimer);
    button.copyTimer = setTimeout(() => { button.innerHTML = icon("copy"); }, 1500);
    toast("已复制");
  }
  formatted() {
    const messages = (this.assistant.snapshot?.messages || []).filter(m => this.selectedMessageIds.has(m.id)).sort((a,b) => a.id - b.id);
    return formatMessages(messages, this.assistant.profile?.name || "个人助手");
  }
  async copySelection() {
    const formatted = this.formatted(), count = this.selectedMessageIds.size;
    if (!formatted) return;
    if (!await copyText(formatted)) return toast("复制失败，请重试");
    if (this.active && formatted === this.formatted()) this.setActive(false, null, true);
    toast(`已复制 ${count} 条消息`);
  }
  async systemShare() {
    const text = this.formatted();
    this.share.close(true);
    if (!text) return;
    try { await navigator.share({title:"个人助手对话", text}); }
    catch (error) { if (error.name !== "AbortError") toast("系统分享失败，请重试或下载 Markdown"); }
  }
  download() {
    const formatted = this.formatted();
    if (!formatted) return;
    this.share.close(true);
    downloadMarkdown(formatted + "\n", "个人助手对话.md");
    toast("已导出 Markdown");
  }
}
