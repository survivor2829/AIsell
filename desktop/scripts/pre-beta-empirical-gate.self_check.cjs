"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  GATE_BUDGET_MS,
  DPI_MATRIX,
  FEED_HEIGHTS,
  runPreBetaEmpiricalGate,
  assertPreBetaEmpiricalGate
} = require("./pre-beta-empirical-gate.cjs");
const { verify, assertVerified, keep } = require("./issues-verify.cjs");

const desktopDir = path.resolve(__dirname, "..");

function makePassingFixture(outDir) {
  const capDir = path.join(outDir, "capsules", "fixture-pass");
  fs.mkdirSync(capDir, { recursive: true });
  fs.writeFileSync(path.join(capDir, "capsule.json"), JSON.stringify({ capsule: { id: "fixture-pass" } }));
  keep(capDir, outDir, { results: [{ step: "moments.scroll", now: { delta: -360 } }] });
  return path.join(outDir, "fixtures", "fixture-pass");
}

function copyTempDesktop(tmpRoot) {
  const tempDesktop = path.join(tmpRoot, "desktop");
  const filterNonSelfCheck = (src) => !src.endsWith(".self_check.cjs");
  for (const dir of ["rpa", "src/main", "src/shared"]) {
    fs.cpSync(path.join(desktopDir, dir), path.join(tempDesktop, dir), { recursive: true, filter: filterNonSelfCheck });
  }
  for (const rel of [
    "package.json",
    "component-layout.json",
    "src/main/moments-campaign-ipc.cjs",
    "src/main/bootstrap.cjs",
    "src/main/cloud-release-config.json",
    "src/main/social-page-probe.cjs",
    "src/main/auto-reply-telemetry.cjs",
    "src/main/geo-workbench.cjs",
    "src/main/atomic-file.cjs",
    "scripts/wechat-failure-policy-review.cjs",
    "scripts/pre-beta-empirical-gate.cjs",
    "scripts/issues-verify.cjs",
    "scripts/issues-pull.cjs",
    "scripts/issues-replay.cjs",
    "scripts/issues-show.cjs",
    "scripts/issues-wechat-search-photo.cjs",
    "scripts/issues-wechat-history.cjs",
    "src/shared/wechat-rule-catalog.json",
    "src/shared/wechat-failure-policy.cjs"
  ]) {
    const src = path.join(desktopDir, rel);
    const dst = path.join(tempDesktop, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return tempDesktop;
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-pre-beta-gate-"));
  try {
    const issuesOut = path.join(tmp, "field-reports");
    makePassingFixture(issuesOut);

    // 1. Passing issues-verify + assertVerified + gate under <5000ms budget
    const passReplay = () => ({ results: [{ step: "moments.scroll", now: { delta: -360 } }] });
    const verifiedPass = verify(issuesOut, { run: passReplay });
    assert.equal(verifiedPass.ok, true);
    assert.equal(verifiedPass.total, 1);
    assert.equal(verifiedPass.failed.length, 0);
    assert.equal(assertVerified(issuesOut, { run: passReplay }).ok, true);

    const gatePass = assertPreBetaEmpiricalGate({
      desktopDir,
      issuesOut,
      verifyIssues: passReplay
    });
    assert.equal(gatePass.ok, true);
    assert.equal(gatePass.withinBudget, true);
    assert.ok(gatePass.elapsedMs < GATE_BUDGET_MS, `expected < ${GATE_BUDGET_MS} ms, got ${gatePass.elapsedMs} ms`);
    assert.deepEqual(gatePass.checks.dpiMatrix.dpis, [...DPI_MATRIX]);
    assert.deepEqual(gatePass.checks.dpiMatrix.heights, [...FEED_HEIGHTS]);
    assert.ok(gatePass.checks.dpiMatrix.cases >= 120);
    assert.equal(gatePass.checks.launcherIntegrity.componentBaseVersion, "1.2.48");
    assert.equal(gatePass.checks.wechatFailurePolicy.unclassifiedCount, 0);
    assert.equal(gatePass.checks.goldenReplays.ok, true);
    assert.ok(gatePass.checks.goldenReplays.total >= 12);
    assert.equal(gatePass.checks.goldenReplays.failed, 0);
    assert.equal(gatePass.checks.fieldReplays.total, 1);
    assert.equal(gatePass.checks.fieldReplays.failed, 0);

    // 2. Failing field replay fixture fails closed in issues-verify and gate
    const driftReplay = () => ({ results: [{ step: "moments.scroll", now: { delta: -480 } }] });
    const verifiedFail = verify(issuesOut, { run: driftReplay });
    assert.equal(verifiedFail.ok, false);
    assert.equal(verifiedFail.failed.length, 1);
    assert.throws(
      () => assertVerified(issuesOut, { run: driftReplay }),
      /Field replay verification failed \(1\/1\): fixture-pass/
    );

    const gateFailReplay = runPreBetaEmpiricalGate({
      desktopDir,
      issuesOut,
      verifyIssues: driftReplay
    });
    assert.equal(gateFailReplay.ok, false);
    assert.equal(gateFailReplay.checks.fieldReplays.ok, false);
    assert.throws(
      () => assertPreBetaEmpiricalGate({ desktopDir, issuesOut, verifyIssues: driftReplay }),
      /Pre-beta empirical gate blocked.*fieldReplays/
    );

    // 3. issues-verify.cjs CLI fails closed (exitCode=1, updated message) when a real fixture cannot replay
    const brokenOut = path.join(tmp, "broken-cli-reports");
    const brokenFixDir = path.join(brokenOut, "fixtures", "broken-cli");
    fs.mkdirSync(brokenFixDir, { recursive: true });
    fs.writeFileSync(path.join(brokenFixDir, "capsule.json"), JSON.stringify({ capsule: { id: "broken-cli", module: "moments", code: "x" } }));
    fs.writeFileSync(path.join(brokenFixDir, "expected.json"), JSON.stringify({
      keptAt: "2026-12-10T00:00:00.000Z",
      steps: [{ step: "moments.menu_scan", now: { menus: [] } }]
    }));
    const cliFail = spawnSync(
      process.execPath,
      [path.join(__dirname, "issues-verify.cjs"), "--out", brokenOut],
      { cwd: desktopDir, encoding: "utf8", windowsHide: true }
    );
    assert.equal(cliFail.status, 1, "issues-verify CLI must exit non-zero on failed replay");
    assert.match(cliFail.stdout, /（已拦截发版，请先修复或更新现场回放预期）/u);
    assert.doesNotMatch(cliFail.stdout, /（不拦截发版）/u);

    // 4. Unclassified WeChat failure reason fails closed
    assert.throws(
      () => assertPreBetaEmpiricalGate({
        desktopDir,
        issuesOut,
        verifyIssues: passReplay,
        policyReview: () => ["unregistered_test_reason"]
      }),
      /wechatFailurePolicy: Unclassified added WeChat failure reasons: unregistered_test_reason/
    );

    // 5. Frozen 1.2.48 launcher tampering fails closed in isolated temp desktopDir
    const tempDesktop = copyTempDesktop(tmp);
    const passWithTempDesktop = assertPreBetaEmpiricalGate({
      desktopDir: tempDesktop,
      issuesOut,
      verifyIssues: passReplay,
      policyReview: () => []
    });
    assert.equal(passWithTempDesktop.ok, true);

    const pkgFile = path.join(tempDesktop, "package.json");
    const origPkg = fs.readFileSync(pkgFile, "utf8");
    const badPkg = JSON.parse(origPkg);
    badPkg.componentBaseVersion = "1.2.49";
    fs.writeFileSync(pkgFile, JSON.stringify(badPkg));
    assert.throws(
      () => assertPreBetaEmpiricalGate({ desktopDir: tempDesktop, issuesOut, verifyIssues: passReplay, policyReview: () => [] }),
      /Frozen componentBaseVersion must stay 1\.2\.48/
    );
    fs.writeFileSync(pkgFile, origPkg);

    // 6. DPI 120 baseline regression fails closed in isolated temp desktopDir
    const navFile = path.join(tempDesktop, "rpa/active_touch/moments_navigation.dev.cjs");
    const origNav = fs.readFileSync(navFile, "utf8");
    fs.writeFileSync(navFile, origNav.replace("GetDpiForWindow", "LegacyDpi120") + "\n// / 120.0\n");
    assert.throws(
      () => assertPreBetaEmpiricalGate({ desktopDir: tempDesktop, issuesOut, verifyIssues: passReplay, policyReview: () => [] }),
      /dpiMatrix:/
    );
    fs.writeFileSync(navFile, origNav);

    // 6b. Golden replay invariant tampering fails closed in isolated temp desktopDir
    const telemetryFile = path.join(tempDesktop, "src/main/auto-reply-telemetry.cjs");
    const origTelemetry = fs.readFileSync(telemetryFile, "utf8");
    fs.writeFileSync(telemetryFile, origTelemetry.replace('"workflow_takeover",', ""));
    assert.throws(
      () => assertPreBetaEmpiricalGate({ desktopDir: tempDesktop, issuesOut, verifyIssues: passReplay, policyReview: () => [] }),
      /goldenReplays:/
    );
    fs.writeFileSync(telemetryFile, origTelemetry);

    // 7. Shallow 1-commit git repo (fetch-depth: 1 without main/origin/main/HEAD^) passes when clean, fails when dirty with unclassified reason
    const shallowGit = (args) => {
      const res = spawnSync("git", args, {
        cwd: tmp,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      });
      assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    };
    shallowGit(["init", "-b", "shallow-branch"]);
    shallowGit(["config", "user.email", "test@example.com"]);
    shallowGit(["config", "user.name", "Shallow Test"]);
    shallowGit(["add", "desktop"]);
    shallowGit(["commit", "-m", "shallow initial"]);

    const savedBaseEnv = process.env.XIAOXI_FAILURE_POLICY_BASE;
    delete process.env.XIAOXI_FAILURE_POLICY_BASE;
    try {
      const shallowClean = assertPreBetaEmpiricalGate({
        desktopDir: tempDesktop,
        issuesOut,
        verifyIssues: passReplay
      });
      assert.equal(shallowClean.ok, true);
      assert.equal(shallowClean.checks.wechatFailurePolicy.shallowHistory, true);

      const ipcFile = path.join(tempDesktop, "src/main/moments-campaign-ipc.cjs");
      const origIpc = fs.readFileSync(ipcFile, "utf8");
      fs.writeFileSync(ipcFile, origIpc + '\nconst shallowProbe = { reason: "unclassified_shallow_test_reason" };\n');
      assert.throws(
        () => assertPreBetaEmpiricalGate({ desktopDir: tempDesktop, issuesOut, verifyIssues: passReplay }),
        /unclassified_shallow_test_reason/
      );
      fs.writeFileSync(ipcFile, origIpc);
    } finally {
      if (savedBaseEnv !== undefined) process.env.XIAOXI_FAILURE_POLICY_BASE = savedBaseEnv;
    }

    // 8. Real CLI execution of pre-beta-empirical-gate.cjs against empty isolated issuesOut passes < 5000 ms
    const emptyOut = path.join(tmp, "empty-reports");
    const cliGateOut = execFileSync(
      process.execPath,
      [path.join(__dirname, "pre-beta-empirical-gate.cjs"), "--issues-out", emptyOut, "--json"],
      { cwd: desktopDir, encoding: "utf8", windowsHide: true }
    );
    const parsedCliGate = JSON.parse(cliGateOut);
    assert.equal(parsedCliGate.ok, true);
    assert.ok(parsedCliGate.elapsedMs < GATE_BUDGET_MS);

    console.log(`pre-beta empirical gate self-check passed (${gatePass.elapsedMs} ms, ${gatePass.checks.dpiMatrix.cases} DPI matrix cases)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main();
