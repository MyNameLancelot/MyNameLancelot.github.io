(() => {
  const sidebar = document.querySelector("[data-sidebar]");
  const navigation = document.querySelector("[data-category-nav]");
  const sections = [...navigation.querySelectorAll("a[href^='#']")].flatMap((link) => {
    const section = document.getElementById(link.getAttribute("href").slice(1));
    return section ? [{ link, section }] : [];
  });
  const narrowLayout = window.matchMedia("(max-width: 880px)");
  let activeLink = navigation.querySelector("[aria-current]");
  let framePending = false;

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

    if (current.link !== activeLink) {
      activeLink?.removeAttribute("aria-current");
      activeLink = current.link;
      activeLink.setAttribute("aria-current", "location");
      revealActiveLink(activeLink);
    }
  }

  function scheduleSynchronization() {
    if (framePending) return;
    framePending = true;
    window.requestAnimationFrame(synchronizeCategory);
  }

  function updateHeaderOffset() {
    const occupiedHeight = narrowLayout.matches ? Math.ceil(sidebar.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty("--header-height", `${occupiedHeight}px`);
    scheduleSynchronization();
    if (activeLink) revealActiveLink(activeLink);
  }

  window.addEventListener("scroll", scheduleSynchronization, { passive: true });
  window.addEventListener("hashchange", scheduleSynchronization);
  window.addEventListener("pageshow", updateHeaderOffset);
  narrowLayout.addEventListener("change", updateHeaderOffset);
  new ResizeObserver(updateHeaderOffset).observe(sidebar);
  updateHeaderOffset();
})();
