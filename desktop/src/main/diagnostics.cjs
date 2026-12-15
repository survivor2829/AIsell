const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { replaceWithRetry, writeJsonAtomic } = require("./atomic-file.cjs");
const { sanitizeVisualSendReceipt } = require("../shared/visual-send-receipt.cjs");
const { sanitizeFailureDiagnostics } = require("../shared/failure-diagnostics.cjs");
const { internalDiagnosticsEnabled, scrubInternalDetails } = require("../shared/internal-diagnostics.cjs");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ARCHIVES = 19;
// Search failures keep their OCR boxes at details.diagnostics.ocr_observation.ocr_boxes[i]:
// depth 4 and 160 nodes cut every box to "[MAX_DEPTH]" in 2026-11-04 customer capsules.
const MAX_DEPTH = 6;
const MAX_ARRAY = 20;
const MAX_OBJECT_KEYS = 40;
const MAX_STRING = 800;
const MAX_DETAILS_BYTES = 4 * 1024;
const MAX_SANITIZE_NODES = 320;
const MAX_SUMMARY_INPUT = MAX_STRING;
const MAX_DEDUPE_MODULES = 64;
const ACTIONABLE_LEVELS = new Set(["warn", "error", "fatal"]);
const SECRET_PATTERN = /(?<![a-z0-9])(?:(?:sk|ak)[-_][a-z0-9_-]{6,}|ltai[a-z0-9]{8,})/giu;
const SECRET_LIKE_PATTERN = /(?<![a-z0-9])(?:(?:sk|ak)[-_][a-z0-9_-]{6,}|ltai[a-z0-9]{8,})/iu;
const LOCATION_PATTERN = /(?:https?:\/\/|file:\/\/|\\\\|[a-z]:[\\/]|\/(?:users|home|var|tmp|etc|opt)\/)/iu;
const SAFE_IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,119}$/iu;
const { windowToken } = require("../shared/wechat-foreground.cjs");
const SAFE_DETAIL_KEY_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/iu;
const SAFE_DETAIL_STRING_KEYS = /^(?:(?:.*_)?(?:action|arch|code|engine|extension|kind|mode|outcome|parent_trace_id|phase|platform|provider|reason|release|retryability|side_effect|stage|state|status|type|version|zone))$/iu;
// Named one by one, never as suffixes, so a new field called *_source or *_owner stays hashed by
// default. 2026-11-13 field review: these carried enums lost as hashes (popup_layout "sectioned",
// capture_source, first_class/last_class = the character class cjk/latin/digit, classification,
// workflow and coordinator_owner, 569 times each). The value must still be a plain identifier.
const SAFE_DETAIL_EXACT_KEYS = new Set(["popup_layout", "capture_source", "first_class", "last_class", "classification", "workflow", "coordinator_owner",
  // Window class and process names at a refused input point (2026-11-17): application names, never customer text.
  "hit_class", "root_class", "hit_process", "foreground_process", "foreground_class", "scenario"]);
const safeDetailKey = (key) => SAFE_DETAIL_STRING_KEYS.test(key) || SAFE_DETAIL_EXACT_KEYS.has(String(key));
const SENSITIVE_KEYS = /(?:api.?key|secret|token|password|clipboard|prompt|expert|message|content|script|draft|contact.?(?:name|id)|(?:user|account|customer).?id|phone|mobile|nickname|remark|wechat.?id|wxid|conversation(?:.?title|.?name)?|ocr.?text|raw.?text|recognized.?text|^(?:error|description|stack|url|uri|host)$)/iu;
const PATH_KEYS = /(?:path|dir|file|cwd|executable)/iu;
const RECEIPT_DIAGNOSTIC_FIELDS = [
  "stage", "code", "draft_read_stage", "conversation_verified", "draft_read_ok",
  "draft_consumed", "input_lease_valid", "bubble_verified", "verification_attempts"
];
const RECEIPT_DIAGNOSTIC_KEYS = new Set(RECEIPT_DIAGNOSTIC_FIELDS.map((field) => `receipt_${field}`));
const INTERNAL_ONLY_KEYS = new Set(["raw_result", "local_raw", "raw_exception", "raw_worker"]);

let activeLogger = null;

function code(value, fallback = "") {
  const candidate = String(value ?? "").trim();
  if (
    !candidate
    || SECRET_LIKE_PATTERN.test(candidate)
    || LOCATION_PATTERN.test(candidate)
    || !SAFE_IDENTIFIER_PATTERN.test(candidate)
  ) return fallback;
  return candidate.toLowerCase();
}

function traceIdentifier(value) {
  const candidate = String(value ?? "").trim().toLowerCase();
  return /^(?:[a-f0-9]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.test(candidate)
    ? candidate
    : "";
}

function scrubSecrets(value) {
  return String(value ?? "").replace(SECRET_PATTERN, "[REDACTED_KEY]");
}

function digest(value, salt = "") {
  return crypto.createHash("sha256").update(`${salt}\n${String(value ?? "")}`).digest("hex").slice(0, 16);
}

function summarizeSensitive(value, salt) {
  const raw = typeof value === "string" ? value : String(value ?? "");
  const sample = scrubSecrets(raw.slice(0, MAX_SUMMARY_INPUT));
  return {
    present: Boolean(raw),
    length: raw.length,
    sha256_16: raw ? digest(`${raw.length}:${sample}`, salt) : "",
    truncated: raw.length > MAX_SUMMARY_INPUT || undefined
  };
}

function normalizeReceiptDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const receipt = value.receipt && typeof value.receipt === "object" && !Array.isArray(value.receipt)
    ? value.receipt
    : Object.fromEntries(RECEIPT_DIAGNOSTIC_FIELDS.map((field) => [field, value[`receipt_${field}`]]));
  const safeReceipt = sanitizeVisualSendReceipt(receipt) || {};
  return Object.fromEntries(RECEIPT_DIAGNOSTIC_FIELDS
    .filter((field) => Object.hasOwn(safeReceipt, field))
    .map((field) => [`receipt_${field}`, safeReceipt[field]]));
}

function sanitizeValue(value, context = {}) {
  const { depth = 0, key = "", salt = "" } = context;
  const budget = context.budget || { remainingNodes: MAX_SANITIZE_NODES };
  if (budget.remainingNodes <= 0) return "[BUDGET_EXCEEDED]";
  budget.remainingNodes -= 1;
  const protectedKey = SENSITIVE_KEYS.test(key) || PATH_KEYS.test(key);
  if (value === null || value === undefined || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (protectedKey) return summarizeSensitive(value, salt);
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") {
    if (protectedKey) return summarizeSensitive(value, salt);
    return String(value);
  }
  if (value instanceof Error) return sanitizeError(value, salt);
  if (typeof value === "string") {
    if (/^(?:foreground|hit)_(?:process|class)$/u.test(key) && !windowToken(value)) return summarizeSensitive(value, salt);
    if (value.length > MAX_STRING) return summarizeSensitive(value, salt);
    const text = scrubSecrets(value);
    if (
      protectedKey
      || SECRET_LIKE_PATTERN.test(value)
      || LOCATION_PATTERN.test(value)
      || !safeDetailKey(key)
      || !SAFE_IDENTIFIER_PATTERN.test(text)
    ) return summarizeSensitive(value, salt);
    return text.slice(0, MAX_STRING);
  }
  if (depth >= MAX_DEPTH) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    const result = [];
    for (let index = 0; index < value.length && index < MAX_ARRAY && budget.remainingNodes > 0; index += 1) {
      result.push(sanitizeValue(value[index], { depth: depth + 1, key, salt, budget }));
    }
    return result;
  }
  if (typeof value === "object") {
    const result = {};
    let failureFields = {};
    try { failureFields = sanitizeFailureDiagnostics(value); } catch {}
    let acceptedKeys = 0;
    for (const childKey in value) {
      if (!Object.prototype.hasOwnProperty.call(value, childKey)) continue;
      if (INTERNAL_ONLY_KEYS.has(childKey)) continue;
      if (acceptedKeys >= MAX_OBJECT_KEYS || budget.remainingNodes <= 0) break;
      // Receipt fields are finite enums/booleans/counters, never composer or
      // conversation contents. Validate this exact schema before the broad
      // draft/conversation text filter; no other sensitive field is exempt.
      if (Object.hasOwn(failureFields, childKey)) {
        result[childKey] = failureFields[childKey]; acceptedKeys += 1; budget.remainingNodes -= 1; continue;
      }
      if (RECEIPT_DIAGNOSTIC_KEYS.has(childKey)) {
        try {
          const receipt = normalizeReceiptDiagnostics({ [childKey]: value[childKey] });
          if (Object.hasOwn(receipt, childKey)) {
            result[childKey] = receipt[childKey];
            acceptedKeys += 1;
            budget.remainingNodes -= 1;
          }
        } catch {}
        continue;
      }
      if (
        !SAFE_DETAIL_KEY_PATTERN.test(childKey)
        || (SENSITIVE_KEYS.test(childKey) && childKey.toLowerCase() !== "error")
        || SECRET_LIKE_PATTERN.test(childKey)
        || LOCATION_PATTERN.test(childKey)
      ) continue;
      let childValue;
      try {
        childValue = value[childKey];
      } catch {
        result[childKey] = "[UNREADABLE]";
        acceptedKeys += 1;
        continue;
      }
      if (childValue === undefined || typeof childValue === "function") continue;
      result[childKey] = sanitizeValue(childValue, { depth: depth + 1, key: childKey, salt, budget });
      acceptedKeys += 1;
    }
    return result;
  }
  return String(value);
}

function sanitizeError(error, salt = "") {
  try {
    const supplied = error instanceof Error ? error : new Error(String(error ?? "unknown_error"));
    const message = String(supplied.message || "unknown_error");
    const summary = summarizeSensitive(message, salt);
    return {
      name: code(supplied.name, "error"),
      code: code(supplied.code, "unknown_error"),
      message_length: summary.length,
      message_ref: summary.sha256_16
    };
  } catch {
    return {
      name: "error",
      code: "unknown_error",
      message_length: 0,
      message_ref: digest("unreadable_error", salt)
    };
  }
}

function boundedDetails(details, salt) {
  try {
    const sanitized = sanitizeValue(details, { salt });
    const serialized = JSON.stringify(sanitized);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes <= MAX_DETAILS_BYTES) return sanitized;
    return {
      truncated: true,
      original_bytes: bytes,
      details_ref: digest(serialized, salt)
    };
  } catch {
    return { unavailable: true };
  }
}

function rotate(file, maxBytes, maxArchives) {
  if (!fs.existsSync(file) || fs.statSync(file).size < maxBytes) return;
  for (let index = maxArchives; index >= 1; index -= 1) {
    const source = index === 1 ? file : `${file}.${index - 1}`;
    const destination = `${file}.${index}`;
    if (!fs.existsSync(source)) continue;
    if (index === maxArchives) fs.rmSync(destination, { force: true });
    replaceWithRetry(source, destination);
  }
}

function readRecent(file, limit = 100, coverage = {}) {
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const rows = [];
    const maximum = Math.max(1, Math.min(500, Number(limit) || 100));
    coverage.parse_error_count = 0;
    coverage.inspected_line_count = 0;
    for (let index = lines.length - 1; index >= 0 && rows.length < maximum; index -= 1) {
      coverage.inspected_line_count += 1;
      try {
        const row = JSON.parse(lines[index]);
        if (!row || typeof row !== "object" || Array.isArray(row)) coverage.parse_error_count += 1;
        else rows.push(row);
      } catch { coverage.parse_error_count += 1; }
    }
    return rows;
  } catch (error) {
    coverage.read_error_code = code(error?.code, "log_read_failed");
    return [];
  }
}

function createDiagnosticLogger({ rootDir, appInfo = {}, clock = () => new Date(),
  maxBytes = MAX_BYTES, maxArchives = MAX_ARCHIVES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxArchives) || maxArchives < 1) {
    throw new TypeError("invalid_diagnostic_retention");
  }
  const logsDir = path.join(String(rootDir || ""), "logs");
  const logFile = path.join(logsDir, "diagnostics.jsonl");
  const internalLogFile = path.join(logsDir, "internal-diagnostics.jsonl");
  const internalEnabled = internalDiagnosticsEnabled(appInfo);
  const installFile = path.join(logsDir, "install-id");
  fs.mkdirSync(logsDir, { recursive: true });
  let installId = "";
  try {
    installId = fs.readFileSync(installFile, "utf8").trim();
  } catch {}
  if (!/^[a-f0-9-]{16,64}$/i.test(installId)) {
    installId = crypto.randomUUID();
    fs.writeFileSync(installFile, installId, "utf8");
  }
  const runId = crypto.randomUUID();
  const salt = digest(installId);
  let sequence = 0;
  let writesFailed = 0;
  let internalSequence = 0;
  let internalWritesFailed = 0;
  let internalLastWriteFailure = null;
  const monotonicStartedAt = performance.now();
  const internalApp = internalEnabled ? scrubInternalDetails(appInfo).value : null;
  let environmentSnapshot = {};
  const listeners = new Set();
  function publish(entry) {
    for (const listener of listeners) { try { listener(entry); } catch {} }
  }
  const lastFaultByModule = new Map();

  // This local stream is never published to observers or cloud telemetry. It
  // records before public filtering/deduplication, so repeated failures and
  // successful prerequisite stages remain available for causal diagnosis.
  function writeInternal(module, eventName, details = {}, options = {}, force = false) {
    if (!internalEnabled) return;
    const level = code(options?.level, "info");
    const wechatModule = /(?:wechat|active_touch|auto_reply|moments|contact_sync|task_passport|runtime_coordinator|^rpa$)/u.test(module);
    if (!force && !wechatModule && !ACTIONABLE_LEVELS.has(level) && options?.trace !== true) return;
    internalSequence += 1;
    try {
      const serialized = scrubInternalDetails({
        details,
        ...(options.internalContext ? { operation_context: options.internalContext.value,
          operation_context_truncation: options.internalContext.truncation } : {})
      });
      const entry = {
        v: 1, stream: "internal", ts: clock().toISOString(), run_id: runId,
        seq: internalSequence, elapsed_ms: Math.round(performance.now() - monotonicStartedAt),
        app: internalApp, level, module, event: eventName,
        trace_id: traceIdentifier(options.traceId),
        parent_trace_id: traceIdentifier(options.parentTraceId || details?.parent_trace_id || details?.parent_trace_code),
        phase: code(options.phase || details?.phase, ""),
        code: code(options.code || details?.blocked_reason || details?.code || details?.reason, ""),
        duration_ms: Number.isFinite(Number(options.durationMs)) ? Math.max(0, Math.round(Number(options.durationMs))) : undefined,
        ...serialized.value,
        ...(serialized.truncation ? { truncation: serialized.truncation, omitted_truncation_markers: serialized.omitted_truncation_markers } : {}),
        redacted_fields: serialized.redacted_fields,
        prior_write_failures: internalWritesFailed
      };
      for (const key of Object.keys(entry)) if (entry[key] === "" || entry[key] === undefined) delete entry[key];
      rotate(internalLogFile, maxBytes, maxArchives);
      fs.appendFileSync(internalLogFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch (error) {
      internalWritesFailed += 1;
      internalLastWriteFailure = { seq: internalSequence, code: code(error?.code, "internal_log_write_failed") };
    }
  }

  function recover(moduleName) {
    try {
      lastFaultByModule.delete(code(moduleName, "app"));
    } catch {}
  }

  function rememberFault(moduleName, signature) {
    lastFaultByModule.delete(moduleName);
    lastFaultByModule.set(moduleName, signature);
    if (lastFaultByModule.size > MAX_DEDUPE_MODULES) {
      lastFaultByModule.delete(lastFaultByModule.keys().next().value);
    }
  }

  function event(moduleName, eventName, details = {}, options = {}) {
    try {
      const requestedLevel = code(options?.level, "info");
      const level = requestedLevel === "warning" ? "warn" : requestedLevel;
      const module = code(moduleName, "app");
      const eventCode = code(eventName, "event");
      const traced = options?.trace === true;
      writeInternal(module, eventCode, details, { ...options, level });
      if (options?.cancelled === true && !traced) {
        recover(module);
        return null;
      }
      if (!ACTIONABLE_LEVELS.has(level) && !traced) {
        const recoveryRequested = (
          options?.recover === true
          || eventCode === "responsive"
          || eventCode.endsWith(".finished")
          || eventCode.endsWith(".recovered")
        );
        const previousFault = recoveryRequested ? lastFaultByModule.get(module) : "";
        if (recoveryRequested) recover(module);
        if (previousFault) {
          const [recoveredEvent = "", recoveredCode = ""] = previousFault.split("\u0000");
          const entry = {
            v: 1,
            ts: clock().toISOString(),
            run_id: runId,
            seq: sequence + 1,
            level: "info",
            module,
            event: eventCode,
            code: "recovered",
            phase: code(options?.phase || details?.phase, "recover"),
            details: boundedDetails({
              ...details,
              recovered_event: recoveredEvent,
              recovered_code: recoveredCode
            }, salt)
          };
          rotate(logFile, maxBytes, maxArchives);
          fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, "utf8");
          sequence += 1;
          publish(entry);
          return entry;
        }
        return null;
      }
      const errorCode = code(
        options?.code || details?.blocked_reason || details?.code || details?.reason,
        ACTIONABLE_LEVELS.has(level) ? "unknown_error" : ""
      );
      const dedupeKey = code(options?.dedupeKey, "");
      const faultSignature = `${eventCode}\u0000${errorCode}\u0000${level}\u0000${dedupeKey}`;
      if (!traced && lastFaultByModule.get(module) === faultSignature) return null;
      const duration = Number(options?.durationMs);
      const entry = {
        v: 1,
        ts: clock().toISOString(),
        run_id: runId,
        seq: sequence + 1,
        level,
        module,
        event: eventCode,
        trace_id: code(options?.traceId, ""),
        parent_trace_id: traceIdentifier(options?.parentTraceId || details?.parent_trace_id || details?.parent_trace_code),
        phase: code(options?.phase || details?.phase, ""),
        code: errorCode,
        duration_ms: Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : undefined,
        details: boundedDetails(details, salt)
      };
      for (const key of Object.keys(entry)) {
        if (entry[key] === "" || entry[key] === undefined) delete entry[key];
      }
      rotate(logFile, maxBytes, maxArchives);
      fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, "utf8");
      sequence += 1;
      if (ACTIONABLE_LEVELS.has(level)) rememberFault(module, faultSignature);
      else if (eventCode.endsWith(".finished") || options?.cancelled === true) recover(module);
      publish(entry);
      return entry;
    } catch {
      writesFailed += 1;
      return null;
    }
  }

  function begin(moduleName, eventName, details = {}, settings = {}) {
    const traceId = crypto.randomUUID();
    const startedAt = performance.now();
    const trace = settings.trace === true;
    const parentTraceId = traceIdentifier(settings.parentTraceId || details?.parent_trace_id || details?.parent_trace_code);
    const internalContext = internalEnabled ? scrubInternalDetails(details) : undefined;
    event(moduleName, `${eventName}.started`, details, { traceId, parentTraceId, phase: "start", trace });
    return {
      traceId,
      end(result = {}, options = {}) {
        try {
          const cancelled = options?.cancelled === true || result?.cancelled === true;
          const ok = options?.ok ?? result?.ok;
          return event(moduleName, `${eventName}.${cancelled ? "cancelled" : ok === false ? "failed" : "finished"}`, result, {
            traceId,
            parentTraceId,
            internalContext,
            trace: trace || options?.trace === true,
            phase: options?.phase || (cancelled ? "cancel" : "finish"),
            level: options?.level || (cancelled ? "info" : ok === false ? "error" : "info"),
            code: options?.code,
            cancelled,
            durationMs: performance.now() - startedAt
          });
        } catch {
          writesFailed += 1;
          return null;
        }
      },
      fail(error, details = {}) {
        try {
          return event(moduleName, `${eventName}.exception`, { ...details, error }, {
            traceId,
            parentTraceId,
            internalContext,
            trace,
            phase: "exception",
            level: "error",
            code: error?.code || "exception",
            durationMs: performance.now() - startedAt
          });
        } catch {
          writesFailed += 1;
          return null;
        }
      },
      cancel(details = {}) {
        return event(moduleName, `${eventName}.cancelled`, details, {
          traceId,
          parentTraceId,
          internalContext,
          trace,
          phase: "cancel",
          level: "info",
          cancelled: true,
          durationMs: performance.now() - startedAt
        });
      }
    };
  }

  function status() {
    const recentCoverage = {};
    const rows = readRecent(logFile, 200, recentCoverage);
    const errors = rows.filter((row) => row.level === "error" || row.level === "fatal");
    return {
      ok: true,
      data: {
        runId,
        logDirectory: logsDir,
        logFile,
        currentBytes: fs.existsSync(logFile) ? fs.statSync(logFile).size : 0,
        recentCount: rows.length,
        recentErrorCount: errors.length,
        writesFailed,
        recentCoverage,
        internal: { enabled: internalEnabled, sequence: internalSequence, writes_failed: internalWritesFailed,
          last_write_failure: internalLastWriteFailure, max_file_bytes: maxBytes, max_archives: maxArchives },
        environment: environmentSnapshot,
        latest: rows.slice(0, 20),
        latestErrors: errors.slice(0, 20)
      }
    };
  }

  function environment(extra = {}) {
    const snapshot = {
      app: appInfo,
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      os_version: os.version(),
      total_memory_mb: Math.round(os.totalmem() / 1024 / 1024),
      free_memory_mb: Math.round(os.freemem() / 1024 / 1024),
      cpu_count: os.cpus().length,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      process_pid: process.pid,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      ...extra
    };
    environmentSnapshot = boundedDetails(snapshot, salt);
    writeInternal("runtime", "environment", snapshot, { phase: "environment" }, true);
  }

  if (internalEnabled) environment();
  return { begin, environment, event, internalEnabled, logFile, logsDir, readRecent: (limit) => readRecent(logFile, limit), recover, runId, status, writeJsonAtomic,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}

function configureDiagnostics(options) {
  activeLogger = createDiagnosticLogger(options);
  return activeLogger;
}

function diagnostics() {
  return activeLogger || {
    begin: () => ({ traceId: "", end: () => undefined, fail: () => undefined }),
    environment: () => undefined,
    event: () => undefined,
    recover: () => undefined,
    status: () => ({ ok: false, error: "diagnostics_not_configured" })
  };
}

module.exports = {
  configureDiagnostics,
  createDiagnosticLogger,
  diagnostics,
  normalizeReceiptDiagnostics,
  readRecent,
  sanitizeError,
  sanitizeValue
};
