const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");

const PREFIX = "/v1/provider-gateway";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const VERSION_PATTERN = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/u;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SESSION_TIMEOUT_MS = 20_000;
const BILLING_JOB_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const BILLING_FEATURES = new Set(["mix", "product_video", "digital_human", "product_detail", "wechat", "geo", "writing", "other"]);
// 算力: requests made inside withBillingJob carry the video's job id, so the gateway can
// hold their charges until the video is settled (charged on success, free on failure).
const billingScope = new AsyncLocalStorage();
function withBillingJob(job, feature, fn) {
  if (!BILLING_JOB_PATTERN.test(String(job || ""))) return fn();
  return billingScope.run({ job: String(job), feature: BILLING_FEATURES.has(feature) ? feature : "other" }, fn);
}
function withBillingFeature(feature, fn) {
  return billingScope.run({ job: "", feature: BILLING_FEATURES.has(feature) ? feature : "other" }, fn);
}

function createError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sanitizeCapabilities(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const [key, enabled] of Object.entries(value)) {
    if (/^[a-z0-9_-]{1,64}$/iu.test(key) && typeof enabled === "boolean") result[key] = enabled;
  }
  return result;
}

// Whether a request body carries a stored-prompt token (src/shared/prompt-ref.cjs); JSON may escape the bracket.
function bodyNamesPrompts(body) {
  if (body === undefined || body === null) return false;
  const text = typeof body === "string" ? body : Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body).toString("utf8") : "";
  return text.includes("xiaoxi-prompt:");
}

function validGatewayHealth(payload) {
  return Boolean(payload?.ok === true
    && payload.service === "provider-gateway"
    && payload.schema === 1);
}

function validateOrigin(value) {
  try {
    const origin = new URL(String(value || "").trim());
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return "";
    return origin.origin;
  } catch {
    return "";
  }
}

function normalizeResponse(result) {
  const status = Number(result?.status);
  const body = typeof result?.body === "string" ? result.body : Buffer.from(result?.body || "").toString("utf8");
  return {
    ok: Number.isInteger(status) && status >= 200 && status < 300,
    status: Number.isInteger(status) ? status : 0,
    headers: result?.headers || {},
    async json() {
      return JSON.parse(body);
    },
    async text() {
      return body;
    }
  };
}

function withBodyLength(headers, body) {
  const result = { ...(headers || {}) };
  if (body === null || body === undefined || Object.keys(result).some((key) => key.toLowerCase() === "content-length")) {
    return result;
  }
  let length = null;
  if (Buffer.isBuffer(body)) length = body.byteLength;
  else if (typeof body === "string") length = Buffer.byteLength(body);
  else if (ArrayBuffer.isView(body)) length = body.byteLength;
  else if (body instanceof ArrayBuffer) length = body.byteLength;
  if (length !== null) result["Content-Length"] = String(length);
  return result;
}

function defaultRequest({ url, method = "GET", headers = {}, body = null, timeoutMs = SESSION_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, agent, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createError("ABORT_ERR", "request aborted"));
      return;
    }
    const target = new URL(url);
    const requestHeaders = withBodyLength(headers, body);
    const request = https.request(target, {
      agent,
      method,
      headers: requestHeaders,
      timeout: timeoutMs
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(createError("GATEWAY_RESPONSE_TOO_LARGE"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
      response.once("error", reject);
    });
    const abort = () => request.destroy(createError("ABORT_ERR", "request aborted"));
    signal?.addEventListener?.("abort", abort, { once: true });
    request.setTimeout(timeoutMs, () => request.destroy(createError("GATEWAY_TIMEOUT")));
    request.once("error", reject);
    request.once("close", () => signal?.removeEventListener?.("abort", abort));
    if (body !== null && body !== undefined) request.write(body);
    request.end();
  });
}

function createProviderGatewayClient(options = {}) {
  const config = options.config || {};
  const enabled = config.enabled === true;
  const origin = validateOrigin(config.origin);
  const requestImpl = options.requestImpl || defaultRequest;
  const agent = options.agent || new https.Agent({
    ca: config.caPem || undefined,
    keepAlive: true,
    maxSockets: 3
  });
  const ownAgent = !options.agent;
  let token = "";
  let expiresAt = "";
  let capabilities = {};
  let code = enabled && !origin ? "GATEWAY_ORIGIN_INVALID" : "";
  let initialization = null;
  let closed = false;

  function sessionReady() { return Boolean(token && !closed && Date.parse(expiresAt) > Date.now() + 30_000); }

  function status() {
    return {
      enabled,
      ready: sessionReady(),
      expiresAt,
      capabilities: { ...capabilities },
      code
    };
  }

  function endpoint(pathname) {
    const suffix = String(pathname || "");
    if (!origin || !suffix.startsWith("/") || suffix.includes("://") || suffix.includes("\\") || !/^\/[A-Za-z0-9._/?=&:%-]+$/u.test(suffix)) {
      throw createError("GATEWAY_ROUTE_INVALID");
    }
    return `${origin}${PREFIX}${suffix}`;
  }

  function requestHeaders() {
    if (!sessionReady()) throw createError("GATEWAY_SESSION_REQUIRED", "统一 AI 服务授权会话不可用。");
    return { Authorization: `Bearer ${token}` };
  }

  async function begin() {
    if (!enabled) return status();
    if (!origin) return status();
    if (closed) return { ...status(), code: "GATEWAY_CLOSED" };
    const device = options.accountStore?.credentials?.();
    if (device?.deviceToken) return openSession({ deviceToken: device.deviceToken });
    let licenseCode;
    try {
      licenseCode = String(options.licenseStore?.readCode?.() || "").trim();
    } catch (error) {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = String(error?.code || "license_required") === "license_required"
        ? "GATEWAY_LICENSE_REQUIRED"
        : "GATEWAY_LICENSE_UNAVAILABLE";
      return status();
    }
    if (!licenseCode) {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_LICENSE_REQUIRED";
      return status();
    }
    return openSession({ licenseCode });
  }

  // One session request for every credential kind: device token, phone + password, or license.
  async function openSession(credential) {
    const healthResponse = normalizeResponse(await requestImpl({
      url: endpoint("/health"),
      method: "GET",
      headers: { Accept: "application/json" },
      body: null,
      timeoutMs: SESSION_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      agent
    }));
    if (!healthResponse.ok) {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_CONTRACT_MISMATCH";
      return status();
    }
    let health;
    try {
      health = await healthResponse.json();
    } catch {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_CONTRACT_MISMATCH";
      return status();
    }
    if (!validGatewayHealth(health)) {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_CONTRACT_MISMATCH";
      return status();
    }
    const response = normalizeResponse(await requestImpl({
      url: endpoint("/session"),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...credential,
        appId: String(options.appId || ""),
        channel: String(options.channel || ""),
        version: String(options.version || ""),
        buildId: IDENTIFIER_PATTERN.test(String(options.buildId || "")) ? String(options.buildId) : "",
        installId: UUID_PATTERN.test(String(options.installId || "")) ? String(options.installId) : ""
      }),
      timeoutMs: SESSION_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      agent
    }));
    if (!response.ok) {
      token = "";
      expiresAt = "";
      capabilities = {};
      let reason = "";
      try { reason = String((await response.json())?.error || ""); } catch { /* Only the status is known. */ }
      if (/^[a-z_]{1,64}$/u.test(reason) && reason.startsWith("account_") || reason === "device_invalid" || reason === "login_throttled") {
        options.accountStore?.reject?.(reason);
        code = `GATEWAY_${reason.toUpperCase()}`;
      } else {
        code = response.status === 401 ? "GATEWAY_LICENSE_REJECTED" : `GATEWAY_HTTP_${response.status || "UNKNOWN"}`;
      }
      return status();
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_RESPONSE_INVALID";
      return status();
    }
    if (!payload?.ok || typeof payload.token !== "string" || !TOKEN_PATTERN.test(payload.token)
      || typeof payload.expiresAt !== "string" || (!Number.isFinite(Date.parse(payload.expiresAt)) || Date.parse(payload.expiresAt) <= Date.now() + 30_000)) {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_RESPONSE_INVALID";
      return status();
    }
    token = payload.token;
    expiresAt = payload.expiresAt;
    capabilities = sanitizeCapabilities(payload.capabilities);
    code = "";
    if (payload.account) {
      try { options.accountStore?.remember?.({ deviceToken: payload.deviceToken, account: payload.account }); }
      catch { /* The session works; only "remember me" failed. */ }
    }
    return status();
  }

  // Phone + password from the login page. The password is sent once and never stored.
  async function login({ phone, password } = {}) {
    if (closed || !enabled || !origin) return { ...status(), code: status().code || "GATEWAY_DISABLED" };
    initialization = null;
    try {
      return await openSession({ phone: String(phone || "").trim(), password: String(password || "") });
    } catch {
      token = ""; expiresAt = ""; capabilities = {}; code = "GATEWAY_UNAVAILABLE";
      return status();
    }
  }

  // 免费体验 from the login page: the shared trial account, no password.
  async function loginDemo() {
    if (closed || !enabled || !origin) return { ...status(), code: status().code || "GATEWAY_DISABLED" };
    initialization = null;
    try {
      return await openSession({ demo: true });
    } catch {
      token = ""; expiresAt = ""; capabilities = {}; code = "GATEWAY_UNAVAILABLE";
      return status();
    }
  }

  // First-time setup of a converted license, or a password change, with the current session.
  async function updateAccount(action, body) {
    if (!["setup", "password"].includes(action)) throw createError("GATEWAY_ROUTE_INVALID");
    const response = normalizeResponse(await requestImpl({ url: endpoint(`/account/${action}`), method: "POST",
      headers: { ...requestHeaders(), "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body || {}),
      timeoutMs: SESSION_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, agent }));
    let payload = {};
    try { payload = await response.json(); } catch { /* Reported below. */ }
    if (!response.ok || payload?.ok !== true) return { ok: false, error: String(payload?.error || `http_${response.status}`) };
    try { options.accountStore?.remember?.({ account: payload.account }); } catch { /* Profile refresh only. */ }
    return { ok: true, account: payload.account };
  }

  // Account management (administrators). The ticket proves the password was typed recently; it stays here.
  let adminTicket = "", adminTicketUntil = 0;
  const adminUnlocked = () => Boolean(adminTicket && adminTicketUntil > Date.now() + 5000);
  function lockAdmin() { adminTicket = ""; adminTicketUntil = 0; }
  async function adminCall(method, suffix, body, extraHeaders = {}) {
    await initialize();
    const send = async () => normalizeResponse(await requestImpl({ url: endpoint(`/account/admin${suffix}`), method,
      headers: { ...requestHeaders(), ...extraHeaders, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? null : JSON.stringify(body), timeoutMs: SESSION_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, agent }));
    let response = await send();
    if (response.status === 401) {
      // Refused before anything ran: the session here is stale, so renew it once and ask again.
      const renewed = await initialize({ force: true });
      if (!renewed.ready) return { ok: false, error: "session_required" };
      response = await send();
    }
    let payload = {};
    try { payload = await response.json(); } catch { /* Reported below. */ }
    if (!response.ok || payload?.ok !== true) return { ok: false, error: String(payload?.error || `http_${response.status}`) };
    return payload;
  }
  async function adminUnlock(password) {
    lockAdmin();
    const result = await adminCall("POST", "/ticket", { password: String(password || "") });
    if (result.ok && typeof result.ticket === "string") {
      adminTicket = result.ticket;
      adminTicketUntil = Date.now() + Math.max(0, Number(result.expiresIn) || 0) * 1000;
      return { ok: true };
    }
    return result.ok ? { ok: false, error: "admin_response_invalid" } : result;
  }
  async function adminRequest(method, suffix, body) {
    if (!adminUnlocked()) { lockAdmin(); return { ok: false, error: "admin_ticket_required" }; }
    const result = await adminCall(method, suffix, body, { "X-Xiaoxi-Admin-Ticket": adminTicket });
    if (!result.ok && ["admin_ticket_required", "admin_required", "session_required"].includes(result.error)) lockAdmin();
    return result;
  }

  function initialize({ force = false, verify = false } = {}) {
    if (closed) return Promise.resolve(status());
    if (!force && ((!verify && sessionReady()) || !enabled || !origin)) return Promise.resolve(status());
    if (initialization) return initialization;
    initialization = Promise.resolve().then(async () => {
      if (!force && verify && sessionReady()) {
        const response = normalizeResponse(await requestImpl({url: endpoint('/capabilities'), method: 'GET',
          headers: {...requestHeaders(), Accept: 'application/json'}, body: null,
          timeoutMs: SESSION_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, agent}));
        if (response.ok) {
          const payload = await response.json();
          if (payload?.ok !== true || !payload.capabilities) throw createError('GATEWAY_RESPONSE_INVALID');
          capabilities = sanitizeCapabilities(payload.capabilities);
          return status();
        }
        if (response.status !== 401) throw createError('GATEWAY_UNAVAILABLE');
        // This metadata endpoint never invokes a paid provider. A rejected session can be renewed safely.
      }
      return begin();
    }).catch(() => {
      token = "";
      expiresAt = "";
      capabilities = {};
      code = "GATEWAY_UNAVAILABLE";
      return status();
    }).finally(() => {
      initialization = null;
    });
    return initialization;
  }

  async function fetchGateway(url, requestOptions = {}) {
    if (!origin || !String(url || "").startsWith(`${origin}${PREFIX}/`)) {
      throw createError("GATEWAY_ROUTE_INVALID", "统一 AI 服务地址无效。");
    }
    if (config.blockPaidCalls === true && String(requestOptions.method || 'GET').toUpperCase() !== 'GET'
        && !/\/volcengine\/voice-clone\/(?:list|status)$/u.test(new URL(url).pathname)) {
      throw createError('PAID_CALLS_DISABLED', '当前验收已禁止付费调用；请先核实费用并获得试片额度。');
    }
    const headers = {};
    const suppliedHeaders = requestOptions.headers || {};
    if (typeof suppliedHeaders.forEach === "function") suppliedHeaders.forEach((value, key) => { headers[key] = value; });
    else Object.assign(headers, suppliedHeaders);
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "authorization") delete headers[key];
    }
    // 运营发布文案库用自己的发布密钥，只能用在 /viral-library/ 下的发布路由，其他请求一律用客户授权会话。
    const operatorToken = String(requestOptions.operatorToken || "");
    if (operatorToken) {
      if (!/^\/viral-library\/(?:publish|structure|remove)$/u.test(new URL(url).pathname.slice(PREFIX.length))) throw createError("GATEWAY_ROUTE_INVALID", "统一 AI 服务地址无效。");
      headers.Authorization = `Bearer ${operatorToken}`;
    } else {
      await initialize();
      Object.assign(headers, requestHeaders());
      // Prompt wording lives on the server: a body naming stored prompts goes only to a gateway that puts them back.
      // An older or rolled-back gateway would pass the bare tokens to a paid model (and a reply without its rules
      // could reach a real WeChat contact), so the request is not sent.
      if (capabilities.prompt_library !== true && bodyNamesPrompts(requestOptions.body)) {
        throw createError("PROMPT_LIBRARY_UNAVAILABLE", "云端智能服务暂未就绪，请求没有发出，不会扣费；请稍后重试。");
      }
      const billing = billingScope.getStore();
      if (billing?.job) {
        headers["X-Xiaoxi-Billing-Job"] = billing.job;
        if (outboxReady()) headers["X-Xiaoxi-Billing-Protocol"] = "2";
      }
      if (billing?.feature && !headers["X-Xiaoxi-Billing-Feature"]) headers["X-Xiaoxi-Billing-Feature"] = billing.feature;
    }
    // Reports left from an earlier run or sign-in go out with the first request that works.
    if (!flushing && Date.now() - lastFlushAt > 10 * 60_000 && outboxFile && fs.existsSync(outboxFile)) void flushSettlements();
    const result = await requestImpl({
      url,
      method: String(requestOptions.method || "GET").toUpperCase(),
      headers,
      body: requestOptions.body ?? null,
      timeoutMs: Number(requestOptions.timeoutMs) || SESSION_TIMEOUT_MS,
      maxBytes: Number(requestOptions.maxBytes) || MAX_RESPONSE_BYTES,
      signal: requestOptions.signal,
      agent
    });
    return normalizeResponse(result);
  }

  // Settlements are saved before they are sent and removed only when the gateway confirms them, so a lost
  // reply, a restart or a new sign-in cannot turn a finished video into a free one.
  const outboxFile = String(options.billingOutboxFile || "");
  const OUTBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  let flushing = null, lastFlushAt = 0;
  // null: the file is there but cannot be read (it is then left alone, never overwritten).
  function readOutbox() {
    try {
      const value = JSON.parse(fs.readFileSync(outboxFile, "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch (error) { return error.code === "ENOENT" ? {} : null; }
  }
  function writeOutbox(value) {
    const temporary = `${outboxFile}.${randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(outboxFile), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(value));
    fs.renameSync(temporary, outboxFile);
  }
  let outboxWritable;
  // Protocol 2 tells the gateway this client will report the outcome; without a working file it does not say so.
  function outboxReady() {
    if (outboxWritable === undefined) {
      try { const value = readOutbox(); if (!outboxFile || !value) throw new Error("outbox"); writeOutbox(value); outboxWritable = true; }
      catch { outboxWritable = false; }
    }
    return outboxWritable;
  }
  async function sendOutbox() {
    for (const [job, entry] of Object.entries(readOutbox() || {})) {
      let answer = null;
      try {
        const response = await fetchGateway(endpoint("/billing/settle"), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ jobId: job, outcome: entry.outcome, durable: true }) });
        if (response.ok) answer = await response.json();
      } catch { /* kept for the next try */ }
      if (answer?.ok !== true) return false;
      // Unknown under this login: kept for the account it belongs to, dropped when old.
      if (answer.known === false && Date.now() - Number(entry.at || 0) < OUTBOX_MAX_AGE_MS) continue;
      const current = readOutbox();
      if (current?.[job]?.id === entry.id) { delete current[job]; writeOutbox(current); }
    }
    return true;
  }
  function flushSettlements() {
    if (!enabled || closed || !outboxReady()) return Promise.resolve(false);
    if (flushing) return flushing;
    lastFlushAt = Date.now();
    flushing = sendOutbox().catch(() => false).finally(() => { flushing = null; });
    return flushing;
  }
  async function settleBillingJob(job, outcome) {
    if (!enabled || !BILLING_JOB_PATTERN.test(String(job || "")) || !["succeeded", "failed"].includes(outcome)) return null;
    if (!outboxReady()) return null; // its calls were never held, so there is nothing to settle
    const outbox = readOutbox();
    if (!outbox) return null;
    outbox[String(job)] = { id: randomUUID(), outcome, at: Date.now() };
    writeOutbox(outbox);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (flushing) await flushing; // a pass already under way may have started before this one was saved
      if (await flushSettlements()) return { ok: true };
      await new Promise((resolve) => setTimeout(resolve, options.settleRetryMs ?? 2000 * (attempt + 1)));
    }
    return null;
  }

  async function billingBalance() {
    if (!enabled) return null;
    const response = await fetchGateway(endpoint("/billing/balance"), { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) throw createError(response.status === 401 ? "GATEWAY_SESSION_REQUIRED" : "BILLING_UNAVAILABLE", "暂时查不到算力余额。");
    const value = await response.json();
    return { balance: Number(value.balance) || 0, blocked: value.blocked === true, unblocked: value.unblocked === true,
      shared: value.shared === true, quotaReached: value.quotaReached === true,
      ...(Number.isFinite(value.quotaPoints) ? { quotaPoints: value.quotaPoints, usedPoints: Number(value.usedPoints) || 0 } : {}) };
  }

  async function close() {
    closed = true;
    token = "";
    expiresAt = "";
    capabilities = {};
    if (ownAgent) agent.destroy();
    return status();
  }

  function invalidate() {
    token = "";
    expiresAt = "";
    capabilities = {};
    lockAdmin();
    code = enabled && origin ? "GATEWAY_SESSION_REQUIRED" : code;
    return status();
  }

  return {
    adminRequest,
    adminUnlock,
    adminUnlocked,
    billingBalance,
    close,
    fetch: fetchGateway,
    invalidate,
    initialize,
    isEnabled: () => enabled,
    isReady: () => sessionReady(),
    login,
    loginDemo,
    updateAccount,
    origin: () => origin,
    requestHeaders,
    settleBillingJob,
    status,
    token: () => token,
    url: endpoint
  };
}

module.exports = {
  createProviderGatewayClient,
  withBillingFeature,
  withBillingJob,
  normalizeResponse,
  sanitizeCapabilities,
  validGatewayHealth,
  validateOrigin,
  withBodyLength
};
