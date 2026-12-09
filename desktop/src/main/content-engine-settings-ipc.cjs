"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  constants: cryptoConstants,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes
} = require("node:crypto");
const { ARK_CHANNELS, ASR_CHANNELS, registerVolcengineTtsSettings } = require("./volcengine-tts-settings.cjs");
const { CONTENT_ENGINE_CHANNELS, managedProviderStore } = require("./content-engine-schema.cjs");
const { safeText, safePublicText, publicBailianStatus, publicDirectoryLabel } = require("./content-engine-public.cjs");
const { assertKeys, invalid } = require("./content-engine-validators.cjs");

function registerContentEngineSettingsIpc({ handle, controller, options, openDialog, bailianKeyStore }) {
  const bailianKeySessions = new Map();
  handle(CONTENT_ENGINE_CHANNELS.settingsStatus, async () => {
    const [cacheDirectory, cacheLabel, cacheConfigured, cacheLimit] = await Promise.all([
      controller.getSetting("cache_directory", ""),
      controller.getSetting("cache_directory_label", ""),
      controller.getSetting("cache_configured", false),
      controller.getSetting("cache_limit_gb", 100)
    ]);
    const hasStoredDirectory = typeof cacheDirectory?.value === "string"
      && cacheDirectory.value.length > 0;
    return {
      cacheConfigured: cacheConfigured?.value === true || hasStoredDirectory,
      cacheDirectoryLabel: safePublicText(cacheLabel?.value, 120),
      cacheLimitGb: Number.isInteger(cacheLimit?.value)
        ? cacheLimit.value
        : 100
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.chooseCacheDirectory, async () => {
    const selection = await openDialog(
      ["openDirectory", "createDirectory"],
      undefined,
      "选择代理文件和缓存的保存位置"
    );
    if (selection.canceled || selection.filePaths.length === 0) {
      throw Object.assign(new Error("dialog cancelled"), {
        code: "CONTENT_DIALOG_CANCELLED"
      });
    }
    const selectedPath = fs.realpathSync(selection.filePaths[0]);
    if (!path.isAbsolute(selectedPath) || !fs.statSync(selectedPath).isDirectory()) {
      throw Object.assign(new Error("invalid cache directory"), {
        code: "invalid_path"
      });
    }
    const cacheDirectoryLabel = publicDirectoryLabel(selectedPath);
    await controller.setSetting("cache_directory", selectedPath);
    await controller.setSetting("cache_directory_label", cacheDirectoryLabel);
    await controller.setSetting("cache_configured", true);
    const cacheLimit = await controller.getSetting("cache_limit_gb", 100);
    return {
      cancelled: false,
      cacheConfigured: true,
      cacheDirectoryLabel,
      cacheLimitGb: Number.isInteger(cacheLimit?.value) ? cacheLimit.value : 100
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.updateCacheLimit, async (payload) => {
    const limitGb = Number(payload.limitGb);
    if (!Number.isInteger(limitGb) || limitGb < 1 || limitGb > 2_048) {
      throw Object.assign(new Error("invalid cache limit"), {
        code: "invalid_params"
      });
    }
    await controller.setSetting("cache_limit_gb", limitGb);
    return { cacheLimitGb: limitGb };
  });
  registerVolcengineTtsSettings({
    handle,
    store: managedProviderStore(options.volcengineTtsKeyStore, "volcengine_tts", options.providerCapabilityStatus),
    controller,
    assertKeys,
    invalid
  });
  registerVolcengineTtsSettings({
    handle,
    store: managedProviderStore(options.volcengineAsrStore, "volcengine_asr", options.providerCapabilityStatus),
    controller,
    assertKeys,
    invalid,
    modulusLength: 3072,
    channels: ASR_CHANNELS
  });
  registerVolcengineTtsSettings({
    handle,
    store: managedProviderStore(options.volcengineArkKeyStore, "volcengine_ark", options.providerCapabilityStatus),
    controller,
    assertKeys,
    invalid,
    channels: ARK_CHANNELS
  });
  handle(CONTENT_ENGINE_CHANNELS.bailianKeyStatus, async () => {
    if (!bailianKeyStore) invalid("CONTENT_ENGINE_CAPABILITY_UNAVAILABLE");
    return publicBailianStatus(bailianKeyStore.status());
  });
  handle(CONTENT_ENGINE_CHANNELS.bailianKeyEncryption, async () => {
    if (!bailianKeyStore) invalid("CONTENT_ENGINE_CAPABILITY_UNAVAILABLE");
    const now = Date.now();
    for (const [keyId, session] of bailianKeySessions) {
      if (session.expiresAt <= now) bailianKeySessions.delete(keyId);
    }
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" }
    });
    const keyId = randomBytes(16).toString("hex");
    bailianKeySessions.set(keyId, { privateKey, expiresAt: now + 60_000 });
    return { keyId, publicKey };
  });
  handle(CONTENT_ENGINE_CHANNELS.saveBailianKey, async (payload) => {
    assertKeys(payload, new Set(["keyId", "ciphertext", "apiHost"]));
    if (!bailianKeyStore) invalid("CONTENT_ENGINE_CAPABILITY_UNAVAILABLE");
    const keyId = safeText(payload.keyId, 64);
    const ciphertext = safeText(payload.ciphertext, 1_024);
    const apiHost = payload.apiHost == null ? "" : safeText(payload.apiHost, 256);
    const session = bailianKeySessions.get(keyId);
    bailianKeySessions.delete(keyId);
    if (!/^[a-f0-9]{32}$/.test(keyId)
      || !/^[a-z0-9+/]+={0,2}$/i.test(ciphertext)
      || !session
      || session.expiresAt <= Date.now()) {
      invalid("BAILIAN_KEY_ENCRYPTION_INVALID");
    }
    let plaintext;
    try {
      plaintext = privateDecrypt(
        {
          key: session.privateKey,
          padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256"
        },
        Buffer.from(ciphertext, "base64")
      );
      const status = publicBailianStatus(
        bailianKeyStore.write(plaintext.toString("utf8"), { apiHost })
      );
      await controller.restart();
      return status;
    } catch (error) {
      if (error?.code?.startsWith?.("BAILIAN_") || error?.code === "SECURE_STORAGE_UNAVAILABLE") {
        throw error;
      }
      invalid("BAILIAN_KEY_ENCRYPTION_INVALID");
    } finally {
      plaintext?.fill(0);
    }
  });
  handle(CONTENT_ENGINE_CHANNELS.deleteBailianKey, async () => {
    if (!bailianKeyStore) invalid("CONTENT_ENGINE_CAPABILITY_UNAVAILABLE");
    const status = publicBailianStatus(bailianKeyStore.clear());
    await controller.restart();
    return status;
  });
}

module.exports = { registerContentEngineSettingsIpc };
