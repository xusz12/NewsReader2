import { $, api, escapeHTML as e, errorText } from "./ui.js";

const pageSize = 10;
const categories = new Set(["新增功能", "体验优化", "问题修复"]);

export function releaseContent(note) {
  const lines = note.body ? note.body.split(/\r?\n/) : note.lines || note.items || [];
  const groups = [{title:"", entries:[]}];
  for (const raw of lines) {
    const line = raw.trim();
    if (categories.has(line)) groups.push({title:line, entries:[]});
    else if (line) groups.at(-1).entries.push(line.replace(/^[-*•]\s+/, ""));
  }
  return groups.filter(group => group.entries.length).map(({title, entries}) =>
    `<div class="section-stack section-stack--compact">${title ? `<h5 class="accordion-subheading">${e(title)}</h5>` : ""}
      <ul class="accordion-list">${entries.map(entry => `<li>${e(entry)}</li>`).join("")}</ul></div>`).join("");
}

export class ReleaseNotes {
  constructor(accordion) {
    this.accordion = accordion;
    this.page = 0;
  }
  mount(host) {
    host.innerHTML = this.accordion.html("release", [{id:"history", question:"版本记录"}], {
      renderContent: () => `<nav class="button-row" aria-label="版本记录分页" hidden>
        <button type="button" class="reader-tool-btn reader-action-btn--meta" data-previous>上一页</button>
        <span class="muted" data-page role="status"></span>
        <button type="button" class="reader-tool-btn reader-action-btn--meta" data-next>下一页</button></nav>
        <p class="muted" data-feedback role="status" hidden></p>
        <div class="button-row" data-retry-row hidden><button type="button" class="reader-tool-btn reader-action-btn--meta" data-retry>重新读取</button></div>
        <div class="release-versions" hidden></div>`,
    });
    this.pager = $("nav", host);
    this.previous = $("[data-previous]", host);
    this.next = $("[data-next]", host);
    this.counter = $("[data-page]", host);
    this.feedback = $("[data-feedback]", host);
    this.retryRow = $("[data-retry-row]", host);
    this.list = $(".release-versions", host);
    const trigger = $("#release-history", host);
    trigger.onclick = () => { if (trigger.getAttribute("aria-expanded") === "false") void this.load(); };
    this.previous.onclick = () => this.turnPage(-1);
    this.next.onclick = () => this.turnPage(1);
    $("[data-retry]", host).onclick = () => { trigger.focus({preventScroll:true}); void this.load(); };
    this.render();
    if (trigger.getAttribute("aria-expanded") === "true" && !this.error) void this.load();
  }
  async load() {
    if (this.items || this.loading) return;
    this.loading = true;
    this.error = "";
    this.render();
    try {
      const {items} = await api("/api/release-notes");
      if (!Array.isArray(items)) throw new Error("无法读取版本记录");
      this.items = items;
    } catch (error) {
      this.error = errorText(error);
    } finally {
      this.loading = false;
      this.render();
    }
  }
  turnPage(step) {
    this.page += step;
    this.render();
    if (step > 0 && this.next.disabled) this.previous.focus();
    if (step < 0 && this.previous.disabled) this.next.focus();
  }
  render() {
    const count = this.items?.length || 0;
    const pages = Math.ceil(count / pageSize);
    this.pager.hidden = pages < 2;
    this.previous.disabled = this.page === 0;
    this.next.disabled = this.page + 1 >= pages;
    this.counter.textContent = pages ? `第 ${this.page + 1} / ${pages} 页` : "";
    this.feedback.hidden = count > 0;
    this.feedback.textContent = this.error || (this.loading ? "正在读取版本记录…" : this.items && !count ? "暂无版本记录" : "");
    this.retryRow.hidden = !this.error;
    this.list.hidden = !count;
    if (!count) return;
    const start = this.page * pageSize;
    const rows = this.items.slice(start, start + pageSize).map((note, index) =>
      ({id:start + index, question:note.version || note.title, note}));
    this.list.innerHTML = this.accordion.html("release-version", rows, {
      headingLevel:4, renderContent:row => releaseContent(row.note),
    });
  }
}
