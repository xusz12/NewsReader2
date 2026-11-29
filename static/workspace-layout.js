import { $, mobileViewport, persist, singlePane, storage } from "./ui.js";

const preferenceKey = "newsreader_workbench_nav_collapsed";

export class WorkspaceLayout {
  constructor() {
    this.root = $(".app-root");
    this.panel = $("#personalAssistantPanel");
    this.toggle = $("#toggleNavBtn");
    this.preferCollapsed = storage(preferenceKey, "false") === "true";
    this.toggle.onclick = () => {
      const collapse = this.toggle.getAttribute("aria-expanded") === "true";
      if (this.mode === "wide") {
        this.preferCollapsed = collapse;
        persist(preferenceKey, String(collapse));
      } else {
        this.temporaryCollapsed = collapse;
      }
      this.sync();
    };
    window.addEventListener("storage", event => {
      if (event.key !== preferenceKey && event.key !== null) return;
      this.preferCollapsed = storage(preferenceKey, "false") === "true";
      this.sync();
    });
    this.sync();
    new ResizeObserver(() => this.sync()).observe(this.root);
    mobileViewport.addEventListener("change", () => this.sync());
  }

  sync({restorePanels = false} = {}) {
    const html = document.documentElement;
    const mobile = mobileViewport.matches;
    const assistant = this.root.classList.contains("assistant-open");
    const width = this.root.clientWidth;
    const available = width - (assistant && !mobile ? this.panel.getBoundingClientRect().width : 0);
    const mode = mobile ? "mobile" : available >= 1280 ? "wide" : assistant ? "alongside" : "compact";
    if (this.mode !== mode) this.temporaryCollapsed = null;
    this.mode = mode;
    const collapsed = !mobile && (mode === "wide" ? this.preferCollapsed : this.temporaryCollapsed ?? true);
    html.classList.toggle("drawer-navigation", mobile);
    html.classList.toggle("nav-collapsed", collapsed);
    html.classList.toggle("compact-workspace", available < 1280);
    this.toggle.setAttribute("aria-expanded", String(!collapsed));
    this.toggle.title = collapsed ? "展开左侧导航" : "收起左侧导航";
    this.toggle.setAttribute("aria-label", this.toggle.title);

    const styles = getComputedStyle(html);
    const pixels = name => parseFloat(styles.getPropertyValue(name));
    const navWidth = pixels(collapsed ? "--sidebar-collapsed-width" : "--sidebar-width");
    const listMinimum = pixels($("#feedView").classList.contains("settings-active") ? "--settings-list-width" : "--feed-min-width");
    const single = mobile || (assistant && width < 1100) || available - navWidth < listMinimum + pixels("--reader-min-width");
    html.classList.toggle("single-pane", single);
    if (singlePane.matches !== single) {
      singlePane.matches = single;
      singlePane.dispatchEvent(new CustomEvent("change", {detail:{restorePanels}}));
    }
  }
}
