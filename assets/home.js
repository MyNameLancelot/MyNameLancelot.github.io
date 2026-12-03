(() => {
  const sidebar = document.querySelector("[data-sidebar]");
  const navigation = document.querySelector("[data-category-nav]");
  const readingProgress = sidebar.querySelector(".reading-progress");
  const viewport = document.scrollingElement;
  const sections = [...navigation.querySelectorAll("a[href^='#']")].flatMap((link) => {
    const section = document.getElementById(link.getAttribute("href").slice(1));
    return section ? [{ link, section }] : [];
  });
  const narrowLayout = window.matchMedia("(max-width: 880px)");
  let active = sections[0];
  let framePending = false;
  let fragmentChanged = true;
  let selectedAtPageEnd;

  function revealActiveLink(link) {
    const bounds = navigation.getBoundingClientRect();
    const item = link.getBoundingClientRect();
    const padding = 4;

    if (narrowLayout.matches) {
      if (item.left < bounds.left + padding) {
        navigation.scrollLeft += item.left - bounds.left - padding;
      } else if (item.right > bounds.right - padding) {
        navigation.scrollLeft += item.right - bounds.right + padding;
      }
    } else {
      if (item.top < bounds.top + padding) {
        navigation.scrollTop += item.top - bounds.top - padding;
      } else if (item.bottom > bounds.bottom - padding) {
        navigation.scrollTop += item.bottom - bounds.bottom + padding;
      }
    }
  }

  function synchronizeCategory() {
    framePending = false;

    // Use the same offset as native fragment jumps, including the mobile header.
    const sectionOffset = parseFloat(getComputedStyle(sections[0].section).scrollMarginTop);
    const readingLine = sectionOffset + 4;
    let current = sections[0];
    for (const entry of sections) {
      if (entry.section.getBoundingClientRect().top > readingLine) break;
      current = entry;
    }

    const scrollRange = viewport.scrollHeight - viewport.clientHeight;
    const scrollTop = viewport.scrollTop;
    if (scrollRange > 0 && scrollRange - scrollTop <= 1) {
      // Final sections can share the same scroll position when the page ends.
      if (fragmentChanged) {
        const target = sections.find(({ link }) => link.hash === window.location.hash);
        const top = target?.section.getBoundingClientRect().top;
        selectedAtPageEnd = top >= sectionOffset - 1 && top < viewport.clientHeight ? target : undefined;
      }
      current = selectedAtPageEnd ?? sections.at(-1);
    } else {
      selectedAtPageEnd = undefined;
    }
    fragmentChanged = false;
    readingProgress.value = scrollRange > 0 ? scrollTop / scrollRange : 0;

    if (current !== active) {
      active.link.removeAttribute("aria-current");
      active.section.removeAttribute("data-current");
      active = current;
      active.link.setAttribute("aria-current", "location");
      active.section.setAttribute("data-current", "");
      revealActiveLink(active.link);
    }
  }

  function scheduleSynchronization() {
    if (framePending) return;
    framePending = true;
    window.requestAnimationFrame(synchronizeCategory);
  }

  function synchronizeFragment() {
    fragmentChanged = true;
    scheduleSynchronization();
  }

  function updateHeaderOffset() {
    const occupiedHeight = narrowLayout.matches ? Math.ceil(sidebar.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty("--header-height", `${occupiedHeight}px`);
    scheduleSynchronization();
    revealActiveLink(active.link);
  }

  window.addEventListener("scroll", scheduleSynchronization, { passive: true });
  window.addEventListener("hashchange", synchronizeFragment);
  navigation.addEventListener("click", (event) => {
    if (event.target.closest("a")?.hash === window.location.hash) synchronizeFragment();
  });
  window.addEventListener("pageshow", updateHeaderOffset);
  narrowLayout.addEventListener("change", updateHeaderOffset);
  new ResizeObserver(updateHeaderOffset).observe(sidebar);
  updateHeaderOffset();
})();
