/* 两页共用的干员筛选控件。 */
const GuideFilter = (() => {
  "use strict";
  const {tiers, triggerLabels, pactName, createMatcher} = GuideRules;
  const filterableMinors = Object.keys(MINORS).filter((pact) => !MINORS[pact].jingrui);
  const allowedPacts = [...CORE_LIST, ...filterableMinors];
  const makeButton = (label, className) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
  };

  function mount(host, onChange, {dialog} = {}) {
    const params = new URLSearchParams(location.search);
    const chosen = (param, valid, transform = (v) => v) =>
      new Set(params.getAll(param).map(transform).filter((v) => valid.includes(v)));
    let mode = "or";
    try { if (localStorage.getItem("sg_fmode") === "and") mode = "and"; } catch {}
    if (params.get("match") === "or" || params.get("match") === "and") mode = params.get("match");
    const exact = params.get("op")?.trim() || "";
    const state = {
      q: exact || params.get("q") || "", exact, mode,
      pacts: chosen("pact", allowedPacts, pactName),
      tiers: chosen("tier", tiers),
      triggers: chosen("trigger", triggerLabels)
    };
    host.innerHTML = `
      <div class="filter-top">
        <label class="filter-search"><span class="guide-sr">搜索干员</span>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></svg>
          <input type="search" placeholder="搜索干员、盟约或特质" autocomplete="off">
        </label>
        <button class="filter-reset" type="button" aria-disabled="true">清除筛选</button>
      </div>
      <div class="filter-tier" role="group" aria-label="等阶"><span class="flabel">等阶</span><div data-options="tiers"></div></div>
      <details class="filter-detail">
        <summary>盟约与触发时机 <span class="filter-count"></span></summary>
        <div class="filter-more">
          <fieldset class="filter-group"><legend>核心盟约</legend><div data-options="core"></div></fieldset>
          <fieldset class="filter-group"><legend>附盟约</legend><div data-options="minor"></div><small class="filter-hint">绝技按上场精锐数量触发。</small></fieldset>
          <div class="filter-matching">
            <div role="group" aria-label="多个盟约的匹配方式" data-options="mode"></div>
            <span>勾选多个盟约时生效</span>
          </div>
          <fieldset class="filter-group"><legend>触发时机</legend><div data-options="triggers"></div></fieldset>
        </div>
      </details>`;
    const input = host.querySelector("input");
    const reset = host.querySelector(".filter-reset");
    const details = host.querySelector("details");
    const counter = host.querySelector(".filter-count");
    const controls = [];
    input.value = state.q;
    const more = details.querySelector(".filter-more");
    let advanced;
    if (dialog) {
      advanced = makeButton("高级筛选", "guide-action filter-advanced");
      advanced.setAttribute("aria-haspopup", "dialog");
      advanced.setAttribute("aria-controls", dialog.id);
      advanced.append(" ", counter);
      advanced.addEventListener("click", () => dialog.showModal());
      host.querySelector(".filter-tier").append(advanced);
      dialog.querySelector(".dialog-filters").append(more);
      details.remove();
    } else if (state.pacts.size || state.triggers.size) {
      details.open = true;
    }

    function addOptions(container, key, options) {
      const box = (container === 'tiers' ? host : more).querySelector('[data-options="' + container + '"]');
      options.forEach((opt) => {
        const {value, label} = typeof opt === "string" ? {value: opt, label: opt} : opt;
        const b = makeButton(label, "fchip");
        b.dataset.value = value;
        controls.push({b, key, value});
        b.addEventListener("click", () => {
          if (key === "mode") {
            state.mode = value;
            try { localStorage.setItem("sg_fmode", value); } catch {}
          } else {
            const set = state[key];
            if (set.has(value)) set.delete(value); else set.add(value);
          }
          apply(true);
        });
        box.append(b);
      });
    }

    addOptions("tiers", "tiers", tiers);
    addOptions("core", "pacts", CORE_LIST);
    addOptions("minor", "pacts", filterableMinors.map((value) => ({
      value, label: value === "协防干员" ? "协防" : value
    })));
    addOptions("mode", "mode", [{value: "or", label: "任一盟约"}, {value: "and", label: "同时满足"}]);
    addOptions("triggers", "triggers", triggerLabels);

    function updateAddress() {
      const url = new URL(location.href);
      for (const name of ["op", "q", "pact", "tier", "trigger", "match"]) url.searchParams.delete(name);
      if (state.exact) url.searchParams.set("op", state.exact);
      else if (state.q.trim()) url.searchParams.set("q", state.q.trim());
      for (const p of state.pacts) url.searchParams.append("pact", p);
      for (const t of state.tiers) url.searchParams.append("tier", t);
      for (const t of state.triggers) url.searchParams.append("trigger", t);
      if (state.pacts.size > 1) url.searchParams.set("match", state.mode);
      if (url.href !== location.href) {
        try { history.replaceState(history.state, "", url); } catch {}
      }
    }

    function apply(write = false) {
      controls.forEach(({b, key, value}) => {
        const active = key === "mode" ? state.mode === value : state[key].has(value);
        b.classList.toggle("on", active);
        b.setAttribute("aria-pressed", String(active));
      });
      const extraCount = state.pacts.size + state.triggers.size;
      counter.textContent = extraCount ? "· " + extraCount : "";
      advanced?.classList.toggle("has-filters", extraCount > 0);
      reset.setAttribute("aria-disabled", String(!(state.q || state.tiers.size || extraCount)));
      if (write) updateAddress();
      onChange(createMatcher(state), state);
    }

    function clear(moveFocus = false) {
      input.value = state.q = state.exact = "";
      state.pacts.clear();
      state.tiers.clear();
      state.triggers.clear();
      apply(true);
      if (moveFocus) input.focus();
    }

    input.addEventListener("input", () => {
      state.q = input.value;
      state.exact = "";
      apply(true);
    });
    reset.addEventListener("click", () => {
      if (reset.getAttribute("aria-disabled") === "false") clear();
    });
    apply();
    return {clear, input};
  }

  function emptyText(state, name = "干员") {
    if (state.mode === "and" && state.pacts.size > 1) return "没有符合条件的" + name + "。可以切到「任一盟约」，或减少筛选条件。";
    if (state.q.trim()) return "没有找到符合「" + state.q.trim() + "」的" + name + "。可以试试更短的关键词或清除筛选。";
    return "没有符合条件的" + name + "。可以减少筛选条件再试。";
  }

  return {mount, emptyText};
})();
