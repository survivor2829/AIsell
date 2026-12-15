"use strict";
// This is an export boundary. Everything from a customer's machine is data.
// Only finite enums, validated environment measurements and counts leave it.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { parts, repairFingerprint, wechatVersionOf, scaleOf } = require("./issue-fingerprint.cjs");
const { cleanObservation, calls, reasons, receipts } = require("../src/shared/wechat-action-proof.cjs");
const { foregroundEvidence, blockingWindow } = require("../src/shared/wechat-foreground.cjs");
const { FEATURE_MODULES } = require("../src/main/feature-outcome.cjs");
const modules = new Set([...FEATURE_MODULES.map(row => row.id), "wechat_adapter", "wechat_workflow", "update",
  "line_ocr", "app", "product_detail_download", "maintenance"]);
const rules = new Set(require("../src/shared/wechat-rule-catalog.json").map(row => row.id));
const hash = data => crypto.createHash("sha256").update(data).digest("hex");
const count = n => Number.isSafeInteger(n) && n > 0 && n <= 1000000 ? n : 0;
const version = v => typeof v === "string" && /^\d{1,5}(?:\.\d{1,6}){1,3}$/u.test(v) ? v : "";
const compare = (a, b) => a.priority.localeCompare(b.priority) || b.devices - a.devices ||
  b.failures - a.failures || (b.attempts || 0) - (a.attempts || 0) || a.id.localeCompare(b.id);
const labels = { healed_on_head: "当前识别通过", reproduces: "仍可复现", guard_pass: "保护逻辑通过", guard_fail: "保护逻辑失败",
  env_classified: "环境事件", not_replayable: "证据不足", replay_error: "回放异常", evidence_changed: "原样本缺失或已变化" };

function riskOf({ code, reason }, proof) {
  const name = code + " " + reason;
  if (/(?:unlike|cancel(?:led)?_like|like_cancel|already_liked|wrong_like)/iu.test(name)) return "可能误取消点赞";
  if (/(?:duplicate|double_send|resend|repeat_send|sent_twice)/iu.test(name)) return "可能重复发送";
  if (/(?:wrong_(?:target|contact|recipient|chat)|mis_?send|mis_?sent|unexpected_recipient|sent_to_wrong|wrong_send)/iu.test(name)) return "可能误发";
  if (["confirmed", "possible"].includes(proof?.late_action)) return "暂停后动作待核对";
  if (proof?.receipt === "outcome_unknown" || /outcome_unknown|action_after_pause/u.test(name)
    || ["clicked", "prepared"].includes(proof?.receipt) || (proof?.pending_stage &&
      ["send_click", "after_send_confirmation", "click_send", "post_confirm", "like", "comment", "image_send", "publish"].includes(proof.pending_stage) && proof.attempted !== false)) {
    return proof?.kind === "like" ? "点赞结果未明，重试可能取消" : "动作未核验，重试可能重复执行";
  }
  return "";
}

let sourceMap;
function facts(capsule) {
  const latest = capsule.latest?.details;
  const details = latest?.observation ? latest : capsule.details || {};
  const observation = cleanObservation(details.observation);
  const window = foregroundEvidence(observation || details.safety_diagnostics || details.send_diagnostics || details);
  const { code, reason, stage, rule } = parts(capsule);
  const rawReceipt = observation?.receipt || details.real_send_status || details.send_result || details.outcome;
  const attempted = observation?.attempted ?? (typeof details.send_attempted === "boolean" ? details.send_attempted : null);
  const receipt = receipts.has(rawReceipt) ? rawReceipt : attempted === false ? "not_attempted" : "";
  const kind = observation?.kind || (["text","image","link"].includes(details.part_kind) ? details.part_kind : "");
  const obstructed = code === "wechat_foreground_obstructed" || Boolean(blockingWindow(window));
  const input = { window, obstructed, receipt, kind, wechat_status: observation?.wechat_status || "unknown" };
  const risk = riskOf({ code, reason }, { ...observation, receipt, kind });
  const point = observation?.deadline?.stage || observation?.pending_stage || observation?.stage || (calls.has(stage) ? stage : "");
  sourceMap ||= require("./error-code-map.cjs").buildMap();
  const source = sourceMap.get(code);
  const meta = { module: modules.has(capsule.module) ? capsule.module : "other",
    code: reasons.has(code) || source?.code === code ? code : "unmapped-" + hash(code).slice(0, 8),
    rule: rules.has(rule) ? rule : "", reason: observation?.reason || (reasons.has(reason) ? reason : ""),
    stage: point, risk, input, observation, attempted };
  const signs = repairFingerprint(capsule, observation, window);
  return { meta, id: hash(signs).slice(0, 12), details, source };
}

function instructions(sample, source) {
  const common = "用相同输入重放失败分支，再跑正常分支。缺少关键证据时保留待核验。";
  if (sample.input.obstructed) return ["rpa/active_touch/wechat_search_surface.cjs · src/main/touch-workflow.cjs",
    "遮挡时停止输入并保留原段，关闭遮挡后由用户继续。", "微信自身窗口不应误报。外部窗口不得收到快捷键、Esc 或搜索词。"];
  if (sample.observation?.operation === "pause") return ["src/main/wechat-workflow.cjs · pauseWorkflow",
    "先撤销输入许可，等待在途回执，超时后仍可定位未返回步骤。", "回执迟到不能单凭到达时间判定暂停后点击。"];
  if (sample.observation?.operation === "open_moments") return ["src/main/wechat-response-guard.cjs · guardMomentsOpen",
    "窗口无响应时暂停，打开调用卡住时保留未返回位置。", "窗口正常时应能继续。迟到的返回不能触发点赞或评论。"];
  if (sample.input.kind === "like" || /取消点赞/u.test(sample.risk)) return ["src/main/moments-campaign-ipc.cjs · runAction",
    "已赞或无法确认菜单含义时零次点赞点击。", "确认未赞且许可有效时只点一次，不点正文或取消。"];
  if (sample.observation?.operation === "send" || sample.module === "active_touch" || sample.risk) {
    const target = sample.module === "active_touch" ? "src/main/touch-workflow.cjs · src/main/touch-message-sequence.cjs"
      : sample.module === "moments" ? "src/main/moments-campaign-ipc.cjs" : "src/main/wechat-response-guard.cjs";
    return [target, "目标不一致时零次发送。已确认段不重发，未核验段需先核对，暂停后禁止新动作。", "有明确未点击证据的分段，用户继续后只补一次。"];
  }
  const site = source?.sites?.[0];
  return [site ? site.file + ":" + site.line : "scripts/error-code-map.cjs · 需补定位证据", common, "正常输入的原有判断必须保持，无法重放不算修复。"];
}

// A reference to an existing local replay, never the original ID, text, file name or picture.
// Verify the original files again before comparing. A newer pull may replace a flight or a frame.
function evidenceHash(directory) {
  const digest = crypto.createHash("sha256");
  for (const folder of ["", "attachments"]) {
    const root = path.join(directory, folder);
    if (!fs.existsSync(root)) continue;
    if (fs.lstatSync(root).isSymbolicLink()) throw Error("unexpected evidence link");
    for (const name of fs.readdirSync(root).sort()) {
      if (!/\.(?:json|png|jpg)$/i.test(name)) continue;
      const file = path.join(root, name);
      if (!fs.lstatSync(file).isFile()) throw Error("unexpected evidence file");
      digest.update(folder + "/" + name + "\0").update(hash(fs.readFileSync(file)));
    }
  }
  return digest.digest("hex");
}

async function verdict(input, legacy, replaySafety) {
  try {
    const checks = await replaySafety(input);
    const status = checks.some(c => !c.pass) ? "guard_fail"
      : legacy && legacy !== "not_replayable" ? legacy : checks.length ? "guard_pass" : "not_replayable";
    return { status, rules: checks.map(c => c.rule) };
  } catch { return { status: "replay_error", rules: [] }; }
}

const conditions = (client, module, scenario) => JSON.stringify([client.installId, client.channel, client.version, module, scenario]);
const latestAt = item => Date.parse(item.capsule?.lastSeenAt || item.capsule?.latest?.at || item.capsule?.createdAt || "")
  || Number(item.updatedAt || item.receivedAt) * 1000;
function recentItems(items, now, days) {
  const indexed = new Map();
  for (const item of items) {
    const at = latestAt(item);
    if (!Number.isFinite(at) || at < now.getTime() - days * 86400000 || at > now.getTime() + 300000) continue;
    const id = item.capsule?.id;
    if (typeof id !== "string" || !id) continue;
    const previous = indexed.get(id);
    if (!previous || at >= latestAt(previous)) indexed.set(id, item);
  }
  return [...indexed.values()].sort((a, b) => latestAt(b) - latestAt(a));
}
function addAttempts(group, client, capsule, details, observation, health, at) {
  if (!client.installId || !client.version || !client.channel) return;
  const key = conditions(client, capsule.module, details.scenario);
  const samples = health.get(key);
  if (observation && details.run && observation.attempt_count) {
    const scope = JSON.stringify([key, observation.operation, observation.kind, details.run, at.slice(0, 10)]);
    group.sessions.set(scope, Math.max(group.sessions.get(scope) || 0, observation.attempt_count));
  } else if (samples) group.batches.set(key, samples);
}

async function writeTickets({ out, capsules, scenarioHealth = [], offlineReplay, now = new Date(), days = 7,
  replaySafety = require("./issues-replay.cjs").replaySafety }) {
  if (!Number.isInteger(days) || days < 1 || days > 90) throw Error("工单天数应为 1 到 90 之间的整数");
  const health = new Map();
  for (const row of scenarioHealth || []) {
    if (!row?.scenario) continue;
    const key = conditions(row, row.module, row.scenario);
    health.set(key, Math.max(health.get(key) || 0, count(row.batches)));
  }
  const groups = new Map(), cases = [];
  const replays = new Map((offlineReplay?.rows || []).map(row => [row.id, row]));
  for (const item of recentItems(capsules, now, days)) {
    const { capsule, client = {} } = item;
    const at = new Date(latestAt(item)).toISOString();
    const { meta, id, details, source } = facts(capsule);
    let group = groups.get(id);
    if (!group) {
      group = { id, sample: meta, source, installs: new Set(), versions: new Set(), scales: new Set(), wechat: new Set(),
        sessions: new Map(), batches: new Map(), failures: 0, results: {}, at, sampleAt: at };
      groups.set(id, group);
    }
    if (meta.risk && !group.sample.risk) { group.sample = meta; group.sampleAt = at; }
    if (client.installId) group.installs.add(client.installId);
    group.failures += count(capsule.occurrences) || 1;
    const appVersion = version(capsule.latest?.appVersion) || version(capsule.environment?.version) || version(client.version);
    if (appVersion) group.versions.add(appVersion);
    const scale = scaleOf(capsule);
    if (/^\d{1,3}%$/u.test(scale)) group.scales.add(scale);
    const wechat = version(wechatVersionOf(details));
    if (wechat) group.wechat.add(wechat);
    addAttempts(group, { ...client, version: appVersion }, capsule, details, meta.observation, health, at);
    const row = replays.get(capsule.id);
    const legacy = !meta.observation && row && Object.hasOwn(labels, row.status) && row.status !== "not_replayable" ? row.status : "";
    const evidence = legacy ? { key: hash(capsule.id), digest: evidenceHash(path.join(out, "capsules", capsule.id)) } : null;
    const baseline = await verdict(meta.input, legacy, replaySafety);
    group.results[baseline.status] = (group.results[baseline.status] || 0) + 1;
    cases.push({ ticket: id, input: meta.input, evidence, baseline });
  }
  const tickets = [...groups.values()].map(g => {
    const [location, acceptance, counterexample] = instructions(g.sample, g.source);
    const observed = g.sessions.size > 0;
    const attempts = [...(observed ? g.sessions : g.batches).values()].reduce((a, b) => a + b, 0) || null;
    return { id: g.id, priority: g.sample.risk ? "P0" : "P1", devices: g.installs.size, failures: g.failures,
      attempts, basis: !attempts ? "未知" : observed ? "同场景截至故障的观测次数" : "维护库同场景批次",
      environment: { versions: [...g.versions], scales: [...g.scales], wechat: [...g.wechat] },
      lastSeen: g.at, sampleAt: g.sampleAt, ...g.sample, results: g.results, location, acceptance, counterexample };
  }).sort(compare);
  const bytes = JSON.stringify({ schema: 1, cases });
  const cohort = hash(bytes).slice(0, 20);
  const folder = path.join(out, "replays");
  fs.mkdirSync(folder, { recursive: true });
  const baseline = path.join(folder, cohort + ".json");
  if (!fs.existsSync(baseline)) fs.writeFileSync(baseline, bytes, { flag: "wx" });
  if (fs.readFileSync(baseline, "utf8") !== bytes) throw Error("回放基准已被改写");
  const bundle = { schema: 1, asOf: now.toISOString(), days, cohort, tickets };
  fs.writeFileSync(path.join(out, "repair-tickets.json"), JSON.stringify(bundle, null, 2));
  fs.writeFileSync(path.join(out, "repair-tickets.md"), markdown(bundle));
  return bundle;
}

function markdown({ days, asOf, cohort, tickets }) {
  const list = values => values.join("、") || "未记录";
  const receipt = { sent_verified: "已核验", not_attempted: "未尝试", prepared: "已准备", clicked: "已点击", outcome_unknown: "结果未知" };
  const late = { possible: "回执迟到，点击时间未知", confirmed: "有暂停后点击时间证据", none: "未见迟到动作", unknown: "缺少时间证据" };
  const rows = ["# 客户故障修复工单", "", `截至 ${asOf}，近 ${days} 天共 ${tickets.length} 类。按动作风险、独立安装数、发生次数、同条件尝试数排序。`,
    "P0 表示优先核对风险。一次超时和迟到返回合计一次。尝试数按同一安装、版本、通道、模块及场景去重，观测次数只到故障发生时，不能据此推算成功率。",
    "只用隔离输入复现，先检查反例再改代码。保护逻辑通过仅说明本地规则符合预期，客户侧恢复仍需同条件复验。禁止向真实联系人发送、操作微信、推送或发布。",
    "", "在 desktop 目录复验本批样本，用 --out 指向本工单目录。", "", "```powershell",
    "npm.cmd run issues:replay -- --tickets --cohort " + cohort + ' --out "<本工单目录>"', "```", ""];
  for (const t of tickets) {
    const obs = t.observation, w = t.input.window, env = t.environment;
    const wait = obs?.deadline || obs;
    const timing = obs && (obs.click_ms != null || obs.pause_ms != null)
      ? [obs.pause_ms != null && "暂停 +" + obs.pause_ms + "ms", obs.click_ms != null && "点击 +" + obs.click_ms + "ms"].filter(Boolean).join("，") + "。" : "";
    const states = wait ? [wait.main_status, wait.automation_status, wait.wechat_status].join(" / ") : "未观测";
    const heading = [t.module, t.code, obs?.operation, t.input.kind, t.stage].filter(Boolean).join(" · ");
    const evidence = [t.code, t.reason, t.rule, t.stage, w.input_phase, w.search_mode].filter(Boolean);
    for (const [key, name] of [["foreground", "前台"], ["hit", "命中窗口"]]) {
      const owner = [w[key + "_process"], w[key + "_class"]].filter(Boolean);
      if (owner.length) evidence.push(name + " " + owner.join(" / "));
    }
    const actions = receipt[t.input.receipt] || (t.attempted === true ? "已尝试，回执缺失"
      : obs?.operation === "pause" ? "暂停请求" : obs?.operation === "open_moments" ? "打开朋友圈" : "缺少动作回执");
    const attempts = t.attempts == null ? "同条件尝试数未知" : t.basis + " " + t.attempts;
    rows.push(`## ${t.priority} · ${heading} · ${t.id}`, "",
      `- **影响** ${t.devices ? t.devices + " 个独立安装" : "安装数未知"}，发生 ${t.failures} 次，${attempts}。最近一次在 ${t.lastSeen}。`,
      `- **环境** 应用 ${list(env.versions)}，微信 ${list(env.wechat)}，显示缩放 ${list(env.scales)}。`,
      `- **动作账目** ${actions}。${timing}${t.risk || "无明确高危信号"}。样本时间为 ${t.sampleAt}。`,
      `- **${obs?.timed_out ? "超时现场" : "响应记录"}** 主程序 / 自动化调用 / 微信最近一次探测为 ${states}。${obs?.pause_requested ? "已请求暂停，" + late[obs.late_action] : "无暂停证据"}。`,
      `- **执行进度** 最后成功步骤为 ${wait?.last_success || "未知"}。${obs?.deadline?.stage || obs?.pending_stage ? "超时未返回的调用为 " + (obs?.deadline?.stage || obs.pending_stage) + "。" : "未观测到超时调用。"}${obs?.late_return ? "调用后来已返回。" : ""}`,
      "- **时间线** " + (obs?.timeline.map(x => `+${x.ms}ms ${x.stage}/${x.event}${x.receipt ? "/" + x.receipt : ""}`).join(" → ") || "缺少分步记录") + "。",
      "- **定位依据** " + [...new Set(evidence)].join(" · ") + "。优先检查 " + t.location + "。",
      "- **离线验收** " + t.acceptance, "- **反例** " + t.counterexample,
      "- **样本回放** " + list(Object.entries(t.results).map(([key,n]) => labels[key] + " " + n)) + "。", "");
  }
  return rows.join("\n");
}

async function compareTickets({ out, cohort, replaySafety = require("./issues-replay.cjs").replaySafety }) {
  if (!cohort) cohort = JSON.parse(fs.readFileSync(path.join(out, "repair-tickets.json"), "utf8")).cohort;
  if (!/^[a-f0-9]{20}$/u.test(cohort)) throw Error("无效的回放批次");
  const bytes = fs.readFileSync(path.join(out, "replays", cohort + ".json"));
  if (hash(bytes).slice(0, 20) !== cohort) throw Error("回放基准已被改写");
  const { cases } = JSON.parse(bytes);
  const source = path.join(out, "capsules");
  const wanted = new Map(cases.filter(c => c.evidence).map(c => [c.evidence.key, c.evidence.digest]));
  const ids = new Set();
  if (wanted.size && fs.existsSync(source)) {
    for (const name of fs.readdirSync(source)) {
      if (!wanted.has(hash(name))) continue;
      try { if (evidenceHash(path.join(source, name)) === wanted.get(hash(name))) ids.add(name); } catch {}
    }
  }
  const outcomes = new Map();
  if (ids.size) for (const row of require("./issues-replay.cjs").replayAll({ out, ids }).rows) outcomes.set(hash(row.id), row.status);
  const results = [];
  for (const { ticket, input, evidence, baseline } of cases) {
    const legacy = evidence ? outcomes.get(evidence.key) || "evidence_changed" : "";
    const current = await verdict(input, legacy, replaySafety);
    const before = baseline.status, after = current.status;
    const regression = ["guard_fail", "replay_error", "evidence_changed"].includes(after)
      || (before === "healed_on_head" && after !== before) || baseline.rules.some(r => !current.rules.includes(r));
    results.push({ ticket, before, after, regression, changed: before !== after });
  }
  const summary = { cohort, cases: results.length, changed: results.filter(r => r.changed).length,
    blocked: results.filter(r => r.regression || r.after === "reproduces").length,
    insufficient: results.filter(r => r.after === "not_replayable").length, results };
  fs.writeFileSync(path.join(out, "comparison-" + cohort + ".json"), JSON.stringify(summary, null, 2));
  return summary;
}

module.exports = { writeTickets, compareTickets, recentItems };
