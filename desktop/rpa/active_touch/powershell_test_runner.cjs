"use strict";
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { spawnSync: nativeSpawnSync } = require("node:child_process");
const { createPowerShellHost } = require("./powershell_host.cjs");

let sharedTestHost = null;
let compiledTypeFingerprints = new Map();
let exitHookRegistered = false;

function stopPowerShellTestHost() {
  const host = sharedTestHost;
  sharedTestHost = null;
  compiledTypeFingerprints = new Map();
  if (host) host.stop();
}

const ADD_TYPE_BLOCK_RE = /(?:^|[;\r\n])[ \t]*(Add-Type\b(?:[^\r\n'"@]|@(?!"))*?(?:@"\r?\n([\s\S]*?)\r?\n"@|'([^']*)'|"([^"]*)"))/gmu;
const TYPE_DECL_RE = /\b(?:public|internal|private)?\s*(?:static\s+)?(?:class|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gu;

function extractDeclaredTypeFingerprints(source) {
  if (!/\bAdd-Type\b/iu.test(source)) return [];
  const entries = [];
  ADD_TYPE_BLOCK_RE.lastIndex = 0;
  let blockMatch;
  while ((blockMatch = ADD_TYPE_BLOCK_RE.exec(source)) !== null) {
    const body = blockMatch[2] || blockMatch[3] || blockMatch[4] || "";
    TYPE_DECL_RE.lastIndex = 0;
    let typeMatch;
    while ((typeMatch = TYPE_DECL_RE.exec(body)) !== null) {
      const hash = createHash("sha256").update(body).digest("hex");
      entries.push([typeMatch[1], hash]);
    }
  }
  return entries;
}

function elideAlreadyCompiledAddTypes(source) {
  if (!/\bAdd-Type\b/iu.test(source) || compiledTypeFingerprints.size === 0) return source;
  ADD_TYPE_BLOCK_RE.lastIndex = 0;
  return source.replace(ADD_TYPE_BLOCK_RE, (full, stmt, hereBody, singleBody, doubleBody) => {
    const body = hereBody || singleBody || doubleBody || "";
    if (!body) return full;
    TYPE_DECL_RE.lastIndex = 0;
    const names = [];
    let typeMatch;
    while ((typeMatch = TYPE_DECL_RE.exec(body)) !== null) {
      names.push(typeMatch[1]);
    }
    if (!names.length) return full;
    const hash = createHash("sha256").update(body).digest("hex");
    const allCompiled = names.every(name => compiledTypeFingerprints.get(name) === hash);
    if (!allCompiled) return full;
    return full.replace(stmt, "# warm-host: Add-Type already compiled");
  });
}

function hasTypeConflict(declaredTypes) {
  for (const [name, hash] of declaredTypes) {
    const existing = compiledTypeFingerprints.get(name);
    if (existing && existing !== hash) return true;
  }
  return false;
}

function recordDeclaredTypes(declaredTypes) {
  for (const [name, hash] of declaredTypes) {
    if (!compiledTypeFingerprints.has(name)) compiledTypeFingerprints.set(name, hash);
  }
}

function getTestHost() {
  if (process.env.XIAOXI_POWERSHELL_HOST === "0" || process.platform !== "win32") return null;
  if (!sharedTestHost) {
    sharedTestHost = createPowerShellHost();
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", stopPowerShellTestHost);
    }
  }
  return sharedTestHost;
}

function parseFixtureOutput(result) {
  const rawLines = String(result.stdout || "").split(/\r?\n/u);
  const keptLines = [];
  let fixtureError = "";
  let exitCode = 0;

  for (const line of rawLines) {
    if (line.startsWith("__XIAOXI_FIXTURE_ERROR__:")) {
      const encoded = line.slice("__XIAOXI_FIXTURE_ERROR__:".length);
      fixtureError = Buffer.from(encoded, "base64").toString("utf8");
      continue;
    }
    if (line.startsWith("__XIAOXI_FIXTURE_EXIT__:")) {
      const parsed = Number(line.slice("__XIAOXI_FIXTURE_EXIT__:".length));
      exitCode = Number.isInteger(parsed) && parsed !== 0 ? parsed : 1;
      continue;
    }
    keptLines.push(line);
  }

  const stderrParts = [];
  if (result.stderr) stderrParts.push(String(result.stderr).trim());
  if (fixtureError) stderrParts.push(fixtureError.trim());
  const stderr = stderrParts.filter(Boolean).join("\n");
  const status = (exitCode || fixtureError) ? (exitCode || 1) : 0;

  return {
    status,
    stdout: keptLines.join("\n"),
    stderr
  };
}

function coldPowerShellFallback(program, options = {}) {
  const b64 = Buffer.from(String(program), "utf8").toString("base64");
  const command = "$ProgressPreference = 'SilentlyContinue'; Import-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management -ErrorAction SilentlyContinue; $PSModuleAutoLoadingPreference = 'None'; $OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); Invoke-Expression $source";
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", command];
  const res = nativeSpawnSync("powershell.exe", args, {
    input: b64,
    encoding: "utf8",
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: options.timeoutMs || 120_000
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout || ""),
    stderr: String(res.stderr || res.error?.message || "")
  };
}

async function runPowerShellFixture(program, options = {}) {
  const timeoutMs = options.timeoutMs || 120_000;
  const env = options.env || {};
  const source = String(program);
  // Scripts with explicit non-zero `exit N` cannot return exit status N via runspace Invoke();
  // preserve exact process exit code semantics on the cold path for those rare cases.
  if (/\bexit\s+[1-9]\d*/u.test(source)) {
    return coldPowerShellFallback(source, options);
  }
  const declaredTypes = extractDeclaredTypeFingerprints(source);
  if (hasTypeConflict(declaredTypes)) {
    return coldPowerShellFallback(source, options);
  }
  const host = getTestHost();
  if (!host) return coldPowerShellFallback(source, options);

  const preparedSource = elideAlreadyCompiledAddTypes(source);
  const res = await host.run(`$ProgressPreference = 'SilentlyContinue'\nImport-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management -ErrorAction SilentlyContinue\n$PSModuleAutoLoadingPreference = 'None'\n${preparedSource}`, env, timeoutMs);
  if (res.timedOut) {
    compiledTypeFingerprints = new Map();
    return { status: 1, stdout: "", stderr: `PowerShell fixture timed out after ${timeoutMs} ms` };
  }
  if (res.hostUnavailable) {
    if (res.cause === "powershell_host_error") {
      return { status: 1, stdout: "", stderr: "PowerShell fixture threw a terminating error" };
    }
    compiledTypeFingerprints = new Map();
    return coldPowerShellFallback(source, options);
  }
  recordDeclaredTypes(declaredTypes);
  return parseFixtureOutput(res);
}

async function runPowerShellJsonFixture(program, options = {}) {
  const res = await runPowerShellFixture(program, options);
  if (res.status !== 0) {
    throw new Error(res.stderr || res.stdout || "PowerShell fixture failed");
  }
  const lines = String(res.stdout || "").trim().split(/\r?\n/u).filter(Boolean);
  const candidate = lines.at(-1) || "";
  return JSON.parse(candidate);
}

async function parsePowerShellSyntax(source, options = {}) {
  const sourceB64 = Buffer.from(String(source), "utf8").toString("base64");
  const program = [
    `$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${sourceB64}'))`,
    "$tokens = $null",
    "$errors = $null",
    "[void][System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count -gt 0) {",
    "  $msg = ($errors | ForEach-Object { $_.ToString() }) -join \"`n\"",
    "  Write-Output ('__XIAOXI_FIXTURE_ERROR__:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$msg)))",
    "}"
  ].join("\n");
  return runPowerShellFixture(program, options);
}

async function runPowerShellSpawnShim(command, args, options = {}) {
  const isPowerShell = /^(?:powershell|pwsh)(?:\.exe)?$/iu.test(String(command));
  if (!isPowerShell || !Array.isArray(args)) {
    return nativeSpawnSync(command, args, options);
  }

  const timeoutMs = options.timeout || 120_000;
  const encodedIdx = args.indexOf("-EncodedCommand");
  if (encodedIdx >= 0) {
    const program = Buffer.from(String(args[encodedIdx + 1] || ""), "base64").toString("utf16le");
    return runPowerShellFixture(program, { env: options.env, timeoutMs });
  }

  const fileIdx = args.indexOf("-File");
  if (fileIdx >= 0 && fileIdx === args.length - 2 && typeof args[fileIdx + 1] === "string") {
    const program = fs.readFileSync(args[fileIdx + 1], "utf8").replace(/^\uFEFF/u, "");
    return runPowerShellFixture(program, { env: options.env, timeoutMs });
  }

  const cmdIdx = args.indexOf("-Command");
  if (cmdIdx >= 0 && typeof options.input === "string") {
    const cmdText = String(args[cmdIdx + 1] || "");
    if (cmdText.includes("Language.Parser]::ParseInput")) {
      const rawSource = cmdText.includes("FromBase64String([Console]::In.ReadToEnd())")
        ? Buffer.from(options.input, "base64").toString("utf8")
        : options.input;
      return parsePowerShellSyntax(rawSource, { env: options.env, timeoutMs });
    }
    if (cmdText.includes("FromBase64String([Console]::In.ReadToEnd())") && cmdText.includes("Invoke-Expression")) {
      const program = Buffer.from(options.input, "base64").toString("utf8");
      return runPowerShellFixture(program, { env: options.env, timeoutMs });
    }
    if (cmdText.includes("Add-Type -TypeDefinition ([Console]::In.ReadToEnd())")) {
      const hasHereStringEnd = /^"@/mu.test(options.input);
      const program = hasHereStringEnd
        ? `Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(options.input, "utf8").toString("base64")}'))) -ErrorAction Stop`
        : `Add-Type -TypeDefinition @"\n${options.input}\n"@ -ErrorAction Stop`;
      return runPowerShellFixture(program, { env: options.env, timeoutMs });
    }
  }

  return nativeSpawnSync(command, args, options);
}

module.exports = {
  parsePowerShellSyntax,
  runPowerShellFixture,
  runPowerShellJsonFixture,
  runPowerShellSpawnShim,
  stopPowerShellTestHost
};
