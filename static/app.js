import { confirmAction } from "./confirm-dialog.js";
import { WorkspaceLayout } from "./workspace-layout.js";
import {
  singlePane,
  mobileViewport,
  $,
  $$,
  api,
  escapeHTML as e,
  updateMarkup,
  safeURL,
  errorText,
  toast,
  busy,
  persist,
  icon,
  sourceKey,
  sourceBadge,
  focusTrap,
  clipDateGroupHeaders,
  ListSearch,
} from "./ui.js";
import { SettingsPanel } from "./settings-panel.js?v=0.6.15";
import { SummaryPanel } from "./summary-panel.js?v=0.6.12";
import { TopicPanel } from "./topic-panel.js?v=0.6.16";
import { ReportPanel } from "./report-panel.js?v=0.6.16";
import { ReminderCalendar } from "./reminder-calendar.js";
import { SelectControls } from "./select-control.js?v=report-layout-1";
import { AgentPanel } from "./agent-panel.js?v=0.6.16";
import { PersonalAssistant } from "./personal-assistant.js?v=0.6.16";
import { AgentNotifications, replyIsVisible } from "./agent-notifications.js?v=browser-push-1";
import { browserPush } from "./browser-push.js?v=0.6.11";
import { ClassificationProgress } from "./classification-progress.js?v=0.6.4";
import { TaskProgress } from "./task-progress.js?v=0.6.8";
import { ResearchNotes } from "./research-notes.js?v=0.6.15";
import { StandaloneIdeas, standaloneTitle } from "./standalone-ideas.js?v=0.7.8";
import { ReaderHighlights, readerInline, readerMarkdown, readerBilingual } from "./reader-highlights.js?v=0.6.16";
import { UpstreamErrors } from "./upstream-errors.js?v=0.6.19";
import { ItemStateQueue, ReadBatchWriter } from "./item-state.js";
import { readLaterPending, readLaterState } from "./read-later.js";
import { keyboard } from "./keyboard-shortcuts.js";

const layout = new WorkspaceLayout();
const state = {
  collection: "feed",
  filter: "unread",
  sortOrder: "default",
  source: "all",
  category: "all",
  query: "",
  items: [],
  batch: null,
  selected: null,
  detail: null,
  page: 0,
  cursor: null,
  more: true,
  total: null,
  dateCounts: null,
  dateCountsScope: "",
  categoryCounts: null,
  recommendation: {enabled: false, version: null, revision: -1},
  recommendedCount: null,
  categoryCountsScope: "",
  loading: false,
  sequence: 0,
  collectionSequence: 0,
  detailSequence: 0,
  detailRequestSequence: 0,
  favoritesTotal: null,
  removingFavorites: false,
  ideaType: "all", ideaTag: "", availableIdeaTags: [],
  ideaSequence: 0,
  ideas: [],
  ideasPage: 0,
  ideasCursor: null,
  ideasMore: false,
  ideasLoading: false,
  ideasError: null,
  ideasScope: "",
  idea: null,
  readerViews: new Map(),
  bodyMode: "translated",
};
const labels = {
  feed: "新闻流",
  read_later: "稍后再看",
  important: "重要新闻",
  favorites: "收藏",
  notes: "想法",
  summaries: "新闻总结",
  topics: "主题追踪",
  reports: "日报",
  reminders: "提醒日历",
};
const researchCollections = new Set(["reports", "reminders", "topics", "summaries"]);
const hasNewsFeed = collection => collection !== "notes" && !researchCollections.has(collection);
const stateLabels = {
  read: "已读",
  important: "重要",
  read_later: "稍后再看",
  favorite: "收藏",
};
const readWrites = new ReadBatchWriter((ids, key) => {
  const [source, surface, library] = key.split(":");
  return api("/api/news/mark-read-by-ids", { method: "POST", body: {item_ids: ids, source, surface, library: library || undefined} });
});
const readOperations = new Map();
const stateWrites = new ItemStateQueue({
  loadedUnreadIds: () => {
    const unread = new Set(topics.data?.unread_ids);
    for (const items of [state.items, [state.selected], topics.data?.items || [],
      Object.values(reports.details?.source_items || {}), Object.values(summaries.detail?.source_items || {})]) {
      for (const item of items) if (item && !item.read_at) unread.add(item.id);
    }
    return unread;
  },
  save: (id, body, source) => body.read === true && Object.keys(body).length === 1
    ? readWrites.add(id, source)
    : api(`/api/news/${encodeURIComponent(id)}/state`, { method: "PATCH", body }),
  onChange: (id, patch) => {
    applyReadCountChange(id, patch);
    const item = state.items.find(row => row.id === id);
    if (item) { Object.assign(item, patch); updateCard(item); }
    topics.updateItemState(id, patch);
    reports.updateItemState(id, patch);
    summaries.updateItemState(id, patch);
    if (state.selected?.id === id) {
      Object.assign(state.selected, patch);
      if (state.detail) Object.assign(state.detail, patch);
      readerActions();
    }
    renderFavoritesAction();
  },
  onSaved: (id, saved) => {
    for (const [flag, { value, silent, complete }] of Object.entries(saved)) {
      const item = state.items.find(row => row.id === id) || (state.selected?.id === id ? state.selected : null) || topics.data?.items.find(row => row.id === id) || reports.findSourceItem(id) || summaries.findSourceItem(id);
      const removed = item?.read_later_at && item?.detail_status === "running" ? "抓取已开始，完成后会进入全文待看" : "已移出稍后再看";
      if (!silent) toast(flag === "read_later" ? (value ? "已加入稍后再看" : complete ? "已看完" : removed) : `${value ? "已标记" : "已取消"}${stateLabels[flag]}`);
    }
    refreshBadges();
    if (saved.read_later) void refreshStateDetail(id);
    if (saved.favorite?.value === false && state.collection === "favorites" && !state.removingFavorites) {
      // Reload to keep offset pagination correct after removing a favorite.
      void loadFeed();
    }
  },
  onError: error => { toast(errorText(error)); refreshBadges(); },
});
const beginStateRead = () => stateWrites.beginRead();
const upstreamErrors = new UpstreamErrors({
  onBadgeChange: renderIndexStatus,
  onClassificationRefresh: () => classification.refresh(),
  onClassificationRetry: async () => {
    await api("/api/news/classification/retry", {method:"POST"});
    await classification.refresh();
  },
  onClassificationSettings: () => settings.show("classification"),
});
let requestController,
  detailTimer,
  searchTimer,
  lastFocus;
const feedPreviews = new Map();
const selects = new SelectControls(document.body);
// Reserve equal room on both sides so status stays at the window's center,
// including when classification progress appears or the theme menu compacts.
const topbar = $(".topbar");
const topbarSides = [$(".topbar-left"), $(".topbar-right")];
const topbarObserver = new ResizeObserver(() => {
  const sideWidth = Math.max(...topbarSides.map(node => node.getBoundingClientRect().width));
  topbar.style.setProperty("--topbar-side-width", `${Math.ceil(sideWidth)}px`);
  if (!$("#upstreamErrorsPanel").hidden) upstreamErrors.position();
});
topbarSides.forEach(node => topbarObserver.observe(node));
const appearanceControls = {theme:$("#themeSelect"), fontSize:$("#fontSizeSelect")};
const personalAssistant = new PersonalAssistant({
  selects,
  onLayoutChange: () => {
    resetEdgeSwipe();
    layout.sync();
    closeNav();
    syncMobileLayers();
    trackFeedReading();
  },
});
const reminderCalendar = new ReminderCalendar({
  enterReader, exitReader, onViewChange:syncDetailPanels, closeArticle:closeSourceArticle,
  openArticle:item => selectNews(item, true, true, {bodyMode:"bilingual"}),
  openIdea:idea => { switchCollection("notes", {restoreReader:false}); selectIdea(idea); },
  openMessage:(threadId, messageId, role) => personalAssistant.openMessage(threadId, messageId, role),
  openReport:item => {
    switchCollection("reports", {restoreReader:false});
    $("#reportReminderBackBtn").hidden = false;
    void reports.openRecord(item.id,item.kind);
  },
});
const settings = new SettingsPanel({
  personalAssistant,
  appearanceControls,
  selects,
  onClassificationRefresh: () => classification.refresh(),
  onClassificationRetry: async () => {
    await api("/api/news/classification/retry", {method:"POST"});
    await classification.refresh();
  },
  onOpen: () => {
    if (mobileViewport.matches) personalAssistant.close();
    resetEdgeSwipe();
    closeNav();
    $("#selectionPopover").classList.remove("show");
    resetFeedTracking();
  },
  onViewChange: () => {
    resetEdgeSwipe();
    layout.sync({restorePanels:true});
    syncMobileLayers();
    if (state.collection === "reports") {
      if (settings.open) reports.deactivate();
      else reports.load({quiet:true});
    }
    if (state.collection === "reminders") {
      if (settings.open) reminderCalendar.suspend();
      else reminderCalendar.open(false);
    }
  },
  onSaved: () => {
    if (state.category === "recommended" && !settings.saved?.recommendations?.enabled) state.category = "all";
    feedPreviews.clear();
    invalidateSourceCatalog();
    refreshClassification();
    loadFeed();
    refreshBadges();
    if (agent.open) agent.refresh();
  },
  onSources: renderSources,
  onSourceDeleted: ({deleted_item_ids: ids}) => {
    feedPreviews.clear();
    invalidateSourceCatalog();
    const deleted = new Set(ids);
    stateWrites.version++;
    sourceCountsByCollection.clear();
    for (const id of deleted) {
      state.readerViews.delete(id);
      stateWrites.changes.delete(id);
      researchNotes.drafts.delete(id);
    }
    if (deleted.has(state.selected?.id)) {
      clearTimeout(detailTimer);
      state.detailSequence++;
      state.selected = null;
      state.detail = null;
      agent.select(null, {});
      researchNotes.mount(null, null, []);
      renderReader();
    }
    for (const id of deleted) agent.drafts.delete(id);
    void notifications.refresh();
  },
});
const researchNotes = new ResearchNotes({ onUpdate: updateResearchNotes });
let ideaCatalogRevision = 0, ideaTagVersion;
const standaloneIdeas = new StandaloneIdeas({
  onSelect: idea => selectIdea(idea),
  catalog: () => state.availableIdeaTags,
  onQuote: quote => personalAssistant.attachQuote(quote),
  onDraftChange: id => updateStandaloneCard(standaloneIdeas.newDrafts.find(idea => idea.idea_id === id), id),
  onSaved: (idea, oldId, catalog, version) => {
    updateIdeaCatalog(catalog, true, version);
    recordIdeaChange(idea.idea_id, idea);
    if (state.idea?.idea_id === oldId || state.idea?.idea_id === idea.idea_id) state.idea = idea;
    updateStandaloneCard(idea, oldId);
  },
  onDeleted: (idea, catalog, version) => {
    updateIdeaCatalog(catalog, true, version);
    recordIdeaChange(idea.idea_id, null);
    if (state.idea?.idea_id === idea.idea_id) {
      state.idea = null;
      if (state.collection === "notes") {
        const next = visibleIdeas()[0];
        if (next && !singlePane.matches) selectIdea(next, false);
        else { standaloneIdeas.select(null); syncDetailPanels(); exitReader(); }
      }
    }
    renderIdeas();
  },
});
function updateResearchNotes(id, result) {
  if (id.startsWith("report:")) {
    if (reports.details?.reader?.item.id === id) Object.assign(reports.details.reader,result);
    researchNotes.update(id,result);
    return;
  }
  const item = state.items.find(x => x.id === id);
  const notes = result.notes || (result.note ? [{ ...result.note, id: "legacy", author: "user" }] : []);
  const patch = { has_note: result.has_note, note_preview: result.note_preview, note_count: notes.length };
  if (item) Object.assign(item, patch);
  if (state.selected?.id === id) {
    Object.assign(state.selected, patch);
    state.detail = { ...state.detail, ...patch, note: result.note, notes };
  }
  researchNotes.update(id, { ...result, notes });
  const ideaId = `article:${id}`;
  const idea = state.ideas.find(row => row.idea_id === ideaId) || (state.selected?.id === id ? state.selected : item);
  const notePatch = notes.length ? { ...patch, note: result.note?.note || "",
    latest_note_preview: notes.at(-1)?.note || "", created_at: result.note?.created_at,
    updated_at: result.note?.updated_at } : null;
  articleIdeaChanges.set(ideaId, notePatch);
  if (idea?.url) articleIdeaChanges.set(idea.url, notePatch);
  // Historical versions of one article share their notes by URL.
  const linked = state.ideas.filter(row => row.idea_id === ideaId ||
    row.idea_type === "article_note" && idea?.url && row.url === idea.url);
  if (idea && !linked.some(row => row.idea_id === ideaId))
    linked.push({ ...idea, idea_id: ideaId, idea_type: "article_note", idea_context_label: "新闻想法" });
  for (const row of linked) {
    const updated = notePatch && { ...row, ...notePatch };
    recordIdeaChange(row.idea_id, updated);
    if (updated && state.idea?.idea_id === row.idea_id) state.idea = updated;
  }
  if (state.collection === "notes") renderIdeas();
  renderFeed();
  refreshBadges();
}
const agent = new AgentPanel({
  selects,
  onArchive: (id, result) => {
    updateResearchNotes(id, result);
  },
});
const notifications = new AgentNotifications({
  agent,
  contextVersion: () => `${state.detailSequence}:${settings.open}`,
  readerVisible: () => {
    if (settings.open || $("#feedView").inert || singlePane.matches && !mobileReaderOpen()) return false;
    if (state.collection === "reports" && !reports.reading)
      return !!reports.details?.reader && !!$("#detailPanelReports").getClientRects().length;
    return !!state.detail && state.detail.item_id === state.selected?.id && readingArticle() &&
      !!$("#detailPanelFeed").getClientRects().length;
  },
  onOpen: async (target, current) => {
    if (!current()) return false;
    if (mobileViewport.matches) personalAssistant.close();
    if (target.item.report_id) {
      switchCollection("reports", {restoreReader:false});
      await reports.openRecord(target.item.report_id,target.item.report_kind);
      if (!current() || reports.details?.reader?.item.id !== target.item.id) return false;
      agent.select(target.item,target.agent,{pin:true});
      const reply = $(`#agentChatStream [data-message-id="${CSS.escape(String(target.notification.message_id))}"]`);
      reply?.scrollIntoView({block:"center",behavior:"instant"});
      return !!reply;
    }
    if (!hasNewsFeed(state.collection)) switchCollection("feed", { restoreReader: false });
    settings.close({ restoreFocus: false });
    const loaded = await selectNews(target.item, true, false, { notificationAgent: target.agent, navigationCurrent: current, retryNotification: () => notifications.openNotice(target.notification.id) });
    if (!loaded || !current() || agent.payload.session?.id !== target.agent.session.id) return false;
    const reply = $(`#agentChatStream [data-message-id="${CSS.escape(String(target.notification.message_id))}"]`);
    if (!reply) throw new Error("未能显示对应回复，通知已保留。");
    reply.scrollIntoView({ block: "center", behavior: "instant" });
    reply.tabIndex = -1;
    reply.focus({ preventScroll: true });
    return true;
  },
});

function viewedPushReplies() {
  const receipts = [];
  if (personalAssistant.chatVisible && personalAssistant.snapshot?.thread) {
    for (const message of personalAssistant.snapshot.messages.slice(-12)) {
      if (message.role === "assistant" && message.status === "done" && replyIsVisible($(`#personalAssistantMessages [data-message-id="${CSS.escape(String(message.id))}"]`)))
        receipts.push({kind:"personal_reply", id:message.job_id});
    }
  }
  if (agent.open && notifications.readerVisible()) {
    for (const message of (agent.payload.messages || []).slice(-12)) {
      if (message.role === "assistant" && message.status === "succeeded" && replyIsVisible($(`#agentChatStream [data-message-id="${CSS.escape(String(message.id))}"]`)))
        receipts.push({kind:"article_reply", id:message.job_id});
    }
  }
  return receipts.reverse();
}

async function openPushTarget({kind, id, day, messageId}) {
  try {
    if (kind === "daily_report") {
      switchCollection("reports", {restoreReader:false});
      await reports.openRecord(id, "daily");
      if (reports.details?.id === id) return;
    } else if (kind === "collection_error") {
      if (await upstreamErrors.openBatch(id, day)) return;
    } else if (kind === "personal_reply") {
      if (await personalAssistant.openReply(id, messageId)) return;
    } else if (await notifications.openNotice(id, true)) return;
    toast("对应内容已不可用。请在 NR 中查看最新记录。");
  } catch (error) { toast(errorText(error)); }
}
const readerHighlights = new ReaderHighlights({
  onQuote: (target, quote, item) => {
    if (target === "personal") return personalAssistant.attachQuote({
      item_id:item.id, title:item.title || "", url:item.url || "", quote_text:quote.text,
      quote_source:quote.source, quote_paragraph:quote.paragraph,
    });
    if (target === "note") return researchNotes.open(quote);
    return agent.quote(quote);
  },
  onUpdate: (id, result) => {
    if (reports.details?.reader?.item.id === id) Object.assign(reports.details.reader,result);
    else if (state.selected?.id === id) state.detail = { ...state.detail, ...result };
  },
});
const summaries = new SummaryPanel({
  isVisible: () => state.collection === "summaries" && !settings.open,
  enterReader,
  onViewChange: syncDetailPanels,
  openArticle: item => selectNews(item,true,true),
  closeArticle: closeSourceArticle,
  cardAction, toggleState,
  beginStateRead,
  openSettings: () => settings.show("catchup"),
  onCompleted: () => {
    refreshBadges();
    if (hasNewsFeed(state.collection)) {
      loadFeed();
      if (state.selected) selectNews(state.selected, false);
    }
  },
});

const topics = new TopicPanel({
  isVisible: () => state.collection === "topics" && !settings.open,
  enterReader,
  onViewChange: syncDetailPanels,
  onUpdatesChanged: refreshBadges,
  openArticle: item => selectNews(item, true, true),
  cardAction,
  toggleState,
  markRead: ids => Promise.all(ids.map(id => {
    const item = topics.data?.items.find(row => row.id === id) || state.items.find(row => row.id === id) || {id};
    return item.read_at ? true : setReadState(item, true, true, "topic_view");
  })).then(saved => saved.every(Boolean)),
  beginStateRead,
  closeArticle: () => {
    rememberReader();
    clearTimeout(detailTimer);
    state.detailSequence++;
    state.detailRequestSequence++;
    agent.suspend();
  },
});

const reports = new ReportPanel({
  isVisible: () => state.collection === "reports" && !settings.open,
  enterReader,
  exitReader,
  selects,
  onRead: mountReportReader,
  onViewChange: syncDetailPanels,
  openArticle: item => selectNews(item,true,true),
  closeArticle: closeSourceArticle,
  cardAction, toggleState,
  markRead: items => Promise.all(items.map(item=>setReadState(item,true,true,"report_read"))).then(saved=>saved.every(Boolean)),
  beginStateRead,
});
function closeSourceArticle() {
  rememberReader(); clearTimeout(detailTimer); state.detailSequence++; state.detailRequestSequence++;
  readerHighlights.hide(); agent.suspend();
}
$("#topicReaderBackBtn").onclick = () => state.collection === "reminders" ? reminderCalendar.returnFromArticle() : state.collection === "reports" ? reports.returnFromArticle() : state.collection === "summaries" ? summaries.returnFromArticle() : topics.returnFromArticle();
function returnToReminder() {
  switchCollection("reminders", {restoreReminders:true});
  if (reminderCalendar.detail.item) enterReader();
  reminderCalendar.detail.focusQuote();
}
$("#reportReminderBackBtn").onclick = returnToReminder;
function mountReportReader(report, rendered = false) {
  if (state.collection !== "reports" || settings.open || reports.reading) return;
  const reader = report?.reader;
  agent.setHome($("#detailPanelReports"));
  $("#agentDock").hidden = !reader;
  if (!reader) {agent.select(null,null); readerHighlights.mount(null,{}); return;}
  const changed = agent.item?.id !== reader.item.id;
  if (rendered || changed) {
    researchNotes.mount(null,null,[]);
    readerHighlights.mount(reader.item,{original:reader.body},reader.highlight_surfaces,$("#reportScrollArea"),{allowNotes:false});
    agent.select(reader.item,reader.agent);
    if (agent.open) void agent.refresh();
  }
  syncDetailPanels();
}

const categoryLabels = { all: "全部", recommended: "推荐", china: "中国", ai: "AI", politics: "政治与国际", economy: "经济与金融", business: "商业", science: "科技与科学", other: "其他" };
const classification = new ClassificationProgress({
  onChange: snapshot => {
    settings.updateClassificationProgress(snapshot);
    tasks.updateClassification(snapshot);
    upstreamErrors.updateClassification(snapshot);
    const latest = snapshot.progress?.recommendation_state;
    if (!latest || latest.revision <= state.recommendation.revision) return;
    const selected = state.category === "recommended";
    const enabledChanged = latest.enabled !== state.recommendation.enabled;
    const invalidated = setRecommendationState(latest);
    if (!latest.enabled && !enabledChanged) return;
    if (invalidated || (selected && !state.items.length)) void loadFeed();
    else if (state.collection === "feed" && state.filter === "unread") void refreshBadges();
  },
});
const tasks = new TaskProgress({
  classification,
  onLearning: () => settings.show("recommendations"),
  onSettings: () => settings.show("classification"),
  onTopic: async id => {
    switchCollection("topics", {restoreReader:false});
    await topics.openRecord(id);
  },
  onReport: async (id,kind) => {
    switchCollection("reports", {restoreReader:false});
    await reports.openRecord(id,kind);
  },
  onReports: () => switchCollection("reports", {restoreReader:false}),
});

document.addEventListener("recommendations:changed", ({detail}) => {
  if (detail.revision === state.recommendation.revision) return;
  setRecommendationState(detail);
  void loadFeed();
  void refreshBadges();
});

function setRecommendationState(latest) {
  if (!latest || latest.revision < state.recommendation.revision) return false;
  const changed = latest.version !== state.recommendation.version || latest.enabled !== state.recommendation.enabled;
  const invalidated = changed && state.category === "recommended";
  if (changed) feedPreviews.clear();
  state.recommendation = latest;
  if (!latest.enabled && state.category === "recommended") state.category = "all";
  return invalidated;
}

function recommendationEmpty() {
  const notice = state.recommendationNotice;
  const action = notice?.section || (!state.recommendation.version ? "recommendations" : "");
  const label = action === "classification" ? "检查判断服务" : "设置新闻推荐";
  return `<li class="list-message" role="status">${e(notice?.text || "暂无匹配的推荐新闻。")}
    ${action ? `<button type="button" class="btn-secondary" id="openRecommendationSettings">${label}</button>` : ""}</li>`;
}

function renderCategories() {
  const row = $("#newsCategoryFilters");
  row.hidden = state.collection !== "feed";
  // Keep the buttons mounted: keyboard focus and horizontal scroll survive counts updating.
  if (!row.children.length) row.innerHTML = Object.entries(categoryLabels).map(([key, label]) =>
    `<button type="button" class="filter-chip" data-category="${key}">${label}</button>`).join("");
  const count = state.dateCountsScope === countScope() && state.dateCounts
    ? Object.values(state.dateCounts).reduce((sum, value) => sum + value, 0) : null;
  const categoryCounts = state.categoryCountsScope === filterCountScope() ? state.categoryCounts : null;
  for (const button of row.children) {
    const category = button.dataset.category;
    const isRecommended = category === "recommended";
    button.hidden = isRecommended && (state.filter !== "unread" || !state.recommendation.enabled);
    const active = category === state.category;
    const scopedCount = isRecommended ? (categoryCounts && state.recommendedCount) : categoryCounts?.[category];
    const categoryCount = active && count !== null ? count : scopedCount;
    button.classList.toggle("active", active);
    button.classList.toggle("has-news", category !== "all" && categoryCount > 0);
    button.setAttribute("aria-pressed", String(active));
    button.textContent = categoryLabels[category] + (active && category !== "all" ? ` (${count ?? "…"})` : "");
  }
}

function refreshClassification() { return Promise.all([classification.refresh(),tasks.refresh()]); }

function navigateFilterChips(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const buttons = [...event.currentTarget.children].filter(button => !button.hidden && !button.disabled);
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  event.stopPropagation();
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next].focus();
}
for (const row of [$("#newsCategoryFilters"), $("#ideaTagFilters")]) row.addEventListener("keydown", navigateFilterChips);

function feedParams() {
  return {
    collection: state.collection,
    has_note: state.filter === "notes" ? "1" : "0",
    read_filter:
      state.filter === "unread"
        ? "unread"
        : state.filter === "read"
          ? "read"
          : "all",
    source_filter: state.source,
    category: state.collection === "feed" && state.category !== "recommended" ? state.category : "all",
    ...(state.collection === "feed" && state.category === "recommended" ? {recommended:"1"} : {}),
    q: state.query,
    sort_order: state.sortOrder,
    per: "30",
  };
}
function newsSortAscending(params = feedParams()) {
  const ascending = ["feed", "read_later"].includes(params.collection) && params.read_filter === "unread";
  return params.sort_order === "reverse" ? !ascending : ascending;
}
function renderFilters() {
  renderCategories();
  renderFavoritesAction();
  const filters =
    state.collection === "read_later"
      ? [
          ["all", "全部"],
          ["unread", "待阅读"],
          ["read", "已读"],
        ]
      : state.collection === "feed"
        ? [["all", "全部"], ["unread", "未读"]]
        : state.collection === "important"
          ? [["all", "全部"], ["notes", "含想法"]]
          : [["all", "全部"]];
  const ascending = newsSortAscending();
  const sortLabel = `排序：${ascending ? "旧到新" : "新到旧"}，点击切换`;
  $("#sortNewsBtn").innerHTML = icon(ascending ? "sortAsc" : "sortDesc");
  $("#sortNewsBtn").setAttribute("aria-label", sortLabel);
  $("#sortNewsBtn").title = sortLabel;
  $("#markAllReadBtn").hidden = !["feed", "read_later"].includes(state.collection);
  const markLabel = state.collection === "read_later" ? "全部看完" : "全部已读";
  $("#markAllReadBtn").innerHTML = icon("checkAll");
  $("#markAllReadBtn").setAttribute("aria-label", markLabel);
  $("#markAllReadBtn").title = markLabel;
  $("#feedColFeed .feed-filter-chips").innerHTML = filters
    .map(
      ([key, label]) =>
        `<button class="filter-chip ${state.filter === key ? "active" : ""}" data-filter="${key}" type="button" aria-pressed="${state.filter === key}">${label}${state.filter === key && (!state.loading || state.total !== null) ? ` (${state.total ?? "…"})` : ""}</button>`,
    )
    .join("");
  $("#feedColIdeas .feed-filter-chips").innerHTML =
    [
      ["all", "全部"],
      ["article", "新闻想法"],
      ["standalone", "独立想法"],
    ]
      .map(
        ([key, label]) =>
          `<button class="filter-chip ${state.ideaType === key ? "active" : ""}" data-idea-type="${key}" type="button">${label}</button>`,
      )
      .join("") +
    '<button class="filter-chip" id="newIdeaBtn" type="button">＋ 新想法</button>';
  renderIdeaTagFilters();
}
function newsDate(item) {
  return item.date_key || item.date || item.published_at?.slice(0, 10) || "unknown";
}
function cardTime(item) {
  return item.published_at?.match(/[T ](\d{2}:\d{2})/)?.[1] || item.time?.slice(0, 5) || "时间未知";
}
function feedDateCount(date) {
  const count = state.dateCountsScope === countScope() && state.dateCounts ? state.dateCounts[date] || 0 : null;
  return count == null ? "… 条" : `${count} 条`;
}
function renderFeedDateCounts() {
  for (const group of $$("#feedCardList .feed-date-group")) {
    $(".feed-date-count", group).textContent = feedDateCount(group.dataset.date);
  }
}
let dateHeadersFrame;
function scheduleFeedDateHeaders() {
  if (dateHeadersFrame) return;
  dateHeadersFrame = requestAnimationFrame(() => {
    dateHeadersFrame = null;
    const list = $("#feedCardList");
    if (!list.getClientRects().length) return;
    clipDateGroupHeaders(list);
  });
}
function cardAction(item, flag) {
  const saving = stateWrites.has(item.id, flag);
  if (flag === "read_later") {
    const action = readLaterState(item, saving);
    return {
      ...action, saving,
      className: `card-action-btn ${action.active ? "active" : ""} ${action.phase === "done" ? "completed" : ""} ${["pending", "running"].includes(action.phase) ? "fetching" : ""}`,
      title: `${action.label} · ${action.hint}${saving ? " · 正在保存" : ""}`,
    };
  }
  const active = !!item[`${flag}_at`];
  const label = stateLabels[flag];
  return { active, saving, label, className: `card-action-btn ${active ? "active" : ""}`, title: `${label}${saving ? " · 正在保存" : ""}` };
}
function cardSnippet(item) {
  return (item.detail_ready ? item.ai_conclusion_zh || "" : item.summary || item.note_preview || "").trim();
}
function updateCard(item) {
  const node = $(`#feedCardList [data-id="${CSS.escape(item.id)}"]`);
  if (!node) return;
  const text = cardSnippet(item);
  let snippet = $(".news-card-snippet", node);
  if (!text) snippet?.remove();
  else {
    if (!snippet) {
      snippet = document.createElement("p");
      $(".news-card-title", node).after(snippet);
    }
    snippet.className = `news-card-snippet${item.detail_ready ? " news-card-conclusion" : ""}`;
    snippet.textContent = text;
  }
  node.classList.toggle("read", state.collection === "feed" && !!item.read_at);
  const time = $(".meta-time-row", node);
  const dot = $(".unread-dot", node);
  if (state.collection === "read_later" || item.read_at) dot?.remove();
  else if (!dot) time.insertAdjacentHTML("beforeend", '<span class="unread-dot" title="未读"></span>');
  for (const button of $$("[data-state]", node)) {
    const action = cardAction(item, button.dataset.state);
    button.className = action.className;
    button.setAttribute("aria-pressed", String(action.active));
    button.setAttribute("aria-busy", String(action.saving));
    button.title = action.title;
    $("span", button).textContent = action.label;
    button.disabled = button.dataset.state === "favorite" && state.removingFavorites;
  }
  scheduleFeedDateHeaders();
}
function card(item) {
  const active = item.id === state.selected?.id;
  const dimReadCard = state.collection === "feed" && item.read_at;
  const showUnreadDot = state.collection !== "read_later" && !item.read_at;
  const text = cardSnippet(item);
  return `<li class="news-card ${active ? "active is-active" : ""} ${dimReadCard ? "read" : ""}" data-id="${e(item.id)}" tabindex="0" aria-label="${e(item.title)}" aria-current="${active}">
    <div class="news-card-meta"><div class="meta-source-box">${sourceBadge(sourceKey(item))}<span class="meta-source-name">${e(item.source || item.source_name || "未知来源")}</span></div><div class="meta-time-row"><span>${e(cardTime(item))}</span>${showUnreadDot ? '<span class="unread-dot" title="未读"></span>' : ""}</div></div>
    <h3 class="news-card-title">${e(item.title || "无标题")}</h3>
    ${text ? `<p class="news-card-snippet${item.detail_ready ? " news-card-conclusion" : ""}">${e(text)}</p>` : ""}
    <div class="news-card-footer"><div class="card-footer-left">${item.category_label ? `<span class="news-category-tag" aria-label="分类：${e(item.category_label)}">${e(item.category_label)}</span>` : ""}${item.has_note ? `<span class="note-badge" title="${item.note_count || 1} 条想法" aria-label="${item.note_count || 1} 条想法">${icon("comment")}<span>${item.note_count || 1}</span></span>` : ""}</div>
    <div class="card-actions">${["important", "read_later", "favorite"].map((flag) => {
      const action = cardAction(item, flag);
      return `<button class="${action.className}" type="button" data-state="${flag}" aria-pressed="${action.active}" aria-busy="${action.saving}" title="${action.title}" ${flag === "favorite" && state.removingFavorites ? "disabled" : ""}>${icon(flag)}<span>${action.label}</span></button>`;
    }).join("")}</div></div></li>`;
}
function renderFeed(added = null) {
  const list = $("#feedCardList");
  const scroll = list.scrollTop;
  const groups = new Map();
  for (const item of added ?? state.items) {
    const date = newsDate(item);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(item);
  }
  let html = "";
  for (const [date, items] of groups) {
    const cards = items.map(card).join("");
    const existing = added && $(`.feed-date-group[data-date="${CSS.escape(date)}"] .feed-date-cards`, list);
    if (existing) existing.insertAdjacentHTML("beforeend", cards);
    else html += `<li class="feed-date-group" data-date="${e(date)}">
      <div class="feed-date-heading"><h2 class="feed-date-title">${e(date === "unknown" ? "日期未知" : date)}</h2><span class="feed-date-count">${feedDateCount(date)}</span></div>
      <ul class="feed-date-cards">${cards}</ul></li>`;
  }
  html += state.loading
    ? '<li class="list-message" role="status">正在读取新闻…</li>'
    : !state.items.length
      ? state.category === "recommended" && state.collection === "feed"
        ? recommendationEmpty()
        : '<li class="list-message">当前范围没有新闻。可切换筛选，或前往设置「采集与处理 → 采集排期」立即采集。</li>'
      : state.more
        ? '<li class="load-more-row"><button class="btn-secondary" id="loadMoreBtn" type="button">加载更多</button></li>'
        : '<li class="list-message feed-end">已读到列表末尾</li>';
  if (added !== null) {
    for (const row of $$(":scope > .list-message, :scope > .load-more-row", list)) row.remove();
    list.insertAdjacentHTML("beforeend", html);
    if (!state.loading) renderFeedDateCounts();
  } else {
    list.innerHTML = html;
    list.scrollTop = scroll;
  }
  scheduleFeedDateHeaders();
  renderFilters();
  requestAnimationFrame(trackFeedReading);
}
function renderFavoritesAction() {
  const button = $("#clearFavoritesBtn");
  button.hidden = state.collection !== "favorites";
  button.disabled = state.removingFavorites || (state.favoritesTotal === 0 && !stateWrites.hasAny("favorite"));
  button.setAttribute("aria-busy", String(state.removingFavorites));
  button.innerHTML = icon("favoriteOff");
}
async function clearFavorites() {
  if (state.collection !== "favorites" || state.removingFavorites) return;
  state.removingFavorites = true;
  renderFavoritesAction();
  state.items.forEach(updateCard);
  readerActions();
  try {
    await stateWrites.settle();
    const data = await api("/api/news/clear-favorites", { method: "POST" });
    // Publish the result so older detail/status responses cannot restore a star.
    const ids = new Set(state.items.map(item => item.id));
    if (state.selected) ids.add(state.selected.id);
    for (const id of ids) stateWrites.publish(id, "favorite", { favorite_at: null });
    if (state.collection === "favorites") await loadFeed();
    await refreshBadges();
    toast(`已取消 ${data.updated} 篇收藏`);
  } catch (error) { toast(errorText(error)); }
  finally {
    state.removingFavorites = false;
    renderFavoritesAction();
    state.items.forEach(updateCard);
    readerActions();
  }
}
async function loadFeed(append = false) {
  if (state.collection === "reminders") return reminderCalendar.load();
  if (state.collection === "reports") return reports.load();
  if (state.collection === "topics") return topics.refresh();
  if (state.collection === "summaries") return summaries.load();
  if (state.collection === "notes") return loadIdeas();
  if (append && (state.loading || !state.more)) return;
  requestController?.abort();
  requestController = new AbortController();
  const sequence = ++state.sequence;
  const countsSnapshot = countSnapshot();
  const scope = filterCountScope();
  const previewKey = new URLSearchParams(feedParams()).toString();
  if (totalScope !== scope) { totalScope = scope; state.total = null; }
  if (!append) {
    const preview = feedPreviews.get(previewKey);
    const valid = preview && preview.version === stateWrites.version && Date.now() - preview.at < 30000;
    state.previewing = !!valid;
    state.items = valid ? structuredClone(preview.items) : [];
    state.batch = null;
    $("#newNewsNotice").hidden = true;
    state.dateCounts = null;
    state.dateCountsScope = "";
    state.page = 0;
    state.cursor = null;
    enteredCards.clear();
    clearTimeout(feedEndTimer);
    feedEndTimer = null;
    lastFeedScroll = 0;
    $("#feedCardList").scrollTop = 0;
  }
  const focusNext = append && document.activeElement?.id === "loadMoreBtn";
  state.loading = true;
  renderFeed(append ? [] : null);
  const params = new URLSearchParams({
    ...feedParams(),
    page: String(state.page + 1),
    include_facets: "1",
    view: "reader",
    feed_filters: "1",
  });
  if (append && state.batch !== null) params.set("batch", String(state.batch));
  if (append && state.cursor) {
    params.set("cursor_date", state.cursor.date_key);
    params.set("cursor_published_at", state.cursor.published_at);
    params.set("cursor_id", state.cursor.id);
  }
  const stateRead = beginStateRead();
  try {
    const data = await api(`/api/${state.query ? "search" : "news"}?${params}`, { signal: requestController.signal });
    if (sequence !== state.sequence) return;
    const invalidated = setRecommendationState(data.recommendation_state);
    if (invalidated && (append || state.category !== "recommended")) return loadFeed();
    state.batch = data.batch;
    state.feedLibrary = data.library;
    state.recommendationNotice = data.recommendation_notice;
    for (const item of data.items) stateRead.reconcile(item);
    if (!append) state.items = [];
    const known = new Set(state.items.map((item) => item.id));
    const added = data.items.filter(item => !known.has(item.id));
    state.items.push(...added);
    state.page = data.page;
    if (countsAreCurrent(countsSnapshot)) {
      state.dateCounts = data.date_counts || {};
      state.dateCountsScope = countScope();
      state.total = data.filter_total ?? data.total;
      state.categoryCounts = data.category_counts || null;
      state.recommendedCount = data.recommended_count ?? null;
      state.categoryCountsScope = scope;
    } else refreshBadges();
    state.more = data.has_more;
    state.cursor = data.next_cursor;
    state.loading = false;
    state.previewing = false;
    if (!append && countsAreCurrent(countsSnapshot)) {
      feedPreviews.delete(previewKey);
      feedPreviews.set(previewKey, {items: structuredClone(state.items), version: stateWrites.version, at: Date.now()});
      if (feedPreviews.size > 12) feedPreviews.delete(feedPreviews.keys().next().value);
    }
    if (state.selected)
      state.selected =
        state.items.find((item) => item.id === state.selected.id) ||
        state.selected;
    renderFeed(append ? added : null);
    if (focusNext && document.activeElement === document.body) {
      const next = added.length ? $(`#feedCardList [data-id="${CSS.escape(added[0].id)}"]`) : $("#loadMoreBtn");
      next?.focus({preventScroll:true});
    }
    readerActions();
    if (!state.selected && state.items.length && !singlePane.matches)
      selectNews(state.items[0], false);
    indexStatus.connectionFailed = false;
    renderIndexStatus();
    if (!append) void refreshBadges({ skipFeed: true });
  } catch (error) {
    if (error.name === "AbortError" || sequence !== state.sequence) return;
    state.loading = false;
    renderFeed(append ? [] : null);
    const node = document.createElement("li");
    node.className = "list-message error-state";
    node.textContent = errorText(error);
    const retry = document.createElement("button");
    retry.className = "btn-secondary";
    retry.textContent = "重试";
    retry.onclick = () => loadFeed(append);
    node.append(retry);
    $("#feedCardList").append(node);
    if (focusNext && document.activeElement === document.body) retry.focus({preventScroll:true});
    indexStatus.connectionFailed = true;
    renderIndexStatus();
  } finally { stateRead.finish(); }
}
const indexStatus = { connectionFailed: false };
let collectionStatus = null, collectionPolling = false;
function renderIndexStatus() {
  const data = collectionStatus;
  const last = data?.last_run;
  const failed = indexStatus.connectionFailed || data?.source_errors > 0 || !!data?.schedule_error || upstreamErrors.badgeData?.today_has_errors;
  const resultSeen = last?.id && last.id === upstreamErrors.badgeData?.alert_view?.seen_run;
  const result = {done:"完成",partial:"部分失败",failed:"失败"}[last?.status] || "待执行";
  const message = indexStatus.connectionFailed ? "新闻库连接失败，请重试"
    : data?.running ? "正在采集新闻…"
    : data?.schedule_error ? "交易日历未就绪，常规采集正常"
    : last ? `最近采集 ${new Date(last.finished_at || last.created_at).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai", month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false})}${resultSeen ? "" : " · " + result}`
    : data ? "尚未采集" : "正在连接新闻库…";
  $("#pipelineStatus").textContent = message;
  const dot = $("#upstreamErrorsBtn .pipeline-dot");
  dot.classList.toggle("failed", failed);
  dot.classList.toggle("syncing", !!data?.running);
}
function showNewNewsNotice(fresh = 0) {
  const newMatches = state.category === "recommended" && !state.more && state.categoryCountsScope === filterCountScope()
    ? Math.max(0, state.recommendedCount - state.items.filter(item => !item.read_at).length) : 0;
  $("#newNewsNotice").hidden = !fresh && !newMatches;
  if (fresh || newMatches) $("#newNewsCount").textContent = fresh ? `有 ${fresh} 条新新闻` : `有 ${newMatches} 条新推荐`;
}

async function pollCollection() {
  if (document.hidden || collectionPolling) return;
  collectionPolling = true;
  try {
    const data = await api("/api/collection");
    const previous = collectionStatus;
    collectionStatus = data;
    indexStatus.connectionFailed = false;
    renderIndexStatus();
    settings.updateCollectionStatus(data);
    void upstreamErrors.refreshRecords();
    const {failed=0, pending=0, running=0, ready=0, retry_wait=0} = data.counts;
    const publicationFailed = data.publication_failed || 0;
    if (previous && (previous.counts.failed !== failed || previous.counts.retry_wait !== data.counts.retry_wait
        || previous.publication_failed !== data.publication_failed || previous.last_run?.id !== data.last_run?.id
        || previous.last_run?.status !== data.last_run?.status)) void upstreamErrors.refreshBadge();
    const notice = $("#collectionTranslationNotice");
    const messages = [
      failed && `${failed} 条新闻已隔离，可在采集记录中单条重试`,
      publicationFailed && `${publicationFailed} 批新闻入库失败，待入库译文已保留`,
      retry_wait && `${retry_wait} 条新闻等待自动重试`,
      pending+running && `${pending+running} 条新闻正在翻译`,
      ready && `${ready} 条新闻已完成翻译，等待入库`,
    ].filter(Boolean);
    notice.hidden = !messages.length;
    $("#collectionTranslationText").textContent = messages.join("；");
    $("#retryCollectionTranslationBtn").hidden = !(failed || publicationFailed);
    $("#retryCollectionTranslationBtn").textContent = failed && publicationFailed ? "重试失败项" : failed ? "重试隔离新闻" : "重试入库";
    if (previous && (previous.batch !== data.batch || previous.source_errors !== data.source_errors)) {
      if (previous.batch !== data.batch) {
        invalidateSourceCatalog();
        void refreshClassification();
      }
      void refreshBadges();
      void upstreamErrors.refreshBadge();
    }
    if (state.batch !== null && !state.loading && ["feed","important","favorites","read_later"].includes(state.collection)) {
      if (Number.isSafeInteger(data.batch) && data.batch <= state.batch) {
        showNewNewsNotice();
        return;
      }
      const sequence = state.sequence, batch = state.batch, scope = countScope();
      const params = {...feedParams(), count_only:"1", after_batch:String(batch)};
      const fresh = await api(`${state.query ? "/api/search" : "/api/news"}?${new URLSearchParams({...params,feed_filters:"1"})}`);
      if (sequence === state.sequence && batch === state.batch && scope === countScope()) {
        showNewNewsNotice(fresh.total);
      }
    }
  } catch {
    indexStatus.connectionFailed = true;
    renderIndexStatus();
  } finally { collectionPolling = false; }
}
$("#viewNewNewsBtn").onclick = () => loadFeed();
$("#retryCollectionTranslationBtn").onclick = event => busy(event.currentTarget, async () => {
  await api("/api/collection/retry-translation", {method:"POST"});
  await pollCollection();
});
function refreshTopbar() {
  void pollCollection();
  void personalAssistant.refreshReplyNotice();
}
setInterval(refreshTopbar, 5000);
document.addEventListener("collection:changed", pollCollection);
window.addEventListener("focus", refreshTopbar);
document.addEventListener("visibilitychange", refreshTopbar);
let navSummary = null, totalScope = "", readCountsFrame;
const filterCountScope = () => JSON.stringify([state.collection, state.filter, state.source, state.query]);
const countScope = () => JSON.stringify([state.collection, state.filter, state.source, state.query, state.collection === "feed" ? state.category : "all"]);
const countSnapshot = () => ({ version: stateWrites.version, clean: !stateWrites.pending.size });
const countsAreCurrent = snapshot => snapshot.clean && !stateWrites.pending.size && snapshot.version === stateWrites.version;

function renderNavCounts() {
  if (!navSummary) return;
  for (const [id, value, unit, updates] of [
    ["unreadBadge", navSummary.feed_unread, "条未浏览", true],
    ["readLaterNavBadge", navSummary.read_later_unread, "条待阅读", true],
    ["topicsNavBadge", navSummary.topics_unseen, "个主题有更新", true],
    ["starredNavBadge", navSummary.favorites, "条收藏", false],
  ]) {
    const badge = document.getElementById(id), button = badge.closest("button");
    const count = Math.max(0, Number(value) || 0);
    badge.hidden = count === 0;
    badge.textContent = id === "topicsNavBadge" && count > 99 ? "99+" : count || "";
    button.classList.toggle("has-updates", updates && count > 0);
    const label = labels[button.dataset.collection];
    button.title = count ? `${label}，${count} ${unit}` : label;
    button.setAttribute("aria-label", button.title);
  }
  for (const [id, count, label] of [
    ["mobUnreadBadge", navSummary.feed_unread, "新闻流"],
    ["mobReadLaterBadge", navSummary.read_later_unread, "稍后再看"],
  ]) {
    const badge = $(`#${id}`);
    const unread = Math.max(0, Number(count) || 0);
    badge.hidden = unread === 0;
    badge.textContent = unread > 99 ? "99+" : unread || "";
    badge.closest("button").setAttribute("aria-label", unread ? `${label}，${unread} 条未读` : label);
  }
  state.favoritesTotal = navSummary.favorites;
  renderFavoritesAction();
}

function renderReadCounts() {
  readCountsFrame = null;
  renderNavCounts();
  // Updating only the count text preserves keyboard focus and the list position.
  if (state.collection !== "feed") return;
  renderFeedDateCounts();
  renderCategories();
  const chip = $('#feedColFeed .filter-chip.active[data-filter="unread"]');
  if (chip && (!state.loading || state.total !== null)) chip.textContent = `未读 (${state.total ?? "…"})`;
  const sources = sourceCountsByCollection.get("feed");
  if (!sources) return;
  const counts = new Map(sources.map(source => [source.key, source.count]));
  counts.set("all", sources.reduce((sum, source) => sum + source.count, 0));
  for (const button of $$("[data-source]", $("#sourceFilters"))) {
    const count = counts.get(button.dataset.source) || 0;
    let badge = $(".nav-badge", button);
    if (!count) { badge?.remove(); continue; }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "nav-badge";
      button.append(badge);
    }
    badge.textContent = count;
  }
}

function applyReadCountChange(id, patch) {
  const operation = readOperations.get(id);
  if (!operation || !Object.hasOwn(patch, "read_at")) return;
  const delta = Number(!patch.read_at) - Number(!operation.read_at);
  operation.read_at = patch.read_at;
  // Other collections may include sources hidden from the feed. Their counts
  // are reconciled by the server instead of guessing feed membership.
  if (!delta || !operation.fromFeed) return;
  if (navSummary) navSummary.feed_unread = Math.max(0, navSummary.feed_unread + delta);
  const sources = sourceCountsByCollection.get("feed");
  if (sources) {
    let source = sources.find(row => row.key === operation.source);
    if (!source) {
      source = { key: operation.source, label: operation.label, count: 0 };
      sources.push(source);
    }
    source.count = Math.max(0, source.count + delta);
  }
  if (state.collection === "feed" && state.filter === "unread" &&
      totalScope === filterCountScope() && state.total !== null &&
      (state.source === "all" || state.source === operation.source) &&
      (!state.query || state.query === operation.query))
    state.total = Math.max(0, state.total + delta);
  if (state.collection === "feed" && state.filter === "unread" &&
      state.categoryCountsScope === filterCountScope() && state.categoryCounts &&
      (state.source === "all" || state.source === operation.source) &&
      (!state.query || state.query === operation.query)) {
    if (operation.category)
      state.categoryCounts[operation.category] = Math.max(0, (state.categoryCounts[operation.category] || 0) + delta);
    if (operation.recommended && state.recommendedCount !== null)
      state.recommendedCount = Math.max(0, state.recommendedCount + delta);
  }
  if (state.collection === "feed" && state.filter === "unread" &&
      state.dateCountsScope === countScope() && state.dateCounts &&
      (state.source === "all" || state.source === operation.source) &&
      (state.category === "all" || state.category === operation.category || (state.category === "recommended" && operation.recommended)) &&
      (!state.query || state.query === operation.query))
    state.dateCounts[operation.date] = Math.max(0, (state.dateCounts[operation.date] || 0) + delta);
  if (!readCountsFrame) readCountsFrame = requestAnimationFrame(renderReadCounts);
}

function trackReadChange(item) {
  if (!readOperations.has(item.id))
    readOperations.set(item.id, {
      read_at: item.read_at, fromFeed: state.collection === "feed",
      source: sourceKey(item), label: item.source, query: state.query, category: item.category, recommended: item.recommended,
      date: newsDate(item),
    });
}
function setReadState(item, value, silent, source) {
  trackReadChange(item);
  return stateWrites.set(item, "read", value, silent, false, source).then(saved => {
    if (!stateWrites.has(item.id, "read")) readOperations.delete(item.id);
    return saved;
  });
}

let badgesTimer, badgesRunning = false, badgesPending = false, badgesNeedFeed = false;
const badgesWaiters = [];
function refreshBadges({ skipFeed = false } = {}) {
  badgesPending = true;
  badgesNeedFeed ||= !skipFeed;
  const promise = new Promise(resolve => badgesWaiters.push(resolve));
  // Throttle: new events do not push an already scheduled refresh further back.
  if (!badgesRunning && !badgesTimer) {
    badgesTimer = setTimeout(updateBadges, 120);
  }
  return promise;
}
async function updateBadges() {
  badgesTimer = null;
  // The visible counts already include pending reads. Reconcile only against
  // a settled snapshot, which cannot count the same read twice.
  if (stateWrites.pending.size || state.loading) {
    badgesTimer = setTimeout(updateBadges, 120);
    return;
  }
  badgesRunning = true;
  badgesPending = false;
  const needsFeed = badgesNeedFeed;
  badgesNeedFeed = false;
  const snapshot = countSnapshot();
  const feedSequence = state.sequence;
  const scope = filterCountScope();
  const dateScope = countScope();
  const params = new URLSearchParams({ ...feedParams(), count_only: "1", feed_filters: "1", include_facets: "1", date_counts: "1" });
  const hasFeed = needsFeed && hasNewsFeed(state.collection);
  const updateDates = data => {
    if (!countsAreCurrent(snapshot) || feedSequence !== state.sequence || dateScope !== countScope()) return;
    state.dateCounts = data.date_counts || {};
    state.dateCountsScope = dateScope;
    renderFeedDateCounts();
    renderCategories();
  };
  if (state.collection === "summaries") summaries.refreshScope();
  const sourcesCached = sourceGroups !== null;
  if (sourcesCached) void loadSources();
  try {
    await Promise.allSettled([
      api("/api/nav-summary?view=reader").then(data => {
        if (!countsAreCurrent(snapshot)) return;
        const catalogScope = JSON.stringify(data.summary.source_catalog_scope);
        if (sourcesCached && catalogScope && sourceCatalogScope !== catalogScope) invalidateSourceCatalog();
        sourceCatalogScope = catalogScope;
        navSummary = data.summary;
        renderNavCounts();
      }).finally(() => {
        if (!sourcesCached || sourceGroups === null) void loadSources();
      }),
      hasFeed ? api(`/api/${state.query ? "search" : "news"}?${params}`).then(count => {
        if (!countsAreCurrent(snapshot) || feedSequence !== state.sequence || scope !== filterCountScope()) return;
        totalScope = scope;
        state.total = count.filter_total ?? count.total;
        if (setRecommendationState(count.recommendation_state)) return loadFeed();
        state.categoryCounts = count.category_counts || null;
        state.recommendedCount = count.recommended_count ?? null;
        state.categoryCountsScope = scope;
        updateDates(count);
        if (state.category === "recommended" && !state.loading) showNewNewsNotice();
        renderFilters();
      }) : null,
    ]);
  } finally {
    badgesRunning = false;
    if (badgesPending) badgesTimer = setTimeout(updateBadges, 120);
    else badgesWaiters.splice(0).forEach(resolve => resolve());
  }
}
let sourcesSequence = 0;
let sourceGroups = null;
let sourceCatalogScope;
const sourceCountsByCollection = new Map();
const sourceCatalogByCollection = new Map();
function invalidateSourceCatalog() {
  sourcesSequence++;
  sourceGroups = null;
  sourceCatalogScope = undefined;
  sourceCatalogByCollection.clear();
}
async function loadSources() {
  const currentCollection = state.collection;
  if (researchCollections.has(currentCollection)) return;
  const collection = currentCollection, sequence = ++sourcesSequence;
  const readFilter = ["feed", "read_later"].includes(collection) ? "unread" : "all";
  const snapshot = countSnapshot();
  try {
    // Source availability covers the whole collection; badges still count unread items.
    const includeCatalog = readFilter === "unread" && !sourceCatalogByCollection.has(currentCollection);
    const data = await api(`/api/sources?collection=${collection}&read_filter=${readFilter}${includeCatalog ? "&include_catalog=1" : ""}${sourceGroups ? "" : "&source_groups=1"}`);
    if (sequence !== sourcesSequence || currentCollection !== state.collection) return;
    if (data.groups && countsAreCurrent(snapshot)) sourceGroups = data.groups;
    if (countsAreCurrent(snapshot)) sourceCountsByCollection.set(currentCollection, data.sources);
    if (data.catalog || readFilter === "all" || !sourceCatalogByCollection.has(currentCollection))
      sourceCatalogByCollection.set(currentCollection, data.catalog || data.sources);
    renderSources();
  } catch (error) {
    if (sequence !== sourcesSequence || currentCollection !== state.collection) return;
    $("#sourceFilters").textContent = errorText(error);
  }
}
function renderSources() {
  $("#sourceFilters").closest(".nav-section").hidden = researchCollections.has(state.collection);
  const groups = sourceGroups?.length ? sourceGroups : settings.saved?.feed_source_subkeys?.groups || [];
  const sourceCounts = sourceCountsByCollection.get(state.collection) || [];
  const showCount = ["feed", "read_later", "favorites"].includes(state.collection) && sourceCountsByCollection.has(state.collection);
  const counts = new Map(sourceCounts.map(source => [source.key, source]));
  const sources = groups.map(group => counts.get(group.source_key) || { key: group.source_key, label: group.label, count: 0 });
  for (const source of sourceCatalogByCollection.get(state.collection) || [])
    if (!sources.some(item => item.key === source.key)) sources.push({ ...source, count: counts.get(source.key)?.count || 0 });
  sources.unshift({key: "all", label: "全部来源", count: sourceCounts.reduce((n, s) => n + s.count, 0)});
  const list = $("#sourceFilters");
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.source : null;
  list.innerHTML = sources.map(({key, label, count}) => {
    const name = e(showCount ? `${label}，${count} 条新闻` : label);
    const selected = state.source === key;
    const mark = key === "all" ? `<span class="source-icon-badge all-sources" aria-hidden="true">${icon("sources")}</span>` : sourceBadge(key);
    const badge = showCount && count > 0 ? `<span class="nav-badge">${count}</span>` : "";
    return `<div class="source-row"><button class="source-filter-button ${selected ? "selected" : ""}" type="button" data-source="${e(key)}" title="${name}" aria-label="${name}" aria-pressed="${selected}"><span class="source-row-info">${mark}<span>${e(label)}</span></span>${badge}</button></div>`;
  }).join("");
  if (focused) list.querySelector(`[data-source="${CSS.escape(focused)}"]`)?.focus({preventScroll:true});
}
function switchCollection(collection, { restoreReader = true, restoreReminders = false } = {}) {
  if (!labels[collection]) return;
  if (mobileViewport.matches) personalAssistant.close();
  topics.deactivate();
  reports.deactivate();
  topics.reading = false;
  reports.reading = false;
  summaries.reading = false;
  reminderCalendar.reading = false;
  $("#reportReminderBackBtn").hidden = true;
  state.collectionSequence++;
  state.ideaSequence++;
  ideasController?.abort();
  clearTimeout(ideasSearchTimer);
  state.ideasLoading = false;
  settings.close({ restoreFocus: false });
  reminderCalendar.suspend();
  rememberReader();
  clearTimeout(detailTimer);
  state.detailSequence++;
  state.detailRequestSequence++;
  readerHighlights.hide();
  clearTimeout(feedEndTimer);
  feedEndTimer = null;
  if (collection !== "feed" && state.category === "recommended") state.category = "all";
  state.collection = collection;
  renderSources();
  state.filter = ["feed", "read_later"].includes(collection) ? "unread" : "all";
  state.sortOrder = "default";
  state.query = "";
  $("#feedSearchInput").value = "";
  $("#ideasSearchInput").value = "";
  state.sequence++;
  requestController?.abort();
  state.loading = false;
  closeNav();
  exitReader();
  const ideas = collection === "notes";
  const summary = collection === "summaries";
  const topic = collection === "topics";
  const report = collection === "reports";
  $("#feedColFeed").classList.toggle("active", hasNewsFeed(collection));
  $("#feedColReminders").classList.toggle("active", collection === "reminders");
  $("#feedColIdeas").classList.toggle("active", ideas);
  $("#feedColSummaries").classList.toggle("active", summary);
  $("#feedColTopics").classList.toggle("active", topic);
  $("#feedColReports").classList.toggle("active", report);
  syncDetailPanels();
  $$("[data-collection]").forEach((button) => {
    const active = button.dataset.collection === collection;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  if (collection === "reminders") {
    agent.suspend();
    reminderCalendar.open(!restoreReminders);
  } else if (report) {
    agent.suspend();
    reports.load();
  } else if (topic) {
    agent.suspend();
    topics.load();
  } else if (summary) {
    agent.suspend();
    clearTimeout(detailTimer);
    state.detailSequence++;
    summaries.load();
  } else if (ideas) {
    agent.suspend();
    if (state.idea) selectIdea(state.idea, false);
    loadIdeas();
  } else {
    loadFeed();
    if (restoreReader && state.selected && state.detail) {
      renderReader();
      $("#detailScrollArea").scrollTop = state.readerViews.get(state.selected.id)?.scroll || 0;
      agent.select(state.selected, state.detail.agent);
      pollDetail(state.selected, state.detailSequence);
    } else if (restoreReader && state.selected) selectNews(state.selected, false, false, { skipRemember: true });
  }
  renderFilters();
}
function readingArticle() {
  return (state.collection !== "reminders" || reminderCalendar.reading) && (state.collection !== "summaries" || summaries.reading) && (state.collection !== "reports" || reports.reading) && (state.collection !== "topics" || topics.reading) &&
    (state.collection !== "notes" || state.idea?.idea_type === "article_note");
}
function syncDetailPanels() {
  $("#detailPanelFeed").classList.toggle("active", readingArticle());
  $("#detailPanelIdeas").classList.toggle("active", state.collection === "notes" && !readingArticle());
  $("#detailPanelSummaries").classList.toggle("active", state.collection === "summaries" && !summaries.reading);
  $("#detailPanelTopics").classList.toggle("active", state.collection === "topics" && !topics.reading);
  $("#detailPanelReports").classList.toggle("active", state.collection === "reports" && !reports.reading);
  $("#detailPanelReminders").classList.toggle("active", state.collection === "reminders" && !reminderCalendar.reading);
  const reminderArticle = state.collection === "reminders" && reminderCalendar.reading;
  const reportArticle = state.collection === "reports" && reports.reading;
  const summaryArticle = state.collection === "summaries" && summaries.reading;
  $("#topicReaderBackBtn").hidden = !reminderArticle && !reportArticle && !summaryArticle && (state.collection !== "topics" || !topics.reading);
  $("#topicReaderBackBtn").textContent = reminderArticle ? "返回提醒" : reportArticle ? "返回日报" : summaryArticle ? "返回总结" : "返回主题";
  agent.setHome($(state.collection === "reports" && !reports.reading ? "#detailPanelReports" : "#detailPanelFeed"));
  $("#agentDock").hidden = state.collection === "reports" && !reports.reading ? !reports.details?.reader : !readingArticle() || !state.selected;
  syncMobileLayers();
}
function rememberReader() {
  if (!state.selected || !state.detail || !$("#detailPanelFeed").classList.contains("active")) return;
  state.readerViews.set(state.selected.id, { mode: state.bodyMode, scroll: $("#detailScrollArea").scrollTop });
}
async function selectNews(item, mobile = true, openedByUser = false, { skipRemember = false, notificationAgent = null, navigationCurrent = () => true, retryNotification = null, bodyMode } = {}) {
  if (!item) return;
  // Only opening an already-readable card completes it. Default selection and
  // a fetch finishing in the open reader must leave the article pending.
  const completeOnOpen = openedByUser && state.collection === "read_later" && readLaterState(item).phase === "ready";
  const readLaterAt = item.read_later_at;
  const openedLibrary = openedByUser && !state.previewing && state.collection === "feed" ? state.feedLibrary : null;
  const collectionSequence = state.collectionSequence;
  if (!skipRemember) rememberReader();
  clearTimeout(detailTimer);
  state.selected = item;
  state.detail = null;
  const view = state.readerViews.get(item.id);
  state.bodyMode = bodyMode || view?.mode || "translated";
  const sequence = ++state.detailSequence;
  const requestSequence = ++state.detailRequestSequence;
  renderFeed();
  renderReader();
  $("#detailScrollArea").scrollTop = 0;
  agent.select(item, null, { navigating: !!notificationAgent });
  if (mobile) enterReader();
  const stateRead = beginStateRead();
  try {
    const data = await api(`/api/news/${encodeURIComponent(item.id)}/detail?view=reader`);
    if (sequence !== state.detailSequence || requestSequence !== state.detailRequestSequence || !navigationCurrent()) return false;
    stateRead.reconcile(data, item.id);
    state.detail = data;
    updateDetailItem(item, data);
    renderReader();
    $("#detailScrollArea").scrollTop = view?.scroll || 0;
    renderFeed();
    if (completeOnOpen && collectionSequence === state.collectionSequence && state.collection === "read_later" &&
        !settings.open && !$("#feedView").inert && !document.hidden && !document.querySelector("dialog[open]") &&
        (!singlePane.matches || mobileReaderOpen()) && $("#detailPanelFeed").getClientRects().length &&
        item.read_later_at === readLaterAt && readLaterState(item).phase === "ready" &&
        (data.detail?.content?.trim() || data.ai?.body_zh?.trim()))
      void toggleState(item, "read_later", false, true, true);
    agent.select(item, notificationAgent || data.agent, { pin: !!notificationAgent });
    pollDetail(item, sequence);
    if (state.collection === "feed" && item.url)
      api("/api/reading-checkpoint", {
        method: "PUT",
        body: {
          scope: "feed",
          ...(openedLibrary && { opened_by_user: true, library: openedLibrary }),
          item_id: item.id,
          url: item.url,
          title: item.title,
        },
      }).catch(() => {});
    return true;
  } catch (error) {
    if (sequence !== state.detailSequence || requestSequence !== state.detailRequestSequence || !navigationCurrent()) return false;
    $("#detailContent").innerHTML =
      `<div class="list-message error-state">${e(errorText(error))}<button class="btn-secondary" id="retryReaderBtn" type="button">重新加载</button></div>`;
    $("#retryReaderBtn").onclick = retryNotification || (() => selectNews(item, false, openedByUser));
    if (notificationAgent) throw error;
    return false;
  } finally { stateRead.finish(); }
}
function pollDetail(item, sequence) {
  if (sequence !== state.detailSequence || state.selected?.id !== item.id) return;
  clearTimeout(detailTimer);
  if (
    !["pending", "running"].includes(state.detail?.detail_status) &&
    !["pending", "running"].includes(state.detail?.ai_status)
  )
    return;
  detailTimer = setTimeout(async () => {
    const requestSequence = ++state.detailRequestSequence;
    const stateRead = beginStateRead();
    try {
      const data = await api(`/api/news/${encodeURIComponent(item.id)}/detail?view=reader`);
      if (sequence !== state.detailSequence || requestSequence !== state.detailRequestSequence) return;
      stateRead.reconcile(data, item.id);
      const changed =
        data.archived_version !== state.detail.archived_version ||
        data.detail_status !== state.detail.detail_status ||
        data.ai_status !== state.detail.ai_status ||
        data.detail?.content !== state.detail.detail?.content ||
        data.ai?.conclusion_zh !== state.detail.ai?.conclusion_zh ||
        data.ai?.body_zh !== state.detail.ai?.body_zh;
      state.detail = data;
      updateDetailItem(item, data);
      if (changed) {
        renderReader();
        agent.select(item, data.agent);
        renderFeed();
      }
      pollDetail(item, sequence);
    } catch {
      if (sequence === state.detailSequence && requestSequence === state.detailRequestSequence)
        toast("正文状态刷新失败，可点击重新加载。");
    } finally { stateRead.finish(); }
  }, 3000);
}
function readerActions() {
  const item = state.selected;
  $$("[data-state]", $("#detailPanelFeed .detail-toolbar")).forEach(
    (button) => {
      button.disabled = !item || (button.dataset.state === "favorite" && state.removingFavorites);
      button.setAttribute("aria-busy", String(!!item && stateWrites.has(item.id, button.dataset.state)));
      button.classList.toggle("active", !!item?.[`${button.dataset.state}_at`]);
      button.setAttribute(
        "aria-pressed",
        String(!!item?.[`${button.dataset.state}_at`]),
      );
      if (button.dataset.state === "favorite") {
        const label = item?.favorite_at ? "取消收藏" : "收藏";
        $("span", button).textContent = label;
        button.title = `${label} (快捷键: f)`;
      }
    },
  );
  const url = safeURL(item?.url || "");
  $("#articleSourceLink").href = url || "#";
  $("#articleSourceLink").hidden = !item?.url || !url;
}
function renderReader() {
  agent.setHome($("#detailPanelFeed"));
  const notesFocus = researchNotes.captureFocus();
  $("#selectionPopover").classList.remove("show");
  readerActions();
  const item = state.selected,
    payload = state.detail;
  if (!item) {
    readerHighlights.mount(null, {});
    $("#detailContent").innerHTML =
      '<div class="reader-empty"><span class="empty-book">▤</span><h2>从一篇新闻开始</h2><p>选择左侧新闻，阅读正文、查看分析。</p></div>';
    $("#agentDock").hidden = true;
    agent.syncPlacement();
    return;
  }
  const detail = payload?.detail;
  const archived = !!payload?.archived_version;
  $("#agentDock").hidden = false;
  agent.syncPlacement();
  $("#detailPanelFeed .cache-label").textContent = pipelineLabel(payload);
  $("#detailPanelFeed .cache-label").title = $("#detailPanelFeed .cache-label").textContent;
  $("#detailPanelFeed .cache-time").textContent = detail?.fetched_at
    ? `${detail.fetched_at.slice(11, 16)} 抓取`
    : "";
  $("#detailPanelFeed .cache-pulse-dot").classList.toggle(
    "waiting",
    ["pending", "running"].includes(payload?.detail_status) || ["pending", "running"].includes(payload?.ai_status) || (!detail?.content && !archived),
  );
  const ai = payload?.ai;
  let points = [];
  try {
    const value = JSON.parse(ai?.key_points_zh || "[]");
    points = Array.isArray(value) ? value.filter(point => typeof point === "string" && point.trim()) : [];
  } catch {
    points = (ai?.key_points_zh || "").split("\n").filter(Boolean);
  }
  const bilingual = state.bodyMode === "bilingual";
  const body = ai?.body_zh || detail?.content;
  const hasContent = !!(detail?.content?.trim() || ai?.body_zh?.trim());
  const hasInsights = !!(ai?.conclusion_zh || points.length);
  const originalKind = sourceKey(item) === "x" ? "twitter_detail" : "original";
  const bodyKind = ai?.body_zh ? "ai_zh" : originalKind;
  const bilingualBody = bilingual ? readerBilingual(detail?.content, ai?.body_zh, originalKind) : null;
  const readingModes = hasContent ? `<div class="digest-mode-tabs" role="group" aria-label="正文语言"><button class="digest-mode-btn ${!bilingual ? "active" : ""}" data-body-mode="translated" aria-pressed="${!bilingual}" type="button">中文精读</button><button class="digest-mode-btn ${bilingual ? "active" : ""}" data-body-mode="bilingual" aria-pressed="${bilingual}" type="button">中英双语</button></div>` : "";
  let pointOffset = 0;
  const pointsHTML = points.map((point, i) => {
    const html = `<li class="digest-point-item" data-quote-paragraph="${i + 1}"><span class="point-index">${i + 1}</span><span>${readerInline(point, pointOffset)}</span></li>`;
    pointOffset += point.length;
    return html;
  }).join("");
  const savedNotes = payload?.notes || (payload?.note ? [{ ...payload.note, id: "legacy" }] : []);
  const pipelineError = (["failed", "skipped"].includes(payload?.detail_status) ? payload?.job?.last_error : "")
    || (payload?.ai_status === "failed" ? payload?.ai_job?.last_error : "");
  const thoughts = '<div id="researchNotesMount"></div>';
  const hasThoughts = hasContent || savedNotes.length || (payload && state.collection === "notes" && state.idea?.idea_type === "article_note");
  $("#detailContent").innerHTML =
    `<article class="article-header"><div class="article-meta-top"><div class="article-author-info">${sourceBadge(sourceKey(item))}<strong>${e(item.source || "未知来源")}</strong>${detail?.author ? ` · ${e(detail.author)}` : ""}</div><span>发布于 ${e(item.published_at || item.date || "日期未知")}</span></div><h1 class="article-title" id="articleMainTitle">${e(item.title)}</h1><div class="article-meta-bottom">${body ? `<span>估读：${Math.max(1, Math.ceil(body.length / 650))} 分钟</span>` : ""}${archived ? "" : `<button class="reader-action-btn reader-action-btn--meta" id="fetchArticleBtn" type="button" ${!payload || ["pending", "running"].includes(payload?.detail_status) || ["pending", "running"].includes(payload?.ai_status) ? "disabled" : ""}>${detail?.content ? "重译全文" : "抓取全文"}</button>`}${payload?.previous_version ? `<button class="reader-action-btn reader-action-btn--meta" data-news-version="previous_version" type="button">此前收录</button>` : ""}${payload?.latest_version ? `<button class="reader-action-btn reader-action-btn--meta" data-news-version="latest_version" type="button">同链接新闻</button>` : ""}${hasThoughts && !hasInsights ? '<button class="reader-action-btn" id="writeArticleThoughtBtn" type="button">写想法</button>' : ""}</div></article>
    ${archived ? `<p class="muted" role="status">${hasContent ? "此处保留的是该条目已保存的正文。" : "此条目未保存历史正文，请查看同链接新闻。"}</p>` : ""}
    ${!hasInsights && hasContent ? `<div class="digest-header">${readingModes}</div>` : ""}
    ${hasThoughts ? `<section class="digest-box ${hasInsights ? "" : "notes-only"}" aria-label="${hasInsights ? "本篇导读" : "阅读笔记"}" ${!hasInsights && !savedNotes.length && state.collection !== "notes" ? "hidden" : ""}>${hasInsights ? `<div class="digest-header"><div class="digest-badge">${icon("read")}<span>导读</span></div>${readingModes}</div>${ai?.conclusion_zh ? `<p class="digest-lead" data-highlight-kind="ai_conclusion_zh">${readerInline(ai.conclusion_zh)}</p>` : ""}${points.length ? `<ul class="digest-points" data-highlight-kind="ai_points_zh">${pointsHTML}</ul>` : ""}` : ""}${thoughts}</section>` : ""}
    ${bilingualBody?.notice ? `<p class="muted" role="status">${e(bilingualBody.notice)}</p>` : ""}
    ${hasContent ? `<div class="article-body" id="articleBodyContent" ${bilingual ? "" : `data-highlight-kind="${bodyKind}"`}>${bilingual ? bilingualBody.html : readerMarkdown(body)}</div>` : ""}
    ${detail?.media_images?.length ? `<div class="article-media">${detail.media_images.map((image) => (safeURL(image.cached_url || image.url) ? `<img src="${e(safeURL(image.cached_url || image.url))}" alt="${e(image.alt || "新闻配图")}" loading="lazy">` : "")).join("")}</div>` : ""}
    ${pipelineError ? `<div class="inline-error">${e(errorText({ error: pipelineError }))}</div>` : ""}`;
  researchNotes.mount($("#researchNotesMount"), item.id, savedNotes, notesFocus);
  readerHighlights.mount(item, { [originalKind]: detail?.content || "", ai_zh: ai?.body_zh || "", ai_conclusion_zh: ai?.conclusion_zh || "", ai_points_zh: points.join("") }, payload?.highlight_surfaces);
  const writeThought = $("#writeArticleThoughtBtn");
  if (writeThought) {
    writeThought.setAttribute("aria-controls", "researchNoteComposer");
    writeThought.onclick = () => researchNotes.toggle();
  }
  if (state.collection === "notes" && hasThoughts) {
    const jump = document.createElement("button");
    jump.type = "button";
    jump.className = "reader-action-btn";
    jump.textContent = "查看想法";
    jump.onclick = () => {
      if (!researchNotes.entries.length) researchNotes.open();
      else $(".research-notes").scrollIntoView({ block: "start", behavior: "instant" });
    };
    $(".article-meta-bottom").append(jump);
  }
  const sequence = state.detailSequence;
  for (const button of $$("[data-news-version]", $("#detailContent")))
    button.onclick = () => selectNews(payload[button.dataset.newsVersion], true, true);
  const fetchButton = $("#fetchArticleBtn");
  if (fetchButton) fetchButton.onclick = (event) =>
    busy(event.currentTarget, async () => {
      try {
        await api(`/api/news/${encodeURIComponent(item.id)}/detail/retry`, {
          method: "POST",
          body: detail?.content ? { mode: "ai" } : {},
        });
      } catch (error) {
        if ((error.code || error.message) === "news_version_archived" && sequence === state.detailSequence)
          await selectNews(item, false);
        throw error;
      }
      toast(detail?.content ? "翻译任务已提交" : "正文抓取已提交");
      if (sequence === state.detailSequence && readingArticle() && state.selected?.id === item.id)
        await selectNews(item, false);
    });
}
function toggleState(item, flag, force, silent = false, complete = false) {
  if (!item || !["important", "read_later", "favorite"].includes(flag) || (flag === "favorite" && state.removingFavorites)) return;
  let value = force ?? !item[`${flag}_at`];
  if (flag === "read_later" && item.archived_version && !item.detail_ready) {
    if (value) { toast("此条目未保存历史正文，请查看同链接新闻。"); return; }
  } else if (flag === "read_later" && force === undefined) {
    const { phase } = readLaterState(item, stateWrites.has(item.id, flag));
    if (phase === "running") {
      toast("正文正在抓取，完成后会进入全文待看");
      return;
    }
    complete = phase === "ready";
    value = !["ready", "pending"].includes(phase);
  }
  if (value) trackReadChange(item);
  return stateWrites.set(item, flag, value, silent, complete).then(saved => {
    if (!stateWrites.has(item.id, "read")) readOperations.delete(item.id);
    return saved;
  });
}
async function refreshStateDetail(id) {
  if (!readingArticle() || state.selected?.id !== id) return;
  const sequence = state.detailSequence;
  const requestSequence = ++state.detailRequestSequence;
  const stateRead = beginStateRead();
  try {
    const payload = await api(`/api/news/${encodeURIComponent(id)}/detail?view=reader`);
    if (state.selected?.id !== id || sequence !== state.detailSequence || requestSequence !== state.detailRequestSequence || stateWrites.has(id, "read_later")) return;
    stateRead.reconcile(payload, id);
    const item = state.selected;
    updateDetailItem(item, payload);
    state.detail = payload;
    renderReader();
    agent.select(item, payload.agent);
    pollDetail(item, sequence);
  } catch {
    if (state.selected?.id === id && sequence === state.detailSequence && requestSequence === state.detailRequestSequence)
      toast("标记已保存，正文状态刷新失败，可点击重新加载。");
  } finally { stateRead.finish(); }
}
function updateDetailItem(item, payload) {
  const patch = { detail_ready: payload.detail_ready ?? !!payload.detail?.content, detail_status: payload.detail_status, ai_status: payload.ai_status, ai_conclusion_zh: payload.ai?.conclusion_zh || "", has_note: payload.has_note, note_count: payload.notes?.length || 0 };
  for (const key of ["archived_version", "previous_item_id", "latest_item_id"])
    if (key in payload) patch[key] = payload[key];
  for (const flag of ["read", "important", "read_later", "read_later_done", "favorite"])
    if (Object.hasOwn(payload, `${flag}_at`)) patch[`${flag}_at`] = payload[`${flag}_at`];
  const loaded = state.items.find(row => row.id === item.id);
  let changed = false;
  for (const target of new Set([item, loaded, state.selected?.id === item.id ? state.selected : null])) {
    if (!target) continue;
    const wasPending = readLaterPending(target);
    Object.assign(target, patch);
    changed ||= wasPending !== readLaterPending(target);
  }
  updateCard(loaded || item);
  topics.updateItemState(item.id, patch);
  reports.updateItemState(item.id, patch);
  summaries.updateItemState(item.id, patch);
  if (state.selected?.id === item.id) readerActions();
  if (changed) refreshBadges();
}
let statusRefreshing = false;
setInterval(async () => {
  if (statusRefreshing || document.hidden || settings.open) return;
  const sourceItems = Object.values(state.collection === "reports" ? reports.details?.source_items || {} : state.collection === "summaries" ? summaries.detail?.source_items || {} : {});
  const candidates = [...new Map([...state.items,...sourceItems].map(item=>[item.id,item])).values()];
  const ids = candidates.filter(item => !item.archived_version && (["pending", "running"].includes(item.detail_status) || ["pending", "running"].includes(item.ai_status) || (item.read_later_at && !item.detail_ready && !["failed", "skipped", "canceled"].includes(item.detail_status)))).slice(0, 50).map(item => item.id);
  if (!ids.length) return;
  statusRefreshing = true;
  const feedSequence = state.sequence;
  const stateRead = beginStateRead();
  try {
    const data = await api(`/api/news/status?${new URLSearchParams({ ids: ids.join(","), view: "reader" })}`);
    if (feedSequence !== state.sequence) return;
    let changed = false;
    for (const row of data.items) {
      stateRead.reconcile(row);
      reports.updateItemState(row.id,row);
      summaries.updateItemState(row.id,row);
      const item = state.items.find(item => item.id === row.id);
      if (item) {
        const wasPending = readLaterPending(item);
        Object.assign(item, row);
        changed ||= wasPending !== readLaterPending(item);
        updateCard(item);
      }
    }
    if (changed) refreshBadges();
  } catch { /* The reader reports detailed fetch failures. Retry on the next tick. */ }
  finally { statusRefreshing = false; stateRead.finish(); }
}, 3000);
function pipelineLabel(payload) {
  if (!payload) return "正在读取正文…";
  if (payload.archived_version) return payload.detail?.content ? "历史条目 · 已保存正文" : "历史条目 · 未保存正文";
  if (payload.detail_status === "pending" && payload.job?.next_attempt_at) return "等待重试正文…";
  const fetchLabels = { pending: "等待抓取正文", running: "正文抓取中…", failed: "正文抓取失败", canceled: "正文抓取已取消", skipped: "正文抓取已跳过" };
  if (fetchLabels[payload.detail_status]) return fetchLabels[payload.detail_status];
  if (!payload.detail?.content) return "尚未抓取正文";
  return ({ pending: "全文就绪 · 等待翻译", running: "全文就绪 · 正文翻译中…", failed: "全文就绪 · 翻译失败", canceled: "全文就绪 · 翻译已取消", skipped: "全文就绪 · 翻译已跳过" })[payload.ai_status] || (payload.ai?.body_zh ? "全文就绪 · 翻译完成" : "全文就绪 · 尚未翻译");
}
const enteredCards = new Set();
let lastFeedScroll = 0, feedEndTimer;
function feedVisible() {
  return state.collection === "feed" && !settings.open && !$("#feedView").inert && !mobileReaderOpen() &&
    !document.hidden && !document.querySelector("dialog[open]") && $("#feedCardList").getBoundingClientRect().width > 0;
}
function resetFeedTracking() {
  enteredCards.clear();
  clearTimeout(feedEndTimer);
  feedEndTimer = null;
}
function markReadIds(ids) {
  const surface = state.query ? "search" : state.category === "recommended" ? "recommended" : "feed";
  const items = new Map(state.items.map(item => [item.id, item]));
  for (const id of ids) {
    const item = items.get(id);
    if (item && !item.read_at && !stateWrites.has(id, "read"))
      void setReadState(item, true, true, [enteredCards.has(id) ? "feed_scroll" : "feed_end", surface, state.feedLibrary].join(":"));
  }
}
function trackFeedReading() {
  if (!feedVisible() || state.previewing) return resetFeedTracking();
  const list = $("#feedCardList"), bounds = list.getBoundingClientRect();
  const down = list.scrollTop > lastFeedScroll;
  const ids = [];
  const items = new Map(state.items.map(item => [item.id, item]));
  for (const node of $$(".news-card", list)) {
    const id = node.dataset.id;
    if (items.get(id)?.read_at) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > bounds.top && rect.top < bounds.bottom) enteredCards.add(id);
    if (down && enteredCards.has(id) && rect.bottom <= bounds.top) ids.push(id);
  }
  lastFeedScroll = list.scrollTop;
  if (ids.length) markReadIds(ids);
  const end = $(".feed-end", list)?.getBoundingClientRect();
  const atEnd = !state.loading && !state.more && end && end.top < bounds.bottom && end.bottom > bounds.top;
  if (!atEnd) { clearTimeout(feedEndTimer); feedEndTimer = null; }
  else if (!feedEndTimer && state.items.some(item => !item.read_at)) {
    const sequence = state.sequence;
    const readingIds = state.items.filter(item => !item.read_at).map(item => item.id);
    feedEndTimer = setTimeout(() => {
      feedEndTimer = null;
      if (sequence === state.sequence && feedVisible() && !state.previewing && !state.loading && !state.more) {
        const rect = $(".feed-end", list)?.getBoundingClientRect();
        if (rect && rect.top < list.getBoundingClientRect().bottom && rect.bottom > list.getBoundingClientRect().top) markReadIds(readingIds);
      }
    }, 5000);
  }
}
async function markAllRead() {
  const later = state.collection === "read_later";
  if (!later && state.loading) return toast("新闻列表正在加载，请稍后再试");
  const params = feedParams(), sequence = state.sequence, scope = countScope();
  const sourceName = params.source_filter === "all" ? "全部来源"
    : $(`#sourceFilters [data-source="${CSS.escape(params.source_filter)}"] .source-row-info > span:last-child`)?.textContent || params.source_filter;
  const endpoint = later ? "/api/news/clear-read-later" : "/api/news/mark-all-read";
  if (params.q && state.batch != null) params.batch = state.batch;
  await stateWrites.settle();
  let body = params;
  if (!later || params.q) {
    if (!later) params.read_filter = "unread";
    const preview = await api(endpoint, {method:"POST", body:{...params, preview:true}});
    const changed = later ? "新闻范围已变化，请重新点击全部看完" : "新闻范围已变化，请重新点击全部已读";
    if (sequence !== state.sequence || scope !== countScope()) return toast(changed);
    if (!later) {
      if (!preview.total) return toast(`${sourceName}：当前范围没有未读新闻`);
      const sourceScope = params.source_filter === "all" ? sourceName : `「${sourceName}」`;
      const search = params.q ? `\n搜索条件：「${params.q}」` : "";
      const category = params.category !== "all" ? `\n新闻分类：「${categoryLabels[params.category]}」` : "";
      if (!await confirmAction({title:"全部标为已读", trigger:"#markAllReadBtn", message:`确认将${sourceScope}的 ${preview.total} 条${params.recommended ? "推荐未读新闻" : "未读新闻"}标为已读？${category}${search}\n包含当前范围内尚未加载的新闻。`, action:"全部标为已读"})) return;
      if (sequence !== state.sequence || scope !== countScope()) return toast(changed);
    }
    body = params.recommended ? {preview_id:preview.preview_id, recommended:params.recommended} : {preview_id:preview.preview_id};
  }
  const result = await api(endpoint, {method:"POST", body});
  await loadFeed();
  if (state.selected) await selectNews(state.selected, false);
  refreshBadges();
  toast(later ? "当前范围已全部看完" : `${sourceName}：已将 ${result.marked} 条新闻标为已读`);
}
let ideasController, ideasSearchTimer;
// Keep acknowledgements for this paging session so an older in-flight page
// cannot overwrite a save or resurrect a deleted card.
const ideaChanges = new Map();
const articleIdeaChanges = new Map();
function recordIdeaChange(id, idea) {
  ideaChanges.set(id, idea);
  const index = state.ideas.findIndex(row => row.idea_id === id);
  if (!idea) state.ideas = state.ideas.filter(row => row.idea_id !== id);
  else if (index >= 0) state.ideas[index] = idea;
  else state.ideas.unshift(idea);
}
function renderIdeaTagFilters() {
  const row = $("#ideaTagFilters");
  row.hidden = state.ideaType === "article" || !state.availableIdeaTags.length;
  const focusedTag = row.contains(document.activeElement) ? document.activeElement.dataset.ideaTag : undefined;
  const changed = updateMarkup(row, row.hidden ? "" : ["", ...state.availableIdeaTags].map(tag =>
    `<button type="button" data-idea-tag="${e(tag)}" class="filter-chip">${e(tag || "全部")}</button>`).join(""));
  for (const button of row.children) {
    const tag = button.dataset.ideaTag, selected = tag.toLowerCase() === state.ideaTag.toLowerCase();
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
    if (changed && tag === focusedTag) button.focus({preventScroll:true});
  }
}
async function refreshIdeaTags() {
  if (state.collection !== "notes") return;
  const revision = ideaCatalogRevision;
  try {
    const data = await api("/api/ideas?catalog_only=1&tags_revision=" + (ideaTagVersion ?? ""));
    if (state.collection !== "notes" || revision !== ideaCatalogRevision) return;
    if (standaloneIdeas.library && data.library !== standaloneIdeas.library) {
      ideaTagVersion = undefined;
      return loadIdeas();
    }
    updateIdeaCatalog(data.available_tags, true, data.tags_revision);
  } catch {}
}
function updateIdeaCatalog(tags, mutation = false, version) {
  if (version < ideaTagVersion) return;
  if (version !== undefined) ideaTagVersion = version;
  if (!Array.isArray(tags)) return;
  if (mutation) ideaCatalogRevision++;
  state.availableIdeaTags = tags;
  if (state.ideaTag && !tags.some(tag => tag.toLowerCase() === state.ideaTag.toLowerCase())) {
    state.ideaTag = "";
    if (state.collection === "notes") queueMicrotask(() => loadIdeas());
  }
  renderIdeaTagFilters();
}
function ideaScope() {
  return JSON.stringify([state.ideaType, state.ideaTag, $("#ideasSearchInput").value.trim()]);
}
async function loadIdeas({ append = false } = {}) {
  if (state.collection !== "notes" || append &&
      (state.ideasLoading || !state.ideasMore || state.ideasScope !== ideaScope())) return;
  ideasController?.abort();
  ideasController = new AbortController();
  const sequence = ++state.ideaSequence, catalogRevision = ideaCatalogRevision;
  if (!append) {
    ideaChanges.clear();
    articleIdeaChanges.clear();
    state.ideas = [];
    state.ideasPage = 0;
    state.ideasCursor = null;
    state.ideasMore = false;
    state.ideasScope = ideaScope();
  }
  state.ideasLoading = true;
  state.ideasError = null;
  const page = append ? state.ideasPage + 1 : 1;
  if (append) renderIdeasFooter();
  else {
    $("#ideasCardList").innerHTML = '<li class="list-message" role="status">正在读取想法…</li>';
    $("#ideasCardList").scrollTop = 0;
  }
  try {
    const type = state.ideaType === "standalone" ? "unlinked" : state.ideaType;
    const params = new URLSearchParams({type, cursor_mode: "1", page: String(page), per: "30", q: $("#ideasSearchInput").value.trim()});
    if (state.ideaTag) params.set("tag", state.ideaTag);
    if (append && state.ideasCursor) {
      params.set("cursor_id", state.ideasCursor.idea_id);
      params.set("cursor_updated_at", state.ideasCursor.updated_at);
    }
    const data = await api(`/api/ideas?${params}`, { signal: ideasController.signal });
    if (sequence !== state.ideaSequence || state.collection !== "notes") return;
    if (standaloneIdeas.library !== data.library) ideaTagVersion = undefined;
    standaloneIdeas.setLibrary(data.library);
    if (catalogRevision === ideaCatalogRevision) updateIdeaCatalog(data.available_tags, false, data.tags_revision);
    const known = new Set(state.ideas.map(idea => idea.idea_id));
    for (const row of data.items) {
      let idea = ideaChanges.has(row.idea_id) ? ideaChanges.get(row.idea_id) : row;
      const noteKey = articleIdeaChanges.has(row.idea_id) ? row.idea_id : row.url;
      if (idea?.idea_type === "article_note" && articleIdeaChanges.has(noteKey)) {
        const patch = articleIdeaChanges.get(noteKey);
        idea = patch && { ...idea, ...patch };
      }
      if (idea && !known.has(idea.idea_id)) {
        state.ideas.push(idea);
        known.add(idea.idea_id);
      }
    }
    state.ideasPage = data.page;
    state.ideasCursor = data.next_cursor;
    state.ideasMore = data.has_more;
    state.ideasLoading = false;
    renderIdeas();
    if (!state.idea && visibleIdeas().length && !singlePane.matches)
      selectIdea(visibleIdeas()[0], false);
    else if (!state.idea) { standaloneIdeas.select(null); syncDetailPanels(); }
    if (!append) void refreshBadges({ skipFeed: true });
  } catch (error) {
    if (error.name !== "AbortError" && sequence === state.ideaSequence && state.collection === "notes") {
      state.ideasError = { message: errorText(error), append };
      renderIdeas();
    }
  } finally {
    if (sequence === state.ideaSequence) {
      state.ideasLoading = false;
      renderIdeasFooter();
      requestAnimationFrame(loadMoreIdeasIfNeeded);
    }
  }
}
function matchesIdea(idea, query) {
  return (state.ideaType === "all" || idea.idea_type === `${state.ideaType}_note` ||
     (state.ideaType === "standalone" && idea.idea_type === "trend_note")) &&
    (!state.ideaTag || (idea.tags || []).some(tag => tag.toLowerCase() === state.ideaTag.toLowerCase())) &&
    (!query || `${idea.title} ${idea.note}`.toLowerCase().includes(query) || (idea.tags || []).some(tag => tag.toLowerCase().includes(query)));
}
function ideaCardTags(idea) {
  const tags = idea.tags || [];
  const labels = [idea.source || "独立", ...tags.slice(0, 3)];
  if (tags.length > 3) labels.push(`+${tags.length - 3}`);
  return labels.map(tag => `<span class="card-tag">${e(tag)}</span>`).join("");
}
function updateStandaloneCard(idea, previousId) {
  if (state.collection !== "notes") return;
  const card = $(`#ideasCardList [data-idea-id="${CSS.escape(previousId)}"]`);
  const visible = idea && matchesIdea(idea, $("#ideasSearchInput").value.trim().toLowerCase());
  if (card && visible && previousId === idea.idea_id) {
    $(".card-footer-left", card).innerHTML = ideaCardTags(idea);
    $(".news-card-title", card).textContent = standaloneTitle(idea);
    $(".news-card-snippet", card).textContent = idea.note;
    $(".news-card-meta > span", card).textContent = idea.updated_at?.slice(0, 16) || "";
  } else if (card || visible) renderIdeas();
}
function visibleIdeas() {
  const query = $("#ideasSearchInput").value.trim().toLowerCase();
  const drafts = standaloneIdeas.newDrafts;
  const localIds = new Set(drafts.map(idea => idea.idea_id));
  return [...drafts, ...state.ideas.filter(idea => !localIds.has(idea.idea_id))].filter(idea => matchesIdea(idea, query));
}
function renderIdeasFooter() {
  const list = $("#ideasCardList");
  let row = $(".load-more-row", list);
  if (!state.ideasMore) { row?.remove(); return; }
  if (!row) { row = document.createElement("li"); row.className = "load-more-row"; list.append(row); }
  row.innerHTML = state.ideasError?.append
    ? `<span role="status">${e(state.ideasError.message)}</span><button id="loadMoreIdeasBtn" class="btn-secondary" type="button">重试</button>`
    : `<button id="loadMoreIdeasBtn" class="btn-secondary" type="button" ${state.ideasLoading ? "disabled" : ""}>${state.ideasLoading ? "正在加载…" : "加载更多"}</button>`;
}
function renderIdeas() {
  const ideas = visibleIdeas(), list = $("#ideasCardList"), scroll = list.scrollTop;
  // Keep the visible card at the same offset even if an earlier card changes
  // height, is deleted, or a newly saved idea is inserted above it.
  const top = list.getBoundingClientRect().top;
  const visibleIds = new Set(ideas.map(idea => idea.idea_id));
  const anchor = [...list.querySelectorAll("[data-idea-id]")].find(card =>
    card.getBoundingClientRect().bottom > top && visibleIds.has(card.dataset.ideaId));
  const anchorId = anchor?.dataset.ideaId, offset = anchor?.getBoundingClientRect().top - top;
  if (state.ideasError && !state.ideasError.append && !ideas.length) {
    list.innerHTML = `<li class="list-message error-state">${e(state.ideasError.message)}<button id="retryIdeasBtn" class="btn-secondary" type="button">重试</button></li>`;
    return;
  }
  list.innerHTML = ideas.map(idea => {
    const article = idea.idea_type === "article_note";
    const latest = article ? idea.latest_note_preview || idea.note_preview : idea.note;
    return `<li class="news-card ${state.idea?.idea_id === idea.idea_id ? "active is-active" : ""}" data-idea-id="${e(idea.idea_id)}" tabindex="0"><div class="news-card-meta"><div class="meta-source-box"><span class="source-icon-badge idea">想</span>${e(idea.idea_context_label)}</div><span>${e(idea.updated_at?.slice(0, 16) || "")}</span></div><h3 class="news-card-title">${e(article ? idea.title : standaloneTitle(idea))}</h3><p class="news-card-snippet">${e(latest)}</p><div class="news-card-footer"><div class="card-footer-left">${ideaCardTags(idea)}</div>${article ? `<span class="note-badge" aria-label="${idea.note_count || 1} 条想法">${icon("note")} ${idea.note_count || 1}</span>` : ""}</div></li>`;
  }).join("") || `<li class="list-message">${$("#ideasSearchInput").value.trim() ? "没有匹配的想法，试试其他关键词。" : "暂无想法。点击“新想法”开始记录。"}</li>`;
  renderIdeasFooter();
  list.scrollTop = scroll;
  const restored = anchorId && $(`[data-idea-id="${CSS.escape(anchorId)}"]`, list);
  if (restored) list.scrollTop += restored.getBoundingClientRect().top - top - offset;
}
function nearListEnd(list) {
  return list.scrollTop + list.clientHeight >= list.scrollHeight - 250;
}
function loadMoreIdeasIfNeeded() {
  const list = $("#ideasCardList");
  if (state.collection === "notes" && !settings.open && !mobileReaderOpen() &&
      !state.ideasError && list.clientHeight && nearListEnd(list)) void loadIdeas({ append: true });
}
function selectIdea(idea, mobile = true) {
  if (!idea) return;
  rememberReader();
  state.idea = idea;
  readerHighlights.hide();
  syncDetailPanels();
  if (idea.idea_type === "article_note") {
    standaloneIdeas.select(null);
    selectNews(idea, mobile, false, { skipRemember: true });
  } else {
    clearTimeout(detailTimer);
    state.detailSequence++;
    state.detailRequestSequence++;
    agent.select(null, null);
    standaloneIdeas.select(idea);
    $("#ideaScrollArea").scrollTop = 0;
    if (mobile) enterReader();
  }
  renderIdeas();
}
function enterReader() {
  $("#mobileReaderBackBtn").setAttribute("aria-label", state.collection === "reminders" ? (reminderCalendar.reading ? "返回提醒" : "返回提醒列表") : state.collection === "topics" ? (topics.reading ? "返回主题" : "返回主题列表") : state.collection === "reports" ? (reports.reading ? "返回日报" : !$("#reportReminderBackBtn").hidden ? "返回提醒" : "返回报告列表") : state.collection === "summaries" ? (summaries.reading ? "返回总结" : "返回总结列表") : state.collection === "notes" ? "返回想法列表" : "返回新闻列表");
  if (singlePane.matches)
    $("#feedView").classList.add("mobile-reader-active");
  syncMobileLayers();
  trackFeedReading();
}
function exitReader() {
  standaloneIdeas.save();
  if (state.collection === "notes" && mobileReaderOpen() && standaloneIdeas.newDrafts.length) renderIdeas();
  if (state.collection === "reminders" && reminderCalendar.returnFromArticle()) return;
  if (state.collection === "reports" && reports.returnFromArticle()) return;
  if (state.collection === "reports" && !$("#reportReminderBackBtn").hidden) return returnToReminder();
  if (state.collection === "summaries" && summaries.returnFromArticle()) return;
  if (state.collection === "topics") {
    if (topics.returnFromArticle()) return;
    topics.leaveDetail();
  }
  const returnToCard = state.collection === "reminders" && mobileReaderOpen();
  resetEdgeSwipe();
  $("#feedView").classList.remove("mobile-reader-active");
  syncMobileLayers();
  if (returnToCard) $("#reminderScrollArea .news-card.is-active")?.focus({preventScroll:true});
  requestAnimationFrame(trackFeedReading);
  requestAnimationFrame(loadMoreIdeasIfNeeded);
}
function mobileReaderOpen() {
  return singlePane.matches && $("#feedView").classList.contains("mobile-reader-active");
}
function syncMobileLayers() {
  const open = mobileReaderOpen() && !settings.open;
  $("#mobileReaderBackBtn").hidden = !open;
  for (const list of $$("#feedColFeed, #feedColIdeas, #feedColSummaries, #feedColTopics, #feedColReports, #feedColReminders")) list.inert = open;
  for (const panel of $$("#feedView > .detail-panel:not(#detailPanelSettings)"))
    panel.inert = singlePane.matches && (!open || !panel.classList.contains("active"));
  if ($("#detailPanelReports").inert) reports.share.close();
  const settingsDetail = settings.open && $("#feedView").classList.contains("settings-detail-active");
  $("#feedColSettings").inert = singlePane.matches && settingsDetail;
  $("#detailPanelSettings").inert = singlePane.matches && !settingsDetail;
  agent.syncPlacement();
  topics.scheduleViewed();
}
let edgeSwipe = null;
function resetEdgeSwipe() {
  if (!edgeSwipe) return;
  edgeSwipe.listeners.abort();
  edgeSwipe.panel.classList.remove("is-swiping");
  edgeSwipe.panel.style.transition = "";
  edgeSwipe.panel.style.transform = "";
  edgeSwipe = null;
}
function canSwipeDetail(panel) {
  if (!singlePane.matches || !panel.classList.contains("active")) return false;
  if (panel.id === "detailPanelSettings")
    return settings.open && $("#feedView").classList.contains("settings-detail-active");
  return !settings.open &&
    $("#feedView").classList.contains("mobile-reader-active") &&
    !(["detailPanelFeed", "detailPanelReports"].includes(panel.id) && agent.open);
}
function bindEdgeBack(panel, enabled, back) {
  const canSwipe = () => enabled() && !panel.closest("[inert]") && !getSelection()?.toString();
  panel.addEventListener("touchstart", event => {
    if (!canSwipe()) return;
    resetEdgeSwipe();
    if (event.touches.length !== 1 ||
        event.target.closest('input,textarea,select,label,[role="combobox"],[contenteditable="true"],#agentDock,.topic-timeline')) return;
    const touch = event.touches[0];
    const edge = touch.clientX - panel.getBoundingClientRect().left;
    if (edge < 0 || edge > 40) return;
    const listeners = new AbortController();
    edgeSwipe = { panel, listeners, id: touch.identifier, x: touch.clientX, y: touch.clientY, dx: 0, dy: 0, horizontal: false };
    for (const target of new Set([event.target, panel])) {
      target.addEventListener("touchmove", move, { passive: false, signal: listeners.signal });
      target.addEventListener("touchend", end, { passive: false, signal: listeners.signal });
      target.addEventListener("touchcancel", resetEdgeSwipe, { passive: true, signal: listeners.signal });
    }
  }, { passive: true });
  function move(event) {
    if (event.defaultPrevented) return;
    const touch = event.touches[0];
    if (!canSwipe() || event.touches.length !== 1 || touch.identifier !== edgeSwipe.id) {
      resetEdgeSwipe();
      return;
    }
    const dx = touch.clientX - edgeSwipe.x, dy = touch.clientY - edgeSwipe.y;
    if (!edgeSwipe.horizontal) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (dx <= 0 || Math.abs(dy) > dx * 1.5) {
        resetEdgeSwipe();
        return;
      }
      edgeSwipe.horizontal = true;
      panel.classList.add("is-swiping");
    }
    if (!event.cancelable) { resetEdgeSwipe(); return; }
    event.preventDefault();
    edgeSwipe.dx = dx;
    edgeSwipe.dy = dy;
    const offset = Math.max(0, Math.min(dx, panel.clientWidth * 0.9));
    panel.style.transition = "none";
    panel.style.transform = `translateX(${offset}px)`;
  }
  function end(event) {
    const touch = Array.from(event.changedTouches || []).find(point => point.identifier === edgeSwipe.id);
    const dx = touch ? touch.clientX - edgeSwipe.x : edgeSwipe.dx;
    const dy = touch ? touch.clientY - edgeSwipe.y : edgeSwipe.dy;
    const finished = !event.changedTouches?.length || !!touch;
    const close = finished && !event.touches?.length && canSwipe() &&
      dx > 72 && dx > Math.abs(dy) * 1.5;
    if (event.cancelable && (edgeSwipe.horizontal || close)) event.preventDefault();
    resetEdgeSwipe();
    if (close) back();
  }
}
for (const panel of $$("#feedView > .detail-panel")) {
  bindEdgeBack(panel, () => canSwipeDetail(panel), panel.id === "detailPanelSettings" ? () => settings.showCategories() : exitReader);
}
bindEdgeBack(personalAssistant.panel, () => mobileViewport.matches && personalAssistant.chatVisible, () => personalAssistant.close(true));
bindEdgeBack(personalAssistant.preferences, () => mobileViewport.matches && personalAssistant.open && !personalAssistant.preferences.hidden, () => personalAssistant.backToChat());
singlePane.addEventListener("change", event => {
  resetEdgeSwipe();
  if (singlePane.matches && !mobileViewport.matches && !event.detail.restorePanels) {
    if (settings.open) {
      $("#feedView").classList.add("settings-detail-active");
    } else {
      const selected = readingArticle() ? state.selected : {
        notes: state.idea,
        reports: reports.selected,
        summaries: summaries.selected,
        topics: topics.selected || topics.page === "new",
        reminders: reminderCalendar.detail.item,
      }[state.collection];
      if (selected) return enterReader();
    }
  }
  syncMobileLayers();
});
function openNav() {
  if (!mobileViewport.matches) return;
  $("#leftNavDrawer").inert = false;
  $("#leftNavDrawer").classList.add("drawer-open");
  $("#navDrawerBackdrop").classList.add("active");
  $("#openNavBtn").setAttribute("aria-expanded", "true");
  $(".drawer-close-btn").focus({preventScroll:true});
}
function closeNav() {
  const nav = $("#leftNavDrawer");
  if (mobileViewport.matches && nav.contains(document.activeElement)) $("#openNavBtn").focus({preventScroll:true});
  nav.inert = mobileViewport.matches;
  $("#leftNavDrawer").classList.remove("drawer-open");
  $("#navDrawerBackdrop").classList.remove("active");
  $("#openNavBtn").setAttribute("aria-expanded", "false");
}
function shortcutsDialog(open) {
  const dialog = $("#shortcutsModal");
  dialog.classList.toggle("show", open);
  dialog.inert = !open;
  if (open) {
    lastFocus = document.activeElement;
    $("button", dialog).focus();
  } else lastFocus?.focus();
}
$("#keyboardHelpBtn").onclick = () => shortcutsDialog(true);

// Delegated handlers keep the dynamic cards and editor actions on one state source.
document.addEventListener("click", (event) => {
  const button = event.target.closest("button,a,input");
  if (button?.dataset.collection) switchCollection(button.dataset.collection);
  if (button?.dataset.filter) {
    if (state.filter !== button.dataset.filter) state.sortOrder = "default";
    state.filter = button.dataset.filter;
    if (state.filter !== "unread" && state.category === "recommended") state.category = "all";
    loadFeed();
  }
  if (button?.dataset.category) {
    state.category = button.dataset.category;
    loadFeed();
  }
  if (button?.hasAttribute("data-idea-tag")) {
    state.ideaTag = button.dataset.ideaTag;
    renderIdeaTagFilters();
    loadIdeas();
  }
  if (button?.dataset.ideaType) {
    state.ideaType = button.dataset.ideaType;
    if (state.ideaType === "article") state.ideaTag = "";
    renderFilters();
    loadIdeas();
  }
  if (button?.dataset.source) {
    if (settings.open || researchCollections.has(state.collection)) switchCollection("feed");
    state.source = button.dataset.source;
    renderSources();
    closeNav();
    loadFeed();
  }
  if (button?.dataset.state && button.closest("#feedCardList, #detailPanelFeed .detail-toolbar")) {
    const id = button.closest("[data-id]")?.dataset.id;
    toggleState(
      id ? state.items.find((x) => x.id === id) : state.selected,
      button.dataset.state,
    );
  }
  if (button?.dataset.bodyMode) {
    state.bodyMode = button.dataset.bodyMode;
    renderReader();
    $(`[data-body-mode="${state.bodyMode}"]`, $("#detailContent"))?.focus({ preventScroll: true });
  }
  if (button?.dataset.closeShortcuts !== undefined) shortcutsDialog(false);
  if (button?.id === "openRecommendationSettings") void settings.show(state.recommendationNotice?.section || "recommendations");
  if (button?.id === "loadMoreBtn") loadFeed(true);
  if (button?.id === "retryIdeasBtn") loadIdeas();
  if (button?.id === "loadMoreIdeasBtn") loadIdeas({append: true});
  if (button?.id === "newIdeaBtn")
    selectIdea(standaloneIdeas.newIdea());
  const card = event.target.closest("#feedCardList [data-id]");
  if (card && !button)
    selectNews(state.items.find((item) => item.id === card.dataset.id), true, true);
  const ideaCard = event.target.closest("[data-idea-id]");
  if (ideaCard)
    selectIdea(
      state.ideas.find((idea) => idea.idea_id === ideaCard.dataset.ideaId) || standaloneIdeas.drafts.get(ideaCard.dataset.ideaId)?.item,
    );
});
document.addEventListener("change", (event) => {
  const input = event.target;
  if (input.dataset.sourceKey)
    busy(null, () =>
      settings.toggleSource(input.dataset.sourceKey, input.checked),
    );
});
const feedSearch = new ListSearch({
  column: $("#feedColFeed"), label: "新闻搜索",
  onCollapse: () => {
    const input = $("#feedSearchInput");
    if (!state.query && !input.value && searchTimer === undefined) return;
    clearTimeout(searchTimer);
    searchTimer = undefined;
    state.query = "";
    input.value = "";
    void loadFeed();
  },
});
$("#feedSearchInput").addEventListener("input", (event) => {
  state.query = event.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = undefined;
    void loadFeed();
  }, 250);
});
$("#ideasSearchInput").addEventListener("input", () => {
  clearTimeout(ideasSearchTimer);
  ideasController?.abort();
  state.ideaSequence++;
  state.ideasLoading = false;
  ideasSearchTimer = setTimeout(() => loadIdeas(), 250);
});
$("#feedCardList").addEventListener("scroll", () => {
  scheduleFeedDateHeaders();
  trackFeedReading();
  const list = $("#feedCardList");
  if (nearListEnd(list) && list.scrollHeight > list.clientHeight)
    loadFeed(true);
});
$("#ideasCardList").addEventListener("scroll", loadMoreIdeasIfNeeded, { passive: true });
new ResizeObserver(loadMoreIdeasIfNeeded).observe($("#ideasCardList"));
new ResizeObserver(scheduleFeedDateHeaders).observe($("#feedCardList"));
$("#sortNewsBtn").onclick = () => { state.sortOrder = state.sortOrder === "default" ? "reverse" : "default"; loadFeed(); };
$("#markAllReadBtn").onclick = event => busy(event.currentTarget, markAllRead);
document.addEventListener("visibilitychange", trackFeedReading);
const feedLayerObserver = new MutationObserver(() => {
  if (state.collection === "feed") trackFeedReading();
});
for (const node of [$("#feedView"), ...$$("dialog")])
  feedLayerObserver.observe(node, {attributes:true, attributeFilter:["open", "inert"]});
function syncVisibleCounts() {
  if (document.hidden) return;
  refreshBadges();
}
document.addEventListener("visibilitychange", syncVisibleCounts);
window.addEventListener("focus", () => {
  syncVisibleCounts();
  void refreshIdeaTags();
  if (!classification.refreshing) void classification.refresh();
  if (!tasks.refreshing) void tasks.refresh();
});
setInterval(syncVisibleCounts, 30000);
$("#clearFavoritesBtn").onclick = clearFavorites;
for (const [key, control] of Object.entries(appearanceControls)) {
  control.value = document.documentElement.dataset[key] || control.value;
  control.onchange = () => {
    document.documentElement.dataset[key] = control.value;
    persist(key === "theme" ? "newsreader_workbench_theme_mode" : "newsreader_workbench_font_size", control.value);
    if (key === "fontSize") scheduleFeedDateHeaders();
    settings.appearanceChanged(key, control.value);
    selects.refresh(control.parentElement);
  };
}
selects.refresh();
$("#leftNavSettingsBtn").onclick = () => settings.toggle();
$("#openNavBtn").onclick = openNav;
$(".drawer-close-btn").onclick = closeNav;
$("#navDrawerBackdrop").onclick = closeNav;
$$(".mobile-back-btn").forEach((button) => (button.onclick = exitReader));
$("#shortcutsModal").onclick = (event) => {
  if (event.target.id === "shortcutsModal") shortcutsDialog(false);
};

document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (reports.popover.open || reports.share.open || personalAssistant.actions.share.open || document.querySelector("#appConfirmDialog[open]") || summaries.modal.open || upstreamErrors.open || !notifications.panel.hidden || !tasks.panel.hidden) return;
  if ($("#shortcutsModal").classList.contains("show")) {
    if (event.key === "Escape") shortcutsDialog(false);
    else focusTrap(event, $("#shortcutsModal"));
    return;
  }
  if (
    $("#leftNavDrawer").classList.contains("drawer-open") &&
    event.key === "Tab"
  ) {
    focusTrap(event, $("#leftNavDrawer"));
    return;
  }
  if (
    $("#leftNavDrawer").classList.contains("drawer-open") &&
    event.key === "Escape"
  ) {
    closeNav();
    return;
  }
  const inAssistant = mobileViewport.matches || personalAssistant.panel.contains(event.target);
  if (event.key === "Escape" && inAssistant && personalAssistant.chatVisible && personalAssistant.actions.active) {
    event.preventDefault();
    personalAssistant.actions.setActive(false, null, true);
    return;
  }
  const action = keyboard.action(event, personalAssistant.panel.contains(event.target));
  if (action === "personalAssistant") {
    event.preventDefault();
    if (!event.repeat) personalAssistant.toggle();
    return;
  }
  if (personalAssistant.open && inAssistant) {
    if (event.key === "Escape" && !personalAssistant.preferences.hidden) {
      event.preventDefault();
      personalAssistant.backToChat();
    }
    return;
  }
  if (action === "help") {
    event.preventDefault();
    shortcutsDialog(true);
    return;
  }
  if (settings.open) {
    settings.handleKey(event);
    return;
  }
  if (event.key === "Escape") {
    closeNav();
    const dismissingArticleChat = agent.conversationVisible;
    agent.collapse();
    if (!dismissingArticleChat) exitReader();
    $("#selectionPopover").classList.remove("show");
    return;
  }
  if (
    event.target.closest('input,textarea,select,[role="combobox"],[contenteditable="true"]') ||
    event.isComposing
  )
    return;
  if (action === "settings") {
    event.preventDefault();
    settings.toggle();
  } else if (state.collection === "reminders" && (!reminderCalendar.reading || ["search","next","prev"].includes(action))) {
    return;
  } else if (action === "agent" && state.collection === "reports" && reports.details?.reader) {
    event.preventDefault(); agent.toggle();
  } else if (state.collection === "reports" && !reports.reading) {
    reports.handleKey(event, action);
  } else if (state.collection === "summaries" && !summaries.reading) {
    summaries.handleKey(event, action);
  } else if (action === "search") {
    event.preventDefault();
    if (state.collection === "summaries") {
      summaries.returnFromArticle();
      if (singlePane.matches) exitReader();
      summaries.handleKey(event, action);
    } else if (state.collection === "topics") {
      if (singlePane.matches) { topics.returnFromArticle(); exitReader(); }
      topics.search.setOpen(true, true);
    } else if (state.collection === "notes") $("#ideasSearchInput").focus();
    else {
      if (singlePane.matches) exitReader();
      feedSearch.setOpen(true, true);
    }
  } else if (state.collection === "topics" && !topics.reading) {
    return;
  } else if (action === "agent" && readingArticle()) {
    event.preventDefault();
    agent.toggle();
  } else if (["important", "read_later", "favorite"].includes(action) && readingArticle()) {
    event.preventDefault();
    toggleState(state.selected, action);
  } else if (["previous", "next"].includes(action) && state.collection === "notes") {
    event.preventDefault();
    const ideas = visibleIdeas(), index = ideas.findIndex(idea => idea.idea_id === state.idea?.idea_id);
    const next = ideas[Math.max(0, Math.min(ideas.length - 1, index + (action === "next" ? 1 : -1)))];
    if (next) {
      selectIdea(next, false);
      $(`[data-idea-id="${CSS.escape(next.idea_id)}"]`)?.scrollIntoView({ block: "nearest" });
    }
  } else if (["previous", "next"].includes(action) && !["notes", "topics", "summaries"].includes(state.collection)) {
    event.preventDefault();
    const index = state.items.findIndex(
      (item) => item.id === state.selected?.id,
    );
    const next =
      state.items[
        Math.max(
          0,
          Math.min(state.items.length - 1, index + (action === "next" ? 1 : -1)),
        )
      ];
    if (next) {
      selectNews(next, false, true);
      $(`[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({
        block: "nearest",
      });
    }
  } else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && event.target.matches("[data-id]"))
    selectNews(state.items.find((item) => item.id === event.target.dataset.id), true, true);
  else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && event.target.matches("[data-idea-id]"))
    selectIdea(
      state.ideas.find((idea) => idea.idea_id === event.target.dataset.ideaId) || standaloneIdeas.drafts.get(event.target.dataset.ideaId)?.item,
    );
});
window.addEventListener("beforeunload", (event) => {
  const dirty = standaloneIdeas.dirty || researchNotes.dirty || topics.dirty;
  if (dirty || settings.hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
$("#navFeedBtn").setAttribute("aria-current", "page");
for (const button of $$(".nav-item[data-collection]")) {
  button.title = labels[button.dataset.collection];
  button.setAttribute("aria-label", button.title);
}
closeNav();
syncMobileLayers();
mobileViewport.addEventListener("change", closeNav);
singlePane.addEventListener("change", () => {
  if (singlePane.matches || settings.open) return;
  if (state.collection === "reminders") {
    if (reminderCalendar.data) reminderCalendar.reconcile();
  } else if (state.collection === "reports") {
    if (!reports.selected && reports.entries.length) reports.select(reports.entries[0].id);
  } else if (state.collection === "summaries") {
    if (!summaries.selected && summaries.entries.length) summaries.select(summaries.entries[0].id);
  } else if (state.collection === "notes") {
    if (!state.idea && state.ideas.length) selectIdea(state.ideas[0]);
  } else if (state.collection === "topics") {
    if (!topics.selected && topics.page !== "new" && topics.visibleEntries().length) topics.select(topics.visibleEntries()[0].id, false);
  } else if (hasNewsFeed(state.collection) && !state.selected && state.items.length) selectNews(state.items[0], false);
});
state.loading = true;
renderFeed();
renderReader();
// Give the visible page priority. Settings/model catalogs and research lists
// are loaded by their own panels when opened.
loadFeed().then(() => {
  void refreshClassification();
  refreshTopbar();
  browserPush.start({open:openPushTarget, viewedReplies:viewedPushReplies,
    canOpen:() => !(standaloneIdeas.dirty || researchNotes.dirty || topics.dirty || settings.hasUnsavedChanges())});
});
api("/api/version")
  .then((data) => {
    const version = data.version || data.current_version;
    if (version) {
      $(".brand-version").textContent = String(version).startsWith("v")
        ? version
        : `v${version}`;
      document.title = `News Reader ${$(".brand-version").textContent}`;
    }
  })
  .catch(() => {});
