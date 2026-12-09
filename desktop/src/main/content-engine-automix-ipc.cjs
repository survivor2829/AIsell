"use strict";

const { CONTENT_ENGINE_CHANNELS, COVER_MODES, FONT_PRESETS, MAX_MUSIC_AUDIO_BYTES, MUSIC_ANALYSIS_STATUSES, MUSIC_IMPORT_FIELDS, MUSIC_LICENSE_STATUSES, PACKAGING_KINDS, PACKAGING_MODES, packagingNeedsAiCover } = require("./content-engine-schema.cjs");
const { camelizePublic, publicAutoMixMusic, publicAutoMixPlanV2, publicAutoMixVoicePersona, publicAutoMixVoicePreview, publicBrandProfile, publicGeneratedVideo, publicMediaReview, publicMediaSegment, publicMusicCatalogTrack, publicPackagingPreset, publicTask, publicVisualComparisonPreflight, resolvedAbsolutePath, safeText } = require("./content-engine-public.cjs");
const { assertKeys, invalid, validateGeneratedVideoIds, validateId, validateLimit, validateMusicImportFile, validateOptionalId, validatePackagingOptions, validateText, validateVoicePersonaId } = require("./content-engine-validators.cjs");

function registerContentEngineAutoMixIpc({ handle, controller, options, shell, openDialog, requireTrustedAutoMixClick, saveVideoToChosenLocation }) {
  const auditionedAutoMixVoicePersonas = new Set();
  handle(CONTENT_ENGINE_CHANNELS.analyzeAssets, async (payload) => {
    assertKeys(payload, new Set(["assetIds"]));
    if (!Array.isArray(payload.assetIds) || payload.assetIds.length < 1 || payload.assetIds.length > 500) {
      invalid("invalid_params");
    }
    const assetIds = [...new Set(payload.assetIds.map((item) => validateId(item, "asset")))];
    return publicTask(await controller.analyzeAssets(assetIds, { provider: "bailian" }));
  });
  handle(CONTENT_ENGINE_CHANNELS.listMediaSegments, async (payload) => {
    assertKeys(payload, new Set(["assetId", "role", "limit"]));
    const role = payload.role == null ? undefined : String(payload.role);
    if (role && !new Set(["hook", "process", "result", "general"]).has(role)) {
      invalid("invalid_role");
    }
    const limit = payload.limit == null ? 2_000 : Number(payload.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 2_000) invalid("invalid_limit");
    const result = await controller.listMediaSegments({
      assetId: payload.assetId == null ? undefined : validateId(payload.assetId, "asset"),
      role,
      limit
    });
    return { items: (result?.items || []).map(publicMediaSegment) };
  });
  handle(CONTENT_ENGINE_CHANNELS.importMusicCatalogTrack, async (payload, event) => {
    assertKeys(payload, MUSIC_IMPORT_FIELDS, "invalid_music_track_fields");
    requireTrustedAutoMixClick(
      event,
      payload.clickToken,
      CONTENT_ENGINE_CHANNELS.importMusicCatalogTrack
    );
    const audioSelection = await openDialog(
      ["openFile"],
      [{ name: "授权音乐", extensions: ["wav", "mp3", "m4a", "aac", "flac", "ogg"] }],
      "选择要导入的授权音乐"
    );
    if (audioSelection.canceled || audioSelection.filePaths.length !== 1) {
      throw Object.assign(new Error("dialog cancelled"), {
        code: "CONTENT_DIALOG_CANCELLED"
      });
    }
    const sourcePath = validateMusicImportFile(audioSelection.filePaths[0], {
      required: true,
      audio: true,
      maxBytes: MAX_MUSIC_AUDIO_BYTES
    });
    const displayName = validateText(
      payload.displayName,
      160,
      "music_display_name_missing"
    );
    const source = validateText(payload.source || "用户导入", 160, "music_source_missing");
    const commercialScope = validateText(
      payload.commercialScope || "用户确认已获授权，可商用",
      240,
      "music_commercial_scope_missing"
    );
    if (payload.commercialUseAllowed !== undefined && typeof payload.commercialUseAllowed !== "boolean") {
      invalid("music_commercial_entitlement_invalid");
    }
    const commercialUseAllowed = payload.commercialUseAllowed ?? true;
    const licenseStatus = String(payload.licenseStatus || "valid");
    if (!MUSIC_LICENSE_STATUSES.has(licenseStatus)) {
      invalid("music_license_status_invalid");
    }
    let expiresAt = null;
    if (payload.expiresAt !== undefined && payload.expiresAt !== null && payload.expiresAt !== "") {
      if (typeof payload.expiresAt !== "string" || payload.expiresAt.length > 64) {
        invalid("music_license_expiry_invalid");
      }
      expiresAt = safeText(payload.expiresAt, 64).trim();
      const expiresAtMs = Date.parse(expiresAt);
      if (
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(expiresAt)
        || !Number.isFinite(expiresAtMs)
        || new Date(expiresAtMs).toISOString() !== expiresAt
        || (licenseStatus === "valid" && expiresAtMs <= Date.now())
      ) {
        invalid("music_license_expiry_invalid");
      }
    }
    let credentialReference = "";
    if (payload.credentialReference !== undefined && payload.credentialReference !== null) {
      if (typeof payload.credentialReference !== "string" || payload.credentialReference.length > 240) {
        invalid("music_license_evidence_missing");
      }
      credentialReference = safeText(payload.credentialReference, 240).trim();
    }
    const evidencePath = ""; // User-confirmed commercial rights need no evidence-file dialog.
    let bpm = null;
    if (payload.bpm !== undefined && payload.bpm !== null) {
      if (!Number.isInteger(payload.bpm) || payload.bpm < 20 || payload.bpm > 300) {
        invalid("music_bpm_invalid");
      }
      bpm = payload.bpm;
    }
    if (!Array.isArray(payload.moods) || payload.moods.length > 12) {
      invalid("music_moods_invalid");
    }
    const moods = [...new Set(payload.moods.map((item) =>
      validateText(item, 40, "music_moods_invalid")
    ))];
    const energy = Number(payload.energy);
    if (typeof payload.energy !== "number" || !Number.isFinite(energy) || energy < 0 || energy > 1) {
      invalid("music_energy_invalid");
    }
    const loopStartMs = payload.loopStartMs === undefined || payload.loopStartMs === null
      ? null
      : payload.loopStartMs;
    const loopEndMs = payload.loopEndMs === undefined || payload.loopEndMs === null
      ? null
      : payload.loopEndMs;
    if (
      (loopStartMs === null) !== (loopEndMs === null)
      || (loopStartMs !== null && (
        !Number.isSafeInteger(loopStartMs)
        || !Number.isSafeInteger(loopEndMs)
        || loopStartMs < 0
        || loopEndMs <= loopStartMs
      ))
    ) {
      invalid("music_loop_invalid");
    }
    return publicMusicCatalogTrack(await controller.importMusicCatalogTrack({
      sourcePath,
      displayName,
      source,
      commercialScope,
      commercialUseAllowed,
      licenseStatus,
      expiresAt,
      credentialReference,
      evidencePath,
      bpm,
      moods,
      energy,
      loopStartMs,
      loopEndMs
    }));
  });
  handle(CONTENT_ENGINE_CHANNELS.listMusicCatalogTracks, async (payload) => {
    assertKeys(payload, new Set());
    const result = await controller.listMusicCatalogTracks();
    return {
      items: Array.isArray(result?.items)
        ? result.items.slice(0, 500).map(publicMusicCatalogTrack)
        : []
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.listAutoMixVoicePersonas, async (payload) => {
    assertKeys(payload, new Set());
    const result = await controller.listAutoMixVoicePersonas();
    return {
      items: Array.isArray(result?.items)
        ? result.items.slice(0, 100).map(publicAutoMixVoicePersona).filter(Boolean)
        : []
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.designAutoMixVoicePersona, async (payload, event) => {
    assertKeys(payload, new Set(["voicePersonaId", "clickToken"]));
    requireTrustedAutoMixClick(
      event,
      payload.clickToken,
      CONTENT_ENGINE_CHANNELS.designAutoMixVoicePersona
    );
    const voicePersonaId = validateVoicePersonaId(payload.voicePersonaId);
    auditionedAutoMixVoicePersonas.delete(voicePersonaId);
    return publicAutoMixVoicePersona(
      await controller.designAutoMixVoicePersona(voicePersonaId)
    );
  });
  handle(CONTENT_ENGINE_CHANNELS.previewAutoMixVoicePersona, async (payload, event) => {
    assertKeys(payload, new Set(["voicePersonaId", "clickToken", "cacheOnly"]));
    // Replaying the saved preview is still an audition the user clicked.
    requireTrustedAutoMixClick(
      event,
      payload.clickToken,
      CONTENT_ENGINE_CHANNELS.previewAutoMixVoicePersona
    );
    const voicePersonaId = validateVoicePersonaId(payload.voicePersonaId);
    // Only a real boolean: coercing "true" to false would turn a free replay
    // into a paid synthesis.
    if (payload.cacheOnly !== undefined && typeof payload.cacheOnly !== "boolean") invalid();
    const preview = publicAutoMixVoicePreview(
      await controller.previewAutoMixVoicePersona(voicePersonaId, { cacheOnly: payload.cacheOnly === true })
    );
    if (
      preview.previewStatus === "completed"
      && preview.audioDataUrl
      && preview.voicePersona?.voicePersonaId === voicePersonaId
    ) {
      auditionedAutoMixVoicePersonas.add(voicePersonaId);
    }
    return preview;
  });
  handle(CONTENT_ENGINE_CHANNELS.approveAutoMixVoicePersona, async (payload, event) => {
    assertKeys(payload, new Set(["voicePersonaId", "clickToken"]));
    requireTrustedAutoMixClick(
      event,
      payload.clickToken,
      CONTENT_ENGINE_CHANNELS.approveAutoMixVoicePersona
    );
    const voicePersonaId = validateVoicePersonaId(payload.voicePersonaId);
    if (!auditionedAutoMixVoicePersonas.has(voicePersonaId)) {
      invalid("auto_mix_voice_preview_required");
    }
    auditionedAutoMixVoicePersonas.delete(voicePersonaId);
    return publicAutoMixVoicePersona(
      await controller.approveAutoMixVoicePersona(voicePersonaId)
    );
  });
  handle(CONTENT_ENGINE_CHANNELS.listPackagingPresets, async (payload) => {
    assertKeys(payload, new Set(["kind"]));
    const kind = payload.kind == null ? undefined : String(payload.kind);
    if (kind !== undefined && !PACKAGING_KINDS.has(kind)) invalid("invalid_packaging_kind");
    const result = await controller.listPackagingPresets(kind);
    return { items: (result?.items || []).map(publicPackagingPreset) };
  });
  handle(CONTENT_ENGINE_CHANNELS.listBrandProfiles, async (payload) => {
    assertKeys(payload, new Set());
    const result = await controller.listBrandProfiles();
    return { items: (result?.items || []).map(publicBrandProfile) };
  });
  handle(CONTENT_ENGINE_CHANNELS.saveBrandProfile, async (payload) => {
    assertKeys(payload, new Set([
      "brandProfileId", "name", "logoAssetId", "primaryColor", "accentColor",
      "fontPreset", "referenceAssetId", "outroText"
    ]));
    const primaryColor = String(payload.primaryColor || "");
    const accentColor = String(payload.accentColor || "");
    if (!/^#[0-9a-f]{6}$/i.test(primaryColor) || !/^#[0-9a-f]{6}$/i.test(accentColor)) {
      invalid("invalid_brand_color");
    }
    const fontPreset = String(payload.fontPreset || "microsoft_yahei");
    if (!FONT_PRESETS.has(fontPreset)) invalid("invalid_font_preset");
    const profile = await controller.saveBrandProfile({
      brand_profile_id: validateOptionalId(payload.brandProfileId, "brand_profile"),
      name: validateText(payload.name, 80, "invalid_brand_name"),
      logo_asset_id: validateOptionalId(payload.logoAssetId, "asset"),
      primary_color: primaryColor.toUpperCase(),
      accent_color: accentColor.toUpperCase(),
      font_preset: fontPreset,
      reference_portrait_asset_id: validateOptionalId(payload.referenceAssetId, "asset"),
      outro_text: payload.outroText == null || payload.outroText === ""
        ? ""
        : validateText(payload.outroText, 60, "invalid_outro_text")
    });
    return publicBrandProfile(profile);
  });
  handle(CONTENT_ENGINE_CHANNELS.getPackagingCostEstimate, async (payload) => {
    assertKeys(payload, new Set(["candidateIds", "coverMode", "plannedCount", "packagingMode", "assetIds", "generationKind"]));
    const coverMode = String(payload.coverMode || "ai_generate");
    if (!COVER_MODES.has(coverMode) || coverMode === "reuse") invalid("invalid_cover_mode");
    const packagingMode = payload.packagingMode == null
      ? undefined
      : String(payload.packagingMode);
    if (packagingMode !== undefined && !PACKAGING_MODES.has(packagingMode)) {
      invalid("invalid_packaging_mode");
    }
    if (packagingMode === "none" && coverMode !== "none") invalid("invalid_cover_mode");
    const candidateIds = Array.isArray(payload.candidateIds)
      ? [...new Set(payload.candidateIds.map((item) => validateId(item, "generated_video")))]
      : [];
    if (candidateIds.length > 300) invalid("invalid_generated_video_ids");
    const plannedCount = payload.plannedCount == null ? undefined : Number(payload.plannedCount);
    if (plannedCount !== undefined
      && (!Number.isInteger(plannedCount) || plannedCount < 1 || plannedCount > 300)) {
      invalid("invalid_limit");
    }
    if (!candidateIds.length && plannedCount === undefined) invalid("invalid_generated_video_ids");
    const assetIds = payload.assetIds == null
      ? undefined
      : [...new Set(payload.assetIds.map((item) => validateId(item, "asset")))];
    if (assetIds && assetIds.length > 500) invalid("invalid_asset_ids");
    const generationKind = payload.generationKind == null ? undefined : String(payload.generationKind);
    if (generationKind !== undefined && !new Set(["course", "mix", "repackage"]).has(generationKind)) {
      invalid("invalid_generation_kind");
    }
    return camelizePublic(await controller.getPackagingCostEstimate(
      candidateIds,
      coverMode,
      plannedCount,
      { assetIds, generationKind }
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.recordMediaReview, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "device", "verdict", "reason", "reviewer"]));
    const device = String(payload.device || "phone");
    const verdict = String(payload.verdict || "pass");
    if (!new Set(["phone", "desktop"]).has(device)) invalid("invalid_review_device");
    if (!new Set(["pass", "fail"]).has(verdict)) invalid("invalid_review_verdict");
    const result = await controller.recordMediaReview(
      validateId(payload.candidateId, "generated_video"),
      {
        device,
        verdict,
        reason: payload.reason == null ? "" : validateText(payload.reason, 500, "invalid_review_reason"),
        reviewer: payload.reviewer == null ? "" : validateText(payload.reviewer, 120, "invalid_reviewer")
      }
    );
    return publicMediaReview(result);
  });
  handle(CONTENT_ENGINE_CHANNELS.listMediaReviews, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    const result = await controller.listMediaReviews(
      validateId(payload.candidateId, "generated_video")
    );
    return { items: (result?.items || []).map(publicMediaReview) };
  });
  handle(CONTENT_ENGINE_CHANNELS.packageGeneratedVideos, async (payload) => {
    assertKeys(payload, new Set([
      "candidateIds", "packagingMode", "packagingPresetId", "brandProfileId",
      "coverMode", "reuseCover"
    ]));
    const optionsForPackaging = validatePackagingOptions(payload, { reuseCoverDefault: true });
    if (packagingNeedsAiCover(optionsForPackaging)) {
      await options.beforeProviderWork?.(["apimart"]);
    }
    return publicTask(await controller.packageGeneratedVideos(
      validateGeneratedVideoIds(payload.candidateIds),
      optionsForPackaging
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.repackageVideo, async (payload) => {
    assertKeys(payload, new Set([
      "candidateId", "packagingMode", "packagingPresetId", "brandProfileId",
      "coverMode", "reuseCover", "visualRenderer"
    ]));
    const optionsForPackaging = validatePackagingOptions(payload, { reuseCoverDefault: true });
    if (packagingNeedsAiCover(optionsForPackaging)) {
      await options.beforeProviderWork?.(["apimart"]);
    }
    return publicTask(await controller.repackageVideo(
      validateId(payload.candidateId, "generated_video"),
      optionsForPackaging
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.preflightVisualComparison, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    return publicVisualComparisonPreflight(
      await controller.preflightVisualComparison(
        validateId(payload.candidateId, "generated_video")
      )
    );
  });
  handle(CONTENT_ENGINE_CHANNELS.createVisualComparisonTask, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    return publicTask(
      await controller.createVisualComparisonTask(
        validateId(payload.candidateId, "generated_video")
      )
    );
  });
  // Covers are automatic (one AI cover per finished video, drawn by the content
  // engine). The renderer can only start the background fill for older videos and
  // query an already submitted request; it can never buy a cover directly.
  handle(CONTENT_ENGINE_CHANNELS.backfillCovers, async (payload) => {
    if (payload !== undefined) assertKeys(payload, new Set());
    await options.beforeProviderWork?.(["apimart"]);
    const result = await controller.backfillCovers();
    return result?.task_id ? publicTask(result) : { status: String(result?.status || "skipped") };
  });
  handle(CONTENT_ENGINE_CHANNELS.regenerateCover, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "recover"]));
    if (payload.recover !== true) {
      throw Object.assign(new Error("封面会自动生成，无需手动操作。"), { code: "cover_automatic" });
    }
    await options.beforeProviderWork?.(["apimart"]);
    return publicTask(await controller.regenerateCover(validateId(payload.candidateId, "generated_video"), null, { recoverOnly: true }));
  });
  handle(CONTENT_ENGINE_CHANNELS.updateCoverTitle, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "headlineLines"]));
    if (!Array.isArray(payload.headlineLines) || payload.headlineLines.length < 1 || payload.headlineLines.length > 2) {
      throw Object.assign(new Error("封面标题需要一至两行。"), { code: "invalid_params" });
    }
    const lines = payload.headlineLines.map((line) => validateText(line, 12));
    return publicGeneratedVideo(await controller.updateCoverTitle(
      validateId(payload.candidateId, "generated_video"), lines
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.listGeneratedVideos, async (payload) => {
    assertKeys(payload, new Set(["projectId", "taskId", "status", "limit"]));
    const result = await controller.listGeneratedVideos({
      taskId: payload.taskId == null ? undefined : validateId(payload.taskId, "task"),
      projectId: payload.projectId == null
        ? undefined
        : validateId(payload.projectId, "creative_project"),
      status: payload.status == null ? undefined : String(payload.status),
      limit: validateLimit(payload.limit, 500)
    });
    return { items: (result?.items || []).map(publicGeneratedVideo) };
  });
  handle(CONTENT_ENGINE_CHANNELS.getGeneratedVideo, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    return publicGeneratedVideo(await controller.getGeneratedVideo(validateId(payload.candidateId, "generated_video")));
  });
  handle(CONTENT_ENGINE_CHANNELS.regenerateVideo, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    const result = await controller.regenerateVideo(
      validateId(payload.candidateId, "generated_video")
    );
    return camelizePublic({
      task_id: result?.task_id,
      generated_video_id: result?.generated_video_id
    });
  });
  handle(CONTENT_ENGINE_CHANNELS.rejectGeneratedVideo, async (payload) => {
    assertKeys(payload, new Set(["candidateId"]));
    return publicGeneratedVideo(await controller.rejectGeneratedVideo(
      validateId(payload.candidateId, "generated_video")
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.queueGeneratedVideos, async (payload) => {
    assertKeys(payload, new Set(["candidateIds", "channel"]));
    const candidateIds = validateGeneratedVideoIds(payload.candidateIds);
    const channel = String(payload.channel || "internal");
    if (!new Set(["internal", "wechat", "douyin", "kuaishou"]).has(channel)) {
      invalid("invalid_channel");
    }
    const result = await controller.queueGeneratedVideos(candidateIds, channel);
    return camelizePublic(result);
  });
  handle(CONTENT_ENGINE_CHANNELS.generatedMediaUrl, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "variant"]));
    const candidateId = validateId(payload.candidateId, "generated_video");
    const variant = payload.variant === "thumbnail" ? "thumbnail" : "video";
    await controller.resolveGeneratedVideoPath(candidateId, variant);
    return { url: `xiaoxi-content://generated/${candidateId}/${variant}` };
  });
    for (const [channel, operation] of [
      [CONTENT_ENGINE_CHANNELS.openGeneratedVideo, "open"],
      [CONTENT_ENGINE_CHANNELS.exportCandidate, "open"],
      [CONTENT_ENGINE_CHANNELS.revealGeneratedVideo, "reveal"]
  ]) {
    handle(channel, async (payload) => {
      assertKeys(payload, new Set(["candidateId"]));
      const candidateId = validateId(payload.candidateId, "generated_video");
      const result = await controller.resolveGeneratedVideoPath(candidateId, "video");
      if (result?.generated_video_id !== candidateId) invalid("CONTENT_ENGINE_RESPONSE_INVALID");
      const trustedPath = resolvedAbsolutePath(result);
      if (operation === "open") {
        const shellError = await shell.openPath(trustedPath);
        if (shellError) invalid("CONTENT_ENGINE_OPEN_FAILED");
      } else {
        shell.showItemInFolder(trustedPath);
      }
        return { candidateId };
      });
    }
    handle(CONTENT_ENGINE_CHANNELS.downloadCandidate, async (payload) => {
      assertKeys(payload, new Set(["candidateId", "variant"]));
      if (payload.variant != null && !["video", "thumbnail"].includes(payload.variant)) invalid("invalid_media_variant");
      const candidateId = validateId(payload.candidateId, "generated_video");
      const variant = payload.variant === "thumbnail" ? "thumbnail" : "video";
      const result = await controller.resolveGeneratedVideoPath(candidateId, variant);
      if (result?.generated_video_id !== candidateId) invalid("CONTENT_ENGINE_RESPONSE_INVALID");
      const trustedPath = resolvedAbsolutePath(result);
      return {
        candidateId,
        ...(await saveVideoToChosenLocation(trustedPath, variant))
      };
    });
}

module.exports = { registerContentEngineAutoMixIpc };
