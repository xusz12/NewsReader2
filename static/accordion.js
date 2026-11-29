import { escapeHTML as e, renderDisclosureChevron } from "./ui.js";

export const disclosureChevron = renderDisclosureChevron("accordion-chevron");

// Shared, multi-open accordion. Expansion belongs to the view, not settings data.
export class Accordion {
  constructor(root) {
    this.root = root;
    this.expanded = new Set();
    root.addEventListener("click", event => {
      const trigger = event.target.closest("[data-accordion-trigger]");
      if (!trigger || !root.contains(trigger)) return;
      const panel = root.querySelector(`#${CSS.escape(trigger.getAttribute("aria-controls"))}`);
      if (!panel) return;
      const open = trigger.getAttribute("aria-expanded") !== "true";
      trigger.setAttribute("aria-expanded", String(open));
      if (!open && panel.contains(document.activeElement)) trigger.focus({preventScroll:true});
      panel.inert = !open;
      panel.closest(".accordion-panel").classList.toggle("is-open", open);
      if (open) this.expanded.add(trigger.id);
      else this.expanded.delete(trigger.id);
    });
    root.addEventListener("keydown", event => {
      const trigger = event.target.closest("[data-accordion-trigger]");
      if (!trigger || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Native button activation must take priority over custom global shortcuts.
      if (["Enter", " "].includes(event.key)) {
        event.stopPropagation();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const group = trigger.closest("[data-accordion]");
      const triggers = [...group.querySelectorAll(":scope > .accordion-item > .accordion-heading > [data-accordion-trigger]")];
      const index = triggers.indexOf(trigger);
      const next = event.key === "Home" ? 0 : event.key === "End" ? triggers.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + triggers.length) % triggers.length;
      event.preventDefault();
      triggers[next].focus();
    });
  }

  html(id, items, { headingLevel = 3, renderContent } = {}) {
    const heading = `h${Math.min(6, Math.max(2, headingLevel))}`;
    return `<div class="accordion" data-accordion>${items.map(item => {
      const trigger = `${id}-${item.id}`, panel = `${trigger}-content`, open = this.expanded.has(trigger);
      const content = renderContent ? renderContent(item) : item.paragraphs.map(paragraph => `<p>${e(paragraph)}</p>`).join("") +
        (item.links || []).map(([label, href]) => `<p><a href="${e(href)}" target="_blank" rel="noopener noreferrer">${e(label)}</a></p>`).join("");
      return `<div class="accordion-item">
        <${heading} class="accordion-heading"><button class="accordion-trigger" id="${e(trigger)}" data-accordion-trigger type="button" aria-expanded="${open}" aria-controls="${e(panel)}">
          <span>${e(item.question)}</span>${disclosureChevron}
        </button></${heading}>
        <div class="accordion-panel${open ? " is-open" : ""}"><div class="accordion-clip">
          <div class="accordion-content" id="${e(panel)}" aria-labelledby="${e(trigger)}" ${open ? "" : "inert"}>${content}</div>
        </div></div>
      </div>`;
    }).join("")}</div>`;
  }
}
