const crypto = require("node:crypto");

const { VERSION, compareVersions, fail } = require("./launcher-contract.cjs");
const TOKEN = /^[a-z0-9][a-z0-9_.:-]{0,119}$/i;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function token(value, fallback = "") {
  return typeof value === "string" && TOKEN.test(value) && !/(?:sk-|ak-|ltai)/i.test(value) ? value : fallback;
}
function verifySignedManifest(envelope, config, supplemental = false) {
  if (typeof envelope?.payload !== "string" || envelope.payload.length > 16384
      || typeof envelope.signature !== "string" || envelope.signature.length > 128) fail("cloud_manifest_invalid");
  if (!crypto.verify(null, Buffer.from(envelope.payload), config.signingPublicKey,
    Buffer.from(envelope.signature, "base64"))) fail("cloud_signature_invalid");
  const m = JSON.parse(envelope.payload);
  if (m.schema !== 1 || m.appId !== config.appId || m.channel !== config.channel
      || m.platform !== "win32" || m.arch !== "x64" || !VERSION.test(m.version)
      || !/^[a-f0-9]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.size)
      || m.size < 1 || m.size > 8 * 1024 ** 3
      || m.file !== `/artifacts/${m.sha256}.exe`
      || !Number.isSafeInteger(m.sequence) || m.sequence < 1
      || typeof m.notes !== "string" || m.notes.length > 2000) fail("cloud_manifest_invalid");
  if (m.publishedAt !== undefined && (typeof m.publishedAt !== "string"
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(m.publishedAt)
      || !Number.isFinite(Date.parse(m.publishedAt)))) fail("cloud_manifest_invalid");
  if (m.urgency !== undefined && !["normal", "critical"].includes(m.urgency)) fail("cloud_manifest_invalid");
  if (m.componentBase !== undefined && (!m.componentBase || !VERSION.test(m.componentBase.version)
      || !/^[a-f0-9]{64}$/.test(m.componentBase.fingerprint)
      || !Number.isSafeInteger(m.componentBase.dataSchema) || m.componentBase.dataSchema < 1
      || ![4, ...(supplemental ? [5] : [])].includes(m.componentBase.updateProtocol))) fail("cloud_manifest_invalid");
  if (m.componentBaseProtocol !== undefined && m.componentBaseProtocol !== 5) fail("cloud_manifest_invalid");
  return m;
}

function verifyManifest(envelope, config) {
  const compatible = verifySignedManifest(envelope, config);
  if (compatible.componentBaseProtocol !== 5) {
    if (envelope.componentBaseEnvelope !== undefined) fail("cloud_manifest_invalid");
    return compatible;
  }
  if (compatible.componentBase !== undefined || !envelope.componentBaseEnvelope) fail("cloud_manifest_invalid");
  const actual = verifySignedManifest(envelope.componentBaseEnvelope, config, true);
  const { componentBase, ...fields } = actual;
  if (componentBase?.updateProtocol !== 5 || !require("node:util").isDeepStrictEqual(fields, compatible)) fail("cloud_manifest_invalid");
  return actual;
}

// Only technical fields cross the network. Never upload free-form messages,
// stack traces, paths, arbitrary nested log details or hashes of customer text.
function reportEntry(entry, context) {
  if (!entry || !["warn", "error", "fatal", "info"].includes(entry.level)) return null;
  const module = token(entry.module), event = token(entry.event);
  if (!module || !event || !UUID.test(entry.run_id || "") || !Number.isSafeInteger(entry.seq)) return null;
  const ts = Date.parse(entry.ts);
  if (!Number.isFinite(ts)) return null;
  const result = {
    id: crypto.createHash("sha256").update(`${context.installId}:${entry.run_id}:${entry.seq}`).digest("hex"),
    ts: new Date(ts).toISOString(), level: entry.level, module, event,
    code: token(entry.code, "unknown_error"), phase: token(entry.phase),
    traceId: UUID.test(entry.trace_id || "") ? entry.trace_id : "",
    durationMs: Number.isFinite(entry.duration_ms) ? Math.min(86400000, Math.max(0, Math.round(entry.duration_ms))) : 0
  };
  // Finite technical counters / enums useful for RPA failure diagnosis.
  result.details = {};
  for (const key of ["receipt_stage", "receipt_code", "receipt_draft_read_stage", "state", "status", "phase", "reason_code", "error_code", "stage", "wx_hook_stage", "wx_hook_error_code", "blocked_reason", "outcome", "side_effect", "retryability", "failure_stage", "parent_trace_id",
    // Which local service failed and why the version was or was not undone (b070e34b's rollback arrived without them, 2026-11-30).
    "service_kind", "rollback_code", "failure_code"]) {
    const value = token(entry.details?.[key]);
    if (value) result.details[key] = value;
  }
  for (const key of ["receipt_conversation_verified", "receipt_draft_read_ok", "receipt_draft_consumed", "receipt_input_lease_valid", "receipt_bubble_verified", "helper_configured", "wechat_exe_configured", "wechat_root_configured"]) {
    if (typeof entry.details?.[key] === "boolean") result.details[key] = entry.details[key];
  }
  return result;
}
module.exports = { VERSION, UUID, compareVersions, fail, reportEntry, token, verifyManifest };
