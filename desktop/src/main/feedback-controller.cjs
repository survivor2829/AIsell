const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { createTransport } = require("./cloud-transport.cjs");
const { token, UUID } = require("../shared/cloud-contract.cjs");
const { reportEntry } = require("../shared/cloud-report.cjs");
const { RELATED_MODULES } = require("./failure-capsule.cjs");

const CATEGORIES = new Set(["problem", "suggestion", "experience"]);
const STATUSES = new Set(["pending", "in_progress", "resolved"]);
const MAX_ATTEMPTS = 5;
// Screenshots pasted into 吐槽 (user 2026-11-09). The page turns each into a JPEG before it gets here.
const MAX_IMAGES = 4, MAX_IMAGE_BYTES = 1024 * 1024;
const JPEG_DATA_URL = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/;
const freshDraft = () => ({ id: crypto.randomUUID(), text: "", category: "problem", includeDiagnostics: true, visibility: "public", context: null, images: [] });
const validationError = (message) => Object.assign(new Error(message), { code: "feedback_validation" });
const errorFor = (code) => ({
  cloud_http_400: "反馈内容未被服务端接受，已保留在本机。",
  cloud_http_403: "当前反馈服务暂不接受请求，已保留在本机。",
  cloud_http_404: "反馈服务尚未上线，内容已保留，服务上线后可重新发送。",
  cloud_http_409: "该反馈编号已存在且内容不一致，已停止重试，请导出诊断后联系支持。",
  feedback_secure_storage: "Windows 安全存储暂不可用，请在原 Windows 账户下重新打开软件。",
  feedback_receipt_invalid: "未收到有效提交回执，反馈仍保留在本机。",
  feedback_unavailable: "当前版本尚未连接反馈服务，内容已保留在本机。"
}[code] || "暂时无法连接，内容已保留在本机；自动重试结束后可手动重新发送。");

// Custom nickname (user 2026-11-29): one per computer, shown in 大家的声音 and searchable by the developer.
// The same rules as server/maintenance/feedback.py normalize_nickname; the server has the final say.
const NICKNAME = /^[一-鿿A-Za-z0-9]{2,12}$/u;
const NICKNAME_BLOCKED = ["官方", "管理员", "客服", "小玺", "开发者", "傻逼", "煞笔", "操你", "草泥马", "尼玛", "妈的", "他妈", "fuck", "shit"];
const PUBLIC_NICKNAME = /^(?:[一-鿿]{2,10}·\d{1,2}|[一-鿿A-Za-z0-9]{2,12})$/u;
function cleanNickname(value) {
  const nickname = String(value ?? "").normalize("NFKC").trim();
  if (!nickname) throw validationError("请填写昵称。");
  if (Array.from(nickname).length < 2 || Array.from(nickname).length > 12) throw validationError("昵称要 2～12 个字。");
  if (!NICKNAME.test(nickname)) throw validationError("昵称只能用中文、英文字母和数字。");
  if (/\d{7}/.test(nickname)) throw validationError("昵称里不要写手机号。");
  if (NICKNAME_BLOCKED.some((word) => nickname.toLowerCase().includes(word))) throw validationError("这个昵称不能用，换一个吧。");
  return nickname;
}
const takenMessage = (nickname) => `「${nickname}」已经有人用了，换一个吧。`;

function cleanContext(value) {
  if (!value || typeof value !== "object") return null;
  const module = token(value.module), taskId = token(value.taskId), page = token(value.page);
  // `page` is the screen the feedback came from (the 吐槽 button on every page); `module` picks its logs.
  return module || taskId || page ? { module, taskId, ...(page ? { page } : {}) } : null;
}
function cleanImages(value) {
  const images = Array.isArray(value) ? value : [];
  if (images.length > MAX_IMAGES) throw validationError("最多附带 4 张截图。");
  for (const image of images) {
    const match = typeof image === "string" && JPEG_DATA_URL.exec(image);
    if (!match || Buffer.byteLength(match[1], "base64") > MAX_IMAGE_BYTES) throw validationError("截图格式不对或太大，请换一张再试。");
  }
  return images.slice();
}
function validateInput(value, allowEmpty = false) {
  if (!value || typeof value !== "object" || !UUID.test(value.id || "")) throw validationError("反馈草稿已失效，请重新打开吐槽中心。");
  const text = typeof value.text === "string" ? value.text : "";
  if (Array.from(text).length > 2000 || (!allowEmpty && !text.trim())) throw validationError("请填写 1～2000 字的反馈内容。");
  if (!CATEGORIES.has(value.category)) throw validationError("请选择反馈类型。");
  // Diagnostics always go with the feedback; customers are not asked about them (user 2026-11-09).
  return { id: value.id, text: allowEmpty ? text : text.trim(), category: value.category,
    visibility: value.visibility === "private" ? "private" : "public", includeDiagnostics: true, context: cleanContext(value.context),
    images: cleanImages(value.images) };
}
function fingerprint(value, schema = 2) {
  const images = (value.images || []).map((image) => crypto.createHash("sha256").update(image).digest("hex"));
  return crypto.createHash("sha256").update(JSON.stringify({ text: value.text, category: value.category,
    includeDiagnostics: value.includeDiagnostics, context: value.context, ...(schema === 2 ? { visibility: value.visibility } : {}),
    ...(images.length ? { images } : {}) })).digest("hex");
}
function validReceipt(value, id) {
  return value?.id === id && STATUSES.has(value.status) && Number.isSafeInteger(value.receivedAt)
    && value.receivedAt > 0 && Number.isSafeInteger(value.updatedAt) && value.updatedAt >= value.receivedAt;
}

function receiptView(value) {
  return { id: value.id, status: value.status, receivedAt: value.receivedAt, updatedAt: value.updatedAt,
    ...(value.visibility === "public" || value.visibility === "private" ? { visibility: value.visibility } : {}),
    hidden: value.hidden === true, officialReply: typeof value.officialReply === "string" ? value.officialReply.slice(0, 4000) : "" };
}
// Counts behind 大家的声音 (2026-11-30): numbers and public names only, checked before the page sees them.
const count = (value) => Number.isSafeInteger(value) && value >= 0;
function statsView(value) {
  if (!count(value?.total) || !count(value.people) || !Array.isArray(value.days) || value.days.length > 60
    || !Array.isArray(value.ranking) || typeof value.statuses !== "object" || !value.statuses) throw new Error("feedback_stats_invalid");
  const statuses = {};
  for (const name of ["pending", "in_progress", "resolved"]) statuses[name] = count(value.statuses[name]) ? value.statuses[name] : 0;
  const days = value.days.filter((day) => /^\d{4}-\d{2}-\d{2}$/u.test(day?.date) && count(day.count)).map((day) => ({ date: day.date, count: day.count }));
  // The server sends the top 100; anything beyond is cut here rather than dropping the whole board.
  const ranking = value.ranking.slice(0, 100).filter((person) => count(person?.count) && person.count > 0 && typeof person.nickname === "string" && PUBLIC_NICKNAME.test(person.nickname))
    .map((person) => ({ nickname: person.nickname, count: person.count, ...(/^[a-f0-9]{12}$/u.test(person.avatarSeed || "") ? { avatarSeed: person.avatarSeed } : {}) }));
  return { total: value.total, people: value.people, statuses, days, ranking };
}
function publicView(value) {
  if (!UUID.test(value?.id || "") || !validReceipt(value, value.id) || !CATEGORIES.has(value.category)
    || typeof value.text !== "string" || Array.from(value.text).length > 2000 || typeof value.createdAt !== "string") throw new Error("feedback_public_invalid");
  return { id: value.id, text: value.text, category: value.category, createdAt: value.createdAt,
    status: value.status, receivedAt: value.receivedAt, updatedAt: value.updatedAt,
    officialReply: typeof value.officialReply === "string" ? value.officialReply.slice(0, 4000) : "",
    // Anonymous face and nickname from the server (2026-11-18); nothing else about the person.
    ...(typeof value.avatarSeed === "string" && /^[a-f0-9]{12}$/u.test(value.avatarSeed) ? { avatarSeed: value.avatarSeed } : {}),
    ...(typeof value.nickname === "string" && PUBLIC_NICKNAME.test(value.nickname) ? { nickname: value.nickname } : {}),
    ...(Array.isArray(value.images) && value.images.length ? { images: value.images.filter((index) => Number.isInteger(index) && index >= 0 && index < 4).slice(0, 4) } : {}) };
}
function createFeedbackController({ rootDir, config, version, buildId, logger, safeStorage, transport, clock = Date.now,
  identity = () => null, relatedCapsules = () => [] }) {
  const filename = path.join(rootDir, "feedback", "state.json");
  let saved;
  try { saved = JSON.parse(fs.readFileSync(filename, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error("feedback_store_unreadable"); }
  if (saved && (![1, 2].includes(saved.schema) || !Array.isArray(saved.items))) throw new Error("feedback_store_invalid");
  let state = saved || { schema: 2, installId: crypto.randomUUID(), items: [], draft: freshDraft(), lastRefresh: "" };
  const imageFile = (id, index) => path.join(rootDir, "feedback", "images", id, index + ".jpg");
  if (state.schema === 1) state = { ...state, schema: 2, draft: { ...state.draft, visibility: "private" } };
  const network = transport || (config?.enabled ? createTransport(config) : null);
  // Pictures have their own connection, one at a time: they never hold up the list, a withdrawal or a submission.
  const pictures = transport || (config?.enabled ? createTransport(config) : null);
  let pictureTurn = Promise.resolve();
  let timer, stopped = false, flushing, refreshing, refreshError = "";
  const listeners = new Set();
  const commit = (next) => { writeJsonAtomic(filename, next, { mode: 0o600 }); state = next; };
  const updateItem = (id, patch) => commit({ ...state, items: state.items.map((item) => item.payload.id === id ? { ...item, ...patch } : item) });
  // A crash while sending is always retryable with the original immutable ID.
  for (const item of state.items) if (item.delivery === "sending") {
    item.delivery = item.attempts >= MAX_ATTEMPTS ? "failed" : "queued";
    item.error = errorFor("feedback_receipt_invalid");
  }
  commit(state);
  let community = { items: [], total: 0, offset: 0, lastRefresh: "", error: "" };
  let snapshotSequence = 0;
  function nicknameView() {
    const nickname = state.nickname || {};
    // Asked once per version until the computer has a name; 「以后再说」 waits for the next update.
    return { value: nickname.value || "", pending: nickname.sync === "pending", error: nickname.error || "",
      prompt: Boolean(network) && !nickname.value && nickname.promptedVersion !== version };
  }
  function status() {
    return { snapshotSequence: ++snapshotSequence, enabled: Boolean(network), nickname: nicknameView(), community: structuredClone(community), draft: structuredClone(state.draft), lastRefresh: state.lastRefresh,
      refreshError, items: state.items.slice().reverse().map((item) => ({
        id: item.payload.id, text: item.payload.text, category: item.payload.category,
        context: structuredClone(item.payload.context), createdAt: item.payload.createdAt, includeDiagnostics: item.includeDiagnostics,
        diagnosticCount: item.payload.diagnostics.length, imageCount: item.payload.images || 0, delivery: item.delivery,
        visibility: item.receipt?.visibility || item.payload.visibility || "private", hidden: item.receipt?.hidden === true, officialReply: item.receipt?.officialReply || "", status: item.receipt?.status || null, receivedAt: item.receipt?.receivedAt || null,
        updatedAt: item.receipt?.updatedAt || null, error: item.error || "", retryable: item.errorCode !== "cloud_http_409"
      })) };
  }
  function notify() { for (const listener of listeners) { try { listener(status()); } catch {} } }
  function saveDraft(payload) {
    const draft = { ...validateInput(payload, true), images: [] };
    // Ignore delayed saves from a draft that has already been submitted.
    if (draft.id === state.draft.id) commit({ ...state, draft });
    return status();
  }
  function encrypt(value) {
    if (!safeStorage?.isEncryptionAvailable?.()) throw Object.assign(new Error("feedback_secure_storage"), { code: "feedback_secure_storage" });
    return safeStorage.encryptString(value).toString("base64");
  }
  function decrypt(item) {
    try {
      if (!safeStorage?.isEncryptionAvailable?.()) throw new Error();
      const value = safeStorage.decryptString(Buffer.from(item.secret, "base64"));
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error();
      return value;
    } catch { throw Object.assign(new Error("feedback_secure_storage"), { code: "feedback_secure_storage" }); }
  }
  // The maintenance identity lets the server join this feedback to the automatic reports and
  // failure capsules of the same computer.
  function currentInstallId() { return maintenanceInstallId() || state.installId; }
  // Sends the pending nickname. Resolves true when the server took it; a name someone else holds
  // is reported and the previous name kept; anything else stays pending for the next attempt.
  // The name must be filed under the maintenance identity (the ID on this computer's capsules and
  // reports); until that identity is up, a pending name simply waits for the next flush.
  function maintenanceInstallId() {
    try { const shared = identity(); return UUID.test(shared?.installId || "") ? shared.installId : ""; } catch { return ""; }
  }
  const SECURE_STORAGE_MESSAGE = "Windows 安全存储暂不可用，昵称没有保存；请在原 Windows 账户下重新打开软件。";
  function refuseNickname(message) {
    const nickname = state.nickname || {};
    // A computer left without any name is asked again.
    commit({ ...state, nickname: { ...nickname, value: nickname.confirmed || "", sync: nickname.confirmed ? "sent" : "", error: message,
      ...(nickname.confirmed ? {} : { promptedVersion: "" }) } });
    throw validationError(message);
  }
  async function syncNickname() {
    const pending = state.nickname;
    if (!network || stopped || pending?.sync !== "pending") return false;
    const installId = maintenanceInstallId();
    if (!installId) return false;
    try {
      let token;
      try { token = decrypt(pending); } catch { refuseNickname(SECURE_STORAGE_MESSAGE); }
      const result = await network.request("/v1/nickname", { body: { installId, nickname: pending.value, token } });
      const accepted = typeof result?.nickname === "string" ? result.nickname : pending.value;
      // The server now holds this name even when a newer one was typed meanwhile.
      const current = state.nickname || {};
      commit({ ...state, nickname: current.value === pending.value
        ? { ...current, value: accepted, confirmed: accepted, sync: "sent", error: "" }
        : { ...current, confirmed: accepted } });
      return current.value === pending.value;
    } catch (error) {
      if (error?.code === "feedback_validation") throw error;
      const code = String(error?.code || error?.message || "");
      if (state.nickname?.value !== pending.value) return false;
      if (/cloud_http_(?:400|403|409)$/.test(code)) {
        refuseNickname(code.endsWith("409") ? takenMessage(pending.value) : code.endsWith("400") ? "这个昵称不能用，换一个吧。"
          : "这台电脑的昵称暂时改不了，请联系客服帮你重置。");
      }
      return false;
    } finally { notify(); }
  }
  async function setNickname(raw) {
    const value = cleanNickname(raw);
    const current = state.nickname || {};
    if (current.value === value && current.sync === "sent") return status();
    // One secret per computer, chosen at the first claim; only it may rename this computer later.
    let secret = current.secret;
    if (!secret) { try { secret = encrypt(crypto.randomBytes(32).toString("hex")); } catch { throw validationError(SECURE_STORAGE_MESSAGE); } }
    commit({ ...state, nickname: { ...current, value, secret, sync: "pending", error: "" } });
    await syncNickname();
    // Accepted, or kept to send when the server can be reached: either way this version has asked.
    commit({ ...state, nickname: { ...state.nickname, promptedVersion: version } });
    notify();
    return status();
  }
  function dismissNicknamePrompt() {
    commit({ ...state, nickname: { ...(state.nickname || {}), promptedVersion: version } });
    notify(); return status();
  }
  function snapshot(input) {
    const evidence = input.includeDiagnostics ? require('./failure-evidence.cjs').readFailureEvidence(rootDir)
      .filter(entry => clock() - Date.parse(entry.ts) >= 0 && clock() - Date.parse(entry.ts) < 86400000) : [];
    const all = input.includeDiagnostics ? [...evidence, ...(logger?.readRecent?.(200) || [])]
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)) : [];
    const relatedModuleSet = input.context?.module
      ? new Set([input.context.module, ...((Object.hasOwn(RELATED_MODULES, input.context.module) ? RELATED_MODULES[input.context.module] : []) || [])])
      : null;
    const failures = all.filter((entry) => ["warn", "error", "fatal"].includes(entry.level)
      && (!relatedModuleSet || relatedModuleSet.has(entry.module)));
    const relatedTraces = new Set(failures.map(entry => entry.trace_id).filter(Boolean));
    // Empty scans can still explain a slow or missed reply. Keep a bounded
    // sample from the latest reply run; reportEntry still strips private data.
    const scanEvents = all.filter(entry => entry.module === "auto_reply"
      && (!input.context?.module || input.context.module === "auto_reply")
      && entry.level === "info"
      && ["scan_observation", "start_requested", "started", "prime_deferred"].includes(entry.event));
    const recentScans = scanEvents.filter(entry => entry.trace_id === scanEvents[0]?.trace_id).slice(0, 6);
    const related = all.filter(entry => failures.includes(entry)
      || (entry.level === "info" && relatedTraces.has(entry.trace_id)));
    const priority = evidence.filter(entry => !relatedModuleSet
      || relatedModuleSet.has('wechat_adapter') || relatedTraces.has(entry.trace_id)).slice(0, 8);
    const selected = new Set([...priority, ...recentScans,
      ...related.filter(entry => !recentScans.includes(entry) && !priority.includes(entry)).slice(0, 20 - recentScans.length - priority.length)]);
    const installId = currentInstallId();
    const diagnostics = all.filter(entry => selected.has(entry))
      .map((entry) => reportEntry(entry, { installId })).filter(Boolean).slice(0, 20);
    let capsules = [];
    if (input.includeDiagnostics) {
      try { capsules = relatedCapsules({ module: input.context?.module || "", taskId: input.context?.taskId || "" }).filter(id => UUID.test(id)).slice(0, 5); } catch {}
    }
    return { schema: 2, visibility: input.visibility, id: input.id, text: input.text, category: input.category,
      createdAt: new Date(clock()).toISOString(), context: { ...(input.context || {}), ...(capsules.length ? { capsules } : {}) }, diagnostics,
      ...(input.images?.length ? { images: input.images.length } : {}),
      client: { schema: 1, appId: config?.appId || "com.aihuoke.desktop.test", channel: config?.channel || "test",
        installId, version, buildId: token(buildId), platform: process.platform,
        arch: process.arch, osRelease: token(os.release()) } };
  }
  async function flushQueue() {
    if (!network || stopped) return status();
    // A nickname chosen while offline (or before the server knew nicknames) goes out with the queue.
    try { await syncNickname(); } catch { /* reported in the nickname's own error */ }
    for (const queued of state.items) {
      if (stopped) break;
      const item = state.items.find((value) => value.payload.id === queued.payload.id);
      // A persisted sending item can remain after its acknowledgement could not be saved.
      if (!["queued", "sending"].includes(item.delivery) || item.retryAt > clock()) continue;
      if (item.attempts >= MAX_ATTEMPTS) {
        updateItem(item.payload.id, { delivery: "failed", errorCode: "feedback_receipt_invalid", error: errorFor("feedback_receipt_invalid") });
        notify(); continue;
      }
      const attempts = item.attempts + 1;
      const retryAt = clock() + Math.min(300_000, 15_000 * 2 ** (attempts - 1));
      // Never send a snapshot or token until the exact retry state is durable.
      updateItem(item.payload.id, { delivery: "sending", attempts, retryAt }); notify();
      let patch;
      try {
        const receiptToken = decrypt(item);
        const receipt = await network.request("/v1/feedback", { body: { ...item.payload, receiptToken } });
        if (stopped) break;
        if (!validReceipt(receipt, item.payload.id)) throw Object.assign(new Error("feedback_receipt_invalid"), { code: "feedback_receipt_invalid" });
        if (item.payload.images) updateItem(item.payload.id, { receipt: receiptView(receipt) });
        // Then the screenshots, one by one; a retry starts from the first one not yet received.
        for (let index = state.items.find((value) => value.payload.id === item.payload.id).imagesSent || 0; index < (item.payload.images || 0); index += 1) {
          let jpg = "";
          try { jpg = fs.readFileSync(imageFile(item.payload.id, index)).toString("base64"); } catch { /* A screenshot removed from disk is skipped. */ }
          if (jpg) {
            try { await network.request("/v1/feedback/images", { body: { id: item.payload.id, receiptToken, index, jpg }, timeoutMs: 120_000 }); }
            catch (error) {
              // A picture the server will never take must not hold back the words it already has.
              if (!/cloud_http_(?:400|404|413|422)$/.test(String(error?.code || error?.message || ""))) throw error;
            }
          }
          if (stopped) break;
          updateItem(item.payload.id, { imagesSent: index + 1 });
        }
        if (stopped) break;
        // Delivered: the copies on this computer are no longer needed.
        if (item.payload.images) fs.rmSync(path.dirname(imageFile(item.payload.id, 0)), { recursive: true, force: true });
        patch = { receipt: receiptView(receipt),
          delivery: "sent", error: "", errorCode: "", retryAt: 0 };
      } catch (error) {
        if (stopped) break;
        const code = String(error?.code || error?.message || "");
        const terminal = /cloud_http_(?:400|401|403|404|409|413|422)$/.test(code) || code === "feedback_secure_storage";
        patch = { errorCode: code, error: errorFor(code), delivery: terminal || attempts >= MAX_ATTEMPTS ? "failed" : "queued", retryAt };
      }
      updateItem(item.payload.id, patch); notify();
    }
    return status();
  }
  function flush() {
    if (flushing) return flushing;
    flushing = flushQueue().finally(() => { flushing = undefined; });
    return flushing;
  }
  async function submit(payload) {
    const input = validateInput(payload);
    let item = state.items.find((candidate) => candidate.payload.id === input.id);
    if (item) {
      if (item.inputHash !== fingerprint(input, item.payload.schema)) throw validationError("该反馈已经提交，请在新的草稿中填写补充内容。");
    } else {
      if (input.id !== state.draft.id) throw validationError("反馈草稿已失效，请重新打开吐槽中心。");
      // Preserve the last keystrokes even when secure credential storage fails.
      commit({ ...state, draft: { ...input, images: [] } });
      const secret = encrypt(crypto.randomBytes(32).toString("hex"));
      // The screenshots live beside the queue, not inside it: the queue file stays small.
      input.images.forEach((image, index) => {
        fs.mkdirSync(path.dirname(imageFile(input.id, index)), { recursive: true });
        fs.writeFileSync(imageFile(input.id, index), Buffer.from(JPEG_DATA_URL.exec(image)[1], "base64"));
      });
      item = { payload: snapshot(input), secret, inputHash: fingerprint(input), includeDiagnostics: input.includeDiagnostics,
        delivery: network ? "queued" : "failed", attempts: 0, retryAt: 0, errorCode: network ? "" : "feedback_unavailable",
        error: network ? "" : errorFor("feedback_unavailable") };
      commit({ ...state, items: [...state.items, item], draft: freshDraft() }); notify();
    }
    // Persist and return immediately; only a server receipt marks the item sent.
    void flush().catch(() => {});
    return status();
  }
  async function retry(id) {
    const item = state.items.find((candidate) => candidate.payload.id === id);
    if (!item || item.delivery === "sent" || item.delivery === "sending" || item.errorCode === "cloud_http_409") return status();
    if (!network) return status();
    updateItem(id, { delivery: "queued", attempts: 0, retryAt: 0, error: "", errorCode: "" }); notify();
    void flush().catch(() => {});
    return status();
  }
  async function refreshStatuses() {
    if (!network || stopped) return status();
    const sent = state.items.filter((item) => item.delivery === "sent");
    const receipts = new Map();
    try {
      for (let offset = 0; offset < sent.length; offset += 100) {
        const chunk = sent.slice(offset, offset + 100);
        const result = await network.request("/v1/feedback/status", { body: { items: chunk.map((item) => ({ id: item.payload.id, receiptToken: decrypt(item) })) } });
        if (stopped) return status();
        if (!Array.isArray(result?.items) || result.items.length !== chunk.length
          || !chunk.every((item) => result.items.filter((receipt) => validReceipt(receipt, item.payload.id)).length === 1)) {
          throw new Error("feedback_status_invalid");
        }
        for (const item of chunk) {
          const receipt = result.items.find((value) => value.id === item.payload.id);
          if (receipt.receivedAt !== item.receipt.receivedAt || (receipt.updatedAt === item.receipt.updatedAt && receipt.status !== item.receipt.status)) throw new Error("feedback_status_invalid");
          if (receipt.updatedAt > item.receipt.updatedAt) receipts.set(item.payload.id, receiptView(receipt));
        }
      }
      commit({ ...state, lastRefresh: new Date(clock()).toISOString(), items: state.items.map((item) => {
        const receipt = receipts.get(item.payload.id);
        return receipt && receipt.updatedAt > item.receipt.updatedAt ? { ...item, receipt } : item;
      }) });
      refreshError = "";
    } catch { refreshError = "暂时无法更新处理进度，下面保留最近一次状态。"; }
    notify(); return status();
  }
  function refresh() {
    if (refreshing) return refreshing;
    refreshing = refreshStatuses().finally(() => { refreshing = undefined; });
    return refreshing;
  }
  async function publicList(offset = 0) {
    offset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    try {
      if (!network) throw new Error("offline");
      const result = await network.request("/v1/feedback/public?offset=" + offset + "&limit=30");
      if (!Array.isArray(result?.items) || result.items.length > 30 || !Number.isSafeInteger(result.total) || result.total < 0) throw new Error("invalid");
      const items = result.items.map(publicView);
      community = { items, total: result.total, offset, lastRefresh: new Date(clock()).toISOString(), error: "" };
    } catch { community = { ...community, error: "暂时无法刷新公开反馈，保留最近一次内容；请稍后重试。" }; }
    notify(); return status();
  }
  // One screenshot of a public post, as a data URL; "" when it is gone for good, null when it can be tried again.
  async function publicImage(value) {
    const id = String(value?.id || ""), index = value?.index;
    if (!pictures || stopped || !UUID.test(id) || !Number.isInteger(index) || index < 0 || index > 3) return null;
    const turn = pictureTurn;
    let done;
    pictureTurn = new Promise((resolve) => { done = resolve; });
    await turn;
    try {
      if (stopped) return null;
      const { jpg } = await pictures.request(`/v1/feedback/public/image?id=${id}&index=${index}`, { maxBytes: 3 * 1024 * 1024, timeoutMs: 120_000 });
      return typeof jpg === "string" && jpg.startsWith("/9j/") && /^[A-Za-z0-9+/]+={0,2}$/u.test(jpg) ? "data:image/jpeg;base64," + jpg : null;
    } catch (error) { return /cloud_http_404$/u.test(String(error?.code || error?.message || "")) ? "" : null; }
    finally { done(); }
  }
  let communityStats = null;
  async function publicStats() {
    try {
      if (!network) throw new Error("offline");
      communityStats = { ...statsView(await network.request("/v1/feedback/stats")), lastRefresh: new Date(clock()).toISOString(), error: "" };
    } catch { communityStats = communityStats ? { ...communityStats, error: "stale" } : null; }
    return communityStats;
  }
  async function withdraw(id) {
    const item = state.items.find((value) => value.payload.id === id);
    if (!item || item.delivery !== "sent" || (item.receipt?.visibility || item.payload.visibility) !== "public") return status();
    if (!network) throw validationError("暂时无法撤回公开，请连接网络后重试。");
    const receipt = await network.request("/v1/feedback/visibility", { body: { id, receiptToken: decrypt(item), visibility: "private" } });
    if (!validReceipt(receipt, id) || receipt.visibility !== "private") throw new Error("feedback_receipt_invalid");
    const current = state.items.find(value => value.payload.id === id);
    if (receipt.receivedAt !== current.receipt.receivedAt) throw new Error("feedback_receipt_invalid");
    if (receipt.updatedAt > current.receipt.updatedAt) updateItem(id, { receipt: receiptView(receipt) });
    community = { ...community, total: Math.max(0, community.total - (community.items.some((value) => value.id === id) ? 1 : 0)), items: community.items.filter((value) => value.id !== id) };
    notify(); return status();
  }
  function start() {
    if (timer || stopped || !network) return;
    void flush().catch(() => {});
    timer = setInterval(() => void flush().catch(() => {}), 15_000); timer.unref?.();
  }
  function stop() { stopped = true; clearInterval(timer); network?.close?.(); if (pictures !== network) pictures?.close?.(); }
  return { status, submit, retry, refresh, publicList, publicImage, publicStats, withdraw, saveDraft, setNickname, dismissNicknamePrompt, start, stop, flush,
    onUpdate(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}
module.exports = { createFeedbackController };
