import { $, escapeHTML as e, toast } from "./ui.js";

export function editIdeaTags(root, draft, catalog, edited) {
  const input = $("#ideaTagInput", root), list = $("#ideaTagOptions", root);
  const chips = $("#ideaTagChips", root);
  const row = input.closest(".standalone-tags");
  let options = [], active = -1;
  const observer = new ResizeObserver(position);

  function position() {
    if (list.hidden) return;
    const anchor = input.getBoundingClientRect(), bounds = row.getBoundingClientRect();
    const viewport = window.visualViewport, frame = root.getBoundingClientRect();
    const top = viewport?.offsetTop || 0, height = viewport?.height || innerHeight;
    const below = Math.max(0, Math.min(top + height, frame.bottom) - anchor.bottom);
    const above = Math.max(0, anchor.top - Math.max(top, frame.top));
    const upward = below < Math.min(240, height * .4, list.scrollHeight + 2) && above > below;
    list.style.left = `${Math.max(0, Math.min(anchor.left - bounds.left, row.clientWidth - list.offsetWidth))}px`;
    list.style.maxHeight = `min(240px, 40dvh, ${upward ? above : below}px)`;
    list.style.top = upward ? "auto" : `${anchor.bottom - bounds.top}px`;
    list.style.bottom = upward ? `${bounds.bottom - anchor.top}px` : "auto";
  }

  function suggest(index = -1) {
    const used = new Set(draft.tags.map(tag => tag.toLowerCase()));
    const query = input.value.trim().toLowerCase();
    options = document.activeElement === input ? catalog().filter(tag =>
      !used.has(tag.toLowerCase()) && tag.toLowerCase().includes(query)).slice(0, 10) : [];
    active = index >= 0 && index < options.length ? index : -1;
    list.innerHTML = options.map((tag, i) => `<div role="option" id="ideaTagOption${i}" data-option="${i}" class="select-option" aria-selected="${i === active}">${e(tag)}</div>`).join("");
    if (!options.length) return close();
    if (list.hidden) {
      list.hidden = false;
      observer.observe(row);
      observer.observe(root);
      root.addEventListener("scroll", position, {passive:true});
      window.visualViewport?.addEventListener("resize", position);
      window.visualViewport?.addEventListener("scroll", position);
    }
    position();
    input.setAttribute("aria-expanded", "true");
    if (active >= 0) input.setAttribute("aria-activedescendant", `ideaTagOption${active}`);
    else input.removeAttribute("aria-activedescendant");
  }
  function close() {
    observer.disconnect();
    root.removeEventListener("scroll", position);
    window.visualViewport?.removeEventListener("resize", position);
    window.visualViewport?.removeEventListener("scroll", position);
    options = [];
    active = -1;
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
  function render() {
    chips.innerHTML = draft.tags.map((tag, i) => `<span class="card-tag">${e(tag)}<button type="button" class="note-delete-btn" data-remove="${i}" aria-label="移除标签 ${e(tag)}" ${draft.deleting ? "disabled" : ""}>×</button></span>`).join("");
  }
  function change(tags) {
    draft.tags = tags;
    edited(draft);
    render();
    suggest();
  }
  function add(value) {
    const tag = value.trim();
    if (!tag) return;
    if ([...tag].length > 30 || /[,，\r\n\u0085\u2028\u2029]/u.test(value)) return toast("每个标签最多 30 个字符，不能含换行或逗号");
    if (draft.tags.some(current => current.toLowerCase() === tag.toLowerCase())) return toast("已添加此标签");
    if (draft.tags.length >= 20) return toast("每条想法最多添加 20 个标签");
    input.value = "";
    change([...draft.tags, tag]);
  }
  input.onfocus = () => suggest();
  input.oninput = event => {
    if (!event.isComposing && /[,，]$/u.test(input.value)) add(input.value.slice(0, -1));
    else suggest();
  };
  input.onblur = close;
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      if (!options.length) suggest();
      if (options.length) {
        suggest(event.key === "ArrowDown" ? (active + 1) % options.length : (active <= 0 ? options.length - 1 : active - 1));
        list.children[active]?.scrollIntoView({block:"nearest"});
      }
    } else if (["Enter", ",", "，"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      add(active >= 0 ? options[active] : input.value);
    } else if (event.key === "Backspace" && !input.value && draft.tags.length) {
      event.preventDefault();
      change(draft.tags.slice(0, -1));
    } else if (event.key === "Escape" && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  list.onmousedown = event => event.preventDefault();
  list.onclick = event => {
    const option = event.target.closest("[data-option]");
    if (option) add(options[Number(option.dataset.option)]);
  };
  chips.onclick = event => {
    const button = event.target.closest("[data-remove]");
    if (!button) return;
    change(draft.tags.filter((_, i) => i !== Number(button.dataset.remove)));
    input.focus();
  };
  render();
  return {render, suggest, close};
}
