/* 阵容配置器 */
(() => {
  "use strict";
  const R = GuideRules;
  const $ = (id) => document.getElementById(id);
  const byName = new Map(OPS.map((op) => [op.n, op]));
  const STORE = "sg_comp_v1";
  const SAVES = "sg_comp_saves_v1";
  const app = $("app");
  const pool = $("pool");
  const slots = $("slots");
  const switcher = document.querySelector(".build-switch");
  const mobile = matchMedia("(max-width: 860px)");
  let activePanel = "pool-panel";
  let draftReadFailed = false;
  let draftWritten = null;
  let lineup = new Map();
  let evaluated;
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) || "[]");
    if (!Array.isArray(raw)) throw new Error("Invalid draft");
    lineup = R.normalizeSnapshot(raw, byName);
    if (raw.length) draftWritten = true;
  } catch {
    draftReadFailed = true;
  }
  const poolCards = new Map();
  const groupOrder = [...CORE_LIST, "附盟约专属"];
  let lineupDetails = new Set();

  function node(tag, text = "", className = "") {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = className;
    return el;
  }

  function button(text, action, label = "") {
    const b = node("button", text, "guide-action");
    b.type = "button";
    if (action) b.dataset.act = action;
    if (label) b.setAttribute("aria-label", label);
    return b;
  }

  function link(text, href, className = "") {
    const a = node("a", text, className);
    a.href = href;
    return a;
  }

  function announce(text) {
    $("buildMessage").textContent = text;
  }

  const panels = new Map([...switcher.querySelectorAll("[role=tab]")].map((tab) => {
    const panel = $(tab.dataset.target);
    return [panel.id, {panel, tab, scroll: panel.querySelector(".pane-scroll"), top: 0}];
  }));
  function setPanel(id) {
    activePanel = id;
    switcher.hidden = !mobile.matches;
    for (const [name, item] of panels) {
      const {panel, tab, scroll} = item;
      const selected = name === id;
      const hide = mobile.matches && !selected;
      if (hide && !panel.hidden) item.top = scroll.scrollTop;
      const reveal = !hide && panel.hidden;
      panel.hidden = hide;
      if (reveal) scroll.scrollTop = item.top;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (mobile.matches) {
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", tab.id);
      } else {
        panel.removeAttribute("role");
        panel.setAttribute("aria-labelledby", panel.querySelector("h2").id);
      }
    }
  }

  mobile.addEventListener("change", () => {
    const focused = document.activeElement;
    const focusedPanel = focused.closest(".build > .work-panel");
    setPanel(focusedPanel?.id || activePanel);
    if (!mobile.matches && switcher.contains(focused)) panels.get(activePanel).scroll.focus({preventScroll: true});
  });
  switcher.addEventListener("click", (event) => {
    const tab = event.target.closest("button[data-target]");
    if (tab) {
      setPanel(tab.dataset.target);
      tab.focus({preventScroll: true});
    }
  });
  switcher.addEventListener("keydown", (event) => {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const ids = [...panels.keys()];
    const index = ids.indexOf(activePanel);
    const next = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1
      : (index + ids.length + (event.key === "ArrowRight" ? 1 : -1)) % ids.length;
    event.preventDefault();
    setPanel(ids[next]);
    panels.get(activePanel).tab.focus({preventScroll: true});
  });
  $("lineup-empty").querySelector("button").addEventListener("click", () => {
    setPanel("pool-panel");
    if (mobile.matches) panels.get("pool-panel").tab.focus({preventScroll: true});
    else filters.input.focus({preventScroll: true});
  });

  function revealIn(scroller, target) {
    const frame = scroller.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const padding = 6;
    if (box.top < frame.top + padding) scroller.scrollTop += box.top - frame.top - padding;
    else if (box.bottom > frame.bottom - padding) scroller.scrollTop += box.bottom - frame.bottom + padding;
  }

  function snapshot() {
    return [...lineup].map(([n, {cnt, field}]) => ({n, cnt, field}));
  }

  function updateDraftStatus() {
    $("draftState").textContent = draftWritten === false
      ? "草稿未能写入，当前配置仍可复制"
      : draftReadFailed ? "未能读取此前的草稿"
      : draftWritten ? "草稿已保存在本机" : "修改后自动保存草稿";
    $("draftState").classList.toggle("message-warn", draftWritten === false || draftReadFailed);
  }

  function persistDraft() {
    try {
      localStorage.setItem(STORE, JSON.stringify(snapshot()));
      draftReadFailed = false;
      draftWritten = true;
    } catch {
      draftWritten = false;
    }
    updateDraftStatus();
  }

  const pactBadges = (op) => R.pactsOf(op).map((p) =>
    link(p === "协防干员" ? "协防" : p, R.pactHref(p), "chip" + (R.terms(op.c).includes(p) ? " hot" : "")));

  function operatorHead(op) {
    const head = node("div", "", "operator-name");
    head.append(GuideUI.avatar(op.n, "avatar", true), node("strong", op.n), node("span", op.t, "operator-tier"));
    if (ENGINE.has(op.n)) head.append(node("span", "叠层", "op-role engine"));
    else if (FNOPS.has(op.n)) head.append(node("span", "功能", "op-role"));
    return head;
  }

  for (const name of groupOrder) {
    const section = node("div", "", "pool-group");
    const h = node("h3", name);
    const cards = [];
    const groupOps = OPS.filter((op) => (R.terms(op.c)[0] || "附盟约专属") === name)
      .sort((a, b) => R.tierIndex(a) - R.tierIndex(b));
    section.append(h);
    for (const op of groupOps) {
      const row = node("article", "", "poolop");
      const badges = node("div", "", "op-badges");
      badges.append(...pactBadges(op));
      const add = button("加入", "add", "加入" + op.n);
      add.dataset.op = op.n;
      add.classList.add("pool-add");
      const trait = node("p", op.tr, "op-trait");
      const details = node("div", "", "pool-copy");
      const identity = node("div", "", "op-ident");
      identity.append(operatorHead(op), badges);
      details.append(identity, trait);
      row.append(details, add);
      section.append(row);
      const card = {op, row, add};
      cards.push(card);
      poolCards.set(op.n, card);
    }
    section.cards = cards;
    pool.append(section);
  }

  function updatePoolButton(name) {
    const card = poolCards.get(name);
    if (!card) return;
    const {row, add, op} = card;
    const entry = lineup.get(name);
    row.classList.toggle("in", !!entry);
    add.textContent = entry ? "已加入" : "＋ 加入";
    add.setAttribute("aria-disabled", String(!!entry));
    const suffix = entry && R.isElite(op, entry) ? "，已是精锐" : "";
    add.setAttribute("aria-label", entry ? name + "已加入阵容" + suffix : "加入" + name);
  }

  pool.addEventListener("click", (event) => {
    const b = event.target.closest('button[data-act="add"]');
    const n = b?.dataset.op;
    if (!n || lineup.has(n)) return;
    lineup.set(n, {cnt: 1, field: true});
    completeEdit(n, n + "已上场");
  });

  const filters = GuideFilter.mount($("filters"), (matches, filterState) => {
    let count = 0;
    for (const section of pool.children) {
      let shown = 0;
      for (const {op, row} of section.cards) {
        row.hidden = !matches(op);
        if (!row.hidden) shown++;
      }
      section.hidden = !shown;
      count += shown;
    }
    $("pool-scroll").scrollTop = 0;
    $("pool-count").textContent = count + " / " + OPS.length + " 名干员";
    $("pool-empty").hidden = !!count;
    $("pool-empty").querySelector("p").textContent = count ? "" : GuideFilter.emptyText(filterState);
  }, {dialog: $("filterDialog")});
  $("pool-empty").querySelector("button").addEventListener("click", () => filters.clear(true));

  function slotCard(n) {
    const op = byName.get(n);
    const entry = lineup.get(n);
    const max = R.eliteAt(op);
    const card = node("article", "", "slot");
    card.dataset.op = n;
    const head = operatorHead(op);
    if (R.isElite(op, entry)) head.append(node("span", "精锐", "elite-tag"));
    const badges = node("div", "", "op-badges");
    badges.append(...pactBadges(op));
    const tools = node("div", "", "slot-tools");
    const stepper = node("div", "", "stepper");
    stepper.setAttribute("role", "group");
    stepper.setAttribute("aria-label", n + "的同名张数");
    const minus = button("−", "dec", "减少" + n + "的同名张数");
    const plus = button("＋", "inc", "增加" + n + "的同名张数");
    minus.setAttribute("aria-disabled", String(entry.cnt <= 1));
    plus.setAttribute("aria-disabled", String(entry.cnt >= max));
    const amount = node("span", entry.cnt + " / " + max, "step-amount");
    amount.setAttribute("aria-label", "已选 " + entry.cnt + " 张，" + max + " 张合成精锐");
    stepper.append(minus, amount, plus);
    const destination = entry.field ? "移到整备" : "派上场";
    const move = button(destination, "field", n + destination);
    const remove = button("移除", "del", "移除" + n);
    remove.classList.add("quiet");
    tools.append(stepper, move, remove);
    const details = node("details", "", "slot-trait");
    details.open = lineupDetails.has(n);
    details.append(node("summary", "特质"), node("p", op.tr));
    details.addEventListener("toggle", () => {
      if (!details.isConnected) return;
      if (details.open) lineupDetails.add(n);
      else lineupDetails.delete(n);
    });
    const catalog = link("图鉴 ↗", "operators.html?op=" + encodeURIComponent(n), "mini-link");
    catalog.setAttribute("aria-label", "在图鉴查看" + n);
    const info = node("div", "", "slot-info");
    info.append(details, catalog);
    const identity = node("div", "", "op-ident");
    identity.append(head, badges);
    card.append(identity, tools, info);
    return card;
  }

  function renderLineup(restore) {
    const {all, field, bench} = evaluated;
    $("cntField").textContent = field.length;
    $("cntField").classList.toggle("over-limit", field.length > 8);
    $("cntBench").textContent = bench.length;
    $("cntEng").textContent = all.filter((n) => ENGINE.has(n)).length;
    $("slotCount").textContent = all.length ? all.length + " 名干员" : "";
    $("mobileCount").textContent = all.length;
    $("lineup-empty").hidden = !!all.length;
    slots.replaceChildren();
    const visibleCards = new Map();
    for (const [title, list] of [["上场", field], ["整备区", bench]]) {
      if (!list.length) continue;
      const group = node("div", "", "slot-group");
      const subhead = node("h3", title);
      subhead.append(node("span", title === "上场" ? list.length + " / 8" : list.length + " 名"));
      group.append(subhead);
      for (const n of list) {
        const card = slotCard(n);
        visibleCards.set(n, card);
        group.append(card);
      }
      slots.append(group);
    }
    const noLineup = !all.length;
    for (const id of ["saveBtn", "clearBtn", "copyBtn"]) $(id).disabled = noLineup;
    if (restore) {
      const next = visibleCards.get(restore.n)?.querySelector('[data-act="' + restore.act + '"]')
        || [...visibleCards.values()][Math.min(restore.index, all.length - 1)]?.querySelector('[data-act="field"]')
        || $("lineup-empty").querySelector("button");
      next.focus({preventScroll: true});
      revealIn($("lineup-scroll"), next);
    }
  }

  slots.addEventListener("click", (event) => {
    const b = event.target.closest("button[data-act]");
    if (!b || b.getAttribute("aria-disabled") === "true") return;
    const n = b.closest(".slot").dataset.op;
    const index = [...evaluated.field, ...evaluated.bench].indexOf(n);
    const entry = lineup.get(n);
    const op = byName.get(n);
    const act = b.dataset.act;
    let message;
    if (act === "inc" || act === "dec") {
      entry.cnt += act === "inc" ? 1 : -1;
      message = n + (R.isElite(op, entry) ? "已合成精锐" : "，当前 " + entry.cnt + " 张");
    } else if (act === "field") {
      entry.field = !entry.field;
      message = n + (entry.field ? "已上场" : "已移到整备区");
    } else {
      lineup.delete(n);
      lineupDetails.delete(n);
      message = n + "已移除";
    }
    completeEdit(n, message, {n, act, index});
  });

  function pactCard(stats, isCore) {
    const {pact, count, state, goal, bonus, meta} = stats;
    const text = pact === "协防干员" ? "协防" : pact;
    const card = node("article", "", "pact-state");
    card.classList.toggle("active", state === "激活" || state === "质变");
    card.classList.toggle("lost", state === "失效");
    const head = node("div", "", "pact-card-head");
    const title = link(text, R.pactHref(pact));
    GuideUI.addImage(title, pact);
    head.append(title, node("span", state, "state-label"));
    const p = node("p", "", "pact-count");
    if (state === "失效") p.textContent = count + " 名上场，独行仅限 1 人";
    else if (isCore) p.textContent = state === "质变" ? count + " 名上场"
      : count + " 名上场" + (bonus ? "＋调和 1" : "") + " · " + goal + " 人" + (goal === 3 ? "激活" : "质变");
    else p.textContent = count + " / " + goal + (meta.jingrui ? " 名上场精锐" : meta.bench ? " 名 · 含整备区" : " 名上场");
    card.append(head, p);
    if (count > 0 && state !== "失效") {
      const progress = node("progress");
      progress.max = goal;
      progress.value = Math.min(goal, count + (bonus && goal === 3 ? 1 : 0));
      progress.setAttribute("aria-label", text + "激活人数进度");
      card.append(progress);
    }
    if (count > 0) {
      const details = node("details", "", "pact-note");
      details.append(node("summary", "效果"), node("p", isCore ? CORE_EFFECT[pact] : meta.note));
      if (pact !== "绝技") {
        details.append(link("查干员 ↗", "operators.html?pact=" + encodeURIComponent(pact), "mini-link"));
      }
      card.append(details);
    }
    return card;
  }

  function renderPacts() {
    const {core, minor, field} = evaluated;
    const represented = $("pstats");
    const inactive = $("unrepresented-list");
    const all = [...core, ...minor];
    const active = all.filter((p) => p.state === "激活" || p.state === "质变");
    const missing = all.filter((p) => p.count === 0);
    $("activeCount").textContent = active.length + " 项生效";
    $("mobileActive").textContent = active.length;
    represented.replaceChildren();
    const current = all.filter((p) => p.count > 0).sort((a, b) =>
      Number(active.includes(b)) - Number(active.includes(a)) || b.count - a.count);
    if (!current.length) represented.append(node("p", "加入干员后，这里会显示对应的盟约和激活人数。", "panel-hint"));
    for (const p of current) represented.append(pactCard(p, core.includes(p)));
    inactive.replaceChildren(...missing.map(({pact}) =>
      link(pact === "协防干员" ? "协防" : pact, R.pactHref(pact), "chip")));
    $("unrepresented").querySelector("summary span").textContent = "· " + missing.length + " 项";
    $("unrepresented").hidden = missing.length === 0;

    const warnings = [];
    if (field.length > 8) warnings.push("上场 " + field.length + " 名，超过初始 8 个部署位。实战请检查轮换或腾位机制。");
    if (minor.some((p) => p.state === "失效")) warnings.push("有两名以上独行干员在场。移至只剩一名，即可激活独行。");
    if (field.length >= 3 && !core.some((p) => active.includes(p))) warnings.push("当前没有激活核心盟约。可以检查上场人数或调和。");
    const warnbox = $("warnbox");
    warnbox.replaceChildren(...warnings.map((text) => node("li", text)));
    warnbox.hidden = !warnings.length;
  }

  function render(restore) {
    evaluated = R.evaluate(lineup, byName, CORE_LIST, MINORS);
    renderLineup(restore);
    renderPacts();
  }

  function completeEdit(changed, message, restore) {
    persistDraft();
    render(restore);
    if (changed) updatePoolButton(changed);
    else poolCards.forEach((_, n) => updatePoolButton(n));
    announce(message);
  }

  $("clearBtn").addEventListener("click", () => {
    if (!lineup.size || !confirm("清空当前草稿？已有命名存档会保留。")) return;
    lineup.clear();
    lineupDetails.clear();
    completeEdit(null, "已清空当前草稿");
    $("savesBtn").focus({preventScroll: true});
  });

  function timeLabel(ts) {
    const date = new Date(ts);
    if (!Number.isFinite(date.getTime())) return "";
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
    }).format(date);
  }

  function readSaves() {
    try {
      const data = JSON.parse(localStorage.getItem(SAVES) || "[]");
      if (!Array.isArray(data) || !data.every((s) => s && typeof s.name === "string" && Array.isArray(s.data))) return null;
      return data;
    } catch {
      return null;
    }
  }

  function persistSaves(data) {
    try {
      localStorage.setItem(SAVES, JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  function renderSaves(focusIndex, focusAction) {
    const saves = readSaves();
    const box = $("saves");
    const empty = !saves?.length;
    $("saveCount").textContent = empty ? "" : "· " + saves.length + " 套";
    box.replaceChildren();
    if (empty) {
      box.append(node("p", !saves
        ? "无法读取浏览器的本机存档。当前阵容仍可复制。"
        : "还没有存档。配好后点「保存配置」。", "panel-hint"));
    } else {
      for (const [index, save] of saves.entries()) {
        const rec = node("article", "", "saverow");
        rec.dataset.index = index;
        const entries = R.normalizeSnapshot(save.data, byName);
        const fieldCount = [...entries.values()].filter(({field}) => field).length;
        const meta = [entries.size + " 名干员", "上场 " + fieldCount, timeLabel(save.ts)].filter(Boolean).join(" · ");
        const description = node("div", "", "save-description");
        description.append(node("strong", save.name), node("small", meta));
        const actions = node("div", "", "save-actions");
        actions.append(
          button("载入", "load", "载入存档 " + save.name),
          button("覆盖", "replace", "将当前配置覆盖到存档 " + save.name),
          button("删除", "del", "删除存档 " + save.name)
        );
        rec.append(description, actions);
        box.append(rec);
      }
    }
    if (focusAction) {
      const row = box.querySelector('[data-index="' + focusIndex + '"]');
      (row?.querySelector('[data-act="' + focusAction + '"]') || savesDialog.querySelector("[data-close]")).focus();
    }
  }

  function savesStatus(text) {
    const status = $("savesMessage");
    status.textContent = text;
    status.hidden = !text;
  }

  $("saves").addEventListener("click", (event) => {
    const b = event.target.closest("button[data-act]");
    if (!b) return;
    const index = Number(b.closest(".saverow").dataset.index);
    const saves = readSaves();
    if (!saves?.[index]) {
      renderSaves();
      savesStatus("无法读取这个存档");
      return;
    }
    const rec = saves[index];
    savesStatus("");
    if (b.dataset.act === "load") {
      if (lineup.size && !confirm("载入「" + rec.name + "」会替换当前草稿。继续？")) return;
      const imported = R.normalizeSnapshot(rec.data, byName);
      if (!imported.size) {
        savesStatus("这个存档没有可以载入的干员");
        return;
      }
      lineup = imported;
      lineupDetails.clear();
      completeEdit(null, "已载入「" + rec.name + "」");
      savesDialog.close();
      const item = panels.get("lineup-panel");
      item.top = 0;
      setPanel("lineup-panel");
      item.scroll.scrollTop = 0;
      (mobile.matches ? item.tab : item.scroll).focus({preventScroll: true});
    } else if (b.dataset.act === "replace") {
      if (!lineup.size) {
        savesStatus("当前配置为空，无法覆盖");
        return;
      }
      if (!confirm("将当前配置覆盖到「" + rec.name + "」？")) return;
      saves[index] = {name: rec.name, ts: Date.now(), data: snapshot()};
      if (!persistSaves(saves)) {
        savesStatus("覆盖失败，原存档未改动");
        return;
      }
      renderSaves(index, "replace");
      savesStatus("已覆盖「" + rec.name + "」");
    } else {
      if (!confirm("删除本机存档「" + rec.name + "」？")) return;
      saves.splice(index, 1);
      if (!persistSaves(saves)) {
        savesStatus("删除失败，原存档未改动");
        return;
      }
      renderSaves(Math.min(index, saves.length - 1), "load");
      savesStatus("已删除「" + rec.name + "」");
    }
  });

  const saveDialog = $("saveDialog");
  const copyDialog = $("copyDialog");
  const savesDialog = $("savesDialog");
  const rulesDialog = $("rulesDialog");
  $("rulesBtn").addEventListener("click", () => rulesDialog.showModal());
  $("savesBtn").addEventListener("click", () => {
    renderSaves();
    savesStatus("");
    savesDialog.showModal();
  });
  for (const dialog of app.querySelectorAll("dialog")) {
    dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
  }
  const saveName = $("saveForm").elements.namedItem("name");
  const saveError = $("saveError");
  $("saveBtn").addEventListener("click", () => {
    saveError.hidden = true;
    saveName.value = "阵容 " + timeLabel(Date.now());
    saveDialog.showModal();
    saveName.select();
  });
  $("saveForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = saveName.value.trim();
    const error = (text) => {
      saveError.textContent = text;
      saveError.hidden = false;
    };
    if (!name) return error("请输入存档名称。");
    const saves = readSaves();
    if (!saves) return error("无法读取本机存档，未写入任何改动。可以先复制当前阵容。");
    const index = saves.findIndex((s) => s.name === name);
    if (index !== -1 && !confirm("已存在「" + name + "」。覆盖这个存档？")) return;
    const rec = {name, ts: Date.now(), data: snapshot()};
    if (index !== -1) saves[index] = rec;
    else saves.push(rec);
    if (!persistSaves(saves)) return error("保存失败。浏览器存储不可用或已满，可以先复制当前阵容。");
    saveDialog.close();
    renderSaves();
    announce("已保存「" + name + "」");
  });

  function exportText() {
    const line = (label, list) => label + "（" + list.length + "）：" + (list.length ? list.map((n) => {
      const entry = lineup.get(n);
      return n + "×" + entry.cnt + (R.isElite(byName.get(n), entry) ? "（精锐）" : "");
    }).join("、") : "—");
    const {field, bench, core, minor} = evaluated;
    return ["【卫戍协议·规程 阵容配置】", line("上场", field), line("整备", bench), "",
      ...[...core, ...minor].filter(({count}) => count).map(({pact, count, state, bonus}) =>
        pact + "：" + count + " 名" + (bonus ? "＋调和 1" : "") + " · " + state)
    ].join("\n");
  }

  $("copyBtn").addEventListener("click", async () => {
    const text = exportText();
    try {
      await navigator.clipboard.writeText(text);
      announce("已复制阵容文本");
      return;
    } catch {
      const area = copyDialog.querySelector("textarea");
      area.value = text;
      copyDialog.showModal();
      area.focus();
      area.select();
    }
  });

  render();
  renderSaves();
  poolCards.forEach((_, n) => updatePoolButton(n));
  updateDraftStatus();
  setPanel(activePanel);
  $("rulesBtn").hidden = false;
  document.documentElement.classList.add("build-ready");
  app.hidden = false;
})();
