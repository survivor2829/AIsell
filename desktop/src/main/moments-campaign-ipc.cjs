const fs = require("node:fs");
const path = require("node:path");
const { ipcMain } = require("electron");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { readWorkflowJson, workflowDirectory } = require("./moments-workflow-storage.cjs");
const { floatingProgressPosition } = require("./floating-progress-window.cjs");
const { diagnostics } = require("./diagnostics.cjs");
const { runActiveTouchDev } = require("./active-touch-ipc.cjs");
const { waitForPreparation } = require("../shared/wechat-preparation.cjs");
const { createClickPermit } = require("../../rpa/active_touch/wechat_click_permit.cjs");
const {
  createMomentsDailyAutomation,
  localDayKey,
  publicDailyState,
  sanitizeCommentGuidance
} = require("./moments-daily-automation.cjs");
const {
  openWechatMoments,
  scrollWechatMomentsFeed
} = require("../../rpa/active_touch/moments_navigation.dev.cjs");
const {
  normalizeExpectedMomentsSurface
} = require("../../rpa/active_touch/moments_surface_profile.dev.cjs");
const {
  momentsPostDisplacementMatches,
  momentsPostTextOverlap,
  stableMomentsPostIdentityText,
  momentsCommentTextContainsPrevious
} = require("../../rpa/active_touch/moments_dry_run.dev.cjs");

const { MOMENTS_CAMPAIGN_TRANSITIONS, assertTransition } = require("../shared/wechat-module-state.cjs");

const DEFAULT_MAX_POSTS = 10;
const MAX_POSTS_PER_RUN = 50;
const DAILY_BUSY_RETRY_MS = 60_000;
const DAILY_FAILURE_RETRY_MS = 30 * 60_000;
const AUTOMATED_WINDOW_IDLE_MS = 15_000;
const MOMENTS_PRE_ACTION_SURFACE_RETRY_MS = 350;
const MOMENTS_EMPTY_SCAN_RETRY_MS = 30 * 60_000;
const CONSECUTIVE_COMMENT_AI_FAILURE_LIMIT = 3;
// Both actions depend on the same observed post and popup. Failures of the like label
// alone (or an already verified like) do not invalidate an otherwise usable comment.
const UNTRUSTED_INTERACTION_TARGET = /^(?:moments_(?:menu_(?!label_)|window_|observation_|target_lock_|integrated_surface_|post_)|(?:moments|wechat)_external_input_detected)/u;
const RESCANNABLE_MENU = new Set(["moments_menu_surface_ambiguous", "moments_menu_ambiguous", "moments_menu_not_found", "moments_menu_changed", "moments_post_changed"]);
const MAX_PROCESSED_POSTS_MULTIPLIER = 5;
const MIN_MAX_PROCESSED_POSTS = 20;
const MAX_SCROLL_SCREENS_MULTIPLIER = 6;
const MIN_MAX_SCROLL_SCREENS = 30;
const CONTROLLED_WORKFLOW_START_REASONS = new Set([
  "moments_action_missing",
  "moments_comment_ai_unavailable",
  "runtime_coordinator_failed",
  "moments_campaign_state_persist_failed"
]);

function readJson(file, fallback = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && !Array.isArray(value) && typeof value === "object" ? value : fallback;
  } catch {
    return fallback;
  }
}

function publicState(value = {}) {
  return {
    status: String(value.status || "idle"),
    max_posts: Number(value.max_posts || DEFAULT_MAX_POSTS),
    processed_count: Number(value.processed_count || 0),
    completed_post_count: Number(value.completed_post_count || 0),
    new_completed_post_count: Number(value.new_completed_post_count || 0),
    liked_count: Number(value.liked_count || 0),
    already_liked_count: Number(value.already_liked_count || 0),
    commented_count: Number(value.commented_count || 0),
    comment_skipped_count: Number(value.comment_skipped_count || 0),
    last_comment_skip_reason: String(value.last_comment_skip_reason || ""),
    skipped_count: Number(value.skipped_count || 0),
    scroll_count: Number(value.scroll_count || 0),
    current_post: Number(value.current_post || 0),
    like_enabled: value.like_enabled !== false,
    comment_enabled: value.comment_enabled === true,
    comment_guidance: String(value.comment_guidance || ""),
    automated_run: value.automated_run === true,
    daily_tracking: value.daily_tracking === true,
    outcome_unknown: value.outcome_unknown === true,
    last_reason: String(value.last_reason || ""),
    started_at: String(value.started_at || ""),
    updated_at: String(value.updated_at || "")
  };
}

const MOMENTS_AD_CTA_TIME_PATTERN = /(?:^|[\s·•])(?:立即领取|立领取|了解详情|查看详情|立即预约|立即购买|立即下载|进入小程序|查看活动详情|免费领取|点击查看)\s+\d+\s*(?:分钟|小时|小盯|天)前/u;

function isMomentsAdPost(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (snapshot.is_ad === true || snapshot.isAd === true) return true;
  const fields = [snapshot.content_text, snapshot.identity_text, snapshot.preview, snapshot.label]
    .map((value) => String(value ?? "").normalize("NFKC"))
    .filter(Boolean);
  for (const text of fields) {
    if (/(?:^|\r?\n)\s*广告\s*[▾▼vV]?\s*(?:\r?\n|$)/u.test(text)) return true;
    if (/(?:^|\s)广告\s*[▾▼](?:\s|$)/u.test(text)) return true;
    if (MOMENTS_AD_CTA_TIME_PATTERN.test(text)) return true;
  }
  return false;
}

const SNS_TIMELINE_CACHE_TTL_MS = 15_000;

function normalizeSnsMatchText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function ngramContainment(leftText, rightText) {
  if (!leftText || !rightText) return 0;
  const toBigrams = (text) => {
    const grams = new Set();
    for (let index = 0; index + 1 < text.length; index += 1) {
      grams.add(text.slice(index, index + 2));
    }
    return grams;
  };
  const leftGrams = toBigrams(leftText);
  const rightGrams = toBigrams(rightText);
  const minSize = Math.min(leftGrams.size, rightGrams.size);
  if (minSize < 5) return 0;
  let shared = 0;
  for (const gram of leftGrams) {
    if (rightGrams.has(gram)) shared += 1;
  }
  return shared / minSize;
}

function matchSnsTimelinePost(snapshot, timelinePosts) {
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(timelinePosts) || timelinePosts.length === 0) {
    return null;
  }
  const ocrCandidates = [snapshot.content_text, snapshot.identity_text, snapshot.stable_anchor_text]
    .map(normalizeSnsMatchText)
    .filter((value) => value.length >= 8);
  if (ocrCandidates.length === 0) return null;
  let best = null;
  let bestScore = 0;
  let secondScore = 0;
  for (const post of timelinePosts) {
    const normPost = normalizeSnsMatchText(post?.text);
    if (normPost.length < 8) continue;
    let postScore = 0;
    for (const candidate of ocrCandidates) {
      if (normPost.includes(candidate) || candidate.includes(normPost)) {
        postScore = 1;
        break;
      }
      const containment = ngramContainment(candidate, normPost);
      if (containment >= 0.6 && containment > postScore) {
        postScore = containment;
      }
    }
    if (postScore < 0.6) continue;
    if (postScore > bestScore) {
      if (best && best.tid !== post.tid) secondScore = bestScore;
      best = post;
      bestScore = postScore;
    } else if ((!best || best.tid !== post.tid) && postScore > secondScore) {
      secondScore = postScore;
    }
  }
  if (!best) return null;
  if (secondScore >= 0.6 && bestScore - secondScore < 0.08) return null;
  return best;
}

function sanitizeMomentsPositionDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const sanitized = {};
  if (["top_edge", "bottom_partial", "actionable", "uia"].includes(value.position_zone)) {
    sanitized.position_zone = value.position_zone;
  }
  if (typeof value.top_edge_unsafe === "boolean") {
    sanitized.top_edge_unsafe = value.top_edge_unsafe;
  }
  for (const key of ["candidate_count", "accepted_count", "rejected_top_count"]) {
    const count = value[key];
    if (Number.isSafeInteger(count) && count >= 0 && count <= 1_000) sanitized[key] = count;
  }
  for (const key of ["target_top_ratio", "target_center_y_ratio", "target_menu_y_ratio"]) {
    const ratio = value[key];
    if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) sanitized[key] = ratio;
  }
  return sanitized;
}

function sanitizeMomentsMenuDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const sanitized = {};
  if (["like", "comment", "inspect"].includes(value.requested_action)) {
    sanitized.requested_action = value.requested_action;
  }
  if (["authorize_action", "verify_outcome"].includes(value.proof_purpose)) {
    sanitized.proof_purpose = value.proof_purpose;
  }
  for (const key of ["first_reason", "second_reason", "uia_reason"]) {
    const reason = String(value[key] || "");
    if (/^moments_[a-z0-9_:-]{1,91}$/u.test(reason)) sanitized[key] = reason;
  }
  for (const key of [
    "menu_read_retry_count",
    "first_segment_count",
    "second_segment_count",
    "first_strict_candidate_count",
    "second_strict_candidate_count",
    "first_fallback_candidate_count",
    "second_fallback_candidate_count",
    "outcome_observation_count"
  ]) {
    const count = value[key];
    if (Number.isSafeInteger(count) && count >= 0 && count <= 1_000) sanitized[key] = count;
  }
  for (const key of [
    "first_like_ocr_matched",
    "first_like_base_ocr_matched",
    "first_targeted_like_ocr_attempted",
    "first_targeted_like_ocr_matched",
    "first_comment_ocr_matched",
    "first_like_signature_ok",
    "first_comment_signature_ok",
    "first_like_signature_edge_clear",
    "first_comment_signature_edge_clear",
    "second_like_ocr_matched",
    "second_like_base_ocr_matched",
    "second_targeted_like_ocr_attempted",
    "second_targeted_like_ocr_matched",
    "second_comment_ocr_matched",
    "second_like_signature_ok",
    "second_comment_signature_ok",
    "second_like_signature_edge_clear",
    "second_comment_signature_edge_clear",
    "first_requires_stability",
    "second_requires_stability"
  ]) {
    if (typeof value[key] === "boolean") sanitized[key] = value[key];
  }
  for (const key of ["first_like_resolution_mode", "second_like_resolution_mode"]) {
    if (["ocr", "targeted_ocr", "visual_signature", "ambiguous", "uia_name"].includes(value[key])) {
      sanitized[key] = value[key];
    }
  }
  for (const key of [
    "first_width_ratio",
    "first_height_ratio",
    "second_width_ratio",
    "second_height_ratio"
  ]) {
    const ratio = value[key];
    if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 10) sanitized[key] = ratio;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

const MOMENTS_FALLBACK_COMMENTS = Object.freeze([
  "挺不错的，支持一下👍",
  "分享得很实在👍",
  "很赞，持续关注！",
  "不错不错，加油👍",
  "看着很不错，赞一个！"
]);
const MOMENTS_KNOWN_ASCII_WORDS = new Set([
  "ai", "pro", "max", "plus", "vip", "geo", "rpa", "app", "pdf", "ppt",
  "ceo", "boss", "ok", "cc", "v1", "v2", "3d", "4g", "5g", "k1", "s1", "m1", "t1", "g1"
]);

function selectFallbackMomentsComment(fingerprint = "", salt = 0) {
  let hash = Math.abs(Math.trunc(Number(salt) || 0));
  const text = String(fingerprint || "");
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash + text.charCodeAt(index)) >>> 0;
  }
  return MOMENTS_FALLBACK_COMMENTS[hash % MOMENTS_FALLBACK_COMMENTS.length];
}

function isUnusableMetaMomentsComment(comment) {
  const normalized = String(comment || "").normalize("NFKC");
  return /难辨认|看不懂|没看懂|看不太懂|看不清|认不出|识别不出|无法识别|乱码|打错字|错别字|手滑|拼写错误|文字有问题|字太模糊|看不出来/u.test(normalized);
}

function isGarbledMomentsOcrText(text) {
  const cleaned = String(text || "")
    .normalize("NFKC")
    .replace(/\d+\s*(?:分钟|小时|小盯|天)前/gu, " ")
    .replace(/视频号|朋友圈/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return false;
  const rareNoiseChars = (cleaned.match(/[苤孬蹴跷诜懌憷彐廴垡睑膚彬羿\uFFFD]/gu) || []).length;
  const embeddedZeroOrQuestion = (cleaned.match(/[\u4e00-\u9fff][0?？][\u4e00-\u9fff]/gu) || []).length;
  let mixedLatinCjk = 0;
  for (const match of cleaned.matchAll(/([a-z]{2,})[\u4e00-\u9fff]/giu)) {
    if (!MOMENTS_KNOWN_ASCII_WORDS.has(match[1].toLowerCase())) {
      mixedLatinCjk += 1;
    }
  }
  if (rareNoiseChars >= 2) return true;
  if (rareNoiseChars >= 1 && (embeddedZeroOrQuestion >= 1 || mixedLatinCjk >= 1)) return true;
  if (embeddedZeroOrQuestion >= 2) return true;
  return false;
}

function commentSourceFromPostSnapshot(snapshot) {
  if (
    snapshot?.interaction_only === true
    || String(snapshot?.source || "") === "visual:interaction_anchor"
  ) {
    return { ok: false, reason: "moments_comment_visible_text_missing" };
  }
  const identityText = normalizedMomentsReadingText(
    snapshot?.content_text ?? (snapshot?.identity_text || snapshot?.label || snapshot?.preview || "")
  );
  if (identityText.length < 2) {
    return { ok: false, reason: "moments_comment_visible_text_missing" };
  }
  return { ok: true, text: identityText };
}

function normalizedMomentsReadingText(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function momentsReadingTextOverlap(first, second) {
  return momentsPostTextOverlap(first, second);
}

function momentsReadingDisplacementMatches(first, second, scrollDelta) {
  return momentsPostDisplacementMatches(first, second, scrollDelta);
}

function momentsReadingSnapshotMatch(first, second, scrollDelta = 0) {
  const firstFingerprint = String(first?.post_fingerprint || "");
  const secondFingerprint = String(second?.post_fingerprint || "");
  const visualSources = String(first?.source || "").startsWith("visual:")
    && String(second?.source || "").startsWith("visual:");
  if (!visualSources && firstFingerprint && firstFingerprint === secondFingerprint) {
    return { matched: true, mode: "exact_fingerprint" };
  }
  const firstRuntimeId = String(first?.runtime_id || "");
  const secondRuntimeId = String(second?.runtime_id || "");
  if (firstRuntimeId && firstRuntimeId === secondRuntimeId) {
    return { matched: true, mode: "runtime_id" };
  }
  const stableAvatar = /^[0-9a-f]{64}$/u.test(String(first?.avatar_hash || ""))
    && String(first.avatar_hash) === String(second?.avatar_hash || "");
  const structured = first?.structure_verified === true && second?.structure_verified === true;
  const stableIdentity = stableMomentsPostIdentityText(
    first?.identity_text,
    second?.identity_text,
    first?.stable_anchor_text,
    second?.stable_anchor_text
  );
  const displacement = momentsReadingDisplacementMatches(first, second, scrollDelta);
  if (visualSources && stableAvatar && structured && stableIdentity && displacement) {
    return { matched: true, mode: "visual_text_displacement" };
  }
  return { matched: false, mode: "" };
}

// Where the 「··」 menus of posts already handled in this run sit on screen, moved along with each
// measured scroll. A menu that shows up at one of these places belongs to that same post even when
// scrolling cut its text differently (2026-10-30: a half-scrolled post was commented twice because
// its visible text no longer matched). A scroll without a measured displacement forgets them.
function shiftHandledMenus(menus, observedDelta, viewport) {
  const delta = Number(observedDelta);
  if (!Number.isFinite(delta) || delta === 0) return [];
  const top = Number(viewport?.top);
  return menus.map((menu) => ({ ...menu, top: menu.top + delta }))
    .filter((menu) => !Number.isFinite(top) || menu.top + menu.height > top - 50);
}

function handledMenu(menus, menu) {
  if (!menu || !Number.isFinite(Number(menu.top)) || !Number.isFinite(Number(menu.left))) return false;
  return menus.some((seen) => Math.abs(seen.top - Number(menu.top)) <= Math.max(16, seen.height)
    && Math.abs(seen.left - Number(menu.left)) <= Math.max(16, seen.width));
}

function rememberHandledMenu(menus, snapshot) {
  const menu = snapshot?.menu_bounds;
  const bounds = { top: Number(menu?.top), left: Number(menu?.left), width: Number(menu?.width), height: Number(menu?.height) };
  return Object.values(bounds).every(Number.isFinite) ? [...menus, bounds] : menus;
}

// How far the feed still has to move up before no handled post's menu is left in view, so the next
// post is fully shown instead of being paired with the last one's menu.
function handledMenuOverhang(menus, viewport, scale = 1) {
  const top = Number(viewport?.top);
  if (!Number.isFinite(top) || menus.length === 0) return 0;
  return Math.max(0, ...menus.map((menu) => menu.top + menu.height + 24 * scale - top));
}

function campaignPostMarker(snapshot) {
  return {
    fingerprint: String(snapshot?.post_fingerprint || ""),
    source: String(snapshot?.source || ""),
    identityText: String(snapshot?.identity_text || ""),
    stableAnchorText: String(snapshot?.stable_anchor_text || ""),
    ...(snapshot?.body_hash ? { bodyHash: snapshot.body_hash } : {}),
    avatarHash: String(snapshot?.avatar_hash || "")
  };
}

function matchesPendingComment(marker, snapshot) {
  if (marker.avatarHash && marker.avatarHash !== snapshot.avatar_hash) return false;
  // Earlier checkpoints lack a body hash. Never upgrade a partial text match
  // into permission to comment, or ignore contradicting pixels on a new one.
  if (!marker.bodyHash) return marker.fingerprint === snapshot.post_fingerprint;
  return snapshot.structure_verified === true && marker.source === snapshot.source
    && /^[0-9a-f]{64}$/u.test(marker.avatarHash) && /^[0-9a-f]{64}$/u.test(marker.bodyHash)
    && marker.bodyHash === snapshot.body_hash;
}

function findProcessedPostMatch(markers, snapshot) {
  const current = campaignPostMarker(snapshot);
  for (const marker of markers) {
    if (marker.fingerprint && marker.fingerprint === current.fingerprint) {
      return { matched: true, mode: "exact_fingerprint" };
    }
    const visualSources = marker.source.startsWith("visual:") && current.source.startsWith("visual:");
    if (visualSources && momentsCommentTextContainsPrevious(marker.identityText, current.identityText)) {
      return { matched: true, mode: "contained_visual_text" };
    }
    const stableAvatar = /^[0-9a-f]{64}$/u.test(marker.avatarHash)
      && marker.avatarHash === current.avatarHash;
    if (visualSources && stableAvatar && stableMomentsPostIdentityText(
      marker.identityText,
      current.identityText,
      marker.stableAnchorText,
      current.stableAnchorText
    )) {
      return { matched: true, mode: "stable_visual_identity" };
    }
  }
  return { matched: false, mode: "" };
}

function createMomentsCampaignController(options = {}) {
  const baseDir = String(options.baseDir || "");
  const stateFile = path.join(baseDir, "state.json");
  const coordinator = options.coordinator;
  const runStep = options.runStep || ((args, runOptions) => runActiveTouchDev(args, runOptions));
  const logger = options.logger || diagnostics();
  const { observeWechatAction, beginWechatAction } = require("./wechat-action-observer.cjs");
  const openMoments = require("./wechat-response-guard.cjs").guardMomentsOpen(
    options.openMoments || openWechatMoments, options.checkWechatResponse, logger);
  const scrollMoments = options.scrollMoments || scrollWechatMomentsFeed;
  const generateComment = options.generateComment
    || (typeof options.deepSeekClient?.momentsComment === "function"
      ? (input) => options.deepSeekClient.momentsComment(input)
      : null);
  const emit = typeof options.emit === "function" ? options.emit : () => undefined;
  const passport = options.passport || null;
  const passportFailureSignatures = new Set();
  const now = typeof options.now === "function" ? options.now : () => new Date();
  const writeStateJson = typeof options.writeStateJson === "function"
    ? options.writeStateJson
    : writeJsonAtomic;
  let pendingPauseReason = "";
  let stopRequested = false;
  let loopPromise = null;
  let workflowContext = null;
  let preparation = null;
  const workflowManaged = options.workflowManaged === true;
  let dailyAutomation = null;
  const initialRoot = readJson(stateFile);
  let state = publicState(initialRoot.moments_campaign);
  let dailyState = publicDailyState(
    initialRoot.moments_daily_automation,
    now(),
    MAX_POSTS_PER_RUN
  );

  function snapshot() {
    return {
      status: state.status,
      max_posts: state.max_posts,
      processed_count: state.processed_count,
      completed_post_count: state.completed_post_count,
      new_completed_post_count: state.new_completed_post_count,
      liked_count: state.liked_count,
      already_liked_count: state.already_liked_count,
      commented_count: state.commented_count,
      comment_skipped_count: state.comment_skipped_count,
      last_comment_skip_reason: state.last_comment_skip_reason,
      skipped_count: state.skipped_count,
      scroll_count: state.scroll_count,
      current_post: state.current_post,
      like_enabled: state.like_enabled,
      comment_enabled: state.comment_enabled,
      comment_guidance: state.comment_guidance,
      outcome_unknown: state.outcome_unknown,
      last_reason: state.last_reason,
      started_at: state.started_at,
      updated_at: state.updated_at,
      daily_automation: dailyAutomation.snapshot()
    };
  }

  function writeState(campaignPatch = null, dailyPatch = null) {
    const updatedAt = now().toISOString();
    if (campaignPatch) {
      if (workflowContext) {
        const metrics = { ...workflowContext.progress.metrics };
        for (const key of ["processed_count", "liked_count", "already_liked_count", "commented_count", "comment_skipped_count", "scroll_count"]) {
          const delta = Math.max(0, Number(campaignPatch[key] ?? state[key]) - Number(state[key] || 0));
          metrics[key] = Number(metrics[key] || 0) + delta;
        }
        saveWorkflowProgress({ metrics, stage: campaignPatch.last_reason || state.last_reason,
          skip_reason: campaignPatch.last_comment_skip_reason ?? workflowContext.progress.skip_reason ?? "" });
      }
      if (campaignPatch?.status && state?.status) {
        assertTransition(MOMENTS_CAMPAIGN_TRANSITIONS, state.status, campaignPatch.status, "moments_campaign");
      }
      state = publicState({ ...state, ...campaignPatch, updated_at: updatedAt });
    }
    if (dailyPatch) {
      dailyState = publicDailyState({
        ...dailyState,
        ...dailyPatch,
        updated_at: updatedAt
      }, now(), MAX_POSTS_PER_RUN);
    }
    const root = readJson(stateFile);
    writeStateJson(stateFile, {
      ...root,
      moments_campaign: state,
      moments_daily_automation: dailyState
    });
    const next = snapshot();
    emit(next);
    return next;
  }

  function persist(patch = {}) {
    writeState(patch, null);
    return state;
  }

  function persistDaily(patch = {}) {
    writeState(null, patch);
    return dailyState;
  }

  function dailyValueEquals(current, next) {
    if (!Array.isArray(current) || !Array.isArray(next)) return current === next;
    return current.length === next.length && current.every((value, index) => value === next[index]);
  }

  function persistDailyIfChanged(patch = {}) {
    const changed = Object.entries(patch)
      .some(([key, value]) => !dailyValueEquals(dailyState[key], value));
    return changed ? persistDaily(patch) : dailyState;
  }

  // An error with a code becomes a failure capsule (with the WeChat screenshot).
  function record(event, fields = {}, level = "info", code = "") {
    logger.event("moments", event, {
      campaign: {
        ...state,
        comment_guidance: undefined,
        comment_guidance_length: state.comment_guidance.length
      },
      daily_automation: {
        ...dailyState,
        comment_guidance: undefined,
        comment_guidance_length: dailyState.comment_guidance.length,
        completed_posts: undefined,
        completed_post_count: dailyState.completed_posts.length,
        status: dailyAutomation?.status() || "waiting"
      },
      ...fields
    }, { level, ...(code ? { code } : {}) });
    const taskId = String(workflowContext?.taskId || state.started_at || `moments-${now().toISOString().slice(0, 10)}`);
    const reasonCode = String(fields.reasonCode || fields.reason || fields.code || state.last_reason || "");
    passport?.recordEvent("moments", taskId, {
      stage: event, direction: /started$/u.test(event) ? "in" : "out",
      durationMs: fields.duration_ms,
      status: level === "error" ? "failed" : state.status || "observed",
      reasonCode
    });
    if (level === "error" || fields.ok === false || fields.skipped === true
      || /(?:failed|rejected|skipped)$/u.test(event) || /^campaign\.(?:partial|paused|stopped)$/u.test(event)) {
      const signature = `${taskId}\0${event}\0${reasonCode}\0${state.updated_at || ""}`;
      if (!passportFailureSignatures.has(signature)) {
        passportFailureSignatures.add(signature);
        passport?.recordFailure("moments", taskId, {
          stage: event,
          reasonCode: reasonCode || "moments_failure_reason_missing",
          rawReading: fields,
          expected: { status: "completed", outcome_unknown: false }
        });
      }
    }
  }

  dailyAutomation = createMomentsDailyAutomation({
    maxTarget: MAX_POSTS_PER_RUN,
    getState: () => dailyState,
    getCampaignState: () => state,
    getPublicState: snapshot,
    persist: persistDaily,
    persistIfChanged: persistDailyIfChanged,
    startCampaign: (payload, runOptions) => start(payload, runOptions),
    isCampaignRunning: () => Boolean(loopPromise),
    canGenerateComment: () => typeof generateComment === "function",
    record,
    now,
    schedule: options.schedule,
    cancelSchedule: options.cancelSchedule,
    busyRetryMs: options.busyRetryMs || DAILY_BUSY_RETRY_MS,
    failureRetryMs: options.failureRetryMs || DAILY_FAILURE_RETRY_MS
  });

  const benignFinishReasons = new Set([
    "",
    "paused_by_user",
    "stopped_by_user",
    "pause_requested",
    "stop_requested",
    "workflow_yielded",
    "wechat_operation_busy",
    "recovered_after_restart",
    "daily_startup_resume_pending"
  ]);

  function finish(status, reason = "", finishOptions = {}) {
    const automatedRun = state.automated_run;
    persist({
      status,
      last_reason: reason,
      current_post: 0,
      outcome_unknown: finishOptions.outcomeUnknown === true
    });
    const normalizedReason = String(reason || "");
    const abnormalStop = status !== "completed"
      && (finishOptions.outcomeUnknown === true || !benignFinishReasons.has(normalizedReason));
    const finishLevel = status === "completed" ? "info" : abnormalStop ? "error" : "warn";
    record(`campaign.${status}`, { reason }, finishLevel, abnormalStop && normalizedReason ? normalizedReason : "");
    const taskId = String(workflowContext?.taskId || state.started_at || `moments-${now().toISOString().slice(0, 10)}`);
    const rows = [];
    for (let index = 0; index < Math.max(0, Number(state.completed_post_count || 0)); index += 1) rows.push({ taskId: `post-${index + 1}`, status: "completed" });
    for (let index = 0; index < Math.max(0, Number(state.skipped_count || 0)); index += 1) rows.push({ taskId: `skipped-${index + 1}`, status: "skipped", reasonCode: state.last_comment_skip_reason || "moments_post_skipped" });
    if (status !== "completed") rows.push({ taskId: "campaign", status, reasonCode: reason || "moments_failure_reason_missing" });
    passport?.writeRunBill("moments", taskId, rows);
    if (workflowContext && finishOptions.outcomeUnknown === true) {
      saveWorkflowProgress({ outcome_unknown: true, last_reason: reason });
    }
    if (automatedRun) dailyAutomation.planAfterCampaign(status, reason);
  }

  function canContinueExecution() {
    return !stopRequested && !pendingPauseReason && (!workflowContext || workflowContext.isEnabled());
  }

  function shouldStop() {
    if (workflowContext && !workflowContext.isEnabled()) {
      finish("partial", "workflow_yielded");
      return true;
    }
    if (stopRequested) {
      finish("stopped", "stopped_by_user");
      return true;
    }
    if (pendingPauseReason) {
      finish("paused", pendingPauseReason);
      return true;
    }
    return false;
  }

  function successfulPostCount() {
    if (workflowContext) return state.new_completed_post_count;
    if (state.comment_enabled) return state.commented_count;
    return state.automated_run
      ? state.new_completed_post_count
      : state.completed_post_count;
  }

  async function executeLoop(lockOwner) {
    preparation = new AbortController();
    const signal = workflowContext?.signal
      ? AbortSignal.any([preparation.signal, workflowContext.signal])
      : preparation.signal;
    const runAction = async (args, actionOptions) => {
      const permit = createClickPermit(baseDir, signal);
      try {
        if (permit.signal.aborted) return { ok: false, status: "blocked", blocked_reason: "workflow_paused", real_action_attempted: false, retry_locked: false };
        // Do not kill an action child. It must close its menu or finish its receipt.
        const kind = args[0] === "moments-like" ? "like" : "comment";
        const action = await observeWechatAction(logger, "send", kind, signal, async observer => {
          observer.step(kind);
          const result = await runStep(args, { ...actionOptions, clickPermit: permit.file });
          observer.step(kind, result?.ok ? "ok" : "fail");
          return result;
        });
        const reason = action?.primary_reason || action?.blocked_reason || action?.reason;
        if (reason === "wechat_window_unresponsive" && action.real_action_attempted === false
          && action.retry_locked !== true && action.status !== "outcome_unknown" && canContinueExecution()) {
          pendingPauseReason = reason;
          options.pauseForWechat?.(reason);
        }
        return action;
      } finally { permit.close(); }
    };
    const reportStage = (stage) => {
      try { workflowContext?.onProgress?.({ stage }); } catch { /* Display only. */ }
    };
    try {
      reportStage("starting");
      record("campaign.open_started");
      const opened = await openMoments({
        signal,
        allowIntegrated: true,
        minIdleMs: state.automated_run ? AUTOMATED_WINDOW_IDLE_MS : 0
      });
      record("campaign.open_finished", {
        ok: opened?.ok === true,
        reason: opened?.reason || opened?.blocked_reason || "",
        ...require("../shared/wechat-window-diagnostics.cjs").sanitizeWechatWindowDiagnostics(opened?.diagnostics)
      }, opened?.ok ? "info" : "warn");
      if (shouldStop()) return;
      if (!opened?.ok) {
        finish("paused", opened?.reason || "moments_open_failed");
        return;
      }
      const openedSurface = normalizeExpectedMomentsSurface(opened);
      if (!openedSurface) {
        finish("paused", "moments_window_identity_mismatch");
        return;
      }
      const expectedSurfaceBase64 = Buffer.from(JSON.stringify(openedSurface), "utf8").toString("base64");
      const checkSurface = async () => {
        if (!canContinueExecution()) return;
        const reason = await options.checkWechatResponse?.({ pid: openedSurface.pid, hWnd: openedSurface.hWnd,
          signal, isEnabled: canContinueExecution });
        if (reason && !pendingPauseReason) pendingPauseReason = reason;
      };
      const withExpectedSurface = (args) => [
        ...args,
        "--expected-window-base64",
        expectedSurfaceBase64
      ];
      const recoverLockedSurfaceForeground = async (reason) => {
        record("campaign.foreground_recovery_started", {
          reason,
          surface_mode: openedSurface.surfaceMode,
          pid: openedSurface.pid,
          hWnd: openedSurface.hWnd
        }, "warn");
        // The same entry as the first open: WeChat 4 shows 朋友圈 inside the main window, found by reading its
        // sidebar. Without this, a chat switched away from 朋友圈 was reopened by clicking WeChat 3's fixed
        // sidebar spot (26, 248 dp), which on WeChat 4 is beside the icon (dev PC 2026-11-22: open timed out).
        const recovered = await openMoments({
          signal,
          expectedWindow: opened,
          allowIntegrated: true,
          minIdleMs: 0
        });
        const recoveredSurface = normalizeExpectedMomentsSurface(recovered);
        const sameLockedSurface = recovered?.ok === true
          && recoveredSurface
          && String(recoveredSurface.surfaceMode || "") === String(openedSurface.surfaceMode || "")
          && Number(recoveredSurface.pid) === Number(openedSurface.pid)
          && String(recoveredSurface.hWnd || "") === String(openedSurface.hWnd || "");
        if (!sameLockedSurface) {
          const recoveryReason = recovered?.reason || "moments_window_identity_mismatch";
          record("campaign.foreground_recovery_failed", {
            reason: recoveryReason,
            surface_mode: openedSurface.surfaceMode,
            pid: openedSurface.pid,
            hWnd: openedSurface.hWnd
          }, "warn");
          return { ok: false, reason: recoveryReason };
        }
        record("campaign.foreground_recovered", {
          reason,
          surface_mode: openedSurface.surfaceMode,
          pid: openedSurface.pid,
          hWnd: openedSurface.hWnd
        });
        return { ok: true };
      };

      const processedPostMarkers = workflowContext ? [...workflowContext.progress.processed_posts] : [];
      let handledMenus = [];
      let emptyScans = 0;
      let repeatedFingerprintScans = 0;
      let lastRepeatedPostMarker = null;
      let noProgressScreens = 0;
      let menuRecoveryReason = "";
      let retryComment = null;
      let pendingSnapshots = [];
      let pendingObservation = null;
      let successfulCountAtScreenStart = 0;
      let processedCountAtScreenStart = 0;
      let cachedTimelinePosts = null;
      let cachedTimelineLoadedAt = 0;
      const getTimelinePosts = async () => {
        const currentMs = Date.now();
        if (cachedTimelineLoadedAt > 0 && currentMs - cachedTimelineLoadedAt < SNS_TIMELINE_CACHE_TTL_MS) {
          return cachedTimelinePosts;
        }
        try {
          if (options.loadTimelinePosts) reportStage("checking_interactions");
          cachedTimelinePosts = await waitForPreparation(options.loadTimelinePosts?.(), signal) ?? null;
        } catch {
          cachedTimelinePosts = null;
        }
        cachedTimelineLoadedAt = Date.now();
        return cachedTimelinePosts;
      };

      const maxProcessedPosts = Math.max(MIN_MAX_PROCESSED_POSTS, state.max_posts * MAX_PROCESSED_POSTS_MULTIPLIER);
      const maxScrollScreens = Math.max(MIN_MAX_SCROLL_SCREENS, state.max_posts * MAX_SCROLL_SCREENS_MULTIPLIER);
      const likeBudgetExhausted = () => {
        if (state.liked_count >= state.max_posts) return true;
        if (workflowContext && Number(workflowContext.totalTarget) > 0) {
          return Number(workflowContext.progress?.metrics?.liked_count || 0) >= Number(workflowContext.totalTarget);
        }
        return false;
      };
      let scrollScreens = 0;
      let consecutiveCommentAiFailures = 0;

      while (successfulPostCount() < state.max_posts) {
        if (shouldStop()) return;
        if (state.processed_count >= maxProcessedPosts) {
          finish("partial", "moments_max_processed_reached");
          return;
        }
        if (scrollScreens >= maxScrollScreens) {
          finish("partial", "moments_max_scrolls_reached");
          return;
        }
        const usingPendingSnapshot = pendingSnapshots.length > 0;
        if (!usingPendingSnapshot) {
          successfulCountAtScreenStart = successfulPostCount();
          processedCountAtScreenStart = state.processed_count;
        }
        persist({ current_post: state.processed_count + 1, last_reason: "observing_post" });
        const observationArgs = ["moments-dry-run", "--mode", "random"];
        if (state.like_enabled) observationArgs.push("--like");
        if (state.comment_enabled) {
          observationArgs.push("--comment-enabled", "--comment-intent-only", "--allow-body-only");
        }
        const runObservation = (extraArgs = []) => {
          reportStage("observing_post");
          return runStep(withExpectedSurface([...observationArgs, ...extraArgs]), {
            cliName: "moments_dry_run_cli.dev.cjs",
            dataDir: baseDir,
            owner: lockOwner,
            phase: "moments:observe",
            signal,
            timeoutMs: 45_000
          });
        };
        const observationStartedAt = Date.now();
        let observed = usingPendingSnapshot
          ? { ...pendingObservation, post_snapshot: pendingSnapshots.shift() }
          : await runObservation();
        if (shouldStop()) return;
        const initialObservationReason = String(
          observed?.blocked_reason || observed?.reason || ""
        );
        let surfaceRetryCount = 0;
        if (!observed?.ok && initialObservationReason === "moments_integrated_surface_not_proven") {
          persist({ last_reason: "stabilizing_moments_surface" });
          record("campaign.observation_retry", {
            reason: initialObservationReason,
            retry_count: 1
          });
          await new Promise((resolve) => setTimeout(resolve, MOMENTS_PRE_ACTION_SURFACE_RETRY_MS));
          if (shouldStop()) return;
          observed = await runObservation();
          if (shouldStop()) return;
          surfaceRetryCount = 1;
        }
        if (!observed?.ok && initialObservationReason === "moments_window_not_foreground") {
          const recovered = await recoverLockedSurfaceForeground(initialObservationReason);
          if (shouldStop()) return;
          observed = recovered.ok
            ? await runObservation()
            : { ok: false, reason: recovered.reason };
          if (shouldStop()) return;
        }
        // Reading-only observations are not executable. Keep this post while
        // bringing its footer into view; never count it as an attempted action.
        const menuRoomMetrics = (result) => {
          const menu = result?.post_snapshot?.menu_bounds;
          const viewport = result?.window?.renderPaneBounds || result?.window;
          const height = Number(viewport?.height);
          const scale = Number(result?.window?.dpi || 96) / 96;
          const viewportTop = Number(viewport?.top || 0);
          const bottomRoom = menu && height > 0
            ? (viewportTop + height) - (Number(menu.top) + Number(menu.height))
            : NaN;
          const avatarTop = Number(result?.post_snapshot?.avatar_bounds?.top);
          const boundsTop = Number(result?.post_snapshot?.bounds?.top);
          const headerTop = Number.isFinite(avatarTop) ? avatarTop : boundsTop;
          const topHeadroom = Number.isFinite(headerTop) ? headerTop - viewportTop : Infinity;
          return { menu, height, scale, bottomRoom, topHeadroom };
        };
        const needsMenuRoom = (result) => {
          if (!result?.ok) return false;
          if (result.post_snapshot?.body_only === true) return true;
          if (!state.comment_enabled) return false;
          const { menu, height, scale, bottomRoom, topHeadroom } = menuRoomMetrics(result);
          if (!menu || !(height > 0) || !Number.isFinite(bottomRoom)) return false;
          if (bottomRoom >= 120 * scale) return false;
          if (bottomRoom >= 60 * scale && topHeadroom < 220 * scale) return false;
          return true;
        };
        let menuScrolls = 0;
        let targetFallbackUsed = false;
        while (needsMenuRoom(observed) && menuScrolls < 3) {
          if (shouldStop()) return;
          const reading = observed.post_snapshot;
          persist({ last_reason: "locating_interaction_menu" });
          reportStage("locating_interaction_menu");
          const scrolled = await scrollMoments({
            signal,
            expectedWindow: observed.window,
            feedContentBounds: reading.bounds,
            scrollMode: "seek_post_menu_down",
            minIdleMs: state.automated_run ? AUTOMATED_WINDOW_IDLE_MS : 0,
            shouldContinue: canContinueExecution
          });
          if (shouldStop()) return;
          if (!scrolled?.ok) {
            finish("paused", scrolled?.reason || "moments_scroll_failed");
            return;
          }
          persist({ scroll_count: state.scroll_count + 1 });
          handledMenus = shiftHandledMenus(handledMenus, scrolled.observedDelta, observed.window?.renderPaneBounds || observed.window);
          menuScrolls += 1;
          const target = { ...reading, expected_scroll_delta: Number(scrolled.observedDelta) || 0, expected_scroll_unit: "observed_pixels" };
          observed = await runObservation([
            "--target-post-base64",
            Buffer.from(JSON.stringify(target), "utf8").toString("base64")
          ]);
          if (shouldStop()) return;
          record("campaign.reading_menu_resolved", {
            ok: observed?.ok === true && observed.post_snapshot?.body_only !== true,
            reason: observed?.reason || observed?.blocked_reason || "",
            visual: observed?.diagnostics?.visual
          }, observed?.ok && observed.post_snapshot?.body_only !== true ? "info" : "warn");
          if (!observed?.ok) {
            const resolveReason = String(observed?.reason || observed?.blocked_reason || "moments_menu_not_found");
            if (!targetFallbackUsed && (
              resolveReason === "moments_post_not_found"
              || resolveReason === "moments_menu_not_found"
              || resolveReason === "moments_post_position_unsafe"
            )) {
              targetFallbackUsed = true;
              record("campaign.reading_menu_fallback", {
                reason: resolveReason,
                menu_scrolls: menuScrolls
              }, "warn");
              observed = await runObservation();
              if (shouldStop()) return;
              continue;
            }
            finish("paused", resolveReason);
            return;
          }
          // The targeted observation has already matched this post, so use the
          // richer visible content without replacing its executable identity.
          if (String(reading.content_text || "").length > String(observed.post_snapshot.content_text || "").length) {
            observed.post_snapshot.content_text = reading.content_text;
          }
        }
        if (needsMenuRoom(observed)) {
          const { scale, bottomRoom } = menuRoomMetrics(observed);
          const hasActionableRoom = observed?.ok
            && observed.post_snapshot?.body_only !== true
            && Number.isFinite(bottomRoom)
            && bottomRoom >= 60 * scale;
          if (!hasActionableRoom) {
            record("campaign.reading_menu_skipped", {
              reason: "moments_menu_not_found",
              menu_scrolls: menuScrolls,
              body_only: observed?.post_snapshot?.body_only === true
            }, "warn");
            observed = {
              ok: false,
              window: observed?.window,
              reason: "moments_menu_not_found"
            };
          }
        }
        const directPositionDiagnostics = sanitizeMomentsPositionDiagnostics(observed?.diagnostics);
        const positionDiagnostics = Object.keys(directPositionDiagnostics).length > 0
          ? directPositionDiagnostics
          : sanitizeMomentsPositionDiagnostics(observed?.plan?.position_diagnostics);
        if (!usingPendingSnapshot) {
          record("campaign.observation_finished", {
            ...require("../shared/wechat-window-diagnostics.cjs").sanitizeWechatWindowDiagnostics(observed?.diagnostics),
            ok: observed?.ok === true,
            reason: observed?.blocked_reason || observed?.reason || "",
            visible_post_count: observed?.plan?.visible_post_count || 0,
            candidate_count: Array.isArray(observed?.post_snapshots) ? observed.post_snapshots.length : 0,
            duration_ms: Date.now() - observationStartedAt,
            surface_retry_count: surfaceRetryCount,
            ...(logger.internalEnabled === true && observed?.ok !== true ? { raw_result: observed } : {}),
            visual: observed?.diagnostics?.visual,
            ...positionDiagnostics
          }, observed?.ok ? "info" : "warn");
          if (observed?.ok && !state.comment_enabled && Array.isArray(observed.post_snapshots)) {
            const orderedSnapshots = observed.post_snapshots
              .filter((snapshot) => snapshot?.observation_id)
              .sort((left, right) => Number(right?.menu_bounds?.top) - Number(left?.menu_bounds?.top));
            if (orderedSnapshots.length > 0) {
              observed = { ...observed, post_snapshot: orderedSnapshots[0] };
              pendingObservation = observed;
              pendingSnapshots = orderedSnapshots.slice(1);
            }
          }
        }

        if (!observed?.ok) {
          const reason = String(observed?.blocked_reason || observed?.reason || "moments_observation_failed");
          if (menuRecoveryReason && ["moments_post_not_found", "moments_menu_not_found"].includes(reason)) {
            finish("paused", menuRecoveryReason);
            return;
          }
          if (reason === "moments_post_position_unsafe") {
            emptyScans = 0;
            persist({ last_reason: reason });
          } else if ((reason === "moments_post_not_found" || reason === "moments_menu_not_found") && emptyScans < 2) {
            emptyScans += 1;
          } else {
            finish("paused", reason);
            return;
          }
        } else {
          emptyScans = 0;
          const observationId = String(observed.post_snapshot?.observation_id || "");
          const fingerprint = String(observed.post_snapshot?.post_fingerprint || "");
          if (!observationId || !fingerprint) {
            finish("paused", "moments_observation_identity_missing");
            return;
          }

          const textMatch = findProcessedPostMatch(processedPostMarkers, observed.post_snapshot);
          const processedMatch = !textMatch.matched && handledMenu(handledMenus, observed.post_snapshot?.menu_bounds)
            ? { matched: true, mode: "handled_menu_position" } : textMatch;
          // Silent failure (user decision 2026-10-30): only the menu position recognised a handled post
          // whose visible text changed, the exact case that used to get a second comment. It is skipped,
          // and reported with the screen so the scrolling that caused it can be fixed.
          if (processedMatch.mode === "handled_menu_position") {
            record("campaign.duplicate_prevented", { post_fingerprint: fingerprint, scroll_count: state.scroll_count }, "error", "moments_duplicate_prevented");
          }
          const resumeIndex = processedPostMarkers.findIndex(marker => marker.pending_comment);
          const resumeComment = resumeIndex >= 0;
          if (resumeComment && (!state.comment_enabled
            || !matchesPendingComment(processedPostMarkers[resumeIndex], observed.post_snapshot))) {
            // Do not spend a paused comment on a different post after a feed refresh.
            finish("paused", "moments_pending_post_changed");
            return;
          }
          if (!processedMatch.matched || resumeComment) {
            if (resumeComment) processedPostMarkers.splice(resumeIndex, 1);
            repeatedFingerprintScans = 0;
            const recordPreActionSkip = (reason, extraFields = {}) => {
              processedPostMarkers.push(campaignPostMarker(observed.post_snapshot));
              handledMenus = rememberHandledMenu(handledMenus, observed.post_snapshot);
              if (workflowContext) {
                saveWorkflowProgress({
                  processed_posts: processedPostMarkers,
                  in_flight: null,
                  last_reason: reason
                });
              }
              writeState({
                processed_count: state.processed_count + 1,
                skipped_count: state.skipped_count + 1,
                last_reason: reason
              });
              record("campaign.post_skipped", {
                skipped: true,
                reason,
                ...extraFields,
                post_fingerprint: fingerprint
              }, "info");
            };
            const isAdPost = isMomentsAdPost(observed.post_snapshot);
            const snsMatch = isAdPost
              ? null
              : matchSnsTimelinePost(observed.post_snapshot, await getTimelinePosts());
            if (shouldStop()) return;
            const snsAlreadyDone = Boolean(
              snsMatch
              && !snsMatch.isOwn
              && (
                (state.comment_enabled && snsMatch.myCommented && (!state.like_enabled || snsMatch.myLiked))
                || (!state.comment_enabled && state.like_enabled && snsMatch.myLiked)
              )
            );
            if (isAdPost) {
              recordPreActionSkip("moments_ad_post_skipped", { ad_post: true });
            } else if (snsMatch?.isOwn === true) {
              recordPreActionSkip("moments_own_post_skipped", { own_post: true });
            } else if (snsAlreadyDone) {
              recordPreActionSkip("moments_already_interacted_db", { already_interacted_db: true });
            } else {
            const preparedObservationId = observationId;
            let commentText = "";
            let commentSkipped = false;
            let lastReason = "post_processed";

            if (state.comment_enabled) {
              const isInteractionAnchorOnly = observed.post_snapshot?.interaction_only === true
                || String(observed.post_snapshot?.source || "") === "visual:interaction_anchor";
              const cleanSnsText = String(snsMatch?.text || "").trim().normalize("NFKC");
              const commentSource = cleanSnsText.length >= 4
                ? { ok: true, text: cleanSnsText, source: "sns_db" }
                : commentSourceFromPostSnapshot(observed.post_snapshot);
              if (!commentSource.ok && isInteractionAnchorOnly) {
                commentSkipped = true;
                lastReason = commentSource.reason;
                record("campaign.comment_content_rejected", {
                  reason: lastReason,
                  post_fingerprint: fingerprint,
                  source: String(observed.post_snapshot?.source || ""),
                  identity_length: String(observed.post_snapshot?.identity_text || "").length,
                  stable_anchor_length: String(observed.post_snapshot?.stable_anchor_text || "").length
                }, "warn");
              } else if (!commentSource.ok) {
                commentText = selectFallbackMomentsComment(fingerprint, state.processed_count);
                record("campaign.comment_fallback_used", {
                  fallback_kind: "missing_ocr_text",
                  post_fingerprint: fingerprint
                }, "info");
              } else if (commentSource.source !== "sns_db" && isGarbledMomentsOcrText(commentSource.text)) {
                commentText = selectFallbackMomentsComment(fingerprint, state.processed_count);
                record("campaign.comment_fallback_used", {
                  fallback_kind: "garbled_ocr_text",
                  post_fingerprint: fingerprint
                }, "info");
              } else {
                persist({ last_reason: "generating_comment" });
                reportStage("generating_comment");
                try {
                  const generated = retryComment?.fingerprint === fingerprint && retryComment.text === commentSource.text
                    ? retryComment
                    : await waitForPreparation(generateComment({
                      postText: commentSource.text,
                      guidance: state.comment_guidance
                    }), signal);
                  if (shouldStop()) return;
                  commentText = String(generated?.comment || "").trim();
                  if (!commentText) {
                    commentSkipped = true;
                    lastReason = "moments_comment_ai_empty";
                    consecutiveCommentAiFailures += 1;
                    record("campaign.comment_generation_failed", {
                      reason: lastReason,
                      consecutive_failures: consecutiveCommentAiFailures,
                      post_fingerprint: fingerprint
                    }, "error");
                  } else {
                    consecutiveCommentAiFailures = 0;
                    retryComment = { fingerprint, text: commentSource.text, comment: commentText };
                    if (isUnusableMetaMomentsComment(commentText)) {
                      commentText = selectFallbackMomentsComment(fingerprint, state.processed_count);
                      record("campaign.comment_fallback_used", {
                        fallback_kind: "unusable_meta_comment",
                        post_fingerprint: fingerprint
                      }, "warn");
                    }
                  }
                } catch (error) {
                  if (shouldStop()) return;
                  commentSkipped = true;
                  lastReason = String(error?.code || "moments_comment_ai_failed");
                  consecutiveCommentAiFailures += 1;
                  record("campaign.comment_generation_failed", {
                    reason: lastReason,
                    consecutive_failures: consecutiveCommentAiFailures,
                    post_fingerprint: fingerprint
                  }, "error");
                }
              }

            }

            if (consecutiveCommentAiFailures >= CONSECUTIVE_COMMENT_AI_FAILURE_LIMIT) {
              persist({ last_comment_skip_reason: lastReason });
              record("campaign.comment_ai_circuit_broken", {
                consecutive_failures: consecutiveCommentAiFailures,
                limit: CONSECUTIVE_COMMENT_AI_FAILURE_LIMIT,
                last_error: lastReason,
                post_fingerprint: fingerprint
              }, "error", "moments_comment_ai_consecutive_failures");
              finish("paused", "moments_comment_ai_consecutive_failures");
              return;
            }

            let likedCount = 0;
            let alreadyLikedCount = 0;
            let itemSkipped = 0;
            const menuOnlyTarget = observed.post_snapshot?.menu_only === true;
            await checkSurface();
            if (shouldStop()) return;
            if (workflowContext) {
              // Write before the first possible external action. On restart an
              // unfinished post requires attention instead of repeating it.
              saveWorkflowProgress({
                in_flight: campaignPostMarker(observed.post_snapshot),
                last_reason: "post_started"
              });
            }
            const runLike = !resumeComment && state.like_enabled && preparedObservationId && !likeBudgetExhausted();
            if (runLike) {
              persist({ last_reason: "executing_like" });
              reportStage("executing_like");
              const likeStartedAt = Date.now();
              const liked = await runAction(
                ["moments-like", "--observation-id", preparedObservationId],
                {
                  cliName: "moments_action_cli.dev.cjs",
                  dataDir: baseDir,
                  owner: lockOwner,
                  phase: "moments:like",
                  timeoutMs: 125_000
                }
              );
              const likeDiagnostics = sanitizeMomentsMenuDiagnostics(liked?.diagnostics);
              const likePrimaryReason = String(
                liked?.primary_reason
                || liked?.blocked_reason
                || liked?.reason
                || ""
              );
              record("campaign.like_finished", {
                ok: liked?.ok === true,
                status: liked?.status || "",
                reason: likePrimaryReason,
                primary_reason: String(liked?.primary_reason || ""),
                cleanup_reason: String(liked?.cleanup_reason || ""),
                no_op: liked?.no_op === true,
                real_action_attempted: liked?.real_action_attempted,
                duration_ms: Date.now() - likeStartedAt,
                ...(logger.internalEnabled === true && liked?.ok !== true ? { raw_result: liked } : {}),
                ...(likeDiagnostics ? { diagnostics: likeDiagnostics } : {})
              }, liked?.ok ? "info" : "warn");
              if (
                liked?.ok === false
                && liked?.blocked_reason === "moments_attempt_already_recorded"
                && liked?.previous_status === "verified"
              ) {
                alreadyLikedCount = 1;
                itemSkipped = 1;
                lastReason = "post_already_recorded";
              } else if (
                liked?.ok === false
                && liked?.blocked_reason === "moments_attempt_already_recorded"
                && (liked?.previous_status === "clicked"
                  || liked?.previous_status === "outcome_unknown"
                  || liked?.real_action_attempted !== false)
              ) {
                finish("paused", "moments_like_outcome_unknown", { outcomeUnknown: true });
                return;
              } else if (!liked?.ok || liked.status !== "verified") {
                if (liked?.real_action_attempted === false && liked.status !== "outcome_unknown" && liked.retry_locked !== true) {
                  if (workflowContext && !canContinueExecution()) {
                    saveWorkflowProgress({ in_flight: null, last_reason: "workflow_yielded" });
                    shouldStop();
                    return;
                  }
                  itemSkipped = 1;
                  lastReason = likePrimaryReason || "moments_like_skipped";
                  if (UNTRUSTED_INTERACTION_TARGET.test(lastReason) || UNTRUSTED_INTERACTION_TARGET.test(liked.blocked_reason) || liked.cleanup_reason) {
                    commentText = "";
                    commentSkipped = state.comment_enabled;
                    // A failed pre-click menu is not a processed post. Only a confirmed unlocked
                    // attempt may be re-observed once. Never use the old observation for a comment.
                    if (workflowContext) {
                      saveWorkflowProgress({ in_flight: null, last_reason: lastReason });
                      if (shouldStop()) return;
                      if (liked.status !== "blocked" || liked.retry_locked !== false || liked.cleanup_reason
                        || !RESCANNABLE_MENU.has(lastReason) || menuRecoveryReason) {
                        finish("paused", lastReason);
                        return;
                      }
                      menuRecoveryReason = lastReason;
                      pendingSnapshots = [];
                      pendingObservation = null;
                      persist({ last_reason: "stabilizing_moments_surface" });
                      record("campaign.observation_retry", { reason: lastReason, retry_count: 1 });
                      continue;
                    }
                  }
                } else {
                  finish(
                    "paused",
                    liked?.blocked_reason || liked?.reason || "moments_like_failed",
                    { outcomeUnknown: true }
                  );
                  return;
                }
              } else {
                if (liked.no_op && menuOnlyTarget) {
                  itemSkipped = 1;
                  lastReason = "menu_only_already_liked";
                } else {
                  likedCount = liked.no_op ? 0 : 1;
                  alreadyLikedCount = liked.no_op ? 1 : 0;
                  lastReason = liked.no_op ? "already_liked" : "liked_verified";
                }
              }
            } else if (state.like_enabled && !preparedObservationId) {
              itemSkipped = 1;
            }

            let commentedCount = 0;
            let alreadyCommented = false;
            // A verified like is a completed action even when the subsequent
            // comment fails. Publish and persist it before opening the editor.
            persist({ liked_count: state.liked_count + likedCount,
              already_liked_count: state.already_liked_count + alreadyLikedCount });
            const likeConfirmed = resumeComment || likedCount + alreadyLikedCount > 0;
            const deferComment = () => {
              if (likeConfirmed) processedPostMarkers.push({ ...campaignPostMarker(observed.post_snapshot), pending_comment: true });
              saveWorkflowProgress({ processed_posts: processedPostMarkers, in_flight: null, last_reason: "workflow_yielded" });
              shouldStop();
            };
            // A failed menu lookup can still leave a valid comment, but it
            // cannot vouch for the window after the like driver returns.
            if (runLike && state.comment_enabled && commentText) await checkSurface();
            const stoppedBeforeComment = !canContinueExecution();
            if (workflowContext && stoppedBeforeComment && state.comment_enabled && commentText) return deferComment();
            if (!stoppedBeforeComment && state.comment_enabled && commentText) {
              reportStage("opening_comment_composer");
              persist({
                last_reason: "opening_comment_composer",
                last_comment_skip_reason: ""
              });
              const commentStartedAt = Date.now();
              const commented = await runAction(
                [
                  "moments-comment",
                  "--observation-id",
                  preparedObservationId,
                  "--comment-text-base64",
                  Buffer.from(commentText, "utf8").toString("base64")
                ],
                {
                  cliName: "moments_action_cli.dev.cjs",
                  dataDir: baseDir,
                  owner: lockOwner,
                  phase: "moments:comment",
                  timeoutMs: 180_000
                }
              );
              const commentPrimaryReason = String(
                commented?.primary_reason
                || commented?.blocked_reason
                || commented?.reason
                || ""
              );
              const commentDiagnostics = commented?.diagnostics
                && typeof commented.diagnostics === "object"
                && !Array.isArray(commented.diagnostics)
                ? commented.diagnostics
                : undefined;
              record("campaign.comment_finished", {
                ok: commented?.ok === true,
                status: commented?.status || "",
                reason: commentPrimaryReason,
                stage: String(commented?.stage || ""),
                send_clicked_at: String(commented?.send_clicked_at || ""),
                primary_reason: String(commented?.primary_reason || ""),
                cleanup_reason: String(commented?.cleanup_reason || ""),
                verification_mode: String(commented?.verification_mode || ""),
                real_action_attempted: commented?.real_action_attempted,
                duration_ms: Date.now() - commentStartedAt,
                ...(logger.internalEnabled === true && commented?.ok !== true ? { raw_result: commented } : {}),
                diagnostics: commentDiagnostics,
                comment_length: commentText.length
              }, commented?.ok ? "info" : "warn");
              if (commented?.ok && commented.status === "verified") {
                commentedCount = 1;
                lastReason = "commented_verified";
              } else if (["moments_comment_text_already_attempted", "moments_comment_post_already_attempted"].includes(commented?.blocked_reason)
                && ["clicked", "outcome_unknown"].includes(commented?.previous_status)) {
                finish("paused", "moments_comment_outcome_unknown", { outcomeUnknown: true });
                return;
              } else if (commented?.real_action_attempted === false && commented.status !== "outcome_unknown" && commented.retry_locked !== true) {
                alreadyCommented = commented?.previous_status === "verified"
                  && ["moments_comment_text_already_attempted", "moments_comment_post_already_attempted"].includes(commentPrimaryReason);
                if (workflowContext && !alreadyCommented && !canContinueExecution()) return deferComment();
                commentSkipped = !alreadyCommented;
                lastReason = commentPrimaryReason || "moments_comment_skipped";
              } else {
                finish(
                  "paused",
                  commentPrimaryReason || "moments_comment_outcome_unknown",
                  { outcomeUnknown: true }
                );
                return;
              }
            }

            retryComment = null;
            if (likedCount > 0 || alreadyLikedCount > 0 || commentedCount > 0) menuRecoveryReason = "";
            if (likedCount > 0 || commentedCount > 0) {
              cachedTimelineLoadedAt = 0;
            }
            processedPostMarkers.push(campaignPostMarker(observed.post_snapshot));
            handledMenus = rememberHandledMenu(handledMenus, observed.post_snapshot);
            const likeSucceededForPost = !state.like_enabled || likeConfirmed;
            const completedPostCount = state.comment_enabled
              ? (commentedCount || (alreadyCommented && likeSucceededForPost ? 1 : 0))
              : (likeSucceededForPost ? 1 : 0);
            const newCompletedPostCount = completedPostCount > 0 && likedCount + commentedCount > 0 ? 1 : 0;
            if (workflowContext) {
              saveWorkflowProgress({
                done: workflowContext.progress.done + newCompletedPostCount,
                processed_posts: processedPostMarkers,
                in_flight: null,
                last_reason: lastReason
              });
            }
            const dailyPatch = dailyAutomation.buildProgressPatch(
              fingerprint,
              newCompletedPostCount,
              state.daily_tracking
            );
            writeState({
              processed_count: state.processed_count + 1,
              completed_post_count: state.completed_post_count + completedPostCount,
              new_completed_post_count: state.new_completed_post_count + newCompletedPostCount,
              commented_count: state.commented_count + commentedCount,
              comment_skipped_count: state.comment_skipped_count + (commentSkipped ? 1 : 0),
              last_comment_skip_reason: commentSkipped ? lastReason : "",
              skipped_count: state.skipped_count + itemSkipped + (!state.like_enabled && !commentedCount ? 1 : 0),
              last_reason: lastReason
            }, dailyPatch);
            if (commentSkipped || itemSkipped > 0 || (!state.like_enabled && !commentedCount)) {
              record("campaign.post_skipped", {
                skipped: true,
                reason: lastReason || "moments_post_skipped",
                comment_skipped: commentSkipped,
                action_skipped: itemSkipped > 0,
                post_fingerprint: fingerprint
              }, "warn");
            }
            if (dailyPatch) {
              record("daily.progress", {
                post_fingerprint: fingerprint,
                completed: newCompletedPostCount > 0,
                completed_count: dailyState.completed_count,
                checked_count: dailyState.checked_count,
                target: dailyState.target
              });
            }
            if (stoppedBeforeComment && shouldStop()) return;
            }
          } else {
            repeatedFingerprintScans = lastRepeatedPostMarker
              && findProcessedPostMatch([lastRepeatedPostMarker], observed.post_snapshot).matched
              ? repeatedFingerprintScans + 1 : 1;
            lastRepeatedPostMarker = campaignPostMarker(observed.post_snapshot);
            if (!handledMenu(handledMenus, observed.post_snapshot?.menu_bounds)) handledMenus = rememberHandledMenu(handledMenus, observed.post_snapshot);
            persist({ last_reason: "post_already_processed_in_run" });
            record("campaign.post_already_processed", {
              post_fingerprint: fingerprint,
              match_mode: processedMatch.mode
            });
            if (repeatedFingerprintScans >= 3) {
              finish("partial", "moments_no_new_posts");
              return;
            }
          }
        }

        if (successfulPostCount() >= state.max_posts || shouldStop()) break;
        if (pendingSnapshots.length > 0) continue;
        pendingObservation = null;
        const foundNextCommentCandidate = (
          (state.comment_enabled && !UNTRUSTED_INTERACTION_TARGET.test(state.last_reason))
          || state.last_reason === "moments_ad_post_skipped"
          || state.last_reason === "moments_own_post_skipped"
          || state.last_reason === "moments_already_interacted_db"
        )
          && state.processed_count > processedCountAtScreenStart;
        if (successfulPostCount() > successfulCountAtScreenStart || foundNextCommentCandidate) {
          noProgressScreens = 0;
        } else {
          noProgressScreens += 1;
          record("campaign.no_progress", {
            consecutive_screens: noProgressScreens,
            limit: 2,
            reason: String(observed?.blocked_reason || observed?.reason || state.last_reason || "")
          }, "warn");
          if (noProgressScreens >= 2 && (!workflowContext || menuRecoveryReason || state.last_reason === "moments_post_position_unsafe")) {
            finish("partial", workflowContext ? menuRecoveryReason || state.last_reason : "no_progress");
            return;
          }
        }
        // While a handled post's menu is still in view, scroll in measured steps (the plain advance is
        // not measured) until it leaves, at most six; otherwise one plain advance. A step whose
        // displacement cannot be measured falls back to one plain advance instead of pausing the run.
        const viewport = observed?.window?.renderPaneBounds || observed?.window;
        const scale = Number(observed?.window?.dpi || 96) / 96;
        let scrollForegroundRecovered = false;
        scrollScreens += 1;
        for (let advanceScrolls = 0; advanceScrolls < 6 && !shouldStop(); advanceScrolls += 1) {
          const overhang = handledMenuOverhang(handledMenus, viewport, scale);
          const measured = overhang > 0;
          reportStage("scrolling_feed");
          const scrolled = await scrollMoments({
            signal,
            expectedWindow: observed?.window,
            ...(measured ? { scrollMode: "seek_post_menu_down", targetPixels: Math.round(overhang) } : {}),
            minIdleMs: state.automated_run ? AUTOMATED_WINDOW_IDLE_MS : 0,
            shouldContinue: canContinueExecution
          });
          record("campaign.scroll_finished", { result: scrolled, handled_menu_overhang: Math.round(overhang) }, scrolled?.ok ? "info" : "warn");
          if (shouldStop()) return;
          if (
            !scrolled?.ok
            && !scrollForegroundRecovered
            && (scrolled?.reason === "moments_window_obscured" || scrolled?.reason === "moments_window_not_foreground")
            && !shouldStop()
          ) {
            scrollForegroundRecovered = true;
            const recovered = await recoverLockedSurfaceForeground(scrolled.reason);
            if (shouldStop()) return;
            if (recovered.ok) {
              advanceScrolls -= 1;
              continue;
            }
            finish("paused", recovered.reason || scrolled.reason);
            return;
          }
          if (!scrolled?.ok && measured && scrolled?.reason === "moments_post_changed" && !shouldStop()) {
            handledMenus = [];
            continue;
          }
          if (!scrolled?.ok) {
            if (shouldStop()) return;
            finish("paused", scrolled?.reason || "moments_scroll_failed");
            return;
          }
          persist({ scroll_count: state.scroll_count + 1, last_reason: "scrolled" });
          handledMenus = measured ? shiftHandledMenus(handledMenus, scrolled.observedDelta, viewport) : [];
          if (handledMenuOverhang(handledMenus, viewport, scale) <= 0) break;
        }
      }
      if (state.status === "running") {
        if (successfulPostCount() >= state.max_posts) {
          finish("completed", "target_count_reached");
        } else {
          finish("partial", "target_not_reached");
        }
      }
    } catch (error) {
      if (workflowContext && !workflowContext.progress.in_flight && signal.aborted && shouldStop()) return;
      record("campaign.failed", { error }, "error");
      finish("paused", error?.code || "moments_campaign_failed", {
        outcomeUnknown: Boolean(workflowContext?.progress?.in_flight)
      });
    } finally {
      preparation = null;
      try {
        if (lockOwner) coordinator?.release?.(lockOwner);
      } catch {}
      loopPromise = null;
    }
  }

  function start(payload = {}, runOptions = {}) {
    if (workflowManaged && !runOptions.workflow) {
      return { ok: false, reason: "workflow_managed", state: snapshot() };
    }
    if (loopPromise) {
      record("campaign.start_rejected", { reason: "moments_campaign_already_running" }, "warn");
      return { ok: false, reason: "moments_campaign_already_running", state: snapshot() };
    }
    const maxPosts = Math.max(1, Math.min(MAX_POSTS_PER_RUN, Number(payload.maxPosts) || DEFAULT_MAX_POSTS));
    const likeEnabled = payload.likeEnabled !== false;
    const commentEnabled = payload.commentEnabled === true;
    const commentGuidance = sanitizeCommentGuidance(payload.commentGuidance);
    const automatedRun = runOptions.automated === true;
    const today = localDayKey(now());
    const dailyTracking = automatedRun
      && dailyState.enabled
      && dailyState.date === today
      && dailyState.suppressed_date !== today
      && dailyState.completed_count < dailyState.target;
    if (!likeEnabled && !commentEnabled) {
      return { ok: false, reason: "moments_action_missing", state: snapshot() };
    }
    if (commentEnabled && typeof generateComment !== "function") {
      return { ok: false, reason: "moments_comment_ai_unavailable", state: snapshot() };
    }
    let lock;
    try {
      lock = coordinator?.acquire?.({
        state: "running_moments",
        taskId: workflowContext?.taskId || `moments-${Date.now()}`,
        account: "unknown",
        phase: "moments:campaign"
      });
    } catch (error) {
      record("campaign.start_rejected", {
        reason: "runtime_coordinator_failed",
        error
      }, "error");
      return { ok: false, reason: "runtime_coordinator_failed", state: snapshot() };
    }
    if (!lock?.ok || !lock.lock?.owner) {
      const reason = lock?.error || "wechat_operation_busy";
      record("campaign.start_rejected", {
        reason,
        coordinator_state: lock?.state || ""
      }, "warn");
      return { ok: false, reason, state: snapshot() };
    }
    pendingPauseReason = "";
    stopRequested = false;
    try {
      writeState({
        status: "running",
        max_posts: maxPosts,
        processed_count: 0,
        completed_post_count: 0,
        new_completed_post_count: 0,
        liked_count: 0,
        already_liked_count: 0,
        commented_count: 0,
        comment_skipped_count: 0,
        last_comment_skip_reason: "",
        skipped_count: 0,
        scroll_count: 0,
        current_post: 1,
        like_enabled: likeEnabled,
        comment_enabled: commentEnabled,
        comment_guidance: commentGuidance,
        automated_run: automatedRun,
        daily_tracking: dailyTracking,
        outcome_unknown: false,
        last_reason: "starting",
        started_at: now().toISOString()
      }, automatedRun ? dailyAutomation.markRunStarted() : null);
    } catch (error) {
      try { coordinator?.release?.(lock.lock.owner); } catch {}
      return { ok: false, reason: error?.code || "moments_campaign_state_persist_failed", state: snapshot() };
    }
    record("campaign.started", {
      max_posts: maxPosts,
      like_enabled: likeEnabled,
      comment_enabled: commentEnabled,
      automated_run: automatedRun,
      daily_tracking: dailyTracking,
      comment_guidance_length: commentGuidance.length
    });
    loopPromise = executeLoop(lock.lock.owner);
    return { ok: true, state: snapshot() };
  }

  function requestPause(reason, suppressDaily) {
    // The workflow owns scheduling; suppressing would re-arm the disposed
    // legacy daily timer, which then rewrote state every minute.
    if (suppressDaily && !workflowManaged) dailyAutomation.suppressToday(reason);
    if (!loopPromise) return { ok: true, state: snapshot() };
    pendingPauseReason = String(reason || "paused_by_user");
    if (!preparation?.signal.aborted) {
      const observer = beginWechatAction(logger, "pause", "interact");
      observer.step("close_permit");
      preparation?.abort();
      observer.step("close_permit", "ok");
      observer.step("wait_step");
      loopPromise.then(() => {
        observer.step("wait_step", "ok");
        observer.finish({ ok: true });
      }, () => observer.finish({ reason: "observer_exception" }));
    }
    persist({ last_reason: "pause_requested" });
    return { ok: true, state: snapshot() };
  }

  function pause() {
    return requestPause("paused_by_user", true);
  }

  function pauseForAppClose() {
    return requestPause("app_closed", false);
  }

  function stop() {
    if (!workflowManaged) dailyAutomation.suppressToday("stopped_by_user");
    if (!loopPromise) {
      finish("stopped", "stopped_by_user");
      return { ok: true, state: snapshot() };
    }
    stopRequested = true;
    preparation?.abort();
    persist({ last_reason: "stop_requested" });
    return { ok: true, state: snapshot() };
  }

  function initialize() {
    if (state.status === "running" && !loopPromise) {
      persist({
        status: "partial",
        current_post: 0,
        last_reason: "app_restarted_pending_resume"
      });
    }
    if (workflowManaged) {
      dailyAutomation.dispose();
      return { ok: true, state: snapshot() };
    }
    return dailyAutomation.initialize();
  }

  function saveWorkflowProgress(patch) {
    const next = { ...workflowContext.progress, ...patch, updated_at: now().toISOString() };
    writeStateJson(workflowContext.file, next);
    workflowContext.progress = next;
  }

  function workflowProgress(task) {
    const date = String(task.occurrenceDate || "once");
    if (date !== "once" && !/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error("任务日期无效，请查看任务详情。");
    const stored = workflowContext?.taskId === task.id ? workflowContext.progress
      : readWorkflowJson(path.join(workflowDirectory(path.join(baseDir, "planned_runs"), task.id), `${date}.json`), {});
    const metrics = stored.metrics || {};
    return { done: Number(stored.done || 0), total: task.progress?.total || 1,
      ...(stored.processed_posts?.some(marker => marker?.pending_comment) ? { pendingComment: true } : {}),
      liked: Number(metrics.liked_count || 0), alreadyLiked: Number(metrics.already_liked_count || 0),
      commented: Number(metrics.commented_count || 0), skipped: Number(metrics.comment_skipped_count || 0),
      scanned: Number(metrics.processed_count || 0), scrolled: Number(metrics.scroll_count || 0),
      stage: stored.stage || stored.last_reason || "", skipReason: stored.skip_reason || "" };
  }

  function prepareWorkflowTask(taskId, payload = {}) {
    try {
      workflowDirectory(path.join(baseDir, "planned_runs"), taskId);
      const maxPosts = Math.max(1, Math.min(MAX_POSTS_PER_RUN, Math.floor(Number(payload.maxPosts ?? payload.target) || DEFAULT_MAX_POSTS)));
      const config = {
        maxPosts,
        likeEnabled: payload.likeEnabled !== false,
        commentEnabled: payload.commentEnabled === true,
        commentGuidance: sanitizeCommentGuidance(payload.commentGuidance)
      };
      if (!config.likeEnabled && !config.commentEnabled) return { ok: false, reason: "moments_action_missing" };
      if (config.commentEnabled && typeof generateComment !== "function") {
        return { ok: false, reason: "moments_comment_ai_unavailable" };
      }
      return { ok: true, payload: config };
    } catch {
      return { ok: false, reason: "moments_workflow_config_invalid" };
    }
  }

  function matchesDeferredComment(stored, progress, config) {
    const pending = stored.processed_posts.filter(marker => marker?.pending_comment);
    const metrics = stored.metrics;
    return pending.length === 1 && pending[0].pending_comment === true
      && /^[a-f0-9]{64}$/u.test(pending[0].fingerprint)
      && config?.commentEnabled === true && config.likeEnabled !== false
      && !stored.in_flight && !stored.outcome_unknown
      && stored.done === progress.done && stored.done < progress.total && progress.total === config.maxPosts
      && metrics?.liked_count === progress.liked && metrics?.already_liked_count === progress.alreadyLiked
      && metrics?.commented_count === progress.commented
      && progress.liked + progress.alreadyLiked > 0;
  }

  async function runWorkflowStep(taskRecord, runOptions = {}) {
    const config = prepareWorkflowTask(taskRecord.id, taskRecord.payload);
    const isEnabled = () => !runOptions.signal?.aborted && runOptions.isEnabled?.() === true;
    // A failed ledger check must not erase the queue's evidence of a prior
    // Like or Comment, even if no whole post was finished yet.
    let progress = { ...taskRecord.progress, done: Number(taskRecord.progress?.done || 0), total: config.payload?.maxPosts || 1 };
    // Only controlled branches may set reasonCode. Executor and persisted free text
    // stay diagnostic-only so they can never choose local versus global stopping.
    const response = (status, error = "", extra = {}) => {
      const reasonCode = String(extra.reasonCode || error || "");
      passport?.recordEvent("moments", taskRecord.id, {
        stage: "workflow_step", direction: "out", status, reasonCode
      });
      if (status === "needs_attention") {
        const signature = `${taskRecord.id}\0workflow_step\0${reasonCode}\0${progress.done}`;
        if (!passportFailureSignatures.has(signature)) {
          passportFailureSignatures.add(signature);
          passport?.recordFailure("moments", taskRecord.id, {
            stage: "workflow_step", reasonCode: reasonCode || "moments_failure_reason_missing",
            rawReading: { error, diagnosticReason: extra.diagnosticReason || "", progress },
            expected: { status: "completed", progress: { done: progress.total, total: progress.total } }
          });
        }
      }
      return { status, progress: { ...progress,
        ...(workflowContext ? workflowProgress({ ...taskRecord, progress }) : {}) }, ...(error ? { error } : {}), ...extra };
    };
    if (!config.ok) return response("needs_attention", config.reason, { reasonCode: config.reason });
    if (!isEnabled() || loopPromise || workflowContext) return response("pending");
    try {
      const date = String(taskRecord.occurrenceDate || "once");
      if (date !== "once" && !/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
        return response("needs_attention", "workflow_occurrence_date_invalid", { reasonCode: "workflow_occurrence_date_invalid" });
      }
      const file = path.join(workflowDirectory(path.join(baseDir, "planned_runs"), taskRecord.id), `${date}.json`);
      const stored = readWorkflowJson(file, { done: 0, processed_posts: [], in_flight: null });
      const invalidCount = (count, previous) => !Number.isSafeInteger(count) || count < (previous || 0)
        || (!stored.in_flight && count > stored.processed_posts.length);
      if (!Array.isArray(stored.processed_posts) || invalidCount(stored.done, progress.done)
        || (progress.pendingComment && !matchesDeferredComment(stored, progress, config.payload))
        || invalidCount(stored.metrics?.liked_count ?? 0, progress.liked)
        || invalidCount(stored.metrics?.commented_count ?? 0, progress.commented)) {
        return response("needs_attention", "互动记录与任务进度不一致，已暂停以避免重复操作。", {
          reasonCode: "moments_interaction_outcome_unknown", diagnosticReason: "moments_workflow_state_unavailable",
          requiresGlobalAttention: true
        });
      }
      progress = { ...workflowProgress(taskRecord), done: Math.max(0, Number(stored.done || 0)), total: config.payload.maxPosts };
      if (stored.in_flight || stored.outcome_unknown) {
        const diagnosticReason = String(stored.last_reason || (stored.in_flight ? "in_flight_record_present" : ""));
        return response("needs_attention", diagnosticReason || "moments_interaction_outcome_unknown", {
          reasonCode: "moments_interaction_outcome_unknown",
          diagnosticReason,
          requiresGlobalAttention: true
        });
      }
      if (progress.done >= progress.total) return response("completed");
      workflowContext = {
        taskId: String(taskRecord.id),
        file,
        isEnabled,
        signal: runOptions.signal,
        onProgress: runOptions.onProgress,
        totalTarget: config.payload.maxPosts,
        progress: { ...stored, done: progress.done, processed_posts: Array.isArray(stored.processed_posts) ? stored.processed_posts : [] }
      };
      const started = start({ ...config.payload, maxPosts: progress.total - progress.done }, { workflow: true });
      if (!started.ok) {
        if (started.reason === "wechat_operation_busy") return response("pending", started.reason);
        const reasonCode = CONTROLLED_WORKFLOW_START_REASONS.has(started.reason)
          ? started.reason
          : "moments_workflow_failed";
        return response("needs_attention", started.reason, { reasonCode, diagnosticReason: started.reason });
      }
      await loopPromise;
      progress = { done: workflowContext.progress.done, total: config.payload.maxPosts };
      if (workflowContext.progress.in_flight || state.outcome_unknown) {
        const diagnosticReason = String(state.last_reason || (workflowContext.progress.in_flight ? "in_flight_record_present" : ""));
        return response("needs_attention", diagnosticReason || "moments_interaction_outcome_unknown", {
          reasonCode: "moments_interaction_outcome_unknown",
          diagnosticReason,
          requiresGlobalAttention: true
        });
      }
      if (progress.done >= progress.total) return response("completed");
      if (state.status === "completed" || ["workflow_yielded", "moments_no_new_posts"].includes(state.last_reason)) {
        if (!isEnabled()) return response("pending");
        const emptySteps = state.processed_count > 0 ? 0 : Number(stored.empty_steps || 0) + 1;
        saveWorkflowProgress({ empty_steps: emptySteps });
        return emptySteps >= 3
          ? response("completed", "", { reasonCode: "moments_no_new_posts", result: { noWork: true, emptySteps } })
          : response("pending");
      }
      return response("needs_attention", state.last_reason || "moments_interaction_incomplete", {
        reasonCode: "moments_interaction_incomplete",
        diagnosticReason: String(state.last_reason || "")
      });
    } catch (error) {
      return response("needs_attention", error?.message || "moments_workflow_failed", {
        reasonCode: "moments_workflow_failed",
        diagnosticReason: String(error?.code || error?.message || "")
      });
    } finally {
      workflowContext = null;
    }
  }

  function canRetryWorkflowTask(task, payload = task.payload) {
    if (!/^[a-f0-9-]{36}$/u.test(String(task.id)) || !/^(?:once|\d{4}-\d{2}-\d{2})$/u.test(String(task.occurrenceDate || "once"))) return false;
    const file = path.join(baseDir, "planned_runs", task.id, `${task.occurrenceDate || "once"}.json`);
    const stored = readWorkflowJson(file, null);
    if (task.progress?.pendingComment) {
      // Resume this occurrence only. The executor still has to match the original post.
      return task.reasonCode === "moments_interaction_incomplete" && task.error === "moments_pending_post_changed"
        && stored?.stage === "moments_pending_post_changed" && Array.isArray(stored.processed_posts)
        && matchesDeferredComment(stored, task.progress, payload);
    }
    if (task.progress?.done || task.progress?.liked || task.progress?.commented || task.progress?.alreadyLiked) return false;
    // Require a persisted pre-action run, not merely a zero on the progress bar.
    return Boolean(stored && stored.metrics && Array.isArray(stored.processed_posts)
      && stored.processed_posts.length === 0 && !stored.in_flight && !stored.outcome_unknown
      && stored.done === 0
      && ["liked_count", "commented_count", "processed_count"].every((key) => stored.metrics[key] === 0));
  }


  return {
    configureDaily: (payload) => workflowManaged
      ? { ok: false, reason: "workflow_managed", state: snapshot() }
      : dailyAutomation.configure(payload),
    dispose: dailyAutomation.dispose,
    initialize,
    pause,
    pauseForAppClose,
    prepareWorkflowTask,
    workflowProgress,
    canRetryWorkflowTask,
    runDailyNow: () => workflowManaged
      ? { ok: false, reason: "workflow_managed", state: snapshot() }
      : dailyAutomation.runNow(),
    runWorkflowStep,
    start,
    status: () => ({ ok: true, state: snapshot() }),
    stop
  };
}

function registerMomentsCampaignIpc(options = {}) {
  const BrowserWindow = options.BrowserWindow;
  const displayScreen = options.screen;
  const preloadPath = String(options.preloadPath || "");
  const rendererPath = String(options.rendererPath || "");
  const getMainWindow = typeof options.getMainWindow === "function" ? options.getMainWindow : () => null;
  const consumedTokens = new Set();
  let floatingWindow = null;
  let closingFloatingWindow = false;

  function showMainWindow() {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed?.()) return;
    mainWindow.show?.();
    mainWindow.focus?.();
  }

  function closeFloatingWindow() {
    if (!floatingWindow || floatingWindow.isDestroyed?.()) return;
    closingFloatingWindow = true;
    try { floatingWindow.close?.(); } catch { closingFloatingWindow = false; }
  }

  function recoverFloatingLoadFailure(target) {
    if (floatingWindow !== target || target?.isDestroyed?.()) return;
    controller.pause("progress_window_load_failed");
    closeFloatingWindow();
    showMainWindow();
  }

  function createFloatingWindow() {
    if (floatingWindow && !floatingWindow.isDestroyed?.()) {
      floatingWindow.showInactive?.() || floatingWindow.show?.();
      return floatingWindow;
    }
    if (typeof BrowserWindow !== "function" || !preloadPath || !rendererPath) return null;
    floatingWindow = new BrowserWindow({
      width: 292,
      height: 286,
      show: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      title: "朋友圈互动进度",
      backgroundColor: "#ffffff",
      webPreferences: { preload: preloadPath, sandbox: false, contextIsolation: true, nodeIntegration: false }
    });
    floatingWindow.setMenu?.(null);
    const workArea = displayScreen?.getPrimaryDisplay?.()?.workArea;
    if (workArea) {
      const position = floatingProgressPosition(workArea);
      floatingWindow.setPosition?.(position.x, position.y);
    }
    floatingWindow.once?.("close", () => {
      if (!closingFloatingWindow) controller.pause("progress_window_closed");
      showMainWindow();
    });
    floatingWindow.on?.("closed", () => { floatingWindow = null; closingFloatingWindow = false; });
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    try {
      const loadResult = devUrl && typeof floatingWindow.loadURL === "function"
        ? floatingWindow.loadURL(`${devUrl}${devUrl.includes("?") ? "&" : "?"}floating=moments`)
        : floatingWindow.loadFile?.(rendererPath, { query: { floating: "moments" } });
      Promise.resolve(loadResult).catch(() => recoverFloatingLoadFailure(floatingWindow));
    } catch { recoverFloatingLoadFailure(floatingWindow); }
    return floatingWindow;
  }

  const controller = createMomentsCampaignController({
    ...options,
    emit: (state) => {
      const window = getMainWindow();
      if (window && !window.isDestroyed()) window.webContents.send("moments-campaign:update", state);
      if (floatingWindow && !floatingWindow.isDestroyed?.()) floatingWindow.webContents.send("moments-campaign:update", state);
    }
  });

  function trustedClick(event, token) {
    const window = getMainWindow();
    const value = String(token || "");
    if (
      !value
      || consumedTokens.has(value)
      || !window
      || window.isDestroyed()
      || event.sender !== window.webContents
      || !window.isFocused()
    ) return false;
    consumedTokens.add(value);
    if (consumedTokens.size > 100) consumedTokens.delete(consumedTokens.values().next().value);
    return true;
  }

  ipcMain.handle("moments-campaign:status", () => controller.status());
  ipcMain.handle("moments-campaign:start", (event, payload = {}) => {
    if (!trustedClick(event, payload.clickToken)) {
      return { ok: false, reason: "trusted_user_click_required", state: controller.status().state };
    }
    const result = controller.start(payload);
    if (result?.ok && result.state?.status === "running") {
      const progressWindow = createFloatingWindow();
      if (progressWindow && !progressWindow.isDestroyed?.()) {
        progressWindow.webContents.send("moments-campaign:update", result.state);
        getMainWindow()?.hide?.();
        progressWindow.showInactive?.() || progressWindow.show?.();
      }
    }
    return result;
  });
  ipcMain.handle("moments-campaign:configure-daily", (_event, payload = {}) => {
    return controller.configureDaily(payload);
  });
  ipcMain.handle("moments-campaign:run-daily-now", (event, payload = {}) => {
    if (!trustedClick(event, payload.clickToken)) {
      return { ok: false, reason: "trusted_user_click_required", state: controller.status().state };
    }
    const result = controller.runDailyNow();
    if (result?.ok && result.state?.status === "running") {
      const progressWindow = createFloatingWindow();
      if (progressWindow && !progressWindow.isDestroyed?.()) {
        progressWindow.webContents.send("moments-campaign:update", result.state);
        getMainWindow()?.hide?.();
        progressWindow.showInactive?.() || progressWindow.show?.();
      }
    }
    return result;
  });
  ipcMain.handle("moments-campaign:pause", () => controller.pause());
  ipcMain.handle("moments-campaign:stop", () => controller.stop());
  ipcMain.handle("moments-campaign:show-main", () => {
    closeFloatingWindow();
    showMainWindow();
    return { ok: true, state: controller.status().state };
  });
  return controller;
}

module.exports = {
  DEFAULT_MAX_POSTS,
  MAX_POSTS_PER_RUN,
  createMomentsCampaignController,
  isGarbledMomentsOcrText,
  isMomentsAdPost,
  isUnusableMetaMomentsComment,
  matchSnsTimelinePost,
  momentsReadingSnapshotMatch,
  publicState,
  registerMomentsCampaignIpc,
  selectFallbackMomentsComment
};
