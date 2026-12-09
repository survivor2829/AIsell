"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { selectAffectedChecks } = require("./affected-checks.cjs");
const { checks } = require("./self-check-groups.cjs");

function main() {
  const desktopDir = path.resolve(__dirname, "..");

  const touchPlan = selectAffectedChecks(["desktop/src/main/touch-workflow.cjs"]);
  assert.ok(touchPlan.selectedChecks.includes("src/main/wechat-workflow.self_check.cjs"),
    "touch-workflow changes must select wechat-workflow.self_check.cjs");
  assert.ok(touchPlan.selectedChecks.includes("src/main/touch-message-sequence.self_check.cjs"),
    "touch-workflow changes must select touch-message-sequence.self_check.cjs");
  assert.ok(touchPlan.selectedChecks.length > 0 && touchPlan.selectedChecks.length < checks.length / 2,
    `expected focused check subset for touch-workflow, got ${touchPlan.selectedChecks.length}/${checks.length}`);

  const promptPlan = selectAffectedChecks(["server/provider-gateway/prompt-library.json"]);
  assert.ok(promptPlan.selectedChecks.includes("scripts/prompt-library.self_check.cjs"));
  assert.ok(promptPlan.selectedChecks.includes("src/main/deepseek-api.self_check.cjs"));

  const ciPlan = selectAffectedChecks([".github/workflows/ci.yml"]);
  assert.ok(ciPlan.selectedChecks.includes("scripts/run-self-checks.self_check.cjs"));
  assert.ok(ciPlan.selectedChecks.includes("scripts/internal-release.self_check.cjs"));

  const docPlan = selectAffectedChecks(["README.md"]);
  assert.deepEqual(docPlan.selectedChecks, []);

  const rawJson = execFileSync(
    process.execPath,
    [path.join(__dirname, "affected-checks.cjs"), "--files", "desktop/src/main/touch-workflow.cjs", "--dry-run", "--json"],
    { cwd: desktopDir, encoding: "utf8", windowsHide: true }
  );
  const parsed = JSON.parse(rawJson);
  assert.equal(Array.isArray(parsed.selectedChecks), true);
  assert.ok(parsed.selectedChecks.includes("src/main/wechat-workflow.self_check.cjs"));
  assert.ok(Array.isArray(parsed.reasons["src/main/wechat-workflow.self_check.cjs"]));
  assert.ok(parsed.reasons["src/main/wechat-workflow.self_check.cjs"].length >= 2);
  assert.equal(typeof parsed.elapsedMs, "number");

  console.log(`affected-checks self-check passed (${parsed.selectedChecks.length}/${checks.length} selected in ${parsed.elapsedMs} ms)`);
}

main();
