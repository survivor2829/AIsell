"use strict";

const { CONTENT_ENGINE_CHANNELS, REVIEW_STATUSES, REVIEW_DECISIONS, PUBLISH_STATUSES, EXPORT_PLATFORMS } = require("./content-engine-schema.cjs");
const { safeText, safePublicText, camelizePublic, publicMixProject, publicMixCandidate, publicQueueItem, publicExportPackage, resolvedAbsoluteDirectory } = require("./content-engine-public.cjs");
const { assertKeys, invalid, validateId, validateLimit, validateText, validateSlots, validateConstraints, validateSeed } = require("./content-engine-validators.cjs");

function registerContentEngineMixIpc({ handle, controller, shell }) {
  handle(CONTENT_ENGINE_CHANNELS.createMixProject, async (payload) => {
    assertKeys(payload, new Set(["name", "slots", "constraints"]));
    return publicMixProject(await controller.createMixProject(
      validateText(payload.name, 200, "invalid_name"),
      validateSlots(payload.slots),
      validateConstraints(payload.constraints)
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.updateMixProject, async (payload) => {
    assertKeys(payload, new Set(["projectId", "name", "slots", "constraints"]));
    const changes = {};
    if (payload.name !== undefined) {
      changes.name = validateText(payload.name, 200, "invalid_name");
    }
    if (payload.slots !== undefined) changes.slots = validateSlots(payload.slots);
    if (payload.constraints !== undefined) {
      changes.constraints = validateConstraints(payload.constraints);
    }
    if (Object.keys(changes).length === 0) invalid("invalid_params");
    return publicMixProject(await controller.updateMixProject(
      validateId(payload.projectId, "mix_project"),
      changes
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.getMixProject, async (payload) => {
    assertKeys(payload, new Set(["projectId"]));
    return publicMixProject(await controller.getMixProject(
      validateId(payload.projectId, "mix_project")
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.listMixProjects, async (payload) => {
    assertKeys(payload, new Set(["limit"]));
    const result = await controller.listMixProjects(validateLimit(payload.limit, 500));
    return { items: (result?.items || []).map(publicMixProject) };
  });
  handle(CONTENT_ENGINE_CHANNELS.calculateMixCombinations, async (payload) => {
    assertKeys(payload, new Set(["projectId"]));
    const result = await controller.calculateMixCombinations(
      validateId(payload.projectId, "mix_project")
    );
    return camelizePublic({
      project_id: result?.project_id,
      raw_cartesian_count: result?.raw_cartesian_count,
      combination_count: result?.combination_count,
      count_is_exact: result?.count_is_exact,
      count_status: result?.count_status,
      constraints_applied: result?.constraints_applied
    });
  });
  handle(CONTENT_ENGINE_CHANNELS.generateMixCandidates, async (payload) => {
    assertKeys(payload, new Set(["projectId", "limit", "seed"]));
    const result = await controller.generateMixCandidates(
      validateId(payload.projectId, "mix_project"),
      { limit: validateLimit(payload.limit, 20), seed: validateSeed(payload.seed) }
    );
    return {
      projectId: safeText(result?.project_id, 80),
      seed: safePublicText(result?.seed, 200),
      items: (result?.items || []).map(publicMixCandidate),
      assetUsageCounts: camelizePublic(result?.asset_usage_counts || {}),
      generationStats: camelizePublic(result?.generation_stats || {})
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.listMixCandidates, async (payload) => {
    assertKeys(payload, new Set(["projectId", "reviewStatus", "limit"]));
    const reviewStatus = payload.reviewStatus === undefined
      ? undefined
      : String(payload.reviewStatus);
    if (reviewStatus && !REVIEW_STATUSES.has(reviewStatus)) invalid("invalid_review_status");
    const result = await controller.listMixCandidates({
      projectId: payload.projectId === undefined
        ? undefined
        : validateId(payload.projectId, "mix_project"),
      reviewStatus,
      limit: validateLimit(payload.limit, 500)
    });
    return { items: (result?.items || []).map(publicMixCandidate) };
  });
  handle(CONTENT_ENGINE_CHANNELS.reviewMixCandidate, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "reviewStatus", "reviewNote"]));
    const reviewStatus = String(payload.reviewStatus || "");
    if (!REVIEW_DECISIONS.has(reviewStatus)) invalid("invalid_review_status");
    const reviewNote = validateText(
      payload.reviewNote,
      500,
      "invalid_review_note",
      true
    );
    return publicMixCandidate(await controller.reviewMixCandidate(
      validateId(payload.candidateId, "mix_candidate"),
      reviewStatus,
      reviewNote
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.listPublishQueue, async (payload) => {
    assertKeys(payload, new Set(["status", "limit"]));
    const status = payload.status === undefined ? undefined : String(payload.status);
    if (status && !PUBLISH_STATUSES.has(status)) invalid("invalid_publish_status");
    const result = await controller.listPublishQueue({
      status,
      limit: validateLimit(payload.limit, 500)
    });
    return { items: (result?.items || []).map(publicQueueItem) };
  });
  handle(CONTENT_ENGINE_CHANNELS.updatePublishQueueItem, async (payload) => {
    assertKeys(payload, new Set(["queueItemId", "status", "errorMessage"]));
    const status = String(payload.status || "");
    if (!PUBLISH_STATUSES.has(status)) invalid("invalid_publish_status");
    const errorMessage = validateText(
      payload.errorMessage,
      500,
      "invalid_error_message",
      true
    );
    return publicQueueItem(await controller.updatePublishQueueItem(
      validateId(payload.queueItemId, "publish_queue"),
      status,
      errorMessage
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.renderMixCandidate, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "platforms", "title", "description"]));
    const platforms = payload.platforms === undefined
      ? undefined
      : Array.isArray(payload.platforms)
        ? [...new Set(payload.platforms.map((item) => String(item || "")))]
        : invalid("invalid_platforms");
    if (platforms && (!platforms.length || platforms.some((item) => !EXPORT_PLATFORMS.has(item)))) {
      invalid("invalid_platforms");
    }
    return publicExportPackage(await controller.renderMixCandidate(
      validateId(payload.candidateId, "mix_candidate"),
      {
        platforms,
        title: payload.title == null ? undefined : validateText(payload.title, 200, "invalid_title", true),
        description: payload.description == null ? undefined : validateText(payload.description, 2_000, "invalid_description", true)
      }
    ));
  });
  handle(CONTENT_ENGINE_CHANNELS.listExportPackages, async (payload) => {
    assertKeys(payload, new Set(["candidateId", "limit"]));
    const result = await controller.listExportPackages({
      candidateId: payload.candidateId == null
        ? undefined
        : validateId(payload.candidateId, "mix_candidate"),
      limit: validateLimit(payload.limit, 500)
    });
    return { items: (result?.items || []).map(publicExportPackage) };
  });
  for (const [channel, operation] of [
    [CONTENT_ENGINE_CHANNELS.openExportPackage, "open"],
    [CONTENT_ENGINE_CHANNELS.revealExportPackage, "reveal"]
  ]) {
    handle(channel, async (payload) => {
      assertKeys(payload, new Set(["packageId"]));
      const packageId = validateId(payload.packageId, "export_package");
      const resolved = await controller.resolveExportPackagePath(packageId);
      if (resolved?.package_id !== packageId) invalid("CONTENT_ENGINE_RESPONSE_INVALID");
      const trustedDirectory = resolvedAbsoluteDirectory(resolved);
      if (operation === "open") {
        const shellError = await shell.openPath(trustedDirectory);
        if (shellError) invalid("CONTENT_ENGINE_OPEN_FAILED");
      } else {
        shell.showItemInFolder(trustedDirectory);
      }
      return { packageId };
    });
  }
}

module.exports = { registerContentEngineMixIpc };
