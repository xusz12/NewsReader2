import { editIdeaTags } from "./idea-tags.js";
import { confirmAction } from "./confirm-dialog.js";
import { $, api, escapeHTML as e, errorText, toast, copyText, markdown, requestId } from "./ui.js";
const saveDelay = 700, maxSaveDelay = 5000;
const pendingKey = "nr_pending_standalone_ideas";
const draftPrefix = "standalone:draft:";
let editorModule;
const loadEditor = () => editorModule ||= import("./vendor/idea-markdown-editor.js?v=0.0.15-md1").catch(error => {
  editorModule = null;
  throw error;
});

const markdownExamples = [
  ["标题", "## 标题"],
  ["粗体", "**粗体文字**"],
  ["斜体", "*斜体文字*"],
  ["无序列表", "- 列表内容"],
  ["有序列表", "1. 列表内容"],
  ["引用", "> 引用内容"],
  ["行内代码", "`代码`"],
  ["链接", "[链接文字](https://example.com)"],
  ["代码块", "```\n代码内容\n```"],
];

export const standaloneTitle = idea =>
  idea.title?.trim() || idea.note?.trim().split("\n")[0].replace(/^#+\s*/, "").slice(0, 120) || "独立想法";

// Each editor keeps its own draft and request state when the reader is reused.
export class StandaloneIdeas {
  constructor({ onSaved, onDeleted, onQuote, onDraftChange, onSelect, catalog }) {
    this.onSelect = onSelect;
    this.catalog = catalog;
    this.onSaved = onSaved;
    this.onDeleted = onDeleted;
    this.onDraftChange = onDraftChange;
    this.drafts = new Map();
    this.pending = new Set();
    this.markdownHelpOpen = true;
    this.element = $("#ideaDetailBody");
    this.element.addEventListener("focusin", () => this.updateHelpVisibility());
    this.element.addEventListener("focusout", () => {
      // Wait for the next control (including a reference example) to receive focus.
      requestAnimationFrame(() => this.updateHelpVisibility());
    });
    this.element.addEventListener("input", event => {
      const draft = this.current;
      if (!draft || event.target.id !== "ideaTitle") return;
      draft.title = event.target.value;
      this.edited(draft);
    });
    this.element.addEventListener("compositionstart", () => {
      if (this.current) this.current.composing = true;
    });
    this.element.addEventListener("compositionend", () => {
      if (!this.current) return;
      this.current.composing = false;
      if (this.pending.has(this.current)) this.schedule(this.current);
    });
    this.element.addEventListener("click", async event => {
      const button = event.target.closest("[data-markdown-example]");
      if (!button) return;
      const [label, snippet] = markdownExamples[Number(button.dataset.markdownExample)];
      const copied = await copyText(snippet);
      if (!copied && button.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(button.querySelector("code"));
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      toast(copied ? `已复制${label}语法，可粘贴到编辑区` : "无法自动复制，请选中示例手动复制");
    });
    $("#quoteIdeaBtn").onclick = () => {
      const draft = this.current;
      if (!draft || draft.deleting) return;
      const quoteText = draft.note.trim() ? draft.note : draft.title.trim();
      if (!quoteText) return;
      onQuote({
        item_id: draft.item.idea_id.startsWith(draftPrefix) ? "standalone:draft" : draft.item.idea_id,
        title: standaloneTitle(draft), url: "", quote_text: quoteText, quote_source: "idea", quote_paragraph: null,
      });
    };
    $("#deleteIdeaBtn").onclick = () => this.remove();
    $("#detailPanelIdeas").addEventListener("keydown", event => {
      if (event.isComposing || this.editor?.view.composing || this.current?.item.idea_type !== "standalone_note") return;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        this.save();
      }
    });
    this.restorePending();
    window.addEventListener("online", () => this.flushPending());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.flushPending();
    });
    window.addEventListener("pagehide", () => this.flushPending());
    this.render();
  }
  newIdea() {
    return { library: this.library, idea_id: draftPrefix + requestId(), idea_type: "standalone_note", idea_context_label: "独立想法", title: "", note: "", tags: [] };
  }
  changed(draft) {
    return draft.item.idea_type === "standalone_note" &&
      (draft.title.trim() !== (draft.item.title || "").trim() || draft.note.trim() !== (draft.item.note || "").trim() ||
       JSON.stringify(draft.tags) !== JSON.stringify(draft.item.tags || []));
  }
  edited(draft) {
    if (draft.conflict) {
      this.checkpoint();
      this.updateControls();
      return;
    }
    draft.error = "";
    draft.blocked = false;
    draft.retryDelay = 0;
    if (this.changed(draft) || draft.unconfirmed) {
      this.pending.add(draft);
      this.checkpoint();
      if (!draft.item.standalone_id && !draft.title.trim() && !draft.note.trim()) this.onDraftChange(draft.item.idea_id);
      draft.deadline ??= Date.now() + maxSaveDelay;
      this.schedule(draft);
    } else if (this.pending.delete(draft)) {
      clearTimeout(draft.timer);
      draft.deadline = null;
      this.checkpoint();
      if (!draft.item.standalone_id) this.onDraftChange(draft.item.idea_id);
    }
    this.updateControls();
  }
  schedule(draft, delay = Math.min(saveDelay, (draft.deadline ?? Infinity) - Date.now())) {
    clearTimeout(draft.timer);
    if (!draft.saving && !draft.deleting && !draft.confirming && !draft.composing && !draft.blocked)
      draft.timer = setTimeout(() => this.save(draft), Math.max(0, delay));
  }
  checkpoint() {
    const rows = [...this.pending].map(({ item, title, note, tags, unconfirmed, conflict, error }) => ({ item, title, note, tags, unconfirmed, conflict, error }));
    const snapshot = rows.length ? JSON.stringify(rows) : "";
    if (snapshot === this.lastCheckpoint) return;
    try {
      if (snapshot) sessionStorage.setItem(pendingKey, snapshot);
      else sessionStorage.removeItem(pendingKey);
      this.lastCheckpoint = snapshot;
      this.storageError = "";
    } catch {
      this.storageError = "浏览器无法暂存草稿，请在保存完成前保持此页面打开。";
    }
  }
  restorePending() {
    try {
      this.lastCheckpoint = sessionStorage.getItem(pendingKey) || "";
      for (const draft of JSON.parse(this.lastCheckpoint || "[]")) {
        if (draft?.item?.idea_type !== "standalone_note" || typeof draft.title !== "string" || typeof draft.note !== "string") continue;
        draft.tags ??= draft.item.tags || [];
        if (!draft.item.edit_base?.library && !draft.item.library) {
          draft.conflict = {};
          draft.error = "旧草稿无法确认来源，请核对后另存副本。";
        }
        draft.blocked = Boolean(draft.conflict);
        this.drafts.set(draft.item.idea_id, draft);
        this.pending.add(draft);
        this.schedule(draft);
      }
    } catch {}
  }
  flushPending() {
    this.checkpoint();
    for (const draft of this.pending) this.save(draft);
  }
  setLibrary(library) {
    if (!library || this.library === library) return;
    this.library = library;
    for (const draft of this.pending) {
      if (!this.inLibrary(draft)) continue;
      this.drafts.set(draft.item.idea_id, draft);
      if (!draft.item.standalone_id && !draft.conflict) draft.item.library ??= library;
      this.schedule(draft);
    }
    this.checkpoint();
    if ([...this.pending].some(d => !this.inLibrary(d))) toast("另一个新闻库有未保存的草稿，切回原库后可继续编辑");
    if (this.current && !this.inLibrary(this.current)) this.select(null);
  }
  inLibrary({item}) {
    const library = item.edit_base?.library || item.library;
    return !library || !this.library || library === this.library;
  }
  get newDrafts() {
    return [...this.pending].filter(draft => (!draft.item.standalone_id || draft.conflict) && this.inLibrary(draft))
      .map(({ item, title, note, tags, conflict }) => ({ ...item, title, note, tags, idea_context_label: conflict ? "独立想法 · 本机草稿" :
        title.trim() || note.trim() ? "独立想法 · 待保存" : "独立想法 · 请填写标题或正文" }));
  }
  updateHelpVisibility() {
    const help = $(".standalone-markdown-help", this.element);
    if (!help) return;
    const focused = document.activeElement;
    help.hidden = !this.element.contains(focused) || !focused.closest(".standalone-fields, .standalone-markdown-help");
  }
  get dirty() {
    return this.pending.size > 0;
  }
  select(idea) {
    this.releaseEditor();
    const previous = this.current;
    if (previous?.composing) {
      previous.composing = false;
      if (this.pending.has(previous)) this.schedule(previous);
    }
    if (previous && previous.item.idea_id !== idea?.idea_id) {
      this.save(previous);
      if (!previous.item.standalone_id && !this.pending.has(previous) && !previous.deleting)
        this.drafts.delete(previous.item.idea_id);
    }
    if (!idea) {
      this.current = null;
      this.render();
      return;
    }
    let draft = this.drafts.get(idea.idea_id);
    if (draft && !this.inLibrary(draft)) {
      draft = [...this.pending].find(entry => entry.item.idea_id === idea.idea_id && this.inLibrary(entry));
      if (draft) this.drafts.set(idea.idea_id, draft);
    }
    if (!draft) {
      draft = { item: idea, title: idea.title || "", note: idea.note || "", tags: idea.tags || [], error: "", saving: false, deleting: false };
      if (idea.idea_type !== "trend_note") this.drafts.set(idea.idea_id, draft);
    } else if (!this.pending.has(draft) && !draft.deleting) {
      // A refreshed server body must not reuse an older ProseMirror document.
      if (draft.note !== (idea.note || "")) draft.editorState = null;
      Object.assign(draft, { item: idea, title: idea.title || "", note: idea.note || "", tags: idea.tags || [] });
    }
    this.current = draft;
    this.render();
  }
  updateControls() {
    const draft = this.current;
    const historical = draft?.item.idea_type === "trend_note";
    $("#quoteIdeaBtn").hidden = !draft;
    $("#quoteIdeaBtn").disabled = !draft || draft.deleting || !(draft.note.trim() || draft.title.trim());
    const local = draft && !draft.item.standalone_id && this.pending.has(draft) && !draft.unconfirmed && !draft.composing && !draft.title.trim() && !draft.note.trim();
    $("#deleteIdeaBtn").hidden = !draft || Boolean(draft.conflict) || !(local || draft.item.standalone_id || draft.item.trend_note_id);
    $("#deleteIdeaBtn").setAttribute("aria-label", local ? "清除本机草稿" : "删除想法");
    $("#ideaToolbarTag").textContent = draft?.item.idea_context_label || (draft ? "独立想法" : "想法与灵感");
    const status = !draft ? "" : draft.deleting ? "删除中…" : historical ? "只读" :
      draft.saving ? "保存中…" : draft.conflict ? "本机草稿" :
      local && !draft.title.trim() && !draft.note.trim() ? "填写标题或正文后自动保存" : draft.blocked ? "保存失败" : this.pending.has(draft) ?
      (!navigator.onLine ? "等待联网" : draft.retryDelay ? "等待重试" : "待保存") :
      draft.item.standalone_id ? "已保存" : "新想法";
    const time = $("#ideaToolbarTime");
    if (time.textContent !== status) time.textContent = status;
    $("#deleteIdeaBtn").disabled = !draft || draft.saving || draft.deleting;
    const count = $("#ideaWordCount");
    if (count && draft) count.textContent = `${[...(this.editor?.text ?? draft.note).replace(/\s/g, "")].length} 字`;
    const error = $("#ideaSaveError");
    if (error) {
      error.textContent = [draft?.error, this.storageError].filter(Boolean).join(" ");
      error.hidden = !error.textContent;
    }
    const choices = $("#ideaConflict");
    if (choices) {
      choices.hidden = !draft.conflict;
      choices.firstElementChild.disabled = !(draft.title.trim() || draft.note.trim());
      choices.lastElementChild.textContent = draft.conflict?.idea ? "采用最新内容" : "清除本机草稿";
      choices.firstElementChild.onclick = () => this.resolveConflict(draft, true);
      choices.lastElementChild.onclick = () => this.resolveConflict(draft, false);
    }
  }
  render() {
    this.renderGeneration = (this.renderGeneration || 0) + 1;
    this.releaseEditor();
    const draft = this.current;
    if (draft?.item.idea_type === "trend_note") {
      const idea = draft.item;
      this.element.innerHTML = `<article class="standalone-editor">
        <div class="standalone-meta"><time>${e(idea.trend_date_key)}</time></div>
        <h2 class="standalone-title">${e(idea.title)}</h2>
        <div class="standalone-rule" aria-hidden="true"></div>
        <div class="standalone-body">${markdown(idea.note)}</div>
        <p id="ideaSaveError" class="inline-error" role="alert" hidden></p>
        <div class="standalone-updated">更新于 ${e(idea.updated_at)}</div>
      </article>`;
      this.updateControls();
      return;
    }
    if (!draft) {
      this.element.innerHTML = '<div class="reader-empty"><h2>把阅读变成自己的想法</h2><p>选择一条想法，或点击“新想法”开始记录。</p></div>';
      this.updateControls();
      return;
    }
    const { item, title, note } = draft;
    this.element.innerHTML = `<article class="standalone-editor" aria-label="独立想法轻量编辑">
      <div class="standalone-meta"><time>${e(item.created_at?.slice(0, 10) || "新想法")}</time><span>个人笔记</span></div>
      <div class="standalone-tags card-footer-left">
        <div id="ideaTagChips" class="card-footer-left"></div>
        <div class="idea-tag-entry"><input id="ideaTagInput" class="feed-search-input" placeholder="+ 标签" aria-label="添加标签" role="combobox" aria-autocomplete="list" aria-controls="ideaTagOptions" aria-expanded="false" autocomplete="off" ${draft.deleting ? "disabled" : ""}>
        <div id="ideaTagOptions" role="listbox" aria-label="已有标签" class="select-menu" hidden></div></div>
      </div>
      <div class="standalone-fields">
        <label class="sr-only" for="ideaTitle">想法标题（选填）</label>
        <input id="ideaTitle" class="standalone-title" maxlength="200" autocomplete="off" placeholder="标题（选填）" value="${e(title)}" ${draft.deleting ? "disabled" : ""}>
        <div class="standalone-rule" aria-hidden="true"></div>
        <div id="ideaEditorMount"></div>
      </div>
      <p id="ideaSaveError" class="inline-error" role="alert" hidden></p>
      <div id="ideaConflict" class="button-row" hidden><button type="button" class="btn-secondary">另存本机副本</button><button type="button" class="btn-secondary">采用最新内容</button></div>
      <footer class="standalone-footer"><span id="ideaWordCount"></span><span id="ideaEditorHint">Markdown 即时排版 · 自动保存</span></footer>
      <div class="standalone-updated">${item.updated_at ? `更新于 ${e(item.updated_at)}` : ""}</div>
      <details class="standalone-markdown-help" hidden ${this.markdownHelpOpen ? "open" : ""}>
        <summary>Markdown 语法速查</summary>
        <div tabindex="-1">
        <p>点击示例复制，粘贴到编辑区即可排版。</p>
        <div class="markdown-example-grid">
          ${markdownExamples.map(([label, snippet], index) => `<button type="button" class="markdown-example" data-markdown-example="${index}" aria-label="复制${e(label)}语法" title="点击复制${e(label)}语法"><span>${e(label)}</span><code>${e(snippet)}</code></button>`).join("")}
        </div>
        <p class="markdown-help-tip">标题、列表和引用在行首输入，符号后加空格；代码块内按 Shift + Enter 回到普通段落。</p>
        </div>
      </details>
    </article>`;
    $(".standalone-markdown-help", this.element).ontoggle = event => {
      this.markdownHelpOpen = event.currentTarget.open;
    };
    this.tagEditor = editIdeaTags(this.element, draft, this.catalog, current => this.edited(current));
    this.updateControls();
    this.mountEditor(draft);
  }
  async mountEditor(draft) {
    const generation = this.renderGeneration;
    const mount = $("#ideaEditorMount");
    mount.innerHTML = '<div class="list-message" role="status">正在读取编辑器…</div>';
    let IdeaMarkdownEditor;
    try { ({ IdeaMarkdownEditor } = await loadEditor()); }
    catch (error) {
      if (generation !== this.renderGeneration) return;
      mount.innerHTML = '<button class="btn-secondary" type="button">重试加载编辑器</button>';
      mount.firstElementChild.onclick = () => this.render();
      draft.error = errorText(error);
      this.updateControls();
      return;
    }
    if (generation !== this.renderGeneration || this.current !== draft || !mount.isConnected) return;
    mount.replaceChildren();
    this.editor = new IdeaMarkdownEditor(mount, {
      markdown: draft.note, state: draft.editorState, baseline: draft.item.note || "", disabled: draft.deleting,
      onChange: (note, state) => {
        draft.note = note;
        draft.editorState = state;
        this.edited(draft);
      },
      onLimit: () => {
        draft.error = "正文最多 5000 个字符（含 Markdown 标记），此次输入未添加。";
        this.updateControls();
      },
    });
    this.updateControls();
  }
  releaseEditor() {
    this.tagEditor?.close();
    this.tagEditor = null;
    if (!this.editor) return;
    if (this.current) this.current.editorState = this.editor.state;
    this.editor.destroy();
    this.editor = null;
  }
  async resolveConflict(draft, copy) {
    if (!copy && !await confirmAction({title: "放弃本机草稿", message: "本机未保存的修改将被清除。", action: "放弃本机草稿", trigger: "#ideaConflict button:last-child"})) return;
    if (draft !== this.current || !draft.conflict || !this.library || !this.inLibrary(draft)) return;
    this.pending.delete(draft);
    this.drafts.delete(draft.item.idea_id);
    const latest = draft.conflict.idea;
    if (latest) this.onSaved(latest, draft.item.idea_id);
    else if (!draft.item.standalone_id || ["idea_not_found", "idea_deleted"].includes(draft.conflict.error)) this.onDeleted(draft.item);
    else this.onDraftChange(draft.item.idea_id);
    if (copy) {
      const item = this.newIdea();
      const next = {item, note:draft.note, title:draft.title, tags:draft.tags};
      this.drafts.set(item.idea_id, next);
      this.pending.add(next);
      this.onSelect(item);
      this.onDraftChange(item.idea_id);
      this.checkpoint();
      await this.save(next);
    } else {
      if (latest) this.onSelect(latest);
      else if (this.current === draft) this.select(null);
      this.checkpoint();
    }
  }
  async save(draft = this.current) {
    if (!this.pending.has(draft) || draft.deleting || draft.confirming || draft.composing || draft.blocked || !this.inLibrary(draft)) return;
    if (draft.saving) {
      draft.flushNext = true;
      return;
    }
    if (this.current === draft && this.editor?.view.composing) {
      this.schedule(draft, 100);
      return;
    }
    clearTimeout(draft.timer);
    if (!navigator.onLine) {
      this.checkpoint();
      if (!draft.item.standalone_id) this.onDraftChange(draft.item.idea_id);
      if (this.current === draft) this.updateControls();
      return;
    }
    const oldKey = draft.item.idea_id;
    const id = draft.item.standalone_id;
    if (!id && !draft.item.library && !this.library) {
      this.checkpoint();
      return;
    }
    if (!id && !draft.unconfirmed && !draft.title.trim() && !draft.note.trim()) {
      this.checkpoint();
      return;
    }
    const snapshot = { title: draft.title, note: draft.note, tags: draft.tags };
    const sent = draft.unconfirmed || (id ? {} : snapshot);
    if (id && !draft.unconfirmed) {
      for (const key of ["title", "note"])
        if (snapshot[key].trim() !== (draft.item[key] || "").trim()) sent[key] = snapshot[key];
      if (JSON.stringify(snapshot.tags) !== JSON.stringify(draft.item.tags || [])) sent.tags = snapshot.tags;
      const keys = Object.keys(sent);
      if (!keys.length) {
        this.pending.delete(draft);
        this.checkpoint();
        if (draft === this.current) this.updateControls();
        return;
      }
      const base = draft.item.edit_base;
      if (base) {
        const fields = Object.fromEntries(keys.map(key => [key, base.fields[key]]));
        if (!snapshot.title.trim() && !snapshot.note.trim()) {
          fields.title = base.fields.title;
          fields.note = base.fields.note;
        }
        sent.edit_base = { ...base, fields };
      }
    }
    if (sent.note && [...sent.note.trim()].length > 5000) {
      draft.error = "正文最多 5000 个字符（含 Markdown 标记）。";
      draft.blocked = true;
      this.checkpoint();
      if (this.current === draft) this.updateControls();
      return;
    }
    draft.unconfirmed = sent;
    draft.deadline = null;
    draft.saving = true;
    draft.error = "";
    this.checkpoint();
    if (this.current === draft) this.updateControls();
    try {
      const result = await api(`/api/standalone-ideas${id ? `/${id}` : ""}`, {
        method: id ? "PATCH" : "POST", keepalive: true,
        body: id ? sent : { ...sent, library: draft.item.library ?? this.library ?? null, request_id: oldKey.slice(draftPrefix.length) },
      });
      draft.unconfirmed = null;
      draft.retryDelay = 0;
      const expected = { ...draft.item, ...sent };
      const overlap = ["note", "title", "tags"].some(key => {
        const value = v => key === "tags" ? JSON.stringify(v || []) : (v || "").trim();
        return value(result.idea[key]) !== value(expected[key]) && value(draft[key]) !== value(expected[key]) &&
          value(draft[key]) !== value(result.idea[key]);
      });
      if (overlap) {
        draft.blocked = true;
        draft.conflict = result;
        draft.error = "另一端已修改同一内容，本机草稿已保留。";
        return;
      }
      const reloadNote = draft.note === expected.note && draft.note.trim() !== result.idea.note.trim();
      if (reloadNote) {
        if (this.current === draft) this.releaseEditor();
        draft.editorState = null;
        draft.note = result.idea.note;
      }
      if (draft.title === expected.title && draft.title.trim() !== result.idea.title.trim()) {
        draft.title = result.idea.title;
        if (this.current === draft) $("#ideaTitle").value = draft.title;
      }
      if (draft.tags === snapshot.tags && JSON.stringify(draft.tags) === JSON.stringify(expected.tags)) {
        draft.tags = result.idea.tags || [];
        if (this.current === draft) this.tagEditor?.render();
      }
      Object.assign(draft.item, result.idea);
      if (oldKey !== result.idea.idea_id) {
        this.drafts.delete(oldKey);
        this.drafts.set(result.idea.idea_id, draft);
      }
      this.onSaved(draft.item, oldKey, result.available_tags, result.tags_revision);
      if (this.current === draft) {
        if (reloadNote) this.mountEditor(draft);
        else if (this.editor && this.editor.baseline !== result.idea.note) this.editor.setBaseline(result.idea.note);
        $(".standalone-updated", this.element).textContent = `更新于 ${result.idea.updated_at}`;
        $(".standalone-meta time", this.element).textContent = result.idea.created_at.slice(0, 10);
      }
    } catch (error) {
      draft.error = errorText(error);
      draft.blocked = error.httpStatus >= 400 && error.httpStatus < 500 && ![408, 429].includes(error.httpStatus);
      if (!draft.blocked) draft.retryDelay = Math.min((draft.retryDelay || 1000) * 2, 30000);
      else draft.unconfirmed = null;
      if ([404, 409].includes(error.httpStatus)) draft.conflict = error.conflict || {error:error.code};
      if (!id || draft.conflict) this.onDraftChange(oldKey);
    } finally {
      draft.saving = false;
      if (!draft.conflict && !draft.unconfirmed && !this.changed(draft)) {
        this.pending.delete(draft);
        draft.deadline = null;
      } else this.schedule(draft, draft.retryDelay || (draft.flushNext ? 0 : undefined));
      draft.flushNext = false;
      this.checkpoint();
      if (this.current === draft) this.updateControls();
    }
  }
  async remove() {
    const draft = this.current;
    if (!draft || draft.saving || draft.deleting || draft.confirming) return;
    const { item } = draft;
    const historical = item.idea_type === "trend_note";
    const id = historical ? item.trend_note_id : item.standalone_id;
    if (!id) {
      if (draft.unconfirmed || !await confirmAction({title:"清除本机草稿", trigger:"#deleteIdeaBtn", message:"未保存的内容将被清除。", action:"清除草稿"})) return;
      if (this.current !== draft || draft.unconfirmed || draft.saving || draft.item.standalone_id) return;
      this.pending.delete(draft);
      this.drafts.delete(item.idea_id);
      this.checkpoint();
      this.onDeleted(item);
      return;
    }
    const label = historical ? "板块想法" : "独立想法";
    const revision = () => JSON.stringify([draft.item.idea_id, draft.item.updated_at, draft.title, draft.note, draft.tags]);
    const stamp = revision();
    draft.confirming = true;
    clearTimeout(draft.timer);
    const confirmed = await confirmAction({ title: `删除${label}`, trigger: "#deleteIdeaBtn", message: `删除「${standaloneTitle(draft)}」？此操作会移除这条${label}及其正文。`, action: "删除想法" });
    draft.confirming = false;
    if (!confirmed || this.current !== draft || stamp !== revision()) {
      if (this.pending.has(draft)) this.schedule(draft);
      if (confirmed) toast("想法已变化，请重新操作");
      return;
    }
    draft.deleting = true;
    draft.error = "";
    if (historical) this.drafts.set(item.idea_id, draft);
    this.render();
    let deleteError, catalog, revisionId;
    try {
      const result = await api(historical ? `/api/ideas/trend/${id}` : `/api/standalone-ideas/${id}`, { method: "DELETE", body: historical ? undefined : {edit_base:item.edit_base} });
      catalog = result.available_tags;
      revisionId = result.tags_revision;
    } catch (error) {
      if ((error.code || error.message) !== "idea_not_found") deleteError = error;
    }
    draft.deleting = false;
    if (historical || !deleteError) this.drafts.delete(item.idea_id);
    if (deleteError) {
      const latest = deleteError.conflict?.idea;
      if (!historical && latest && this.inLibrary(draft) && latest.edit_base?.library === this.library) {
        if (this.changed(draft) || draft.unconfirmed || this.pending.has(draft)) {
          draft.conflict = deleteError.conflict;
          draft.blocked = true;
          draft.error = "另一端已修改这条想法，未删除。本机草稿已保留。";
          this.pending.add(draft);
          this.checkpoint();
          this.onDraftChange(item.idea_id);
        } else {
          if (this.current === draft) this.releaseEditor();
          Object.assign(draft, {item:latest, title:latest.title, note:latest.note, tags:latest.tags || [], editorState:null,
            error:"另一端已修改这条想法，未删除。已显示最新内容，请核对后再操作。"});
          this.onSaved(latest, item.idea_id);
        }
      } else {
        draft.error = errorText(deleteError);
        if (this.pending.has(draft)) this.schedule(draft);
      }
      if (this.current === draft) this.render();
      return;
    }
    this.pending.delete(draft);
    this.checkpoint();
    this.onDeleted(item, catalog, revisionId);
    toast("想法已删除");
  }
}
