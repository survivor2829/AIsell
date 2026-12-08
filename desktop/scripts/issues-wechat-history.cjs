const fs = require("node:fs");
const path = require("node:path");
const { photoStep } = require("./issues-wechat-search-photo.cjs");

const WECHAT_MODULES = /^(?:wechat(?:_|$)|active_touch$|auto_reply$|moments(?:_|$))/u;
const SEARCH_FAILURES = new Set([
  "search_result_identity_unverified", "exact_search_result_not_found", "search_result_not_opened",
  "wechat_search_result_landing_unverified", "wechat_search_network_lookup_misclick", "wechat_id_name_conflict"
]);
const TITLE_FAILURES = new Set(["search_result_not_opened", "atomic_conversation_changed", "chat_title_mismatch"]);
const CONFIRM_FAILURES = new Set(["confirm_dialog_not_shown", "confirm_dialog_unreadable"]);

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function reason(code) {
  return String(code || "").replace(/^(?:touch_(?:skipped|paused)_|message_input_failed_)/u, "");
}

function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function numeric(value) {
  return Number.isFinite(value) || (typeof value === "string" && /^-?\d+$/u.test(value) && Number.isFinite(Number(value)));
}

function bounds(value) {
  return record(value) && [value.left, value.top, value.right, value.bottom].every(Number.isFinite)
    && value.right > value.left && value.bottom > value.top;
}

function ocrLines(lines) {
  return Array.isArray(lines) && lines.every(line => typeof line?.text === "string" && bounds(line));
}

function headerLines(lines) {
  return Array.isArray(lines) && lines.every(line => typeof line?.text === "string");
}

function searchNote(input, capsuleReason) {
  const { identity, observation, result } = input;
  if (!record(identity) || !isText(identity.query) || typeof identity.expectedName !== "string"
    || !["name", "name_fallback", "wechat_id"].includes(identity.queryType)
    || !record(observation) || !Array.isArray(observation.visualCandidates)
    || !observation.visualCandidates.every(line => bounds(line) && typeof line.text === "string")
    || !Array.isArray(observation.uiaCandidates) || !Array.isArray(observation.webSearchCandidates)
    || !["selected", "unverified", "not_found"].includes(result?.status)
    || !["", undefined].includes(input.fallbackReason) && typeof input.fallbackReason !== "string") {
    return null;
  }
  if (result.status === "selected" && (!Number.isFinite(result.candidate?.x) || !Number.isFinite(result.candidate?.y))) return null;
  return {
    fn: "resolveWechatSearchResultObservation", observation, identity, result,
    fallbackReason: input.fallbackReason || "",
    relatedFailure: result.status !== "selected" && (result.reason === capsuleReason
      || !result.reason && SEARCH_FAILURES.has(capsuleReason) && !TITLE_FAILURES.has(capsuleReason))
  };
}

function titleNote(input, capsuleReason) {
  const lines = input.ocr_lines ?? input.ocrLines;
  if (!isText(input.expectedTitle) || !headerLines(lines) || typeof input.allowCutTitle !== "boolean"
    || typeof input.result?.matched !== "boolean") return null;
  return {
    fn: "Test-WechatHeaderTitle", expectedTitle: input.expectedTitle, ocr_lines: lines, allowCutTitle: input.allowCutTitle,
    ...(Array.isArray(input.nearCjkNames) && input.nearCjkNames.every(name => typeof name === "string")
      ? { nearCjkNames: input.nearCjkNames } : {}),
    ...(typeof input.lineOcrReading?.text === "string" ? { lineOcrReading: input.lineOcrReading } : {}),
    result: { matched: input.result.matched }, relatedFailure: !input.result.matched && TITLE_FAILURES.has(capsuleReason)
  };
}

function cleanupNotes(step, capsuleReason) {
  if (step.note?.fn || !record(step.note)) return [];
  const { note } = step;
  if (step.step === "cleanup.card") {
    const lines = note.ocr_lines ?? note.read?.ocr_lines;
    const notes = [];
    if (ocrLines(lines) && isText(note.expectedCore) && typeof note.name_shown === "boolean") {
      notes.push({ fn: "Test-NameOnCard", ocr_lines: lines, expectedCore: note.expectedCore,
        result: { nameShown: note.name_shown }, relatedFailure: !note.name_shown && capsuleReason === "chat_title_mismatch" });
    }
    if (typeof note.ocrId === "string" && typeof note.lineId === "string" && isText(note.wechatId)
      && typeof note.idTail === "string" && typeof note.same_ignoring_case === "boolean" && typeof note.same_shape === "boolean") {
      const matched = note.same_ignoring_case || note.same_shape;
      notes.push({ fn: "Select-CardWechatId", ocrId: note.ocrId, lineId: note.lineId, wechatId: note.wechatId, idTail: note.idTail,
        result: { matched, exact: note.same_ignoring_case, sameShape: note.same_shape },
        relatedFailure: !matched && ["profile_wechat_id_mismatch", "profile_wechat_id_unreadable"].includes(capsuleReason) });
    }
    return notes;
  }
  if (!["cleanup.confirm", "cleanup.confirm_unread"].includes(step.step)) return [];
  // Old successful frames also include UI/vision fallbacks. They are not results of Read-Confirm.
  if (note.phase !== "prepare" || !isText(note.name) || !ocrLines(note.ocr_lines) || !record(note.rect)
    || ![note.rect.Left, note.rect.Top, note.rect.Right, note.rect.Bottom].every(Number.isFinite)
    || !(note.rect.Right > note.rect.Left && note.rect.Bottom > note.rect.Top)
    || typeof note.exactConfirmId !== "boolean" || typeof note.trackSymbolConfirm !== "boolean"
    || typeof note.result?.matched !== "boolean") return [];
  return [{ ...note, fn: "Read-Confirm", relatedFailure: !note.result.matched && CONFIRM_FAILURES.has(capsuleReason) }];
}

function readPassport(file) {
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    return body?._diagnostic_truncation ? body.evidence : body;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function historicalSteps({ capsule } = {}, flight = [], attDir, attachmentNames) {
  if (!WECHAT_MODULES.test(capsule?.module || "")) return [];
  const capsuleReason = reason(capsule.code);
  const steps = [];
  for (const step of flight) {
    for (const note of cleanupNotes(step, capsuleReason)) steps.push({ ...step, source: "attachments/flight.json", note });
  }
  const attachmentInputs = [];
  const names = attachmentNames ?? (attDir && fs.existsSync(attDir) ? fs.readdirSync(attDir) : []);
  if (SEARCH_FAILURES.has(capsuleReason) || TITLE_FAILURES.has(capsuleReason)) {
    for (const name of names) {
      if (!/^passport-[\w-]+-raw-reading\.json$/u.test(name)) continue;
      const raw = readPassport(path.join(attDir, name));
      const expected = readPassport(path.join(attDir, name.replace(/-raw-reading\.json$/u, "-expected.json")));
      const photo = photoStep(capsule, capsuleReason, raw, expected,
        path.join(attDir, name.replace(/-raw-reading\.json$/u, "-screen.png")));
      if (photo) steps.push({ ...photo, source: `attachments/${photo.image}` });
      attachmentInputs.push({ value: { ...raw, expected }, source: `attachments/${name}` });
    }
  }
  const inputs = [capsule, capsule.details, capsule.latest?.details]
    .map(value => ({ value, source: "capsule.json" })).concat(attachmentInputs);
  const seen = new Set();
  for (const { value: input, source } of inputs) {
    if (!record(input)) continue;
    for (const data of [input, input.diagnostics, input.search_evidence, input.diagnostics?.search_evidence]) {
      if (!record(data)) continue;
      const candidate = data.search_observation ?? data.searchObservation ?? data;
      const title = data.title_comparison ?? data.titleComparison;
      const search = searchNote({ ...candidate, identity: candidate.identity ?? input.expected?.identity }, capsuleReason);
      for (const note of [search, ...(record(title) ? [titleNote(title, capsuleReason)] : [])]) {
        if (!note) continue;
        const key = JSON.stringify(note);
        if (seen.has(key)) continue;
        seen.add(key);
        steps.push({ ts: capsule.createdAt || capsule.lastSeenAt || "", step: "history.wechat", source, note });
      }
    }
  }
  return steps;
}

const PERSONAL_WECHAT = /^(?:WeChat|Weixin)(?:\.exe)?$/iu;
const AI_EXTERNAL_CODES = new Set([
  "AI_NETWORK_ERROR", "PROVIDER_GATEWAY_UNAVAILABLE", "AI_BALANCE_INSUFFICIENT", "API_KEY_INVALID"
]);

function windowsAtFailure(capsule, flight) {
  return flight.filter(step => /^failure\./u.test(step.step)
    && (step.note?.reason === capsule.code || reason(step.note?.reason) === reason(capsule.code))
    && Array.isArray(step.note?.windows)).map(step => step.note.windows);
}

function stateDetails(capsule) {
  return [capsule.details, capsule.latest?.details,
    ...(Array.isArray(capsule.breadcrumbs) ? capsule.breadcrumbs.filter(entry => entry.code === capsule.code).map(entry => entry.details) : [])
  ].filter(record).flatMap(details => [details, details.safety_diagnostics, details.diagnostics].filter(record));
}

const ENVIRONMENT_CHECKS = {
  wechat_window_not_foreground: {
    missing: "输入保护记录的目标与前台窗口句柄，或同错误的前台窗口实测",
    test(details, snapshots) {
      return details.some(d => numeric(d.expected_hWnd) && numeric(d.foreground_hWnd)
        && Number(d.expected_hWnd) > 0 && Number(d.expected_hWnd) !== Number(d.foreground_hWnd))
        || snapshots.some(windows => windows.some(w => PERSONAL_WECHAT.test(w.process || "") && w.foreground === false)
          && windows.some(w => isText(w.process) && !PERSONAL_WECHAT.test(w.process) && w.foreground === true));
    }
  },
  wechat_user_active: {
    missing: "用户输入时间戳变化或门槛内的已观测空闲时长",
    test(details) {
      return details.some(d => (numeric(d.expected_input_tick) && numeric(d.current_input_tick)
        && Number(d.expected_input_tick) !== Number(d.current_input_tick))
        || [[d.required_idle_ms, d.observed_idle_ms], [d.requiredIdleMs, d.observedIdleMs]].some(([required, observed]) =>
          numeric(required) && numeric(observed) && Number(observed) >= 0 && Number(observed) < Number(required)));
    }
  },
  wechat_window_not_found: {
    missing: "当时个人微信进程不存在的实测",
    test(details) {
      return details.some(d => numeric(d.window_process_count) && Number(d.window_process_count) === 0);
    }
  },
  wechat_login_required: {
    missing: "微信登录窗或 UIA 登录界面证据",
    test(details, snapshots) {
      return details.some(d => d.login_window_shown === true) || snapshots.some(windows => windows.some(w =>
        PERSONAL_WECHAT.test(w.process || "") && w.foreground === true && w.minimized === false
        && /^(?:微信登录|登录微信|WeChat Login|Weixin Login)$/iu.test(w.title || "")));
    }
  },
  touch_salutation_unavailable: {
    missing: "AI 提供方的网络、网关、余额或密钥错误码",
    test(details) { return details.some(d => AI_EXTERNAL_CODES.has(d.ai_error_code)); }
  },
  contact_not_saved: {
    missing: "通讯录预检时该联系人未保存的状态",
    test(details) {
      return details.some(d => d.reason === "contact_not_saved" && d.status === "failed"
        && ((d.stage === "plan" && Number.isInteger(d.people) && d.people > 0) || d.stage === "input"));
    }
  }
};

function environmentEvidence(capsule, flight = []) {
  if (!WECHAT_MODULES.test(capsule?.module || "")) return null;
  let code = reason(capsule.code);
  if (code === "touch_wechat_window_paused") code = reason(capsule.details?.reason);
  if (["personal_wechat_main_window_not_found", "wechat_main_window_not_found"].includes(code)) code = "wechat_window_not_found";
  if (!Object.hasOwn(ENVIRONMENT_CHECKS, code)) return null;
  const check = ENVIRONMENT_CHECKS[code];
  return { complete: check.test(stateDetails(capsule), windowsAtFailure(capsule, flight)), missing: check.missing };
}

module.exports = { environmentEvidence, historicalSteps, normalizeWechatFailureReason: reason };
