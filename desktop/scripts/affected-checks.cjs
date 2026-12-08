"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { checks, runScheduled } = require("./run-self-checks.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const desktopDir = path.resolve(__dirname, "..");

const CODE_EXTENSIONS = new Set([".cjs", ".js", ".mjs", ".ts", ".tsx"]);
const RESOLVE_EXTENSIONS = ["", ".cjs", ".js", ".mjs", ".ts", ".tsx", ".json"];
const SCAN_DIRS = ["desktop/src", "desktop/rpa", "desktop/scripts"];
const IGNORED_DIRS = new Set(["node_modules", "__pycache__", ".build", ".git", "dist", "release", "sidecars"]);

const CROSS_BOUNDARY_RULES = Object.freeze({
  "server/provider-gateway/prompt-library.json": [
    "desktop/scripts/prompt-library.self_check.cjs",
    "desktop/scripts/prompt-equivalence.self_check.cjs",
    "desktop/src/main/deepseek-api.self_check.cjs"
  ],
  "desktop/src/shared/wechat-failure-policy.cjs": [
    "desktop/scripts/wechat-failure-policy-review.self_check.cjs",
    "desktop/scripts/wechat-failure-policy-review.cjs"
  ],
  "desktop/src/shared/wechat-rule-catalog.json": [
    "desktop/scripts/wechat-failure-policy-review.self_check.cjs",
    "desktop/scripts/wechat-failure-policy-review.cjs"
  ],
  "desktop/product-brand.json": [
    "desktop/scripts/customer-edition.self_check.cjs"
  ],
  "desktop/package.json": [
    "desktop/scripts/internal-release.self_check.cjs",
    "desktop/scripts/customer-edition.self_check.cjs"
  ],
  ".github/workflows/ci.yml": [
    "desktop/scripts/run-self-checks.self_check.cjs",
    "desktop/scripts/internal-release.self_check.cjs"
  ],
  "desktop/scripts/run-self-checks.cjs": [
    "desktop/scripts/run-self-checks.self_check.cjs",
    "desktop/scripts/internal-release.self_check.cjs"
  ],
  "desktop/scripts/self-check-groups.cjs": [
    "desktop/scripts/run-self-checks.self_check.cjs",
    "desktop/scripts/internal-release.self_check.cjs"
  ]
});

function toPosix(filePath) {
  return String(filePath).replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function normalizeRepoPath(inputPath, root = repoRoot) {
  const raw = String(inputPath || "").trim();
  if (!raw) return "";
  if (path.isAbsolute(raw)) return toPosix(path.relative(root, raw));
  const posix = toPosix(raw);
  if (posix.startsWith("desktop/") || posix.startsWith("server/") || posix.startsWith(".github/")) {
    return posix;
  }
  const asDesktopChild = path.join(desktopDir, posix);
  if (fs.existsSync(asDesktopChild)) return toPosix(path.relative(root, asDesktopChild));
  return posix;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (CODE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function resolveRelativeTarget(fromFile, spec, root = repoRoot) {
  if (!spec || (!spec.startsWith("./") && !spec.startsWith("../"))) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = base + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return toPosix(path.relative(root, candidate));
    }
  }
  for (const ext of [".cjs", ".js", ".ts", ".tsx"]) {
    const candidate = path.join(base, `index${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return toPosix(path.relative(root, candidate));
    }
  }
  return null;
}

function resolveDirnameJoinTarget(fromFile, rawArgs, root = repoRoot) {
  const parts = [];
  const tokenRegex = /["']([^"']+)["']/gu;
  let match;
  let lastIndex = 0;
  const cleaned = rawArgs.replace(/\s+/gu, " ").trim();
  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const gap = cleaned.slice(lastIndex, match.index).replace(/[,\s]/gu, "");
    if (gap) return null;
    parts.push(match[1]);
    lastIndex = tokenRegex.lastIndex;
  }
  if (!parts.length || cleaned.slice(lastIndex).replace(/[,\s]/gu, "")) return null;
  const candidate = path.resolve(path.dirname(fromFile), ...parts);
  for (const ext of RESOLVE_EXTENSIONS) {
    const target = candidate + ext;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      return toPosix(path.relative(root, target));
    }
  }
  return null;
}

function extractReferences(filePath, content, root = repoRoot) {
  const refs = new Set();
  const relativePatterns = [
    /\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/gu,
    /\bimport\s*(?:[\w*{}\s,$]+?\s+from\s+)?["'](\.[^"']+)["']/gu,
    /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/gu
  ];
  for (const pattern of relativePatterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(content)) !== null) {
      const resolved = resolveRelativeTarget(filePath, match[1], root);
      if (resolved) refs.add(resolved);
    }
  }
  const dirnamePattern = /\bpath\.(?:join|resolve)\s*\(\s*__dirname\s*,([^)]+)\)/gu;
  let dMatch;
  while ((dMatch = dirnamePattern.exec(content)) !== null) {
    const resolved = resolveDirnameJoinTarget(filePath, dMatch[1], root);
    if (resolved) refs.add(resolved);
  }
  return [...refs];
}

function buildReverseGraph(root = repoRoot) {
  const reverse = new Map();
  const addEdge = (target, dependent) => {
    let set = reverse.get(target);
    if (!set) {
      set = new Set();
      reverse.set(target, set);
    }
    set.add(dependent);
  };
  for (const relDir of SCAN_DIRS) {
    for (const fullPath of walkFiles(path.join(root, relDir))) {
      const dependent = toPosix(path.relative(root, fullPath));
      const content = fs.readFileSync(fullPath, "utf8");
      for (const target of extractReferences(fullPath, content, root)) {
        addEdge(target, dependent);
      }
    }
  }
  return reverse;
}

function changedFilesFromGit(baseRef, root = repoRoot) {
  const runGit = (args) => execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  }).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);

  const files = new Set();
  if (baseRef) {
    for (const file of runGit(["diff", "--name-only", `${baseRef}...HEAD`])) files.add(toPosix(file));
  }
  for (const file of runGit(["diff", "--name-only", "HEAD"])) files.add(toPosix(file));
  for (const file of runGit(["ls-files", "--others", "--exclude-standard"])) files.add(toPosix(file));
  return [...files].sort();
}

function selectAffectedChecks(changedFiles, options = {}) {
  const root = options.root || repoRoot;
  const canonicalChecks = options.checks || checks;
  const reverse = options.reverseGraph || buildReverseGraph(root);

  const canonicalByRepoPath = new Map(
    canonicalChecks.map((check) => [`desktop/${toPosix(check)}`, check])
  );
  const reasons = new Map();
  const queue = [];
  const visited = new Map();

  for (const rawFile of changedFiles) {
    const file = normalizeRepoPath(rawFile, root);
    if (!file) continue;
    if (!visited.has(file)) {
      visited.set(file, [file]);
      queue.push(file);
    }
    const crossTargets = CROSS_BOUNDARY_RULES[file] || [];
    for (const target of crossTargets) {
      if (!visited.has(target)) {
        visited.set(target, [file, target]);
        queue.push(target);
      }
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    const chain = visited.get(current);
    if (canonicalByRepoPath.has(current)) {
      const canonical = canonicalByRepoPath.get(current);
      if (!reasons.has(canonical)) reasons.set(canonical, chain);
    }
    const dependents = reverse.get(current);
    if (!dependents) continue;
    for (const dependent of dependents) {
      if (!visited.has(dependent)) {
        visited.set(dependent, [...chain, dependent]);
        queue.push(dependent);
      }
    }
  }

  const selectedChecks = canonicalChecks.filter((check) => reasons.has(check));
  const orderedReasons = Object.fromEntries(
    selectedChecks.map((check) => [check, reasons.get(check)])
  );
  return {
    changedFiles: changedFiles.map((file) => normalizeRepoPath(file, root)).filter(Boolean),
    selectedChecks,
    reasons: orderedReasons,
    fallbackToAll: false
  };
}

function parseArgs(argv) {
  let base = null;
  let files = null;
  let dryRun = false;
  let json = false;
  let explain = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--explain") explain = true;
    else if (arg === "--base") {
      base = argv[++i];
      if (!base) throw Error("--base requires a git ref");
    } else if (arg === "--files") {
      const value = argv[++i];
      if (value === undefined) throw Error("--files requires a comma-separated list");
      files = value.split(",").map((item) => item.trim()).filter(Boolean);
    } else {
      throw Error(`Unknown option: ${arg}`);
    }
  }
  return { base, files, dryRun, json, explain };
}

async function main(argv = process.argv.slice(2)) {
  const started = performance.now();
  const args = parseArgs(argv);
  const changedFiles = args.files !== null ? args.files : changedFilesFromGit(args.base);
  const plan = selectAffectedChecks(changedFiles);

  if (args.dryRun) {
    const payload = { ...plan, elapsedMs: Math.round(performance.now() - started) };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (!payload.selectedChecks.length) {
      console.log("No affected desktop self-checks for changed files.");
    } else {
      console.log(`Selected ${payload.selectedChecks.length}/${checks.length} checks (${payload.elapsedMs} ms):`);
      for (const check of payload.selectedChecks) {
        const chain = payload.reasons[check].join(" -> ");
        console.log(args.explain ? `  - ${check}  [${chain}]` : `  - ${check}`);
      }
    }
    return payload;
  }

  if (!plan.selectedChecks.length) {
    const elapsedMs = Math.round(performance.now() - started);
    if (args.json) {
      console.log(JSON.stringify({ ...plan, elapsedMs }, null, 2));
    } else {
      console.log(`No affected desktop self-checks for changed files. (${elapsedMs} ms)`);
    }
    return { ...plan, elapsedMs };
  }

  if (!args.json) {
    console.log(`Running ${plan.selectedChecks.length}/${checks.length} affected checks...`);
    if (args.explain) {
      for (const check of plan.selectedChecks) {
        console.log(`  - ${check}  [${plan.reasons[check].join(" -> ")}]`);
      }
    }
  }

  await runScheduled(plan.selectedChecks);
  const elapsedMs = Math.round(performance.now() - started);
  if (args.json) {
    console.log(JSON.stringify({ ...plan, elapsedMs }, null, 2));
  } else {
    console.log(`\naffected self-checks passed (${plan.selectedChecks.length}/${checks.length}, ${elapsedMs} ms)`);
  }
  return { ...plan, elapsedMs };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  buildReverseGraph,
  changedFilesFromGit,
  extractReferences,
  normalizeRepoPath,
  parseArgs,
  selectAffectedChecks,
  main
};
