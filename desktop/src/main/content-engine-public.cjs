"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  CONTENT_ENGINE_CHANNELS,
  providerCapabilitiesForTask,
  packagingNeedsAiCover,
  PUBLIC_STATES,
  TASK_STATES,
  AUTO_MIX_VOICE_APPROVAL_STATUSES,
  AUTO_MIX_VOICE_PROVISIONING_STATUSES,
  AUTO_MIX_VOICE_PREVIEW_STATUSES,
  RIGHTS_STATUSES,
  PROBE_STATUSES,
  PROBE_ERROR_CODES,
  REVIEW_STATUSES,
  PUBLISH_STATUSES,
  PACKAGING_MODES,
  PACKAGING_PRESETS,
  COVER_MODES,
  COVER_STATUSES,
  COVER_PHASES,
  FONT_PRESETS,
  VISUAL_ENGINES,
  VISUAL_STYLE_IDS,
  CAPTION_SOURCES,
  GENERATED_VIDEO_STATES,
  AUTO_MIX_V2_STATES,
  AUTO_MIX_V2_LAYERS,
  MUSIC_LICENSE_STATUSES,
  MUSIC_ANALYSIS_STATUSES,
  PUBLIC_ERRORS,
  DIAGNOSTIC_ERROR_CODES,
  BATCH_ERRORS,
  invalid
} = require("./content-engine-schema.cjs");

function safeText(value, maxLength = 500) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maxLength)
    : "";
}

function stripPrivateValue(value, depth = 0) {
  if (depth > 5) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => stripPrivateValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, child] of Object.entries(value).slice(0, 200)) {
      const safeKey = safeText(key, 64);
      if (!safeKey || /(path|directory|folder)/i.test(safeKey)) continue;
      result[safeKey] = stripPrivateValue(child, depth + 1);
    }
    return result;
  }
  if (typeof value === "string") {
    return safeText(value, 2_000)
      .replace(/[a-z]:[\\/][^\r\n\t"'<>|]*/gi, "[已隐藏本地路径]")
      .replace(/\\\\[^\\/\s]+[\\/][^\r\n\t"'<>|]*/g, "[已隐藏本地路径]");
  }
  if (
    value === null
    || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  return null;
}

function safePublicText(value, maxLength) {
  const sanitized = stripPrivateValue(value);
  return typeof sanitized === "string"
    ? safeText(sanitized, maxLength)
    : "";
}

function publicStatus(value = {}) {
  const state = PUBLIC_STATES.has(value.state) ? value.state : "failed";
  const capabilities = {};
  if (value.capabilities && typeof value.capabilities === "object") {
    for (const [key, enabled] of Object.entries(value.capabilities)) {
      if (/^[a-z0-9_-]{1,64}$/i.test(key) && typeof enabled === "boolean") {
        capabilities[key] = enabled;
      }
    }
  }
  const code = Object.hasOwn(PUBLIC_ERRORS, value.code) ? value.code : "";
  return {
    state,
    available: value.available === true,
    version: safeText(value.version, 64),
    capabilities,
    code
  };
}

function publicAsset(item = {}) {
  return {
    assetId: safeText(item.asset_id, 80),
    displayName: safeText(item.display_name, 260),
    mediaKind: safeText(item.media_kind, 32),
    extension: safeText(item.extension, 16),
    sizeBytes: Number.isSafeInteger(item.size_bytes) && item.size_bytes >= 0
      ? item.size_bytes
      : 0,
    rightsStatus: RIGHTS_STATUSES.has(item.rights_status)
      ? item.rights_status
      : "unknown",
    probeStatus: PROBE_STATUSES.has(item.probe_status)
      ? item.probe_status
      : "pending",
    durationMs: Number.isSafeInteger(item.duration_ms) && item.duration_ms >= 0
      ? item.duration_ms
      : null,
    width: Number.isSafeInteger(item.width) && item.width > 0 ? item.width : null,
    height: Number.isSafeInteger(item.height) && item.height > 0 ? item.height : null,
    fps: Number.isFinite(item.fps) && item.fps >= 0 ? item.fps : null,
    hasAudio: typeof item.has_audio === "boolean" ? item.has_audio : null,
    probeErrorCode: PROBE_ERROR_CODES.has(item.probe_error_code)
      ? item.probe_error_code
      : null,
    probedAt: safeText(item.probed_at, 64) || null,
    archived: item.archived === true,
    createdAt: safeText(item.created_at, 64),
    updatedAt: safeText(item.updated_at, 64),
    locationCount: Number.isInteger(item.location_count)
      ? Math.max(0, item.location_count)
      : 0,
    availableLocationCount: Number.isInteger(item.available_location_count)
      ? Math.max(0, item.available_location_count)
      : 0
  };
}

function publicTask(item = {}) {
  const result = {
    taskId: safeText(item.task_id, 80),
    taskType: safePublicText(item.task_type, 64),
    projectId: opaqueId(item.project_id, "creative_project"),
    runId: publicAutoMixRunId(item.run_id),
    status: TASK_STATES.has(item.status) ? item.status : "failed",
    resumeFromStatus: TASK_STATES.has(item.resume_from_status)
      ? item.resume_from_status
      : null,
    progress: Number.isFinite(item.progress)
      ? Math.min(1, Math.max(0, item.progress))
      : 0,
    errorCode: safePublicText(item.error_code, 64) || null,
    errorMessage: safePublicText(item.error_message, 500) || null,
    createdAt: safeText(item.created_at, 64),
    updatedAt: safeText(item.updated_at, 64)
  };
  const analysisSummary = item.analysis_summary;
  if (analysisSummary && typeof analysisSummary === "object") {
    const skippedAssets = Array.isArray(analysisSummary.skipped_assets)
      ? analysisSummary.skipped_assets.slice(0, 100).map((entry) => ({
        assetId: opaqueId(entry?.asset_id, "asset") || "",
        errorCode: safePublicText(entry?.error_code, 64) || null,
        message: safePublicText(entry?.message, 500) || null
      })).filter((entry) => entry.assetId)
      : [];
    result.analysisSummary = {
      analyzedCount: Number.isInteger(analysisSummary.analyzed_count)
        ? Math.max(0, analysisSummary.analyzed_count)
        : 0,
      requestedCount: Number.isInteger(analysisSummary.requested_count)
        ? Math.max(0, analysisSummary.requested_count)
        : 0,
      provider: safePublicText(analysisSummary.provider, 64) || "local",
      cloudConfigured: analysisSummary.cloud_configured === true,
      skippedAssets
    };
  }
  const comparisonGroupId = opaqueId(item.comparison_group_id, "task");
  if (!comparisonGroupId) return result;
  const candidates = Array.isArray(item.candidates)
    ? item.candidates.slice(0, 3).map((candidate) => ({
      candidateId: opaqueId(candidate?.candidate_id, "generated_video") || "",
      status: GENERATED_VIDEO_STATES.has(candidate?.status) ? candidate.status : null,
      requestedEngine: publicVisualEngine(candidate?.requested_engine, "remotion"),
      requestedStyleId: publicVisualStyle(candidate?.requested_style_id),
      requestedStyleVersion: publicVersion(candidate?.requested_style_version),
      actualEngine: publicVisualEngine(candidate?.actual_engine),
      actualStyleVersion: publicVersion(candidate?.actual_style_version),
      fallbackCode: publicCode(candidate?.fallback_code)
    })).filter((candidate) => candidate.candidateId)
    : [];
  return {
    ...result,
    comparisonGroupId,
    comparisonSourceCandidateId: opaqueId(
      item.comparison_source_candidate_id,
      "generated_video"
    ),
    styleOrder: Array.isArray(item.style_order)
      ? item.style_order.slice(0, 3).map(publicVisualStyle).filter(Boolean)
      : [],
    renderCount: Number(item.render_count) === 3 ? 3 : 0,
    bailianCalls: Number(item.bailian_calls) === 0 ? 0 : null,
    apimartCalls: Number(item.apimart_calls) === 0 ? 0 : null,
    remotionPackagingCapable: item.remotion_packaging_capable === true,
    visualComparisonCapable: item.visual_comparison_capable === true,
    candidates
  };
}

function publicProductionSummary(value = {}) {
  const count = (key) => Number.isSafeInteger(value[key]) && value[key] >= 0 ? value[key] : 0;
  return {
    active: count("active"), needsAttention: count("needs_attention"),
    pending: count("pending"), history: count("history"), archived: count("archived"), total: count("total")
  };
}

function publicProduction(item = {}) {
  const id = (value) => typeof value === "string" && /^[a-z0-9_-]{1,160}$/i.test(value) ? value : null;
  return {
    productionId: safeText(item.production_id, 180),
    kind: ["narrated_batch", "guided_session", "auto_mix_v2", "task"].includes(item.kind) ? item.kind : "task",
    title: safePublicText(item.title, 160), state: safeText(item.state, 64),
    category: ["active", "needs_attention", "history", "archived"].includes(item.category) ? item.category : "needs_attention",
    archived: item.archived === true,
    taskId: id(item.task_id), taskType: safeText(item.task_type, 64),
    taskStatus: TASK_STATES.has(item.task_status) ? item.task_status : null,
    progress: Number.isFinite(item.progress) ? Math.min(1, Math.max(0, item.progress)) : 0,
    projectId: id(item.project_id), runId: publicAutoMixRunId(item.run_id),
    batchId: id(item.batch_id), sessionId: id(item.session_id),
    errorCode: safePublicText(item.error_code, 64) || null,
    errorMessage: safePublicText(item.error_message, 500) || null,
    createdAt: safeText(item.created_at, 64), updatedAt: safeText(item.updated_at, 64),
    stepCount: Number.isSafeInteger(item.step_count) ? Math.max(0, item.step_count) : 0,
    steps: (Array.isArray(item.steps) ? item.steps : []).map(publicTask)
  };
}

function publicMediaReview(item = {}) {
  return {
    reviewId: safeText(item.review_id, 100),
    generatedVideoId: opaqueId(item.generated_video_id, "generated_video"),
    device: item.device === "phone" || item.device === "desktop" ? item.device : "phone",
    verdict: item.verdict === "pass" || item.verdict === "fail" ? item.verdict : "fail",
    reason: safePublicText(item.reason, 500),
    reviewer: safePublicText(item.reviewer, 120),
    mediaDigest: /^[a-f0-9]{64}$/i.test(String(item.media_digest || "")) ? item.media_digest : null,
    reviewedAt: safeText(item.reviewed_at, 64)
  };
}

function publicCode(value) {
  const code = safeText(value, 64);
  return /^[a-z0-9_-]{1,64}$/i.test(code) ? code : null;
}

function diagnosticCode(value, fallback = "unknown_error") {
  const code = safeText(value, 64);
  return DIAGNOSTIC_ERROR_CODES.has(code) ? code : fallback;
}

// Keeps an unregistered code locatable in the log without keeping anything
// shaped like a key or opaque token; never the provider message.
function rawDiagnosticCode(value) {
  return typeof value === "string"
    && /^[a-z0-9_-]{1,64}$/i.test(value)
    && !/(?<![a-z0-9])(?:(?:sk|ak)[-_][a-z0-9_-]{6,}|ltai[a-z0-9]{8,})/iu.test(value)
    && !/^[a-f0-9-]{16,}$/iu.test(value)
    ? value
    : null;
}

// A narrated batch that finished in this session, once per batch and outcome:
// how many items it made of how many, for success rates per version.
function batchOutcome(batch, sessionTaskIds, reported) {
  const status = safeText(batch?.status, 64);
  const batchId = safeText(batch?.batch_id || batch?.batchId, 160);
  if (!batchId || !sessionTaskIds.has(batch.task_id) || !["completed", "completed_with_errors"].includes(status)) return null;
  const key = `${batchId}:${status}`;
  if (reported.has(key)) return null;
  reported.add(key);
  const count = value => Number.isSafeInteger(value) ? Math.max(0, value) : undefined;
  return { details: { task_kind: "narrated_batch", outcome: status, done: count(batch?.completed_count), total: count(batch?.target_count) },
    options: { level: "info", trace: true, code: status === "completed" ? "ok" : "partial" } };
}

function opaqueId(value, prefix) {
  const id = safeText(value, 80);
  return new RegExp(`^${prefix}_[a-f0-9]{32}$`).test(id) ? id : null;
}

function publicVersion(value) {
  if (value === undefined || value === null || value === "") return null;
  const version = Number(value);
  return Number.isSafeInteger(version) && version >= 0 && version <= 1_000_000
    ? version
    : null;
}

function publicVisualEngine(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  const engine = String(value || "");
  return VISUAL_ENGINES.has(engine) ? engine : null;
}

function publicVisualStyle(value) {
  const styleId = String(value || "");
  return VISUAL_STYLE_IDS.has(styleId) ? styleId : null;
}

function publicCaptionSource(value) {
  const source = String(value || "");
  return CAPTION_SOURCES.has(source) ? source : "none";
}

function publicCoverStatus(value) {
  const status = String(value || "");
  return COVER_STATUSES.has(status) ? status : null;
}

function publicCoverPhase(value) {
  const phase = String(value || "");
  return COVER_PHASES.has(phase) ? phase : null;
}

function publicFinished(item = {}) {
  return {
    finishedVideoId: safeText(item.finished_video_id, 80),
    taskId: safeText(item.task_id, 80) || null,
    displayName: safeText(item.display_name, 260),
    title: safePublicText(item.title, 200),
    sizeBytes: Number.isSafeInteger(item.size_bytes) && item.size_bytes >= 0
      ? item.size_bytes
      : 0,
    metadata: stripPrivateValue(item.metadata || {}),
    available: item.available !== false,
    createdAt: safeText(item.created_at, 64),
    coverState: ["ai", "generating", "local"].includes(item.cover_state) ? item.cover_state : "local",
    coverVersion: safeText(item.cover_version, 64)
  };
}

function publicError(error) {
  const suppliedCode = safeText(error?.code, 64);
  if (Object.hasOwn(PUBLIC_ERRORS, suppliedCode)) {
    let message = PUBLIC_ERRORS[suppliedCode];
    const providerMessage = typeof error?.message === "string" ? error.message : "";
    if (suppliedCode === "narrated_brief_invalid") message = safePublicText(providerMessage, 500) || message;
    // The engine's settings checks name the exact field in fixed Chinese; anything
    // with Latin letters (IPC code echo, key names, paths) keeps the mapped text.
    if (suppliedCode === "invalid_narrated_settings" && /^[^A-Za-z\\/]{1,200}$/u.test(providerMessage)) {
      message = safePublicText(providerMessage, 200) || message;
    }
    const footage = suppliedCode === "narrated_insufficient_unique_footage"
      ? providerMessage.match(/^当前不重复可用画面约 ([0-9]{1,9}) 秒，按每条至少 ([0-9]{1,9}) 秒最多可制作 ([0-9]{1,6}) 条；请减少数量或补充素材。$/u)
      : null;
    if (footage && footage[0] === providerMessage) {
      message = `当前不重复可用画面约 ${footage[1]} 秒，按每条至少 ${footage[2]} 秒最多可制作 ${footage[3]} 条；请减少数量或补充素材。`;
    }
    // Recognize only our adapter's complete fixed messages; expose digits, never provider text.
    const businessCode = suppliedCode === "cloud_request_rejected"
      ? providerMessage.match(/^火山语音拒绝本次合成（代码 (-?[0-9]{1,10})），请检查音色权限、服务开通状态与额度。$/u)
      : null;
    const httpStatus = suppliedCode === "cloud_request_failed"
      ? providerMessage.match(/^火山语音(?:鉴权失败，请检查 API Key、服务开通与音色权限。|额度不足或请求限流，请检查用量。|未接受当前参数，请检查音色与模型是否匹配。|服务请求失败，请稍后检查服务状态。)（HTTP ([1-5][0-9]{2})）$/u)
      : null;
    // JavaScript's $ also matches before a final newline; require the entire input.
    if (businessCode && businessCode[0] === providerMessage) {
      message = `火山语音拒绝本次合成（代码 ${businessCode[1]}），请检查音色权限、服务开通状态与额度。`;
    } else if (httpStatus && httpStatus[0] === providerMessage) {
      message = `云端配音请求未成功（HTTP ${httpStatus[1]}），请稍后重试；请勿连续重复提交。`;
    }
    const volcStatus = suppliedCode === "volcengine_request_rejected"
      ? providerMessage.match(/^火山(方舟|语音识别)请求被拒绝（HTTP ([1-5][0-9]{2})），请检查对应 API Key、模型及服务权限。$/u) : null;
    if (volcStatus && volcStatus[0] === providerMessage) message = `云端智能服务请求被拒绝（HTTP ${volcStatus[2]}），请稍后重试。`;
    return {
      ok: false,
      code: suppliedCode,
      error: message
    };
  }
  return {
    ok: false,
    code: "CONTENT_ENGINE_FAILED",
    error: "内容引擎暂时不可用，请重试。"
  };
}

function camelizePublic(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => camelizePublic(item, depth + 1));
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, child] of Object.entries(value).slice(0, 500)) {
      if (/(path|directory|folder)/i.test(key)) continue;
      const publicKey = key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
      result[publicKey] = camelizePublic(child, depth + 1);
    }
    return result;
  }
  return stripPrivateValue(value, depth);
}

function publicMixProject(value = {}) {
  return camelizePublic({
    project_id: value.project_id,
    name: value.name,
    constraints: value.constraints,
    slots: value.slots,
    created_at: value.created_at,
    updated_at: value.updated_at
  });
}

function publicMixCandidate(value = {}) {
  return camelizePublic({
    candidate_id: value.candidate_id,
    project_id: value.project_id,
    seed: value.seed,
    selection_signature: value.selection_signature,
    selections: value.selections,
    duration_ms: value.duration_ms,
    score: value.score,
    review_status: value.review_status,
    review_note: value.review_note,
    created_at: value.created_at,
    updated_at: value.updated_at
  });
}

function publicQueueItem(value = {}) {
  return camelizePublic({
    queue_item_id: value.queue_item_id,
    candidate_id: value.candidate_id,
    project_id: value.project_id,
    status: value.status,
    error_message: value.error_message,
    created_at: value.created_at,
    updated_at: value.updated_at
  });
}

function publicExportPackage(value = {}) {
  return camelizePublic({
    package_id: value.package_id,
    candidate_id: value.candidate_id,
    queue_item_id: value.queue_item_id,
    platforms: value.platforms,
    outputs: value.outputs,
    cover_name: value.cover_name,
    manifest_name: value.manifest_name,
    title: value.title,
    description: value.description,
    created_at: value.created_at
  });
}

function publicMediaSegment(value = {}) {
  return camelizePublic({
    segment_id: value.segment_id,
    asset_id: value.asset_id,
    start_ms: value.start_ms,
    end_ms: value.end_ms,
    transcript: value.transcript,
    speaker: value.speaker,
    role: value.role,
    shot_type: value.shot_type,
    tags: value.tags,
    quality_score: value.quality_score,
    provider: value.provider,
    thumbnail_ready: value.thumbnail_ready
  });
}

function publicGeneratedVideo(value = {}) {
  return camelizePublic({
    generated_video_id: value.generated_video_id,
    project_id: value.project_id,
    task_id: value.task_id,
    kind: value.kind,
    skeleton_id: /^[a-z0-9_-]{1,64}$/i.test(String(value.skeleton_id || "")) ? value.skeleton_id : null,
    status: value.status,
    generation: value.generation,
    selection_signature: value.selection_signature,
    title: value.title,
    duration_ms: value.duration_ms,
    recommended: value.recommended,
    score: value.score,
    source_asset_id: value.source_asset_id,
    source_start_ms: value.source_start_ms,
    source_end_ms: value.source_end_ms,
    source_asset_count: Number.isSafeInteger(value.source_asset_count)
      && value.source_asset_count >= 0
      ? value.source_asset_count
      : 0,
    shot_count: Number.isSafeInteger(value.shot_count) && value.shot_count >= 0
      ? value.shot_count
      : 0,
    caption_source: publicCaptionSource(value.caption_source),
    preview_ready: value.preview_ready,
    thumbnail_ready: value.thumbnail_ready,
    packaging_preset_id: value.packaging_preset_id,
    packaging_preset_name: value.packaging_preset_name,
    packaging_version: value.packaging_version,
    brand_profile_id: value.brand_profile_id,
    cover_status: publicCoverStatus(value.cover_status),
    cover_phase: publicCoverPhase(value.cover_phase),
    cover_network_submitted: value.cover_network_submitted === true,
    cover_issue_code: publicCode(value.cover_issue_code),
    cover_issue_message: safePublicText(value.cover_issue_message, 240),
    cover_headline_lines: Array.isArray(value.cover_headline_lines)
      ? value.cover_headline_lines.slice(0, 2).map((line) => safePublicText(line, 12)) : [],
    cover_title_editable: value.cover_title_editable === true,
    cover_style: ["talking_head", "product_demo"].includes(value.cover_style) ? value.cover_style : null,
    phone_review: value.phone_review ? publicMediaReview(value.phone_review) : null,
    motion_director_provider: value.motion_director_provider,
    motion_event_count: value.motion_event_count,
    requested_engine: publicVisualEngine(value.requested_engine, "ffmpeg"),
    requested_style_id: publicVisualStyle(value.requested_style_id),
    requested_style_version: publicVersion(value.requested_style_version),
    actual_engine: publicVisualEngine(value.actual_engine),
    actual_style_version: publicVersion(value.actual_style_version),
    fallback_code: publicCode(value.fallback_code),
    comparison_group_id: opaqueId(value.comparison_group_id, "task"),
    comparison_source_candidate_id: opaqueId(
      value.comparison_source_candidate_id,
      "generated_video"
    ),
    remotion_packaging_capable: value.remotion_packaging_capable === true,
    visual_comparison_capable: value.visual_comparison_capable === true,
    visual_renderer_legacy: value.visual_renderer_legacy === true,
    error_code: value.error_code,
    error_message: value.error_message,
    created_at: value.created_at,
    updated_at: value.updated_at
  });
}

function autoMixField(value, camelKey, snakeKey) {
  if (!value || typeof value !== "object") return undefined;
  if (Object.hasOwn(value, camelKey)) return value[camelKey];
  return value[snakeKey || camelKey.replace(/([A-Z])/g, "_$1").toLowerCase()];
}

function publicAutoMixInteger(value, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0
    ? Math.min(number, maximum)
    : null;
}

function publicAutoMixNumber(value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum
    ? number
    : null;
}

function publicAutoMixToken(value, maxLength = 128) {
  const token = safeText(value, maxLength);
  return /^[a-z0-9_.@-]{1,128}$/iu.test(token) ? token : null;
}

function safeAutoMixText(value, maxLength) {
  return safePublicText(value, maxLength)
    .replace(/\b(?:sk|ak)(?:-[a-z0-9._-]{8,})\b/giu, "[已隐藏密钥]")
    .replace(/\b(?:api[_-]?key|token)\s*[:=]\s*[^\s,;]{6,}/giu, "[已隐藏密钥]");
}

function publicVoicePersonaId(value) {
  const personaId = publicAutoMixToken(value, 128);
  return personaId && /^[a-z][a-z0-9-]{1,63}@[1-9][0-9]{0,5}$/iu.test(personaId)
    ? personaId
    : null;
}

function publicAutoMixRunId(value) {
  return opaqueId(value, "auto_mix_run") || opaqueId(value, "run");
}

function publicAutoMixSegment(value = {}) {
  return {
    segmentId: publicAutoMixToken(autoMixField(value, "segmentId"), 80),
    assetId: opaqueId(autoMixField(value, "assetId"), "asset"),
    mediaKind: ["video", "image"].includes(String(autoMixField(value, "mediaKind") || ""))
      ? String(autoMixField(value, "mediaKind"))
      : null,
    sourceStartMs: publicAutoMixInteger(autoMixField(value, "sourceStartMs")),
    sourceEndMs: publicAutoMixInteger(autoMixField(value, "sourceEndMs")),
    timelineStartMs: publicAutoMixInteger(autoMixField(value, "timelineStartMs"), 120_000),
    timelineEndMs: publicAutoMixInteger(autoMixField(value, "timelineEndMs"), 120_000),
    targetDurationMs: publicAutoMixInteger(autoMixField(value, "targetDurationMs"), 120_000),
    role: publicAutoMixToken(autoMixField(value, "role"), 32),
    sourceTag: safeAutoMixText(autoMixField(value, "sourceTag"), 80) || null,
    qualityScore: publicAutoMixNumber(autoMixField(value, "qualityScore"), 0, 1)
  };
}

function publicAutoMixPhrase(value = {}) {
  const evidenceRefs = autoMixField(value, "evidenceRefs");
  return {
    phraseId: publicAutoMixToken(autoMixField(value, "phraseId"), 80),
    text: safeAutoMixText(autoMixField(value, "text"), 80),
    evidenceRefs: Array.isArray(evidenceRefs)
      ? evidenceRefs.slice(0, 8).map((item) => safeAutoMixText(item, 128)).filter(Boolean)
      : []
  };
}

function publicAutoMixCaption(value = {}) {
  const timing = String(autoMixField(value, "timing") || "");
  return {
    captionId: publicAutoMixToken(autoMixField(value, "captionId"), 80),
    startMs: publicAutoMixInteger(autoMixField(value, "startMs"), 120_000),
    endMs: publicAutoMixInteger(autoMixField(value, "endMs"), 120_000),
    text: safeAutoMixText(autoMixField(value, "text"), 80),
    captionSource: autoMixField(value, "captionSource") === "tts_voiceover"
      ? "tts_voiceover"
      : null,
    timing: ["audio_measured", "asr_aligned", "forced_aligned"].includes(timing)
      ? timing
      : null
  };
}

function publicAutoMixVisualText(value = {}) {
  const type = String(autoMixField(value, "type") || "");
  return {
    textItemId: publicAutoMixToken(autoMixField(value, "textItemId"), 80),
    type: ["hook", "callout", "cta"].includes(type) ? type : null,
    text: safeAutoMixText(autoMixField(value, "text"), 80),
    startMs: publicAutoMixInteger(autoMixField(value, "startMs"), 120_000),
    endMs: publicAutoMixInteger(autoMixField(value, "endMs"), 120_000)
  };
}

function publicAutoMixVoicePersona(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const status = String(autoMixField(value, "approvalStatus") || autoMixField(value, "status") || "");
  const provisioningStatus = String(autoMixField(value, "provisioningStatus") || "");
  const previewStatus = String(autoMixField(value, "previewStatus") || "");
  return {
    voicePersonaId: publicVoicePersonaId(
      autoMixField(value, "voicePersonaId") || autoMixField(value, "personaId")
    ),
    displayName: safeAutoMixText(autoMixField(value, "displayName"), 160),
    provider: publicAutoMixToken(autoMixField(value, "provider"), 32),
    productApproved: autoMixField(value, "productApproved") === true,
    digitalHumanDefault: autoMixField(value, "digitalHumanDefault") === true,
    autoSelectPriority: publicAutoMixNumber(autoMixField(value, "autoSelectPriority"), -1_000, 1_000),
    previewText: safeAutoMixText(autoMixField(value, "previewText"), 500),
    evidenceNote: safeAutoMixText(autoMixField(value, "evidenceNote"), 500),
    researchDate: safeAutoMixText(autoMixField(value, "researchDate"), 20),
    catalogVersion: publicAutoMixToken(autoMixField(value, "catalogVersion"), 64),
    category: publicAutoMixToken(autoMixField(value, "category"), 64),
    approvalStatus: AUTO_MIX_VOICE_APPROVAL_STATUSES.has(status) ? status : null,
    provisioningStatus: AUTO_MIX_VOICE_PROVISIONING_STATUSES.has(provisioningStatus)
      ? provisioningStatus
      : "not_created",
    previewStatus: AUTO_MIX_VOICE_PREVIEW_STATUSES.has(previewStatus)
      ? previewStatus
      : "not_ready"
  };
}

function publicAutoMixVoicePreview(value) {
  const persona = publicAutoMixVoicePersona(autoMixField(value, "voicePersona"));
  const audioDataUrl = publicAutoMixWavDataUrl(autoMixField(value, "audioDataUrl"));
  return {
    voicePersona: persona,
    previewStatus: persona?.previewStatus || "not_ready",
    audioDataUrl,
    cacheHit: autoMixField(value, "cacheHit") === true
  };
}

function publicAutoMixWavDataUrl(value) {
  const dataUrl = String(value || "");
  const prefix = "data:audio/wav;base64,";
  if (
    dataUrl.length > 16 * 1024 * 1024
    || !/^data:audio\/wav;base64,[A-Za-z0-9+/=]+$/u.test(dataUrl)
  ) return null;
  try {
    const audio = Buffer.from(dataUrl.slice(prefix.length), "base64");
    if (
      audio.length < 44
      || audio.toString("ascii", 0, 4) !== "RIFF"
      || audio.toString("ascii", 8, 12) !== "WAVE"
    ) return null;
  } catch {
    return null;
  }
  return dataUrl;
}

function publicAutoMixLicense(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const status = String(autoMixField(value, "status") || "");
  return {
    status: MUSIC_LICENSE_STATUSES.has(status) ? status : "unknown",
    commercialScope: safeAutoMixText(autoMixField(value, "commercialScope"), 160),
    commercialUseAllowed: autoMixField(value, "commercialUseAllowed") === true,
    expiresAt: safeText(autoMixField(value, "expiresAt"), 64) || null,
    evidencePresent: autoMixField(value, "evidencePresent") === true
  };
}

function publicAutoMixMusic(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.mode === "none") return { mode: "none", displayName: "无配乐", message: safeAutoMixText(value.message, 300) };
  const moods = autoMixField(value, "moods");
  return {
    trackId: publicAutoMixToken(autoMixField(value, "trackId"), 128),
    displayName: safeAutoMixText(autoMixField(value, "displayName"), 160),
    source: safeAutoMixText(autoMixField(value, "source"), 160),
    licenseSummary: publicAutoMixLicense(autoMixField(value, "licenseSummary")),
    bpm: publicAutoMixInteger(autoMixField(value, "bpm"), 400),
    moods: Array.isArray(moods)
      ? moods.slice(0, 12).map((item) => publicAutoMixToken(item, 40)).filter(Boolean)
      : [],
    energy: publicAutoMixNumber(autoMixField(value, "energy"), 0, 1),
    selectionScore: publicAutoMixNumber(autoMixField(value, "selectionScore"), 0, 1_000)
  };
}

function publicMusicCatalogTrack(value = {}) {
  const moods = autoMixField(value, "moods");
  const loop = autoMixField(value, "loop");
  const analysisStatus = String(autoMixField(value, "analysisStatus") || "");
  return {
    trackId: opaqueId(autoMixField(value, "trackId"), "music_track"),
    displayName: safeAutoMixText(autoMixField(value, "displayName"), 160),
    source: safeAutoMixText(autoMixField(value, "source"), 160),
    licenseSummary: publicAutoMixLicense(autoMixField(value, "licenseSummary")),
    durationMs: publicAutoMixInteger(autoMixField(value, "durationMs")),
    bpm: publicAutoMixInteger(autoMixField(value, "bpm"), 400),
    moods: Array.isArray(moods)
      ? moods.slice(0, 12).map((item) => publicAutoMixToken(item, 40)).filter(Boolean)
      : [],
    energy: publicAutoMixNumber(autoMixField(value, "energy"), 0, 1),
    integratedLufs: publicAutoMixNumber(
      autoMixField(value, "integratedLufs"),
      -100,
      20
    ),
    truePeakDbtp: publicAutoMixNumber(
      autoMixField(value, "truePeakDbtp"),
      -100,
      20
    ),
    loop: loop && typeof loop === "object" && !Array.isArray(loop)
      ? {
        startMs: publicAutoMixInteger(autoMixField(loop, "startMs")),
        endMs: publicAutoMixInteger(autoMixField(loop, "endMs"))
      }
      : null,
    analysisStatus: MUSIC_ANALYSIS_STATUSES.has(analysisStatus)
      ? analysisStatus
      : "failed",
    analysisErrorCode: publicCode(autoMixField(value, "analysisErrorCode"))
  };
}

function publicAutoMixMusicBrief(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const moods = autoMixField(value, "moods");
  const bpmRange = autoMixField(value, "bpmRange");
  const instruments = autoMixField(value, "instrumentPreferences");
  const transitions = autoMixField(value, "transitionPointsMs");
  const curve = autoMixField(value, "energyCurve");
  return {
    moods: Array.isArray(moods)
      ? moods.slice(0, 12).map((item) => publicAutoMixToken(item, 40)).filter(Boolean)
      : [],
    targetEnergy: publicAutoMixNumber(autoMixField(value, "targetEnergy"), 0, 1),
    bpmRange: Array.isArray(bpmRange)
      ? bpmRange.slice(0, 2).map((item) => publicAutoMixInteger(item, 400))
      : [],
    instrumentPreferences: Array.isArray(instruments)
      ? instruments.slice(0, 12).map((item) => publicAutoMixToken(item, 40)).filter(Boolean)
      : [],
    transitionPointsMs: Array.isArray(transitions)
      ? transitions.slice(0, 32).map((item) => publicAutoMixInteger(item, 120_000)).filter((item) => item !== null)
      : [],
    introDelayMs: publicAutoMixInteger(autoMixField(value, "introDelayMs"), 120_000),
    energyCurve: Array.isArray(curve)
      ? curve.slice(0, 12).map((item) => ({
        position: publicAutoMixNumber(autoMixField(item, "position"), 0, 1),
        energy: publicAutoMixNumber(autoMixField(item, "energy"), 0, 1)
      }))
      : []
  };
}

function publicAutoMixQualityReport(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return {
    passed: autoMixField(value, "passed") === true,
    integratedLufs: publicAutoMixNumber(autoMixField(value, "integratedLufs"), -100, 20),
    truePeakDbtp: publicAutoMixNumber(autoMixField(value, "truePeakDbtp"), -100, 20),
    speechMusicMarginLu: publicAutoMixNumber(
      autoMixField(value, "speechMusicMarginLu"),
      -100,
      100
    )
  };
}

function publicAutoMixWarning(value) {
  if (typeof value === "string") return safeAutoMixText(value, 500);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return {
    code: publicCode(autoMixField(value, "code")),
    message: safeAutoMixText(autoMixField(value, "message"), 500),
    layer: AUTO_MIX_V2_LAYERS.has(String(autoMixField(value, "layer") || ""))
      ? String(autoMixField(value, "layer"))
      : null,
    segmentId: publicAutoMixToken(autoMixField(value, "segmentId"), 80)
  };
}

function publicAutoMixCache(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const reusedStages = autoMixField(value, "reusedStages");
  const inputHash = safeText(autoMixField(value, "inputHash"), 64);
  return {
    inputHash: /^[a-f0-9]{64}$/iu.test(inputHash) ? inputHash : null,
    reusedStages: Array.isArray(reusedStages)
      ? reusedStages.slice(0, 20).map((item) => publicAutoMixToken(item, 64)).filter(Boolean)
      : [],
    analysisReused: autoMixField(value, "analysisReused") === true,
    textReused: autoMixField(value, "textReused") === true,
    voiceReused: autoMixField(value, "voiceReused") === true,
    musicReused: autoMixField(value, "musicReused") === true
  };
}

function publicAutoMixAttention(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const layer = String(autoMixField(value, "layer") || "");
  return {
    code: publicCode(autoMixField(value, "code")),
    message: safeAutoMixText(autoMixField(value, "message"), 500),
    layer: AUTO_MIX_V2_LAYERS.has(layer) ? layer : null
  };
}

function publicAutoMixDurationPlan(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const policy = String(autoMixField(value, "policy") || "");
  const materialCapacityMs = publicAutoMixInteger(
    autoMixField(value, "materialCapacityMs"),
    120_000
  );
  const targetDurationMs = publicAutoMixInteger(
    autoMixField(value, "targetDurationMs"),
    120_000
  );
  const minimumDurationMs = publicAutoMixInteger(
    autoMixField(value, "minimumDurationMs"),
    120_000
  );
  const maximumDurationMs = publicAutoMixInteger(
    autoMixField(value, "maximumDurationMs"),
    120_000
  );
  if (
    policy !== "auto"
    || materialCapacityMs === null
    || targetDurationMs === null
    || minimumDurationMs === null
    || maximumDurationMs === null
    || targetDurationMs < 8_000
    || targetDurationMs > materialCapacityMs
    || minimumDurationMs <= 0
    || minimumDurationMs > maximumDurationMs
    || maximumDurationMs > targetDurationMs
  ) return null;
  return {
    policy: "auto",
    materialCapacityMs,
    targetDurationMs,
    minimumDurationMs,
    maximumDurationMs
  };
}

function publicAutoMixPlanV2(value = {}) {
  const state = String(autoMixField(value, "state") || autoMixField(value, "status") || "");
  const inputAssetIds = autoMixField(value, "inputAssetIds");
  const selectedSegments = autoMixField(value, "selectedSegments");
  const spokenPhrases = autoMixField(value, "spokenPhrases");
  const speechCaptions = autoMixField(value, "speechCaptions");
  const visualTextItems = autoMixField(value, "visualTextItems");
  const warnings = autoMixField(value, "qualityWarnings");
  const durationRange = autoMixField(value, "estimatedDurationRangeMs");
  return {
    specVersion: "2",
    runId: publicAutoMixRunId(autoMixField(value, "runId")),
    projectId: opaqueId(autoMixField(value, "projectId"), "creative_project"),
    taskId: opaqueId(autoMixField(value, "taskId"), "task"),
    parentRunId: publicAutoMixRunId(autoMixField(value, "parentRunId")),
    generation: Math.max(1, publicAutoMixInteger(autoMixField(value, "generation"), 1_000_000) || 1),
    state: AUTO_MIX_V2_STATES.has(state) ? state : "failed",
    usableMaterialDurationMs: publicAutoMixInteger(
      autoMixField(value, "usableMaterialDurationMs")
    ),
    estimatedDurationRangeMs: durationRange && typeof durationRange === "object"
      ? {
        min: publicAutoMixInteger(autoMixField(durationRange, "min"), 120_000),
        max: publicAutoMixInteger(autoMixField(durationRange, "max"), 120_000)
      }
      : null,
    selectedDurationMs: publicAutoMixInteger(
      autoMixField(value, "selectedDurationMs"),
      120_000
    ),
    durationPlan: publicAutoMixDurationPlan(autoMixField(value, "durationPlan")),
    inputAssetIds: Array.isArray(inputAssetIds)
      ? [...new Set(
        inputAssetIds
          .slice(0, 120)
          .map((item) => opaqueId(item, "asset"))
          .filter(Boolean)
      )]
      : [],
    selectedSegments: Array.isArray(selectedSegments)
      ? selectedSegments.slice(0, 500).map(publicAutoMixSegment)
      : [],
    spokenPhrases: Array.isArray(spokenPhrases)
      ? spokenPhrases.slice(0, 300).map(publicAutoMixPhrase)
      : [],
    speechCaptions: Array.isArray(speechCaptions)
      ? speechCaptions.slice(0, 300).map(publicAutoMixCaption)
      : [],
    visualTextItems: Array.isArray(visualTextItems)
      ? visualTextItems.slice(0, 100).map(publicAutoMixVisualText)
      : [],
    voicePersona: publicAutoMixVoicePersona(autoMixField(value, "voicePersona")),
    music: publicAutoMixMusic(autoMixField(value, "music")),
    musicBrief: publicAutoMixMusicBrief(autoMixField(value, "musicBrief")),
    qualityWarnings: Array.isArray(warnings)
      ? warnings.slice(0, 100).map(publicAutoMixWarning).filter((item) => item !== null)
      : [],
    qualityReport: publicAutoMixQualityReport(autoMixField(value, "qualityReport")),
    generatedVideoId: opaqueId(autoMixField(value, "generatedVideoId"), "generated_video"),
    outputCount: 1,
    cache: publicAutoMixCache(autoMixField(value, "cache")),
    attention: publicAutoMixAttention(autoMixField(value, "attention"))
  };
}

function publicVisualComparisonPreflight(value = {}) {
  const reason = publicCode(value.reason) || "preflight_invalid";
  const renderCount = Number(value.renderCount ?? value.render_count);
  const bailianCalls = Number(value.bailianCalls ?? value.bailian_calls);
  const apimartCalls = Number(value.apimartCalls ?? value.apimart_calls);
  if (renderCount !== 3 || bailianCalls !== 0 || apimartCalls !== 0) {
    invalid("CONTENT_ENGINE_RESPONSE_INVALID");
  }
  const visualComparisonAvailable = (
    value.visualComparisonAvailable ?? value.visual_comparison_available
  ) === true;
  return {
    eligible: value.eligible === true
      && reason === "ready"
      && visualComparisonAvailable,
    reason,
    renderCount: 3,
    bailianCalls: 0,
    apimartCalls: 0,
    remotionAvailable: (
      value.remotionAvailable ?? value.remotion_available
    ) === true,
    visualComparisonAvailable,
    aiCoverVerified: value.aiCoverVerified ?? value.ai_cover_verified ?? false,
    remotionAccepted: value.remotionAccepted ?? value.remotion_accepted ?? false,
    phoneReviewed: value.phoneReviewed ?? value.phone_reviewed ?? false
  };
}

function publicPackagingPreset(value = {}) {
  return camelizePublic({
    preset_id: value.preset_id,
    version: value.version,
    kind: value.kind,
    display_name: value.display_name,
    subtitle: value.subtitle,
    effects: value.effects,
    audio: value.audio,
    cover: value.cover
  });
}

function publicBrandProfile(value = {}) {
  return camelizePublic({
    brand_profile_id: value.brand_profile_id,
    name: value.name,
    logo_asset_id: value.logo_asset_id,
    reference_portrait_asset_id: value.reference_portrait_asset_id,
    primary_color: value.primary_color,
    accent_color: value.accent_color,
    font_preset: value.font_preset,
    outro_text: value.outro_text,
    created_at: value.created_at,
    updated_at: value.updated_at
  });
}

function publicBailianStatus(value = {}) {
  return {
    configured: value.configured === true,
    maskedKey: safeText(value.maskedKey, 32),
    apiHost: safeText(value.apiHost, 256),
    secureStorageAvailable: value.secureStorageAvailable !== false,
    code: safeText(value.code, 64) || ""
  };
}

function publicDirectoryLabel(value) {
  const candidate = String(value || "");
  if (!candidate) return "";
  const basename = path.basename(candidate);
  if (basename) return safePublicText(basename, 120);
  const drive = path.parse(candidate).root.match(/^([a-z]):[\\/]?$/i);
  return drive ? `${drive[1].toUpperCase()} 盘` : "所选磁盘";
}

function resolvedAbsolutePath(result) {
  const candidate = String(result?.absolute_path || "");
  if (!candidate || !path.isAbsolute(candidate)) {
    throw Object.assign(new Error("invalid resolved path"), {
      code: result?.available === false
        ? "path_not_found"
        : "CONTENT_ENGINE_PATH_INVALID"
    });
  }
  let resolved;
  try {
    resolved = fs.realpathSync(candidate);
    if (!fs.statSync(resolved).isFile()) throw new Error("not a file");
  } catch {
    throw Object.assign(new Error("resolved file is unavailable"), {
      code: "path_not_found"
    });
  }
  return resolved;
}

function safeVideoFilename(rawFilename) {
  const basename = path.basename(String(rawFilename || ""))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!basename) return "成片.mp4";
  return basename.toLowerCase().endsWith(".mp4") ? basename : `${basename}.mp4`;
}

function resolvedAbsoluteDirectory(result) {
  const candidate = String(result?.absolute_path || "");
  if (!candidate || !path.isAbsolute(candidate)) {
    throw Object.assign(new Error("invalid resolved directory"), {
      code: "CONTENT_ENGINE_PATH_INVALID"
    });
  }
  try {
    const resolved = fs.realpathSync(candidate);
    if (!fs.statSync(resolved).isDirectory()) throw new Error("not a directory");
    return resolved;
  } catch {
    throw Object.assign(new Error("resolved directory is unavailable"), {
      code: "path_not_found"
    });
  }
}

module.exports = {
  safeText,
  stripPrivateValue,
  safePublicText,
  publicStatus,
  publicAsset,
  publicTask,
  publicProductionSummary,
  publicProduction,
  publicMediaReview,
  publicCode,
  diagnosticCode,
  rawDiagnosticCode,
  batchOutcome,
  opaqueId,
  publicVersion,
  publicVisualEngine,
  publicVisualStyle,
  publicCaptionSource,
  publicCoverStatus,
  publicCoverPhase,
  publicFinished,
  publicError,
  camelizePublic,
  publicMixProject,
  publicMixCandidate,
  publicQueueItem,
  publicExportPackage,
  publicMediaSegment,
  publicGeneratedVideo,
  publicAutoMixVoicePersona,
  publicAutoMixVoicePreview,
  publicAutoMixMusic,
  publicMusicCatalogTrack,
  publicAutoMixPlanV2,
  publicVisualComparisonPreflight,
  publicPackagingPreset,
  publicBrandProfile,
  publicBailianStatus,
  publicDirectoryLabel,
  resolvedAbsolutePath,
  safeVideoFilename,
  resolvedAbsoluteDirectory
};
