import { escapeHTML as e, quoteSourceLabel } from "./ui.js";

export function messageSelection(stream, sourceAttribute, excluded) {
  const selection = getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0), ancestor = range.commonAncestorContainer;
  if (!stream.contains(ancestor)) return null;
  const bubble = (ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement).closest(`[${sourceAttribute}]`);
  if (!bubble || [...bubble.querySelectorAll(excluded)].some(node => range.intersectsNode(node))) return null;
  const text = selection.toString().trim() || range.toString().trim();
  return text ? {text, source:bubble.getAttribute(sourceAttribute), message_id:Number(bubble.closest("[data-message-id]").dataset.messageId)} : null;
}

export const personalQuotes = record => record?.quotes ?? (record?.quote ? [record.quote] : []);
export const articleQuotes = record => record?.quotes ?? (record?.quote_text ? [{text:record.quote_text, source:record.quote_source || "selection"}] : []);

export function quoteToolbar(count) {
  return count < 2 ? "" : `<div class="button-row"><span class="agent-caption">已引用 ${count} 段</span><button type="button" class="reader-tool-btn reader-action-btn--meta" data-clear-quotes>清空</button></div>`;
}

export function articleQuoteCard(quote, index) {
  const remove = index === undefined ? "" : `<button type="button" class="note-delete-btn" data-remove-quote="${index}" aria-label="移除引文，第 ${index+1} 段">×</button>`;
  return `<blockquote class="agent-message-quote">${remove}<span class="agent-quote-label">${e(quoteSourceLabel(quote.source, quote.paragraph))}</span>${e(quote.text)}</blockquote>`;
}
