const fs = require("node:fs"), path = require("node:path");

// Each platform account runs Chrome in its own profile; Chrome fills it with caches it rebuilds on
// its own (about 170 of a profile's 200 MB, 2026-11-30). Site data (Cookies, Local Storage, IndexedDB,
// Service Worker) is never touched. Runs only from startup maintenance: on closing a login window the app
// at once starts another Chrome on the same profile to read the sign-in. A running Chrome holds its
// "lockfile" open, so it cannot be removed and the profile is skipped; one left by a crash goes.
const CACHES = [
  "Default/Cache", "Default/Code Cache", "Default/GPUCache", "Default/DawnGraphiteCache", "Default/DawnWebGPUCache",
  "GrShaderCache", "GraphiteDawnCache", "ShaderCache", "optimization_guide_model_store", "BrowserMetrics",
  "component_crx_cache", "extensions_crx_cache", "Safe Browsing", "CertificateRevocation", "Crashpad"
];

async function sizeOf(target) {
  let total = 0;
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    let stat;
    try { stat = await fs.promises.lstat(current); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    if (!stat.isDirectory()) { total += stat.size; continue; }
    try { for (const name of await fs.promises.readdir(current)) stack.push(path.join(current, name)); } catch { /* Gone. */ }
  }
  return total;
}

async function trimProfile(profileDir) {
  try { await fs.promises.rm(path.join(profileDir, "lockfile"), { force: true }); } catch { return 0; }
  let freed = 0;
  for (const relative of CACHES) {
    const target = path.join(profileDir, relative);
    const bytes = await sizeOf(target);
    if (!bytes) continue;
    try { await fs.promises.rm(target, { recursive: true, force: true }); freed += bytes; }
    catch { freed += Math.max(0, bytes - await sizeOf(target)); }
  }
  return freed;
}

async function trimProfiles(roots) {
  let freed = 0;
  for (const root of roots) {
    let names = [];
    try { names = await fs.promises.readdir(root); } catch { continue; }
    for (const name of names) {
      const directory = path.join(root, name);
      try { if (!(await fs.promises.lstat(directory)).isDirectory()) continue; } catch { continue; }
      freed += await trimProfile(directory);
    }
  }
  return freed;
}

const profileRoots = profile => [path.join(profile, "data", "geo_workbench", "accounts", "profiles"), path.join(profile, "data", "social_accounts", "profiles")];

module.exports = { trimProfile, trimProfiles, profileRoots, CACHES };
