"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { cloudConfig, resolveReleaseChannel, gatewayChannelFor } = require("./cloud-config.cjs");
const { verifyManifest } = require("../shared/cloud-contract.cjs");
const { COMPONENTS, verifyComponentManifest } = require("../shared/component-contract.cjs");
const { buildPromotedManifest, parsePromoteArgs } = require("../../scripts/promote-release-channel.cjs");
const { assertUpgradePaths } = require("../../scripts/release-upgrade-path.cjs");

function sign(payloadObj, privateKey) {
  const payload = JSON.stringify(payloadObj);
  return {
    payload,
    signature: crypto.sign(null, Buffer.from(payload), privateKey).toString("base64")
  };
}

function main() {
  const keys = crypto.generateKeyPairSync("ed25519");
  const digest = "a".repeat(64);
  const testConfig = { appId: "com.aihuoke.desktop.test", channel: "test", signingPublicKey: keys.publicKey };
  const betaConfig = { appId: "com.aihuoke.desktop.test", channel: "beta", signingPublicKey: keys.publicKey };

  // 1. urgency contract validation for schema 1 & schema 2 manifests
  const baseFull = {
    schema: 1,
    appId: testConfig.appId,
    channel: "test",
    platform: "win32",
    arch: "x64",
    version: "1.4.16",
    sequence: 100,
    sha256: digest,
    size: 1024,
    file: `/artifacts/${digest}.exe`,
    notes: "测试更新说明十二个字"
  };
  assert.equal(verifyManifest(sign({ ...baseFull, urgency: "normal" }, keys.privateKey), testConfig).urgency, "normal");
  assert.equal(verifyManifest(sign({ ...baseFull, urgency: "critical" }, keys.privateKey), testConfig).urgency, "critical");
  assert.throws(() => verifyManifest(sign({ ...baseFull, urgency: "urgent" }, keys.privateKey), testConfig), /cloud_manifest_invalid/);

  const baseComp = {
    schema: 2,
    appId: betaConfig.appId,
    channel: "test",
    platform: "win32",
    arch: "x64",
    version: "1.4.16",
    updateProtocol: 5,
    base: { version: "1.2.48", fingerprint: digest },
    minBaseVersion: "1.2.48",
    dataSchema: 2,
    sequence: 101,
    notes: "内测验证版本更新说明内容",
    components: Object.fromEntries(COMPONENTS.map((name) => [name, {
      name,
      sha256: digest,
      treeSha256: digest,
      file: `/components/${digest}.zip`,
      size: 1024,
      expandedSize: 2048,
      fileCount: 3
    }]))
  };
  const signedBetaComp = sign({ ...baseComp, urgency: "normal" }, keys.privateKey);
  assert.equal(verifyComponentManifest(signedBetaComp, betaConfig).urgency, "normal");
  assert.equal(
    require("../shared/launcher-contract.cjs").verifyComponentManifest(signedBetaComp, testConfig).version,
    "1.4.16",
    "beta OTA manifest must remain bootable by frozen 1.2.48 bootstrap launcher-trust.json (channel=test)"
  );
  assert.throws(
    () => verifyComponentManifest(sign({ ...baseComp, channel: "beta" }, keys.privateKey), betaConfig),
    /component_manifest_invalid/,
    "reject channel=beta in component manifest so frozen 1.2.48 bootstrap never rolls back"
  );
  assert.equal(verifyComponentManifest(sign({ ...baseComp, urgency: "critical" }, keys.privateKey), betaConfig).urgency, "critical");
  assert.throws(() => verifyComponentManifest(sign({ ...baseComp, urgency: "soon" }, keys.privateKey), betaConfig), /component_manifest_invalid/);

  // 2. beta channel config & resolveReleaseChannel priority/validation
  const realBetaCfg = cloudConfig({ developmentEdition: true, channel: "beta" });
  assert.equal(realBetaCfg.enabled, true);
  assert.equal(realBetaCfg.channel, "beta");
  assert.equal(realBetaCfg.appId, "com.aihuoke.desktop.test");
  assert.equal(gatewayChannelFor("beta"), "test");
  assert.equal(gatewayChannelFor("test"), "test");
  assert.equal(gatewayChannelFor("production"), "production");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-ring-"));
  try {
    assert.equal(resolveReleaseChannel({ developmentEdition: false, userData: tempDir, env: { XIAOXI_RELEASE_CHANNEL: "beta" } }), "production");
    assert.equal(resolveReleaseChannel({ developmentEdition: true, userData: tempDir, env: {} }), "test");
    fs.writeFileSync(path.join(tempDir, "release-channel.json"), JSON.stringify({ channel: "beta" }));
    assert.equal(resolveReleaseChannel({ developmentEdition: true, userData: tempDir, env: {} }), "beta");
    assert.equal(resolveReleaseChannel({ developmentEdition: true, userData: tempDir, env: { XIAOXI_RELEASE_CHANNEL: "test" } }), "test", "env overrides userData file");
    fs.writeFileSync(path.join(tempDir, "release-channel.json"), JSON.stringify({ channel: "invalid" }));
    assert.equal(resolveReleaseChannel({ developmentEdition: true, userData: tempDir, env: {} }), "test");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  // 3. Zero-upload promotion preserves component archives identically while switching channel & urgency
  const promoted = buildPromotedManifest(baseComp, {
    targetChannel: "test",
    targetAppId: testConfig.appId,
    urgency: "critical",
    sequence: 200,
    publishedAt: "2026-12-09T10:00:00.000Z"
  });
  assert.equal(promoted.channel, "test");
  assert.equal(promoted.urgency, "critical");
  assert.deepEqual(promoted.components, baseComp.components, "promotion reuses identical component archives without re-upload");
  assert.equal(verifyComponentManifest(sign(promoted, keys.privateKey), testConfig).version, "1.4.16");
  assert.equal(buildPromotedManifest(baseComp, { targetChannel: "beta", targetAppId: betaConfig.appId, sequence: 201 }).channel, "test");

  // 4. beta target validates cleanly against test channel full installer bridge
  const testFullBridge = {
    ...baseFull,
    version: "1.3.52",
    componentBase: { version: "1.2.48", fingerprint: digest, dataSchema: 2, updateProtocol: 5 }
  };
  assert.equal(assertUpgradePaths(baseComp, testFullBridge).length, 3);

  assert.deepEqual(parsePromoteArgs(["--critical"]), { fromChannel: "beta", toChannel: "test", urgency: "critical", dryRun: false });
  assert.deepEqual(parsePromoteArgs(["--from", "beta", "--to", "test", "--dry-run"]), { fromChannel: "beta", toChannel: "test", urgency: "normal", dryRun: true });

  console.log("release ring and urgency self-check passed");
}

main();
