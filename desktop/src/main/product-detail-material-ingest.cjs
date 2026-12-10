"use strict";

const fs = require("node:fs");
const path = require("node:path");

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

function normalizeCollectionName(productTitle) {
  const cleaned = String(productTitle || "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : "产品详情图";
}

let ingestQueue = Promise.resolve();

/**
 * Import exported product-detail images into the content-engine library and
 * upsert a collection named by the product title so they are immediately
 * organized for video/material reuse. Never throws.
 *
 * Calls are serialized through an in-process promise queue so rapid concurrent
 * downloads for the same product never overlap listAssetCollections() ->
 * saveAssetCollection(), preventing duplicate collections or lost asset_ids.
 */
function ingestProductDetailImagesToLibrary(options = {}) {
  const runTask = () => runIngestProductDetailImagesToLibrary(options);
  const queued = ingestQueue.then(runTask, runTask);
  ingestQueue = queued.then(() => {}, () => {});
  return queued;
}

async function runIngestProductDetailImagesToLibrary({
  controller,
  productTitle,
  filePaths,
  logger,
  existsSync = fs.existsSync,
} = {}) {
  try {
    const validPaths = Array.isArray(filePaths)
      ? [...new Set(filePaths.map((p) => String(p || "").trim()).filter((p) => {
          if (!p) return false;
          const ext = path.extname(p).toLowerCase();
          return IMAGE_EXTENSIONS.has(ext) && existsSync(p);
        }))]
      : [];

    if (
      !validPaths.length
      || !controller
      || typeof controller.importFiles !== "function"
      || typeof controller.listAssetCollections !== "function"
      || typeof controller.saveAssetCollection !== "function"
    ) {
      return { ok: false, skipped: true, stage: "no_images_or_controller" };
    }

    let engineStatus = typeof controller.status === "function" ? controller.status() : { state: "ready" };
    if (engineStatus?.state !== "ready" && typeof controller.start === "function") {
      engineStatus = await controller.start();
    }
    if (engineStatus && engineStatus.state !== "ready") {
      return { ok: false, skipped: true, stage: "engine_not_ready" };
    }

    const imported = await controller.importFiles(validPaths);
    const newAssetIds = [...new Set(
      (Array.isArray(imported?.items) ? imported.items : [])
        .map((item) => item?.asset_id || item?.assetId)
        .filter((id) => typeof id === "string" && id.trim())
    )];

    if (!newAssetIds.length) {
      return { ok: false, skipped: true, stage: "no_imported_assets" };
    }

    const collectionName = normalizeCollectionName(productTitle);
    const listResult = await controller.listAssetCollections();
    const collections = Array.isArray(listResult?.collections) ? listResult.collections : [];
    const existing = collections.find((c) => c && c.name === collectionName);
    const mergedAssetIds = [
      ...new Set([
        ...(Array.isArray(existing?.asset_ids) ? existing.asset_ids : []),
        ...newAssetIds,
      ]),
    ];

    const saved = await controller.saveAssetCollection({
      ...(existing?.collection_id ? { collection_id: existing.collection_id } : {}),
      name: collectionName,
      description: existing?.description || `产品详情图自动归档：${collectionName}`,
      asset_ids: mergedAssetIds,
    });

    try {
      logger?.event?.("product_detail_material_ingest", "ingested", {
        count: newAssetIds.length,
        totalInCollection: mergedAssetIds.length,
      });
    } catch { /* Diagnostics must never break ingest. */ }

    return {
      ok: true,
      collectionId: saved?.collection_id || existing?.collection_id || "",
      collectionName,
      addedCount: newAssetIds.length,
      totalInCollection: mergedAssetIds.length,
    };
  } catch (error) {
    try {
      logger?.event?.(
        "product_detail_material_ingest",
        "ingest_failed",
        { error: String(error?.message || error).slice(0, 180) },
        { level: "warn" }
      );
    } catch { /* Swallow telemetry error */ }
    return { ok: false, error: String(error?.message || error) };
  }
}

module.exports = {
  IMAGE_EXTENSIONS,
  normalizeCollectionName,
  ingestProductDetailImagesToLibrary,
};
