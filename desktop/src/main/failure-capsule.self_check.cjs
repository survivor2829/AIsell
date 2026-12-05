const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createDiagnosticLogger } = require("./diagnostics.cjs");
const { createFailureCapsules, withoutProfilePath } = require("./failure-capsule.cjs");

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("fixture")]);
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

function fixture(name, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `capsule-${name}-`));
  const engineLogsDir = path.join(root, "content-engine", "logs");
  fs.mkdirSync(engineLogsDir, { recursive: true });
  const logger = createDiagnosticLogger({ rootDir: root });
  const posts = [];
  let failing = false, enabled = true;
  const network = { async request(route, { body }) {
    if (failing) throw Object.assign(new Error("offline"), { code: "cloud_network_failed" });
    posts.push({ route, body });
    return route === "/v1/capsules" ? { id: body.capsule.id, evidence: [], ...(options.serverAttachments ? { attachments: options.serverAttachments() } : {}) } : { ok: true };
  } };
  const screens = [];
  const capsules = createFailureCapsules({ rootDir: root, logger, engineLogsDir, network, settleMs: 5,
    captureScreen: async reason => { screens.push(reason); },
    identity: () => ({ schema: 1, installId: "11111111-2222-4333-8444-555555555555", version: "1.2.22" }),
    isEnabled: () => enabled, environment: () => ({ displays: [{ width: 1920, height: 1080, scale: 1.25 }] }), home: root, ...options });
  const files = () => fs.readdirSync(capsules.directory).filter(file => /^[a-f0-9-]{36}\.json$/.test(file))
    .map(file => JSON.parse(fs.readFileSync(path.join(capsules.directory, file), "utf8")));
  return { root, engineLogsDir, logger, capsules, posts, files, screens,
    setFailing: value => { failing = value; }, setEnabled: value => { enabled = value; } };
}

function journal(engineLogsDir, entry) {
  fs.appendFileSync(path.join(engineLogsDir, "failures.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

async function logFailureBecomesOneCapsuleWithItsSteps() {
  const t = fixture("log");
  t.capsules.start();
  const trace = t.logger.begin("active_touch", "moments.interact", {}, { trace: true });
  t.logger.event("active_touch", "moments.post_scan", { scan_mode: "visual" }, { level: "info", traceId: trace.traceId, trace: true });
  t.logger.event("active_touch", "moments.failed", { reason: "moments_post_not_found" }, { level: "error", code: "moments_post_not_found", traceId: trace.traceId });
  t.logger.event("active_touch", "moments.failed", { reason: "moments_post_not_found" }, { level: "error", code: "moments_post_not_found", traceId: trace.traceId, dedupeKey: "second" });
  t.logger.event("active_touch", "moments.progress", {}, { level: "info" });
  await new Promise(resolve => setTimeout(resolve, 60));
  const [capsule, ...extra] = t.files();
  assert.equal(extra.length, 0, "a repeat within ten minutes only counts; it is not a second upload");
  assert.equal(capsule.code, "moments_post_not_found");
  assert.equal(capsule.occurrences, 2);
  assert.equal(capsule.traceId, trace.traceId);
  assert.ok(capsule.breadcrumbs.some(row => row.event === "moments.post_scan"), "the steps of the same operation travel with the failure");
  assert.equal(capsule.environment.displays[0].scale, 1.25);
  assert.deepEqual(t.screens, ["moments_post_not_found", "moments_post_not_found"],
    "a WeChat failure with no worker screenshot gets one taken now");
  await t.capsules.flush();
  assert.ok(t.posts.every(post => post.route === "/v1/capsules" && post.body.capsule.id === capsule.id));
  assert.equal(t.posts.at(-1).body.capsule.occurrences, 2, "the server learns how often the failure repeated");
  assert.equal(t.posts[0].body.client.installId, "11111111-2222-4333-8444-555555555555");
  t.capsules.stop();
}

async function assertJournalUpload(t, capsule) {
  await t.capsules.flush();
  const uploaded = t.posts.find(post => post.body.capsule?.id === capsule.id);
  assert.ok(uploaded);
  const text = JSON.stringify(uploaded.body.capsule);
  assert.ok(!text.includes(JSON.stringify(t.root).slice(1, -1)));
  assert.ok(!text.includes("fixture-token-to-remove"));
}

async function engineJournalAndTaskLogMergeIntoOneCapsule() {
  const t = fixture("engine");
  t.capsules.start();
  journal(t.engineLogsDir, { where: "narrated_production", code: "auto_mix_music_not_audible", type: "ContentEngineError",
    message: `Bearer fixture-token-to-remove 背景音乐在大部分口播中听不到（2/3 句） ${path.join(t.root, "content-engine", "music.mp3")}`,
    details: { quiet: [{ captionId: "c2", startMs: 700, endMs: 1100, musicLufs: null }] }, task_id: "task_7", context: { batch_id: "batch_7" },
    traceback: `Traceback (most recent call last):\n  File "${path.join(t.root, "x.py")}", line 1\nContentEngineError` });
  t.logger.event("content_engine", "task_terminal", { task_id: "task_7", error_code: "auto_mix_music_not_audible" }, { level: "error", code: "auto_mix_music_not_audible" });
  await new Promise(resolve => setTimeout(resolve, 60));
  const [capsule, ...extra] = t.files();
  assert.equal(extra.length, 0, "the engine record and the task log line are the same failure");
  assert.equal(capsule.source, "engine", "the journal record, with the traceback, opens the capsule");
  assert.equal(capsule.details.quiet[0].captionId, "c2");
  assert.match(capsule.traceback, /ContentEngineError/);
  assert.equal(capsule.context.batch_id, "batch_7");
  const serialized = JSON.stringify(capsule);
  assert.ok(!serialized.includes(JSON.stringify(t.root).slice(1, -1)), "the Windows profile path, which names the user, never leaves the computer");
  assert.ok(serialized.includes("~"));
  await assertJournalUpload(t, capsule);
  assert.deepEqual(t.capsules.related({ module: "content_engine", taskId: "batch_7" }), [capsule.id], "feedback on the batch finds its capsule");
  assert.deepEqual(t.capsules.related({ module: "active_touch" }), []);
  t.capsules.stop();
}

async function journalHistoryIsNotReplayedAndOffsetsPersist() {
  const t = fixture("history");
  journal(t.engineLogsDir, { where: "request:x", code: "old_failure", ts: new Date(Date.now() - 3 * 86400000).toISOString() });
  t.capsules.pollJournal();
  assert.equal(t.files().length, 0, "failures older than a day are history, not news");
  journal(t.engineLogsDir, { where: "request:y", code: "new_failure" });
  t.capsules.pollJournal();
  t.capsules.pollJournal();
  assert.equal(t.files().length, 1, "each journal line is read once");
  t.capsules.stop();
  const again = createFailureCapsules({ rootDir: t.root, logger: t.logger, engineLogsDir: t.engineLogsDir, home: t.root });
  again.pollJournal();
  assert.equal(t.files().length, 1, "the read position survives a restart");
}

async function screenshotsOfTheSameOperationUploadAsOriginals() {
  const t = fixture("evidence");
  const evidence = path.join(t.root, "failure-evidence");
  fs.mkdirSync(evidence);
  const trace = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", id = "0123456789abcdef0123456789abcdef";
  fs.writeFileSync(path.join(evidence, `${id}.json`), JSON.stringify({ ts: new Date().toISOString(), code: "wechat_main_window_not_found", trace_id: trace, details: { evidence_id: id, capture_status: "saved" } }));
  fs.writeFileSync(path.join(evidence, `${id}.png`), PNG);
  t.capsules.record({ source: "log", module: "wechat_adapter", code: "wechat_main_window_not_found", traceId: trace });
  await t.capsules.flush();
  assert.deepEqual(t.posts.map(post => post.route), ["/v1/capsules", "/v1/capsules/evidence"]);
  assert.equal(Buffer.from(t.posts[1].body.png, "base64").equals(PNG), true, "the screenshot is the original image");
  assert.equal(t.posts[1].body.evidenceId, id);
  t.capsules.stop();
}

async function uploadRetriesAndRespectsTheCustomerSwitch() {
  const t = fixture("switch");
  t.setEnabled(false);
  t.capsules.record({ source: "log", module: "app", code: "first" });
  await t.capsules.flush();
  assert.equal(t.posts.length, 0, "nothing uploads while the customer has upload turned off");
  assert.equal(t.capsules.status().queued, 1, "the capsule stays local");
  t.setEnabled(true); t.setFailing(true);
  await t.capsules.flush();
  assert.equal(t.capsules.status().queued, 1, "a failed upload is kept for the next attempt");
  t.capsules.stop();
  const fresh = fixture("retry");
  fresh.capsules.record({ source: "log", module: "app", code: "a" });
  await fresh.capsules.flush();
  assert.equal(fresh.capsules.status().queued, 0);
  for (const code of ["cancelled", "CONTENT_DIALOG_CANCELLED"]) assert.equal(fresh.capsules.record({ source: "log", module: "app", code }), null, `${code} is not a failure`);
  assert.equal(fresh.capsules.record({ source: "log", module: "maintenance", code: "cloud_network_failed" }), null, "upload trouble is not reported through upload");
  fresh.capsules.stop();
}

async function serviceOutputTravelsWithItsFailure() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "capsule-service-"));
  const logs = path.join(root, "product-detail", "logs");
  fs.mkdirSync(logs, { recursive: true });
  require("./sidecar-stderr-log.cjs").saveStderrTail(path.join(root, "product-detail"), "TimeoutError: browser check", "PRODUCT_DETAIL_START_TIMEOUT stage=browser_check");
  const capsules = createFailureCapsules({ rootDir: root, logger: createDiagnosticLogger({ rootDir: root }), serviceLogsDirs: { product_detail: logs }, home: root });
  capsules.record({ source: "log", module: "product_detail", code: "product_detail_start_timeout" });
  const [file] = fs.readdirSync(capsules.directory).filter(name => /^[a-f0-9-]{36}.json$/.test(name));
  const capsule = JSON.parse(fs.readFileSync(path.join(capsules.directory, file), "utf8"));
  assert.match(capsule.engineStderr, /TimeoutError: browser check/, "a local service's own output travels with its failure");
  assert.match(capsule.engineStderr, /stage=browser_check/);
  capsules.stop();
}

async function aRepeatingCodeTakesOneSlotPerDay() {
  const t = fixture("repeat-day");
  t.setEnabled(false);
  const start = Date.parse("2026-11-04T01:00:00.000Z");
  const ids = new Set();
  for (let hour = 0; hour < 80; hour += 1) {
    const at = start + hour * 20 * 60_000; // every 20 minutes, past one UTC day
    ids.add(t.capsules.record({ source: "log", module: "active_touch", code: "search_result_identity_unverified", at }));
  }
  assert.equal(ids.size, 2, "the same code opens one capsule per day, not one per ten minutes");
  assert.ok(t.capsules.record({ source: "log", module: "product_detail", code: "PlannerError", at: start + 6 * 3_600_000 }),
    "a different failure later the same day still gets its own capsule");
  const later = fixture("repeat-latest");
  later.setEnabled(false);
  later.capsules.record({ source: "log", module: "active_touch", code: "search_result_identity_unverified", details: { rule_id: "search-r022" }, at: start });
  const merged = later.capsules.record({ source: "log", module: "active_touch", code: "search_result_identity_unverified",
    details: { rule_id: "search-r015" }, traceId: "afternoon-trace", at: start + 6 * 3_600_000 });
  const latest = later.files().find(item => item.id === merged).latest;
  later.capsules.stop();
  assert.deepEqual([latest.traceId, latest.details.rule_id, latest.appVersion], ["afternoon-trace", "search-r015", "1.2.22"],
    "the latest occurrence's details and version travel beside the first one");
  // A service that keeps exiting after an update: the repeat carries its own engine tail
  // (2026-11-07: the morning's tail alone hid why it still failed on the newer version).
  const engine = fixture("repeat-engine");
  engine.setEnabled(false);
  const now = Date.now();
  fs.writeFileSync(path.join(engine.engineLogsDir, "stderr.log"), "--- morning exit=2\nFileNotFoundError: first\n");
  engine.capsules.record({ source: "log", module: "content_engine", code: "content_engine_exited", at: now - 60_000 });
  fs.appendFileSync(path.join(engine.engineLogsDir, "stderr.log"), "--- later exit=2\nprogram_missing_files=3/3834\nsecurity_software=360\n");
  const engineMerged = engine.capsules.record({ source: "log", module: "content_engine", code: "content_engine_exited", at: now });
  const engineLatest = engine.files().find(item => item.id === engineMerged).latest;
  engine.capsules.stop();
  assert.match(engineLatest.engineStderr, /program_missing_files=3\/3834[\s\S]*security_software=360/u,
    "the latest occurrence carries the engine's newest output");
  t.capsules.stop();
}

async function aRefusedCapsuleDoesNotBlockTheQueue() {
  // Development machine since 2026-10-30 and customer computers on 2026-11-04:
  // a redacted task id ({present,length,sha256_16}) made the server refuse the
  // first queued capsule (400) and every later capsule waited behind it forever.
  const sent = [];
  const network = { async request(route, { body }) {
    if (route !== "/v1/capsules") return { ok: true };
    if (body.capsule.code === "refused_by_server") throw Object.assign(new Error("cloud_http_400"), { code: "cloud_http_400" });
    if (typeof body.capsule.taskId !== "string") throw Object.assign(new Error("cloud_http_400"), { code: "cloud_http_400" });
    sent.push(body.capsule.code);
    return { id: body.capsule.id, evidence: [], attachments: [] };
  } };
  const t = fixture("refused", { network });
  t.setEnabled(false);
  t.capsules.record({ source: "log", module: "wechat_workflow", code: "refused_by_server" });
  t.capsules.record({ source: "log", module: "wechat_workflow", code: "redacted_task", taskId: { present: true, length: 36, sha256_16: "2c5d36a9ede0cf5a" } });
  t.capsules.record({ source: "log", module: "product_detail", code: "PlannerError" });
  t.setEnabled(true);
  await t.capsules.flush();
  assert.deepEqual(sent, ["redacted_task", "PlannerError"], "later capsules still go out; a redacted task id is sent as text");
  assert.equal(t.capsules.status().queued, 0, "the refused capsule leaves the queue instead of blocking it");
  t.capsules.stop();
}

async function dailyLimitStopsAFailureLoop() {
  const t = fixture("limit");
  t.setEnabled(false);
  let made = 0;
  for (let index = 0; index < 250; index += 1) if (t.capsules.record({ source: "log", module: "app", code: `code_${index}` })) made += 1;
  assert.equal(made, 200, "a failure loop cannot flood the server or the disk");
  t.capsules.stop();
}

function stamp(ms) { return new Date(ms).toISOString().replace(/[-:]/g, "").replace(".", "").replace("Z", ""); }
function flightStep(root, ms, seq, step, { image, note = {}, lossless = false } = {}) {
  const dir = path.join(root, "flight-recorder");
  fs.mkdirSync(dir, { recursive: true });
  const name = `${stamp(ms)}-42-${String(seq).padStart(4, "0")}-${step}`;
  const meta = { v: 1, ts: new Date(ms).toISOString(), step, pid: 42, note };
  if (image) { fs.writeFileSync(path.join(dir, `${name}.${image}`), image === "png" ? PNG : Buffer.from([0xff, 0xd8, 0xff, 1])); meta.image = `${name}.${image}`; meta.lossless = lossless; }
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(meta));
}

// A report the app writes for a failure with no WeChat worker behind it (the chat-title reader that
// cannot start, line-ocr-report.cjs) goes with that capsule, without the profile path; an old one does not.
async function appReportTravelsWithItsFailure() {
  const t = fixture("report");
  const reports = path.join(t.root, "failure-reports");
  fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(reports, "line-ocr-startup.json"), JSON.stringify({ output_tail: `ImportError at ${path.join(t.root, "x.pyd")}` }));
  const stale = path.join(reports, "older.json");
  fs.writeFileSync(stale, "{}");
  const old = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(stale, old, old);
  const id = t.capsules.record({ source: "log", module: "line_ocr", code: "line_ocr_exited_1", at: Date.now() });
  const [capsule] = t.files();
  assert.deepEqual(capsule.attachments, ["report-line-ocr-startup.json"]);
  const copied = fs.readFileSync(path.join(t.capsules.directory, id, "report-line-ocr-startup.json"), "utf8");
  assert.match(copied, /ImportError/u);
  assert.ok(!copied.includes(JSON.stringify(t.root).slice(1, -1)), "the report carries no profile path");
  t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: Date.now() });
  const touchCapsule = t.files().find((item) => item.module === "active_touch");
  assert.ok(!(touchCapsule.attachments || []).some((name) => name.startsWith("report-")), "a WeChat failure never carries another module's report");
  t.capsules.stop();
}

async function flightRecordAndPassportTravelWithTheFailure() {
  let serverHolds = [];
  const t = fixture("flight", { serverAttachments: () => serverHolds });
  t.setEnabled(false);
  const now = Date.now();
  flightStep(t.root, now - 30 * 60_000, 1, "moments.frame", { image: "jpg" });
  flightStep(t.root, now - 9_000, 2, "moments.frame", { image: "jpg" });
  flightStep(t.root, now - 8_000, 3, "moments.menu_scan", { image: "png", lossless: true, note: { fn: "Find-MomentsMenuDotsDetailed", menus: [] } });
  flightStep(t.root, now - 7_000, 4, "moments.ocr", { note: { lines: [{ text: "点赞" }], path: path.join(t.root, "x") } });
  flightStep(t.root, now - 1_000, 5, "failure.wx5-r001", { image: "jpg", note: { windows: [{ title: "朋友圈", process: "Weixin" }] } });
  const passports = path.join(t.root, "task-passports", "moments", "task_1");
  fs.mkdirSync(passports, { recursive: true });
  for (const name of ["2026-10-29-07-41-06-580Z-ab12cd34-screen.png", "2026-10-29-07-41-06-580Z-ab12cd34-raw-reading.json", "2026-10-29-07-41-06-580Z-ab12cd34-expected.json"]) {
    fs.writeFileSync(path.join(passports, name), name.endsWith(".png") ? PNG : JSON.stringify({ at: path.join(t.root, "data"), nested: { password: "fixture-credential", note: "Bearer fixture-auth" } }));
  }
  const id = t.capsules.record({ source: "log", module: "moments", code: "moments_post_not_found", at: now });
  const [capsule] = t.files();
  assert.deepEqual(capsule.flight.map(step => step.step), ["moments.frame", "moments.menu_scan", "moments.ocr", "failure.wx5-r001"],
    "the steps of the last ten minutes travel with the failure, oldest first; older ones do not");
  assert.equal(capsule.flight[1].lossless, true, "the replay frame is kept lossless");
  const folder = path.join(t.capsules.directory, id);
  const attached = fs.readdirSync(folder).sort();
  assert.deepEqual(capsule.attachments.slice().sort(), attached);
  assert.ok(attached.includes("flight.json"));
  assert.equal(attached.filter(name => name.startsWith("passport-")).length, 3, "the task passport of the same failure is attached");
  assert.equal(attached.filter(name => /\.(jpg|png)$/.test(name) && !name.startsWith("passport-")).length, 3);
  for (const name of ["flight.json", "passport-2026-10-29-07-41-06-580z-ab12cd34-raw-reading.json"]) {
    assert.ok(!fs.readFileSync(path.join(folder, name), "utf8").includes(JSON.stringify(t.root).slice(1, -1)), `${name} carries no profile path`);
  }
  // A passport queued by an older version is scrubbed again at the network boundary.
  const rawName = attached.find(name => name.endsWith("raw-reading.json"));
  const rawPath = path.join(folder, rawName);
  const queued = JSON.parse(fs.readFileSync(rawPath, "utf8"));
  assert.doesNotMatch(JSON.stringify(queued), /fixture-credential|fixture-auth/);
  queued.nested.authorization = "Basic fixture-old";
  fs.writeFileSync(rawPath, JSON.stringify(queued));
  t.setEnabled(true);
  await t.capsules.flush();
  const uploaded = t.posts.filter(post => post.route === "/v1/capsules/attachments").map(post => post.body.name).sort();
  assert.deepEqual(uploaded, attached, "every attachment is uploaded once");
  const passport = t.posts.find(post => post.body.name?.endsWith("raw-reading.json"));
  const transmitted = JSON.parse(Buffer.from(passport.body.data, "base64"));
  assert.ok(transmitted.nested);
  assert.doesNotMatch(JSON.stringify(transmitted), /fixture-credential|fixture-auth|fixture-old/);
  // A repeat re-sends the capsule; the server holds every file by name. Pictures are not sent again, flight.json is:
  // its steps and notes change with each round (浩阳 1.3.96: the cleanup's notes never arrived).
  serverHolds = attached;
  const sentSince = (count) => t.posts.slice(count).filter(post => post.route === "/v1/capsules/attachments").map(post => post.body.name);
  let before = t.posts.length;
  t.capsules.record({ source: "log", module: "moments", code: "moments_post_not_found", at: Date.now() });
  await t.capsules.flush();
  assert.deepEqual(sentSince(before), [], "an unchanged flight.json is not sent again");
  // A later round rewrote it (new steps and notes): sent again, once.
  const flightFile = path.join(folder, "flight.json");
  fs.writeFileSync(flightFile, JSON.stringify([...JSON.parse(fs.readFileSync(flightFile, "utf8")), { step: "cleanup.card", note: { name_shown: false } }]));
  before = t.posts.length;
  t.capsules.record({ source: "log", module: "moments", code: "moments_post_not_found", at: Date.now() });
  await t.capsules.flush();
  assert.deepEqual(sentSince(before), ["flight.json"], "a changed flight.json is sent again");
  before = t.posts.length;
  t.capsules.record({ source: "log", module: "moments", code: "moments_post_not_found", at: Date.now() });
  await t.capsules.flush();
  assert.deepEqual(sentSince(before), [], "and not a third time unchanged");
  t.capsules.stop();
}

async function passportWrittenAfterTheFailureStillTravels() {
  // 2026-11-03 field capsules for skipped touch contacts carried no attachments:
  // the touch task stores its search screenshot seconds after the failure log.
  const t = fixture("late", { lateAttachMs: 40 });
  const now = Date.now();
  const id = t.capsules.record({ source: "log", module: "active_touch", code: "search_result_identity_unverified", at: now });
  assert.deepEqual(t.files()[0].attachments, [], "nothing exists yet when the failure is logged");
  const passports = path.join(t.root, "task-passports", "active_touch", "task_1");
  fs.mkdirSync(passports, { recursive: true });
  for (const name of ["2026-11-03-02-46-20-000Z-aa11bb22-screen.png", "2026-11-03-02-46-20-000Z-aa11bb22-raw-reading.json"]) {
    fs.writeFileSync(path.join(passports, name), name.endsWith(".png") ? PNG : JSON.stringify({ rule_id: "search-r008" }));
  }
  await new Promise(resolve => setTimeout(resolve, 150));
  const [capsule] = t.files();
  assert.equal(capsule.id, id);
  assert.equal(capsule.attachments.filter(name => name.startsWith("passport-")).length, 2, "the later passport is attached");
  const uploaded = t.posts.filter(post => post.route === "/v1/capsules/attachments").map(post => post.body.name);
  assert.equal(uploaded.length, 2, "and sent");
  t.capsules.stop();
}

async function aDayCapsuleWithoutEvidenceTakesALaterOccurrence() {
  // 2026-11-04: a skipped-contact capsule opened at 08:08 with nothing attached;
  // its 17 later repeats (with search screenshots) added only a count.
  const t = fixture("day-evidence", { lateAttachMs: 30 });
  const first = Date.now() - 60_000;
  const id = t.capsules.record({ source: "log", module: "wechat_adapter", code: "exact_search_result_not_found", at: first });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(t.files()[0].attachments, []);
  const passports = path.join(t.root, "task-passports", "active_touch", "task_2");
  fs.mkdirSync(passports, { recursive: true });
  fs.writeFileSync(path.join(passports, "2026-11-04-09-24-46-000Z-cc33dd44-screen.png"), PNG);
  assert.equal(t.capsules.record({ source: "log", module: "wechat_adapter", code: "exact_search_result_not_found", at: Date.now() }), id);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(t.files()[0].attachments.filter(name => name.startsWith("passport-")).length, 1, "the later occurrence brings its screenshot");
  t.capsules.stop();
}

async function aNewVersionTakesItsOwnEvidence() {
  // 2026-11-17: a capsule opened on 1.3.27 in the morning kept its morning screenshots while
  // 70 later failures on 1.3.34 added only a count; the new version could not be diagnosed.
  let version = "1.3.27";
  const t = fixture("version-evidence", { lateAttachMs: 30, identity: () => ({ schema: 1, installId: "11111111-2222-4333-8444-555555555555", version }) });
  const passports = path.join(t.root, "task-passports", "active_touch", "task_3");
  fs.mkdirSync(passports, { recursive: true });
  const stamp = (ms) => new Date(ms).toISOString().replace(/[:.T]/g, "-");
  const passportCount = () => t.files()[0].attachments.filter(name => name.startsWith("passport-")).length;
  // The late attachment runs on a timer: wait for an attachment instead of a fixed pause.
  const waitFor = async (marker) => {
    for (let waited = 0; waited < 3000 && !t.files()[0].attachments.some(name => name.includes(marker)); waited += 20) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const first = Date.now() - 20_000;  // Passports are picked by file time, within 60 s after the failure.
  fs.writeFileSync(path.join(passports, `${stamp(first)}-aa11bb22-screen.png`), PNG);
  const id = t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: first });
  await waitFor("aa11bb22");
  await new Promise(resolve => setTimeout(resolve, 150));
  const morning = passportCount();
  assert.ok(morning >= 1, "the first occurrence takes its passport: " + JSON.stringify(t.files()[0].attachments));
  // The same version adds evidence in up to three rounds (浩阳 1.3.96: one round showed 5 of 145 people), then no more.
  const later = Date.now() - 10_000;
  fs.writeFileSync(path.join(passports, `${stamp(later)}-bb22cc33-screen.png`), PNG);
  assert.equal(t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: later }), id);
  await waitFor("bb22cc33");
  assert.ok(passportCount() > morning, "a second round on the same version adds its evidence");
  const third = Date.now() - 8_000;
  fs.writeFileSync(path.join(passports, `${stamp(third)}-dd44ee55-screen.png`), PNG);
  assert.equal(t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: third }), id);
  await waitFor("dd44ee55");
  assert.ok(t.files()[0].attachments.some(name => name.includes("dd44ee55")), "a third round adds its evidence");
  const fourth = Date.now() - 6_000;
  fs.writeFileSync(path.join(passports, `${stamp(fourth)}-ee55ff66-screen.png`), PNG);
  assert.equal(t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: fourth }), id);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(!t.files()[0].attachments.some(name => name.includes("ee55ff66")), "a fourth round on the same version adds nothing");
  version = "1.3.34";
  const now = Date.now();
  fs.writeFileSync(path.join(passports, `${stamp(now)}-cc33dd44-screen.png`), PNG);
  assert.equal(t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_not_opened", at: now }), id);
  await waitFor("cc33dd44");
  const capsule = t.files()[0];
  assert.ok(capsule.attachments.some(name => name.includes("cc33dd44")), "the new version brings its own passport: " + JSON.stringify(capsule.attachments));
  assert.deepEqual(capsule.evidencedVersions, ["1.3.27", "1.3.34"]);
  t.capsules.stop();
}

async function maskedScreenshotsAreNotUploaded() {
  const t = fixture("masked");
  const evidence = path.join(t.root, "failure-evidence");
  fs.mkdirSync(evidence);
  const trace = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1", id = "fedcba9876543210fedcba9876543210";
  fs.writeFileSync(path.join(evidence, `${id}.json`), JSON.stringify({ ts: new Date().toISOString(), code: "x", trace_id: trace, details: { evidence_id: id, capture_status: "saved", redaction_mode: "full_content" } }));
  fs.writeFileSync(path.join(evidence, `${id}.png`), PNG);
  t.capsules.record({ source: "log", module: "wechat_adapter", code: "masked_probe", traceId: trace });
  await t.capsules.flush();
  assert.equal(t.files()[0].evidence[0].redacted, true);
  assert.equal(t.posts.some(post => post.route === "/v1/capsules/evidence"), false, "a grey mask is not evidence");
  t.capsules.stop();
}

async function environmentCausesAreCountedNotFiled() {
  const t = fixture("environment");
  t.setEnabled(false);
  const { classifyWechatFailureReason } = require("../shared/wechat-failure-policy.cjs");
  const code = "message_input_failed_wechat_user_active";
  assert.equal(classifyWechatFailureReason(code).classification, "environment");
  const made = [];
  for (let index = 0; index < 7; index += 1) made.push(t.capsules.record({ source: "log", module: "active_touch", code, at: Date.now() + index * 11 * 60_000 }));
  assert.deepEqual(made.map(Boolean), [false, false, false, false, true, false, false],
    "the customer using WeChat is handled by the app; only the fifth time in a day suggests a bug");
  assert.equal(t.files()[0].suspected, "environment_repeated");
  assert.ok(t.capsules.record({ source: "log", module: "content_engine", code }), "the environment rule is for WeChat modules only");
  t.capsules.stop();
}

function profilePathVariants() {
  const home = "C:\\Users\\张三";
  const json = JSON.stringify({ a: "C:\\Users\\张三\\AppData\\x.json", b: "C:/Users/张三/x", c: "c:\\users\\张三\\y" });
  assert.ok(!withoutProfilePath(json, home).includes("张三"));
}

async function productDetailJournalOpensItsOwnCapsule() {
  const productLogs = fs.mkdtempSync(path.join(os.tmpdir(), "capsule-product-logs-"));
  const t = fixture("product", { serviceLogsDirs: { product_detail: productLogs } });
  const file = path.join(productLogs, "failures.jsonl");
  t.capsules.pollJournal();
  journal(productLogs, { where: "refine:pipeline_v2", code: "reference_upload", type: "APIMartNotSubmitted",
    message: `生图通道未连通 ${t.root} Bearer fixture-token-to-remove`, task_id: "refine_9", context: { status: "failed", stage: "reference_upload" } });
  t.capsules.pollJournal();
  const [capsule, ...extra] = t.files();
  assert.equal(extra.length, 0);
  assert.equal(capsule.module, "product_detail", "a failed detail picture is reported, not only shown on its own page");
  assert.equal(capsule.code, "reference_upload");
  assert.equal(capsule.context.stage, "reference_upload");
  await assertJournalUpload(t, capsule);
  // The service rotates a full journal; the shorter new file must still be read.
  fs.writeFileSync(file, "");
  journal(productLogs, { where: "request:ai_refine_v2_execute", code: "http_500" });
  t.capsules.pollJournal();
  assert.ok(t.files().some(item => item.code === "http_500"), "a rotated journal is not skipped");
  t.capsules.stop();
}

async function longTrailsNeverCostTheScreenshots() {
  // Customer computer, 1.2.54 (2026-11-05): a touch failure's breadcrumbs and internal
  // trail filled the size budget, and every field after them (evidence, environment,
  // flight, attachments) was dropped: five capsules reached the server without one
  // screenshot. The trails are what gets shortened; the evidence lists never are.
  const t = fixture("trails");
  t.setEnabled(false);
  const now = Date.now();
  flightStep(t.root, now - 2_000, 1, "failure.search-r022", { image: "png" });
  const trace = t.logger.begin("active_touch", "workflow_contact_send", {}, { trace: true });
  for (let index = 0; index < 60; index += 1) {
    t.logger.event("active_touch", "search.observed", { rows: Array.from({ length: 40 }, (_, row) => ({ text: `row ${row} ${"字".repeat(30)}`, left: row, top: row })) },
      { level: "info", traceId: trace.traceId, trace: true, dedupeKey: `r${index}` });
  }
  const id = t.capsules.record({ source: "log", module: "active_touch", code: "touch_skipped_search_result_identity_unverified", traceId: trace.traceId, at: Date.now() });
  const capsule = t.files().find(item => item.id === id);
  assert.ok(capsule.breadcrumbs.length > 0, "the steps still travel");
  assert.ok(Array.isArray(capsule.attachments) && capsule.attachments.length >= 2, "the screenshot and flight record stay listed: " + JSON.stringify(Object.keys(capsule)));
  assert.equal(capsule.environment.displays[0].scale, 1.25, "the computer's display stays in the capsule");
  t.setEnabled(true);
  await t.capsules.flush();
  assert.ok(t.posts.some(post => post.route === "/v1/capsules/attachments" && /.png$/.test(post.body.name)), "the screenshot is uploaded");
  t.capsules.stop();
}

// A touch run paused at the start (user 2026-11-09) files its own capsule the same day the
// skipped contacts already did, with the WeChat version and the worker's own error output.
async function earlyTouchPauseFilesItsOwnCapsule() {
  const t = fixture("early-pause");
  t.capsules.start();
  t.logger.event("active_touch", "contact_skipped", { reason_code: "message_snapshot_unavailable" }, { level: "error", code: "touch_skipped_message_snapshot_unavailable" });
  t.logger.event("active_touch", "early_failure_paused", { failed_contacts: 3, reason_code: "message_snapshot_unavailable", wechat_version: "4.2.0.8",
    worker_error_kind: ["System.Runtime.InteropServices.COMException", "0x800401D0"],
    raw_worker: { exit_code: 1, stderr_tail: "Exception calling GetClipboard", stdout_tail: "" } }, { level: "error", code: "touch_paused_message_snapshot_unavailable" });
  await new Promise(resolve => setTimeout(resolve, 60));
  const paused = t.files().find(capsule => capsule.code === "touch_paused_message_snapshot_unavailable");
  assert.ok(paused, "the pause opens its own capsule beside the day's skip capsule");
  assert.equal(t.files().length, 2);
  assert.equal(paused.details.wechat_version, "4.2.0.8");
  assert.deepEqual(paused.details.worker_error_kind, ["System.Runtime.InteropServices.COMException", "0x800401D0"], "the worker's error kind travels on every computer");
  assert.equal(paused.details.raw_worker, undefined, "the full worker output stays internal-only");
  assert.ok(t.screens.includes("touch_paused_message_snapshot_unavailable"), "a screenshot is taken at the pause");
  t.capsules.stop();
}

// 浩阳 1.3.91 (2026-12-03): a 吐槽 from the touch page about 清理无效好友 carried no capsule, because the
// cleanup logs as wechat_workflow and the search for evidence asked for active_touch only.
async function feedbackFromAPageFindsItsWorkUnderSharedModules() {
  const t = fixture("related");
  t.capsules.start();
  t.logger.event("wechat_workflow", "contact_cleanup.person_failed", { stage: "confirm", reason: "confirm_dialog_not_shown" }, { level: "error", code: "confirm_dialog_not_shown" });
  t.logger.event("content_engine", "task_terminal", { task_id: "task_9" }, { level: "error", code: "render_failed" });
  await new Promise(resolve => setTimeout(resolve, 60));
  const cleanup = t.files().find(capsule => capsule.code === "confirm_dialog_not_shown");
  const video = t.files().find(capsule => capsule.code === "render_failed");
  assert.ok(cleanup && video);
  assert.deepEqual(t.capsules.related({ module: "active_touch" }), [cleanup.id], "a touch-page 吐槽 carries the cleanup's capsule, not a video failure");
  assert.ok(t.capsules.related({ module: "moments" }).includes(cleanup.id), "WeChat pages share the WeChat workflow's capsules");
  assert.deepEqual(t.capsules.related({ module: "content_engine" }), [video.id], "a video 吐槽 stays with video failures");
  // A page name is any string: one named like an Object key still gets an answer, never a thrown lookup.
  assert.deepEqual(t.capsules.related({ module: "constructor" }), [], "an unknown page has no shared modules");
  t.capsules.stop();
}

async function cleanupKeepsTheFrameAndBatchForEachCase() {
  const t = fixture("cleanup-cases", { lateAttachMs: 20 });
  const batch = "11111111-2222-4333-8444-555555555555";
  const flight = path.join(t.root, "flight-recorder");
  fs.mkdirSync(flight);
  t.capsules.start();
  const ts = new Date().toISOString();
  for (const [index, kind] of ["symbol", "long"].entries()) {
    const stem = `${ts.replace(/[-:.Z]/g, "")}-123-000${index + 1}-cleanup.stop`;
    const frame = `${stem}.png`;
    fs.writeFileSync(path.join(flight, frame), PNG);
    fs.writeFileSync(path.join(flight, `${stem}.json`), JSON.stringify({ ts, step: "cleanup.stop", image: frame }));
    t.logger.event("wechat_workflow", "contact_cleanup.person_failed", { stage: "confirm", confirm_kind: kind, frame_code: frame.toLowerCase() },
      { traceId: batch, dedupeKey: kind, level: "error", code: "confirm_dialog_not_shown" });
  }
  await new Promise(resolve => setTimeout(resolve, 60));
  const results = t.files().sort((left, right) => left.details.confirm_kind.localeCompare(right.details.confirm_kind));
  assert.deepEqual(results.map(item => item.details.confirm_kind), ["long", "symbol"]);
  for (const item of results) {
    assert.equal(item.traceId, batch);
    assert.ok(item.attachments.includes(item.details.frame_code));
  }
  assert.notEqual(results[0].details.frame_code, results[1].details.frame_code);
  for (const index of [3, 4, 5]) {
    const now = Date.now();
    flightStep(t.root, now, index, "cleanup.confirm_unread", { image: "png" });
    const frame = fs.readdirSync(flight).find(name => name.endsWith(`000${index}-cleanup.confirm_unread.png`));
    assert.ok(frame);
    // Record the retry before starting the wait. The logger's separate settle timer can fire
    // late on busy runners and collect the next fixture's screenshot in the previous round.
    t.capsules.record({ source: "log", module: "wechat_workflow", event: "contact_cleanup.retry", level: "error",
      traceId: batch, code: "confirm_dialog_not_shown", at: now,
      details: { stage: "confirm", confirm_kind: "long", frame_code: frame.toLowerCase() } });
    await new Promise(resolve => setTimeout(resolve, 60));
    await t.capsules.flush();
    const repeated = t.files().find(item => item.details.confirm_kind === "long");
    assert.equal(repeated.latest.details.frame_code, frame.toLowerCase());
    assert.ok(repeated.attachments.includes(frame.toLowerCase()), "latest cleanup failure frame survives all regular collection rounds");
    const sent = t.posts.findLastIndex(post => post.body.capsule?.id === repeated.id);
    assert.equal(t.posts[sent + 1]?.body.name, frame.toLowerCase(), "the exact latest image is sent before auxiliary attachments");
    if (index === 5) {
      const folder = path.join(t.capsules.directory, repeated.id);
      assert.deepEqual(fs.readdirSync(path.join(folder, "latest-cleanup-frame")), [frame.toLowerCase()]);
      assert.ok(!fs.existsSync(path.join(folder, frame.toLowerCase())), "post-limit repeats only retain the current image in the supplemental slot");
    }
  }
  t.capsules.stop();
}

(async () => {
  await logFailureBecomesOneCapsuleWithItsSteps();
  await feedbackFromAPageFindsItsWorkUnderSharedModules();
  await cleanupKeepsTheFrameAndBatchForEachCase();
  await earlyTouchPauseFilesItsOwnCapsule();
  await longTrailsNeverCostTheScreenshots();
  await engineJournalAndTaskLogMergeIntoOneCapsule();
  await journalHistoryIsNotReplayedAndOffsetsPersist();
  await productDetailJournalOpensItsOwnCapsule();
  await screenshotsOfTheSameOperationUploadAsOriginals();
  await uploadRetriesAndRespectsTheCustomerSwitch();
  await aRepeatingCodeTakesOneSlotPerDay();
  await aRefusedCapsuleDoesNotBlockTheQueue();
  await dailyLimitStopsAFailureLoop();
  await serviceOutputTravelsWithItsFailure();
  await flightRecordAndPassportTravelWithTheFailure();
  await appReportTravelsWithItsFailure();
  await passportWrittenAfterTheFailureStillTravels();
  await aDayCapsuleWithoutEvidenceTakesALaterOccurrence();
  await aNewVersionTakesItsOwnEvidence();
  await maskedScreenshotsAreNotUploaded();
  await environmentCausesAreCountedNotFiled();
  profilePathVariants();
  await settle();
  console.log("failure capsule: one capsule per failure with its steps, engine journal merge, screenshots, profile path removal, retry, customer switch and daily limit, flight record and passport attachments, masked screenshots and environment counting passed");
})().catch(error => { console.error(error); process.exit(1); });
