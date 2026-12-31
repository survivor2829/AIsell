const {
  constants: cryptoConstants,
  publicEncrypt,
  randomUUID
} = require("node:crypto");
const { PRODUCT_DETAIL_CHANNELS } = require("./product-detail-ipc.cjs");
const { CONTENT_ENGINE_CHANNELS } = require("./content-engine-ipc.cjs");
const { createRolePreferencesApi } = require("./role-preferences.cjs");
const { createFeedbackApi } = require("./feedback-preload.cjs");

const AUTO_MIX_TRUSTED_CLICK_CHANNELS = Object.freeze({
  importMusic: CONTENT_ENGINE_CHANNELS.importMusicCatalogTrack,
  designVoice: CONTENT_ENGINE_CHANNELS.designAutoMixVoicePersona,
  previewVoice: CONTENT_ENGINE_CHANNELS.previewAutoMixVoicePersona,
  approveVoice: CONTENT_ENGINE_CHANNELS.approveAutoMixVoicePersona
});

function createTrustedClickGate(selector, operation = "") {
  let trustedClick = "";
  if (typeof window !== "undefined") {
    window.addEventListener("click", (event) => {
      if (!event.isTrusted || !event.target?.closest?.(selector)) return;
      const uuid = randomUUID();
      const token = operation ? `${operation}:${uuid}` : uuid;
      trustedClick = token;
      setTimeout(() => {
        if (trustedClick === token) trustedClick = "";
      }, 1000);
    }, true);
  }
  return () => {
    const token = trustedClick;
    trustedClick = "";
    return token;
  };
}

function createTrustedClickBindingGate(selector) {
  let trustedClick = null;
  if (typeof window !== "undefined") {
    window.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      const target = event.target?.closest?.(selector);
      if (!target) return;
      const binding = Object.freeze({
        token: randomUUID(),
        taskId: String(target.getAttribute?.("data-xiaoxi-workflow-task-id") || ""),
        resolution: String(target.getAttribute?.("data-xiaoxi-workflow-resolution") || "")
      });
      trustedClick = binding;
      setTimeout(() => {
        if (trustedClick === binding) trustedClick = null;
      }, 1000);
    }, true);
  }
  return () => {
    const binding = trustedClick;
    trustedClick = null;
    return binding;
  };
}

function createMomentsCampaignApi(ipcRenderer) {
  const consumeStartClick = createTrustedClickGate(
    "[data-xiaoxi-moments-campaign-start], [data-xiaoxi-moments-daily-run]"
  );
  return {
    status: () => ipcRenderer.invoke("moments-campaign:status"),
    configureDaily: (payload) => ipcRenderer.invoke("moments-campaign:configure-daily", {
      enabled: payload?.enabled === true,
      target: Number(payload?.target || 20),
      startTime: String(payload?.startTime || "09:00"),
      likeEnabled: payload?.likeEnabled !== false,
      commentEnabled: payload?.commentEnabled === true,
      commentGuidance: String(payload?.commentGuidance || "")
    }),
    start: (payload) => ipcRenderer.invoke("moments-campaign:start", {
      maxPosts: Number(payload?.maxPosts || 10),
      likeEnabled: payload?.likeEnabled !== false,
      commentEnabled: payload?.commentEnabled === true,
      commentGuidance: String(payload?.commentGuidance || ""),
      clickToken: consumeStartClick()
    }),
    runDailyNow: () => ipcRenderer.invoke("moments-campaign:run-daily-now", {
      clickToken: consumeStartClick()
    }),
    pause: () => ipcRenderer.invoke("moments-campaign:pause"),
    stop: () => ipcRenderer.invoke("moments-campaign:stop"),
    showMain: () => ipcRenderer.invoke("moments-campaign:show-main"),
    onUpdate: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("moments-campaign:update", handler);
      return () => ipcRenderer.removeListener("moments-campaign:update", handler);
    }
  };
}

function createMomentsPublishApi(ipcRenderer) {
  // The unified workflow only asks the main process to open the media picker; publishing itself runs
  // in the workflow. A real click on the choose button is required.
  const consumeChooseClick = createTrustedClickGate("[data-xiaoxi-moments-publish-choose]");
  return {
    chooseMedia: () => ipcRenderer.invoke("moments-publish:choose-media", {
      clickToken: consumeChooseClick()
    })
  };
}

function visualRendererPayload(value) {
  if (value == null) return {};
  return {
    visualRenderer: {
      requestedEngine: String(value.requestedEngine || ""),
      ...(value.visualStyleId == null
        ? {}
        : { visualStyleId: String(value.visualStyleId || "") }),
      requestedStyleVersion: Number(value.requestedStyleVersion),
      allowFallback: value.allowFallback !== false
    }
  };
}

function createContentEngineApi(ipcRenderer) {
  async function saveEncryptedVolcengineSetting(encryptionChannel, saveChannel, serialize, error) {
    const handshake = await ipcRenderer.invoke(encryptionChannel);
    if (!handshake?.ok || !handshake.data?.publicKey) return handshake;
    try {
      const bytes = Buffer.from(serialize(), "utf8");
      try {
        const ciphertext = publicEncrypt({ key: handshake.data.publicKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, bytes).toString("base64");
        return ipcRenderer.invoke(saveChannel, { keyId: handshake.data.keyId, ciphertext });
      } finally { bytes.fill(0); }
    } catch {
      return { ok: false, code: "VOLCENGINE_TTS_KEY_ENCRYPTION_INVALID", error };
    }
  }

  const batchChannels = require("./narrated-batch-ipc.cjs").CHANNELS;
  const batchClicks = Object.fromEntries(["recommend", "scripts", "confirm", "resolve", "voice-resolve", "samples", "continue", "abandon"].map((action) => [
    action, createTrustedClickGate(`[data-batch-action="${action}"]`, batchChannels[action])
  ]));
  const consumeAutoMixMusicImportClick = createTrustedClickGate(
    "[data-xiaoxi-auto-mix-music-import]",
    AUTO_MIX_TRUSTED_CLICK_CHANNELS.importMusic
  );
  const consumeAutoMixVoicePreviewClick = createTrustedClickGate(
    "[data-xiaoxi-auto-mix-voice-preview]",
    AUTO_MIX_TRUSTED_CLICK_CHANNELS.previewVoice
  );
  const consumeAutoMixVoiceDesignClick = createTrustedClickGate(
    "[data-xiaoxi-auto-mix-voice-design]",
    AUTO_MIX_TRUSTED_CLICK_CHANNELS.designVoice
  );
  const consumeAutoMixVoiceApproveClick = createTrustedClickGate(
    "[data-xiaoxi-auto-mix-voice-approve]",
    AUTO_MIX_TRUSTED_CLICK_CHANNELS.approveVoice
  );
  const mixSlots = (value) => Array.isArray(value)
    ? value.map((slot) => ({
      name: String(slot?.name || ""),
      required: slot?.required !== false,
      assetIds: Array.isArray(slot?.assetIds)
        ? slot.assetIds.map((assetId) => String(assetId || ""))
        : [],
      ...(slot?.fixedAssetId == null
        ? {}
        : { fixedAssetId: String(slot.fixedAssetId || "") }),
      ...(slot?.minDurationMs == null
        ? {}
        : { minDurationMs: Number(slot.minDurationMs) }),
      ...(slot?.maxDurationMs == null
        ? {}
        : { maxDurationMs: Number(slot.maxDurationMs) }),
      ...(slot?.targetDurationMs == null
        ? {}
        : { targetDurationMs: Number(slot.targetDurationMs) })
    }))
    : [];
  const mixConstraints = (value) => ({
    ...(Object.hasOwn(value || {}, "allowRepeatedAssets")
      ? { allowRepeatedAssets: value.allowRepeatedAssets === true }
      : {}),
    ...(value?.minDurationMs == null
      ? {}
      : { minDurationMs: Number(value.minDurationMs) }),
    ...(value?.maxDurationMs == null
      ? {}
      : { maxDurationMs: Number(value.maxDurationMs) }),
    ...(value?.scoreWeights && typeof value.scoreWeights === "object"
      ? {
        scoreWeights: {
          durationFit: Number(value.scoreWeights.durationFit),
          diversity: Number(value.scoreWeights.diversity),
          freshness: Number(value.scoreWeights.freshness)
        }
      }
      : {})
  });
  return {
    status: () => ipcRenderer.invoke("content-engine:status"),
    batch: Object.fromEntries(Object.entries(batchChannels).map(([action, channel]) => [
      action, (payload = {}) => ipcRenderer.invoke(channel, batchClicks[action]
        ? { ...payload, clickToken: batchClicks[action]() } : payload)
    ])),
    restart: () => ipcRenderer.invoke("content-engine:restart"),
    library: {
      list: (payload) => ipcRenderer.invoke("content-engine:list-assets", {
        includeArchived: payload?.includeArchived === true,
        limit: Number(payload?.limit || 200)
      }),
      chooseFiles: () => ipcRenderer.invoke("content-engine:choose-files"),
      chooseFolder: (payload) => ipcRenderer.invoke("content-engine:choose-folder", {
        recursive: payload?.recursive !== false
      }),
      // Dragged-in files and folders (user request 2026-11-18). Electron 32 no longer puts a path
      // on File, so the preload asks webUtils for it. The page hands over the dropped File objects
      // themselves, never path strings, so it cannot import a file the user did not drop.
      importDropped: (files) => {
        const { webUtils } = require("electron");
        const paths = Array.from(files || []).slice(0, 501).map((file) => {
          try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
        }).filter(Boolean);
        if (paths.length === 0) {
          return Promise.resolve({
            ok: true,
            data: {
              cancelled: false,
              items: [],
              createdAssets: 0,
              createdLocations: 0,
              skippedCount: 0,
              unreadableFolders: 0,
              skipped: [],
              hasMore: false
            }
          });
        }
        return ipcRenderer.invoke("content-engine:import-paths", { paths });
      },
      probe: (payload) => ipcRenderer.invoke("content-engine:probe-asset", {
        assetId: String(payload?.assetId || "")
      }),
      probePending: (payload) => ipcRenderer.invoke("content-engine:probe-pending", {
        limit: Number(payload?.limit || 10)
      }),
      updateRights: (payload) => ipcRenderer.invoke(
        "content-engine:update-asset-rights",
        {
          assetId: String(payload?.assetId || ""),
          rightsStatus: String(payload?.rightsStatus || "")
        }
      ),
      archive: (payload) => ipcRenderer.invoke("content-engine:archive-asset", {
        assetId: String(payload?.assetId || "")
      }),
      restore: (payload) => ipcRenderer.invoke("content-engine:restore-asset", {
        assetId: String(payload?.assetId || "")
      }),
      reveal: (payload) => ipcRenderer.invoke("content-engine:reveal-asset", {
        assetId: String(payload?.assetId || "")
      })
    },
    productions: {
      summary: () => ipcRenderer.invoke("content-engine:production-summary"),
      usage: (payload = {}) => ipcRenderer.invoke("content-engine:provider-usage", {
        taskId: payload.taskId ? String(payload.taskId) : undefined,
        batchId: payload.batchId ? String(payload.batchId) : undefined,
        limit: payload.limit
      }),
      list: (payload = {}) => ipcRenderer.invoke("content-engine:list-productions", payload)
    },
    tasks: {
      get: (payload) => ipcRenderer.invoke("content-engine:get-task", payload),
      list: (payload) => ipcRenderer.invoke("content-engine:list-tasks", {
        status: payload?.status == null ? undefined : String(payload.status),
        limit: Number(payload?.limit || 200)
      }),
      pause: (payload) => ipcRenderer.invoke("content-engine:pause-task", {
        taskId: String(payload?.taskId || "")
      }),
      resume: (payload) => ipcRenderer.invoke("content-engine:resume-task", {
        taskId: String(payload?.taskId || "")
      }),
      cancel: (payload) => ipcRenderer.invoke("content-engine:cancel-task", {
        taskId: String(payload?.taskId || "")
      })
    },
    finished: {
      list: (payload) => ipcRenderer.invoke("content-engine:list-finished", {
        limit: Number(payload?.limit || 200)
      }),
      chooseAndRegister: (payload) => ipcRenderer.invoke(
        "content-engine:choose-and-register-finished",
        {
          title: String(payload?.title || ""),
          taskId: String(payload?.taskId || "")
        }
      ),
      open: (payload) => ipcRenderer.invoke("content-engine:open-finished", {
        finishedVideoId: String(payload?.finishedVideoId || "")
      }),
      reveal: (payload) => ipcRenderer.invoke("content-engine:reveal-finished", {
        finishedVideoId: String(payload?.finishedVideoId || "")
      }),
      download: (payload) => ipcRenderer.invoke("content-engine:download-finished", {
        finishedVideoId: String(payload?.finishedVideoId || "")
      }),
      delete: (payload) => ipcRenderer.invoke("content-engine:delete-finished", {
        finishedVideoId: String(payload?.finishedVideoId || "")
      })
    },
    settings: {
      status: () => ipcRenderer.invoke("content-engine:settings-status"),
      volcengineTtsStatus: () => ipcRenderer.invoke("content-engine:volcengine-tts-status"),
      saveVolcengineTtsKey: (payload) => saveEncryptedVolcengineSetting(
        "content-engine:volcengine-tts-encryption", "content-engine:save-volcengine-tts-key",
        () => String(payload?.apiKey || ""), "火山语音 Key 安全传输失败，请重试。"
      ),
      volcengineArkStatus: () => ipcRenderer.invoke("content-engine:volcengine-ark-status"),
      saveVolcengineArkKey: (payload) => saveEncryptedVolcengineSetting(
        "content-engine:volcengine-ark-encryption", "content-engine:save-volcengine-ark-key",
        () => String(payload?.apiKey || ""), "火山方舟 Key 安全传输失败，请重试。"
      ),
      volcengineAsrStatus: () => ipcRenderer.invoke("content-engine:volcengine-asr-status"),
      saveVolcengineAsrCredentials: (payload) => saveEncryptedVolcengineSetting(
        "content-engine:volcengine-asr-encryption", "content-engine:save-volcengine-asr-credentials",
        () => JSON.stringify({ appId: String(payload?.appId || "").trim(), accessToken: String(payload?.accessToken || "").trim() }),
        "火山识别 Key 安全传输失败，请重试。"
      ),
      bailianKeyStatus: () => ipcRenderer.invoke(
        "content-engine:bailian-key-status"
      ),
      saveBailianKey: async (payload) => {
        const handshake = await ipcRenderer.invoke(
          "content-engine:bailian-key-encryption"
        );
        if (!handshake?.ok || !handshake.data?.keyId || !handshake.data?.publicKey) {
          return handshake;
        }
        try {
          const ciphertext = publicEncrypt(
            {
              key: handshake.data.publicKey,
              padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
              oaepHash: "sha256"
            },
            Buffer.from(String(payload?.apiKey || ""), "utf8")
          ).toString("base64");
          const apiHost = String(payload?.apiHost || "").trim();
          return ipcRenderer.invoke("content-engine:save-bailian-key", {
            keyId: String(handshake.data.keyId),
            ciphertext,
            ...(apiHost ? { apiHost } : {})
          });
        } catch {
          return {
            ok: false,
            code: "BAILIAN_KEY_ENCRYPTION_INVALID",
            error: "百炼 Key 安全传输失败，请重试。"
          };
        }
      },
      deleteBailianKey: () => ipcRenderer.invoke(
        "content-engine:delete-bailian-key"
      ),
      chooseCacheDirectory: () => ipcRenderer.invoke(
        "content-engine:choose-cache-directory"
      ),
      updateCacheLimit: (payload) => ipcRenderer.invoke(
        "content-engine:update-cache-limit",
        { limitGb: Number(payload?.limitGb || 0) }
      )
    },
    creative: {
      analyzeAssets: (payload) => ipcRenderer.invoke(
        "content-engine:analyze-assets",
        {
          assetIds: Array.isArray(payload?.assetIds)
            ? payload.assetIds.map((item) => String(item || ""))
            : []
        }
      ),
      listSegments: (payload) => ipcRenderer.invoke(
        "content-engine:list-media-segments",
        {
          ...(payload?.assetId == null
            ? {}
            : { assetId: String(payload.assetId || "") }),
          ...(payload?.role == null ? {} : { role: String(payload.role || "") }),
          limit: Number(payload?.limit || 2_000)
        }
      ),
      importMusicCatalogTrack: (payload) => ipcRenderer.invoke(
        AUTO_MIX_TRUSTED_CLICK_CHANNELS.importMusic,
        {
          displayName: String(payload?.displayName || ""),
          source: String(payload?.source || ""),
          commercialScope: String(payload?.commercialScope || ""),
          commercialUseAllowed: payload?.commercialUseAllowed === true,
          licenseStatus: String(payload?.licenseStatus || "unknown"),
          expiresAt: payload?.expiresAt == null ? null : String(payload.expiresAt || ""),
          credentialReference: String(payload?.credentialReference || ""),
          bpm: payload?.bpm == null ? null : Number(payload.bpm),
          moods: Array.isArray(payload?.moods)
            ? payload.moods.map((item) => String(item || ""))
            : [],
          energy: Number(payload?.energy ?? 0.5),
          loopStartMs: payload?.loopStartMs == null ? null : Number(payload.loopStartMs),
          loopEndMs: payload?.loopEndMs == null ? null : Number(payload.loopEndMs),
          clickToken: consumeAutoMixMusicImportClick()
        }
      ),
      listMusicCatalogTracks: () => ipcRenderer.invoke(
        "content-engine:list-music-catalog-tracks",
        {}
      ),
      listAutoMixVoicePersonas: () => ipcRenderer.invoke(
        "content-engine:list-auto-mix-voice-personas",
        {}
      ),
      designAutoMixVoicePersona: (payload) => ipcRenderer.invoke(
        AUTO_MIX_TRUSTED_CLICK_CHANNELS.designVoice,
        {
          voicePersonaId: String(payload?.voicePersonaId || ""),
          clickToken: consumeAutoMixVoiceDesignClick()
        }
      ),
      previewAutoMixVoicePersona: (payload) => ipcRenderer.invoke(
        AUTO_MIX_TRUSTED_CLICK_CHANNELS.previewVoice,
        {
          voicePersonaId: String(payload?.voicePersonaId || ""),
          // Passed as given: the main process refuses anything but a boolean, where
          // coercing here could turn a free replay into a paid synthesis.
          ...(payload?.cacheOnly === undefined ? {} : { cacheOnly: payload.cacheOnly }),
          clickToken: consumeAutoMixVoicePreviewClick()
        }
      ),
      approveAutoMixVoicePersona: (payload) => ipcRenderer.invoke(
        AUTO_MIX_TRUSTED_CLICK_CHANNELS.approveVoice,
        {
          voicePersonaId: String(payload?.voicePersonaId || ""),
          clickToken: consumeAutoMixVoiceApproveClick()
        }
      ),
      listPackagingPresets: (payload) => ipcRenderer.invoke(
        "content-engine:list-packaging-presets",
        payload?.kind ? { kind: String(payload.kind) } : {}
      ),
      listBrandProfiles: () => ipcRenderer.invoke(
        "content-engine:list-brand-profiles",
        {}
      ),
      saveBrandProfile: (payload) => ipcRenderer.invoke(
        "content-engine:save-brand-profile",
        {
          ...(payload?.brandProfileId == null
            ? {}
            : { brandProfileId: String(payload.brandProfileId || "") }),
          name: String(payload?.name || ""),
          ...(payload?.logoAssetId == null ? {} : { logoAssetId: String(payload.logoAssetId || "") }),
          primaryColor: String(payload?.primaryColor || ""),
          accentColor: String(payload?.accentColor || ""),
          fontPreset: String(payload?.fontPreset || ""),
          ...(payload?.referenceAssetId == null
            ? {}
            : { referenceAssetId: String(payload.referenceAssetId || "") }),
          outroText: String(payload?.outroText || "")
        }
      ),
      getPackagingCostEstimate: (payload) => ipcRenderer.invoke(
        "content-engine:get-packaging-cost-estimate",
        {
          candidateIds: Array.isArray(payload?.candidateIds)
            ? payload.candidateIds.map((item) => String(item || ""))
            : [],
          coverMode: String(payload?.coverMode || "ai_generate"),
          ...(payload?.packagingMode == null
            ? {}
            : { packagingMode: String(payload.packagingMode || "") }),
          ...(payload?.plannedCount == null ? {} : { plannedCount: Number(payload.plannedCount) }),
          ...(payload?.assetIds == null ? {} : { assetIds: payload.assetIds.map((item) => String(item || "")) }),
          ...(payload?.generationKind == null ? {} : { generationKind: String(payload.generationKind || "") })
        }
      ),
      recordMediaReview: (payload) => ipcRenderer.invoke(
        "content-engine:record-media-review",
        {
          candidateId: String(payload?.candidateId || ""),
          device: String(payload?.device || "phone"),
          verdict: String(payload?.verdict || "pass"),
          reason: String(payload?.reason || ""),
          reviewer: String(payload?.reviewer || "")
        }
      ),
      listMediaReviews: (payload) => ipcRenderer.invoke(
        "content-engine:list-media-reviews",
        { candidateId: String(payload?.candidateId || "") }
      ),
      packageGeneratedVideos: (payload) => ipcRenderer.invoke(
        "content-engine:package-generated-videos",
        {
          candidateIds: Array.isArray(payload?.candidateIds)
            ? payload.candidateIds.map((item) => String(item || ""))
            : [],
          packagingMode: String(payload?.packagingMode || "auto"),
          ...(payload?.packagingPresetId == null
            ? {}
            : { packagingPresetId: String(payload.packagingPresetId || "") }),
          ...(payload?.brandProfileId == null
            ? {}
            : { brandProfileId: String(payload.brandProfileId || "") }),
          coverMode: String(payload?.coverMode || "ai_generate"),
          reuseCover: payload?.reuseCover !== false
        }
      ),
      repackageVideo: (payload) => ipcRenderer.invoke(
        "content-engine:repackage-video",
        {
          candidateId: String(payload?.candidateId || ""),
          packagingMode: String(payload?.packagingMode || "auto"),
          ...(payload?.packagingPresetId == null
            ? {}
            : { packagingPresetId: String(payload.packagingPresetId || "") }),
          ...(payload?.brandProfileId == null
            ? {}
            : { brandProfileId: String(payload.brandProfileId || "") }),
          coverMode: String(payload?.coverMode || "ai_generate"),
          reuseCover: true,
          ...visualRendererPayload(payload?.visualRenderer)
        }
      ),
      preflightVisualComparison: (payload) => ipcRenderer.invoke(
        "content-engine:preflight-visual-comparison",
        { candidateId: String(payload?.candidateId || "") }
      ),
      createVisualComparisonTask: (payload) => ipcRenderer.invoke(
        "content-engine:create-visual-comparison-task",
        { candidateId: String(payload?.candidateId || "") }
      ),
      backfillCovers: () => ipcRenderer.invoke("content-engine:backfill-covers"),
      regenerateCover: (payload) => ipcRenderer.invoke(
        "content-engine:regenerate-cover",
        { candidateId: String(payload?.candidateId || ""), ...(payload?.recover === true ? { recover: true } : {}) }
      ),
      updateCoverTitle: (payload) => ipcRenderer.invoke(
        "content-engine:update-cover-title",
        { candidateId: String(payload?.candidateId || ""), headlineLines: payload?.headlineLines }
      ),
      getGenerated: (payload) => ipcRenderer.invoke(CONTENT_ENGINE_CHANNELS.getGeneratedVideo, payload),
      listGenerated: (payload) => ipcRenderer.invoke(
        "content-engine:list-generated-videos",
        {
          ...(payload?.taskId == null ? {} : { taskId: String(payload.taskId || "") }),
          ...(payload?.projectId == null
            ? {}
            : { projectId: String(payload.projectId || "") }),
          ...(payload?.status == null ? {} : { status: String(payload.status || "") }),
          limit: Number(payload?.limit || 500)
        }
      ),
      regenerate: (payload) => ipcRenderer.invoke(
        "content-engine:regenerate-video",
        { candidateId: String(payload?.candidateId || "") }
      ),
      reject: (payload) => ipcRenderer.invoke(
        "content-engine:reject-generated-video",
        { candidateId: String(payload?.candidateId || "") }
      ),
      queue: (payload) => ipcRenderer.invoke(
        "content-engine:queue-generated-videos",
        {
          candidateIds: Array.isArray(payload?.candidateIds)
            ? payload.candidateIds.map((item) => String(item || ""))
            : [],
          channel: String(payload?.channel || "internal")
        }
      ),
      mediaUrl: (payload) => ipcRenderer.invoke(
        "content-engine:generated-media-url",
        {
          candidateId: String(payload?.candidateId || ""),
          variant: payload?.variant === "thumbnail" ? "thumbnail" : "video"
        }
      ),
      open: (payload) => ipcRenderer.invoke(
        "content-engine:open-generated-video",
        { candidateId: String(payload?.candidateId || "") }
      ),
      exportCandidate: (payload) => ipcRenderer.invoke(
        "content-engine:export-candidate",
        { candidateId: String(payload?.candidateId || "") }
      ),
      downloadCandidate: (payload) => ipcRenderer.invoke(
        "content-engine:download-candidate",
        { candidateId: String(payload?.candidateId || ""), ...(payload?.variant != null ? { variant: payload.variant } : {}) }
      ),
      reveal: (payload) => ipcRenderer.invoke(
        "content-engine:reveal-generated-video",
        { candidateId: String(payload?.candidateId || "") }
      )
    },
    mix: {
      createProject: (payload) => ipcRenderer.invoke(
        "content-engine:create-mix-project",
        {
          name: String(payload?.name || ""),
          slots: mixSlots(payload?.slots),
          constraints: mixConstraints(payload?.constraints)
        }
      ),
      updateProject: (payload) => ipcRenderer.invoke(
        "content-engine:update-mix-project",
        {
          projectId: String(payload?.projectId || ""),
          ...(Object.hasOwn(payload || {}, "name")
            ? { name: String(payload.name || "") }
            : {}),
          ...(Object.hasOwn(payload || {}, "slots")
            ? { slots: mixSlots(payload.slots) }
            : {}),
          ...(Object.hasOwn(payload || {}, "constraints")
            ? { constraints: mixConstraints(payload.constraints) }
            : {})
        }
      ),
      getProject: (payload) => ipcRenderer.invoke(
        "content-engine:get-mix-project",
        { projectId: String(payload?.projectId || "") }
      ),
      listProjects: (payload) => ipcRenderer.invoke(
        "content-engine:list-mix-projects",
        { limit: Number(payload?.limit || 500) }
      ),
      calculateCombinations: (payload) => ipcRenderer.invoke(
        "content-engine:calculate-mix-combinations",
        { projectId: String(payload?.projectId || "") }
      ),
      generateCandidates: (payload) => ipcRenderer.invoke(
        "content-engine:generate-mix-candidates",
        {
          projectId: String(payload?.projectId || ""),
          limit: Number(payload?.limit || 20),
          ...(payload?.seed == null ? {} : { seed: payload.seed })
        }
      ),
      listCandidates: (payload) => ipcRenderer.invoke(
        "content-engine:list-mix-candidates",
        {
          ...(payload?.projectId == null
            ? {}
            : { projectId: String(payload.projectId || "") }),
          ...(payload?.reviewStatus == null
            ? {}
            : { reviewStatus: String(payload.reviewStatus || "") }),
          limit: Number(payload?.limit || 500)
        }
      ),
      reviewCandidate: (payload) => ipcRenderer.invoke(
        "content-engine:review-mix-candidate",
        {
          candidateId: String(payload?.candidateId || ""),
          reviewStatus: String(payload?.reviewStatus || ""),
          ...(payload?.reviewNote == null
            ? {}
            : { reviewNote: String(payload.reviewNote || "") })
        }
      )
    },
    publishQueue: {
      list: (payload) => ipcRenderer.invoke("content-engine:list-publish-queue", {
        ...(payload?.status == null ? {} : { status: String(payload.status || "") }),
        limit: Number(payload?.limit || 500)
      }),
      update: (payload) => ipcRenderer.invoke(
        "content-engine:update-publish-queue-item",
        {
          queueItemId: String(payload?.queueItemId || ""),
          status: String(payload?.status || ""),
          ...(payload?.errorMessage == null
            ? {}
            : { errorMessage: String(payload.errorMessage || "") })
        }
      )
    },
    exportPackages: {
      render: (payload) => ipcRenderer.invoke(
        "content-engine:render-mix-candidate",
        {
          candidateId: String(payload?.candidateId || ""),
          ...(Array.isArray(payload?.platforms)
            ? { platforms: payload.platforms.map((item) => String(item || "")) }
            : {}),
          ...(payload?.title == null ? {} : { title: String(payload.title || "") }),
          ...(payload?.description == null
            ? {}
            : { description: String(payload.description || "") })
        }
      ),
      list: (payload) => ipcRenderer.invoke(
        "content-engine:list-export-packages",
        {
          ...(payload?.candidateId == null
            ? {}
            : { candidateId: String(payload.candidateId || "") }),
          limit: Number(payload?.limit || 500)
        }
      ),
      open: (payload) => ipcRenderer.invoke(
        "content-engine:open-export-package",
        { packageId: String(payload?.packageId || "") }
      ),
      reveal: (payload) => ipcRenderer.invoke(
        "content-engine:reveal-export-package",
        { packageId: String(payload?.packageId || "") }
      )
    },
    onUpdate: (callback) => {
      if (typeof callback !== "function") return () => {};
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("content-engine:update", handler);
      return () => ipcRenderer.removeListener("content-engine:update", handler);
    }
  };
}
function createPreloadApis(ipcRenderer) {
  const consumeWorkflowStart = createTrustedClickGate("[data-xiaoxi-workflow-start]");
  const consumeWorkflowSave = createTrustedClickGate("[data-xiaoxi-workflow-save]");
  const consumeWorkflowResolution = createTrustedClickBindingGate("[data-xiaoxi-workflow-resolve]");
  const consumeTouchImages = createTrustedClickGate("[data-xiaoxi-touch-images]");
  const consumeBatchClick = createTrustedClickGate("[data-xiaoxi-batch-authorize]");
  const consumeAutoReplyClick = createTrustedClickGate("[data-xiaoxi-auto-reply-start], [data-xiaoxi-auto-reply-acknowledge], [data-xiaoxi-auto-reply-resume]");
  return {
    licenseAuth: {
      status: () => ipcRenderer.invoke("license-auth:status"),
      activate: (code) => ipcRenderer.invoke("license-auth:activate", { code: String(code || "") }),
      logout: () => ipcRenderer.invoke("license-auth:logout")
    },
    account: {
      status: () => ipcRenderer.invoke("account:status"),
      billing: () => ipcRenderer.invoke("account:billing"),
      login: (payload) => ipcRenderer.invoke("account:login", { phone: String(payload?.phone || ""), password: String(payload?.password || "") }),
      loginDemo: () => ipcRenderer.invoke("account:demo-login"),
      update: (payload) => ipcRenderer.invoke("account:update", {
        action: payload?.action === "setup" ? "setup" : "password",
        phone: String(payload?.phone || ""), password: String(payload?.password || ""),
        currentPassword: String(payload?.currentPassword || ""), newPassword: String(payload?.newPassword || "")
      }),
      logout: () => ipcRenderer.invoke("account:logout"),
      adminState: () => ipcRenderer.invoke("account:admin-state"),
      adminUnlock: (password) => ipcRenderer.invoke("account:admin-unlock", { password: String(password || "") }),
      adminList: () => ipcRenderer.invoke("account:admin-list"),
      adminCreate: (payload) => ipcRenderer.invoke("account:admin-create", {
        phone: String(payload?.phone || ""), password: String(payload?.password || ""), displayName: String(payload?.displayName || ""),
        note: String(payload?.note || ""), expiresAt: Number.isFinite(payload?.expiresAt) ? payload.expiresAt : null,
        parentId: payload?.parentId, quotaPoints: payload?.quotaPoints
      }),
      adminEvents: (payload) => ipcRenderer.invoke("account:admin-events", { accountId: payload?.accountId, before: payload?.before }),
      adminCharges: (payload) => ipcRenderer.invoke("account:admin-charges", { accountId: payload?.accountId, before: payload?.before }),
      adminAction: (payload) => ipcRenderer.invoke("account:admin-action", {
        id: payload?.id, action: String(payload?.action || ""), enabled: payload?.enabled, status: payload?.status,
        deviceId: payload?.deviceId, password: payload?.password, expiresAt: payload?.expiresAt,
        quotaPoints: payload?.quotaPoints, points: payload?.points, note: payload?.note, requestId: payload?.requestId
      }),
      onChanged: (callback) => {
        const handler = () => callback();
        ipcRenderer.on("account:changed", handler);
        return () => ipcRenderer.removeListener("account:changed", handler);
      },
      // 免费体验: a feature was asked for in the trial; the page shows how to get a real account.
      onTrialBlocked: (callback) => {
        const handler = () => callback();
        ipcRenderer.on("account:trial-blocked", handler);
        return () => ipcRenderer.removeListener("account:trial-blocked", handler);
      }
    },
    content: createContentEngineApi(ipcRenderer),
    workflow: {
      status: () => ipcRenderer.invoke("wechat-workflow:status"),
      start: () => ipcRenderer.invoke("wechat-workflow:start", { clickToken: consumeWorkflowStart() }),
      pause: () => ipcRenderer.invoke("wechat-workflow:pause"),
      resume: () => ipcRenderer.invoke("wechat-workflow:resume", { clickToken: consumeWorkflowStart() }),
      chooseTouchImages: () => ipcRenderer.invoke("wechat-workflow:choose-touch-images", { clickToken: consumeTouchImages() }),
      listTouchFavorites: () => ipcRenderer.invoke("wechat-workflow:list-touch-favorites"),
      addTask: (payload) => ipcRenderer.invoke("wechat-workflow:add-task", { ...payload, clickToken: consumeWorkflowSave() }),
      updateTask: (payload) => ipcRenderer.invoke("wechat-workflow:update-task", { ...payload, clickToken: consumeWorkflowSave() }),
      getTask: (id) => ipcRenderer.invoke("wechat-workflow:get-task", { id: String(id || "") }),
      cancelTask: (id) => ipcRenderer.invoke("wechat-workflow:cancel-task", { id: String(id || "") }),
      deleteTasks: (ids, unsuccessfulOnly = false) => ipcRenderer.invoke("wechat-workflow:delete-tasks", { ids, unsuccessfulOnly, clickToken: consumeWorkflowSave() }),
      retryTask: (id, andStart = false) => ipcRenderer.invoke("wechat-workflow:retry-task", { id: String(id || ""), andStart, clickToken: andStart ? consumeWorkflowStart() : consumeWorkflowSave() }),
      retrySkipped: (id, contactIds, andStart = false) => ipcRenderer.invoke("wechat-workflow:retry-skipped", { id: String(id || ""), ...(contactIds ? { contactIds } : {}), andStart, clickToken: andStart ? consumeWorkflowStart() : consumeWorkflowSave() }),
      retryAllAndStart: () => ipcRenderer.invoke("wechat-workflow:retry-all-and-start", { clickToken: consumeWorkflowStart() }),
      settleSkipped: (id) => ipcRenderer.invoke("wechat-workflow:settle-skipped", { id: String(id || ""), clickToken: consumeWorkflowStart() }),
      resolveTouchUnknown: (id, resolution) => {
        const click = consumeWorkflowResolution();
        return ipcRenderer.invoke("wechat-workflow:resolve-touch-unknown", {
          id: String(id || ""), resolution: String(resolution || ""), clickToken: click?.token || "",
          clickedTaskId: click?.taskId || "", clickedResolution: click?.resolution || ""
        });
      },
      removeRecipient: (id) => ipcRenderer.invoke("wechat-workflow:remove-recipient", { id: String(id || "") }),
      unreachableList: () => ipcRenderer.invoke("wechat-workflow:unreachable-list"),
      getTouchReport: (taskId = "", refreshDb = true, windowDays) => ipcRenderer.invoke("wechat-workflow:touch-report", { taskId: String(taskId || ""), refreshDb: refreshDb !== false, ...(windowDays ? { windowDays: Number(windowDays) } : {}) }),
      analyzeTouchReport: (taskId = "", windowDays) => ipcRenderer.invoke("wechat-workflow:touch-report-analyze", { taskId: String(taskId || ""), ...(windowDays ? { windowDays: Number(windowDays) } : {}), clickToken: consumeWorkflowSave() }),
      getAutoReplyReport: (days = 7) => ipcRenderer.invoke("wechat-workflow:auto-reply-report", { days }),
      getMomentsReport: (days = 7) => ipcRenderer.invoke("wechat-workflow:moments-report", { days }),
      removeUnreachable: (entries, deleteInWechat) => ipcRenderer.invoke("wechat-workflow:remove-unreachable", { entries, deleteInWechat: deleteInWechat === true, clickToken: consumeWorkflowSave() }),
      stopUnreachableDelete: () => ipcRenderer.invoke("wechat-workflow:stop-unreachable-delete"),
      restoreUnreachable: (entry) => ipcRenderer.invoke("wechat-workflow:restore-unreachable", { entry, clickToken: consumeWorkflowSave() }),
      addRecipients: (contactIds) => ipcRenderer.invoke("wechat-workflow:add-recipients", { contactIds, clickToken: consumeWorkflowSave() }),
      setReplyEnabled: (enabled) => ipcRenderer.invoke("wechat-workflow:set-reply-enabled", { enabled: enabled === true }),
      showFloating: () => ipcRenderer.invoke("wechat-workflow:show-floating"),
      // 小玺's window: take clicks only on 小玺 and its bubble, move by dragging, keep the place.
      spriteInteractive: (interactive) => ipcRenderer.send("wechat-workflow:sprite-interactive", interactive === true),
      spriteDragStart: () => ipcRenderer.send("wechat-workflow:sprite-drag-start"),
      spriteDragEnd: () => ipcRenderer.invoke("wechat-workflow:sprite-drag-end"),
      spriteWalk: (dx) => ipcRenderer.invoke("wechat-workflow:sprite-walk", Number(dx)),
      spriteWalkStop: () => ipcRenderer.send("wechat-workflow:sprite-walk-stop"),
      // Right-click menu (回到软件 / 藏到边上 / 先隐藏) and leaning out from a side of the screen (2026-11-12).
      spriteMenu: () => ipcRenderer.send("wechat-workflow:sprite-menu"),
      spritePeek: (out) => ipcRenderer.send("wechat-workflow:sprite-peek", out === true),
      spriteDockState: () => ipcRenderer.invoke("wechat-workflow:sprite-dock-state"),
      onSpriteDock: (callback) => {
        const handler = (_event, dock) => callback(dock);
        ipcRenderer.on("wechat-workflow:sprite-dock", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:sprite-dock", handler);
      },
      onSpriteCursor: (callback) => {
        const handler = (_event, point) => callback(point);
        ipcRenderer.on("wechat-workflow:sprite-cursor", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:sprite-cursor", handler);
      },
      onSpriteDrag: (callback) => {
        const handler = (_event, speed) => callback(speed);
        ipcRenderer.on("wechat-workflow:sprite-drag", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:sprite-drag", handler);
      },
      onSpriteSay: (callback) => {
        const handler = (_event, line) => callback(line);
        ipcRenderer.on("wechat-workflow:sprite-say", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:sprite-say", handler);
      },
      showMain: (intent) => ipcRenderer.invoke("wechat-workflow:show-main", intent),
      onNavigate: (callback) => {
        const handler = (_event, intent) => callback(intent);
        ipcRenderer.on("wechat-workflow:navigate", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:navigate", handler);
      },
      onUpdate: (callback) => {
        const handler = (_event, state) => callback(state);
        ipcRenderer.on("wechat-workflow:update", handler);
        return () => ipcRenderer.removeListener("wechat-workflow:update", handler);
      }
    },
    autoReply: {
      status: () => ipcRenderer.invoke("auto-reply:status"),
      start: (payload = {}) => ipcRenderer.invoke("auto-reply:start", {
        clickToken: consumeAutoReplyClick(),
        contactId: String(payload?.contactId || "")
      }),
      pause: () => ipcRenderer.invoke("auto-reply:pause"),
      showMain: () => ipcRenderer.invoke("auto-reply:show-main"),
      acknowledgeManualFollowup: () => ipcRenderer.invoke("auto-reply:acknowledge-manual-followup", { clickToken: consumeAutoReplyClick() }),
      resumeContact: (contactId) => ipcRenderer.invoke("auto-reply:resume-contact", {
        clickToken: consumeAutoReplyClick(),
        contactId: String(contactId || "")
      }),
      onUpdate: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("auto-reply:update", handler);
        return () => ipcRenderer.removeListener("auto-reply:update", handler);
      }
    },
    aiExpert: {
      status: () => ipcRenderer.invoke("ai-expert:status"),
      read: () => ipcRenderer.invoke("ai-expert:read"),
      conversation: () => ipcRenderer.invoke("ai-expert:conversation"),
      chat: (payload) => ipcRenderer.invoke("ai-expert:chat", {
        message: String(payload?.message || ""),
        ...(typeof payload?.expertRules === "string" ? { expertRules: payload.expertRules } : {}),
        ...(typeof payload?.businessKnowledge === "string" ? { businessKnowledge: payload.businessKnowledge } : {})
      }),
      save: (payload) => ipcRenderer.invoke("ai-expert:save", {
        expertRules: String(payload?.expertRules || ""), businessKnowledge: String(payload?.businessKnowledge || "")
      }),
      chooseAndImport: (kind) => ipcRenderer.invoke("ai-expert:choose-and-import", String(kind || "")),
      remove: (kind) => ipcRenderer.invoke("ai-expert:remove", String(kind || ""))
    },
    contactSync: {
      status: () => ipcRenderer.invoke("contact-sync:status"),
      sync: () => ipcRenderer.invoke("contact-sync:sync"),
      capture: () => ipcRenderer.invoke("contact-sync:capture"),
      chooseWechatExe: () => ipcRenderer.invoke("contact-sync:choose-wechat-exe"),
      chooseWechatRoot: () => ipcRenderer.invoke("contact-sync:choose-wechat-root"),
      autoDetectPaths: () => ipcRenderer.invoke("contact-sync:auto-detect-paths")
    },
    deepSeekApi: {
      status: () => ipcRenderer.invoke("deepseek-api:status"),
      save: (payload) => ipcRenderer.invoke("deepseek-api:save", payload),
      test: (payload) => ipcRenderer.invoke("deepseek-api:test", payload),
      remove: () => ipcRenderer.invoke("deepseek-api:delete")
    },
    diagnostics: {
      status: () => ipcRenderer.invoke("diagnostics:status"),
      openFolder: () => ipcRenderer.invoke("diagnostics:open-folder"),
      export: () => ipcRenderer.invoke("diagnostics:export"),
      reportRendererError: (payload) => ipcRenderer.send("diagnostics:renderer-error", payload)
    },
    rolePreferences: createRolePreferencesApi(ipcRenderer),
    feedback: createFeedbackApi(ipcRenderer),
    cloudMaintenance: {
      status: () => ipcRenderer.invoke("cloud:status"),
      check: () => ipcRenderer.invoke("cloud:check"),
      announcements: () => ipcRenderer.invoke("cloud:announcements"),
      readAnnouncement: (sequence) => ipcRenderer.invoke("cloud:readAnnouncement", sequence),
      readAnnouncements: () => ipcRenderer.invoke("cloud:readAnnouncements"),
      releaseHistory: () => ipcRenderer.invoke("cloud:releaseHistory"),
      consent: (enabled) => ipcRenderer.invoke("cloud:consent", enabled === true),
      upload: () => ipcRenderer.invoke("cloud:upload"),
      restart: () => ipcRenderer.invoke("cloud:restart"),
      cancelUpdate: () => ipcRenderer.invoke("cloud:cancelUpdate"),
      acknowledgeUpdate: () => ipcRenderer.invoke("cloud:acknowledgeUpdate"),
      acknowledgeConsentNotice: () => ipcRenderer.invoke("cloud:acknowledgeConsentNotice"),
      onUpdate: (callback) => {
        const handler = (_event, state) => callback(state);
        ipcRenderer.on("cloud:update", handler);
        return () => ipcRenderer.removeListener("cloud:update", handler);
      }
    },
    productDetail: {
      status: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.status),
      start: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.start),
      restart: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.restart),
      stop: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.stop),
      history: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.history),
      openFolder: (filename) => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.openFolder, String(filename || "")),
      downloadSettings: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.downloadSettings),
      chooseExportDir: () => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.chooseExportDir),
      setAutoOpenFolder: (enabled) => ipcRenderer.invoke(PRODUCT_DETAIL_CHANNELS.setAutoOpenFolder, Boolean(enabled)),
      onUpdate: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on(PRODUCT_DETAIL_CHANNELS.update, handler);
        return () => ipcRenderer.removeListener(PRODUCT_DETAIL_CHANNELS.update, handler);
      },
      onDownloadUpdate: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on(PRODUCT_DETAIL_CHANNELS.downloadUpdate, handler);
        return () => ipcRenderer.removeListener(PRODUCT_DETAIL_CHANNELS.downloadUpdate, handler);
      }
    },
    productDetailAiSettings: {
      status: () => ipcRenderer.invoke("product-detail-ai-settings:status"),
      save: (payload) => ipcRenderer.invoke("product-detail-ai-settings:save", {
        ...(Object.hasOwn(payload || {}, "apiKey")
          ? { apiKey: String(payload.apiKey || "") }
          : {}),
        ...(Object.hasOwn(payload || {}, "baseUrl")
          ? { baseUrl: String(payload.baseUrl || "") }
          : {}),
        ...(Object.hasOwn(payload || {}, "enabled")
          ? { enabled: payload.enabled === true }
          : {})
      }),
      delete: () => ipcRenderer.invoke("product-detail-ai-settings:delete"),
      validate: (payload) => ipcRenderer.invoke("product-detail-ai-settings:validate", {
        ...(Object.hasOwn(payload || {}, "apiKey")
          ? { apiKey: String(payload.apiKey || "") }
          : {}),
        ...(Object.hasOwn(payload || {}, "baseUrl")
          ? { baseUrl: String(payload.baseUrl || "") }
          : {}),
        ...(Object.hasOwn(payload || {}, "enabled")
          ? { enabled: payload.enabled === true }
          : {})
      })
    },
    touchTask: {
      start: (payload) => ipcRenderer.invoke("touch-task:start", { ...payload, clickToken: consumeBatchClick() }),
      status: () => ipcRenderer.invoke("touch-task:status"),
      retrySkipped: (payload = {}) => ipcRenderer.invoke("touch-task:retry-skipped", payload),
      pause: () => ipcRenderer.invoke("touch-task:pause"),
      resume: () => ipcRenderer.invoke("touch-task:resume", { clickToken: consumeBatchClick() }),
      stop: () => ipcRenderer.invoke("touch-task:stop"),
      resolveUnknown: (payload) => ipcRenderer.invoke("touch-task:resolve-unknown", payload),
      showMain: () => ipcRenderer.invoke("touch-task:show-main"),
      closeFloating: () => ipcRenderer.invoke("touch-task:close-floating"),
      onUpdate: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("touch-task:update", handler);
        return () => ipcRenderer.removeListener("touch-task:update", handler);
      }
    }
  };
}

module.exports = {
  createContentEngineApi,
  createMomentsCampaignApi,
  createMomentsPublishApi,
  createPreloadApis,
  createTrustedClickGate
};
