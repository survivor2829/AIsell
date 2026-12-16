// Fingerprints split one error code into the distinct failures behind it
// (user 2026-12-03: "错误码要精细化"). A code such as search_result_not_opened
// is raised from many places; grouping by code alone mixed several root causes
// in one group, so a fix for one looked like no fix at all.
//
// fingerprint = code + stage + reason + rule_id: where and why it failed.
// The WeChat version and display scale are not part of the key, so a failure
// that happens everywhere stays one fingerprint; they are counted per
// fingerprint, and a fingerprint seen on several computers with only one
// version or scale is flagged as tied to it.

// Plain identifiers only: redacted values ({present, length, sha256_16}) differ per computer.
function plain(value, limit = 60) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return /^[\w.:\-/]{1,120}$/u.test(text) ? text.slice(0, limit) : "";
}

// rule_id as the drivers log it; search_rule_kind as 清理无效好友 logs touch's search rule (a *_kind key stays
// readable in the diagnostics log, where rule_id under other names is hashed).
const RULE_KEYS = new Set(["rule_id", "search_rule_kind"]);
function firstRule(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 4) return "";
  for (const [key, child] of Object.entries(value)) {
    if (RULE_KEYS.has(key) && plain(child)) return plain(child);
  }
  for (const child of Object.values(value)) {
    const found = firstRule(child, depth + 1);
    if (found) return found;
  }
  return "";
}

// Details over the upload limit arrive as {truncated, details_ref} and lose the rule id.
// The records of the same run (same trace id) still carry it; another run's never stands in.
function ruleFromTrace(capsule) {
  if (!capsule.traceId) return "";
  const records = [capsule.internal, capsule.breadcrumbs].filter(Array.isArray).flat();
  for (const record of records.reverse()) {
    if (record?.trace_id !== capsule.traceId) continue;
    const found = firstRule(record.details);
    if (found) return found;
  }
  return "";
}

const STAGE_FIELDS = ["stage", "failure_stage", "step_code", "phase"];
const REASON_FIELDS = ["reason_code", "primary_reason", "reason", "blocked_reason", "error_code", "error"];
const EMPTY = new Set(["unknown", "none", "null", "undefined"]);
function known(value) { return EMPTY.has(value) ? "" : value; }

function parts(capsule = {}) {
  const details = capsule.details || {};
  const code = plain(capsule.code) || "unknown";
  const stage = STAGE_FIELDS.map(field => known(plain(details[field]))).find(Boolean) || known(plain(capsule.phase));
  // A reason that only repeats the code adds nothing.
  const reason = REASON_FIELDS.map(field => known(plain(details[field]))).find(value => value && value !== code) || "";
  const rule = firstRule(details) || ruleFromTrace(capsule);
  return { code, stage, reason, rule };
}

function fingerprintOf(capsule) {
  const { code, stage, reason, rule } = parts(capsule);
  return [code, stage || "-", reason || "-", rule || "-"].join("|");
}

// A send and a pause can fail with the same timeout code. Include the
// operation and the original stalled call, even after a late return.
function repairFingerprint(capsule, proof, window) {
  const { code, stage, reason, rule } = parts(capsule);
  return JSON.stringify([capsule.module, code, proof?.operation, proof?.kind, proof?.deadline?.stage
    || proof?.pending_stage || proof?.stage || stage, rule, proof?.timed_out ? "timeout" : proof?.reason || reason,
    proof?.timed_out ? "" : window?.input_phase, proof?.timed_out ? "" : window?.search_mode, proof ? "" : plain(capsule.details?.scenario)]);
}

function labelOf(key) {
  const [, stage, reason, rule] = key.split("|");
  const bits = [];
  if (stage !== "-") bits.push(`阶段 ${stage}`);
  if (reason !== "-") bits.push(`原因 ${reason}`);
  if (rule !== "-") bits.push(`规则 ${rule}`);
  return bits.join(" · ") || "无更细信息";
}

const WECHAT_KEYS = new Set(["wechat_version", "window_wechat_version"]);
// The WeChat version sits at different depths (details, breadcrumbs, internal records).
function wechatVersionOf(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return "";
  for (const [key, child] of Object.entries(value)) {
    if (WECHAT_KEYS.has(key) && typeof child === "string" && /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(child.trim())) return child.trim();
  }
  for (const child of Object.values(value)) {
    const found = wechatVersionOf(child, depth + 1);
    if (found) return found;
  }
  return "";
}

function scaleOf(capsule = {}) {
  const display = (capsule.environment?.displays || [])[0];
  const scale = Number(display?.scale);
  return Number.isFinite(scale) && scale > 0 ? `${Math.round(scale * 100)}%` : "";
}

// A computer whose own capsule lacks the version takes the one its other capsules carry.
function wechatByInstall(items) {
  const known = new Map();
  for (const item of items) {
    const version = wechatVersionOf(item.capsule);
    const install = item.client?.installId;
    if (!version || !install) continue;
    const at = item.capsule?.lastSeenAt || "";
    const previous = known.get(install);
    if (!previous || at > previous.at) known.set(install, { version, at });
  }
  return known;
}

function appVersionsOf(item) {
  return [...new Set([item.client?.version, item.capsule?.latest?.appVersion, ...(item.capsule?.evidencedVersions || [])].filter(Boolean))];
}

function bump(map, key, by = 1) { if (key) map.set(key, (map.get(key) || 0) + by); }

function wechatLine(version) { return version && version !== "未知" ? version.split(".").slice(0, 2).join(".") : ""; }

// What share of all reporting computers runs each WeChat line and each scale (latest capsule of each),
// so a failure is tied to "WeChat 4.2" only when 4.2 is not simply what nearly everyone runs.
function population(items, wechatOf = wechatByInstall(items)) {
  const latest = new Map();
  for (const item of items) {
    const install = item.client?.installId;
    if (!install) continue;
    const at = item.capsule?.lastSeenAt || "";
    if (!latest.has(install) || at > latest.get(install).at) latest.set(install, { at, scale: scaleOf(item.capsule) });
  }
  const lines = new Map(), scales = new Map();
  for (const [install, entry] of latest) {
    bump(lines, wechatLine(wechatOf.get(install)?.version));
    bump(scales, entry.scale);
  }
  const share = map => { const total = [...map.values()].reduce((sum, count) => sum + count, 0); return new Map([...map].map(([key, count]) => [key, total ? count / total : 0])); };
  return { wechat: share(lines), scales: share(scales) };
}

// Splits one code group's capsules into fingerprints. compareVersions orders app versions.
function fingerprints(items, { compareVersions, wechatOf = new Map(), shares = null } = {}) {
  const groups = new Map();
  for (const item of items) {
    const key = fingerprintOf(item.capsule);
    const group = groups.get(key) || { key, label: labelOf(key), capsules: [], occurrences: 0, installs: new Map(), wechat: new Map(), scales: new Map() };
    const occurrences = item.capsule?.occurrences || 1;
    group.capsules.push(item.capsule.id);
    group.occurrences += occurrences;
    const install = item.client?.installId || "";
    const versions = group.installs.get(install) || new Set();
    for (const version of appVersionsOf(item)) versions.add(version);
    group.installs.set(install, versions);
    bump(group.wechat, wechatVersionOf(item.capsule) || wechatOf.get(install)?.version || "未知", occurrences);
    bump(group.scales, scaleOf(item.capsule) || "未知", occurrences);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    // The same failure on the same computer in two app versions: a fix that did not reach it.
    const recurring = [...group.installs.values()].filter(versions => versions.size > 1).length;
    const appVersions = [...new Set([...group.installs.values()].flatMap(versions => [...versions]))].sort(compareVersions);
    return { key: group.key, label: group.label, capsules: group.capsules, occurrences: group.occurrences, installs: group.installs.size,
      recurring, appVersions, wechat: sorted(group.wechat), scales: sorted(group.scales), tiedTo: tiedTo(group, shares) };
  }).sort((a, b) => b.installs - a.installs || b.occurrences - a.occurrences);
}

function sorted(map) { return [...map].sort((a, b) => b[1] - a[1]); }

// Above this share of all computers, "only on X" says nothing: almost everyone is on X.
const COMMON = 0.6;

// Seen on at least two computers, all on one WeChat line or one scale that most computers do not run.
function tiedTo(group, shares) {
  if (group.installs.size < 2) return [];
  const rare = (kind, value) => !shares || (shares[kind].get(value) ?? 0) <= COMMON;
  const ties = [];
  const lines = new Set([...group.wechat.keys()].map(wechatLine));
  if (lines.size === 1 && !lines.has("") && rare("wechat", [...lines][0])) ties.push(`微信 ${[...lines][0]}`);
  const scales = [...group.scales.keys()];
  if (scales.length === 1 && scales[0] !== "未知" && rare("scales", scales[0])) ties.push(`缩放 ${scales[0]}`);
  return ties;
}

function counts(pairs, limit = 4) {
  const shown = pairs.slice(0, limit).map(([value, count]) => `${value}×${count}`).join("、");
  return pairs.length > limit ? `${shown} …` : shown;
}

// Report lines for one code group's fingerprints.
function fingerprintLines(list, { limit = 6 } = {}) {
  if (!list?.length) return [];
  const line = item => `${item.label}：${item.capsules.length} 包 / ${item.occurrences} 次 / ${item.installs} 台；微信 ${counts(item.wechat)}；缩放 ${counts(item.scales)}`
    + (item.recurring ? `；🔁 跨版本复发 ${item.recurring} 台` : "")
    + (item.tiedTo.length ? `；只在 ${item.tiedTo.join("、")}` : "");
  if (list.length === 1) return [`- 指纹：${line(list[0])}`];
  const lines = [`- 实际拆成 ${list.length} 种：`];
  for (const item of list.slice(0, limit)) lines.push(`  - ${line(item)}`);
  if (list.length > limit) lines.push(`  - 另有 ${list.length - limit} 种，见 clusters.json`);
  return lines;
}

module.exports = { repairFingerprint, fingerprintOf, fingerprints, fingerprintLines, labelOf, parts, wechatVersionOf, wechatByInstall, population, scaleOf, tiedTo };
