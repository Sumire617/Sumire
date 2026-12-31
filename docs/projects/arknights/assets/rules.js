/* 阵容规则与筛选项，供构筑器和图鉴共用。 */
const GuideRules = (() => {
  "use strict";
  const tiers = ["Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ", "Ⅴ", "Ⅵ"];
  const triggerLabels = ["获得时", "休整期", "战斗", "刷新", "售出时", "特殊", "常驻"];
  const pactAnchors = {
    "炎": "yan", "萨尔贡": "saergong", "维多利亚": "weiduoliya", "谢拉格": "xielage",
    "阿戈尔": "ager", "叙拉古": "xulagu", "卡西米尔": "kaximir", "乌萨斯": "wusasi",
    "伊比利亚": "yibiliya", "莱塔尼亚": "laitaniya", "拉特兰": "latelan"
  };
  const terms = (value) => (value || "").split(/\s+/).filter(Boolean);
  const pactsOf = (op) => [...terms(op.c), ...terms(op.m)];
  const tierIndex = (op) => tiers.indexOf(op.t);
  const normalizeSearch = (input) => (input || "").normalize("NFKC").toLowerCase().trim();
  const pactName = (value) => value === "协防" ? "协防干员" : value;
  const pactHref = (pact) => "pacts.html#" + (pactAnchors[pact] || "minor-" + encodeURIComponent(pact));
  const eliteAt = (op) => op.eliteAt || 3;
  const isElite = (op, entry) => entry.cnt >= eliteAt(op);

  function triggerBucket(label) {
    if (/^获得时/.test(label)) return "获得时";
    if (/^(进入)?休整期/.test(label)) return "休整期";
    if (/^(战斗|部署时)/.test(label)) return "战斗";
    if (/^刷新时/.test(label)) return "刷新";
    if (/^售出时/.test(label)) return "售出时";
    if (/^特异化/.test(label)) return "特殊";
    return "常驻";
  }

  function triggersOf(op) {
    const clauses = op.tr.split("；").map((s) => s.trim());
    const known = clauses.map(triggerBucket).filter((s) => s !== "常驻");
    return [...new Set([...known, ...(op.extraTriggers || []), ...(!known.length ? ["常驻"] : [])])];
  }

  function createMatcher(filter) {
    const tokens = normalizeSearch(filter.q).split(/\s+/).filter(Boolean);
    return (op, extra = "") => {
      if (filter.exact && op.n !== filter.exact) return false;
      if (filter.tiers.size && !filter.tiers.has(op.t)) return false;
      if (filter.triggers.size && !triggersOf(op).some((t) => filter.triggers.has(t))) return false;
      const pacts = pactsOf(op);
      if (filter.pacts.size) {
        if (filter.mode === "and" && ![...filter.pacts].every((p) => pacts.includes(p))) return false;
        if (filter.mode !== "and" && !pacts.some((p) => filter.pacts.has(p))) return false;
      }
      const haystack = normalizeSearch([op.n, ...pacts, op.tr, extra].join(" "));
      return tokens.every((token) => haystack.includes(token));
    };
  }

  function normalizeSnapshot(data, byName) {
    const result = new Map();
    if (!Array.isArray(data)) return result;
    for (const entry of data) {
      if (!entry || typeof entry.n !== "string" || !byName.has(entry.n)) continue;
      const max = eliteAt(byName.get(entry.n));
      const amount = Number(entry.cnt);
      const cnt = Number.isFinite(amount) ? Math.max(1, Math.min(max, Math.trunc(amount))) : 1;
      result.set(entry.n, {cnt, field: entry.field !== false});
    }
    return result;
  }

  function evaluate(config, byName, coreList, minorList) {
    const all = [...config.keys()];
    const field = all.filter((n) => config.get(n).field);
    const bench = all.filter((n) => !config.get(n).field);
    const hasHarmony = field.some((n) => pactsOf(byName.get(n)).includes("调和"));
    const elite = field.filter((n) => isElite(byName.get(n), config.get(n)));
    const core = coreList.map((pact) => {
      const count = field.filter((n) => terms(byName.get(n).c).includes(pact)).length;
      const boosted = count + (hasHarmony ? 1 : 0);
      const bonus = hasHarmony && count > 0 && count < 3;
      const state = count >= 6 ? "质变" : boosted >= 3 ? "激活" : "未激活";
      const goal = state === "未激活" ? 3 : 6;
      return {pact, count, bonus, state, goal};
    });
    const minor = Object.entries(minorList).map(([pact, meta]) => {
      const count = meta.jingrui ? elite.length :
        (meta.bench ? all : field).filter((n) => terms(byName.get(n).m).includes(pact)).length;
      const state = pact === "独行" && count >= 2 ? "失效" : count >= meta.need ? "激活" : "未激活";
      return {pact, count, state, goal: meta.need, meta};
    });
    return {all, field, bench, core, minor};
  }

  return {tiers, triggerLabels, terms, pactsOf, tierIndex, pactName, pactHref, eliteAt, isElite,
    triggerBucket, triggersOf, createMatcher, normalizeSnapshot, evaluate};
})();

if (typeof module !== "undefined") module.exports = GuideRules;
