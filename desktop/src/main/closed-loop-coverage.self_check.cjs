"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { FEATURE_MODULES, reportFeatureOutcome } = require("./feature-outcome.cjs");
const { createFailureCapsules, RELATED_MODULES } = require("./failure-capsule.cjs");
const { createDiagnosticLogger } = require("./diagnostics.cjs");
const { reportEntry } = require("../shared/cloud-report.cjs");
const { familyOf, TASK_KINDS, closure } = require("../../scripts/issues-pull.cjs");

const desktopDir = path.resolve(__dirname, "../..");
const repoDir = path.resolve(desktopDir, "..");

// 1. Every App.tsx page key must be explicitly classified in FeedbackQuickDialog.tsx.
const appTsx = fs.readFileSync(path.join(desktopDir, "src/renderer/App.tsx"), "utf8");
const pageListMatch = appTsx.match(/return \[("overview"[^\]]+)\]/);
assert.ok(pageListMatch, "App.tsx page list must exist");
const appPages = [...pageListMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
assert.ok(appPages.length >= 23, "App.tsx must contain all 23+ pages");

const quickDialog = fs.readFileSync(path.join(desktopDir, "src/renderer/FeedbackQuickDialog.tsx"), "utf8");
const pageModulesBlock = quickDialog.match(/PAGE_MODULES[\s\S]*?\{([\s\S]*?)\};/)?.[1] || "";
const mappedPages = Object.fromEntries(
  [...pageModulesBlock.matchAll(/(?:["']([a-z0-9-]+)["']|([a-z0-9-]+))\s*:\s*["']([a-z0-9_]+)["']/g)]
    .map(m => [m[1] || m[2], m[3]])
);
const generalPagesBlock = quickDialog.match(/GENERAL_PAGES\s*=\s*new Set\(\[([\s\S]*?)\]\)/)?.[1] || "";
const generalPages = new Set([...generalPagesBlock.matchAll(/["']([a-z0-9-]+)["']/g)].map(m => m[1]));

for (const page of appPages) {
  assert.ok(Object.hasOwn(mappedPages, page) || generalPages.has(page),
    `App.tsx page "${page}" is missing from FeedbackQuickDialog.tsx PAGE_MODULES / GENERAL_PAGES`);
}

// 2. All 15 FEATURE_MODULES must be wired to emit success outcomes, sanitized by cloud-report + server, and mapped in issues-pull.
assert.equal(FEATURE_MODULES.length, 15, "FEATURE_MODULES must define all 15 product modules");
const mainSources = fs.readdirSync(path.join(desktopDir, "src/main"))
  .filter(name => name.endsWith(".cjs") && !name.includes("self_check"))
  .map(name => fs.readFileSync(path.join(desktopDir, "src/main", name), "utf8"))
  .join("\n");

const servicePy = fs.readFileSync(path.join(repoDir, "server/maintenance/service.py"), "utf8");
assert.match(servicePy, /"scenario"/, "server/maintenance/service.py must whitelist scenario");
assert.match(servicePy, /"outcome"/, "server/maintenance/service.py must whitelist outcome");
assert.match(servicePy, /"task_kind"/, "server/maintenance/service.py must whitelist task_kind");
assert.match(servicePy, /feature\.outcome/, "server/maintenance/service.py must aggregate feature.outcome");

for (const mod of FEATURE_MODULES) {
  if (!mod.legacySuccess) {
    assert.ok(mainSources.includes(`module: "${mod.id}"`) || mainSources.includes(`module: '${mod.id}'`),
      `Module "${mod.id}" is missing reportFeatureOutcome wiring in desktop/src/main`);
  }
  assert.notEqual(familyOf(mod.id, mod.taskKinds[0]), "其他", `issues-pull familyOf("${mod.id}") must not fall back to 其他`);
  assert.ok(Array.isArray(TASK_KINDS[mod.id]) && TASK_KINDS[mod.id].length > 0, `issues-pull TASK_KINDS missing "${mod.id}"`);
  const closed = closure(
    [{ capsule: { module: mod.id, where: `task:${mod.taskKinds[0]}` }, client: { installId: "pc1", version: "1.4.2" } }],
    [{ installId: "pc1", version: "1.4.3", module: mod.id, taskKind: mod.taskKinds[0], successes: 1 }]
  );
  assert.deepEqual(closed, { fixed: 1, recurring: 0, waiting: 0 }, `closure() must close "${mod.id}" when newer version succeeds`);
}

// 3. reportFeatureOutcome passes cloud-report sanitization with scenario/counts intact and no extra keys.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "closed-loop-"));
const logger = createDiagnosticLogger({ rootDir: root });
const reported = [];
logger.subscribe(entry => reported.push(entry));
assert.equal(reportFeatureOutcome(logger, {
  module: "touch_cleanup", taskKind: "cleanup", status: "succeeded",
  scenario: "cleanup_symbol_confirm", complete: true, done: 5, total: 6
}), true);
assert.equal(reported.length, 1);
const sanitized = reportEntry(reported[0], { installId: "11111111-1111-4111-8111-111111111111" });
assert.equal(sanitized.module, "touch_cleanup");
assert.equal(sanitized.event, "feature.outcome");
assert.deepEqual(sanitized.details, {
  task_kind: "cleanup", outcome: "succeeded", scenario: "cleanup_symbol_confirm", complete: true, done: 5, total: 6
});
for (const status of ["unsupported", undefined, null]) {
  assert.equal(reportFeatureOutcome(logger, { module: "moments", taskKind: "interact", status }), true);
  const entry = reportEntry(reported.at(-1), { installId: "11111111-1111-4111-8111-111111111111" });
  assert.equal(entry.details.outcome, "unknown");
  assert.equal(entry.code, "unknown");
}

// 4. End-to-end linkage check: every mapped feedback page resolves its own module's failure capsule.
const capsules = createFailureCapsules({ rootDir: root, logger, isEnabled: () => false });
for (const [page, mod] of Object.entries(mappedPages)) {
  if (mod === "operations" || mod === "social_accounts") continue;
  const id = capsules.record({ source: "log", module: mod, code: `test_fail_${mod}`, at: Date.now() });
  assert.ok(id, `capsule must record for ${mod}`);
  assert.ok(capsules.related({ module: mod }).includes(id), `feedback from page "${page}" (module "${mod}") must link capsule ${id}`);
}
// Sub-modules under operations and social_accounts also link via RELATED_MODULES.
assert.ok(RELATED_MODULES.operations.includes("geo_publish"));
assert.ok(RELATED_MODULES.social_accounts.includes("social_nurture"));
const geoId = capsules.record({ source: "log", module: "geo_publish", code: "geo_test_fail", at: Date.now() });
assert.ok(capsules.related({ module: "operations" }).includes(geoId), "operations page must link geo_publish capsule");
capsules.stop();
fs.rmSync(root, { recursive: true, force: true });

console.log("closed-loop coverage self-check passed: all 23+ pages mapped, all 15 modules wired and closed-loop verified");
