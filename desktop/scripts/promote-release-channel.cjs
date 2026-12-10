"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { cloudConfig } = require("../src/main/cloud-config.cjs");
const { createTransport } = require("../src/main/cloud-transport.cjs");
const { componentsFor, verifyComponentManifest } = require("../src/shared/component-contract.cjs");
const { componentPreflightCommand } = require("./publish-component-release.cjs");
const { verifyPublishedRelease } = require("./release-readback.cjs");
const { verifyUpgradePaths } = require("./release-upgrade-path.cjs");

function buildPromotedManifest(sourceManifest, {
  targetChannel,
  targetAppId,
  urgency = "normal",
  sequence = Date.now(),
  publishedAt = new Date().toISOString()
} = {}) {
  if (!sourceManifest || sourceManifest.schema !== 2) {
    throw new Error("Only schema v2 component manifests can be promoted across channels");
  }
  if (!targetChannel || !["test", "beta"].includes(targetChannel)) {
    throw new Error(`Unsupported target promotion channel: ${String(targetChannel || "")}`);
  }
  if (!["normal", "critical"].includes(urgency)) {
    throw new Error(`Invalid urgency level: ${String(urgency || "")}`);
  }
  return {
    ...sourceManifest,
    channel: targetChannel === "beta" ? "test" : targetChannel,
    appId: targetAppId || sourceManifest.appId,
    sequence,
    publishedAt,
    urgency
  };
}

function parsePromoteArgs(argv) {
  let fromChannel = "beta";
  let toChannel = "test";
  let urgency = "normal";
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from") fromChannel = argv[++i] || "";
    else if (arg === "--to") toChannel = argv[++i] || "";
    else if (arg === "--critical") urgency = "critical";
    else if (arg === "--dry-run") dryRun = true;
    else throw new Error(`Unknown promote option: ${arg}`);
  }
  if (!fromChannel || !toChannel || fromChannel === toChannel) {
    throw new Error("Usage: npm run release:promote -- [--from beta] [--to test] [--critical] [--dry-run]");
  }
  return { fromChannel, toChannel, urgency, dryRun };
}

async function promoteChannel({ fromChannel = "beta", toChannel = "test", urgency = "normal", dryRun = false } = {}) {
  const sourceConfig = cloudConfig({ developmentEdition: true, channel: fromChannel });
  const targetConfig = cloudConfig({ developmentEdition: true, channel: toChannel });
  if (!sourceConfig.enabled || !targetConfig.enabled) {
    throw new Error("Both source and target channels must be enabled to promote releases");
  }

  const git = (args) => spawnSync("git", args, { cwd: path.resolve(__dirname, "../.."), encoding: "utf8", windowsHide: true });
  const state = git(["status", "--porcelain", "--untracked-files=all"]);
  const head = git(["rev-parse", "HEAD"]);
  if (state.status !== 0 || head.status !== 0 || state.stdout.trim()) {
    throw new Error("Promote from a clean checkout matching the release commit");
  }
  const commit = head.stdout.trim();

  const pkgVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")).version || "1.0.0";
  const transport = createTransport(sourceConfig);
  let sourceEnvelope;
  try {
    sourceEnvelope = await transport.request(`/v2/releases/${fromChannel}/latest`, {
      headers: { "X-Xiaoxi-Update-Protocol": "5", "X-Xiaoxi-Version": pkgVersion, "X-Xiaoxi-Bridge-Update": "1" }
    });
  } finally {
    transport.close();
  }
  if (!sourceEnvelope || sourceEnvelope.empty === true) {
    throw new Error(`No component release is currently published on channel ${fromChannel}`);
  }
  const sourceManifest = verifyComponentManifest(sourceEnvelope, sourceConfig);

  require("./handoff-scope.cjs").checkPublication(toChannel, sourceManifest.version, commit);

  const promoted = buildPromotedManifest(sourceManifest, {
    targetChannel: toChannel,
    targetAppId: targetConfig.appId,
    urgency
  });
  const archives = componentsFor(promoted).map((name) => promoted.components[name]);
  const upgradePaths = await verifyUpgradePaths({ config: targetConfig, target: promoted, verifyArtifact: true });

  const signingKeyPath = path.join(os.homedir(), ".ssh", "ai-release-signing.pem");
  const payload = JSON.stringify(promoted);
  const envelope = {
    payload,
    signature: crypto.sign(null, Buffer.from(payload), fs.readFileSync(signingKeyPath)).toString("base64")
  };
  verifyComponentManifest(envelope, targetConfig);

  if (dryRun) {
    return { promoted: false, dryRun: true, fromChannel, toChannel, version: promoted.version, urgency, sequence: promoted.sequence };
  }

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ai-components-promote-"));
  const document = path.join(temporary, "latest-components.json");
  fs.writeFileSync(document, JSON.stringify(envelope));
  const sshDir = path.join(process.env.WINDIR || "C:/Windows", "System32", "OpenSSH");
  const flags = ["-i", path.join(os.homedir(), ".ssh", "ai-release-server_ed25519"), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
  const host = `ubuntu@${new URL(targetConfig.origin).hostname}`;
  const run = (command, args) => {
    const result = spawnSync(path.join(sshDir, command), args, { encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr || result.stdout || ""}`);
    return result;
  };

  const remote = `/home/ubuntu/ai-components-${promoted.sequence}`;
  const incoming = `/var/lib/ai-maintenance/components-incoming-${promoted.sequence}`;
  try {
    const plan = JSON.parse(run("ssh.exe", [...flags, host, componentPreflightCommand(archives, remote)]).stdout);
    if (!Array.isArray(plan.missing) || plan.missing.length > 0) {
      throw new Error(`Cannot zero-upload promote: missing ${plan.missing?.length || "unknown"} archive(s) on server`);
    }
    run("scp.exe", [...flags, document, `${host}:${remote}/`]);
    await verifyUpgradePaths({
      config: targetConfig,
      target: promoted,
      expectedPayload: upgradePaths.payload,
      expectedComponentBasePayload: upgradePaths.componentBasePayload,
      verifyArtifact: false
    });
    run("ssh.exe", [
      ...flags,
      host,
      `sudo -n install -d -o ai-maintenance -g ai-maintenance -m 700 ${incoming} && sudo -n install -o ai-maintenance -g ai-maintenance -m 600 ${remote}/latest-components.json ${incoming}/ && sudo -n -u ai-maintenance python3 /opt/ai-maintenance/promote_components.py ${incoming}/latest-components.json ${incoming} ${toChannel}`
    ]);
    const readback = await verifyPublishedRelease({ config: targetConfig, envelope, schema: 2 });
    try { run("ssh.exe", [...flags, host, `sudo -n rm -rf -- ${incoming} ${remote}`]); }
    catch { console.warn("Promotion verified; staging cleanup deferred."); }
    return {
      promoted: true,
      fromChannel,
      toChannel,
      version: promoted.version,
      urgency,
      uploadedFileBytes: fs.statSync(document).size,
      readback
    };
  } finally {
    fs.rmSync(document, { force: true });
    fs.rmdirSync(temporary);
  }
}

if (require.main === module) {
  promoteChannel(parsePromoteArgs(process.argv.slice(2)))
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { buildPromotedManifest, parsePromoteArgs, promoteChannel };
