const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const crypto = require("node:crypto");
const { RETRYABLE_REPLACE_ERRORS, writeJsonAtomic } = require("./atomic-file.cjs");

async function renameWithRetry(source, destination, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 12));
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs || 50));
  const maxDelayMs = Math.max(retryDelayMs, Number(options.maxDelayMs || 500));
  const rename = options.rename || fs.promises.rename.bind(fs.promises);
  const wait = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rename(source, destination);
      return { attempts: attempt };
    } catch (error) {
      const code = String(error?.code || "");
      if (!RETRYABLE_REPLACE_ERRORS.has(code) || attempt === attempts) throw error;
      options.onRetry?.({ attempt, code, destination });
      const delay = Math.min(maxDelayMs, retryDelayMs * attempt);
      if (delay > 0) await wait(delay);
    }
  }
}

async function downloadProof(file, expected) {
  const stat = await fs.promises.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || Number(stat.size) !== expected.size) throw Error("cloud_download_invalid");
  return { schema: 1, sha256: expected.sha256, size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1e6, identity: [stat.dev, stat.ino, stat.mtimeNs].map(String).join(":"), verifiedAt: new Date().toISOString() };
}

// A transport proof is produced only after its streaming SHA-256 succeeds.
// A missing or changed local receipt costs one fresh read, never trust by name.
async function verifyDownload(file, expected, { proof } = {}) {
  const current = await downloadProof(file, expected);
  const matches = record => record?.schema === 1 && record.sha256 === current.sha256
    && record.size === current.size && record.mtimeMs === current.mtimeMs && record.identity === current.identity
    && Number.isFinite(Date.parse(record.verifiedAt || ""));
  let saved;
  try { saved = JSON.parse(await fs.promises.readFile(file + ".verified.json", "utf8")); } catch { /* First verification. */ }
  const verified = matches(proof) ? proof : matches(saved) ? saved : null;
  if (!verified) {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== expected.sha256 || !matches(await downloadProof(file, expected))) throw Error("cloud_download_invalid");
  }
  const receipt = { ...current, verifiedAt: verified?.verifiedAt || new Date().toISOString() };
  if (!matches(saved)) writeJsonAtomic(file + ".verified.json", receipt, { attempts: 12, retryDelayMs: 40 });
  return receipt;
}

module.exports = { downloadProof, renameWithRetry, verifyDownload };
