import { $, $$, api, escapeHTML as e, errorText, icon } from "./ui.js";
import { selectField, runtimeOptions, selectSegment } from "./form-controls.js?v=0.6.6";
import { confirmAction } from "./confirm-dialog.js";

import { PersonalReminderSettings } from "./personal-reminder-settings.js";

const base = "/api/personal-assistant";
const field = (label, key, value, extra = "") => `<label class="field-item"><span class="field-label">${label}</span><input class="field-input" data-personal-field="${key}" value="${e(value)}" ${extra}></label>`;

export class PersonalAssistantSettings {
  constructor(selects) {
    this.selects = selects;
    this.files = [];
    this.editors = new Map();
    this.path = "MEMORY.md";
    this.memoryRevision = 0;
    this.memoryRead = 0;
    this.sequence = 0;
    this.reminders = new PersonalReminderSettings();
  }
  mount(host, back) {
    this.host = host;
    const tabs = [["general","通用"], ["workspace","工作区"], ["reminders","提醒"]];
    host.innerHTML = `<header class="agent-header"><button class="topbar-tool-btn topbar-ghost-btn" type="button" data-personal-back aria-label="返回对话" title="返回对话">${icon("back")}</button>
      <div class="agent-title-info"><div class="agent-title-line"><strong id="personalAssistantSettingsTitle">个人助手设置</strong></div></div>
      <div class="settings-detail-actions" data-profile-actions hidden><button type="button" class="btn-secondary" data-personal-action="reset">撤销</button><button type="button" class="btn-primary" data-personal-action="save">保存</button></div></header>
      <div class="agent-context"><div class="settings-sheet"><div class="segmented-control" role="tablist" aria-label="个人助手设置">
      ${tabs.map(([key, label]) => `<button class="segmented-button" type="button" role="tab" id="assistant-tab-${key}" aria-controls="assistant-page-${key}" data-assistant-tab="${key}">${label}</button>`).join("")}</div></div></div>
      <div class="settings-status" id="personalSettingsStatus" role="status"></div>
      ${tabs.map(([key]) => `<div class="settings-main" role="tabpanel" id="assistant-page-${key}" aria-labelledby="assistant-tab-${key}" hidden><div class="settings-sheet section-stack"></div></div>`).join("")}`;
    this.tabs = $$("[role=tab]", host);
    this.tablist = $("[role=tablist]", host);
    this.general = $("#assistant-page-general .settings-sheet", host);
    this.general.id = "personalAssistantSettings";
    this.workspace = $("#assistant-page-workspace .settings-sheet", host);
    this.reminders.mount($("#assistant-page-reminders .settings-sheet", host));
    $("[data-personal-back]", host).onclick = back;
    this.tablist.onkeydown = event => {
      const at = this.tabs.indexOf(event.target);
      const index = {ArrowRight:at+1, ArrowLeft:at-1, Home:0, End:this.tabs.length-1}[event.key];
      if (index === undefined) return;
      event.preventDefault();
      this.selectTab(this.tabs[(index+this.tabs.length) % this.tabs.length].dataset.assistantTab);
    };
    host.oninput = event => this.change(event);
    host.onchange = event => this.change(event);
    host.onclick = event => {
      const tab = event.target.closest("[data-assistant-tab]");
      if (tab) return this.selectTab(tab.dataset.assistantTab);
      const action = event.target.closest("[data-personal-action]")?.dataset.personalAction;
      const actions = {catalog:()=>this.loadCatalog(true), refresh:()=>this.load(), save:()=>this.save(), reset:()=>this.reset(),
        memorySave:()=>this.saveMemory(), memoryReset:()=>this.resetMemory(), memoryDelete:()=>this.deleteMemory()};
      void actions[action]?.();
    };
  }
  selectTab(key) {
    const selected = this.tabs.find(button => button.dataset.assistantTab === key);
    if (!selected) return;
    this.tab = key;
    selectSegment(selected);
    selected.focus({preventScroll:true});
    this.syncButtons();
    if (key === "reminders") void this.reminders.load();
    else {
      this.render();
      void this.load();
    }
  }
  get dirty() { return this.draft && JSON.stringify(this.draft) !== JSON.stringify(this.saved); }
  get hasUnsavedChanges() {
    return this.dirty || this.saving || this.memorySaving || [...this.editors.values()].some(editor => editor.draft !== editor.content);
  }
  reset() {
    if (!this.saved || this.saving) return;
    this.draft = structuredClone(this.saved);
    this.notice = "";
    this.render();
    if (this.catalogRuntime !== this.draft.runtime) void this.loadCatalog();
  }
  async load() {
    if (this.tab === "workspace") void this.loadFiles();
    if (this.loading || this.saving || this.memorySaving) return;
    const previousProfile = this.saved;
    this.loading = true;
    try {
      const {profile} = await api(base+"/profile");
      if (this.saving || this.memorySaving || previousProfile !== this.saved) return;
      const changed = JSON.stringify(this.saved) !== JSON.stringify(profile);
      if (!this.dirty) this.draft = structuredClone(profile);
      this.saved = profile;
      if (changed || this.profileFailed) {
        this.notice = ""; this.profileFailed = false;
        this.render();
      }
      if (this.tab === "general" && this.catalogRuntime !== this.draft.runtime) void this.loadCatalog();
    } catch (error) {
      if (!this.saving && previousProfile === this.saved) { this.profileFailed = true; this.notice = errorText(error); this.render(); }
    } finally { this.loading = false; }
  }
  async loadFiles() {
    if (this.readingFiles || this.memorySaving) return;
    this.readingFiles = true;
    const revision = this.memoryRevision;
    try {
      const {files} = await api(base+"/memory");
      if (revision !== this.memoryRevision) return;
      if (JSON.stringify(this.files) !== JSON.stringify(files)) {
        this.files = files;
        const editor = this.editors.get(this.path);
        if (!files.some(file => file.path === this.path) && editor?.draft === editor?.content) this.path = "MEMORY.md";
        if (this.tab === "workspace") this.render();
      }
      await this.loadMemory(this.path);
    } catch (error) {
      if (revision === this.memoryRevision) { this.memoryNotice = errorText(error); this.renderMemory(); }
    } finally { this.readingFiles = false; }
  }
  async loadCatalog(refresh = false) {
    if (!this.draft) return;
    const seq = ++this.sequence, draft = structuredClone(this.draft);
    if (this.catalogRuntime !== draft.runtime) this.catalog = null;
    this.catalogRuntime = draft.runtime;
    this.catalogLoading = true; this.catalogNotice = "正在读取模型…"; this.render();
    try {
      const data = await api(base+"/model-options", {method:"POST", body:{...draft, refresh}});
      if (seq !== this.sequence) return;
      this.catalog = data.catalog; this.catalogNotice = data.catalog.notice || "模型列表已更新";
    } catch (error) { if (seq === this.sequence) this.catalogNotice = errorText(error); }
    finally { if (seq === this.sequence) { this.catalogLoading = false; this.render(); } }
  }
  render() {
    if (!this.tab || this.tab === "reminders") return;
    const host = this.tab === "workspace" ? this.workspace : this.general;
    const focused = host.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focused?.dataset.personalField, memoryFocus = focused?.hasAttribute("data-personal-memory");
    const selection = focused && "selectionStart" in focused ? [focused.selectionStart, focused.selectionEnd] : null;
    if (!this.draft) {
      host.innerHTML = `<div class="list-message" role="status">${e(this.notice || "正在读取个人助手…")}</div>${this.notice ? '<button type="button" class="btn-secondary" data-personal-action="refresh">重新读取</button>' : ""}`;
      return;
    }
    if (this.tab === "workspace") {
      host.innerHTML = `<section class="settings-section-card"><div class="section-card-title">本地工作区</div><code class="storage-path">${e(this.draft.workspace)}</code></section>
        <section class="settings-section-card" id="personalMemorySettings"><div class="section-card-title"><span>长期记忆</span><button type="button" class="reader-tool-btn reader-action-btn--meta" data-personal-action="refresh">刷新</button></div>
        ${selectField("记忆文件", "personal.memory", this.path, this.files.map(f=>({value:f.path,label:f.path === "MEMORY.md" ? "长期记忆索引" : f.path.slice(6,-3)})), null)}
        <div id="personalMemoryEditor"></div></section>`;
      this.renderMemory();
    } else this.renderGeneral();
    this.syncButtons(); this.selects.refresh(host);
    const restored = focusKey ? host.querySelector(`[data-personal-field="${focusKey}"]`) : memoryFocus ? host.querySelector("[data-personal-memory]") : document.getElementById(focused?.id);
    if (restored && !restored.matches(":disabled")) {
      restored.focus({preventScroll:true});
      if (selection) restored.setSelectionRange(...selection);
    }
  }
  renderGeneral() {
    const d = this.draft, runtime = d.runtime, c = d[runtime], options = this.catalog?.options || [];
    const providers = [...new Set(options.map(x=>x.provider).filter(Boolean))];
    const models = runtime !== "codex" ? options.filter(x=>x.provider === c.provider) : options;
    const selected = models.find(x=>x.value === c.model);
    const efforts = selected?.reasoning_efforts || selected?.supported_reasoning_efforts || [];
    this.general.innerHTML = `<section class="settings-section-card">
      <fieldset class="form-fieldset section-stack" ${this.saving ? "disabled" : ""}>
      ${field("助手的名字", "name", d.name, 'maxlength="40" placeholder="个人助手"')}
      <label class="field-item"><span class="field-label">助手职责</span><textarea class="field-input" data-personal-field="instructions" rows="3" required maxlength="4000">${e(d.instructions)}</textarea></label>
      </fieldset></section><section class="settings-section-card">
      <div class="section-card-title"><span>个人助手模型</span></div>
      <fieldset class="form-fieldset section-stack" ${this.saving ? "disabled" : ""}><div class="form-group-grid">${selectField("Runtime", "personal.runtime", runtime, runtimeOptions, null)}
      ${["pi", "dsh"].includes(runtime) ? selectField("服务商", `personal.${runtime}.provider`, c.provider, providers, "请选择") : ""}
      ${selectField("模型", `personal.${runtime}.model`, c.model, models, runtime !== "codex" ? "请选择模型" : "沿用本机默认", {preserveUnknown:runtime === "antigravity"})}
      ${selectField("推理强度", `personal.${runtime}.reasoning_effort`, c.reasoning_effort || "", efforts.map(x=>typeof x === "string" ? x : {value:x.reasoning_effort || x.value,label:x.description || x.label || x.reasoning_effort}), "沿用默认", {preserveUnknown:false})}</div>
      ${c.model && !selected && (runtime !== "antigravity" || options.length) ? `<p class="muted">已保存的 ${e(c.model)} 当前不在模型列表中，请刷新列表或重新选择。</p>` : ""}
      <div class="button-row"><button type="button" class="btn-secondary" data-personal-action="catalog" ${this.catalogLoading ? "disabled" : ""}>刷新模型</button><span class="muted" role="status">${e(this.catalogNotice || "")}</span></div>
      </fieldset>
      </section>`;
  }
  syncButtons() {
    const actions = $("[data-profile-actions]", this.host);
    const general = this.tab === "general";
    actions.hidden = !general || !this.dirty;
    for (const button of actions.children) button.disabled = !!this.saving || !!this.memorySaving;
    const status = $("#personalSettingsStatus", this.host);
    status.textContent = general ? this.notice || "" : "";
    status.classList.toggle("error-state", !!this.profileFailed);
    const editor = this.editors.get(this.path);
    for (const action of ["memorySave", "memoryReset"]) {
      const button = this.host.querySelector(`[data-personal-action="${action}"]`);
      if (button) button.disabled = !editor || editor.draft === editor.content || !!this.memorySaving || !!this.saving;
    }
  }
  change(event) {
    const input = event.target;
    if (input.dataset.personalMemory !== undefined) {
      this.editors.get(this.path).draft = input.value; this.syncButtons(); return;
    }
    if (input.name === "personal.memory") {
      if (event.type === "change") { this.path = input.value; void this.loadMemory(this.path); }
      return;
    }
    const key = input.dataset.personalField || input.name?.replace(/^personal\./, "");
    if (!key || !this.draft) return;
    const parts = key.split("."), field = parts.pop();
    const target = parts.reduce((v,k)=>v[k], this.draft);
    if (target[field] === input.value) return;
    target[field] = input.value;
    if (key.endsWith(".provider")) { this.draft[this.draft.runtime].model = ""; delete this.draft[this.draft.runtime].reasoning_effort; }
    if (key.endsWith(".model")) delete this.draft[this.draft.runtime].reasoning_effort;
    this.notice = ""; this.profileFailed = false; this.syncButtons();
    if (key === "runtime" || key.endsWith(".provider") || key.endsWith(".model")) {
      this.render(); this.host.querySelector(`[data-select-trigger="${input.name}"]`)?.focus({preventScroll:true});
      if (key === "runtime") void this.loadCatalog();
    }
  }
  validate() {
    const instructions = this.host.querySelector('[data-personal-field="instructions"]');
    instructions.setCustomValidity(instructions.value.trim() ? "" : "请输入助手职责");
    return instructions.reportValidity();
  }
  async save() {
    if (!this.dirty || this.saving || this.memorySaving || !this.validate()) return;
    const submitted = structuredClone(this.draft);
    this.saving = true; this.render();
    try {
      const {profile} = await api(base+"/profile", {method:"PUT", body:submitted});
      if (JSON.stringify(this.draft) === JSON.stringify(submitted)) this.draft = structuredClone(profile);
      this.saved = profile; this.notice = "个人助手已保存"; this.profileFailed = false;
      document.dispatchEvent(new CustomEvent("personal-assistant:profile", {detail:profile}));
    } catch (error) {
      this.notice = errorText(error); this.profileFailed = true;
    } finally { this.saving = false; this.render(); }
  }
  async loadMemory(path) {
    const existing = this.editors.get(path);
    if (existing && existing.draft !== existing.content) return this.renderMemory();
    const read = ++this.memoryRead, revision = this.memoryRevision;
    const currentRead = () => read === this.memoryRead && path === this.path && revision === this.memoryRevision;
    this.memoryNotice = "正在读取记忆…"; this.renderMemory();
    try {
      const {file} = await api(base+"/memory/"+encodeURI(path));
      const current = this.editors.get(path);
      if (!currentRead() || (current && current.draft !== current.content)) return;
      this.editors.set(path, {...file, draft:file.content}); this.memoryNotice = "";
    } catch (error) { if (currentRead()) this.memoryNotice = errorText(error); }
    if (currentRead()) this.renderMemory();
  }
  renderMemory() {
    const host = $("#personalMemoryEditor", this.host);
    if (!host) return;
    const focused = host.querySelector("[data-personal-memory]");
    const selection = focused && document.activeElement === focused ? [focused.selectionStart, focused.selectionEnd] : null;
    const editor = this.editors.get(this.path);
    host.innerHTML = `${editor ? `<fieldset class="form-fieldset section-stack" ${this.memorySaving ? "disabled" : ""}>
      <label class="field-item"><span class="field-label">${e(this.path)}</span><textarea class="field-input" data-personal-memory rows="10" aria-label="记忆内容">${e(editor.draft)}</textarea></label>
      <div class="button-row"><button type="button" class="btn-primary" data-personal-action="memorySave">保存记忆</button><button type="button" class="btn-secondary" data-personal-action="memoryReset">撤销更改</button><button type="button" class="btn-secondary" data-personal-action="memoryDelete">${this.path === "MEMORY.md" ? "清空索引" : "删除记忆"}</button></div></fieldset>` : ""}
      <p class="status-text muted" role="status">${e(this.memoryNotice || "")}</p>`;
    if (selection && this.tab === "workspace") {
      const textarea = host.querySelector("[data-personal-memory]");
      if (textarea && !textarea.matches(":disabled")) { textarea.focus({preventScroll:true}); textarea.setSelectionRange(...selection); }
    }
    this.syncButtons();
  }
  resetMemory() { const editor = this.editors.get(this.path); if (editor) editor.draft = editor.content; this.renderMemory(); }
  async saveMemory(deleting = false) {
    const path = this.path, editor = this.editors.get(path);
    if (!editor || this.memorySaving || this.saving) return;
    this.memoryRevision++;
    this.memorySaving = true; this.renderMemory();
    try {
      const {file} = await api(base+"/memory/"+encodeURI(path), {method:deleting ? "DELETE" : "PUT", body:{content:editor.draft, revision:editor.revision}});
      this.editors.set(path, {...file, draft:file.content});
      // Memory edits invalidate native context; carry the new revision into any
      // unsaved identity draft without discarding the user's other changes.
      const [{profile}, {files}] = await Promise.all([api(base+"/profile"), api(base+"/memory")]);
      if (!this.dirty) this.draft = structuredClone(profile);
      else if (this.draft.epoch === this.saved.epoch && JSON.stringify({...profile, epoch:this.saved.epoch}) === JSON.stringify(this.saved)) {
        this.draft.epoch = profile.epoch;
      }
      this.saved = profile; this.files = files;
      if (deleting) { this.editors.delete(path); if (this.path === path) this.path = "MEMORY.md"; await this.loadMemory(this.path); }
      this.memoryNotice = deleting ? "记忆已删除，原始讨论保留" : "记忆已保存";
    } catch (error) { this.memoryNotice = errorText(error); }
    finally { this.memorySaving = false; this.render(); this.syncButtons(); }
  }
  async deleteMemory() {
    const path = this.path, revision = this.editors.get(path)?.revision;
    const index = path === "MEMORY.md";
    const confirmed = await confirmAction({title:index ? "清空长期记忆索引" : "删除这篇记忆",
      message:index ? "清空索引后，专题笔记和原始讨论仍会保留。" : "删除这篇笔记和索引中的链接，原始讨论仍会保留。", action:"确认删除"});
    if (confirmed && this.path === path && this.editors.get(path)?.revision === revision) await this.saveMemory(true);
  }
}
