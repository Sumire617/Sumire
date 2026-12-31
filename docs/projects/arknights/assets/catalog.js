/* 静态干员图鉴：长特质保留在 HTML 中，脚本只增强筛选和跳转。 */
(() => {
  "use strict";
  const {pactHref, pactsOf} = GuideRules;
  const byName = new Map(OPS.map((op) => [op.n, op]));
  const groups = [...document.querySelectorAll(".opgroup")].map((group) => ({
    group,
    rows: [...group.querySelectorAll(".op")].map((row) => ({row,
      trait: row.querySelector(".trait").innerText
    }))
  }));
  const count = document.getElementById("catalog-count");
  const empty = document.getElementById("catalog-empty");
  const filters = GuideFilter.mount(document.getElementById("filters"), (matches, state) => {
    let total = 0;
    for (const {group, rows} of groups) {
      let shown = 0;
      for (const {row, trait} of rows) {
        const op = byName.get(row.dataset.n);
        row.hidden = !!op && !matches(op, trait);
        if (!row.hidden) shown++;
      }
      group.hidden = !shown;
      group.querySelector(".group-count").textContent = shown + " 名";
      total += shown;
    }
    count.textContent = total + " / " + OPS.length + " 名干员";
    empty.hidden = total !== 0;
    empty.querySelector("p").textContent = total ? "" : GuideFilter.emptyText(state);
  });

  empty.querySelector("button").addEventListener("click", () => filters.clear(true));
  for (const {rows} of groups) {
    for (const {row} of rows) {
      const n = row.dataset.n;
      const op = byName.get(n);
      const name = row.querySelector(".nm");
      name.prepend(GuideUI.avatar(n, "avatar", true));
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const link = document.createElement("a");
      link.className = "catalog-add";
      link.href = "comp.html?op=" + encodeURIComponent(n);
      link.setAttribute("aria-label", "在配置器中查看" + n);
      link.textContent = "去配阵 ↗";
      actions.append(link);
      row.append(actions);
      row.querySelectorAll(".pacts .chip").forEach((badge, i) => {
        const p = op ? pactsOf(op)[i] : badge.textContent;
        if (!p) return;
        const a = document.createElement("a");
        a.href = pactHref(p);
        a.className = badge.className;
        a.textContent = badge.textContent;
        a.setAttribute("aria-label", "查看" + p + "盟约");
        badge.replaceWith(a);
      });
    }
  }
})();
