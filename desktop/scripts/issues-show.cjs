// Prints one pulled failure capsule for diagnosis: what the customer saw, the
// measurements, the stack mapped onto today's local source, the steps before
// it, and, for known checks, the same decision replayed with current rules.
// Usage: npm.cmd run issues:show -- <capsule id or prefix> [--out <dir>]
const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_OUT } = require("./issues-pull.cjs");

const repo = path.resolve(__dirname, "..");
const SOURCE_ROOTS = [path.join(repo, "sidecars", "content-engine"), repo];

// Each replay re-judges the capsule's own measurements with the rule the
// current code applies. When it says "would pass", the fix covers this case.
function canSplitNarratedShots(required, durations, minimum) {
  if (!required.length || !durations.length) return false;
  const totalReq = required.reduce((sum, n) => sum + n, 0);
  const totalDur = durations.reduce((sum, n) => sum + n, 0);
  if (totalReq > totalDur) return false;
  let position = 0, offset = 0;
  for (let phraseIndex = 0; phraseIndex < required.length; phraseIndex++) {
    let need = required[phraseIndex];
    if (position >= durations.length) return false;
    if (phraseIndex === required.length - 1) {
      const rem = durations.slice(position).reduce((sum, n) => sum + n, 0) - offset;
      return rem >= need;
    }
    while (need > 0) {
      if (position >= durations.length) return false;
      const left = durations[position] - offset;
      const take = Math.max(need, Math.min(minimum, left));
      if (take < left && left - take >= minimum) {
        offset += take;
        need = 0;
      } else {
        need -= left;
        position += 1;
        offset = 0;
      }
    }
  }
  return true;
}

const CN_DIGIT = { "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
const CN_UNIT = { "十": 10, "百": 100, "千": 1000 };
const CN_SECTION = { "万": 10000, "亿": 100000000 };

function parseCnInteger(text) {
  if (/^\d+$/.test(text)) return text;
  let total = 0, section = 0, current = null, lastUnit = 0, zero = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (Object.hasOwn(CN_DIGIT, ch)) {
      if (current !== null) return null;
      if (ch === "零" || ch === "〇") { zero = true; continue; }
      current = CN_DIGIT[ch];
    } else if (Object.hasOwn(CN_UNIT, ch)) {
      if (current === null && i !== 0) return null;
      section += (current === null ? 1 : current) * CN_UNIT[ch];
      current = null;
      lastUnit = CN_UNIT[ch];
    } else if (Object.hasOwn(CN_SECTION, ch)) {
      if (current === null && section === 0) return null;
      total += (section + (current || 0)) * CN_SECTION[ch];
      section = 0; current = null; lastUnit = CN_SECTION[ch]; zero = false;
    } else return null;
  }
  if (current !== null && lastUnit && !zero) current *= Math.floor(lastUnit / 10);
  return String(total + section + (current || 0));
}

function canonicalNumerals(text) {
  return String(text || "").normalize("NFKC").replace(/[0-9零〇一二两三四五六七八九十百千万亿]+/g, (m) => parseCnInteger(m) ?? m);
}

const REPLAYS = {
  auto_mix_music_not_audible(details) {
    const quiet = details.quiet || [], audible = details.audible || [];
    if (!quiet.length && !audible.length) return null;
    const quietSpan = quiet.reduce((sum, item) => sum + Math.max(0, item.endMs - item.startMs), 0);
    const onSpan = Number(details.musicOnSpanMs) || quietSpan + audible.reduce((sum, item) => sum + Math.max(0, item.endMs - item.startMs), 0);
    // creative_render._measure_auto_mix_window_margins: fail only with no
    // audible phrase or music missing from more than half the speech.
    const fails = !audible.length || quietSpan * 2 > onSpan;
    return { rule: "无可听句，或听不到音乐的口播超过一半", quietPhrases: quiet.length, audiblePhrases: audible.length,
      quietShare: onSpan ? `${Math.round(quietSpan / onSpan * 100)}%` : "—", verdict: fails ? "当前规则下仍会失败" : "当前规则下会通过" };
  },
  narrated_copy_too_long(details) {
    const phraseSpeech = Array.isArray(details?.phrase_speech_ms) ? details.phrase_speech_ms.map(Number) : [];
    const segmentMs = Array.isArray(details?.segment_ms) ? details.segment_ms.map(Number) : [];
    if (!phraseSpeech.length || !segmentMs.length) return null;
    const pauseMs = phraseSpeech.length > 1 ? Math.round(Number(details.pauses_ms || 0) / (phraseSpeech.length - 1)) : 0;
    const required = phraseSpeech.map((ms, i) => ms + (i < phraseSpeech.length - 1 ? pauseMs : 0));
    const speechMs = required.reduce((sum, n) => sum + n, 0);
    const footageMs = segmentMs.reduce((sum, n) => sum + n, 0);
    const overrunMs = speechMs - footageMs;
    let splitMinMs = null;
    for (const minMs of [1000, 500]) {
      if (canSplitNarratedShots(required, segmentMs, minMs)) { splitMinMs = minMs; break; }
    }
    const fitsWithSplit = splitMinMs !== null;
    return {
      rule: "split_narrated_shots (1000ms / 500ms)",
      speechMs,
      footageMs,
      overrunMs,
      fitsWithSplit,
      splitMinMs,
      verdict: fitsWithSplit ? "当前规则下会通过" : "当前规则下仍会失败"
    };
  },
  auto_mix_voice_verification_failed(details) {
    if (typeof details?.similarity !== "number" && !Array.isArray(details?.missing_terms)) return null;
    const similarity = Number(details.similarity || 0);
    const missingTerms = Array.isArray(details.missing_terms) ? details.missing_terms.map(String) : [];
    const heardAs = Array.isArray(details.heard_as) ? details.heard_as.map(String) : [];
    const numeralOnlyMismatch = missingTerms.length > 0 && missingTerms.every((term, i) => {
      const heard = heardAs[i] || "";
      return Boolean(heard) && canonicalNumerals(term) === canonicalNumerals(heard);
    });
    const passesToday = similarity >= 0.72 && (missingTerms.length === 0 || numeralOnlyMismatch);
    return {
      rule: "verify_spoken_phrase (similarity >= 0.72 & no missing critical/number)",
      similarity,
      missingCount: missingTerms.length,
      numeralOnlyMismatch,
      verdict: passesToday ? "当前规则下会通过" : "当前规则下仍会失败"
    };
  }
};

function find(out, query) {
  const folder = path.join(out, "capsules");
  const matches = fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => name.startsWith(query)) : [];
  if (matches.length !== 1) throw new Error(matches.length ? `“${query}” 匹配到多个现场包，请写长一些` : `本机没有 ${query}，先运行 npm.cmd run issues:pull`);
  return path.join(folder, matches[0]);
}

function localSource(file, line) {
  const relative = String(file).replace(/\\/g, "/").replace(/^.*?((?:content_engine|src\/main|src\/shared|rpa)\/.*)$/, "$1");
  for (const root of SOURCE_ROOTS) {
    const candidate = path.join(root, relative);
    if (!fs.existsSync(candidate)) continue;
    const lines = fs.readFileSync(candidate, "utf8").split(/\r?\n/);
    return { path: path.relative(path.resolve(repo, ".."), candidate).replace(/\\/g, "/"),
      snippet: lines.slice(Math.max(0, line - 3), line + 2).map((text, index) => `${String(Math.max(1, line - 2) + index).padStart(5)}${Math.max(1, line - 2) + index === line ? ">" : " "} ${text}`).join("\n") };
  }
  return null;
}

const WECHAT_MODULES = /wechat|active_touch|auto_reply|moments/;
const ENGINE_LIFECYCLE_CODES = new Set([
  "content_engine_exited", "content_engine_spawn_failed", "content_engine_runtime_unavailable",
  "content_engine_request_timeout", "content_engine_not_ready", "content_engine_stop_timeout",
  "content_engine_response_invalid", "update_in_progress", "dropped_paths_empty", "asset_path_unavailable"
]);

// What a capsule must hold before code may change (docs/failure-evidence.md):
// the failing step and the steps before it, what the program read, and a
// replayable recognition record. Anything missing is an evidence gap to fix
// first, with an evidence-only update, not a guess in business code.
function assessCompleteness(capsule, flight, directory, { items, document } = {}) {
  const missing = [];
  if (WECHAT_MODULES.test(capsule.module)) {
    const environment = require("./issues-wechat-history.cjs").environmentEvidence(capsule, flight);
    if (environment) return { environment: true, missing: environment.complete ? [] : [environment.missing] };
    const { replayable, belongsToFailure } = require("./issues-replay.cjs");
    items ??= replayable(directory, { flight, document });
    items = items.filter(item => !item.replayer.substep && belongsToFailure(item.step, capsule));
    const failure = flight.find(step => /^failure\./.test(step.step));
    if (!failure) missing.push("失败那一刻的整屏截图与窗口列表");
    else if (!failure.note?.uia) missing.push("微信控件结构树（失败时微信不在前台或最小化）");
    if (!flight.some(step => !/^failure\./.test(step.step) && step.image)) missing.push("失败前各步的画面");
    if (!items.length && !flight.some(step => step.note && (step.note.fn || step.note.lines))) missing.push("识别中间结果（候选、文字）");
    if (!items.length) missing.push("可回放的识别记录（无损帧或完整的识别输入）");
  } else if (capsule.module === "contact_sync") {
    if (!capsule.details?.blocked_reason && !capsule.details?.stage && !capsule.details?.wx_hook_stage) {
      missing.push("联系人同步诊断字段（stage / blocked_reason）");
    }
  } else if (capsule.module === "content_engine") {
    if (ENGINE_LIFECYCLE_CODES.has(capsule.code)) {
      if (!capsule.engineStderr && !Object.keys(capsule.details || {}).length && !capsule.traceback) {
        missing.push("引擎输出或结构化细节");
      }
    } else {
      if (!Object.keys(capsule.details || {}).length) missing.push("引擎测量值（ContentEngineError.details）");
      if (!capsule.traceback) missing.push("Python 堆栈");
    }
  } else if (capsule.module === "deepseek" || capsule.module === "provider_gateway") {
    if (capsule.details?.http_status === undefined && !capsule.details?.provider_mode && !capsule.details?.error_cause_code && !capsule.details?.error?.code && !capsule.traceback) {
      missing.push("接口状态或错误分类细节");
    }
  } else if (capsule.module === "update") {
    if (!Object.keys(capsule.details || {}).length && !capsule.traceback) {
      missing.push("更新失败诊断字段（details）");
    }
  } else if (["social_publish", "social_nurture", "geo_publish", "social_acquisition", "map_acquisition"].includes(capsule.module)) {
    // The platform page is the evidence: what it showed, where it was, which of its loads failed
    // (2026-10-29: a 0% upload and a login page were both read off the screenshot).
    if (!(capsule.evidence || []).some(item => item.hasImage)) missing.push("出错页面的截图");
    if (!capsule.details?.page_kind && capsule.module !== "map_acquisition") missing.push("出错时所在的页面");
  } else if (capsule.module === "checkup") {
    if (!Array.isArray(capsule.details?.items)) missing.push("体检项结果（details.items）");
  } else if (capsule.module === "line_ocr") {
    const hasReport = (capsule.attachments || []).some(name => /^report-line-ocr-/.test(name));
    if (!hasReport && !Object.keys(capsule.details || {}).length && !capsule.engineStderr) {
      missing.push("OCR 服务诊断报告（report-line-ocr-*.json）");
    }
  } else if (!capsule.traceback && !capsule.engineStderr) {
    // Steps before a failure say when, not why: without a stack or the
    // service's own output the cause is still a guess.
    missing.push("堆栈或本地服务的输出原文");
  }
  return { environment: false, missing };
}

function completeness(capsule, flight, directory, options) {
  const { environment, missing } = assessCompleteness(capsule, flight, directory, options);
  return missing.length ? `证据不足：缺${missing.join("、")}。下一步只补取证，不改业务代码。`
    : environment ? "证据完整：结构化记录可确认状态或环境拦截。"
    : "证据完整：运行 issues:replay 在本机复现后再修改代码。";
}

function describeStep(step) {
  const note = step.note || {};
  if (note.fn === "resolveWechatSearchResultObservation") {
    const r = note.result || {};
    return `${note.fn} → ${r.status || "?"}${r.rule_id ? ` [${r.rule_id}]` : ""}${r.reason ? ` (${r.reason})` : ""}`;
  }
  if (note.fn === "Test-NameOnCard") {
    return `${note.fn} → nameShown=${Boolean(note.result?.nameShown)}`;
  }
  if (note.fn === "Test-WechatHeaderTitle" || note.fn === "Select-CardWechatId") {
    return `${note.fn} → matched=${Boolean(note.result?.matched)}`;
  }
  if (note.fn === "Read-Confirm") {
    const r = note.result || {};
    return `${note.fn} → matched=${Boolean(r.matched)}${r.by ? ` (${r.by})` : ""}${r.symbolConfirmWindow ? " [symbolConfirmWindow]" : ""}${r.wrappedConfirmWindow ? " [wrappedConfirmWindow]" : ""}`;
  }
  if (note.fn) return `${note.fn} → ${(note.menus || []).length} 个候选${note.counts ? ` ${JSON.stringify(note.counts)}` : ""}${note.result ? ` ${note.result}` : ""}`;
  if (note.lines) return `文字 ${note.lines.slice(0, 6).map(line => line.text).join(" | ")}${note.lines.length > 6 ? " …" : ""}`;
  if (note.windows) {
    const front = note.windows.filter(window => !window.minimized).slice(0, 4).map(window => `${window.process}「${window.title}」${window.width}×${window.height}${window.foreground ? "（前台）" : ""}`);
    return `${note.reason || ""} 窗口：${front.join("；")}${note.uia ? "，有结构树" : ""}`;
  }
  return "";
}

function show(directory) {
  const document = JSON.parse(fs.readFileSync(path.join(directory, "capsule.json"), "utf8"));
  const { capsule, client, evidence = [] } = document;
  const out = [];
  out.push(`${capsule.module} · ${capsule.code}  （${capsule.source}，发生 ${capsule.occurrences} 次）`,
    // client.version is the first occurrence's; a computer can change version the same day (cfe8221b went
    // from 1.3.45 to 1.3.0 on 2026-11-21 and every afternoon record still read 1.3.45 here).
    `版本 首次 ${client.version}${capsule.latest?.appVersion && capsule.latest.appVersion !== client.version ? ` → 最近 ${capsule.latest.appVersion}` : ""}  电脑 ${client.installId}  首次 ${capsule.createdAt}  最近 ${capsule.lastSeenAt}`);
  if (capsule.taskId || Object.keys(capsule.context || {}).length) out.push(`任务 ${capsule.taskId || "—"} ${JSON.stringify(capsule.context || {})}`);
  if (capsule.where) out.push(`位置 ${capsule.where}`);
  if (capsule.message) out.push("", "客户看到：", capsule.message);
  if (Object.keys(capsule.details || {}).length) out.push("", "测量与细节：", JSON.stringify(capsule.details, null, 2));
  const replay = REPLAYS[capsule.code]?.(capsule.details || {});
  if (replay) out.push("", "用当前代码的规则重判：", JSON.stringify(replay, null, 2));
  if (capsule.traceback) {
    out.push("", "堆栈：", capsule.traceback.trim());
    const frames = [...capsule.traceback.matchAll(/File "([^"]+)", line (\d+)/g), ...capsule.traceback.matchAll(/\(?([^()\s]+\.c?js):(\d+):\d+\)?/g)];
    for (const [, file, line] of frames.slice(-3)) {
      const source = localSource(file, Number(line));
      if (source) out.push("", `本地源码 ${source.path}（今天的代码，行号可能已移动）：`, source.snippet);
    }
  }
  if (capsule.engineStderr) out.push("", "视频引擎输出尾部：", capsule.engineStderr.trim().slice(-1500));
  if (capsule.latest?.engineStderr && capsule.latest.engineStderr !== capsule.engineStderr) out.push("", `视频引擎输出尾部（最近一次，${capsule.latest.at || ""}）：`, capsule.latest.engineStderr.trim().slice(-1500));
  const steps = capsule.breadcrumbs || [];
  if (steps.length) {
    out.push("", `出错前的步骤（${steps.length}）：`);
    for (const row of steps.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts))).slice(-25)) out.push(`  ${String(row.ts).slice(11, 23)} ${row.level.padEnd(5)} ${row.module}.${row.event}${row.code ? ` [${row.code}]` : ""}${row.phase ? ` (${row.phase})` : ""}`);
  }
  if (capsule.environment && Object.keys(capsule.environment).length) out.push("", "环境：", JSON.stringify(capsule.environment));
  if (evidence.length) out.push("", "截图：", ...evidence.map(id => `  ${path.join(directory, `${id}.png`)}`));
  const notes = (capsule.evidence || []).flatMap(item => item.notes || []);
  if (notes.length) out.push("", "平台页面上的提示：", ...notes.map(note => `  ${note}`));
  const { readFlight, replayable } = require("./issues-replay.cjs");
  const flight = readFlight(directory);
  const items = replayable(directory, { document, flight });
  const replayedFlight = new Set(items.filter(item => item.step.source === "attachments/flight.json").map(item => item.step.note));
  if (flight.length) {
    out.push("", `逐步记录（${flight.length}）：`);
    for (const step of flight) {
      const image = step.image ? path.join(directory, "attachments", String(step.image).toLowerCase()) : "";
      const isReplayable = replayedFlight.has(step.note);
      out.push(`  ${String(step.ts).slice(11, 23)} ${step.step}${isReplayable ? "（可回放）" : ""} ${describeStep(step)}`);
      if (image) out.push(`      ${image}`);
    }
  }
  const attDir = path.join(directory, "attachments");
  const attNames = fs.existsSync(attDir) ? fs.readdirSync(attDir) : [];
  for (const { step } of items) {
    if (step.note.fn !== "classifySocialPageProbe") continue;
    const p = step.note;
    out.push("", `页面结构探针（可回放）：platform=${p.platform || "?"} step=${p.step || "?"} cause=${p.result?.cause || "?"} signals=${JSON.stringify(p.result?.signals || {})}`);
  }
  const passports = attNames.filter(name => name.startsWith("passport-"));
  if (passports.length) out.push("", "任务护照：", ...passports.map(name => `  ${path.join(directory, "attachments", name)}`));
  const historical = items.filter(item => item.step.step.startsWith("history."));
  if (historical.length) out.push("", "从历史输入恢复的回放：", ...historical.map(({ step }) => `  ${step.note.fn} (${step.source || step.step})`));
  out.push("", require("./error-code-map.cjs").describe(require("./error-code-map.cjs").lookup(capsule.code)));
  out.push("", completeness(capsule, flight, directory, { items }));
  return out.join("\n");
}

// Exported before the command runs: error-code-map.cjs reads REPLAYS back from here.
module.exports = { show, find, completeness, assessCompleteness, REPLAYS };

if (require.main === module) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--out");
  const out = index >= 0 ? args[index + 1] : DEFAULT_OUT;
  const query = args.find((value, position) => !value.startsWith("--") && (index < 0 || position !== index + 1));
  try { console.log(show(find(out, query || ""))); }
  catch (error) { console.error(process.env.XIAOXI_DEBUG ? error.stack : error.message); process.exit(1); }
}

