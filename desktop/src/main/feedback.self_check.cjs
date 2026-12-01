const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createFeedbackController } = require("./feedback-controller.cjs");
const { registerFeedbackIpc } = require("./feedback-ipc.cjs");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-feedback-check-"));
  const encryptionKey = crypto.randomBytes(32);
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, nonce);
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), data]);
    },
    decryptString(value) {
      const cipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
    }
  };
  let requests = [], online = false, now = Date.now(), receiptStatus = "pending";
  const transport = { close() {}, async request(route, { body }) {
    requests.push({ route, body: structuredClone(body) });
    if (!online) throw new Error("ECONNRESET");
    const receipt = (id) => ({ id, status: receiptStatus, receivedAt: 1700000000, updatedAt: 1700000000 + (receiptStatus === "resolved" ? 1 : 0) });
    return route.endsWith("/status") ? { items: body.items.map((item) => receipt(item.id)) } : receipt(body.id);
  } };
  const diagnosticTrace = crypto.randomUUID();
  const options = { rootDir: root, config: { enabled: true, appId: "com.aihuoke.desktop.test", channel: "test" },
    version: "1.0.0", buildId: "test", safeStorage, transport, clock: () => now,
    logger: { readRecent: () => [
      { ts: new Date(now).toISOString(), run_id: crypto.randomUUID(), seq: 2, trace_id: diagnosticTrace, level: "error", module: "content_engine", event: "failed", code: "quota", message: "must-not-upload", details: { password: "do-not-upload", error_code: "quota" } },
      { ts: new Date(now).toISOString(), run_id: crypto.randomUUID(), seq: 1, trace_id: diagnosticTrace, level: "info", module: "content_engine", event: "step", details: { stage: "prepare", elapsed_ms: 42 } },
      { ts: new Date(now).toISOString(), run_id: crypto.randomUUID(), seq: 1, trace_id: crypto.randomUUID(), level: "info", module: "app", event: "unrelated" }
    ] } };
  let controller = createFeedbackController(options);
  try {
    const draft = { ...controller.status().draft, text: "制作失败，想知道原因", context: { module: "content_engine", taskId: "task_1" } };
    controller.saveDraft(draft);
    await controller.submit(draft); await controller.flush();
    assert.equal(controller.status().items[0].delivery, "queued");
    assert.equal(controller.status().items[0].status, null, "No receipt must not display server processing status");
    await controller.submit(draft); await controller.flush();
    assert.equal(controller.status().items.length, 1, "Double submission keeps one immutable ID");
    assert.equal(requests.length, 1, "Double submission must respect the existing retry backoff");
    const sent = requests[0].body;
    assert.equal(sent.context.page, undefined, "No page unless the feedback came from a page's 吐槽 button");
    assert.equal(sent.diagnostics.length, 2);
    assert.equal(sent.diagnostics[1].details.stage, "prepare", "Opted-in feedback retains preceding steps of the failing operation");
    assert.equal(sent.diagnostics.some(entry => entry.event === "unrelated"), false);
    assert(!JSON.stringify(sent).includes("must-not-upload"));
    assert(!JSON.stringify(sent).includes("do-not-upload"));
    assert(!JSON.stringify(controller.status()).includes(sent.receiptToken), "Receipt token never enters renderer state");
    assert(!fs.readFileSync(path.join(root, "feedback", "state.json"), "utf8").includes(sent.receiptToken), "Receipt token is encrypted on disk");
    await assert.rejects(controller.submit({ ...draft, text: "changed" }), /已经提交/);
    controller.stop(); now += 60_000; online = true;
    controller = createFeedbackController(options);
    await controller.flush();
    assert.equal(controller.status().items[0].delivery, "sent");
    assert.deepEqual(requests[1].body, sent, "After restart the original snapshot and secret must be retried unchanged");
    receiptStatus = "resolved"; await controller.refresh();
    assert.equal(controller.status().items[0].status, "resolved");
    const request = transport.request;
    transport.request = async () => ({ items: [{ id: draft.id, status: "pending", receivedAt: 1700000000, updatedAt: 1700000001 }] });
    await controller.refresh();
    assert.equal(controller.status().items[0].status, "resolved", "Conflicting receipts with the same timestamp cannot regress status");
    assert(controller.status().refreshError);
    transport.request = request;
    controller.status().items[0].context.module = "mutated";
    let listenerModule;
    controller.onUpdate((view) => { view.items.at(-1).context.module = "mutated"; throw new Error("listener_failure"); });
    controller.onUpdate((view) => { listenerModule = view.items.at(-1).context.module; });
    await controller.refresh();
    assert.equal(listenerModule, "content_engine", "Listeners and callers cannot modify immutable payloads or another listener's view");
    const textOnly = { ...controller.status().draft, text: "希望操作更简单", includeDiagnostics: false };
    await controller.submit(textOnly); await controller.flush();
    // Customers are no longer asked (user 2026-11-09): diagnostics go with every feedback.
    assert.ok(requests.at(-1).body.diagnostics.length > 0, "An old opted-out draft still sends diagnostics");
    const sharedId = "11111111-2222-4333-8444-555555555555", capsuleId = crypto.randomUUID();
    const queries = [];
    const bound = createFeedbackController({ ...options, rootDir: path.join(root, "capsules"),
      identity: () => ({ installId: sharedId }), relatedCapsules: query => { queries.push(query); return [capsuleId, "not-a-capsule"]; } });
    const boundDraft = { ...bound.status().draft, text: "还是卡在60%", context: { module: "content_engine", taskId: "batch_9" } };
    await bound.submit(boundDraft); await bound.flush();
    const boundBody = requests.at(-1).body;
    assert.deepEqual(queries, [{ module: "content_engine", taskId: "batch_9" }], "Feedback asks for the capsules of the task it is about");
    assert.deepEqual(boundBody.context.capsules, [capsuleId], "Only capsule identifiers travel with the feedback");
    assert.equal(boundBody.client.installId, sharedId, "Feedback carries the same install identity as capsules and reports");
    bound.stop();
    const failedDraft = { ...controller.status().draft, text: "下次再试" };
    transport.request = async () => { throw new Error("cloud_http_404"); };
    await controller.submit(failedDraft); await controller.flush();
    assert.equal(controller.status().items[0].delivery, "failed", "Undeployed service must stop automatic retries");
    assert.equal(controller.status().items.length, 3, "Previous feedback and processing states remain retained");
    const stale = controller.status().draft;
    controller.saveDraft({ ...stale, text: "草稿" });
    controller.saveDraft(draft);
    assert.equal(controller.status().draft.text, "草稿", "Delayed old draft save must not resurrect submitted text");
    const faultRoot = path.join(root, "storage-faults");
    let faultRequests = [], failAck = false, failRenameAt = 0;
    const rename = fs.renameSync;
    const storageError = () => Object.assign(new Error("EIO: C:\\private\\feedback\\state.json"), { code: "EIO" });
    fs.renameSync = (...args) => { if (failRenameAt > 0 && --failRenameAt === 0) throw storageError(); return rename(...args); };
    const faults = createFeedbackController({ ...options, rootDir: faultRoot, transport: { close() {}, async request(route, { body }) {
      faultRequests.push(structuredClone(body));
      if (failAck) { failAck = false; failRenameAt = 1; }
      return { id: body.id, status: "pending", receivedAt: 1700000000, updatedAt: 1700000000 };
    } } });
    try {
      const pending = { ...faults.status().draft, text: "必须先持久保存" };
      failRenameAt = 1;
      assert.throws(() => faults.saveDraft(pending), /EIO/);
      assert.equal(faults.status().draft.text, "", "Failed draft save does not claim an in-memory success");
      failRenameAt = 2;
      await assert.rejects(faults.submit(pending), /EIO/);
      assert.equal(faults.status().draft.text, pending.text);
      assert.equal(faults.status().items.length, 0, "Failed queue admission preserves the draft and cannot leak into later sends");
      assert.equal(faultRequests.length, 0);
      failAck = true;
      await faults.submit(pending); await faults.flush().catch(() => {});
      assert.equal(faults.status().items[0].delivery, "sending");
      now += 60_000; await faults.flush();
      assert.equal(faults.status().items[0].delivery, "sent", "Acknowledgement write failure recovers without restarting");
      assert.deepEqual(faultRequests[1], faultRequests[0], "A lost durable acknowledgement retries the exact ID, payload and token");
      const handlers = new Map(), webContents = { mainFrame: {} };
      registerFeedbackIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        controller: { ...faults, saveDraft() { throw storageError(); } }, getMainWindow: () => ({ webContents }) });
      for (const handler of handlers.values()) await assert.rejects(handler({ sender: {}, senderFrame: {} }, {}), /feedback_sender_invalid/);
      const result = await handlers.get("feedback:saveDraft")({ sender: webContents, senderFrame: webContents.mainFrame }, {});
      assert.equal(result.ok, false);
      assert(!result.error.includes("private"), "Filesystem errors must not expose local paths to the renderer");
    } finally { faults.stop(); fs.renameSync = rename; }
    // Upgrades preserve old payload bytes/hash and keep the existing draft private.
    const legacyRoot = path.join(root, "legacy");
    fs.mkdirSync(path.join(legacyRoot, "feedback"), { recursive: true });
    const oldItem = JSON.parse(fs.readFileSync(path.join(root, "feedback", "state.json"), "utf8")).items[0];
    oldItem.payload.schema = 1; delete oldItem.payload.visibility;
    oldItem.inputHash = crypto.createHash("sha256").update(JSON.stringify({ text: draft.text, category: draft.category,
      includeDiagnostics: draft.includeDiagnostics, context: draft.context })).digest("hex");
    oldItem.delivery = "queued"; oldItem.attempts = 0; oldItem.retryAt = 0; delete oldItem.receipt;
    const oldDraft = { ...draft, id: crypto.randomUUID(), text: "升级前的草稿" }; delete oldDraft.visibility;
    fs.writeFileSync(path.join(legacyRoot, "feedback", "state.json"), JSON.stringify({ schema: 1, installId: crypto.randomUUID(), items: [oldItem], draft: oldDraft }));
    let legacyBody;
    const legacy = createFeedbackController({ ...options, rootDir: legacyRoot, transport: { close() {}, async request(_route, { body }) {
      legacyBody = body; return { id: body.id, status: "pending", receivedAt: 1700000000, updatedAt: 1700000000, visibility: "private" };
    } } });
    try {
      assert.equal(legacy.status().draft.visibility, "private");
      assert.equal(legacy.status().items[0].visibility, "private");
      await legacy.submit(draft); await legacy.flush();
      const { receiptToken: _secret, ...legacyPayload } = legacyBody;
      assert.deepEqual(legacyPayload, oldItem.payload, "Schema 1 retries retain the original immutable snapshot");
    } finally { legacy.stop(); }

    let publicBody, finishOldRefresh, currentVisibility = "public", publicOffline = false;
    const publicId = crypto.randomUUID();
    const publicReceipt = (id) => ({ id, status: "pending", receivedAt: 1700000000, updatedAt: currentVisibility === "public" ? 1700000000 : 1700000002, visibility: currentVisibility, hidden: false, officialReply: "已收到" });
    const social = createFeedbackController({ ...options, rootDir: path.join(root, "social"), transport: { close() {}, async request(route, args = {}) {
      if (route.startsWith("/v1/feedback/public")) {
        if (publicOffline) throw new Error("offline");
        return { items: [{ ...publicReceipt(publicId), text: "公开想法", category: "suggestion", createdAt: new Date(now).toISOString(),
          avatarSeed: "0123456789ab", nickname: "勤快的小老板·27",
          receiptToken: "must-not-leak", client: { installId: "must-not-leak" }, diagnostics: ["must-not-leak"] }], total: 1 };
      }
      if (route === "/v1/feedback/status") {
        const receipt = { ...publicReceipt(args.body.items[0].id), updatedAt: 1700000001 };
        return new Promise(resolve => { finishOldRefresh = () => resolve({ items: [receipt] }); });
      }
      if (route === "/v1/feedback/visibility") currentVisibility = "private";
      else publicBody = args.body;
      return publicReceipt(args.body.id);
    } } });
    try {
      assert.equal(social.status().draft.visibility, "public");
      const input = { ...social.status().draft, text: "公开反馈", includeDiagnostics: false };
      await social.submit(input); await social.flush();
      assert.equal(publicBody.schema, 2); assert.equal(publicBody.visibility, "public");
      const before = JSON.parse(fs.readFileSync(path.join(root, "social", "feedback", "state.json"), "utf8")).items[0];
      await social.publicList(0);
      assert(!JSON.stringify(social.status().community).includes("must-not-leak"));
      // 2026-11-18: the anonymous face and nickname pass through; nothing else about the person.
      assert.equal(social.status().community.items[0].avatarSeed, "0123456789ab");
      assert.equal(social.status().community.items[0].nickname, "勤快的小老板·27");
      publicOffline = true; await social.publicList(30);
      assert.equal(social.status().community.items.length, 1); assert.equal(social.status().community.offset, 0);
      assert(social.status().community.error);
      const oldRefresh = social.refresh();
      await social.withdraw(input.id);
      finishOldRefresh(); await oldRefresh;
      assert.equal(social.status().items[0].visibility, "private");
      assert.equal(social.status().items[0].updatedAt, 1700000002, "A late refresh cannot overwrite the newer withdrawal receipt");
      const after = JSON.parse(fs.readFileSync(path.join(root, "social", "feedback", "state.json"), "utf8")).items[0];
      assert.deepEqual(after.payload, before.payload); assert.equal(after.inputHash, before.inputHash);
      assert.equal(social.status().items.length, 1, "Withdraw preserves the owner's record");
    } finally { social.stop(); }
    let scanBody;
    const scanFeedback = createFeedbackController({ ...options, rootDir: path.join(root, "scan-only"),
      logger: { readRecent: () => [{ ts: new Date(now).toISOString(), run_id: crypto.randomUUID(), seq: 1,
        trace_id: diagnosticTrace, level: "info", module: "auto_reply", event: "scan_observation",
        code: "no_unread_message", details: { scan_ms: 12000, capture_attempts: 2, header_state: "unresolved", header_candidate_count: 0,
          header_recovery_attempted: true, header_recovery_ok: false, message: "must-not-upload" } }] },
      transport: { close() {}, async request(_route, { body }) {
        scanBody = body; return { id: body.id, status: "pending", receivedAt: 1700000000, updatedAt: 1700000000 };
      } }
    });
    try {
      await scanFeedback.submit({ ...scanFeedback.status().draft, text: "读取很慢没有发现消息", context: { module: "auto_reply", page: "reply", label: "自动回复" } });
      await scanFeedback.flush();
      assert.equal(scanBody.diagnostics.length, 1, "An empty scan without errors still needs opt-in feedback evidence");
      assert.deepEqual(scanBody.context, { module: "auto_reply", taskId: "", page: "reply" }, "The page travels; its label stays on this computer");
      assert.equal(scanBody.diagnostics[0].details.scan_ms, 12000);
      assert.equal(scanBody.diagnostics[0].details.header_state, "unresolved");
      assert.equal(scanBody.diagnostics[0].details.header_candidate_count, 0);
      assert.equal(scanBody.diagnostics[0].details.header_recovery_attempted, true);
      assert.equal(scanBody.diagnostics[0].details.header_recovery_ok, false);
      assert.equal(JSON.stringify(scanBody).includes("must-not-upload"), false);
    } finally { scanFeedback.stop(); }
    // Pasted screenshots (user 2026-11-09): the text first, then each picture; a failed picture is retried from where it stopped.
    {
      const jpeg = (n) => "data:image/jpeg;base64," + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, n)]).toString("base64");
      const shotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-feedback-shots-"));
      const sent = [];
      let failImage = 1;
      const shotTransport = { close() {}, async request(route, { body }) {
        sent.push({ route, body: structuredClone(body) });
        if (route === "/v1/feedback/images" && body.index === failImage) { failImage = -1; throw new Error("ECONNRESET"); }
        return route === "/v1/feedback/images" ? { ok: true } : { id: body.id, status: "pending", receivedAt: 1700000000, updatedAt: 1700000000 };
      } };
      const shots = createFeedbackController({ ...options, rootDir: shotRoot, transport: shotTransport, logger: { readRecent: () => [] } });
      try {
        assert.throws(() => shots.saveDraft({ ...shots.status().draft, images: ["data:image/png;base64,AAAA"] }), /截图/);
        assert.throws(() => shots.saveDraft({ ...shots.status().draft, images: [1, 2, 3, 4, 5].map(jpeg) }), /4 张/);
        await shots.submit({ ...shots.status().draft, text: "看截图", images: [jpeg(1), jpeg(2)] });
        await shots.flush();
        assert.equal(sent[0].body.images, 2, "the feedback says how many pictures follow");
        assert.equal(JSON.stringify(sent[0].body).includes("base64"), false, "the pictures are not inside the text request");
        assert.equal(shots.status().items[0].delivery, "queued", "a missing picture keeps it waiting");
        now += 60_000; await shots.flush();
        const pictures = sent.filter((item) => item.route === "/v1/feedback/images");
        assert.deepEqual(pictures.map((item) => item.body.index), [0, 1, 1], "the retry starts at the picture that failed");
        assert.equal(Buffer.from(pictures[2].body.jpg, "base64")[0], 0xff);
        assert.equal(shots.status().items[0].delivery, "sent");
        assert.equal(shots.status().items[0].imageCount, 2);
        assert.equal(fs.existsSync(path.join(shotRoot, "feedback", "images", sent[0].body.id)), false, "delivered pictures are not kept on this computer");
        assert.equal(shots.status().draft.images.length, 0, "draft pictures are not written into the draft file");
        // A server that will not take a picture (an older one) still keeps the words: the feedback is sent.
        failImage = 0; const refuse = shotTransport.request;
        shotTransport.request = async (route, options) => { if (route === "/v1/feedback/images") { sent.push({ route }); throw Object.assign(new Error("cloud_http_404"), { code: "cloud_http_404" }); } return refuse(route, options); };
        await shots.submit({ ...shots.status().draft, text: "旧服务器", images: [jpeg(3)] });
        await shots.flush();
        assert.equal(shots.status().items[0].delivery, "sent");
      } finally { shots.stop(); fs.rmSync(shotRoot, { recursive: true, force: true }); }
    }
    console.log("feedback self-check passed: immutable retries, private receipts, always-on diagnostics, screenshots, restart, status ordering and atomic persistence failures");
  } finally { controller.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}
// Custom nickname (user 2026-11-29): checked locally, claimed once with a per-computer secret, kept
// pending while the server cannot be reached, and a name someone else holds is refused in place.
async function nicknameCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-nickname-check-"));
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from("enc:" + value), decryptString: (value) => value.toString().slice(4) };
  const installId = crypto.randomUUID();
  let requests = [], mode = "offline";
  const transport = { close() {}, async request(route, { body } = {}) {
    if (route !== "/v1/nickname") throw new Error("ECONNRESET");
    requests.push(structuredClone(body));
    if (mode === "offline") throw new Error("ECONNRESET");
    if (mode === "taken") throw Object.assign(new Error("cloud_http_409"), { code: "cloud_http_409" });
    return { nickname: body.nickname, updatedAt: 1 };
  } };
  let shared = null;
  const make = (version = "1.0.0") => createFeedbackController({ rootDir: root, config: { enabled: true }, version, buildId: "t", safeStorage, transport, identity: () => shared });
  let controller = make();
  try {
    // Review 2026-11-29: before the maintenance identity is up, the name waits instead of going out under another ID.
    mode = "online";
    await controller.setNickname("早到的名字");
    assert.equal(requests.length, 0, "no identity yet: nothing sent");
    assert.equal(controller.status().nickname.pending, true);
    shared = { installId }; mode = "taken";
    // A refused first name leaves the computer unnamed and still asked, so the dialog can show why.
    await controller.flush();
    assert.equal(controller.status().nickname.value, "");
    assert.equal(controller.status().nickname.prompt, true, "a refused first name keeps asking");
    assert.match(controller.status().nickname.error, /已经有人用了/);
    requests = []; mode = "offline";
    controller.stop(); fs.rmSync(path.join(root, "feedback"), { recursive: true, force: true }); controller = make();
    assert.equal(controller.status().nickname.prompt, true, "a computer without a name is asked");
    for (const bad of ["王", "一二三四五六七八九十一二三", "王总😀", "王总1380013800", "小玺官方"]) await assert.rejects(controller.setNickname(bad), (error) => error.code === "feedback_validation", bad);
    await controller.setNickname(" 深圳王总 ");
    assert.deepEqual(controller.status().nickname, { value: "深圳王总", pending: true, error: "", prompt: false }, "offline: kept and marked pending");
    assert.equal(requests[0].installId, installId, "the maintenance identity names the computer");
    assert.match(requests[0].token, /^[a-f0-9]{64}$/);
    assert(!JSON.stringify(controller.status()).includes(requests[0].token), "the secret never reaches the page");
    assert(!fs.readFileSync(path.join(root, "feedback", "state.json"), "utf8").includes(requests[0].token), "the secret is encrypted on disk");
    mode = "online"; await controller.flush();
    assert.equal(controller.status().nickname.pending, false, "sent with the next flush");
    assert.equal(requests.at(-1).token, requests[0].token, "the same secret every time");
    mode = "taken";
    await assert.rejects(controller.setNickname("广州王总"), /已经有人用了/);
    assert.equal(controller.status().nickname.value, "深圳王总", "a taken name keeps the previous one");
    // Two renames in flight: the one the server accepted is what a later refusal falls back to.
    const releases = []; mode = "online";
    const slow = { ...transport, request: (route, options) => new Promise((resolve) => { releases.push(() => resolve(transport.request(route, options))); }) };
    controller.stop();
    controller = createFeedbackController({ rootDir: root, config: { enabled: true }, version: "1.0.0", buildId: "t", safeStorage, transport: slow, identity: () => shared });
    const first = controller.setNickname("北京王总");
    await new Promise((resolve) => setImmediate(resolve));
    const second = controller.setNickname("上海王总");
    releases.shift()(); await first;
    mode = "taken"; releases.shift()(); await assert.rejects(second, /已经有人用了/);
    assert.equal(controller.status().nickname.value, "北京王总", "falls back to the name the server holds");
    controller.stop();
    controller = make("1.0.1");
    assert.equal(controller.status().nickname.prompt, false, "a named computer is not asked again after an update");
    controller.stop();
    fs.rmSync(path.join(root, "feedback"), { recursive: true, force: true });
    controller = make();
    await controller.dismissNicknamePrompt();
    assert.equal(controller.status().nickname.prompt, false, "以后再说 waits for the next version");
    controller.stop();
    assert.equal(make("1.0.2").status().nickname.prompt, true, "and asks again after an update");
  } finally { controller.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}

// 大家的声音 counts (2026-11-30): only numbers and well-formed public names reach the page; a failure keeps the last numbers.
async function statsCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-stats-check-"));
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from("enc:" + value), decryptString: (value) => value.toString().slice(4) };
  let reply = null;
  const transport = { close() {}, async request(route) {
    if (route !== "/v1/feedback/stats" || !reply) throw new Error("cloud_http_404");
    return reply;
  } };
  const controller = createFeedbackController({ rootDir: root, config: { enabled: true }, version: "1.0.0", buildId: "t", safeStorage, transport, identity: () => null });
  try {
    assert.equal(await controller.publicStats(), null, "an older server without the counts shows no board");
    reply = { total: 3, people: 2, statuses: { pending: 1, resolved: 2, extra: 9 }, days: [{ date: "2026-11-30", count: 3 }, { date: "bad", count: 1 }],
      ranking: [{ nickname: "深圳王总", avatarSeed: "0123456789ab", count: 2, installId: "leak" }, { nickname: "<b>坏名字</b>", count: 1 }, { nickname: "稳重的技术员·69", count: 1 }] };
    const stats = await controller.publicStats();
    assert.deepEqual(stats.statuses, { pending: 1, in_progress: 0, resolved: 2 });
    assert.deepEqual(stats.days, [{ date: "2026-11-30", count: 3 }]);
    assert.deepEqual(stats.ranking, [{ nickname: "深圳王总", count: 2, avatarSeed: "0123456789ab" }, { nickname: "稳重的技术员·69", count: 1 }], "only public names and counts");
    reply = null;
    const stale = await controller.publicStats();
    assert.equal(stale.total, 3, "a failed refresh keeps the last numbers");
    assert.equal(stale.error, "stale");
  } finally { controller.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}

// The whole way from the page: what the customer attached must reach the controller and be announced to the server.
// Any field the controller reads but the preload drops fails here.
async function preloadCheck() {
  const { createFeedbackApi } = require("./feedback-preload.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "feedback-preload-"));
  const posted = [];
  const network = { request: async (route, options = {}) => {
    posted.push({ route, body: options.body });
    if (route === "/v1/feedback") return { id: options.body.id, status: "pending", receivedAt: 1, updatedAt: 1 };
    if (route === "/v1/feedback/images") return { ok: true, index: options.body.index };
    if (route.endsWith("&index=2")) throw Object.assign(new Error("cloud_http_404"), { code: "cloud_http_404" });
    if (route.endsWith("&index=3")) throw Object.assign(new Error("cloud_timeout"), { code: "cloud_timeout" });
    if (route.startsWith("/v1/feedback/public/image")) return { jpg: route.endsWith("index=0") ? "/9j/4AAB" : "PHN2Zy8+" };
    throw Object.assign(new Error("not_found"), { code: "not_found" });
  } };
  const controller = createFeedbackController({ rootDir: root, transport: network, version: "1.0.0", buildId: "x",
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from(value), decryptString: (value) => value.toString() } });
  try {
    const api = createFeedbackApi({ invoke: async (channel, value) => JSON.parse(JSON.stringify(await controller[channel.split(":")[1]](value))), on() {}, removeListener() {} });
    const jpg = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
    const draft = { ...controller.status().draft, text: "这个报错怎么处理", images: [jpg, jpg], context: { module: "social_publish", taskId: "", page: "publish" } };
    await api.saveDraft({ ...draft, images: [] });
    await api.submit(draft);
    for (let i = 0; i < 100 && posted.filter((item) => item.route === "/v1/feedback/images").length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const sent = posted.find((item) => item.route === "/v1/feedback").body;
    assert.equal(sent.images, 2, "客户贴的截图张数要报给服务器");
    assert.equal(sent.context.page, "publish", "在哪个页面吐槽的要带上");
    assert.deepEqual(posted.filter((item) => item.route === "/v1/feedback/images").map((item) => item.body.index), [0, 1], "每张截图都真的传了");
    // 大家的声音里看截图：只收 JPEG，编号不对不发请求。
    assert.equal(await api.publicImage(draft.id, 0), "data:image/jpeg;base64,/9j/4AAB");
    assert.equal(await api.publicImage(draft.id, 1), null);
    assert.deepEqual(await Promise.all([3, 2, 0].map((index) => api.publicImage(draft.id, index))), [null, "", "data:image/jpeg;base64,/9j/4AAB"], "超时能再试，没了的不再试，一张失败不挡后面的");
    const before = posted.length;
    assert.equal(await api.publicImage("../x", 0), null); assert.equal(await api.publicImage(draft.id, 9), null); assert.equal(posted.length, before);
  } finally { controller.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}

main().then(preloadCheck).then(nicknameCheck).then(statsCheck).then(() => console.log("feedback nickname and stats self-check passed")).catch((error) => { console.error(error); process.exitCode = 1; });
