const assert = require("node:assert/strict");
const { fingerprintOf, fingerprints, fingerprintLines, parts, wechatByInstall, population } = require("./issue-fingerprint.cjs");
const { compareVersions } = require("./issues-pull.cjs");

let serial = 0;
function item({ code = "search_result_identity_unverified", module = "wechat_adapter", install = "pc-1", version = "1.3.90", details = {}, wechat = "4.2.0.53", scale = 1, occurrences = 1, ...capsule } = {}) {
  serial += 1;
  return { capsule: { id: `c${serial}`, module, code, occurrences, details: { ...details, ...(wechat ? { wechat_version: wechat } : {}) },
    environment: { displays: [{ scale }] }, lastSeenAt: `2026-12-0${serial % 9 + 1}T00:00:00Z`, ...capsule }, client: { installId: install, version } };
}

// One code, two rules: two failures, not one.
const r022 = item({ details: { stage: "search_identity", rule_id: "search-r022" } });
const r024 = item({ details: { stage: "search_identity", rule_id: "search-r024" } });
assert.notEqual(fingerprintOf(r022.capsule), fingerprintOf(r024.capsule), "different rules under one code are different fingerprints");
assert.equal(fingerprintOf(item({ details: { stage: "search_identity", rule_id: "search-r022" }, install: "pc-9" }).capsule), fingerprintOf(r022.capsule),
  "the same failure on another computer is the same fingerprint");

// Redacted values differ per computer and never form a key.
assert.equal(parts({ code: "x", details: { rule_id: { present: true, length: 11, sha256_16: "0123456789abcdef" } } }).rule, "");
// "unknown" carries nothing.
assert.equal(parts({ code: "x", details: { stage: "unknown" } }).stage, "");
// A reason that repeats the code adds nothing.
assert.equal(parts({ code: "touch_failed", details: { reason_code: "touch_failed" } }).reason, "");
// 清理无效好友 logs touch's search rule as search_rule_kind (1.3.96): the same rule, the same fingerprint part.
assert.equal(parts({ code: "exact_search_result_not_found", details: { stage: "open", search_rule_kind: "search-r015" } }).rule, "search-r015");

// Details cut at the upload limit: the rule comes back from the same run's records only.
const truncated = { code: "search_result_not_opened", phase: "finish", traceId: "t-1", details: { truncated: true, details_ref: "abc" },
  internal: [{ trace_id: "t-0", details: { rule_id: "search-r001" } }, { trace_id: "t-1", details: { diagnostics: { rule_id: "search-r015" } } }] };
assert.equal(parts(truncated).rule, "search-r015", "the rule is recovered from the records of the same trace");
assert.equal(parts({ ...truncated, internal: [{ trace_id: "t-0", details: { rule_id: "search-r001" } }] }).rule, "",
  "another run's rule never stands in");

// The same fingerprint on one computer in two app versions: the fix did not reach it.
const again = [item({ install: "pc-1", version: "1.3.80", details: { rule_id: "search-r019" } }), item({ install: "pc-1", version: "1.3.90", details: { rule_id: "search-r019" } }),
  item({ install: "pc-2", version: "1.3.90", details: { rule_id: "search-r019" } })];
const [recurring] = fingerprints(again, { compareVersions });
assert.equal(recurring.installs, 2);
assert.equal(recurring.recurring, 1, "only the computer that saw it in two versions counts as recurring");
assert.deepEqual(recurring.appVersions, ["1.3.80", "1.3.90"]);

// "Only on WeChat 4.2" is said only when 4.2 is not what nearly every computer runs.
const crowd = ["a", "b", "c", "d", "e"].map(install => item({ install, wechat: "4.2.0.53", code: "other" }));
const tied = [item({ install: "a", details: { rule_id: "search-r024" }, scale: 2 }), item({ install: "b", details: { rule_id: "search-r024" }, scale: 2 })];
const everyone = [...crowd, ...tied];
const common = fingerprints(tied, { compareVersions, shares: population(everyone, wechatByInstall(everyone)) })[0];
assert.ok(!common.tiedTo.some(tie => tie.startsWith("微信")), "a WeChat line everyone runs is not a finding");
const mixed = [...crowd.map((entry, index) => index < 3 ? { ...entry, capsule: { ...entry.capsule, details: { wechat_version: "4.1.15.56" } } } : entry), ...tied];
const rare = fingerprints(tied, { compareVersions, shares: population(mixed, wechatByInstall(mixed)) })[0];
assert.ok(rare.tiedTo.includes("微信 4.2"), "a failure confined to a minority WeChat line is flagged");
assert.ok(rare.tiedTo.includes("缩放 200%"), "a failure confined to a minority scale is flagged");
assert.deepEqual(fingerprints([tied[0]], { compareVersions }).at(0).tiedTo, [], "one computer proves no tie");

// A computer whose capsule lacks the WeChat version takes it from its other capsules.
const withVersion = item({ install: "pc-7", wechat: "4.1.15.56" }), without = item({ install: "pc-7", wechat: "", details: { rule_id: "search-r008" } });
assert.equal(fingerprints([without], { compareVersions, wechatOf: wechatByInstall([withVersion, without]) })[0].wechat[0][0], "4.1.15.56");

// Report lines.
const lines = fingerprintLines(fingerprints([r022, r024], { compareVersions }));
assert.match(lines[0], /实际拆成 2 种/);
assert.match(lines.join("\n"), /规则 search-r022[\s\S]*规则 search-r024|规则 search-r024[\s\S]*规则 search-r022/);
assert.match(fingerprintLines(fingerprints(again, { compareVersions }))[0], /^- 指纹：.*🔁 跨版本复发 1 台/);

console.log("issue-fingerprint self-check passed");
