/* 攻略站导航与阅读辅助 */
(() => {
  "use strict";
  const nav = document.getElementById("guide-nav");
  const toggle = document.querySelector(".nav-toggle");
  if (nav && toggle) {
    const mobile = matchMedia("(max-width: 870px)");
    const setOpen = (open, restore = false) => {
      nav.classList.toggle("open", open);
      toggle.setAttribute("aria-expanded", String(open));
      if (restore && mobile.matches) toggle.focus();
    };
    const sync = () => {
      const focusWasInNav = nav.contains(document.activeElement);
      toggle.hidden = !mobile.matches;
      setOpen(false, focusWasInNav);
    };
    document.querySelector(".topnav").classList.add("nav-ready");
    toggle.addEventListener("click", () => setOpen(toggle.getAttribute("aria-expanded") !== "true"));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && toggle.getAttribute("aria-expanded") === "true") {
        event.preventDefault();
        setOpen(false, true);
      }
    });
    document.addEventListener("click", (event) => {
      if (!nav.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
    });
    mobile.addEventListener("change", sync);
    sync();
  }

  document.querySelector(".skip-guide")?.addEventListener("click", () => {
    document.getElementById("main")?.focus();
  });

  // Make tables keyboard-scrollable only when the container actually overflows.
  const wraps = [...document.querySelectorAll(".tw")];
  if (wraps.length) {
    const onResize = () => wraps.forEach((wrap) => {
      const overflow = wrap.scrollWidth > wrap.clientWidth + 1;
      if (overflow) {
        wrap.tabIndex = 0;
        wrap.setAttribute("role", "region");
        const section = wrap.closest("section")?.querySelector("h2")?.textContent || "";
        wrap.setAttribute("aria-label", section ? section + "表格，可横向滚动" : "表格，可横向滚动");
      } else {
        for (const name of ["tabindex", "role", "aria-label"]) wrap.removeAttribute(name);
      }
    });
    const observer = new ResizeObserver(onResize);
    wraps.forEach((wrap) => observer.observe(wrap));
    onResize();
  }
})();

/* 本地图片的等尺寸占位和回退。 */
const GuideUI = (() => {
  "use strict";
  function avatar(name, folder = "avatar", small = false) {
    const frame = document.createElement("span");
    frame.className = "av" + (small ? " sm" : "");
    frame.dataset.ch = Array.from(name)[0] || "";
    frame.setAttribute("aria-hidden", "true");
    if (folder === "avatar" && name === "暴躁铁皮") return frame;
    const img = document.createElement("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.src = "assets/img/" + folder + "/" + encodeURIComponent(name) + ".png";
    img.addEventListener("error", () => img.remove());
    frame.append(img);
    return frame;
  }

  function addImage(parent, name) {
    const img = document.createElement("img");
    img.className = "picon";
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.src = "assets/img/pact/" + encodeURIComponent(name) + (name === "拉特兰" ? ".svg" : ".png");
    img.addEventListener("error", () => img.remove());
    parent.prepend(img);
  }

  return {avatar, addImage};
})();

/* 盟约卡和详情定位。 */
(() => {
  const cards = [...document.querySelectorAll(".pcard")];
  if (!cards.length) return;
  for (const card of cards) {
    const title = card.querySelector(".nm");
    GuideUI.addImage(title, title.textContent.trim());
  }
  for (const title of document.querySelectorAll(".detail .head .name")) {
    GuideUI.addImage(title, title.textContent.trim());
  }
  for (const row of document.querySelectorAll('#minor tr[id^="minor-"]')) {
    GuideUI.addImage(row.querySelector("th b"), row.id.slice("minor-".length));
  }
  const sync = () => {
    for (const card of cards) {
      if (card.hash === location.hash) card.setAttribute("aria-current", "location");
      else card.removeAttribute("aria-current");
    }
  };
  const focusTarget = () => {
    const detail = document.getElementById(location.hash.slice(1));
    if (detail?.classList.contains("detail")) detail.querySelector("h2")?.focus({preventScroll: true});
    else if (detail?.id === "plist") detail.querySelector("h2")?.focus({preventScroll: true});
  };
  window.addEventListener("hashchange", () => { sync(); focusTarget(); });
  sync();
  if (location.hash) requestAnimationFrame(focusTarget);
})();

for (const title of document.querySelectorAll(".boss .nm")) {
  const portraits = document.createElement("span");
  portraits.className = "boss-portraits";
  for (const name of title.textContent.trim().split(" / ")) portraits.append(GuideUI.avatar(name, "boss"));
  title.prepend(portraits);
}

(() => {
  const form = document.getElementById("strategy-search");
  if (!form) return;
  const input = form.querySelector("input");
  const reset = form.querySelector("button");
  const summary = document.getElementById("strategy-count");
  const empty = document.getElementById("strategy-empty");
  const groups = [...document.querySelectorAll("section[id^=st-]")].map((section) => ({
    section,
    rows: [...section.querySelectorAll("tbody tr")].map((row) => ({
      row, text: row.textContent.normalize("NFKC").toLowerCase()
    }))
  }));
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const apply = () => {
    const tokens = input.value.trim().normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
    let hits = 0;
    for (const {section, rows} of groups) {
      let visible = 0;
      for (const {row, text} of rows) {
        row.hidden = !tokens.every((t) => text.includes(t));
        if (!row.hidden) visible++;
      }
      section.hidden = visible === 0;
      hits += visible;
      const jumps = document.querySelectorAll('a[href="#' + section.id + '"]');
      jumps.forEach((jump) => jump.hidden = section.hidden);
    }
    const outline = document.querySelector(".guide-outline");
    if (outline) outline.hidden = !hits;
    empty.hidden = !!hits;
    reset.setAttribute("aria-disabled", String(!input.value));
    summary.textContent = hits + " / " + total + " 项策略";
  };
  form.hidden = false;
  for (const b of [reset, empty.querySelector("button")]) b.addEventListener("click", () => {
    input.value = "";
    apply();
    input.focus();
  });
  input.addEventListener("input", apply);
  apply();
})();
