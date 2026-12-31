const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const rules = require("../assets/rules.js");

const read = (name) => readFileSync(path.join(__dirname, "..", name), "utf8");
const {OPS, CORE_LIST, MINORS} = vm.runInNewContext(read("assets/data.js") + "\n;({OPS,CORE_LIST,MINORS})");
const byName = new Map(OPS.map((op) => [op.n, op]));
const catalog = read("operators.html");
const rows = [...catalog.matchAll(/<div class="op" data-p="([^"]*)" data-n="([^"]+)"[^>]*><div class="nm">.*?<\/div><div class="tier">([^<]+)<\/div>([\s\S]*?)(?=<div class="op"|<\/section>|<footer)/g)];
assert.equal(byName.size, OPS.length, "Duplicate operators in configuration data");
assert.equal(rows.length, OPS.length, "Operator counts match");
assert.equal(new Set(rows.map((row) => row[2])).size, rows.length, "No duplicate catalog rows");
for (const [, pacts, name, tier, trait] of rows) {
  const op = byName.get(name);
  assert.ok(op, name);
  assert.equal(op.t, tier, name + " tier");
  assert.equal(rules.pactsOf(op).join(" "), pacts, name + " pacts");
  const triggers = [...trait.matchAll(/class="tag">([^<]+)<\/span>/g)].map((tag) => rules.triggerBucket(tag[1]));
  assert.deepEqual(rules.triggersOf(op).sort(), [...new Set(triggers.length ? triggers : ["常驻"])].sort(), name + " triggers");
}
for (const name of ["哈洛德", "锏", "逻各斯"]) {
  assert.deepEqual(rules.triggersOf(byName.get(name)).sort(), ["战斗", "获得时"].sort(), name);
}
const pactsPage = read("pacts.html");
for (const [, pact, roster] of pactsPage.matchAll(/<tr id="minor-([^"]+)"[^>]*><th.*?<\/th><td[^>]*>.*?<\/td><td[^>]*><span[^>]*>现役干员<\/span>(.*?)<\/td>/g)) {
  if (MINORS[pact].jingrui) continue;
  const names = OPS.filter((op) => rules.terms(op.m).includes(pact)).map((op) => op.n);
  assert.deepEqual(roster.split("、").sort(), Array.from(names).sort(), pact + " roster");
}
for (const p of [...CORE_LIST, ...Object.keys(MINORS), "拉特兰"]) {
  const anchor = decodeURIComponent(rules.pactHref(p).split("#")[1]);
  assert.ok(pactsPage.includes('id="' + anchor + '"'), p + " target");
}

const evaluate = (snapshot) => rules.evaluate(rules.normalizeSnapshot(snapshot, byName), byName, CORE_LIST, MINORS);
const find = (state, name) => [...state.core, ...state.minor].find((entry) => entry.pact === name);
const record = (n, cnt = 1, field = true) => ({n, cnt, field});
const records = (...names) => names.map((n) => record(n));
const legacy = [record("星极", 3), record("拜松", 3), record("不存在", 2), null];
const draft = rules.normalizeSnapshot(legacy, byName);
assert.equal(draft.size, 2);
assert.deepEqual(draft.get("星极"), {cnt: 2, field: true});
assert.equal(find(evaluate(legacy), "绝技").state, "激活");
assert.equal(find(evaluate([record("星极", 1), record("拜松", 3)]), "绝技").state, "未激活");
assert.equal(find(evaluate([record("星极", 2, false), record("拜松", 3)]), "绝技").count, 1);
assert.equal(find(evaluate(records("拜松", "截云")), "炎").state, "未激活");
const harmony = find(evaluate(records("拜松", "截云", "魔王")), "炎");
assert.equal(harmony.state, "激活");
assert.equal(harmony.count, 2);
assert.equal(harmony.bonus, true);
assert.equal(find(evaluate([record("拜松"), record("截云"), record("魔王", 1, false)]), "炎").state, "未激活");
assert.equal(find(evaluate(records("拜松", "截云", "风絮", "诗怀雅", "余", "魔王")), "炎").state, "激活");
assert.equal(find(evaluate(records("拜松", "截云", "风絮", "诗怀雅", "余", "仇白")), "炎").state, "质变");

for (const [pact, names] of [
  ["远见", ["黍", "凯瑟琳"]],
  ["奇迹", ["星极", "耶拉"]],
  ["投资人", ["老鲤", "锡人", "山"]],
]) {
  const entries = names.map((n) => record(n, 1, false));
  const state = evaluate(entries);
  assert.equal(state.field.length, 0);
  assert.equal(find(state, pact).state, "激活", pact);
}
assert.equal(find(evaluate(records("艾丝黛尔")), "独行").state, "激活");
assert.equal(find(evaluate(records("艾丝黛尔", "地灵")), "独行").state, "失效");
assert.equal(find(evaluate([record("艾丝黛尔"), record("地灵", 1, false)]), "独行").state, "激活");

const filter = ({q = "", exact = "", mode = "or", tiers = [], pacts = [], triggers = []} = {}) =>
  rules.createMatcher({q, exact, mode, tiers: new Set(tiers), pacts: new Set(pacts), triggers: new Set(triggers)});
assert.ok(filter({pacts: ["炎", "精准"], mode: "or"})(byName.get("拜松")));
assert.ok(!filter({pacts: ["炎", "精准"], mode: "and"})(byName.get("拜松")));
assert.ok(filter({pacts: ["炎", "精准"], mode: "and", tiers: ["Ⅱ"], triggers: ["获得时"], q: "炎 精锐"})(byName.get("截云")));
assert.ok(filter({q: "ｍｉｓｓ．Ｃｈｒｉｓｔｉｎｅ"})(byName.get("Miss.Christine")));
assert.ok(!filter({exact: "星极"})(byName.get("星源")));
assert.ok(filter({q: "八格"})(byName.get("余"), "周围八格"));
console.log("Verified " + OPS.length + " catalog entries, pact anchors, filters, and lineup rules.");
