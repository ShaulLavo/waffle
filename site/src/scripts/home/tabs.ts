// Interactive API code tabs, copy-to-clipboard button, and userland filter tabs.
// Uses hardware-accelerated transform indicators and immediate reduced-motion fallbacks.

function positionIndicator(list: HTMLElement, indicator: HTMLElement, active: HTMLElement): void {
  indicator.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  indicator.style.width = `${active.offsetWidth}px`;
  indicator.style.height = `${active.offsetHeight}px`;
  indicator.style.opacity = "1";
  void list;
}

export function startTabs(): void {
  const tablist = document.querySelector<HTMLElement>("[data-code-tabs]");
  const indicator = document.querySelector<HTMLElement>("[data-tab-indicator]");
  if (!tablist || !indicator) return;

  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const panels = Array.from(document.querySelectorAll<HTMLElement>("[data-code-panel]"));
  const fileLabel = document.querySelector<HTMLElement>("[data-code-file]");
  const copyButton = document.querySelector<HTMLButtonElement>("[data-copy-code]");
  const copyStatus = document.querySelector<HTMLElement>("[data-copy-status]");

  const select = (target: HTMLButtonElement, immediate = false) => {
    const id = target.dataset.tab ?? "";
    const file = target.dataset.file ?? "app.ts";
    for (const tab of tabs) {
      const selected = tab === target;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.codePanel !== id;
    }
    if (fileLabel) fileLabel.textContent = file;
    if (immediate) indicator.style.transition = "none";
    positionIndicator(tablist, indicator, target);
    if (immediate) {
      indicator.getBoundingClientRect();
      indicator.style.transition = "";
    }
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(tab);
      if (index < 0) return;
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const target = tabs[next];
      if (!target) return;
      select(target);
      target.focus();
    });
  }

  const initial = tabs.find((tab) => tab.getAttribute("aria-selected") === "true") ?? tabs[0];
  if (initial) select(initial, true);

  window.addEventListener("resize", () => {
    const current = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
    if (current) positionIndicator(tablist, indicator, current);
  });

  if (copyButton) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const setStatus = (state: "true" | "failed", label: string, announcement: string, ms: number) => {
      copyButton.dataset.copied = state;
      copyButton.setAttribute("aria-label", label);
      if (copyStatus) copyStatus.textContent = announcement;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        delete copyButton.dataset.copied;
        copyButton.setAttribute("aria-label", "Copy code");
        if (copyStatus) copyStatus.textContent = "";
      }, ms);
    };
    copyButton.addEventListener("click", async () => {
      const visible = panels.find((panel) => !panel.hidden);
      const text = visible?.querySelector("pre")?.textContent ?? "";
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setStatus("true", "Copied code", "Code copied to clipboard.", 1800);
      } catch {
        setStatus(
          "failed",
          "Clipboard unavailable; select the code manually",
          "Clipboard unavailable. Select the code block to copy manually.",
          3000,
        );
      }
    });
  }
}

export function startUserlandFilter(): void {
  const bar = document.querySelector<HTMLElement>("[data-bom-filters]");
  const bom = document.getElementById("bom");
  if (!bar || !bom) return;

  const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button[data-filter]"));
  const rows = Array.from(bom.querySelectorAll<HTMLLIElement>("li[data-group]"));
  const countNode = document.querySelector<HTMLElement>("[data-bom-count]");

  const apply = (group: string) => {
    let shown = 0;
    for (const button of buttons) {
      const active = button.dataset.filter === group;
      button.setAttribute("aria-pressed", String(active));
    }
    for (const row of rows) {
      const match = group === "all" || row.dataset.group === group;
      row.hidden = !match;
      if (match) shown += 1;
    }
    const highlight = bom.querySelector<HTMLElement>(".bom__hl");
    if (highlight) highlight.style.opacity = "0";
    if (countNode) countNode.textContent = `${shown} packages`;
  };

  for (const button of buttons) {
    button.addEventListener("click", () => apply(button.dataset.filter ?? "all"));
  }
}
