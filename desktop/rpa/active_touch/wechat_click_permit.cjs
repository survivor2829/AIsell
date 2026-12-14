"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// The parent revokes an unused permit on pause. The worker must atomically
// claim it before the irreversible click. Never infer this from progress IPC.
function createClickPermit(baseDir, signal) {
  // Windows PowerShell's File.Exists silently returns false beyond MAX_PATH.
  // The claim must also fit when a multipart task nests several hashed IDs.
  const resolved = path.resolve(baseDir, crypto.randomUUID() + ".permit");
  const file = resolved.length + ".claimed".length >= 260 ? path.toNamespacedPath(resolved) : resolved;
  fs.writeFileSync(file, "", { flag: "wx" });
  const revoked = new AbortController();
  function revoke() {
    if (revoked.signal.aborted) return true;
    try { fs.unlinkSync(file); } catch { return false; }
    revoked.abort();
    return true;
  }
  if (signal?.aborted) revoke();
  else signal?.addEventListener("abort", revoke, { once: true });
  return {
    file, revoke, signal: revoked.signal,
    close() {
      signal?.removeEventListener("abort", revoke);
      if (revoked.signal.aborted) return;
      try { fs.unlinkSync(file); }
      catch { try { fs.unlinkSync(file + ".claimed"); } catch { /* Already removed. */ } }
    }
  };
}

// Standalone actions without a pause controller do not have a permit.
const CLICK_PERMIT_POWERSHELL = `
function Enter-XiaoxiClick {
  $file = $env:XIAOXI_CLICK_PERMIT
  if (-not $file) { return $true }
  try { [System.IO.File]::Move($file, ($file + ".claimed")); return $true }
  catch { return $false }
}
`;

// Preparing a chat has multiple reversible steps. Check at each input boundary and
// while waiting for rows, without consuming the permit on the first step.
const PREPARATION_PERMIT_POWERSHELL = `
function Assert-XiaoxiPreparationActive([scriptblock]$restore) {
  if ($env:XIAOXI_PREPARATION_PERMIT -and -not [System.IO.File]::Exists($env:XIAOXI_PREPARATION_PERMIT)) {
    if ($restore) { & $restore }
    @{ ok = $false; reason = "workflow_paused" } | ConvertTo-Json -Compress
    exit 0
  }
}
Assert-XiaoxiPreparationActive
`;

module.exports = { createClickPermit, CLICK_PERMIT_POWERSHELL, PREPARATION_PERMIT_POWERSHELL };
