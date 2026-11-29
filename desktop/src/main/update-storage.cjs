// ASARs are physical files here; budgets count copied bytes, not source disk allocation.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { isRenderScratch, isDisposable, videoOnDisk } = require("./render-scratch.cjs");
const PHASES = { prepare: "校验更新文件", helper: "准备更新助手", launch: "启动更新助手", ready: "等待更新助手就绪",
  waiting: "等待程序退出", verifying: "校验更新文件", backup: "备份业务数据", installing: "安装更新", starting: "启动新版本", complete: "保存更新完成记录" };
const normalize = file => {
  const value = path.toNamespacedPath(path.resolve(file));
  return process.platform === "win32" ? value.toLowerCase() : value;
};
const isRegenerableProfileFile = relative => {
  const name = relative.replaceAll("\\", "/").toLowerCase();
  // InstanceLock holds this one-byte OS lock while the worker is alive. It
  // contains no business state and must not be read after the new worker starts.
  return ["devtoolsactiveport", "lockfile", "sharedstorage", "sharedstorage-wal", "sharedstorage-shm",
    "network/network persistent state", "network/transportsecurity", "content-engine/content-engine.lock", "product-detail/.runtime-links", "content-engine/.runtime-links",
    // Hash cache of the packaged video runtime (main.cjs); every new runtime rewrites it. Treating it as business data
    // left a 1.3.48 → 1.3.49 rollback set unconfirmed forever, pinning ~25 GB of backups and old generations.
    "content-engine/remotion-runtime-verification.json"].includes(name)
    // Short junctions into program resources (runtime-link.cjs), remade on the next start; never business data.
    || name.startsWith("product-detail/.runtime-links/") || name.startsWith("content-engine/.runtime-links/")
    || isRenderScratch(name);
};
function backupFilter(userData) {
  const root = normalize(userData);
  return file => {
    const relative = path.relative(root, normalize(file)).replaceAll("\\", "/").toLowerCase();
    // Only named, regenerable Electron caches. Never match arbitrary nested
    // folders called Cache: customer assets and production outputs are data.
    if (isRenderScratch(relative)) return !isDisposable(relative, videoOnDisk(userData));
    return !isRegenerableProfileFile(relative) && !["data/cloud-maintenance", "data/tutorials", "update-helper-profile", "cache", "code cache", "gpucache",
      "dawncache", "dawngraphitecache", "dawnwebgpucache", "shadercache", "grshadercache",
      "crashpad", "crash reports"].some(dir => relative === dir || relative.startsWith(dir + "/"));
  };
}
async function copyProfile(source, destination, filter = backupFilter(source)) {
  const links = [];
  // Node cp recreates a Windows junction as a privileged directory symlink.
  // Copy regular data first, then preserve directory links without traversing
  // customer-owned external materials or requiring Developer Mode.
  await fs.promises.cp(source, destination, { recursive: true, force: false, filter: async (file, target) => {
    if (!filter(file)) return false;
    if (!(await fs.promises.lstat(file)).isSymbolicLink()) return true;
    links.push({ file, target }); return false;
  } });
  for (const { file, target } of links) {
    const link = path.resolve(path.dirname(file), await fs.promises.readlink(file));
    let type;
    if (process.platform === "win32") {
      try { if ((await fs.promises.stat(file)).isDirectory()) type = "junction"; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await fs.promises.symlink(link, target, type);
  }
}
const fileIdentity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
async function metadataInventory(root, filter = () => true, relative = "") {
  const result = [];
  for (const name of (await fs.promises.readdir(path.join(root, relative))).sort()) {
    const rel = path.join(relative, name), file = path.join(root, rel);
    if (!filter(file)) continue;
    const stat = await fs.promises.lstat(file, { bigint: true });
    if (stat.isSymbolicLink()) {
      const link = path.resolve(path.dirname(file), await fs.promises.readlink(file)).replace(/[\\/]+$/, "");
      let linkType;
      if (process.platform === "win32") {
        try { if ((await fs.promises.stat(file)).isDirectory()) linkType = "junction"; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      result.push({ path: rel, link, ...(linkType ? { linkType } : {}), identity: fileIdentity(stat) });
    } else if (stat.isDirectory()) result.push(...await metadataInventory(root, filter, rel));
    else if (stat.isFile()) result.push({ path: rel, size: Number(stat.size), identity: fileIdentity(stat) });
    else throw Error("update_copy_file_type_invalid");
  }
  return result;
}
async function copySnapshot(source, destination, before, filter = () => true, { allowLinks = true, linkImmutable = false } = {}) {
  before ||= await metadataInventory(source, filter);
  if (JSON.stringify(before) !== JSON.stringify(await metadataInventory(source, filter))) throw Error("update_backup_source_changed");
  await fs.promises.mkdir(destination, { recursive: true });
  const files = [];
  for (const entry of before) {
    const from = path.join(source, entry.path), target = path.join(destination, entry.path);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (entry.link) {
      if (!allowLinks) throw Error("update_program_link_unsupported");
      await fs.promises.symlink(entry.link, target, entry.linkType);
      files.push({ path: entry.path, link: entry.link }); continue;
    }
    if (linkImmutable && !/\.(?:exe|dll|node)$/i.test(entry.path)) {
      try { await fs.promises.link(from, target); continue; }
      catch (error) { if (!["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error; }
    }
    const handle = await fs.promises.open(from, "r"), hash = createHash("sha256");
    try {
      if (fileIdentity(await handle.stat({ bigint: true })) !== entry.identity) throw Error("update_backup_source_changed");
      await pipeline(fs.createReadStream(from, { fd: handle.fd, autoClose: false }), new Transform({
        transform(chunk, _encoding, next) { hash.update(chunk); next(null, chunk); }
      }), fs.createWriteStream(target, { flags: "wx" }));
      if (fileIdentity(await handle.stat({ bigint: true })) !== entry.identity
          || fileIdentity(await fs.promises.lstat(from, { bigint: true })) !== entry.identity) throw Error("update_backup_source_changed");
    } finally { await handle.close(); }
    const stat = await fs.promises.lstat(target);
    if (stat.size !== entry.size) throw Error("update_backup_verification_failed");
    files.push({ path: entry.path, size: entry.size, sha256: hash.digest("hex") });
  }
  // Immutable helper hardlinks change link counts/ctime on source files. They
  // are not business snapshots and are checked structurally by their caller.
  if (!linkImmutable && JSON.stringify(before) !== JSON.stringify(await metadataInventory(source, filter))) throw Error("update_backup_source_changed");
  const metadata = await metadataInventory(destination);
  return { files, verification: { schema: 1, files, metadata }, sourceMetadata: before };
}
async function verifySnapshot(root, files, verification, { ignored = [] } = {}) {
  if (verification?.schema !== 1 || JSON.stringify(files) !== JSON.stringify(verification.files)) return false;
  const filter = file => !ignored.includes(path.relative(root, file));
  try { return JSON.stringify(verification.metadata) === JSON.stringify(await metadataInventory(root, filter)); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function copyBytes(file, filter = () => true) {
  if (!filter(file)) return 0;
  const info = await fs.promises.lstat(file);
  // Match cp's non-dereferencing behavior. Never recurse into junctions or deduplicate hardlinks.
  if (info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.size;
  let bytes = 0;
  for (const name of await fs.promises.readdir(file)) bytes += await copyBytes(path.join(file, name), filter);
  return bytes;
}
async function existingDirectory(file) {
  let directory = path.resolve(file);
  while (true) {
    try { return await fs.promises.realpath(directory); }
    catch (error) {
      if (error.code !== "ENOENT" || path.dirname(directory) === directory) throw error;
      directory = path.dirname(directory);
    }
  }
}
async function checkCopySpace(parts) {
  const volumes = new Map();
  for (const part of parts) {
    const directory = await existingDirectory(part.path);
    const [info, disk] = await Promise.all([fs.promises.stat(directory), fs.promises.statfs(directory)]);
    const availableBytes = Number(disk.bavail) * Number(disk.bsize);
    const volume = volumes.get(info.dev) || { path: directory, requiredBytes: 0, availableBytes };
    volume.availableBytes = Math.min(volume.availableBytes, availableBytes);
    volume.requiredBytes += part.bytes;
    volumes.set(info.dev, volume);
  }
  for (const volume of volumes.values()) {
    // Leave room for receipts and files created between the inventory and the actual copy.
    volume.requiredBytes += Math.max(64 * 1024 ** 2, Math.ceil(volume.requiredBytes * 0.05));
    if (volume.availableBytes < volume.requiredBytes) throw Object.assign(Error("update_disk_space_insufficient"), {
      code: "update_disk_space_insufficient", ...volume
    });
  }
  return [...volumes.values()];
}
async function createOwnedDirectory(parent, name) {
  if (!/^[a-zA-Z0-9-]+$/.test(name)) throw Error("update_copy_path_invalid");
  await fs.promises.mkdir(parent, { recursive: true });
  const realParent = await fs.promises.realpath(parent), directory = path.join(realParent, name);
  // Exclusive mkdir is ownership: an existing backup or helper is never ours to remove.
  try { await fs.promises.mkdir(directory); }
  catch (error) { if (error.code === "EEXIST") error.code = "ERR_FS_CP_EEXIST"; throw error; }
  const info = await fs.promises.lstat(directory, { bigint: true });
  return { parent: realParent, directory, identity: { dev: String(info.dev), ino: String(info.ino) } };
}
async function removeOwnedDirectory(owned) {
  const directory = path.resolve(owned.directory), parent = path.resolve(owned.parent);
  if (parent === path.parse(parent).root || path.dirname(directory) !== parent
      || normalize(await fs.promises.realpath(parent)) !== normalize(parent)) throw Error("update_copy_path_invalid");
  const matches = info => info.isDirectory() && !info.isSymbolicLink()
    && String(info.dev) === owned.identity?.dev && String(info.ino) === owned.identity?.ino;
  // A stable quarantine name survives a crash or a sharing violation after
  // rename. Retrying the original ownership receipt finds the exact same inode.
  const token = createHash("sha256").update(JSON.stringify([normalize(directory), owned.identity])).digest("hex");
  const discarded = path.join(parent, ".discard-" + token);
  let quarantined = false;
  try {
    if (!matches(await fs.promises.lstat(discarded, { bigint: true }))) throw Error("update_copy_path_invalid");
    quarantined = true;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!quarantined) {
    if (!matches(await fs.promises.lstat(directory, { bigint: true }))
        || normalize(await fs.promises.realpath(directory)) !== normalize(directory)) throw Error("update_copy_path_invalid");
    try { await fs.promises.rename(directory, discarded); }
    catch (error) { error.ownedRetirement = { parent, directory, identity: owned.identity }; throw error; }
  }
  if (!matches(await fs.promises.lstat(discarded, { bigint: true }))
      || normalize(await fs.promises.realpath(parent)) !== normalize(parent)
      || normalize(await fs.promises.realpath(discarded)) !== normalize(discarded)) throw Error("update_copy_path_invalid");
  try { await fs.promises.rm(discarded, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) { error.ownedRetirement = { parent, directory: discarded, identity: owned.identity }; throw error; }
}
function updateFailure(error, phase) {
  const rawCode = String(error?.code || error?.message || "update_failed");
  const code = /^[a-zA-Z][a-zA-Z0-9_]{0,95}$/.test(rawCode) ? rawCode : "update_failed";
  const failure = { phase: Object.hasOwn(PHASES, phase) ? phase : "prepare", code,
    message: String(error?.message || code).slice(0, 2000) };
  for (const key of ["path", "syscall"]) if (typeof error?.[key] === "string") failure[key] = error[key].slice(0, 2000);
  // Kept in the local status file only; the field report carries just our own file:line frames.
  if (typeof error?.stack === "string") failure.stack = error.stack.slice(0, 4000);
  for (const key of ["requiredBytes", "availableBytes"]) if (Number.isFinite(error?.[key])) failure[key] = error[key];
  if (/^[a-zA-Z][a-zA-Z0-9_]{0,95}$/.test(error?.cleanupCode || "")) failure.cleanupCode = error.cleanupCode;
  // Which processes kept the update waiting: executable names and kinds only.
  if (Array.isArray(error?.processes)) failure.processes = error.processes.slice(0, 12)
    .map(row => ({ name: String(row?.name || "x").slice(0, 60), kind: ["own", "external", "unknown"].includes(row?.kind) ? row.kind : "unknown" }));
  return failure;
}
function formatUpdateFailure(failure) {
  const stage = PHASES[failure.phase] || "准备更新";
  let detail;
  if (failure.code === "update_disk_space_insufficient") {
    const gib = value => (value / 1024 ** 3).toFixed(2);
    detail = `更新助手和数据备份空间不足：预计需要 ${gib(failure.requiredBytes)} GB，可用 ${gib(failure.availableBytes)} GB。尚未开始安装，请勿反复重试。`;
  } else if (failure.code === "ENOSPC") {
    detail = "系统报告写入空间不足（ENOSPC）。请保留出错位置与阶段，暂停重试，不要卸载或删除业务数据。";
  } else if (["EACCES", "EPERM", "EBUSY"].includes(failure.code)) {
    detail = `更新文件无法访问或正被占用（${failure.code}），请检查目录权限及相关程序占用，不要卸载或删除业务数据。`;
  } else if (failure.code === "update_helper_not_ready") {
    detail = "更新助手未能按时就绪，当前程序保持打开，尚未开始安装。";
  } else if (["cloud_signature_invalid", "cloud_download_invalid", "update_version_mismatch"].includes(failure.code)) {
    detail = `更新文件校验失败（${failure.code}），已阻止安装，请重新检查更新。`;
  } else {
    detail = `更新未完成（${failure.code}）。请保留错误详情，不要卸载或删除业务数据。`;
    if (failure.code === "update_failed") detail += `\n${failure.message}`;
  }
  return `${stage}失败。${detail}${failure.path ? `\n位置：${failure.path}` : ""}${failure.cleanupCode ? `\n本次临时副本未能回收（${failure.cleanupCode}）。` : ""}`;
}
module.exports = { backupFilter, isRegenerableProfileFile, copyProfile, copyBytes, checkCopySpace, createOwnedDirectory, removeOwnedDirectory, updateFailure, formatUpdateFailure,
  metadataInventory, copySnapshot, verifySnapshot };
