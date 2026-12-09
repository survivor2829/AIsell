"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  MAX_LIST_LIMIT,
  MAX_MUSIC_AUDIO_BYTES,
  MAX_MUSIC_EVIDENCE_BYTES,
  PROBE_PENDING_LIMIT,
  PACKAGING_MODES,
  PACKAGING_PRESETS,
  COVER_MODES,
  VISUAL_STYLE_IDS,
  MUSIC_IMPORT_FIELDS,
  invalid
} = require("./content-engine-schema.cjs");
const { safeText, stripPrivateValue } = require("./content-engine-public.cjs");

function validatePayload(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("invalid payload"), { code: "invalid_params" });
  }
  return value;
}

function validateId(value, prefix) {
  const id = String(value || "");
  if (!new RegExp(`^${prefix}_[a-f0-9]{32}$`).test(id)) {
    throw Object.assign(new Error("invalid id"), { code: "invalid_id" });
  }
  return id;
}

function validateLimit(value, defaultValue = 200) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw Object.assign(new Error("invalid limit"), { code: "invalid_limit" });
  }
  return limit;
}

function validateProbeLimit(value) {
  if (value === undefined || value === null || value === "") {
    return PROBE_PENDING_LIMIT;
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > PROBE_PENDING_LIMIT) {
    throw Object.assign(new Error("invalid probe limit"), {
      code: "invalid_limit"
    });
  }
  return limit;
}

function validateTitle(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 200) {
    throw Object.assign(new Error("invalid title"), { code: "invalid_params" });
  }
  return safeText(value, 200).trim() || undefined;
}

function assertKeys(value, allowed, code = "invalid_params") {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(code);
  if (Object.keys(value).some((key) => !allowed.has(key))) invalid(code);
  return value;
}

function validateText(value, maxLength, code = "invalid_params", optional = false) {
  if (optional && (value === undefined || value === null || value === "")) return undefined;
  if (typeof value !== "string") invalid(code);
  const result = safeText(value, maxLength).trim();
  if (!result || value.length > maxLength) invalid(code);
  return result;
}

function validateVoicePersonaId(value) {
  const id = String(value || "");
  if (!/^[a-z][a-z0-9-]{1,63}@[1-9][0-9]{0,5}$/iu.test(id)) {
    throw Object.assign(new Error("invalid voice persona id"), {
      code: "invalid_voice_persona_id"
    });
  }
  return id;
}

function validateMusicImportFile(value, {
  required = false,
  audio = false,
  maxBytes = MAX_MUSIC_EVIDENCE_BYTES
} = {}) {
  const candidate = typeof value === "string" ? value.trim() : "";
  if (!candidate) {
    if (required) invalid("music_source_path_missing");
    return "";
  }
  if (candidate.length > 32_000 || !path.isAbsolute(candidate)) {
    invalid("music_import_file_unavailable");
  }
  let resolved;
  let stat;
  try {
    resolved = fs.realpathSync(candidate);
    stat = fs.statSync(resolved);
  } catch {
    invalid("music_import_file_unavailable");
  }
  if (!stat.isFile() || stat.size <= 0) invalid("music_import_file_unavailable");
  if (stat.size > maxBytes) {
    invalid(audio ? "music_import_file_too_large" : "music_license_evidence_too_large");
  }
  if (audio && !new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"])
    .has(path.extname(resolved).toLowerCase())) {
    invalid("music_import_format_unsupported");
  }
  return resolved;
}

function validateDuration(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) invalid("invalid_duration");
  return value;
}

function validateSlots(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    invalid("invalid_slots");
  }
  return value.map((rawSlot) => {
    const slot = assertKeys(rawSlot, new Set([
      "name", "required", "assetIds", "fixedAssetId",
      "minDurationMs", "maxDurationMs", "targetDurationMs"
    ]), "invalid_slots");
    if (slot.required !== undefined && typeof slot.required !== "boolean") {
      invalid("invalid_slots");
    }
    if (slot.assetIds !== undefined && !Array.isArray(slot.assetIds)) {
      invalid("invalid_slots");
    }
    const assetIds = (slot.assetIds || []).map((assetId) => validateId(assetId, "asset"));
    if (assetIds.length > 500 || new Set(assetIds).size !== assetIds.length) {
      invalid("invalid_slots");
    }
    const fixedAssetId = slot.fixedAssetId === undefined || slot.fixedAssetId === null
      ? undefined
      : validateId(slot.fixedAssetId, "asset");
    const required = slot.required !== false;
    if (required && !fixedAssetId && assetIds.length === 0) invalid("invalid_slots");
    const minDurationMs = validateDuration(slot.minDurationMs);
    const maxDurationMs = validateDuration(slot.maxDurationMs);
    const targetDurationMs = validateDuration(slot.targetDurationMs);
    if (minDurationMs !== undefined && maxDurationMs !== undefined && minDurationMs > maxDurationMs) {
      invalid("invalid_duration_range");
    }
    return {
      name: validateText(slot.name, 200, "invalid_slots"),
      required,
      asset_ids: assetIds,
      fixed_asset_id: fixedAssetId,
      min_duration_ms: minDurationMs,
      max_duration_ms: maxDurationMs,
      ...(targetDurationMs === undefined ? {} : { target_duration_ms: targetDurationMs })
    };
  });
}

function validateConstraints(value) {
  const constraints = assertKeys(value ?? {}, new Set([
    "allowRepeatedAssets", "minDurationMs", "maxDurationMs", "scoreWeights"
  ]), "invalid_constraints");
  if (constraints.allowRepeatedAssets !== undefined && typeof constraints.allowRepeatedAssets !== "boolean") {
    invalid("invalid_constraints");
  }
  const minDurationMs = validateDuration(constraints.minDurationMs);
  const maxDurationMs = validateDuration(constraints.maxDurationMs);
  if (minDurationMs !== undefined && maxDurationMs !== undefined && minDurationMs > maxDurationMs) {
    invalid("invalid_duration_range");
  }
  let scoreWeights;
  if (constraints.scoreWeights !== undefined) {
    const weights = assertKeys(constraints.scoreWeights, new Set([
      "durationFit", "diversity", "freshness"
    ]), "invalid_score_weights");
    if (Object.keys(weights).length !== 3) invalid("invalid_score_weights");
    for (const valueForWeight of Object.values(weights)) {
      if (!Number.isFinite(valueForWeight) || valueForWeight < 0) invalid("invalid_score_weights");
    }
    if (weights.durationFit + weights.diversity + weights.freshness <= 0) {
      invalid("invalid_score_weights");
    }
    scoreWeights = {
      duration_fit: weights.durationFit,
      diversity: weights.diversity,
      freshness: weights.freshness
    };
  }
  return {
    allow_repeated_assets: constraints.allowRepeatedAssets ?? false,
    min_duration_ms: minDurationMs,
    max_duration_ms: maxDurationMs,
    score_weights: scoreWeights
  };
}

function validateSeed(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) invalid("invalid_seed");
    return value;
  }
  if (typeof value !== "string" || value.length > 200) invalid("invalid_seed");
  return safeText(value, 200);
}

function validateOptionalId(value, prefix) {
  return value === undefined || value === null || value === ""
    ? undefined
    : validateId(value, prefix);
}

function validateGeneratedVideoIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 300) {
    invalid("invalid_generated_video_ids");
  }
  return [...new Set(value.map((item) => validateId(item, "generated_video")))];
}

function validatePackagingOptions(payload, { reuseCoverDefault = false } = {}) {
  const packagingMode = String(payload.packagingMode ?? "auto");
  if (!PACKAGING_MODES.has(packagingMode)) invalid("invalid_packaging_mode");
  const packagingPresetId = payload.packagingPresetId == null
    ? undefined
    : String(payload.packagingPresetId);
  if (packagingPresetId && !PACKAGING_PRESETS.has(packagingPresetId)) {
    invalid("invalid_packaging_preset");
  }
  if (packagingMode === "preset" && !packagingPresetId) {
    invalid("packaging_preset_required");
  }
  if (packagingMode !== "preset" && packagingPresetId) {
    invalid("invalid_packaging_preset");
  }
  const coverMode = String(payload.coverMode ?? "ai_generate");
  if (!COVER_MODES.has(coverMode)) invalid("invalid_cover_mode");
  if (packagingMode === "none" && coverMode !== "none") {
    invalid("invalid_cover_mode");
  }
  const reuseCover = payload.reuseCover ?? reuseCoverDefault;
  if (typeof reuseCover !== "boolean") invalid("invalid_reuse_cover");
  let visualRenderer;
  if (payload.visualRenderer !== undefined && payload.visualRenderer !== null) {
    const visual = assertKeys(
      payload.visualRenderer,
      new Set([
        "requestedEngine", "visualStyleId", "requestedStyleVersion",
        "allowFallback"
      ]),
      "invalid_visual_renderer"
    );
    if (packagingMode === "none"
      || visual.requestedEngine !== "remotion"
      || visual.requestedStyleVersion !== 1
      || typeof visual.allowFallback !== "boolean"
      || (visual.visualStyleId !== undefined
        && !VISUAL_STYLE_IDS.has(String(visual.visualStyleId)))) {
      invalid("invalid_visual_renderer");
    }
    visualRenderer = {
      requestedEngine: "remotion",
      ...(visual.visualStyleId === undefined
        ? {}
        : { visualStyleId: String(visual.visualStyleId) }),
      requestedStyleVersion: 1,
      allowFallback: visual.allowFallback === true
    };
  }
  return {
    packagingMode,
    packagingPresetId,
    brandProfileId: validateOptionalId(payload.brandProfileId, "brand_profile"),
    coverMode,
    reuseCover,
    ...(visualRenderer ? { visualRenderer } : {})
  };
}

module.exports = {
  validatePayload,
  validateId,
  validateLimit,
  validateProbeLimit,
  validateTitle,
  invalid,
  assertKeys,
  validateText,
  validateVoicePersonaId,
  validateMusicImportFile,
  validateDuration,
  validateSlots,
  validateConstraints,
  validateSeed,
  validateOptionalId,
  validateGeneratedVideoIds,
  validatePackagingOptions
};
