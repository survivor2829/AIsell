"use strict";

const { CHANNELS: BATCH_CHANNELS, ERRORS: BATCH_ERRORS, registerNarratedBatchIpc } = require("./narrated-batch-ipc.cjs");
const { CHANNELS: VOLCENGINE_TTS_CHANNELS, ARK_CHANNELS, ASR_CHANNELS, registerVolcengineTtsSettings } = require("./volcengine-tts-settings.cjs");
const { isProviderTaskType } = require("./content-engine-sidecar.cjs");

function invalid(code = "invalid_params") {
  throw Object.assign(new Error(code), { code });
}

const CONTENT_ENGINE_CHANNELS = Object.freeze({
  ...Object.fromEntries(Object.entries(BATCH_CHANNELS).map(([name, channel]) => [`batch_${name}`, channel])),
  status: "content-engine:status",
  restart: "content-engine:restart",
  listAssets: "content-engine:list-assets",
  chooseFiles: "content-engine:choose-files",
  chooseFolder: "content-engine:choose-folder",
  importPaths: "content-engine:import-paths",
  probeAsset: "content-engine:probe-asset",
  probePending: "content-engine:probe-pending",
  updateAssetRights: "content-engine:update-asset-rights",
  archiveAsset: "content-engine:archive-asset",
  restoreAsset: "content-engine:restore-asset",
  revealAsset: "content-engine:reveal-asset",
  listTasks: "content-engine:list-tasks",
  getTask: "content-engine:get-task",
  productionSummary: "content-engine:production-summary",
  providerUsage: "content-engine:provider-usage",
  listProductions: "content-engine:list-productions",
  pauseTask: "content-engine:pause-task",
  resumeTask: "content-engine:resume-task",
  cancelTask: "content-engine:cancel-task",
  listFinished: "content-engine:list-finished",
  chooseAndRegisterFinished: "content-engine:choose-and-register-finished",
  openFinished: "content-engine:open-finished",
  revealFinished: "content-engine:reveal-finished",
  downloadFinished: "content-engine:download-finished",
  deleteFinished: "content-engine:delete-finished",
  settingsStatus: "content-engine:settings-status",
  chooseCacheDirectory: "content-engine:choose-cache-directory",
  updateCacheLimit: "content-engine:update-cache-limit",
  volcengineTtsStatus: VOLCENGINE_TTS_CHANNELS.status,
  volcengineTtsEncryption: VOLCENGINE_TTS_CHANNELS.encryption,
  saveVolcengineTtsKey: VOLCENGINE_TTS_CHANNELS.save,
  volcengineArkStatus: ARK_CHANNELS.status,
  volcengineArkEncryption: ARK_CHANNELS.encryption,
  saveVolcengineArkKey: ARK_CHANNELS.save,
  volcengineAsrStatus: ASR_CHANNELS.status,
  volcengineAsrEncryption: ASR_CHANNELS.encryption,
  saveVolcengineAsrCredentials: ASR_CHANNELS.save,
  bailianKeyStatus: "content-engine:bailian-key-status",
  bailianKeyEncryption: "content-engine:bailian-key-encryption",
  saveBailianKey: "content-engine:save-bailian-key",
  deleteBailianKey: "content-engine:delete-bailian-key",
  analyzeAssets: "content-engine:analyze-assets",
  listMediaSegments: "content-engine:list-media-segments",
  importMusicCatalogTrack: "content-engine:import-music-catalog-track",
  listMusicCatalogTracks: "content-engine:list-music-catalog-tracks",
  listAutoMixVoicePersonas: "content-engine:list-auto-mix-voice-personas",
  designAutoMixVoicePersona: "content-engine:design-auto-mix-voice-persona",
  previewAutoMixVoicePersona: "content-engine:preview-auto-mix-voice-persona",
  approveAutoMixVoicePersona: "content-engine:approve-auto-mix-voice-persona",
  listPackagingPresets: "content-engine:list-packaging-presets",
  listBrandProfiles: "content-engine:list-brand-profiles",
  saveBrandProfile: "content-engine:save-brand-profile",
  getPackagingCostEstimate: "content-engine:get-packaging-cost-estimate",
  recordMediaReview: "content-engine:record-media-review",
  listMediaReviews: "content-engine:list-media-reviews",
  packageGeneratedVideos: "content-engine:package-generated-videos",
  repackageVideo: "content-engine:repackage-video",
  preflightVisualComparison: "content-engine:preflight-visual-comparison",
  createVisualComparisonTask: "content-engine:create-visual-comparison-task",
  backfillCovers: "content-engine:backfill-covers",
  regenerateCover: "content-engine:regenerate-cover",
  updateCoverTitle: "content-engine:update-cover-title",
  listGeneratedVideos: "content-engine:list-generated-videos",
  getGeneratedVideo: "content-engine:get-generated-video",
  regenerateVideo: "content-engine:regenerate-video",
  rejectGeneratedVideo: "content-engine:reject-generated-video",
  queueGeneratedVideos: "content-engine:queue-generated-videos",
  generatedMediaUrl: "content-engine:generated-media-url",
  openGeneratedVideo: "content-engine:open-generated-video",
  revealGeneratedVideo: "content-engine:reveal-generated-video",
  exportCandidate: "content-engine:export-candidate",
  downloadCandidate: "content-engine:download-candidate",
  createMixProject: "content-engine:create-mix-project",
  updateMixProject: "content-engine:update-mix-project",
  getMixProject: "content-engine:get-mix-project",
  listMixProjects: "content-engine:list-mix-projects",
  calculateMixCombinations: "content-engine:calculate-mix-combinations",
  generateMixCandidates: "content-engine:generate-mix-candidates",
  listMixCandidates: "content-engine:list-mix-candidates",
  reviewMixCandidate: "content-engine:review-mix-candidate",
  listPublishQueue: "content-engine:list-publish-queue",
  updatePublishQueueItem: "content-engine:update-publish-queue-item",
  renderMixCandidate: "content-engine:render-mix-candidate",
  listExportPackages: "content-engine:list-export-packages",
  openExportPackage: "content-engine:open-export-package",
  revealExportPackage: "content-engine:reveal-export-package",
  update: "content-engine:update"
});

const NARRATED_PROVIDER_CAPABILITIES = Object.freeze([
  "volcengine_ark", "volcengine_asr", "volcengine_tts"
]);

function providerCapabilitiesForTask(task = {}) {
  const taskType = task?.task_type;
  if (Array.isArray(task?.required_capabilities)) {
    return [...new Set(task.required_capabilities.filter((capability) =>
      ["apimart", "volcengine_ark", "volcengine_asr", "volcengine_tts"].includes(capability)
    ))];
  }
  if (taskType === "narrated_batch_v1") return NARRATED_PROVIDER_CAPABILITIES;
  if (["creative_cover", "creative_cover_backfill", "creative_auto_cover", "guided_auto_mix_supplemental_image"].includes(taskType)) {
    return ["apimart"];
  }
  // New sidecars persist an explicit list, including [] for fully local work.
  // If an older sidecar omits the field, fail closed because the desktop
  // cannot inspect its persisted candidate recipes to prove the task is local.
  if (taskType === "creative_packaging") return ["apimart"];
  if (isProviderTaskType(taskType)) return NARRATED_PROVIDER_CAPABILITIES;
  return [];
}

function managedProviderStore(store, capability, capabilityStatus) {
  if (typeof capabilityStatus !== "function") return store;
  return {
    ...store,
    status: () => {
      const configured = capabilityStatus(capability) === true;
      return {
        configured,
        secureStorageAvailable: true,
        maskedKey: "",
        managed: true,
        code: configured ? "" : "PROVIDER_GATEWAY_UNAVAILABLE"
      };
    },
    write: () => {
      throw Object.assign(new Error("AI 服务由云端统一提供，客户端无需保存密钥。"), {
        code: "PROVIDER_GATEWAY_MANAGED"
      });
    }
  };
}

function packagingNeedsAiCover(packaging = {}) {
  return packaging.reuseCover !== true && packaging.coverMode === "ai_generate";
}

const PUBLIC_STATES = new Set([
  "starting",
  "ready",
  "failed",
  "stopped",
  "unavailable"
]);
const TASK_STATES = new Set([
  "queued",
  "analyzing",
  "ready_for_review",
  "rendering",
  "completed",
  "failed",
  "cancelled",
  "paused"
]);
const TERMINAL_TASK_STATES = new Set(["failed", "completed", "cancelled"]);
const AUTO_MIX_VOICE_APPROVAL_STATUSES = new Set([
  "approved", "pending", "retired"
]);
const AUTO_MIX_VOICE_PROVISIONING_STATUSES = new Set([
  "not_created", "submitted", "ready", "failed", "outcome_unknown"
]);
const AUTO_MIX_VOICE_PREVIEW_STATUSES = new Set([
  "not_ready", "submitted", "completed", "failed", "outcome_unknown"
]);
const MAX_LIST_LIMIT = 500;
const MAX_DIAGNOSTIC_TASK_STATES = MAX_LIST_LIMIT * 2;
const MAX_MUSIC_AUDIO_BYTES = 512 * 1024 * 1024;
const MAX_MUSIC_EVIDENCE_BYTES = 32 * 1024 * 1024;
const BATCH_NOTIFICATION_STATUSES = new Set([
  "failed", "needs_attention", "outcome_unknown", "completed_with_errors",
  "insufficient_materials"
]);

const RIGHTS_STATUSES = new Set([
  "unknown",
  "owned",
  "licensed",
  "restricted",
  "expired"
]);
const PROBE_PENDING_LIMIT = 10;
const PROBE_STATUSES = new Set(["pending", "ok", "unavailable", "failed"]);
const PROBE_ERROR_CODES = new Set([
  "asset_file_unavailable",
  "asset_file_changed",
  "ffprobe_unavailable",
  "ffprobe_timeout",
  "ffprobe_error",
  "ffprobe_execution_error",
  "ffprobe_invalid_output",
  "unsupported_media_kind",
  "video_stream_missing",
  "probe_failed"
]);
const REVIEW_STATUSES = new Set(["pending", "approved", "rejected"]);
const REVIEW_DECISIONS = new Set(["approved", "rejected"]);
const PUBLISH_STATUSES = new Set([
  "queued", "processing", "exported", "published", "failed", "cancelled"
]);
const EXPORT_PLATFORMS = new Set(["wechat", "douyin", "kuaishou"]);
const PACKAGING_KINDS = new Set(["course", "mix"]);
const PACKAGING_MODES = new Set(["auto", "preset", "none"]);
const PACKAGING_PRESETS = new Set([
  "knowledge_focus", "slide_teacher", "classroom_value",
  "hook_impact", "process_rhythm", "result_close"
]);
const COVER_MODES = new Set(["auto", "local_frame", "ai_generate", "none", "reuse"]);
const COVER_STATUSES = new Set([
  "planned", "submitted", "completed", "failed", "outcome_unknown", "cancelled", "reused"
]);
const COVER_PHASES = new Set([
  "planned", "submitting", "polling", "recovery_required", "completed", "failed",
  "outcome_unknown", "cancelled", "reused", "not_requested", "unknown"
]);
const FONT_PRESETS = new Set(["microsoft_yahei", "source_han_sans", "neutral_sans"]);
const VISUAL_ENGINES = new Set(["ffmpeg", "remotion"]);
const VISUAL_STYLE_IDS = new Set(["social_pop", "neo_editorial", "tech_motion"]);
const CAPTION_SOURCES = new Set(["tts_voiceover", "source_transcript", "none"]);
const GENERATED_VIDEO_STATES = new Set([
  "queued", "rendering", "completed", "failed", "rejected"
]);
const AUTO_MIX_V2_STATES = new Set([
  "analyzing", "planned", "synthesizing", "verifying_voice",
  "selecting_music", "rendering", "quality_check", "completed",
  "needs_attention", "failed", "outcome_unknown"
]);
const AUTO_MIX_V2_LAYERS = new Set(["text", "voice", "music"]);
const MUSIC_LICENSE_STATUSES = new Set(["valid", "expired", "restricted", "unknown"]);
const MUSIC_ANALYSIS_STATUSES = new Set(["pending", "ready", "failed"]);
const MUSIC_IMPORT_FIELDS = new Set([
  "displayName", "source", "commercialScope", "commercialUseAllowed", "licenseStatus",
  "expiresAt", "credentialReference", "bpm", "moods",
  "energy", "loopStartMs", "loopEndMs", "clickToken"
]);

const PUBLIC_ERRORS = Object.freeze({
  paid_calls_disabled: "当前为禁止付费调用的验收模式，请使用已有结果查看、播放或导出。",
  dropped_paths_empty: "拖进来的内容里没有可以添加的视频或图片。",
  dropped_paths_too_many: "一次最多拖入 500 个文件或文件夹，请分几次拖。",
  dropped_paths_invalid: "这个位置的文件拖不进来，请换用「添加文件」按钮。",
  ...BATCH_ERRORS,
  CONTENT_ENGINE_RUNTIME_UNAVAILABLE: "未找到可用的内容引擎，请重启应用；若仍无法使用，请通过吐槽中心反馈。",
  CONTENT_ENGINE_DATA_DIR_INVALID: "内容引擎数据目录配置无效。",
  CONTENT_ENGINE_DATA_DIR_FAILED: "内容引擎数据目录无法创建。",
  CONTENT_ENGINE_SPAWN_FAILED: "内容引擎启动失败，请重试。",
  CONTENT_ENGINE_READY_INVALID: "内容引擎返回了无效的启动信息。",
  CONTENT_ENGINE_START_TIMEOUT: "内容引擎启动超时，请重试。",
  CONTENT_ENGINE_STOP_TIMEOUT: "内容引擎尚未确认退出，暂时无法重新启动，请稍后重试。",
  CONTENT_ENGINE_NOT_READY: "内容引擎尚未就绪，请稍后重试。",
  CONTENT_ENGINE_REQUEST_TIMEOUT: "本次素材处理超时，请稍后重试。",
  CONTENT_ENGINE_REQUEST_TOO_LARGE: "一次选择的素材过多，请分批导入。",
  CONTENT_ENGINE_PIPE_FAILED: "内容引擎连接中断，请重试。",
  CONTENT_ENGINE_RESPONSE_INVALID: "内容引擎返回了无效结果。",
  CONTENT_ENGINE_EXITED: "内容引擎已意外停止，请重试。",
  CONTENT_ENGINE_STOPPED: "内容引擎已经停止。",
  CONTENT_ENGINE_PATH_INVALID: "本地文件位置无效或已经失效。",
  CONTENT_ENGINE_OPEN_FAILED: "无法打开本地成片，请检查文件是否仍然存在。",
  CONTENT_ENGINE_DOWNLOAD_PATH_INVALID: "所选保存位置无效，请重新选择。",
  CONTENT_ENGINE_DOWNLOAD_SOURCE: "不能覆盖内容引擎中的原始成片，请选择其他位置。",
  CONTENT_ENGINE_DOWNLOAD_FAILED: "成片保存失败，请检查目标磁盘空间和文件夹权限。",
  CONTENT_ENGINE_CAPABILITY_UNAVAILABLE: "当前内容引擎版本不支持这项操作。",
  CONTENT_ENGINE_METHOD_INVALID: "当前内容引擎版本不支持这项操作，请重启应用；若仍无法使用，请通过吐槽中心反馈。",
  // Raised by main.cjs beforeContentProviderWork when a batch starts after the AI authorization changed.
  CONTENT_ENGINE_PROVIDER_REFRESH_BUSY: "AI 授权已更新，请等待当前制作完成或取消后继续，已有结果会保留。",
  CONTENT_ENGINE_PROVIDER_REFRESH_FAILED: "AI 授权已更新，但内容引擎尚未就绪，请稍后重试。",
  UPDATE_IN_PROGRESS: "软件正在更新，请等更新完成后再试。",
  capability_unavailable: "媒体分析组件当前不可用，请安装或恢复组件后重试。",
  CONTENT_DIALOG_CANCELLED: "已取消选择。",
  trusted_user_click_required: "请在当前主窗口本人点击后再执行这项操作。",
  auto_mix_voice_preview_required: "请先在本次应用会话试听当前声音，再批准。",
  music_import_file_too_large: "音乐文件超过 512 MB，无法导入。",
  music_license_evidence_too_large: "授权证据超过 32 MB，无法导入。",
  music_commercial_entitlement_invalid: "请明确该音乐授权是否允许商用。",
  invalid_data_dir: "内容引擎数据目录无效。",
  already_running: "已有一个内容引擎正在使用这份数据，请关闭重复进程后重试。",
  request_too_large: "一次选择的素材过多，请分批导入。",
  asset_path_unavailable: "素材原文件已经移动或不可用。",
  finished_path_unavailable: "成片文件已经移动或不可用。",
  import_task_not_found: "没有找到这条素材导入任务。",
  import_task_not_resumable: "当前素材导入任务无法继续。",
  invalid_batch_size: "素材导入批次参数无效。",
  invalid_task_type: "任务类型无效。",
  invalid_payload: "任务内容无效。",
  invalid_progress: "任务进度参数无效。",
  invalid_result: "任务结果参数无效。",
  invalid_metadata: "成片附加信息无效。",
  invalid_setting_key: "设置项无效。",
  invalid_setting: "设置内容无效。",
  invalid_json: "请求内容不是有效数据。",
  invalid_error: "任务错误信息无效。",
  invalid_request: "请求参数无效。",
  invalid_params: "请求参数无效。",
  invalid_path: "所选文件或文件夹无效。",
  path_not_found: "所选文件或文件夹已经不存在。",
  unsafe_path: "不支持通过符号链接或目录联接导入素材。",
  unsupported_media: "所选文件类型暂不支持。",
  file_changed: "素材在索引期间发生变化，请重新导入。",
  asset_not_found: "没有找到这条素材记录。",
  task_not_found: "没有找到这条任务记录。",
  finished_video_not_found: "没有找到这条成片记录。",
  invalid_rights_status: "\u7d20\u6750\u7248\u6743\u72b6\u6001\u65e0\u6548\u3002",
  invalid_status: "任务状态无效。",
  invalid_transition: "当前任务状态不允许执行这项操作。",
  invalid_limit: "列表数量参数无效。",
  invalid_id: "记录标识无效。",
  invalid_name: "混剪项目或槽位名称无效。",
  invalid_slots: "混剪槽位配置无效。",
  invalid_constraints: "混剪约束配置无效。",
  invalid_duration: "混剪时长参数无效。",
  invalid_duration_range: "混剪时长范围无效。",
  invalid_subtitle_font_size: "字幕字号必须在 36～64 之间。",
  invalid_subtitle_margin_bottom: "字幕底部距离必须在 120～360 之间。",
  invalid_experiment_mode: "课程剪辑实验模式无效。",
  invalid_experiment_count: "百炼 × SupoClip 对照实验固定生成 5 条候选。",
  invalid_subtitle_preset: "动态字幕模板与当前剪辑模式不匹配。",
  invalid_generation_kind: "生成类型无效。",
  invalid_review_device: "验收设备无效。",
  invalid_review_verdict: "验收结论无效。",
  invalid_review_reason: "验收说明无效。",
  invalid_reviewer: "验收人信息无效。",
  paid_calls_confirmation_required: "请先确认云端调用预估后再继续。",
  invalid_score_weights: "混剪评分权重无效。",
  invalid_seed: "混剪随机种子无效。",
  invalid_review_status: "候选审核状态无效。",
  invalid_review_note: "候选审核备注无效。",
  invalid_publish_status: "发布队列状态无效。",
  invalid_publish_transition: "当前发布队列状态不允许执行这项操作。",
  invalid_error_message: "发布错误说明无效。",
  mix_project_not_found: "没有找到这条混剪项目记录。",
  mix_candidate_not_found: "没有找到这条混剪候选记录。",
  publish_queue_item_not_found: "没有找到这条发布队列记录。",
  export_package_not_found: "没有找到这条成片包记录。",
  candidate_not_approved: "只有已批准候选才能生成成片包。",
  invalid_platforms: "导出平台配置无效。",
  media_tools_unavailable: "FFmpeg/ffprobe 未配置，当前不能生成成片包。",
  render_timeout: "成片渲染超时，请检查素材后重试。",
  render_failed: "成片渲染失败，请检查素材后重试。",
  task_not_completed: "只有已完成的任务才能登记成片。",
  BAILIAN_API_KEY_MISSING: "云端智能服务暂不可用，请稍后重试。",
  VOLCENGINE_TTS_KEY_INVALID: "云端配音服务暂不可用，请稍后重试。",
  VOLCENGINE_TTS_KEY_UNAVAILABLE: "云端配音服务暂不可用，请稍后重试。",
  VOLCENGINE_TTS_KEY_ENCRYPTION_INVALID: "火山语音 Key 安全传输失败，请重试。",
  VOLCENGINE_TTS_RESTART_REQUIRED: "密钥已保存，但内容引擎尚未就绪，请重新启动应用后再试听。",
  volcengine_tts_not_configured: "云端配音服务暂不可用，请稍后重试。",
  VOLCENGINE_ASR_INVALID: "云端语音识别服务暂不可用，请稍后重试。",
  volcengine_asr_not_configured: "云端语音识别服务暂不可用，请稍后重试。",
  volcengine_ark_not_configured: "云端素材理解服务暂不可用，请稍后重试。",
  volcengine_request_rejected: "云端智能服务未接受本次请求，请稍后重试。",
  volcengine_outcome_unknown: "火山请求中断或超时，结果不明，已停止自动重提。",
  volcengine_response_invalid: "火山返回结果无法解析，已停止本次任务。",
  volcengine_operation_unsupported: "该操作尚未适配火山接口，未调用百炼。",
  music_preview_unavailable: "配乐试听文件不可用，请重新导入这个版本。",
  auto_mix_voice_preview_normalization_unavailable: "试听音量处理运行时不可用，请检查本地 FFmpeg 配置。",
  auto_mix_voice_preview_normalization_failed: "试听音量处理失败。已保存原始配音，重试只处理本地音频。",
  auto_mix_voice_preview_unavailable: "声音试听文件不可用，请检查本地缓存文件。",
  auto_mix_voice_preview_outcome_unknown: "声音试听提交结果不明；为避免重复计费，请勿重复提交。",
  auto_mix_voice_preview_not_cached: "本机没有可直接播放的已保存试听；重新生成试听会调用一次云端配音并计费。",
  // provider_usage.py stops before (or right after) a provider request when its usage record cannot be written.
  provider_usage_write_failed: "本机无法写入云端调用记录（例如磁盘已满），已停止继续请求；请先检查磁盘可用空间，再重试。",
  auto_mix_voice_outcome_unknown: "配音提交结果不明；为避免重复计费，请勿重复提交。",
  auto_mix_voice_invalid: "配音音频无效，请检查返回文件及声音配置。",
  auto_mix_voice_write_failed: "配音已返回，但本地保存失败；请检查缓存目录权限与磁盘空间，不要重复合成。",
  auto_mix_voice_unavailable: "当前内容引擎不支持声音试听，请检查配音组件配置。",
  auto_mix_voice_persona_invalid: "音色或模型配置无效，请检查当前声音设置。",
  cloud_request_failed: "云端请求未成功，请检查网络后稍后重试；请勿连续重复提交。",
  provider_unreachable: "连不上云端服务（连接被拒绝），请求没有发出，不会扣费。请检查网络，或代理/加速器是否正常运行，然后重试。",
  cloud_request_rejected: "云端未接受本次请求，请检查模型或音色权限、请求参数和账户额度。",
  cloud_response_invalid: "云端返回的结果无法识别，本次未完成；请稍后重试，请勿连续重复提交。",
  cloud_response_too_large: "云端返回的数据超过安全大小限制，本次未完成；请稍后重试，请勿连续重复提交。",
  auto_mix_voice_download_failed: "配音音频下载失败，请检查网络后稍后重试；请勿连续重复提交。",
  // provider_tls.py stops a gateway request before it is sent when the gateway certificate is missing or invalid.
  provider_gateway_tls_not_configured: "云端智能服务的安全证书未配置，请求未发出；请重启应用，若仍无法使用，请通过吐槽中心反馈。",
  provider_gateway_tls_invalid: "云端智能服务的安全证书无效，请求未发出；请重启应用，若仍无法使用，请通过吐槽中心反馈。",
  BAILIAN_API_KEY_INVALID: "云端智能服务暂不可用，请稍后重试。",
  BAILIAN_API_HOST_INVALID: "百炼 API Host 必须是官方 HTTPS 地址。",
  BAILIAN_API_KEY_UNREADABLE: "云端智能服务暂不可用，请稍后重试。",
  PROVIDER_GATEWAY_UNAVAILABLE: "云端智能服务暂不可用，当前任务未提交，请稍后重试。",
  provider_gateway_unavailable: "云端智能服务暂不可用，当前进度已保留，请稍后重试。",
  SECURE_STORAGE_UNAVAILABLE: "无法启用 Windows 账户加密存储。",
  BAILIAN_KEY_ENCRYPTION_INVALID: "百炼 Key 的安全传输会话无效，请重试。",
  creative_project_not_found: "没有找到这条创作项目。",
  auto_mix_run_not_found: "没有找到这次一键混剪记录。",
  auto_mix_run_stale: "任务已有新的处理结果，已切换到最新步骤，请按当前提示继续。",
  invalid_auto_mix_v2: "一键混剪 V2 请求无效。",
  invalid_auto_mix_v2_fields: "一键混剪 V2 请求包含不支持的字段。",
  auto_mix_v2_fields_missing: "请先完成素材解析和 AI 脚本生成。",
  unsupported_auto_mix_spec: "当前只支持一键混剪 V2 契约。",
  invalid_auto_mix_assets: "请提供 1 到 120 条素材。",
  invalid_auto_mix_asset_id: "素材标识无效。",
  auto_mix_title_missing: "请填写视频标题。",
  auto_mix_copy_framework_missing: "请填写文案框架。",
  guided_auto_mix_session_not_found: "没有找到这次素材解析，请重新解析后再继续。",
  guided_auto_mix_not_ready: "请先等待素材解析完成。",
  guided_auto_mix_assets_changed: "所选素材已变化，请重新解析后再生成脚本。",
  guided_auto_mix_analysis_missing: "素材解析结果不完整，请重新解析。",
  guided_auto_mix_outcome_unknown: "本次 AI 请求结果暂时无法确认，为避免重复调用，请重新解析素材后再继续。",
  guided_auto_mix_task_stale: "这次引导任务已不是当前版本，请重新解析素材后再继续。",
  guided_auto_mix_analysis_stale: "这次素材解析已被新的操作替代，请重新解析。",
  guided_auto_mix_draft_stale: "这次脚本生成已被新的操作替代，请重新生成脚本。",
  guided_auto_mix_script_not_ready: "请先完成 AI 脚本生成并确认当前版本。",
  guided_auto_mix_script_stale: "脚本已经更新，请使用最新脚本版本生成成片。",
  guided_auto_mix_script_invalid: "AI 脚本没有生成可用口播，请修改填写内容后重试。",
  guided_auto_mix_script_too_short: "AI 脚本过短，未达到本次素材的自动时长规划；请重新生成 AI 脚本。",
  guided_auto_mix_script_too_long: "脚本超过当前素材可承载的口播时长，请补充素材后重新生成。",
  guided_auto_mix_script_duration_invalid: "AI 脚本未落在本次素材的自动时长范围内，请重新生成 AI 脚本。",
  guided_auto_mix_duration_plan_missing: "当前脚本没有有效的自动时长规划，请重新生成 AI 脚本。",
  guided_auto_mix_product_missing: "请填写要介绍的产品或服务。",
  invalid_guided_auto_mix_answers: "请按引导检查填写的信息后再生成脚本。",
  invalid_guided_auto_mix_script_revision: "脚本版本无效，请重新生成后再试。",
  invalid_guided_auto_mix_draft_hash: "脚本已更新，请使用当前版本创建补图。",
  guided_auto_mix_supplemental_image_confirmation_required: "请确认将发起 1 次可能计费的 AI 图片生成。",
  guided_auto_mix_supplemental_image_not_found: "没有找到这张 AI 补图。",
  guided_auto_mix_supplemental_image_not_ready: "AI 补图尚未准备完成。",
  guided_auto_mix_supplemental_image_task_invalid: "AI 补图任务记录无效，请重新生成脚本后再试。",
  guided_auto_mix_supplemental_image_stale: "脚本或素材已更新，本次 AI 补图不会再提交。",
  guided_auto_mix_supplemental_image_outcome_unknown: "本次 AI 补图结果暂时无法确认，系统不会自动重复提交。",
  guided_auto_mix_supplemental_image_failed: "AI 补图没有生成成功，请重新生成脚本后再试。",
  guided_auto_mix_supplemental_image_cancelled: "这次 AI 补图已经取消，请重新生成脚本后再创建新的补图。",
  guided_auto_mix_supplemental_image_submit_failed: "AI 图片服务没有接受本次请求，请检查配置后再试。",
  guided_auto_mix_supplemental_image_provider_failed: "AI 图片服务未能生成补图，请重新生成脚本后再试。",
  guided_auto_mix_supplemental_image_poll_failed: "补图已提交，但暂时无法查询结果；继续任务只会查询原任务。",
  guided_auto_mix_supplemental_image_poll_interrupted: "补图查询已在本机停止；继续任务只会查询原任务。",
  guided_auto_mix_supplemental_image_download_failed: "补图已完成但本地下载或校验失败；继续任务只会查询原任务。",
  guided_auto_mix_supplemental_image_submission_inflight: "AI 补图正在提交中，系统不会重复提交。",
  guided_auto_mix_supplemental_image_invalid_output: "AI 补图文件未通过安全校验，请重新生成脚本后再试。",
  auto_mix_material_unavailable: "没有可用于一键成片的素材画面。",
  auto_mix_material_too_short: "可用素材不足以承载自然口播，请补充素材后再生成。",
  auto_mix_material_facts_insufficient: "素材缺少足够的真实画面信息，请补充可用素材后重新解析。",
  invalid_auto_mix_layer: "局部重做只支持文字、声音或音乐。",
  auto_mix_recovery_layer_mismatch: "请按当前质量提示恢复对应内容层。",
  auto_mix_state_invalid: "一键混剪状态无效。",
  auto_mix_voice_persona_required: "请先试听并批准一套自然人声音色。",
  auto_mix_voice_design_required: "请先生成这套自然人声音色。",
  auto_mix_voice_design_invalid: "声音设计模板无效，请更换后重试。",
  auto_mix_voice_design_unavailable: "当前声音模板无法自动生成，请检查配置。",
  auto_mix_voice_design_outcome_unknown: "声音是否生成成功暂时无法确认，请勿重复提交。",
  auto_mix_alternate_voice_required: "暂时没有查到唯一的配音结果，请稍后再试。",
  auto_mix_voice_reconciliation_unavailable: "暂时无法查询配音结果，请检查网络后稍后再试。",
  auto_mix_music_required: "请先导入带有效商用授权凭证的音乐。",
  auto_mix_remotion_required: "正式成片必须使用 Remotion 文字动画运行时。",
  auto_mix_quality_invalid: "成片音频质量报告无效。",
  invalid_music_track: "授权音乐导入请求无效。",
  invalid_music_track_fields: "授权音乐导入请求包含不支持的字段。",
  music_source_path_missing: "请选择真实音乐文件。",
  music_display_name_missing: "请填写曲目名称。",
  music_source_missing: "请填写曲目来源。",
  music_commercial_scope_missing: "请填写音乐的商用范围。",
  music_license_status_invalid: "音乐授权状态无效。",
  music_license_evidence_missing: "有效商用音乐必须提供凭证引用和证据文件。",
  music_license_expiry_invalid: "音乐授权到期时间无效。",
  music_bpm_invalid: "音乐 BPM 必须在 20 到 300 之间。",
  music_moods_invalid: "音乐情绪标签无效。",
  music_energy_invalid: "音乐能量值必须在 0 到 1 之间。",
  music_loop_invalid: "音乐循环点无效。",
  music_import_file_unavailable: "音乐文件或授权证据不可用。",
  music_track_retired: "该版本配乐已从曲库移除，请选择其他曲目。",
  music_import_format_unsupported: "请选择受支持的真实音频文件。",
  music_import_digest_mismatch: "音乐导入校验失败。",
  music_analysis_unavailable: "授权音乐分析运行时不可用。",
  music_analysis_failed: "授权音乐分析失败。",
  feature_retired: "原声拆条与混剪已停用，制作记录和已有成片仍可查看。",
  generated_video_not_found: "没有找到这条 AI 成片。",
  generated_video_not_ready: "只有已完成的 AI 成片才能执行这项操作。",
  generated_video_path_unavailable: "AI 成片文件尚未生成或已经不可用。",
  analysis_required: "请先完成素材分析。",
  media_metadata_unavailable: "素材正在读取时长和音轨，请等待读取完成后再生成。",
  transcript_required: "当前素材还没有可用转写，请配置百炼并重新分析。",
  course_editor_unavailable: "百炼内容主编暂时不可用，本次未生成 AI 推荐，请稍后重试。",
  course_editor_scores_incomplete: "百炼没有返回完整的四维评分，本次未用本地分数补足，请稍后重试。",
  insufficient_ai_candidates: "百炼本次没有返回 5 条完整有效候选，请稍后重试。",
  insufficient_material: "素材不足，无法生成符合质量门槛的成片。",
  source_ai_cover_not_verified: "来源成片的 AI 封面回执尚未核验。",
  source_remotion_acceptance_required: "请先完成 Remotion-only 首条成片验收。",
  phone_review_required: "请先在手机竖屏查看并记录通过结果。",
  phone_review_stale: "视频已经变化，需要重新做手机验收。",
  invalid_generated_video_ids: "请至少选择一条成片。",
  invalid_channel: "发布渠道无效。",
  invalid_role: "素材片段角色无效。",
  invalid_voice_asset: "老师原声素材必须包含在所选素材中。",
  invalid_packaging_kind: "包装模板类型无效。",
  invalid_packaging_mode: "包装模式无效。",
  invalid_visual_renderer: "高质动态渲染参数无效。",
  invalid_packaging_preset: "所选包装模板与当前成片类型不匹配。",
  packaging_preset_required: "请选择一套包装模板。",
  invalid_cover_mode: "封面模式无效。",
  invalid_brand_profile: "品牌包内容无效。",
  brand_profile_not_found: "没有找到这套品牌包。",
  invalid_brand_asset: "品牌素材无效，请从素材库重新选择。",
  invalid_brand_name: "品牌包名称无效。",
  invalid_brand_color: "品牌颜色必须使用六位十六进制色值。",
  invalid_font_preset: "品牌字体预设无效。",
  invalid_outro_text: "片尾签名过长。",
  invalid_reuse_cover: "封面复用参数无效。",
  cover_generation_unavailable: "APIMart AI 封面能力暂不可用，请稍后恢复任务。",
  cover_outcome_unknown: "封面提交结果未知，为避免重复扣费不会自动重提。",
  apimart_not_configured: "云端图片服务暂不可用，请稍后恢复任务。",
  cover_submit_failed: "APIMart 拒绝了封面请求，本次不会自动重提。",
  cover_provider_failed: "APIMart 封面任务失败，本次不会自动重提。",
  cover_poll_failed: "APIMart 封面状态查询失败，请稍后恢复任务。",
  cover_download_failed: "封面已生成，但下载失败；恢复任务只会继续下载，不会重复提交。",
  cover_composition_failed: "AI 封面背景已生成，但本地标题合成失败。",
  cover_failed: "封面任务已经失败，系统不会自动重提。",
  cover_cancelled: "封面任务已取消。",
  cover_operation_not_found: "没有找到这条封面任务。",
  invalid_cover_operation_transition: "封面任务状态不允许执行此操作。",
  source_candidate_not_found: "没有找到对照来源成片。",
  source_candidate_not_completed: "请先等待来源成片完成。",
  source_video_missing: "来源成片文件不可用。",
  source_cover_missing: "来源成片缺少可复用的 AI 封面。",
  motion_plan_missing: "来源成片缺少可复用的编导计划。",
  motion_plan_invalid: "来源成片的编导计划无法用于对照。",
  remotion_capability_unavailable: "本机 Remotion 能力不可用，三风格对照已阻止。",
  comparison_runtime_hash_unavailable: "Remotion 运行时尚未通过完整性预检。",
  comparison_bundle_hash_unavailable: "Remotion 模板尚未通过完整性预检。",
  renderer_version_unavailable: "原对照渲染版本不可用，任务已暂停。",
  method_not_found: "当前内容引擎版本不支持这项操作。",
  internal_error: "内容引擎暂时无法完成操作，请重试。"
});
const DIAGNOSTIC_ERROR_CODES = new Set([
  ...Object.keys(PUBLIC_ERRORS),
  "unknown_error"
]);
// Selection/approval checks the user resolves on the page that reported them.
const PAGE_ONLY_ERROR_CODES = new Set([
  "auto_mix_voice_persona_approval_required",
  "auto_mix_voice_persona_required",
  "auto_mix_voice_persona_not_found",
  "auto_mix_voice_preview_required",
  "auto_mix_voice_design_required",
  "auto_mix_music_required",
  // The page switches the free replay button to the paid one.
  "auto_mix_voice_preview_not_cached"
]);

module.exports = {
  CONTENT_ENGINE_CHANNELS,
  NARRATED_PROVIDER_CAPABILITIES,
  providerCapabilitiesForTask,
  managedProviderStore,
  packagingNeedsAiCover,
  PUBLIC_STATES,
  TASK_STATES,
  TERMINAL_TASK_STATES,
  AUTO_MIX_VOICE_APPROVAL_STATUSES,
  AUTO_MIX_VOICE_PROVISIONING_STATUSES,
  AUTO_MIX_VOICE_PREVIEW_STATUSES,
  MAX_LIST_LIMIT,
  MAX_DIAGNOSTIC_TASK_STATES,
  MAX_MUSIC_AUDIO_BYTES,
  MAX_MUSIC_EVIDENCE_BYTES,
  BATCH_NOTIFICATION_STATUSES,
  RIGHTS_STATUSES,
  PROBE_PENDING_LIMIT,
  PROBE_STATUSES,
  PROBE_ERROR_CODES,
  REVIEW_STATUSES,
  REVIEW_DECISIONS,
  PUBLISH_STATUSES,
  EXPORT_PLATFORMS,
  PACKAGING_KINDS,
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
  MUSIC_IMPORT_FIELDS,
  PUBLIC_ERRORS,
  DIAGNOSTIC_ERROR_CODES,
  PAGE_ONLY_ERROR_CODES,
  BATCH_CHANNELS,
  BATCH_ERRORS,
  VOLCENGINE_TTS_CHANNELS,
  ARK_CHANNELS,
  ASR_CHANNELS,
  isProviderTaskType,
  invalid
};
