const { spawnSync } = require("node:child_process");
const catalog = require("../src/shared/wechat-rule-catalog.json");
const { workflowPolicies } = require("../src/shared/wechat-failure-policy.cjs");

const knownReasons = new Set([...catalog.map((row) => row.reason), ...Object.keys(workflowPolicies)]);
const patterns = [
  /\b(?:blocked_reason|reasonCode|reason)\s*[:=]\s*["']([a-z][a-z0-9_]{1,79})["']/g,
  /\b(?:failure|blocked)\s*\(\s*["']([a-z][a-z0-9_]{1,79})["']/g,
  /\b(?:response|result)\s*\(\s*["'][^"']*["']\s*,\s*["']([a-z][a-z0-9_]{1,79})["']/g,
  /\bsafeReason\s*\(\s*[^,\n]+,\s*["']([a-z][a-z0-9_]{1,79})["']/g,
  /\battention\s*\([^;\n]*,\s*["']([a-z][a-z0-9_]{1,79})["']\s*\)/g,
  /Write-XiaoxiFailure\s+["'][a-z0-9.-]+["']\s+["']([a-z][a-z0-9_]{1,79})["']/g
];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// These literals are not WeChat failure policies: lifecycle states, a successful
// scheduler event, the fail-closed sentinel, update-maintenance states, and a dropped folder the
// content library could not read (content-engine-ipc.cjs, not WeChat).
const nonFailureReasonLiterals = new Set(["failed", "finite_tasks_drained", "idle", "invalid_unclassified_reason",
  "startup_or_data_confirmation_missing", "parent_still_running", "retention_result_missing", "component_retention_deferred", "folder_unreadable"]);

function literalsOn(lines) {
  const found = new Set();
  for (const line of lines) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of line.matchAll(pattern)) found.add(match[1]);
    }
  }
  return found;
}

function unclassifiedAddedReasons(diff) {
  const lines = String(diff).split(/\r?\n/u);
  const added = literalsOn(lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")));
  // A literal the same diff also removes is moved code, not a new reason (2026-11-13: splitting
  // auto-reply-ipc.cjs moved an answer's reason code into a new file). Only new literals are reviewed.
  const removed = literalsOn(lines.filter((line) => line.startsWith("-") && !line.startsWith("---")));
  return [...added].filter((reason) => !removed.has(reason) && !knownReasons.has(reason) && !nonFailureReasonLiterals.has(reason)).sort();
}

function gitDiff(base, options = {}) {
  const paths = ["desktop/rpa/active_touch", "desktop/src/main", "desktop/src/shared", ":(exclude)**/*.self_check.cjs"];
  const cwd = options.cwd || require("node:path").resolve(__dirname, "../..");
  const run = (args) => {
    // A pull request against an older base can legitimately produce more than
    // Node's 1 MiB spawnSync default. Keep the policy gate intact for that full
    // diff instead of failing before the added reason codes can be inspected.
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    if (result.status !== 0) {
      throw new Error(result.stderr || result.error?.message || `git ${args.join(" ")} exited with status ${result.status}`);
    }
    return result.stdout;
  };
  if (base) return run(["diff", base, "--", ...paths]);
  // Locally, review everything this branch adds over main: committed, staged,
  // unstaged and new files git does not track yet. "git diff HEAD" alone missed
  // a reason in a new, untracked file (2026-10-29) that CI then rejected.
  const mainBase = ["origin/main", "main"].map(ref => {
    try { return run(["merge-base", "HEAD", ref]).trim(); } catch { return ""; }
  }).find(Boolean);
  if (mainBase) {
    const untracked = run(["ls-files", "--others", "--exclude-standard", "--", ...paths]).split(/\r?\n/u).filter(Boolean);
    const added = untracked.map(file => {
      try { return require("node:fs").readFileSync(require("node:path").join(cwd, file), "utf8").split(/\r?\n/u).map(line => `+${line}`).join("\n"); }
      catch { return ""; }
    });
    return [run(["diff", mainBase, "--", ...paths]), ...added].join("\n");
  }
  const staged = run(["diff", "--cached", "--", ...paths]);
  if (staged.trim()) return staged;
  const working = run(["diff", "HEAD", "--", ...paths]);
  return working.trim() ? working : run(["diff", "HEAD^", "HEAD", "--", ...paths]);
}

if (require.main === module) {
  const baseIndex = process.argv.indexOf("--base");
  const eventBase = String(process.env.XIAOXI_FAILURE_POLICY_BASE || "");
  const base = baseIndex >= 0
    ? process.argv[baseIndex + 1]
    : (/^0{40}$/u.test(eventBase) ? EMPTY_TREE : (/^[a-f0-9]{40}$/iu.test(eventBase) ? eventBase : ""));
  const missing = unclassifiedAddedReasons(gitDiff(base));
  if (missing.length) {
    console.error(`Unclassified added WeChat failure reasons:\n${missing.join("\n")}`);
    process.exitCode = 1;
  } else console.log("WeChat failure policy review passed: every added literal reason is classified");
}

module.exports = { gitDiff, unclassifiedAddedReasons };
