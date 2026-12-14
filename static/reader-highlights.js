import { $, $$, api, busy, escapeHTML as e, mobileViewport } from "./ui.js";

// Source offsets stay in the original Markdown. This avoids ambiguous text searches
// when a paragraph repeats, a link hides its URL, or inline formatting splits a quote.
export const readerText = (text, start) => text ? `<span data-reader-start="${start}">${e(text).replace(/\r/g, "&#13;")}</span>` : "";
export function readerInline(text, offset = 0) {
  let result = "", cursor = 0;
  const tokens = /`([^`\n]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  for (const match of text.matchAll(tokens)) {
    result += readerText(text.slice(cursor, match.index), offset + cursor);
    if (match[1] !== undefined) result += `<code>${readerText(match[1], offset + match.index + 1)}</code>`;
    else if (match[2] !== undefined) result += `<strong>${readerInline(match[2], offset + match.index + 2)}</strong>`;
    else result += `<a href="${e(match[4])}" target="_blank" rel="noopener noreferrer">${readerInline(match[3], offset + match.index + 1)}</a>`;
    cursor = match.index + match[0].length;
  }
  return result + readerText(text.slice(cursor), offset + cursor);
}
export function readerMarkdown(raw) {
  return readerMarkdownBlocks(raw).join("");
}
function readerMarkdownBlocks(raw) {
  raw = String(raw || "");
  let cursor = 0, paragraph = 0;
  return raw.split(/(?:\r?\n){2,}/).map(block => {
    if (!block.trim()) return "";
    const offset = raw.indexOf(block, cursor);
    cursor = offset + block.length;
    const attr = `data-quote-paragraph="${++paragraph}"`;
    if (block.startsWith("```")) {
      const prefix = block.match(/^```[^\n]*\n?/)?.[0] || "";
      const text = block.slice(prefix.length).replace(/```$/, "");
      return `<pre ${attr}><code>${readerText(text, offset + prefix.length)}</code></pre>`;
    }
    const lines = [...block.matchAll(/[^\r\n]+/g)];
    if (/^#{1,6} /.test(block)) return lines.map(line => {
      const prefix = line[0].match(/^#+ /)?.[0] || "";
      const tag = prefix ? "h3" : "p";
      return `<${tag} ${attr}>${readerInline(line[0].slice(prefix.length), offset + line.index + prefix.length)}</${tag}>`;
    }).join("");
    if (/^>/.test(block)) return `<blockquote ${attr}>${lines.map(line => {
      const prefix = line[0].match(/^>\s?/)?.[0] || "";
      return readerInline(line[0].slice(prefix.length), offset + line.index + prefix.length);
    }).join("<br>")}</blockquote>`;
    if (/^(?:[-*]|\d+\.) /.test(block)) return `<ul ${attr}>${lines.map(line => {
      const prefix = line[0].match(/^(?:[-*]|\d+\.) /)?.[0] || "";
      return `<li>${readerInline(line[0].slice(prefix.length), offset + line.index + prefix.length)}</li>`;
    }).join("")}</ul>`;
    return `<p ${attr}>${readerInline(block, offset)}</p>`;
  }).filter(Boolean);
}

export function readerBilingual(original, translated, originalKind = "original") {
  const english = readerMarkdownBlocks(original), chinese = readerMarkdownBlocks(translated);
  const source = html => `<div lang="en" data-highlight-kind="${originalKind}">${html}</div>`;
  const translation = html => `<div lang="zh-Hans" data-highlight-kind="ai_zh">${html}</div>`;
  if (!english.length || !chinese.length) return {
    html: english.length ? source(english.join("")) : translation(chinese.join("")),
    notice: english.length ? "中文译文尚未就绪，暂时显示原文。" : "英文原文尚未就绪，暂时显示中文译文。",
  };
  if (english.length !== chinese.length) return {
    html: `<section class="article-body" aria-label="英文原文">${source(english.join(""))}</section>` +
      `<section class="article-body" aria-label="中文译文">${translation(chinese.join(""))}</section>`,
    notice: "现有译文分段与原文不一致，暂按全文分别显示。可点击「重新翻译」生成逐段译文。",
  };
  return {
    html: english.map((block, index) => `<div class="bilingual-pair">${source(block)}${translation(chinese[index])}</div>`).join(""),
    notice: "",
  };
}
const sourceName = kind => ({ ai_zh: "translated", ai_conclusion_zh: "conclusion", ai_points_zh: "points" })[kind] || "original";
const codePointOffset = (raw, utf16) => [...raw.slice(0, utf16)].length;
const highlightColors = new Set(["yellow", "red", "green", "blue", "pink"]);

export class ReaderHighlights {
  constructor({ onQuote, onUpdate }) {
    this.onQuote = onQuote;
    this.onUpdate = onUpdate;
    this.popover = $("#selectionPopover");
    // Keep the selected range intact until an action consumes it, including touch taps.
    this.popover.addEventListener("mousedown", event => event.preventDefault());
    this.colorButtons = $$("[data-highlight-color]", this.popover);
    for (const button of this.colorButtons) {
      button.onclick = () => busy(null, () => this.save(button.dataset.highlightColor));
    }
    $("#quoteNoteBtn").onclick = () => this.quote("note");
    $("#quotePersonalBtn").onclick = () => this.quote("personal");
    $("#quoteAgentBtn").onclick = () => this.quote("agent");
    this.root = $("#detailScrollArea");
    for (const area of [$("#detailScrollArea"), $("#reportScrollArea")]) {
      area.addEventListener("mouseup", () => this.select());
      area.addEventListener("click", event => {
        const mark = event.target.closest("[data-highlight-id]");
        if (mark && !getSelection()?.toString().trim()) this.selectMark(mark);
      });
      area.addEventListener("keydown", event => {
        if (["Enter", " "].includes(event.key) && event.target.matches("[data-highlight-id]")) {
          event.preventDefault(); this.selectMark(event.target);
          (this.colorButtons.find(button => button.getAttribute("aria-pressed") === "true") || this.colorButtons[0]).focus();
        }
      });
    }
    document.addEventListener("selectionchange", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.select(), 120);
    });
    document.addEventListener("pointerdown", event => {
      clearTimeout(this.timer);
      if (!event.target.closest("#selectionPopover")) this.hide();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && this.popover.classList.contains("show")) {
        event.preventDefault(); event.stopPropagation(); this.hide();
      }
    }, true);
    document.addEventListener("scroll", event => {
      if (event.target !== this.root) return;
      if (!this.popover.classList.contains("show")) return;
      const rect = this.anchor?.getBoundingClientRect();
      const viewport = this.root.getBoundingClientRect();
      if (rect && rect.bottom >= viewport.top && rect.top <= viewport.bottom) this.position(rect);
      else this.hide();
    }, { passive: true, capture: true });
    const reposition = () => {
      if (this.popover.classList.contains("show") && this.anchor) this.position(this.anchor.getBoundingClientRect());
    };
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
  }
  hide() {
    if (this.popover.contains(document.activeElement) && this.anchor instanceof Element && this.anchor.isConnected) {
      this.anchor.focus({ preventScroll: true });
    }
    this.popover.classList.remove("show");
  }
  mount(item, bodies, surfaces = {}, root = $("#detailScrollArea"), { allowNotes = true } = {}) {
    this.root = root;
    this.allowNotes = allowNotes;
    $("#quoteNoteBtn").hidden = !allowNotes;
    this.hide();
    clearTimeout(this.timer);
    this.selection = null;
    this.item = item && {id:item.id, title:item.title, url:item.url};
    this.itemId = item?.id;
    this.bodies = bodies;
    this.surfaces = surfaces;
    this.paint();
  }
  paint() {
    const entriesByKind = new Map();
    for (const root of $$("[data-highlight-kind]", this.root)) {
      const kind = root.dataset.highlightKind, raw = this.bodies[kind] || "";
      // Bilingual paragraphs share a source; build its Unicode offset map only once.
      if (!entriesByKind.has(kind)) {
        const offsets = [0];
        for (const character of raw) offsets.push(offsets.at(-1) + character.length);
        entriesByKind.set(kind, (this.surfaces[kind]?.highlights || []).filter(row => row.status === "active").map(row => ({
          ...row, start: offsets[row.resolved_start_offset], end: offsets[row.resolved_end_offset],
        })).sort((a, b) => a.start - b.start || a.end - b.end));
      }
      const entries = entriesByKind.get(kind);
      const spans = $$("[data-reader-start]", root);
      for (const span of spans) {
        const start = Number(span.dataset.readerStart), text = span.textContent, end = start + text.length;
        let cursor = start, html = "";
        for (const entry of entries) {
          const a = Math.max(cursor, entry.start);
          const b = Math.min(end, entry.end);
          if (a >= b) continue;
          html += e(text.slice(cursor - start, a - start));
          const color = highlightColors.has(entry.color) ? entry.color : "yellow";
          html += `<mark class="reader-highlight highlight-${color}" data-highlight-id="${entry.id}" tabindex="0" role="button" aria-label="高亮文本，点击管理">${e(text.slice(a - start, b - start))}</mark>`;
          cursor = b;
        }
        span.innerHTML = (html + e(text.slice(cursor - start))).replace(/\r/g, "&#13;");
      }
    }
  }
  select() {
    const selection = getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !selection.toString().trim()) {
      if (!(this.anchor instanceof Element)) this.hide();
      return;
    }
    const range = selection.getRangeAt(0);
    const element = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer;
    const root = element.closest("[data-highlight-kind]");
    if (!root || !this.root.contains(root) || !this.root.getClientRects().length || !root.contains(range.endContainer)) { this.hide(); return; }
    const kind = root.dataset.highlightKind, raw = this.bodies[kind];
    if (!raw) return;
    const portions = [];
    for (const span of $$("[data-reader-start]", root)) {
      if (!range.intersectsNode(span)) continue;
      const clip = range.cloneRange();
      let prefix = 0;
      if (span.contains(range.startContainer)) {
        const before = document.createRange(); before.selectNodeContents(span);
        before.setEnd(range.startContainer, range.startOffset);
        prefix = before.toString().length;
      } else clip.setStart(span, 0);
      if (!span.contains(range.endContainer)) clip.setEnd(span, span.childNodes.length);
      const text = clip.toString();
      if (text) portions.push({ start: Number(span.dataset.readerStart) + prefix, text, block: span.closest("[data-quote-paragraph]") });
    }
    if (!portions.length) return;
    const first = portions[0], last = portions.at(-1);
    let text = "", previous, previousEnd = null;
    for (const part of portions) {
      const gap = previousEnd !== null && part.start > previousEnd ? raw.slice(previousEnd, part.start) : "";
      text += (previous && (previous !== part.block || gap.includes("\n")) ? "\n" : "") + part.text;
      previous = part.block;
      previousEnd = part.start + part.text.length;
    }
    const start = codePointOffset(raw, first.start), end = codePointOffset(raw, last.start + last.text.length);
    const existing = (this.surfaces[kind]?.highlights || []).find(row => row.status === "active" && row.resolved_start_offset <= start && row.resolved_end_offset >= end);
    this.selection = { itemId: this.itemId, kind, start, end, selected_text: raw.slice(first.start, last.start + last.text.length), existing: existing?.id,
      quote: { text, source: sourceName(kind), paragraph: Number(first.block?.dataset.quoteParagraph) || null } };
    this.anchor = range.cloneRange();
    this.show(range.getBoundingClientRect());
  }
  selectMark(mark) {
    const root = mark.closest("[data-highlight-kind]"), kind = root.dataset.highlightKind;
    const raw = this.bodies[kind] || "";
    const entry = (this.surfaces[kind]?.highlights || []).find(row => String(row.id) === mark.dataset.highlightId);
    if (!entry) return;
    const marks = $$(`[data-highlight-kind="${kind}"] [data-highlight-id="${entry.id}"]`, this.root);
    let text = "", previous, previousEnd = null;
    for (const node of marks) {
      const span = node.closest("[data-reader-start]");
      let start = null;
      if (span) {
        const before = document.createRange();
        before.selectNodeContents(span);
        before.setEndBefore(node);
        start = Number(span.dataset.readerStart) + before.toString().length;
      }
      const block = node.closest("[data-quote-paragraph]");
      const gap = previousEnd !== null && start !== null && start > previousEnd ? raw.slice(previousEnd, start) : "";
      text += (previous && (block !== previous || gap.includes("\n")) ? "\n" : "") + node.textContent;
      previous = block;
      previousEnd = start !== null ? start + node.textContent.length : null;
    }
    this.selection = { itemId: this.itemId, kind, existing: entry.id,
      quote: { text, source: sourceName(kind), paragraph: Number(marks[0]?.closest("[data-quote-paragraph]")?.dataset.quoteParagraph) || null } };
    this.anchor = mark;
    this.show(mark.getBoundingClientRect());
  }
  show(rect) {
    this.updateActions();
    this.popover.classList.add("show");
    this.position(rect);
  }
  updateActions() {
    const selected = this.selection;
    const surface = this.surfaces?.[selected?.kind];
    const existing = surface?.highlights?.find(row => row.id === selected?.existing);
    const disabled = !!this.saving || !selected || (!selected.existing && !surface?.body_ready);
    this.popover.setAttribute("aria-busy", String(!!this.saving));
    for (const button of this.colorButtons) {
      const active = existing?.color === button.dataset.highlightColor;
      button.disabled = disabled;
      button.setAttribute("aria-pressed", String(active));
      button.title = (active ? "取消" : "") + button.getAttribute("aria-label");
      button.querySelector(".highlight-color-swatch").textContent = active ? "✓" : button.getAttribute("aria-label").charAt(0);
    }
  }
  position(rect) {
    const docked = mobileViewport.matches || matchMedia("(pointer: coarse)").matches;
    this.popover.classList.toggle("selection-toolbar", docked);
    this.popover.style.position = "fixed";
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, bottom = top + (viewport?.height || innerHeight);
    const style = getComputedStyle(this.popover);
    const safeLeft = parseFloat(style.getPropertyValue("--selection-safe-left")) || 0;
    const safeRight = parseFloat(style.getPropertyValue("--selection-safe-right")) || 0;
    const available = width - safeLeft - safeRight;
    const margin = docked && this.allowNotes ? Math.min(8, Math.max(0, (available - 320) / 2)) : 8;
    const leftEdge = left + safeLeft + margin, rightEdge = left + width - safeRight - margin;
    this.popover.style.maxWidth = `${Math.max(0, rightEdge - leftEdge)}px`;
    const nav = $(".mobile-bottom-nav");
    const navTop = nav?.getClientRects().length ? nav.getBoundingClientRect().top : bottom;
    const x = docked ? (leftEdge + rightEdge - this.popover.offsetWidth) / 2 : rect.left;
    const y = docked ? Math.min(bottom, navTop) - this.popover.offsetHeight - 8 : rect.top - this.popover.offsetHeight - 8;
    this.popover.style.left = `${Math.max(leftEdge, Math.min(rightEdge - this.popover.offsetWidth, x))}px`;
    this.popover.style.top = `${Math.max(top + 8, Math.min(bottom - this.popover.offsetHeight - 8, y))}px`;
  }
  quote(target) {
    if (target === "note" && !this.allowNotes) return;
    const selection = this.selection;
    const item = this.item;
    if (item && selection?.itemId === item.id) {
      const quote = selection.quote;
      const text = selection.start == null ? quote.text : quote.text.trim();
      const accepted = this.onQuote(target, target === "note" ? {...quote, text:text.slice(0, 6000)} : quote, item);
      if (target !== "note" && !accepted) return;
    }
    getSelection()?.removeAllRanges();
    this.hide();
  }
  async save(color) {
    const selected = this.selection;
    if (!selected || selected.itemId !== this.itemId || this.saving) return;
    const existing = this.surfaces[selected.kind]?.highlights?.find(row => row.id === selected.existing);
    const base = `/api/news/${encodeURIComponent(selected.itemId)}/highlights`;
    this.saving = true;
    this.updateActions();
    try {
      const data = await api(selected.existing ? `${base}/${selected.existing}` : base, selected.existing
        ? (existing?.color === color ? { method: "DELETE" } : { method: "PATCH", body: { color } })
        : { method: "POST", body: { body_kind: selected.kind, start_offset: selected.start, end_offset: selected.end, selected_text: selected.selected_text, color } });
      this.onUpdate(selected.itemId, data);
      if (selected.itemId !== this.itemId) return;
      this.surfaces = data.highlight_surfaces || {};
      getSelection()?.removeAllRanges();
      this.paint();
      if (data.highlight) this.anchor = $(`[data-highlight-id="${data.highlight.id}"]`, this.root);
      this.hide();
    } finally {
      this.saving = false;
      this.updateActions();
    }
  }
}
