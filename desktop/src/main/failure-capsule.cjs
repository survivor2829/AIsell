// @ts-check
// Failure capsules: one self-contained record per failure, uploaded on its own,
// so nobody has to collect diagnostics from a customer's computer by hand.
// A capsule holds what the customer saw (code, message), the engine's own
// measurements and traceback, the steps that led there, the machine, and the
// failure screenshots of the same operation. The customer can turn upload off.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { cleanObservation } = require("../shared/wechat-action-proof.cjs");
const { blockingWindow } = require("../shared/wechat-foreground.cjs");
const { createWechatObserver } = require("./wechat-action-observer.cjs");
const { scrubInternalDetails } = require("../shared/internal-diagnostics.cjs");
const { classifyWechatFailureReason } = require("../shared/wechat-failure-policy.cjs");
const { collectFlight, collectPassports, collectReports, hasRecentFailureScreen, captureFailureScreen } = require("./flight-recorder.cjs");

const FAILURE_LEVELS = new Set(["error", "fatal"]);
// Not failures: the customer closed a dialog, or upload itself is offline.
const IGNORED_CODES = new Set(["CONTENT_DIALOG_CANCELLED", "cancelled", "cloud_stopped"]);
const IGNORED_MODULES = new Set(["maintenance", "feedback"]);
// Evidence a task writes just after its failure is logged (the touch search
// screenshot goes into the passport seconds later) is collected once more.
const LATE_ATTACH_MS = 15_000;
// A 400-contact touch run can skip dozens; 40 a day left the rest without evidence (2026-11-07).
const DAILY_LIMIT = 200;
// Rounds of screenshots a repeat may add to the day's capsule, per app version.
const LATE_ROUNDS = 3;
const KEEP_FILES = 100;
const KEEP_DAYS = 30;
const MAX_CAPSULE_BYTES = 240 * 1024;
const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
const SETTLE_MS = 3_000;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const WECHAT_MODULES = /wechat|active_touch|auto_reply|moments|contact_sync/;
// An environment cause (WeChat logged out, window closed by the customer) is
// handled by the app itself. It becomes a capsule only when it keeps
// happening on one computer, which suggests it is a bug after all.
const ENVIRONMENT_REPEAT_LIMIT = 5;
const ATTACHMENT_NAME = /^[a-z0-9][a-z0-9_.-]{0,140}\.(png|jpg|json)$/;
const PREFERRED_FAILURE_FRAME = /^\d{8}t\d{9}-\d+-\d{4,}-(?:cleanup\.[a-z_]+|failure\.(?:wx1-r049|wx2-r017|wx2-r019))\.(png|jpg)$/;
// A page's work logs under more than its own module: 清理无效好友 on the touch page logs as
// wechat_workflow and the WeChat steps as wechat_adapter. A 吐槽 from the touch page about it found
// nothing under active_touch and went without evidence (浩阳, 1.3.91, 2026-12-03).
const WECHAT_SHARED = ["wechat_adapter", "wechat_workflow", "line_ocr", "touch_cleanup"];
const RELATED_MODULES = Object.freeze({
  active_touch: WECHAT_SHARED,
  touch_cleanup: ["wechat_workflow", "active_touch", "wechat_adapter", "line_ocr"],
  auto_reply: WECHAT_SHARED,
  moments: WECHAT_SHARED,
  contact_sync: ["wechat_adapter", "line_ocr"],
  wechat_workflow: ["active_touch", "touch_cleanup", "moments", "wechat_adapter", "line_ocr"],
  operations: ["geo_publish", "social_acquisition", "map_acquisition"],
  "business-geo": ["geo_publish"],
  "business-keyword": ["social_acquisition"],
  "business-map": ["map_acquisition"],
  geo_publish: ["social_accounts"],
  social_acquisition: ["social_accounts"],
  map_acquisition: ["map_acquisition"],
  social_accounts: ["social_publish", "social_nurture", "social_acquisition", "geo_publish"],
  social_publish: ["social_accounts", "content_engine"],
  social_nurture: ["social_accounts", "social_publish"],
  content_engine: ["product_video", "digital_human"],
  product_video: ["content_engine"],
  digital_human: ["content_engine"],
  product_detail: ["product_detail", "product_detail_download"],
  phone_matrix: ["phone_matrix"]
});

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }
function text(value, limit) { return typeof value === "string" ? value.slice(0, limit) : ""; }
function preferredFailureFrame(capsule) {
  const occurrence = capsule.latest || capsule;
  const frame = occurrence.details?.frame_code;
  if (typeof frame !== "string" || !PREFERRED_FAILURE_FRAME.test(frame)) return "";
  if (capsule.module === "wechat_workflow" && /^contact_cleanup\.(?:person_failed|retry)$/.test(occurrence.event) && frame.includes("-cleanup.")) return frame;
  if (capsule.module === "active_touch" && occurrence.event === "wechat_window_paused"
    && capsule.code === "touch_paused_wechat_send_point_obscured" && frame.includes("-failure.")) return frame;
  return "";
}

// Usernames appear in every Windows path. Replace the profile directory in
// both raw and JSON-escaped form before anything leaves the computer.
function withoutProfilePath(json, home = os.homedir()) {
  if (!home) return json;
  let result = json;
  for (const variant of new Set([home, home.replace(/\\/g, "/")])) {
    const escaped = JSON.stringify(variant).slice(1, -1);
    result = result.split(escaped).join("~");
    result = result.split(escaped.toLowerCase()).join("~");
  }
  return result;
}

function readJsonLines(file, start, limitBytes = 512 * 1024) {
  const stat = fs.statSync(file);
  const from = stat.size < start ? 0 : start;
  const length = Math.min(stat.size - from, limitBytes);
  if (length <= 0) return { lines: [], end: stat.size };
  const handle = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, from);
    const raw = buffer.toString("utf8");
    const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
    const lines = complete.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    return { lines, end: from + Buffer.byteLength(complete) };
  } finally { fs.closeSync(handle); }
}

function tailText(file, chars) {
  try {
    const stat = fs.statSync(file);
    const length = Math.min(stat.size, chars * 4);
    const handle = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(handle, buffer, 0, length, stat.size - length);
      return { text: buffer.toString("utf8").slice(-chars), modified: stat.mtimeMs };
    } finally { fs.closeSync(handle); }
  } catch { return null; }
}

function createFailureCapsules({ rootDir, logger, engineLogsDir = "", serviceLogsDirs = {}, network = null, identity = () => null,
  isEnabled = () => false, environment = () => ({}), clock = Date.now, settleMs = SETTLE_MS, home = os.homedir(),
  captureScreen = captureFailureScreen, lateAttachMs = LATE_ATTACH_MS, observerOptions = {} }) {
  const dir = path.join(rootDir, "failure-capsules");
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, "state.json");
  const saved = readJson(stateFile, {});
  const state = {
    offsets: saved.offsets && typeof saved.offsets === "object" ? saved.offsets : {},
    outbox: Array.isArray(saved.outbox) ? saved.outbox.filter(value => typeof value === "string") : [],
    recent: Array.isArray(saved.recent) ? saved.recent.filter(item => item && typeof item.key === "string") : [],
    daily: saved.daily && typeof saved.daily === "object" ? saved.daily : { day: "", count: 0 },
    environment: saved.environment && typeof saved.environment === "object" ? saved.environment : { day: "", counts: {} }
  };
  // Each local service keeps a journal of failures the desktop would otherwise never see.
  const productDetailLogsDir = /** @type {Record<string, any>} */ (serviceLogsDirs).product_detail;
  const journals = [["content_engine", engineLogsDir], ["product_detail", productDetailLogsDir]]
    .filter(([, logsDir]) => logsDir).map(([module, logsDir]) => ({ module, file: path.join(logsDir, "failures.jsonl") }));
  let observer;
  let timers = new Set(), stopped = false, uploading = null, uploadAgain = false, retryAt = 0, attempts = 0, unsubscribe, pollTimer, uploadTimer;
  const save = () => { try { writeJsonAtomic(stateFile, state); } catch { /* Next save retries. */ } };
  const capsuleFile = capsuleId => path.join(dir, `${capsuleId}.json`);

  function breadcrumbs(at, traceId) {
    const rows = logger?.readRecent?.(400) || [];
    const from = at - 15 * 60_000;
    return rows.filter(row => {
      const ts = Date.parse(row.ts);
      if (!Number.isFinite(ts) || ts > at + 60_000) return false;
      return (traceId && (row.trace_id === traceId || row.parent_trace_id === traceId)) || ts >= from;
    }).slice(-60);
  }
  function internalTrail(traceId) {
    if (!traceId || !logger?.logsDir) return [];
    const file = path.join(logger.logsDir, "internal-diagnostics.jsonl");
    try {
      const { lines } = readJsonLines(file, Math.max(0, fs.statSync(file).size - 1024 * 1024), 1024 * 1024);
      return lines.filter(row => row.trace_id === traceId || row.parent_trace_id === traceId).slice(-30);
    } catch { return []; }
  }
  function evidence(at, traceId) {
    const folder = path.join(rootDir, "failure-evidence");
    try {
      return fs.readdirSync(folder).filter(name => /^[a-f0-9]{32}\.json$/.test(name)).map(name => {
        const entry = readJson(path.join(folder, name), null);
        const ts = Date.parse(entry?.ts);
        const related = traceId ? entry?.trace_id === traceId : Math.abs(ts - at) < 2 * 60_000;
        if (!entry || !related || entry.details?.evidence_id !== name.slice(0, 32)) return null;
        // Outside the internal profile the worker paints the whole image grey:
        // uploading it would only look like evidence.
        const redacted = entry.details?.redaction_mode === "full_content";
        // Short lines the platform showed on screen (e.g. a limit notice), only where the page itself may be seen.
        const notes = !redacted && Array.isArray(entry.details?.notes) ? entry.details.notes.filter(note => typeof note === "string").slice(0, 3).map(note => note.slice(0, 40)) : [];
        return { id: name.slice(0, 32), ts: entry.ts, code: entry.code, captureStatus: entry.details?.capture_status || "", redacted,
          hasImage: !redacted && fs.existsSync(path.join(folder, `${name.slice(0, 32)}.png`)), ...(notes.length ? { notes } : {}) };
      }).filter(Boolean).slice(0, 6);
    } catch { return []; }
  }
  // The local service's own output near the failure, for modules that run one.
  function serviceStderr(module, at) {
    const logsDir = { content_engine: engineLogsDir, ...serviceLogsDirs }[module];
    if (!logsDir) return "";
    const tail = tailText(path.join(logsDir, "stderr.log"), 4000);
    return tail && Math.abs(tail.modified - at) < 30 * 60_000 ? tail.text : "";
  }

  function allowedToday() {
    const day = new Date(clock()).toISOString().slice(0, 10);
    if (state.daily.day !== day) state.daily = { day, count: 0 };
    return state.daily.count < DAILY_LIMIT;
  }

  // The failure and its evidence lists are kept whole; the trails (breadcrumbs, internal)
  // take the room that is left, newest first. One size budget over the whole capsule
  // dropped every field after the trails once they filled it: touch capsules from a
  // customer computer (1.2.54, 2026-11-05) arrived without evidence, environment,
  // flight or attachments, so not one screenshot was uploaded.
  function publicCapsule(capsule) {
    const scrub = (value, maxBytes) => JSON.parse(withoutProfilePath(JSON.stringify(scrubInternalDetails(value, { maxBytes }).value), home));
    const { breadcrumbs, internal, ...core } = capsule;
    const kept = scrub(core, MAX_CAPSULE_BYTES);
    const room = Math.max(1024, MAX_CAPSULE_BYTES - Buffer.byteLength(JSON.stringify(kept)) - 256);
    let value = kept;
    for (const keep of [60, 20, 5, 0]) {
      const trails = scrub({ breadcrumbs: (breadcrumbs || []).slice(-keep || Infinity), internal: (internal || []).slice(-keep || Infinity) }, room);
      if (!keep) trails.breadcrumbs = trails.internal = [];
      value = { ...kept, breadcrumbs: trails.breadcrumbs || [], internal: trails.internal || [],
        ...((breadcrumbs || []).length > keep || (internal || []).length > keep ? { truncated: true } : {}) };
      if (Buffer.byteLength(JSON.stringify(trails)) < room - 64) break;
    }
    return value;
  }
  function write(capsule) {
    writeJsonAtomic(capsuleFile(capsule.id), publicCapsule(capsule));
  }

  function environmentCause(failure, at) {
    if (!WECHAT_MODULES.test(failure.module || "") || classifyWechatFailureReason(failure.code).classification !== "environment") return null;
    const day = new Date(at).toISOString().slice(0, 10);
    if (state.environment.day !== day) state.environment = { day, counts: {} };
    const count = (state.environment.counts[failure.code] || 0) + 1;
    state.environment.counts[failure.code] = count;
    save();
    return count === ENVIRONMENT_REPEAT_LIMIT ? "repeated" : "counted";
  }

  // The flight record and passports are copied now: the worker files expire
  // after two hours, and an offline computer may upload days later.
  function attach(capsule, at) {
    const folder = path.join(dir, capsule.id);
    const flight = collectFlight(rootDir, { at, preferredImages: [capsule.details?.frame_code, capsule.latest?.details?.frame_code] });
    const files = [...flight.files, ...collectPassports(rootDir, { at }), ...collectReports(rootDir, { at, module: capsule.module })];
    capsule.flight = flight.steps.map(step => ({ ts: step.ts, step: step.step, image: step.image || "", lossless: step.lossless === true,
      ...(step.imageOmitted ? { imageOmitted: step.imageOmitted } : {}) }));
    capsule.attachments = [];
    if (!flight.steps.length && !files.length) return;
    fs.mkdirSync(folder, { recursive: true });
    if (flight.steps.length) {
      fs.writeFileSync(path.join(folder, "flight.json"), withoutProfilePath(JSON.stringify(scrubInternalDetails(flight.steps, { maxBytes: MAX_ATTACHMENT_BYTES }).value), home));
      capsule.attachments.push("flight.json");
    }
    for (const item of files) {
      const name = item.name.toLowerCase();
      try {
        if (!ATTACHMENT_NAME.test(name) || fs.statSync(item.file).size > MAX_ATTACHMENT_BYTES) continue;
        if (name.endsWith(".json")) fs.writeFileSync(path.join(folder, name), publicAttachmentJson(fs.readFileSync(item.file, "utf8")));
        else fs.copyFileSync(item.file, path.join(folder, name));
        capsule.attachments.push(name);
      } catch { /* A file the worker pruned meanwhile is simply absent. */ }
    }
  }

  function publicAttachmentJson(bytes) {
    const value = JSON.parse(bytes);
    return withoutProfilePath(JSON.stringify(scrubInternalDetails(value, { maxBytes: MAX_ATTACHMENT_BYTES }).value), home);
  }

  function attachLatestFailureFrame(capsule, at, frame) {
    if (capsule.attachments?.includes(frame)) return;
    const { files, steps } = collectFlight(rootDir, { at, windowMs: 0, maxSteps: 1, preferredImages: [frame] });
    const image = files.find(item => item.name.toLowerCase() === frame);
    if (!image || fs.statSync(image.file).size > MAX_ATTACHMENT_BYTES) return;
    const folder = path.join(dir, capsule.id);
    const slot = path.join(folder, "latest-cleanup-frame");
    fs.mkdirSync(slot, { recursive: true });
    fs.copyFileSync(image.file, path.join(slot, frame));
    const earlier = fs.readdirSync(slot).filter(name => name !== frame && PREFERRED_FAILURE_FRAME.test(name));
    const flightFile = path.join(folder, "flight.json");
    const latest = steps[0];
    const saved = readJson(flightFile, []);
    const trail = Array.isArray(saved) ? saved.filter(step => step?.image?.toLowerCase() !== frame) : [];
    fs.writeFileSync(flightFile, publicAttachmentJson(JSON.stringify([...trail.slice(-29), latest])));
    const prior = (capsule.flight || []).filter(step => !earlier.includes(step.image?.toLowerCase()));
    capsule.flight = [...prior.slice(-29), { ts: latest.ts, step: latest.step, image: latest.image, lossless: latest.lossless === true }];
    capsule.attachments = [...new Set([frame, "flight.json", ...(capsule.attachments || []).filter(name => !earlier.includes(name))])];
    return earlier.map(name => path.join(slot, name));
  }

  // One capsule per module and code within ten minutes; repeats only count.
  // Observer reports use the normal outbox/consent policy. No screenshots, log
  // tails, customer content or task identifiers may be attached here.
  function recordObservation({ run, id, trace, code, at, proof }) {
    const observation = cleanObservation(proof);
    if (stopped || !observation) return;
    const { operation, kind, stage } = observation;
    const module = operation === "pause" ? "wechat_workflow" : ["reply", "handoff"].includes(kind) ? "auto_reply"
      : ["interact", "publish", "like", "comment"].includes(kind) ? "moments" : "active_touch";
    const point = observation.deadline?.stage || stage;
    const scenario = operation + "." + kind;
    // A timeout can be enriched later with the search mode and input phase.
    // It must still update the same occurrence.
    const detail = code === "operation_timeout" ? [] : [observation.input_phase || "", observation.search_mode || ""];
    const key = ["observer", run, scenario, code, point, ...detail].join(":");
    const stamp = new Date(at).toISOString();
    const day = stamp.slice(0, 10);
    state.recent = state.recent.filter(item => new Date(item.at).toISOString().slice(0, 10) === day);
    const prior = state.recent.find(item => item.key === key);
    const saved = prior && readJson(capsuleFile(prior.id), null);
    const details = { observation, scenario, run, seq: id };
    if (saved) {
      // Timeout and eventual completion describe the same execution, even if a
      // different segment of this contact shared its parent trace.
      if (saved.details?.seq === id) saved.details = details;
      else {
        if (saved.latest?.details?.seq !== id && !observation.late_return) saved.occurrences++;
        saved.latest = { at: stamp, traceId: trace, details, appVersion: saved.environment.version };
      }
      saved.lastSeenAt = stamp;
      write(saved);
      if (!state.outbox.includes(saved.id)) state.outbox.push(saved.id);
      save(); void flush();
      return;
    }
    if (!allowedToday()) return;
    const env = environment() || {};
    const version = value => /^\d{1,5}(?:\.\d{1,6}){1,3}$/u.test(value) ? String(value) : "";
    const displays = (Array.isArray(env.displays) ? env.displays : []).slice(0, 4)
      .map(({ width, height, scale }) => ({ width, height, scale }))
      .filter(d => [d.width, d.height, d.scale].every(n => Number.isFinite(n) && n > 0 && n < 65536));
    enqueueNew({ schema: 1, id: crypto.randomUUID(), createdAt: stamp, lastSeenAt: stamp, occurrences: 1,
      source: "observer", module, event: "wechat.operation", code, level: "warn", phase: point, taskId: "",
      traceId: trace, environment: { version: version(env.version), os: version(env.os), displays },
      details, attachments: [], evidence: [] }, key, at);
  }

  function enqueueNew(capsule, key, at) {
    try { write(capsule); } catch { return null; }
    state.daily.count += 1;
    state.recent.push({ key, id: capsule.id, at, module: capsule.module, taskId: capsule.taskId });
    state.outbox.push(capsule.id);
    prune(); save();
    void flush();
    return capsule.id;
  }

  function record(failure) {
    if (stopped || !failure?.code || IGNORED_CODES.has(failure.code) || IGNORED_MODULES.has(failure.module)) return null;
    const at = Number.isFinite(failure.at) ? failure.at : clock();
    const environmental = environmentCause(failure, at);
    if (environmental === "counted") return null;
    const cleanupKind = failure.module === "wechat_workflow" && /^contact_cleanup\.(?:person_failed|retry)$/.test(failure.event)
      && ["symbol", "long"].includes(failure.details?.confirm_kind) ? failure.details.confirm_kind : "";
    const key = cleanupKind ? `${failure.module}:${failure.code}:${cleanupKind}:${failure.details.stage}` : `${failure.module}:${failure.code}`;
    // One capsule per module and code per day; repeats only count. With a 10-minute
    // window, one skipped-contact code repeating through a long touch task used up
    // the 40 daily capsules, and a later product-detail failure left no capsule
    // at all (customer computer, 2026-11-04).
    const day = new Date(at).toISOString().slice(0, 10);
    state.recent = state.recent.filter(item => new Date(item.at).toISOString().slice(0, 10) === day);
    const prior = state.recent.find(item => item.key === key);
    if (prior) {
      const capsule = readJson(capsuleFile(prior.id), null);
      if (capsule) {
        capsule.occurrences = (capsule.occurrences || 1) + 1;
        capsule.lastSeenAt = new Date(at).toISOString();
        // A task_terminal log line and the engine's journal record describe the
        // same failure; whichever arrives second fills in what the first lacked.
        for (const field of ["message", "traceback", "where", "taskId", "traceId", "phase"]) if (!capsule[field] && failure[field]) capsule[field] = failure[field];
        if (failure.details && Object.keys(failure.details).length && !Object.keys(capsule.details || {}).length) capsule.details = failure.details;
        if (failure.context && !Object.keys(capsule.context || {}).length) capsule.context = failure.context;
        // The first occurrence of the day keeps its place; the latest one is kept beside it.
        // Field 2026-11-05: an afternoon failure on 1.2.55 merged into the morning's 1.2.54
        // capsule and the server saw only the morning's details and trail.
        capsule.latest = { at: new Date(at).toISOString(), traceId: failure.traceId || "", event: failure.event || "",
          appVersion: (() => { try { return String(identity?.()?.version || ""); } catch { return ""; } })(),
          message: text(failure.message, 2000), details: failure.details || {}, internal: internalTrail(failure.traceId).slice(-10),
          // A service that keeps exiting after an update writes a new tail each time; the
          // morning's tail alone hid why it still failed on the newer version (2026-11-07).
          engineStderr: serviceStderr(failure.module, at) };
        try { write(capsule); } catch {}
        // Re-send so the server sees the new count; it skips screenshots it already has.
        if (!state.outbox.includes(prior.id)) state.outbox.push(prior.id);
        // A capsule kept for the whole day may have opened with no evidence (e.g.
        // on an older version); take this occurrence's screenshots and passports.
        // A new app version takes its own screenshots and passports once: a capsule opened on
        // 1.3.27 in the morning showed nothing of 70 later failures on 1.3.34 (2026-11-17).
        const version = capsule.latest.appVersion;
        const evidenced = Array.isArray(capsule.evidencedVersions) ? capsule.evidencedVersions : [capsule.environment?.version || version];
        // Up to LATE_ROUNDS rounds per version: one round showed 5 people of 145 skipped the same way (浩阳 1.3.96,
        // 2026-12-03), too few to tell one cause from several. The server keeps at most 60 files per capsule.
        const rounds = Number(capsule.evidenceRounds?.[version]) || (evidenced.includes(version) ? 1 : 0);
        const fresh = version && rounds < LATE_ROUNDS;
        if (fresh) {
          if (!evidenced.includes(version)) capsule.evidencedVersions = [...evidenced, version].slice(-5);
          capsule.evidenceRounds = { [version]: rounds + 1 };
        }
        const pendingFrame = preferredFailureFrame(capsule);
        const fullRound = fresh || !(capsule.attachments || []).length && !(capsule.evidence || []).length;
        if (fullRound || pendingFrame && !capsule.attachments?.includes(pendingFrame)) {
          try { write(capsule); } catch {}
          lateAttach(prior.id, at, failure.traceId || "", !fullRound);
        }
      }
      save();
      void flush();
      return prior.id;
    }
    if (!allowedToday()) return null;
    const capsule = {
      schema: 1, id: crypto.randomUUID(), createdAt: new Date(at).toISOString(), lastSeenAt: new Date(at).toISOString(), occurrences: 1,
      source: failure.source, module: failure.module, event: failure.event || "", code: failure.code, level: failure.level || "error",
      phase: failure.phase || "", taskId: taskIdText(failure.taskId), traceId: failure.traceId || "",
      message: text(failure.message, 2000), where: text(failure.where, 120), traceback: text(failure.traceback, 12000),
      details: failure.details || {}, context: failure.context || {},
      breadcrumbs: breadcrumbs(at, failure.traceId), internal: internalTrail(failure.traceId),
      engineStderr: serviceStderr(failure.module, at),
      evidence: evidence(at, failure.traceId), environment: (() => { try { return environment() || {}; } catch { return {}; } })(),
      ...(environmental === "repeated" ? { suspected: "environment_repeated" } : {}),
      evidencedVersions: [(() => { try { return String(identity?.()?.version || ""); } catch { return ""; } })()],
      attachments: /** @type {string[]} */ ([])
    };
    try { attach(capsule, at); } catch { capsule.attachments = capsule.attachments || []; }
    const id = enqueueNew(capsule, key, at);
    if (id) lateAttach(id, at, capsule.traceId);
    return id;
  }

  // 2026-11-03 field capsules for skipped touch contacts had no attachments at
  // all: the capsule was built the moment the failure was logged, before the
  // touch task stored its search screenshot. Collect again shortly after, and
  // send again if anything new appeared (uploads skip what the server has).
  function lateAttach(id, at, traceId, latestOnly = false) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (stopped) return;
      try {
        const capsule = readJson(capsuleFile(id), null);
        if (!capsule) return;
        const before = JSON.stringify([capsule.attachments || [], (capsule.evidence || []).map(item => item.id)]);
        const latest = preferredFailureFrame(capsule) && capsule.latest;
        const evidenceAt = Date.parse(latest?.at) || at;
        let obsolete = [];
        if (latestOnly) {
          const frame = preferredFailureFrame(capsule);
          if (frame) obsolete = attachLatestFailureFrame(capsule, evidenceAt, frame) || [];
        } else {
          capsule.evidence = evidence(evidenceAt, latest?.traceId || traceId);
          attach(capsule, evidenceAt);
        }
        if (JSON.stringify([capsule.attachments || [], (capsule.evidence || []).map(item => item.id)]) === before) return;
        write(capsule);
        for (const file of obsolete) {
          try { fs.unlinkSync(file); } catch { /* The next supplemental capture can remove it. */ }
        }
        if (!state.outbox.includes(id)) state.outbox.push(id);
        save();
        void flush();
      } catch { /* The capsule already went out with what existed. */ }
    }, lateAttachMs);
    timer.unref?.();
    timers.add(timer);
  }

  function fromLog(entry) {
    if (!FAILURE_LEVELS.has(entry?.level)) return;
    if (entry.code === "wechat_foreground_obstructed" || blockingWindow(entry.details)) return;
    // main.cjs records crashes directly, with the stack the log cannot keep.
    if (entry.module === "app" && ["uncaught_exception", "unhandled_rejection"].includes(entry.event)) return;
    const timer = setTimeout(async () => {
      timers.delete(timer);
      // The engine writes its journal before replying, so read it first and let
      // the richer journal record open the capsule.
      if (journals.some(journal => journal.module === entry.module)) pollJournal();
      if (WECHAT_MODULES.test(entry.module || "") && !hasRecentFailureScreen(rootDir, clock())
        && classifyWechatFailureReason(entry.code).classification !== "environment") {
        try { await captureScreen(entry.code); } catch { /* The capsule goes out with what exists. */ }
      }
      if (stopped) return;
      record({ source: "log", module: entry.module, event: entry.event, code: entry.code, level: entry.level, phase: entry.phase,
        traceId: entry.trace_id || "", taskId: entry.details?.task_id || "", details: entry.details || {}, at: Date.parse(entry.ts) });
    }, settleMs);
    timer.unref?.();
    timers.add(timer);
  }

  function pollJournal() {
    if (stopped) return;
    for (const { module, file } of journals) {
      try {
        const size = fs.statSync(file).size;
        const known = state.offsets[file];
        // First sight of a journal: only the last day matters, not its whole history.
        // A rotated journal is shorter than the saved offset: read its recent tail again.
        const start = Number.isSafeInteger(known) && known <= size ? known : Math.max(0, size - 64 * 1024);
        const { lines, end } = readJsonLines(file, start);
        state.offsets[file] = end;
        save();
        for (const row of lines) {
          const at = Date.parse(row.ts);
          if (!Number.isFinite(at) || clock() - at > 86400000) continue;
          record({ source: "engine", module, event: row.where || "", code: String(row.code || "internal_error"),
            message: row.message, where: row.where, traceback: row.traceback, details: row.details, context: row.context,
            taskId: row.task_id || "", at });
        }
      } catch (error) { if (error?.code !== "ENOENT") { /* Journal unreadable this time; the offset stays. */ } }
    }
  }

  function prune() {
    const cutoff = clock() - KEEP_DAYS * 86400000;
    let files = [];
    try { files = fs.readdirSync(dir).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)); } catch { return; }
    const dated = files.map(name => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const [index, item] of dated.entries()) {
      if (index >= KEEP_FILES || item.at < cutoff) {
        fs.rmSync(path.join(dir, item.name), { force: true });
        fs.rmSync(path.join(dir, item.name.replace(/\.json$/, "")), { recursive: true, force: true });
        state.outbox = state.outbox.filter(value => `${value}.json` !== item.name);
      }
    }
  }

  async function uploadOne(capsuleId, client, capsule) {
    if (!capsule) return;
    capsule.taskId = taskIdText(capsule.taskId); // Capsules queued before the fix.
    const result = await network.request("/v1/capsules", { body: { client, capsule: publicCapsule(capsule) } });
    if (result?.id !== capsuleId) throw Object.assign(new Error("capsule_ack_invalid"), { code: "capsule_ack_invalid" });
    for (const item of capsule.evidence || []) {
      if (!item.hasImage || (result.evidence || []).includes(item.id)) continue;
      const file = path.join(rootDir, "failure-evidence", `${item.id}.png`);
      let image;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) continue;
        image = fs.readFileSync(file);
        if (!image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) continue;
      } catch { continue; }
      try { await network.request("/v1/capsules/evidence", { body: { client, capsuleId, evidenceId: item.id, png: image.toString("base64") } }); }
      catch (error) { if (!refused(error)) throw error; }
    }
    const latestFrame = preferredFailureFrame(capsule);
    const attachments = capsule.attachments || [];
    const ordered = latestFrame && attachments.includes(latestFrame) ? new Set([latestFrame, ...attachments]) : attachments;
    for (const name of ordered) {
      // Other names are unique, so one the server holds is skipped. flight.json is rewritten when a repeat of the day
      // brings its steps (with the notes of what each step read): skipped by name, the morning's copy stood for every
      // later failure (浩阳 1.3.96, 2026-12-03: the cleanup's notes never arrived). It is sent again when it changed.
      const flight = name === "flight.json";
      if (!flight && (result.attachments || []).includes(name)) continue;
      let data;
      try {
        const folder = path.join(dir, capsuleId);
        const regular = path.join(folder, name);
        const file = name === latestFrame && !fs.existsSync(regular) ? path.join(folder, "latest-cleanup-frame", name) : regular;
        data = fs.readFileSync(file);
        if (name.endsWith(".json")) data = Buffer.from(publicAttachmentJson(data));
      } catch { continue; }
      const sentMark = path.join(dir, capsuleId, ".flight-sent");
      const digest = flight ? crypto.createHash("sha256").update(data).digest("hex") : "";
      if (flight && (result.attachments || []).includes(name)) {
        let sent = "";
        try { sent = fs.readFileSync(sentMark, "utf8"); } catch { /* never sent from here */ }
        if (sent === digest) continue;
      }
      try {
        await network.request("/v1/capsules/attachments", { body: { client, capsuleId, name, data: data.toString("base64") } });
        if (flight) { try { fs.writeFileSync(sentMark, digest); } catch { /* sent again next time */ } }
      }
      catch (error) { if (!refused(error)) throw error; }
    }
  }

  // Callers share one upload pass. A call during a pass asks for one more
  // pass, so a capsule recorded or enabled meanwhile is not left for the timer.
  function flush() {
    if (uploading) { uploadAgain = true; return uploading; }
    uploading = (async () => {
      do { uploadAgain = false; await upload(); } while (uploadAgain && !stopped);
    })().finally(() => { uploading = null; });
    return uploading;
  }
  // The server accepts only a short text task id. A redacted log field turned it
  // into {present,length,sha256_16}; the server refused that capsule (400) and,
  // being first in the queue, it blocked every later capsule on that computer
  // (development machine since 2026-10-30; customer computers on 11-04).
  function taskIdText(value) {
    return typeof value === "string" && value.length <= 120 ? value : "";
  }
  // A 4xx other than 429 is a refusal that resending cannot change.
  const refused = (error) => /^cloud_http_4\d\d$/u.test(String(error?.code || error?.message || ""))
    && !/_429$/u.test(String(error?.code || error?.message || ""));

  async function upload() {
    if (!network || stopped || clock() < retryAt || !state.outbox.length || !isEnabled()) return;
    const client = identity();
    if (!client) return;
    try {
      while (state.outbox.length && !stopped && isEnabled()) {
        const next = state.outbox[0];
        const capsule = readJson(capsuleFile(next), null);
        const before = JSON.stringify(capsule);
        try {
          await uploadOne(next, client, capsule);
        } catch (error) {
          if (!refused(error)) throw error;
          // Never let one refused capsule hold back the rest of the queue.
          state.refused = [...(state.refused || []), { id: next, code: String(error.code || error.message || "").slice(0, 40), at: clock() }].slice(-50);
        }
        const changed = before !== JSON.stringify(readJson(capsuleFile(next), null));
        state.outbox = state.outbox.filter(value => value !== next);
        if (changed) state.outbox.push(next);
        save();
      }
      attempts = 0; retryAt = 0;
    } catch {
      retryAt = clock() + Math.min(30 * 60_000, 15_000 * 2 ** Math.min(attempts++, 7));
    }
  }

  // Feedback carries the capsules of the task, or the module, it is about.
  function related({ module = "", taskId = "", withinMs = 86400000 } = {}) {
    const nowMs = clock();
    const since = nowMs - withinMs;
    const known = fs.readdirSync(dir).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(name => readJson(path.join(dir, name), null))
      .filter(capsule => capsule && Date.parse(capsule.lastSeenAt) >= since).sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    const byTask = taskId ? known.filter(capsule => capsule.taskId === taskId || Object.values(capsule.context || {}).includes(taskId)) : [];
    const recentKnown = !module && !taskId ? known.filter(capsule => Date.parse(capsule.lastSeenAt) >= nowMs - 2 * 3600_000) : [];
    const byModule = module ? known.filter(capsule => capsule.module === module)
      : (recentKnown.length ? recentKnown : known);
    // Then the modules the page's work also logs under, newest first.
    const family = new Set((Object.hasOwn(RELATED_MODULES, module) ? RELATED_MODULES[module] : []) || []);
    const byFamily = known.filter(capsule => family.has(capsule.module));
    return [...new Set([...byTask, ...byModule, ...byFamily].map(capsule => capsule.id))].slice(0, 5);
  }

  function start() {
    if (stopped || unsubscribe || observer) return;
    if (logger) observer = createWechatObserver({ ...observerOptions, rootDir, logger, onIssue: recordObservation });
    unsubscribe = logger?.subscribe?.(entry => { try { fromLog(entry); } catch {} });
    pollJournal(); void flush();
    pollTimer = setInterval(pollJournal, 60_000); pollTimer.unref?.();
    uploadTimer = setInterval(() => void flush(), 60_000); uploadTimer.unref?.();
  }
  function stop() {
    stopped = true; observer?.close(); unsubscribe?.(); clearInterval(pollTimer); clearInterval(uploadTimer);
    for (const timer of timers) clearTimeout(timer);
    timers = new Set();
  }
  function status() { return { queued: state.outbox.length, today: state.daily.count }; }
  return { start, stop, record, pollJournal, flush, related, status, directory: dir };
}

module.exports = { createFailureCapsules, withoutProfilePath, RELATED_MODULES };
