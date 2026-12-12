import { messageSelection, personalQuotes, quoteToolbar } from "./chat-quotes.js";
import { messageActions, PersonalMessageActions, selectableMessage } from "./personal-message-actions.js";
import { $, api, toast, updateMarkup, escapeHTML as e, errorText, icon, markdown, quoteSourceLabel, mobileViewport, requestId, resizeAgentInput } from "./ui.js";
import { keyboard, displayKey } from "./keyboard-shortcuts.js";
import { replyIsVisible } from "./agent-notifications.js?v=browser-push-1";
import { PersonalAssistantSettings } from "./personal-assistant-settings.js";

const base = "/api/personal-assistant", active = job => job && ["queued", "running"].includes(job.status);
const draftKey = "nr_personal_assistant_draft";
const phaseLabels = {
  compacting:"正在整理上下文", searching:"正在搜索网页…", fetching:"正在抓取来源网页…",
  tool:"正在查阅新闻库与记忆…", writing:"正在回复…",
};

export class PersonalAssistant {
  constructor({onLayoutChange, selects}) {
    this.onLayoutChange = onLayoutChange;
    this.sequence = 0;
    this.noticeRevision = 0;
    this.followLatest = true;
    let draft;
    try { draft = JSON.parse(sessionStorage.getItem(draftKey)); } catch {}
    this.quotes = personalQuotes(draft);
    this.pendingRequest = draft?.pendingRequest || null;
    if (this.pendingRequest) {
      try {
        const previous = JSON.parse(this.pendingRequest.key);
        if ("quote" in previous) this.pendingRequest.key = JSON.stringify({text:previous.text, quotes:personalQuotes(previous)});
      } catch { this.pendingRequest = null; }
    }
    this.root = $(".app-root");
    this.panel = $("#personalAssistantPanel"); this.trigger = $("#personalAssistantBtn");
    this.panel.innerHTML = `<div class="personal-assistant-view" id="personalAssistantChat"><div class="agent-header"><div class="agent-title-info"><div class="agent-title-line"><strong id="personalAssistantName">个人助手</strong><span class="agent-runtime-badge" id="personalAssistantRuntime"></span></div><span class="agent-caption" id="personalAssistantCaption">独立讨论 · 长期记忆 · NR 全库</span></div><button type="button" class="agent-btn" id="personalSelectMessages" aria-label="多选消息" title="多选消息" aria-pressed="false" disabled>${icon("select")}</button><button type="button" class="agent-btn" id="personalAssistantSettingsBtn" aria-label="个人助手设置" title="个人助手设置" aria-controls="personalAssistantPreferences">${icon("settings")}</button></div>
      <div class="agent-context" id="personalAssistantHistory" hidden><button type="button" class="reader-tool-btn" data-personal-main>返回主对话</button></div>
      <div class="agent-body agent-message-area"><div class="agent-chat-stream" id="personalAssistantMessages" role="log" aria-label="个人助手讨论" aria-live="off" tabindex="0"></div>
        <button type="button" class="agent-btn agent-jump-latest" id="personalAssistantJump" aria-controls="personalAssistantMessages" aria-label="回到底部" title="回到底部" hidden>${icon("arrowDown")}</button></div>
      <div class="agent-context"><div class="button-row"><p id="personalAssistantStatus" role="status" aria-live="polite"></p>
        <button type="button" class="reader-tool-btn reader-action-btn--meta" id="personalAssistantQuoteSelection" disabled>引用并追问</button></div>
        <button type="button" class="reader-tool-btn" id="personalAssistantReload" hidden>重新读取</button><button type="button" class="reader-tool-btn" id="personalAssistantRetry" hidden>重试本轮</button></div>
      <div class="agent-context chat-draft-quotes" id="personalAssistantQuote" hidden></div>
      <div class="agent-input-row button-row" id="personalMessageBar" hidden><span id="personalSelectedCount" role="status">已选 0 条</span><button class="reader-tool-btn" type="button" data-copy-selected>${icon("copy")}复制</button><button class="reader-tool-btn" type="button" data-share-selected>${icon("share")}分享</button><button type="button" class="reader-tool-btn" data-cancel-selected>取消</button></div>
      <div class="anchored-popover anchored-popover--actions" id="personalMessageShare" role="dialog" aria-label="分享选中消息" hidden><button type="button" class="btn-secondary" data-system-share>系统分享</button><button type="button" class="btn-secondary" data-download-selected>下载 Markdown</button></div>
      <div class="agent-input-row"><textarea class="agent-input agent-input--auto" rows="1" enterkeyhint="enter" id="personalAssistantInput" aria-label="与个人助手对话" aria-describedby="personalAssistantInputHint" placeholder="聊聊新闻，或继续之前的想法…" maxlength="20000"></textarea><span class="sr-only" id="personalAssistantInputHint">电脑按 Enter 发送，Shift Enter 换行；手机按发送按钮或 Ctrl / Command Enter 发送。</span><button type="button" class="agent-send-btn" id="personalAssistantSend" aria-label="发送消息">${icon("send")}</button></div></div>
      <div class="personal-assistant-view settings-detail" id="personalAssistantPreferences" hidden></div>`;
    this.chat = $("#personalAssistantChat");
    this.preferences = $("#personalAssistantPreferences");
    this.settings = new PersonalAssistantSettings(selects);
    $("#personalAssistantSettingsBtn").onclick = () => this.openSettings();
    this.input = $("#personalAssistantInput");
    this.stream = $("#personalAssistantMessages");
    this.quoteSelectionButton = $("#personalAssistantQuoteSelection");
    document.addEventListener("selectionchange", () => this.updateQuoteSelection());
    this.actions = new PersonalMessageActions(this);
    this.quoteSelectionButton.onmousedown = event => event.preventDefault();
    this.quoteSelectionButton.onblur = () => this.updateQuoteSelection();
    this.quoteSelectionButton.onclick = () => {
      if (!this.selectedQuote || !this.attachQuote(this.selectedQuote)) return;
      getSelection()?.removeAllRanges();
      this.selectedQuote = null;
      this.quoteSelectionButton.disabled = true;
    };
    this.jump = $("#personalAssistantJump");
    this.input.value = draft?.text || "";
    this.renderQuote();
    this.trigger.onclick = () => this.toggle();
    this.jump.onclick = () => this.jumpToLatest();
    this.stream.addEventListener("scroll", () => {
      if (!this.chatVisible) return;
      this.followLatest = this.atBottom();
      this.scheduleMessageView();
    }, {passive:true});
    new ResizeObserver(() => {
      if (this.chatVisible && this.followLatest) this.stream.scrollTop = this.stream.scrollHeight;
      this.scheduleMessageView();
    }).observe(this.stream);
    this.lastMessageObserver = new IntersectionObserver(() => this.scheduleMessageView(), {root:this.stream, threshold:[0,1]});
    $("#personalAssistantRetry").onclick = () => this.send(this.snapshot?.job?.id);
    $("#personalAssistantReload").onclick = () => this.replyTarget ? this.load() : this.refresh();
    $("#personalAssistantSend").onclick = () => this.stopAction ? this.stop() : this.send();
    this.input.oninput = () => {this.saveDraft(); this.resize(); this.renderStatus();};
    this.input.oncompositionend = () => this.resize();
    this.input.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 &&
          (event.ctrlKey || event.metaKey || (!mobileViewport.matches && !event.shiftKey))) {
        event.preventDefault(); void this.send();
      }
    };
    this.panel.addEventListener("click", event => {
      const retry = event.target.closest("[data-retry-chat]");
      if (retry) void this.send(retry.dataset.retryChat);
      if (event.target.closest("[data-personal-older]")) void this.loadOlder();
      if (event.target.closest("[data-personal-main]")) void this.show();
      const remove = event.target.closest("[data-personal-remove-quote]");
      if (remove || event.target.closest("#personalAssistantQuote [data-clear-quotes]")) {
        this.quotes = remove ? this.quotes.filter((_, i) => i !== Number(remove.dataset.personalRemoveQuote)) : [];
        this.saveDraft(); this.renderQuote(); this.resize();
        const next = Math.min(Number(remove?.dataset.personalRemoveQuote),this.quotes.length-1);
        ($(`[data-personal-remove-quote="${next}"]`) || this.input).focus({preventScroll:true});
      }
    });
    document.addEventListener("personal-assistant:profile", event => {this.profile=event.detail;this.renderIdentity();this.renderStatus();if(!this.snapshot?.messages.length)this.renderMessages();});
    this.renderIdentity();
    document.addEventListener("shortcuts:changed", () => this.renderIdentity());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clearTimeout(this.timer);
      else if (this.open && !this.replyTarget) void this.refresh();
    });
    mobileViewport.addEventListener("change", () => { if (this.open) this.syncWorkspace(); });
    window.addEventListener("resize", () => this.resize());
    window.visualViewport?.addEventListener("resize", () => this.resize());
    window.visualViewport?.addEventListener("scroll", () => this.resize());
    new ResizeObserver(() => this.resize()).observe(this.panel);
    const slot = this.panel.parentElement;
    slot.addEventListener("transitionend", event => {
      if (event.target === slot && event.propertyName === "width") this.scheduleMessageView();
    });
  }
  get stopAction() {
    if (this.snapshot?.queued_chat) return "取消排队消息";
    if (active(this.snapshot?.job) && this.snapshot.job.kind !== "reminder") return "停止回复";
    return "";
  }
  get open() { return this.trigger.getAttribute("aria-expanded") === "true"; }
  get chatVisible() { return this.open && this.preferences.hidden; }
  openSettings(tab = "general") {
    this.actions.setActive(false);
    this.openDrawer();
    if (this.preferences.hidden) {
      this.chatScroll = this.stream.scrollTop;
      this.followLatest = this.atBottom();
      const top = this.stream.getBoundingClientRect().top;
      this.chatAnchor = !this.followLatest && [...this.stream.children].find(node => node.getBoundingClientRect().bottom > top);
      this.chatOffset = this.chatAnchor ? this.chatAnchor.getBoundingClientRect().top - top : 0;
    }
    clearTimeout(this.timer);
    this.chat.inert = true;
    this.preferences.hidden = false;
    this.updateQuoteSelection();
    this.panel.setAttribute("aria-labelledby", "personalAssistantSettingsTitle");
    if (!this.settings.host) this.settings.mount(this.preferences, () => this.backToChat());
    this.settings.selectTab(tab);
    this.renderReplyBadge();
  }
  displayChat() {
    if (this.preferences.hidden) return;
    this.preferences.hidden = true;
    this.chat.inert = false;
    this.panel.setAttribute("aria-labelledby", "personalAssistantName");
    this.resize();
    this.stream.scrollTop = this.followLatest ? this.stream.scrollHeight : this.chatScroll;
    if (!this.followLatest && this.chatAnchor?.isConnected) {
      this.stream.scrollTop += this.chatAnchor.getBoundingClientRect().top - this.stream.getBoundingClientRect().top - this.chatOffset;
    }
    this.chatAnchor = null;
    this.renderReplyBadge();
    this.scheduleMessageView();
    document.dispatchEvent(new Event("personal-assistant:rendered"));
  }
  backToChat() {
    this.displayChat();
    $("#personalAssistantSettingsBtn").focus({preventScroll:true});
    if (!this.replyTarget) void this.refresh();
  }
  toggle() {
    if (this.open) this.close(true);
    else void this.show();
  }
  syncWorkspace() {
    const fullscreen = this.open && mobileViewport.matches;
    this.root.classList.toggle("assistant-open", this.open);
    this.root.classList.toggle("assistant-fullscreen", fullscreen);
    $("#feedView").inert = fullscreen;
    $("#mobileBottomNav").inert = fullscreen;
    this.onLayoutChange();
  }
  openDrawer() {
    document.dispatchEvent(new CustomEvent("topbar:popover-open", {detail:this.panel.id}));
    if (this.open) return;
    this.panel.inert = false;
    this.trigger.setAttribute("aria-expanded", "true");
    this.renderReplyBadge();
    this.syncWorkspace();
    this.resize();
  }
  close(focus = false) {
    if (!this.open) return;
    this.actions.setActive(false);
    this.trigger.setAttribute("aria-expanded", "false");
    if (focus || this.panel.contains(document.activeElement)) this.trigger.focus({preventScroll:true});
    this.panel.inert = true;
    this.updateQuoteSelection();
    this.jump.hidden = true;
    this.renderReplyBadge();
    clearTimeout(this.timer);
    ++this.sequence;
    this.loading = false;
    this.syncWorkspace();
  }
  resize() {
    if (!this.open) return;
    const viewport = window.visualViewport;
    if (mobileViewport.matches && viewport) {
      for (const [key, value] of Object.entries({top:viewport.offsetTop, height:viewport.height, left:viewport.offsetLeft, width:viewport.width})) {
        const name = "--assistant-" + key, pixels = value + "px";
        if (this.root.style.getPropertyValue(name) !== pixels) this.root.style.setProperty(name, pixels);
      }
    }
    if (!this.chatVisible) return;
    const row = this.input.parentElement, style = getComputedStyle(row);
    const inputStyle = getComputedStyle(this.input);
    const line = parseFloat(inputStyle.lineHeight);
    const extra = ["paddingTop","paddingBottom","borderTopWidth","borderBottomWidth"]
      .reduce((n,k)=>n+parseFloat(inputStyle[k]),0);
    const quotes = $("#personalAssistantQuote");
    const fixed = [...this.chat.children].filter(node => node !== row && node !== this.stream.parentElement && node !== quotes)
      .reduce((sum, node) => sum + node.offsetHeight, 0);
    const free = this.chat.clientHeight - fixed - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.borderTopWidth);
    const minimum = line * 2 + extra;
    if (!quotes.hidden) quotes.style.maxHeight = `min(160px, 24dvh, ${Math.max(line,free-minimum)}px)`;
    const room = free - quotes.offsetHeight;
    const available = Math.min(room,Math.max(minimum,room-line));
    resizeAgentInput(this.input, 5, available);
  }
  saveDraft() {
    try {
      if (!this.input.value && !this.quotes.length && !this.pendingRequest) sessionStorage.removeItem(draftKey);
      else sessionStorage.setItem(draftKey, JSON.stringify({text:this.input.value, quotes:this.quotes, pendingRequest:this.pendingRequest}));
    } catch {}
  }
  quoteCard(quote, index) {
    const title = /^https?:\/\//i.test(quote.url)
      ? `<a href="${e(quote.url)}" target="_blank" rel="noopener noreferrer">${e(quote.title || quote.item_id)}</a>`
      : e(quote.title || quote.item_id);
    const label = quoteSourceLabel(quote.quote_source, quote.quote_paragraph);
    return `<blockquote class="thought-quote${index !== undefined ? " draft-quote" : ""}"><div><strong>${title} · ${e(label)}</strong><p>${e(quote.quote_text)}</p></div>${index !== undefined ? `<button class="note-delete-btn" type="button" data-personal-remove-quote="${index}" aria-label="移除引文，第 ${index+1} 段" title="移除引文">×</button>` : ""}</blockquote>`;
  }
  updateQuoteSelection() {
    if (this.chatVisible && !this.actions.active && document.activeElement === this.quoteSelectionButton && this.selectedQuote && getSelection()?.isCollapsed) return;
    const selection = this.chatVisible && !this.actions.active && messageSelection(this.stream,
      "data-personal-quote-source", ".thought-quote, .agent-msg-actions");
    this.selectedQuote = selection ? {item_id:"message:" + selection.message_id, title:"个人助手对话", url:"",
      quote_text:selection.text, quote_source:selection.source, quote_paragraph:null} : null;
    this.quoteSelectionButton.disabled = !this.selectedQuote;
  }
  renderQuote() {
    const host = $("#personalAssistantQuote");
    host.hidden = !this.quotes.length || !!this.replyTarget || this.actions.active;
    updateMarkup(host, quoteToolbar(this.quotes.length) + this.quotes.map((quote, i) => this.quoteCard(quote, i)).join(""));
  }
  attachQuote(quote) {
    if (this.quotes.some(q => q.item_id === quote.item_id && q.quote_source === quote.quote_source &&
        (q.quote_paragraph ?? null) === (quote.quote_paragraph ?? null) && q.quote_text === quote.quote_text)) return toast("已引用此段");
    if (this.quotes.length >= 10) return toast("每轮最多可附 10 条引文");
    this.actions.setActive(false);
    this.quotes = [...this.quotes, quote];
    this.saveDraft();
    return this.show();
  }
  async show() {
    const fromHistory = !!this.replyTarget;
    if (fromHistory) { this.actions.setActive(false); this.snapshot = null; }
    this.replyTarget = null;
    this.openDrawer(); this.displayChat();
    this.renderQuote(); this.renderStatus(); this.resize();
    if (!mobileViewport.matches) this.input.focus({preventScroll:true});
    else this.stream.focus({preventScroll:true});
    if (fromHistory) await this.load(true);
    else await this.refresh();
  }
  async load(toBottom = false) {
    const seq = ++this.sequence, target = this.replyTarget;
    clearTimeout(this.timer);
    const route = target ? encodeURIComponent(target.threadId) + (target.messageId ? "?message=" + encodeURIComponent(target.messageId) : "") : "main";
    this.loading = true; this.notice = "正在读取个人助手…"; this.renderStatus();
    try {
      const [{profile}, data] = await Promise.all([api(base+"/profile"), api(base+"/threads/"+route)]);
      if (seq !== this.sequence) return;
      this.profile = profile;
      this.notice = ""; this.loadFailed = false;
      this.applySnapshot(data, {toBottom}); this.resize();
    } catch (error) { if (seq === this.sequence) {this.notice=errorText(error);this.loadFailed=true;} }
    finally { if (seq === this.sequence) {this.loading=false;this.renderStatus();this.schedule();} }
  }
  renderIdentity() {
    $("#personalAssistantName").textContent = this.profile?.name || "个人助手";
    const job = this.snapshot?.job;
    let runtime = this.profile?.runtime;
    if (!this.replyTarget && active(job) && job.kind === "reminder") runtime = job.runtime;
    else if (this.replyTarget || active(job)) runtime = this.snapshot?.thread?.runtime;
    const badge = $("#personalAssistantRuntime");
    badge.textContent = {codex:"Codex",dsh:"DSH",pi:"Pi",antigravity:"Antigravity"}[runtime] || "";
    badge.hidden = !badge.textContent;
    const label = this.profile?.name ? `与${this.profile.name}对话` : "个人助手";
    const bindings = keyboard.value.bindings.personalAssistant.filter(Boolean);
    this.trigger.title = bindings.length ? label + "（" + bindings.map(displayKey).join(" / ") + "）" : label;
    if (bindings.length) this.trigger.setAttribute("aria-keyshortcuts", bindings.map(key => key.replace(/^Ctrl\+/, "Control+")).join(" "));
    else this.trigger.removeAttribute("aria-keyshortcuts");
  }
  renderReplyBadge() {
    const unread = !!this.unreadJob && this.unreadJob !== this.readingNotice && !this.chatVisible;
    this.trigger.classList.toggle("has-unread", unread);
    this.trigger.setAttribute("aria-label", unread ? "个人助手，有新回复" : "个人助手");
    $("#personalAssistantDot").textContent = unread ? "1" : "";
  }
  setReplyNotice(jobId) {
    ++this.noticeRevision;
    const unread = jobId && jobId !== this.seenJob ? jobId : null;
    if (unread !== this.unreadJob) {
      this.unreadJob = unread;
      this.renderReplyBadge();
      if (unread) document.dispatchEvent(new Event("personal-assistant:reminders-changed"));
    }
    if (unread) this.scheduleMessageView();
  }
  async refreshReplyNotice() {
    if (this.checkingNotice || document.hidden) return;
    this.checkingNotice = true;
    const revision = this.noticeRevision;
    try {
      const data = await api(base+"/reply-notice");
      if (revision !== this.noticeRevision) return;
      this.setReplyNotice(data.unread_job_id);
      if (this.unreadJob && this.chatVisible && !this.loading && !this.sending && !this.replyTarget &&
          !active(this.snapshot?.job) && !this.snapshot?.messages.some(message => message.job_id === this.unreadJob)) {
        await this.refresh();
      }
    } catch {} finally { this.checkingNotice = false; }
  }
  async confirmReplySeen() {
    const id = this.unreadJob;
    if (!id || this.readingNotice || !this.chatVisible || document.hidden || !document.hasFocus()) return;
    const messages = this.snapshot?.messages;
    const message = messages?.find(message => message.job_id === id && message.role === "assistant" && message.status === "done");
    if (!message) return;
    if (!this.replyTarget && message === messages.at(-1) && !this.atBottom()) return;
    const bubble = this.stream.querySelector(`[data-message-id="${message.id}"] .agent-bubble`);
    const box = bubble?.getBoundingClientRect(), viewport = this.stream.getBoundingClientRect();
    if (!box || box.top >= viewport.bottom || box.bottom <= viewport.top || !replyIsVisible(bubble)) return;
    this.readingNotice = id;
    try {
      const data = await api(base+"/reply-notice", {method:"POST", body:{seen_job_id:id}});
      this.seenJob = id;
      if (this.unreadJob === id) this.setReplyNotice(data.unread_job_id);
    } catch {} finally {
      this.readingNotice = null;
      this.renderReplyBadge();
      if (this.unreadJob && this.unreadJob !== id) this.scheduleMessageView();
    }
  }
  openReply(threadId, messageId) { return this.openMessage(threadId, messageId, "assistant"); }
  async openMessage(threadId, messageId, role) {
    this.actions.setActive(false);
    const target = {threadId, messageId};
    this.replyTarget = target; this.snapshot = null;
    this.openDrawer(); this.displayChat(); this.renderQuote();
    await this.load(true);
    if (!this.chatVisible || this.replyTarget !== target || this.snapshot?.thread?.id !== threadId ||
        !this.snapshot.messages.some(m=>String(m.id) === String(messageId) && m.role === role && m.status === "done")) return false;
    const reply = $(`#personalAssistantMessages [data-message-id="${CSS.escape(String(messageId))}"]`);
    if (!reply) return false;
    reply.tabIndex = -1;
    reply.scrollIntoView({block:"center"});
    reply.focus({preventScroll:true});
    return true;
  }
  atBottom() {
    return this.stream.scrollHeight - this.stream.scrollTop - this.stream.clientHeight <= 2;
  }
  scheduleMessageView() {
    if (!this.chatVisible || this.viewFrame) return;
    this.viewFrame = requestAnimationFrame(() => {
      this.viewFrame = null;
      if (!this.chatVisible) return;
      const last = this.stream.lastElementChild;
      const below = last?.hasAttribute("data-message-id") && last.getBoundingClientRect().bottom > this.stream.getBoundingClientRect().bottom + 2;
      this.jump.hidden = !(this.snapshot?.has_newer || below);
      void this.confirmReplySeen();
    });
  }
  async jumpToLatest() {
    this.stream.focus({preventScroll:true});
    if (this.replyTarget && this.snapshot?.has_newer) {
      this.replyTarget = {threadId:this.replyTarget.threadId};
      await this.load(true);
    } else {
      this.stream.scrollTop = this.stream.scrollHeight;
      this.followLatest = true;
      this.scheduleMessageView();
    }
  }
  applySnapshot(data, {toBottom = false, incremental = false, after = data.after} = {}) {
    const previous = this.snapshot;
    const sameThread = previous && previous.thread?.id === data.thread?.id;
    const changed = !incremental || !sameThread || data.reset || data.messages.length > 0 ||
      previous.queued_chat?.request_id !== data.queued_chat?.request_id ||
      previous.messages.some(message => message.id >= after);
    if (sameThread && !this.replyTarget && !data.reset) {
      const first = incremental && after !== undefined ? after : data.messages[0]?.id;
      if (incremental || previous.messages.some(message => message.id === first)) {
        const messages = first === undefined ? previous.messages :
          [...previous.messages.filter(message => message.id < first && (incremental || !active(message))), ...data.messages];
        data = {...data, messages, has_more:previous.has_more};
      }
    }
    this.snapshot = data;
    this.setReplyNotice(data.unread_job_id);
    if (changed) {
      this.renderIdentity();
      this.renderMessages(toBottom);
    }
  }
  renderMessages(scroll = false) {
    const host=this.stream, nearBottom=this.chatVisible ? this.atBottom() : this.followLatest;
    const messages=[...(this.snapshot?.messages || [])], queued=this.snapshot?.queued_chat;
    if (queued) {
      messages.push({id:"pending-user-"+queued.request_id,role:"user",content:queued.text,quotes:personalQuotes(queued),status:"done"},
        {id:"pending-assistant-"+queued.request_id,role:"assistant",status:"queued",pending:true});
    }
    if (!messages.length) {
      host.innerHTML=`<p class="agent-empty-caption">我是${e(this.profile?.name || "个人助手")}。可以直接提问，也可以从新闻、报告或想法递入引文。</p>`;
      this.actions.sync();
      this.lastMessageObserver.disconnect();
      this.scheduleMessageView();
      return;
    }
    host.querySelector(".agent-empty-caption")?.remove();
    let older=host.querySelector("[data-personal-older]");
    if (this.snapshot.has_more && !older) {older=document.createElement("button");older.className="btn-secondary";older.dataset.personalOlder="";older.textContent="载入更早消息";host.prepend(older);}
    if (!this.snapshot.has_more) older?.remove();
    const latestChat = messages.findLast(message => message.role === "assistant" && !message.reminder && !message.pending);
    const canRetryHere = !this.replyTarget && this.snapshot.job?.kind === "reminder" && !active(this.snapshot.job);
    const nodes = new Map(Array.from(host.querySelectorAll("[data-message-id]"), node => [node.dataset.messageId, node]));
    const ids = new Set(messages.map(message => String(message.id)));
    for (const [id, node] of nodes) if (!ids.has(id)) node.remove();
    let next = host.querySelector("[data-message-id]");
    for(const message of messages) {
      let node=nodes.get(String(message.id));
      if(!node) {node=document.createElement("article");node.className=`agent-msg ${message.role}`;node.dataset.messageId=message.id;}
      if(node!==next) host.insertBefore(node,next);
      next=node.nextElementSibling;
      let text = message.content || "本轮没有生成回复";
      if (message.role === "assistant" && message.status !== "done") {
        text = active(message) ? "正在整理资料…" : "本轮没有生成回复";
      }
      let caption = message.role === "user" ? "你" : this.profile?.name || "个人助手";
      if (message.reminder) caption += " · 提醒：" + message.reminder.title;
      if (message.pending) {
        caption += " · 排队中";
        text = "等待当前定时提醒完成后回复…";
      }
      if (message.reminder?.outcome === "failed" || ["failed","stopped"].includes(message.status)) caption += " · 未完成";
      if (message.reminder?.outcome === "missed") caption += " · 已错过";
      const retry = canRetryHere && message === latestChat && ["failed","stopped"].includes(message.status);
      const quotes = personalQuotes(message);
      const selectable = selectableMessage(message);
      const signature=JSON.stringify([text,caption,message.status,quotes,retry,selectable]);
      if(node.signature !== signature) {
        const source = selectable
          ? ` data-personal-quote-source="${message.role === "user" ? "user_message" : "assistant_message"}"` : "";
        const checkbox = selectable ? `<input type="checkbox" data-select-checkbox aria-label="选择消息 ${message.id}">` : "";
        node.innerHTML=`<span class="agent-caption">${checkbox}${e(caption)}</span><div class="agent-bubble"${source}>${quotes.map(q => this.quoteCard(q)).join("")}${markdown(text)}</div>${selectable ? messageActions() : ""}`;
        if (retry) {
          const button = document.createElement("button");
          button.type = "button"; button.className = "reader-tool-btn reader-action-btn--meta";
          button.disabled = !!this.sending;
          button.dataset.retryChat = message.job_id; button.textContent = "重试本轮";
          node.append(button);
        }
        node.signature=signature;
      }
    }
    this.lastMessageObserver.disconnect();
    this.lastMessageObserver.observe(host.lastElementChild);
    this.actions.sync();
    if (this.chatVisible) {
      this.followLatest = scroll || nearBottom;
      if (this.followLatest) host.scrollTop = host.scrollHeight;
    }
    this.scheduleMessageView();
    document.dispatchEvent(new Event("personal-assistant:rendered"));
  }
  renderProgress() {
    const job = this.snapshot?.job, status = $("#personalAssistantStatus");
    let label = this.notice || "";
    if (!label && !this.replyTarget) {
      if (this.snapshot?.queued_chat) label = "已排队，等待当前定时提醒完成后回复…";
      else if (active(job) && job.kind === "reminder") {
        const phase = phaseLabels[job.progress];
        label = "正在执行定时提醒「" + job.reminder.title + "」" + (phase ? " · " + phase : "…");
      } else if (active(job)) label = job.stop_requested ? "正在停止…" : phaseLabels[job.progress] || "正在查阅资料、整理记忆并回复…";
      else label = job?.error_text || (job?.status === "done" ? "本轮已完成 · 讨论已保存" : "");
    }
    if (status.textContent !== label) status.textContent = label;
  }
  renderStatus() {
    const job=this.snapshot?.job, history=!!this.replyTarget;
    this.renderProgress();
    $("#personalAssistantHistory").hidden=!history;
    this.input.parentElement.hidden=history || this.actions.active;
    $("#personalAssistantStatus").classList.toggle("error-state", !!this.loadFailed || job?.status === "failed");
    $("#personalAssistantRetry").hidden = history || this.sending || job?.kind === "reminder" || !["failed","stopped"].includes(job?.status);
    for (const retry of this.stream.querySelectorAll("[data-retry-chat]")) retry.disabled = !!this.sending;
    $("#personalAssistantReload").hidden=!this.loadFailed;
    const button=$("#personalAssistantSend"), label=this.stopAction || "发送消息";
    if (button.title !== label) {
      button.innerHTML=icon(this.stopAction?"stop":"send");
      button.setAttribute("aria-label",label);button.title=label;
    }
    button.disabled=history || this.sending || this.stopping || this.loading || (this.stopAction ? !!job?.stop_requested : !this.input.value.trim());
  }
  async send(retryJob = null) {
    const text=this.input.value.trim(), quotes=this.quotes;
    if(this.actions.active || this.replyTarget || (!text && !retryJob) || this.sending || this.loading || this.stopAction || (retryJob && active(this.snapshot?.job))) return;
    ++this.sequence;
    this.sending=true;this.notice="正在保存消息…";this.renderStatus();clearTimeout(this.timer);
    const body=retryJob ? {retry_job:retryJob} : {text,quotes};
    const key=JSON.stringify(body);
    if(this.pendingRequest?.key !== key) this.pendingRequest={id:requestId(),key};
    this.saveDraft();
    try {
      const data=await api(base+"/threads/main/messages",{method:"POST",body:{...body,request_id:this.pendingRequest.id}});
      this.pendingRequest=null;
      if (!retryJob) {
        if (this.input.value.trim() === text) this.input.value = "";
        this.quotes = this.quotes.filter(quote => !quotes.includes(quote));
      }
      this.saveDraft();this.renderQuote();
      if (!this.replyTarget) {
        ++this.sequence;this.loading=false;this.notice="";this.loadFailed=false;
        this.applySnapshot(data, {toBottom:true});
      }
    } catch(error) {this.notice=errorText(error);this.loadFailed=true;}
    finally {this.sending=false;this.renderStatus();this.resize();this.schedule();}
  }
  async stop() {
    const id=this.snapshot?.thread?.id;
    if(!id || this.replyTarget || this.stopping)return;
    const seq = ++this.sequence;
    this.stopping = true;clearTimeout(this.timer);this.renderStatus();
    try {
      const queued=this.snapshot?.queued_chat;
      const data=await api(base+"/threads/"+id+"/stop",{method:"POST",body:queued ? {request_id:queued.request_id} : {}});
      if (queued && data.cancelled_request_id === queued.request_id && !this.input.value && !this.quotes.length) {
        this.input.value = queued.text;
        this.quotes = personalQuotes(queued);
        this.saveDraft(); this.renderQuote(); this.resize();
      }
      if (seq !== this.sequence) return;
      this.notice="";this.loadFailed=false;
      this.applySnapshot(data);
    } catch(error){if (seq === this.sequence) this.notice=errorText(error);}
    finally {this.stopping=false;this.renderStatus();this.schedule();}
  }
  schedule() {
    clearTimeout(this.timer);
    if (this.chatVisible && !this.replyTarget && !document.hidden) {
      this.timer = setTimeout(() => this.refresh(true), active(this.snapshot?.job) ? 1100 : 3000);
    }
  }
  refresh(poll = false) {
    if (!this.chatVisible || this.replyTarget || document.hidden || this.loading || this.sending || this.stopping) return;
    if (!this.snapshot) return this.load(true);
    const seq = this.sequence;
    if (this.syncing?.seq === seq) return this.syncing.promise;
    clearTimeout(this.timer);
    const promise = this.syncThread(seq, poll).finally(() => {
      if (this.syncing?.seq === seq) this.syncing = null;
      if (seq === this.sequence) this.schedule();
    });
    this.syncing = {seq, promise};
    return promise;
  }
  async syncThread(seq, poll) {
    const {thread, job, messages} = this.snapshot;
    const path = base + "/threads/" + encodeURIComponent(thread?.id || "main");
    const last = messages.at(-1);
    let completed = false;
    try {
      if (active(job) || poll) {
        const state = await api(path + "?status_only=1");
        if (seq !== this.sequence || document.hidden) return;
        const sameQueue = state.queued_chat?.request_id === this.snapshot.queued_chat?.request_id;
        if (poll && !active(job) && state.job?.id === job?.id && state.job?.status === job?.status && sameQueue) {
          this.setReplyNotice(state.unread_job_id);
          if (this.loadFailed) { this.notice=""; this.loadFailed=false; this.renderStatus(); }
          return;
        }
        if (job && state.job?.id === job.id && sameQueue && !messages.some(message => active(message) && message.job_id !== job.id)) {
          if (active(state.job)) {
            this.snapshot.job = state.job;
            if (job.runtime !== state.job.runtime) this.renderIdentity();
            if (this.loadFailed || this.notice || job.stop_requested !== state.job.stop_requested) {
              this.notice="";this.loadFailed=false;this.renderStatus();
            } else this.renderProgress();
            return;
          }
          completed = state.job.status === "done";
        }
      }
      const pending = messages.find(message => message.status !== "done");
      let after = pending?.id ?? (last ? last.id + 1 : 0);
      if (last && ["failed","stopped"].includes(job?.status)) {
        const user = messages.at(-2);
        if (!completed && user?.job_id === last.job_id) after = Math.min(after, user.id);
      }
      const data = await api(path + "?after=" + after);
      if (seq !== this.sequence) return;
      this.notice="";this.loadFailed=false;
      this.applySnapshot(data, {incremental:true,after});
    } catch(error){if(seq===this.sequence){this.notice=errorText(error);this.loadFailed=true;}}
    if (seq === this.sequence) this.renderStatus();
  }
  async loadOlder() {
    const seq=this.sequence, id=this.snapshot?.thread?.id, first=this.snapshot?.messages[0]?.id;
    if(!first || (this.olderPage?.seq === seq && this.olderPage.first === first))return;
    const page = this.olderPage = {seq, first};
    try {
      const data=await api(base+"/threads/"+id+"?before="+first);
      if(seq!==this.sequence || this.snapshot?.thread?.id!==id || this.snapshot?.messages[0]?.id!==first)return;
      const host=this.stream, height=host.scrollHeight, top=host.scrollTop;
      this.snapshot.messages=[...data.messages,...this.snapshot.messages];this.snapshot.has_more=data.has_more;
      this.renderMessages();
      if (this.chatVisible) {
        host.scrollTop=top+host.scrollHeight-height;
        this.followLatest=this.atBottom();
      }
    } catch(error){if(seq===this.sequence){this.notice=errorText(error);this.renderStatus();}}
    finally {if (this.olderPage === page) this.olderPage = null;}
  }
}
