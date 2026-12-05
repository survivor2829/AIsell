const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { cloudConfig } = require("../src/main/cloud-config.cjs");
const { fileHash } = require("../src/main/cloud-maintenance.cjs");
const { verifyManifest, VERSION } = require("../src/shared/cloud-contract.cjs");
const { matchingReleaseNotes } = require("../src/shared/customer-release-notes.cjs");
const { verifyPublishedRelease } = require("./release-readback.cjs");
const { assertUpgradePaths } = require("./release-upgrade-path.cjs");

function signFullRelease(manifest, signingKey) {
  const sign = value => {
    const payload = JSON.stringify(value);
    return { payload, signature: crypto.sign(null, Buffer.from(payload), signingKey).toString("base64") };
  };
  if (manifest.componentBase?.updateProtocol !== 5) return sign(manifest);
  const { componentBase, ...fields } = manifest;
  const compatible = { ...fields, componentBaseProtocol: 5 };
  return { ...sign(compatible), componentBaseEnvelope: sign({ ...compatible, componentBase }) };
}

async function publish({ installer, manifestFile, notesFile, smoke = false }) {
  const config = cloudConfig({ developmentEdition: true });
  const metadata = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const supplied = notesFile ? fs.readFileSync(notesFile, "utf8").trim() : "";
  const notes = smoke ? supplied || "更新链路隔离验证" : matchingReleaseNotes(metadata.version, supplied);
  if (notes.length > 2000) throw Error("请提供 1～2000 字的具体客户更新说明文件。");
  const appId = smoke ? "com.aihuoke.maintenance.smoke" : config.appId;
  if (metadata.appId !== appId || !VERSION.test(metadata.version) || metadata.artifactType !== "internal-evaluation") throw Error("A matching internal test installer manifest is required");
  if (!smoke) {
    const git = (args) => spawnSync("git", args, { cwd: path.resolve(__dirname, "../.."), encoding: "utf8", windowsHide: true });
    const state = git(["status", "--porcelain", "--untracked-files=all"]);
    const head = git(["rev-parse", "HEAD"]);
    if (state.status !== 0 || head.status !== 0 || state.stdout.trim()) throw Error("Publish from the clean, reviewed release commit");
    if (metadata.installerBuildCommit !== head.stdout.trim()) throw Error("Installer build commit differs from the current release commit");
  }
  require("./handoff-scope.cjs").checkPublication(smoke ? "smoke" : config.channel, metadata.version, metadata.installerBuildCommit);
  const sha256 = await fileHash(installer), size = fs.statSync(installer).size;
  if (metadata.sha256 !== sha256 || metadata.size !== size) throw Error("Installer does not match its version manifest");
  const keyFile = path.join(os.homedir(), ".ssh", "ai-release-signing.pem");
  const sshKey = path.join(os.homedir(), ".ssh", "ai-release-server_ed25519");
  const manifest = {
    schema: 1, appId, channel: smoke ? "smoke" : config.channel,
    platform: "win32", arch: "x64", version: metadata.version,
    sequence: Date.now(), sha256, size, file: `/artifacts/${sha256}.exe`,
    publishedAt: new Date().toISOString(), notes,
    ...(metadata.componentBase ? { componentBase: metadata.componentBase } : {})
  };
  if (!smoke) assertUpgradePaths(manifest, manifest);
  const envelope = signFullRelease(manifest, fs.readFileSync(keyFile));
  verifyManifest(envelope, { ...config, appId, channel: manifest.channel });
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ai-cloud-publish-"));
  const document = path.join(temporary, "latest.json");
  fs.writeFileSync(document, JSON.stringify(envelope));
  const sshDir = path.join(process.env.WINDIR || "C:/Windows", "System32", "OpenSSH");
  const flags = ["-i", sshKey, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
  const host = `ubuntu@${new URL(config.origin).hostname}`;
  function run(command, args) {
    const result = spawnSync(path.join(sshDir, command), args, { stdio: "inherit", windowsHide: true });
    if (result.status !== 0) throw Error(`${command} failed`);
  }
  const remote = `/home/ubuntu/ai-release-${manifest.sequence}`;
  try {
    run("ssh.exe", [...flags, host, require("./release-server-space.cjs").releaseSpaceCommand(size)]);
    run("ssh.exe", [...flags, host, `mkdir -m 755 ${remote}`]);
    run("scp.exe", [...flags, path.resolve(installer), `${host}:${remote}/installer.exe`]);
    run("scp.exe", [...flags, document, `${host}:${remote}/latest.json`]);
    const incoming = `/var/lib/ai-maintenance/incoming-${manifest.sequence}`;
    run("ssh.exe", [...flags, host, `sudo -n install -d -o ai-maintenance -g ai-maintenance -m 700 ${incoming} && sudo -n install -o ai-maintenance -g ai-maintenance -m 600 ${remote}/latest.json ${remote}/installer.exe ${incoming}/ && sudo -n -u ai-maintenance python3 /opt/ai-maintenance/promote.py ${incoming}/latest.json ${incoming}/installer.exe`]);
    const readback = await verifyPublishedRelease({ config: { ...config, appId, channel: manifest.channel }, envelope, schema: 1 });
    // Only our own completed upload staging is disposable. Signed artifacts and
    // history remain in their managed stores; failed uploads retain evidence.
    try { run("ssh.exe", [...flags, host, `sudo -n rm -rf -- ${incoming} ${remote}`]); }
    catch { console.warn("Release verified; upload staging cleanup deferred."); }
    console.log(`Published and readback verified: ${manifest.channel} ${manifest.version}, sequence ${manifest.sequence}, SHA-256 ${sha256}. Previous signed manifests retained on server.`);
    return { published: true, uploadedFileBytes: fs.statSync(installer).size + fs.statSync(document).size, uploadedFiles: 2, readback };
  } finally {
    fs.rmSync(document, { force: true }); fs.rmdirSync(temporary);
  }
}
if (require.main === module) {
  const [installer, manifestFile, notesFile] = process.argv.slice(2).filter((arg) => arg !== "--smoke");
  if (!installer || !manifestFile) throw Error("Usage: node scripts/publish-cloud-release.cjs <installer.exe> <manifest.json> [notes.txt] [--smoke]");
  publish({ installer, manifestFile, notesFile, smoke: process.argv.includes("--smoke") }).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { publish, signFullRelease };
