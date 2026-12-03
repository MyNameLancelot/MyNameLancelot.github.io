(() => {
  const article = document.querySelector(".post-content");
  const details = document.querySelector(".post-toc");
  const navigation = details.querySelector("nav");
  const progress = document.querySelector(".reading-progress");
  const narrowLayout = window.matchMedia("(max-width: 820px)");
  const viewport = document.scrollingElement;
  const headings = [...article.querySelectorAll("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]")]
    .filter((heading) => heading.textContent.trim() && !heading.hasAttribute("data-toc-skip"));

  const list = document.createElement("ul");
  list.className = "toc-list";
  const firstLevel = Math.min(...headings.map((heading) => Number(heading.tagName.slice(1))));
  const entries = headings.map((heading) => {
    const depth = Number(heading.tagName.slice(1)) - firstLevel;
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.className = "toc-link";
    link.href = `#${encodeURIComponent(heading.id)}`;
    link.textContent = heading.textContent.trim();
    link.style.setProperty("--toc-depth", Math.min(depth, 3));
    link.toggleAttribute("data-top-level", depth === 0);
    item.append(link);
    list.append(item);
    return { heading, link };
  });

  let active;
  let requestedFragment = true;
  let endSelection;
  let updatePending = false;

  function revealActiveLink() {
    if (!active || !details.open) return;
    const bounds = navigation.getBoundingClientRect();
    const item = active.link.getBoundingClientRect();
    if (item.top < bounds.top + 4) {
      navigation.scrollTop += item.top - bounds.top - 4;
    } else if (item.bottom > bounds.bottom - 4) {
      navigation.scrollTop += item.bottom - bounds.bottom + 4;
    }
  }

  function updateReadingPosition() {
    updatePending = false;
    const scrollRange = viewport.scrollHeight - viewport.clientHeight;
    const scrollTop = viewport.scrollTop;
    const readingLine = entries.length
      ? parseFloat(getComputedStyle(entries[0].heading).scrollMarginTop) + 4
      : 0;
    let current;
    for (const entry of entries) {
      if (entry.heading.getBoundingClientRect().top > readingLine) break;
      current = entry;
    }

    if (scrollRange > 0 && scrollRange - scrollTop <= 1) {
      // Several headings can share the final scroll position on a short section.
      if (requestedFragment) {
        const target = entries.find(({ link }) => link.hash === window.location.hash);
        const top = target?.heading.getBoundingClientRect().top;
        endSelection = top >= readingLine - 5 && top < viewport.clientHeight ? target : undefined;
      }
      current = endSelection ?? entries.at(-1);
    } else {
      endSelection = undefined;
    }

    requestedFragment = false;
    progress.value = scrollRange > 0 ? scrollTop / scrollRange : 0;
    if (current !== active) {
      active?.link.removeAttribute("aria-current");
      active = current;
      active?.link.setAttribute("aria-current", "location");
      revealActiveLink();
    }
  }

  function scheduleUpdate() {
    if (updatePending) return;
    updatePending = true;
    window.requestAnimationFrame(updateReadingPosition);
  }

  function onFragmentChange() {
    requestedFragment = true;
    scheduleUpdate();
  }

  function updateTocLayout() {
    details.open = !narrowLayout.matches;
    scheduleUpdate();
  }

  if (entries.length) {
    navigation.append(list);
    details.hidden = false;
    navigation.addEventListener("click", (event) => {
      if (!event.target.closest(".toc-link") || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (narrowLayout.matches) details.open = false;
      onFragmentChange();
    });
    details.addEventListener("toggle", revealActiveLink);
    narrowLayout.addEventListener("change", updateTocLayout);
    updateTocLayout();
  }

  for (const table of article.querySelectorAll("table")) {
    if (table.closest(".highlight")) continue;
    const frame = document.createElement("div");
    frame.className = "post-table";
    table.before(frame);
    frame.append(table);
  }

  if (navigator.clipboard) {
    const status = document.createElement("div");
    status.className = "copy-status";
    status.setAttribute("role", "status");
    document.body.append(status);
    let clearStatus;

    for (const code of article.querySelectorAll("pre > code")) {
      const source = code.closest(".highlighter-rouge, figure.highlight") ?? code.parentElement;
      const frame = document.createElement("div");
      const tools = document.createElement("div");
      const copy = document.createElement("button");
      frame.className = "post-code";
      tools.className = "post-code-tools";
      copy.className = "post-copy";
      copy.type = "button";
      copy.textContent = "复制";
      const language = [...source.classList, ...code.classList].find((name) => name.startsWith("language-"));
      if (language) {
        const label = document.createElement("span");
        label.textContent = language.slice("language-".length);
        tools.append(label);
      }
      tools.append(copy);
      source.before(frame);
      frame.append(tools, source);

      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(code.textContent);
          status.textContent = "已复制代码";
        } catch {
          status.textContent = "复制失败，请手动选择代码";
        }
        window.clearTimeout(clearStatus);
        clearStatus = window.setTimeout(() => { status.textContent = ""; }, 2400);
      });
    }
  }

  window.addEventListener("scroll", scheduleUpdate, { passive: true });
  window.addEventListener("hashchange", onFragmentChange);
  window.addEventListener("pageshow", scheduleUpdate);
  new ResizeObserver(scheduleUpdate).observe(article);
  scheduleUpdate();
})();
