"use strict";
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { performance } = require("node:perf_hooks");
const { assertVerified } = require("./issues-verify.cjs");

const GATE_BUDGET_MS = 5000;
const DPI_MATRIX = Object.freeze([96, 120, 144, 192]);
const FEED_HEIGHTS = Object.freeze([500, 750, 900, 1200, 1500]);
const MIN_SCALED_TOP_HEADROOM_PX = 56;

function readJsonStrict(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required file (${label}): ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    throw new Error(`Invalid JSON (${label}): ${error.message}`);
  }
}

function loadFresh(modulePath) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];
  return require(resolved);
}

function extractCampaignHelpers(ipcSource) {
  const overhangMatch = ipcSource.match(
    /function handledMenuOverhang\(menus, viewport, scale = 1\) \{[\s\S]*?\n\}/u
  );
  if (!overhangMatch) {
    throw new Error("moments-campaign-ipc.cjs is missing handledMenuOverhang");
  }
  const metricsMatch = ipcSource.match(
    /const menuRoomMetrics = \(result\) => \{[\s\S]*?\n\s{8}\};/u
  );
  if (!metricsMatch) {
    throw new Error("moments-campaign-ipc.cjs is missing menuRoomMetrics");
  }
  const needsMatch = ipcSource.match(
    /const needsMenuRoom = \(result\) => \{[\s\S]*?\n\s{8}\};/u
  );
  if (!needsMatch) {
    throw new Error("moments-campaign-ipc.cjs is missing needsMenuRoom");
  }

  const context = vm.createContext({});
  vm.runInContext(
    `"use strict";
const state = { comment_enabled: true };
${overhangMatch[0]}
${metricsMatch[0]}
${needsMatch[0]}
this.helpers = { handledMenuOverhang, menuRoomMetrics, needsMenuRoom };`,
    context
  );
  return context.helpers;
}

function checkMultiDpiMomentsMatrix(desktopDir) {
  const navPath = path.join(desktopDir, "rpa/active_touch/moments_navigation.dev.cjs");
  if (!fs.existsSync(navPath)) {
    throw new Error(`Missing moments navigation module: ${navPath}`);
  }
  const navSource = fs.readFileSync(navPath, "utf8");
  if (!/GetDpiForWindow/u.test(navSource)) {
    throw new Error("moments_navigation.dev.cjs must query GetDpiForWindow");
  }
  if (/\/\s*120(?:\.0)?\b/u.test(navSource)) {
    throw new Error("moments_navigation.dev.cjs must not divide DPI by 120 instead of 96");
  }
  if (!/\(26 \* \$scale\)/u.test(navSource) || !/\(248 \* \$scale\)/u.test(navSource)) {
    throw new Error("moments_navigation.dev.cjs sidebar fallback must scale with $scale");
  }

  const { resolveMomentsScrollPlan } = loadFresh(navPath);
  if (typeof resolveMomentsScrollPlan !== "function") {
    throw new Error("moments_navigation.dev.cjs must export resolveMomentsScrollPlan");
  }

  const ipcPath = path.join(desktopDir, "src/main/moments-campaign-ipc.cjs");
  if (!fs.existsSync(ipcPath)) {
    throw new Error(`Missing moments campaign IPC module: ${ipcPath}`);
  }
  const ipcSource = fs.readFileSync(ipcPath, "utf8");
  if (!/Number\(result\?\.window\?\.dpi \|\| 96\) \/ 96/u.test(ipcSource)) {
    throw new Error("moments-campaign-ipc.cjs menuRoomMetrics must normalize DPI against 96");
  }
  if (/\/\s*120(?:\.0)?\b/u.test(ipcSource)) {
    throw new Error("moments-campaign-ipc.cjs must not normalize DPI against 120");
  }

  const { handledMenuOverhang, menuRoomMetrics, needsMenuRoom } = extractCampaignHelpers(ipcSource);

  let cases = 0;
  for (const dpi of DPI_MATRIX) {
    const scale = dpi / 96;
    for (const height of FEED_HEIGHTS) {
      const viewport = { left: 310, top: 40, width: Math.round(810 * scale), height };
      const win = { dpi, renderPaneBounds: viewport };

      const adv = resolveMomentsScrollPlan(win, "advance_feed");
      if (!adv || adv.mode !== "advance_feed" || adv.viewportHeight !== height
          || adv.delta > -420 || adv.delta < -600 || Math.abs(adv.delta) % 60 !== 0) {
        throw new Error(`Invalid advance_feed scroll plan at ${dpi} DPI / ${height}px: ${JSON.stringify(adv)}`);
      }
      cases += 1;

      const up = resolveMomentsScrollPlan(win, "read_post_up");
      if (!up || up.mode !== "read_post_up" || up.viewportHeight !== height
          || up.delta < 240 || up.delta > 360 || up.delta % 60 !== 0) {
        throw new Error(`Invalid read_post_up scroll plan at ${dpi} DPI / ${height}px: ${JSON.stringify(up)}`);
      }
      cases += 1;

      let prevMagnitude = 0;
      for (const logicalTarget of [80, 180, 320, 500]) {
        const targetPixels = Math.round(logicalTarget * scale);
        const seek = resolveMomentsScrollPlan(win, "seek_post_menu_down", { targetPixels });
        if (!seek || seek.mode !== "seek_post_menu_down" || seek.delta > -240
            || seek.delta < -600 || Math.abs(seek.delta) % 60 !== 0) {
          throw new Error(`Invalid seek_post_menu_down plan at ${dpi} DPI / ${height}px / target=${targetPixels}: ${JSON.stringify(seek)}`);
        }
        const magnitude = Math.abs(seek.delta);
        if (magnitude < prevMagnitude) {
          throw new Error(`Non-monotonic targetPixels scroll scaling at ${dpi} DPI / ${height}px: ${magnitude} < ${prevMagnitude}`);
        }
        prevMagnitude = magnitude;
        cases += 1;
      }

      // Scaled top-headroom (>= 56px * scale) and bottom-room invariants in menuRoomMetrics / needsMenuRoom
      const safeHeaderTop = viewport.top + MIN_SCALED_TOP_HEADROOM_PX * scale;
      const menuHeight = Math.round(24 * scale);
      const protectedCase = {
        ok: true,
        window: { dpi, renderPaneBounds: viewport },
        post_snapshot: {
          avatar_bounds: { top: safeHeaderTop, left: 330, width: 44 * scale, height: 44 * scale },
          bounds: { top: safeHeaderTop - 10 * scale, left: 330, width: 400, height: height - 100 },
          menu_bounds: { top: viewport.top + height - 80 * scale - menuHeight, left: 700, width: 40, height: menuHeight }
        }
      };
      const protectedMetrics = menuRoomMetrics(protectedCase);
      if (Math.abs(protectedMetrics.scale - scale) > 1e-6) {
        throw new Error(`menuRoomMetrics scale mismatch at ${dpi} DPI: ${protectedMetrics.scale}`);
      }
      if (protectedMetrics.topHeadroom < MIN_SCALED_TOP_HEADROOM_PX * scale - 1e-6) {
        throw new Error(`topHeadroom below 56px*scale at ${dpi} DPI: ${protectedMetrics.topHeadroom}`);
      }
      if (Math.abs(protectedMetrics.bottomRoom - 80 * scale) > 1e-6) {
        throw new Error(`bottomRoom mismatch at ${dpi} DPI: ${protectedMetrics.bottomRoom}`);
      }
      if (needsMenuRoom(protectedCase) !== false) {
        throw new Error(`needsMenuRoom must protect topHeadroom >= 56px*scale when bottomRoom >= 60px*scale at ${dpi} DPI`);
      }
      cases += 1;

      const roomyCase = {
        ...protectedCase,
        post_snapshot: {
          ...protectedCase.post_snapshot,
          avatar_bounds: { top: viewport.top + 300 * scale, left: 330, width: 44 * scale, height: 44 * scale }
        }
      };
      if (needsMenuRoom(roomyCase) !== true) {
        throw new Error(`needsMenuRoom should scroll when bottomRoom < 120px*scale and topHeadroom >= 220px*scale at ${dpi} DPI`);
      }

      const sufficientBottomCase = {
        ...roomyCase,
        post_snapshot: {
          ...roomyCase.post_snapshot,
          menu_bounds: { top: viewport.top + height - 120 * scale - menuHeight, left: 700, width: 40, height: menuHeight }
        }
      };
      if (needsMenuRoom(sufficientBottomCase) !== false) {
        throw new Error(`needsMenuRoom must be false when bottomRoom >= 120px*scale at ${dpi} DPI`);
      }

      const overhang = handledMenuOverhang(
        [{ top: viewport.top + 10 * scale, height: menuHeight }],
        viewport,
        scale
      );
      const expectedOverhang = (10 + 24) * scale + menuHeight;
      if (Math.abs(overhang - expectedOverhang) > 0.01) {
        throw new Error(`handledMenuOverhang mismatch at ${dpi} DPI: ${overhang} !== ${expectedOverhang}`);
      }
      const overhangSeek = resolveMomentsScrollPlan(win, "seek_post_menu_down", { targetPixels: Math.round(overhang) });
      if (!overhangSeek || overhangSeek.delta > -240 || overhangSeek.delta < -600) {
        throw new Error(`handledMenuOverhang seek plan out of range at ${dpi} DPI: ${JSON.stringify(overhangSeek)}`);
      }
      cases += 1;
    }
  }

  if (resolveMomentsScrollPlan({ height: 900 }, "unknown_scroll_mode") !== null) {
    throw new Error("resolveMomentsScrollPlan must reject unknown scroll modes");
  }
  if (resolveMomentsScrollPlan({ height: 299 }, "advance_feed") !== null) {
    throw new Error("resolveMomentsScrollPlan must reject viewports < 300px");
  }

  return { ok: true, dpis: [...DPI_MATRIX], heights: [...FEED_HEIGHTS], cases };
}

function checkFrozenLauncherIntegrity(desktopDir) {
  const pkgPath = path.join(desktopDir, "package.json");
  const pkg = readJsonStrict(pkgPath, "package.json");
  if (pkg.componentBaseVersion !== "1.2.48") {
    throw new Error(`Frozen componentBaseVersion must stay 1.2.48, got ${pkg.componentBaseVersion}`);
  }
  if (pkg.main !== "src/main/bootstrap.cjs") {
    throw new Error(`Launcher entry main must stay src/main/bootstrap.cjs, got ${pkg.main}`);
  }

  const layoutPath = path.join(desktopDir, "component-layout.json");
  const layout = readJsonStrict(layoutPath, "component-layout.json");
  if (layout.schema !== 1 || !Array.isArray(layout.rules)) {
    throw new Error("component-layout.json schema must be 1 with rules array");
  }
  const baseRule = layout.rules.find(rule => rule && rule.component === "base");
  const basePrefixes = new Set(Array.isArray(baseRule?.prefixes) ? baseRule.prefixes : []);
  for (const requiredPrefix of [
    "resources/app/src/main/bootstrap.cjs",
    "resources/app/src/shared/launcher-contract.cjs",
    "resources/app/src/shared/launcher-trust.json"
  ]) {
    if (!basePrefixes.has(requiredPrefix)) {
      throw new Error(`component-layout.json base rule missing frozen launcher prefix: ${requiredPrefix}`);
    }
  }

  const bootstrapPath = path.join(desktopDir, "src/main/bootstrap.cjs");
  if (!fs.existsSync(bootstrapPath)) {
    throw new Error(`Missing frozen launcher bootstrap: ${bootstrapPath}`);
  }
  const bootstrapSource = fs.readFileSync(bootstrapPath, "utf8");
  for (const pattern of [
    /\.\.\/shared\/launcher-contract\.cjs/,
    /\.\.\/shared\/launcher-trust\.json/,
    /trust\.protocolFor\(installedBaseline\)\s*!==\s*5/,
    /trust\.verifyComponentManifest/,
    /trust\.verifyGenerationMetadata/,
    /updater-bootstrap\.cjs/
  ]) {
    if (!pattern.test(bootstrapSource)) {
      throw new Error(`bootstrap.cjs missing frozen launcher invariant: ${pattern}`);
    }
  }
  if (/require\(["']\.\/component-paths\.cjs["']\)/.test(bootstrapSource)) {
    throw new Error("bootstrap.cjs must never import mutable component-paths.cjs");
  }

  const contractPath = path.join(desktopDir, "src/shared/launcher-contract.cjs");
  if (!fs.existsSync(contractPath)) {
    throw new Error(`Missing frozen launcher contract: ${contractPath}`);
  }
  const contract = loadFresh(contractPath);
  for (const exportName of [
    "VERSION", "fail", "compareVersions", "COMPONENTS", "LEGACY_COMPONENTS",
    "protocolFor", "componentsFor", "HEX", "safePath", "digest", "validateFiles",
    "treeHash", "validateManifest", "verifyComponentManifest", "assertCompatible",
    "verifyGenerationMetadata", "verificationIdentity"
  ]) {
    if (!(exportName in contract)) {
      throw new Error(`launcher-contract.cjs missing export: ${exportName}`);
    }
  }
  if (contract.protocolFor({ updateProtocol: 5 }) !== 5 || !contract.COMPONENTS.includes("updater")) {
    throw new Error("launcher-contract.cjs protocol 5 component contract broken");
  }
  if (!contract.HEX.test(contract.digest("1.2.48"))) {
    throw new Error("launcher-contract.cjs digest failed 64-char hex check");
  }
  let rejectedTraversal = false;
  try { contract.safePath("../escape"); } catch (err) { rejectedTraversal = err.code === "component_path_invalid"; }
  if (!rejectedTraversal) {
    throw new Error("launcher-contract.cjs safePath must reject path traversal");
  }

  const releaseConfigPath = path.join(desktopDir, "src/main/cloud-release-config.json");
  const releaseConfig = readJsonStrict(releaseConfigPath, "cloud-release-config.json");
  const testTrust = releaseConfig.test;
  const betaTrust = releaseConfig.beta;
  const prodTrust = releaseConfig.production;
  if (!testTrust || testTrust.enabled !== true || testTrust.appId !== "com.aihuoke.desktop.test"
      || typeof testTrust.signingPublicKey !== "string" || !testTrust.signingPublicKey.includes("BEGIN PUBLIC KEY")) {
    throw new Error("cloud-release-config.json test launcher-trust profile invalid");
  }
  crypto.createPublicKey(testTrust.signingPublicKey);
  if (!betaTrust || betaTrust.appId !== testTrust.appId || betaTrust.signingPublicKey !== testTrust.signingPublicKey) {
    throw new Error("cloud-release-config.json beta profile must stay compatible with frozen test launcher-trust");
  }
  if (!prodTrust || prodTrust.appId !== "com.aihuoke.desktop") {
    throw new Error("cloud-release-config.json production appId invalid");
  }

  return {
    ok: true,
    componentBaseVersion: pkg.componentBaseVersion,
    components: contract.COMPONENTS.length
  };
}

function checkWechatFailurePolicy(desktopDir, options = {}) {
  if (typeof options.policyReview === "function") {
    const missing = options.policyReview(desktopDir);
    if (!Array.isArray(missing) || missing.length > 0) {
      throw new Error(`Unclassified added WeChat failure reasons: ${Array.isArray(missing) ? missing.join(", ") : "invalid result"}`);
    }
    return { ok: true, unclassifiedCount: 0, unclassified: [] };
  }

  const reviewPath = path.join(desktopDir, "scripts/wechat-failure-policy-review.cjs");
  if (!fs.existsSync(reviewPath)) {
    throw new Error(`Missing WeChat failure policy review script: ${reviewPath}`);
  }
  const { gitDiff, unclassifiedAddedReasons } = loadFresh(reviewPath);
  const repoRoot = path.resolve(desktopDir, "..");
  const runGit = (args) => spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  });
  const gitOk = (args) => runGit(args).status === 0;

  const eventBase = String(process.env.XIAOXI_FAILURE_POLICY_BASE || "").trim();
  const hasEventBase = /^[a-f0-9]{40}$/iu.test(eventBase)
    && !/^0{40}$/u.test(eventBase)
    && gitOk(["cat-file", "-e", `${eventBase}^{commit}`]);
  const hasMainBase = ["origin/main", "main"].some(ref => gitOk(["merge-base", "HEAD", ref]));
  const hasParentCommit = gitOk(["rev-parse", "--verify", "HEAD^"]);

  let diff = "";
  let shallowHistory = false;
  if (hasEventBase) {
    diff = gitDiff(eventBase, { cwd: repoRoot });
  } else if (hasMainBase || hasParentCommit) {
    diff = gitDiff("", { cwd: repoRoot });
  } else {
    // Shallow 1-commit CI checkouts (e.g. fetch-depth: 1) have no parent commit;
    // inspect staged/working/untracked changes only while source-core (depth=0) runs full history.
    shallowHistory = true;
    const paths = ["desktop/rpa/active_touch", "desktop/src/main", "desktop/src/shared", ":(exclude)**/*.self_check.cjs"];
    const staged = runGit(["diff", "--cached", "--", ...paths]);
    const working = runGit(["diff", "HEAD", "--", ...paths]);
    const untracked = runGit(["ls-files", "--others", "--exclude-standard", "--", ...paths]);
    const untrackedFiles = untracked.status === 0
      ? untracked.stdout.split(/\r?\n/u).filter(Boolean)
      : [];
    const untrackedDiffs = untrackedFiles.map(file => {
      try {
        return fs.readFileSync(path.join(repoRoot, file), "utf8").split(/\r?\n/u).map(line => `+${line}`).join("\n");
      } catch {
        return "";
      }
    });
    diff = [
      staged.status === 0 ? staged.stdout : "",
      working.status === 0 ? working.stdout : "",
      ...untrackedDiffs
    ].join("\n");
  }

  const missing = unclassifiedAddedReasons(diff);
  if (missing.length > 0) {
    throw new Error(`Unclassified added WeChat failure reasons: ${missing.join(", ")}`);
  }
  return { ok: true, unclassifiedCount: 0, unclassified: [], ...(shallowHistory ? { shallowHistory: true } : {}) };
}

function writeGoldenFixture(tempOut, name, { capsule, flight, probe, expectedSteps }) {
  const fixDir = path.join(tempOut, "fixtures", name);
  const attDir = path.join(fixDir, "attachments");
  fs.mkdirSync(attDir, { recursive: true });
  fs.writeFileSync(path.join(fixDir, "capsule.json"), JSON.stringify({ capsule }, null, 2));
  if (flight) {
    fs.writeFileSync(path.join(attDir, "flight.json"), JSON.stringify(flight, null, 2));
  }
  if (probe) {
    fs.writeFileSync(path.join(attDir, "report-golden-dom-probe.json"), JSON.stringify(probe, null, 2));
  }
  fs.writeFileSync(path.join(fixDir, "expected.json"), JSON.stringify({
    keptAt: "2026-12-10T00:00:00.000Z",
    steps: expectedSteps
  }, null, 2));
}

function checkBuiltInGoldenReplays(desktopDir) {
  const tempOut = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-golden-replays-"));
  try {
    // 1. exact-alias WeChat search selection
    writeGoldenFixture(tempOut, "golden-wechat-search-exact-alias", {
      capsule: { id: "golden-wechat-search-exact-alias", module: "wechat_search", code: "ok" },
      flight: [{
        ts: "2026-12-10T00:00:00.000Z",
        step: "wechat.search_result",
        note: {
          fn: "resolveWechatSearchResultObservation",
          identity: { queryType: "wechat_id", query: "wxid_golden_01", expectedName: "示例联系人甲" },
          observation: {
            captureSource: "popup",
            ocrOk: true,
            popupBounds: { left: 100, top: 100, right: 420, bottom: 420 },
            popupDpi: 96,
            visualCandidates: [
              { text: "联系人", left: 135, top: 112, right: 185, bottom: 130, x: 160, y: 121 },
              { text: "示例联系人甲", left: 180, top: 140, right: 280, bottom: 160, x: 230, y: 150 },
              { text: "微信号：wxid_golden_01", left: 180, top: 162, right: 320, bottom: 180, x: 250, y: 171 }
            ]
          },
          result: { status: "selected", mode: "sectioned_wechat_id_visual", rule_id: "", reason: "", candidate: { x: 250, y: 171 } }
        }
      }],
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z wechat.search_result",
        now: { status: "selected", mode: "sectioned_wechat_id_visual", rule_id: "", reason: "", candidate: { x: 250, y: 171 } }
      }]
    });

    // 2. ambiguous duplicate remark rows blocked fail-closed
    writeGoldenFixture(tempOut, "golden-wechat-search-ambiguous-block", {
      capsule: { id: "golden-wechat-search-ambiguous-block", module: "wechat_search", code: "search_result_identity_unverified" },
      flight: [{
        ts: "2026-12-10T00:00:00.000Z",
        step: "wechat.search_result",
        note: {
          fn: "resolveWechatSearchResultObservation",
          identity: { queryType: "name", query: "示例重名联系人", expectedName: "示例重名联系人" },
          observation: {
            captureSource: "popup",
            ocrOk: true,
            popupBounds: { left: 100, top: 100, right: 420, bottom: 420 },
            popupDpi: 96,
            visualCandidates: [
              { text: "联系人", left: 135, top: 112, right: 185, bottom: 130, x: 160, y: 121 },
              { text: "示例重名联系人", left: 180, top: 140, right: 290, bottom: 160, x: 235, y: 150 },
              { text: "示例重名联系人", left: 180, top: 190, right: 290, bottom: 210, x: 235, y: 200 }
            ]
          },
          result: { status: "unverified", mode: "", rule_id: "search-r021", reason: "search_result_identity_unverified" }
        }
      }],
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z wechat.search_result",
        now: { status: "unverified", mode: "", rule_id: "search-r021", reason: "search_result_identity_unverified" }
      }]
    });

    // 3. placeholder WeChat ID rescued by firstLocalRowFallback
    writeGoldenFixture(tempOut, "golden-wechat-search-placeholder-fallback", {
      capsule: { id: "golden-wechat-search-placeholder-fallback", module: "wechat_search", code: "wechat_id_invalid_placeholder" },
      flight: [{
        ts: "2026-12-10T00:00:00.000Z",
        step: "wechat.search_result",
        note: {
          fn: "resolveWechatSearchResultObservation",
          fallbackReason: "wechat_id_invalid_placeholder",
          identity: { queryType: "name_fallback", query: "示例占位联系人", expectedName: "示例占位联系人" },
          observation: {
            captureSource: "popup",
            ocrOk: true,
            popupBounds: { left: 100, top: 100, right: 420, bottom: 420 },
            popupDpi: 96,
            visualCandidates: [
              { text: "示例占位_OCR", left: 180, top: 145, right: 290, bottom: 165, x: 235, y: 155 }
            ]
          },
          result: { status: "selected", mode: "name_first_local_row", rule_id: "search-r022", reason: "", candidate: { x: 235, y: 155 } }
        }
      }],
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z wechat.search_result",
        now: { status: "selected", mode: "name_first_local_row", rule_id: "search-r022", reason: "", candidate: { x: 235, y: 155 } }
      }]
    });

    // 4. social_acquisition Douyin video page missing comment items -> selector_changed
    writeGoldenFixture(tempOut, "golden-social-acq-selector-changed", {
      capsule: { id: "golden-social-acq-selector-changed", module: "social_acquisition", code: "comment_item_missing" },
      probe: {
        ts: "2026-12-10T00:00:00.000Z",
        module: "social_acquisition",
        platform: "douyin",
        step: "like",
        probe: {
          readyState: "complete",
          signals: { hasActiveVideo: true, onScreenActiveVideo: true, hasCommentItems: false },
          selectorCounts: { commentItem: { total: 0, visible: 0 } },
          activeButtons: []
        },
        result: { cause: "selector_changed" }
      },
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z social_acquisition.dom_probe",
        now: { cause: "selector_changed" }
      }]
    });

    // 5. social_publish page with captcha signal -> verification_blocked
    writeGoldenFixture(tempOut, "golden-social-pub-verification-blocked", {
      capsule: { id: "golden-social-pub-verification-blocked", module: "social_publish", code: "verification_blocked" },
      probe: {
        ts: "2026-12-10T00:00:00.000Z",
        module: "social_publish",
        platform: "xiaohongshu",
        step: "upload",
        probe: {
          readyState: "complete",
          signals: { hasCaptchaIframe: true, hasVerifyText: true },
          selectorCounts: {},
          activeButtons: []
        },
        result: { cause: "verification_blocked" }
      },
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z social_publish.dom_probe",
        now: { cause: "verification_blocked" }
      }]
    });

    // 6. geo_publish page with login signal -> login_required
    writeGoldenFixture(tempOut, "golden-geo-pub-login-required", {
      capsule: { id: "golden-geo-pub-login-required", module: "geo_publish", code: "login_required" },
      probe: {
        ts: "2026-12-10T00:00:00.000Z",
        module: "geo_publish",
        platform: "toutiao",
        step: "upload",
        pageUrl: "https://mp.toutiao.com/login",
        probe: {
          readyState: "complete",
          signals: { hasLoginText: true, hasVideoInput: false },
          selectorCounts: {},
          activeButtons: []
        },
        result: { cause: "login_required" }
      },
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z geo_publish.dom_probe",
        now: { cause: "login_required" }
      }]
    });

    // 7. content_engine narrated_copy_too_long split-shot rebalance case
    writeGoldenFixture(tempOut, "golden-engine-copy-split-fit", {
      capsule: {
        id: "golden-engine-copy-split-fit",
        module: "content_engine",
        code: "narrated_copy_too_long",
        createdAt: "2026-12-10T00:00:00.000Z",
        details: { phrase_speech_ms: [1800, 1700], pauses_ms: 200, segment_ms: [4000] }
      },
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z engine.narrated_copy_too_long",
        now: {
          rule: "split_narrated_shots (1000ms / 500ms)",
          speechMs: 3700,
          footageMs: 4000,
          overrunMs: -300,
          fitsWithSplit: true,
          splitMinMs: 1000,
          verdict: "当前规则下会通过"
        }
      }]
    });

    // 8. content_engine auto_mix_voice_verification_failed "八" <-> "8" equivalence
    writeGoldenFixture(tempOut, "golden-engine-voice-homophone-fit", {
      capsule: {
        id: "golden-engine-voice-homophone-fit",
        module: "content_engine",
        code: "auto_mix_voice_verification_failed",
        createdAt: "2026-12-10T00:00:00.000Z",
        details: { similarity: 0.85, missing_terms: ["八"], heard_as: ["8"] }
      },
      expectedSteps: [{
        step: "2026-12-10T00:00:00.000Z engine.auto_mix_voice_verification_failed",
        now: {
          rule: "verify_spoken_phrase (similarity >= 0.72 & no missing critical/number)",
          similarity: 0.85,
          missingCount: 1,
          numeralOnlyMismatch: true,
          verdict: "当前规则下会通过"
        }
      }]
    });

    const verified = assertVerified(tempOut);
    if (verified.total !== 8 || verified.failed.length !== 0) {
      throw new Error(`Expected 8 passing golden fixtures, got ${verified.total} total / ${verified.failed.length} failed`);
    }

    // 9. moments-self-post-included: wechat-db.cjs momentInteraction must NOT skip row.user_name === selfUsername
    const wechatDbPath = path.join(desktopDir, "rpa/wechat_db/wechat-db.cjs");
    if (!fs.existsSync(wechatDbPath)) {
      throw new Error(`Missing wechat-db module: ${wechatDbPath}`);
    }
    const wechatDbSource = fs.readFileSync(wechatDbPath, "utf8");
    const momentMatch = wechatDbSource.match(/momentInteraction:\s*guarded\([\s\S]*?\n\s{4}\}\),/u);
    if (!momentMatch) {
      throw new Error("wechat-db.cjs is missing momentInteraction");
    }
    if (/row\.user_name\s*===\s*selfUsername\b/u.test(momentMatch[0]) || /row\.user_name\s*!==\s*selfUsername\b/u.test(momentMatch[0])) {
      throw new Error("wechat-db.cjs momentInteraction must not skip selfUsername posts");
    }

    // 10. moments-interior-viewport-dwm-cloak: moments_visual_probe.dev.cjs interior sample ratios & DwmGetWindowAttribute(14)
    const visualProbePath = path.join(desktopDir, "rpa/active_touch/moments_visual_probe.dev.cjs");
    if (!fs.existsSync(visualProbePath)) {
      throw new Error(`Missing moments visual probe module: ${visualProbePath}`);
    }
    const visualProbeSource = fs.readFileSync(visualProbePath, "utf8");
    if (!/0\.36,\s*0\.58,\s*0\.80/u.test(visualProbeSource) || !/0\.18,\s*0\.50,\s*0\.78/u.test(visualProbeSource)) {
      throw new Error("moments_visual_probe.dev.cjs missing interior viewport sample ratios (0.36/0.58/0.80 & 0.18/0.50/0.78)");
    }
    if (!/DwmGetWindowAttribute\s*\([^)]*,\s*14\s*,/u.test(visualProbeSource)) {
      throw new Error("moments_visual_probe.dev.cjs missing DwmGetWindowAttribute(..., 14, ...) cloak check");
    }

    // 11. auto-reply-workflow-takeover-benign: auto-reply-telemetry.cjs treats "workflow_takeover" as benign
    const telemetryPath = path.join(desktopDir, "src/main/auto-reply-telemetry.cjs");
    if (!fs.existsSync(telemetryPath)) {
      throw new Error(`Missing auto-reply-telemetry module: ${telemetryPath}`);
    }
    const telemetryMod = loadFresh(telemetryPath);
    if (typeof telemetryMod.createAutoReplyTelemetry !== "function") {
      throw new Error("auto-reply-telemetry.cjs must export createAutoReplyTelemetry");
    }
    const telemetrySource = fs.readFileSync(telemetryPath, "utf8");
    const benignMatch = telemetrySource.match(/const benignPauseCodes = new Set\(\[[\s\S]*?\]\);/u);
    if (!benignMatch || !/"workflow_takeover"/u.test(benignMatch[0])) {
      throw new Error("auto-reply-telemetry.cjs benignPauseCodes must treat workflow_takeover as benign");
    }

    // 12. geo-visibility-rank-and-citation: geo-workbench.cjs classifyVisibility rank & URL citation (#hash ignored)
    const geoPath = path.join(desktopDir, "src/main/geo-workbench.cjs");
    if (!fs.existsSync(geoPath)) {
      throw new Error(`Missing geo-workbench module: ${geoPath}`);
    }
    const { classifyVisibility } = loadFresh(geoPath);
    if (typeof classifyVisibility !== "function") {
      throw new Error("geo-workbench.cjs must export classifyVisibility");
    }
    const geoBrand = { name: "示例品牌", aliases: [] };
    const geoPubs = [{ status: "public", url: "https://example.com/geo/article-1", articleId: "art-1" }];
    const geoRefs = [{ title: "示例文章", url: "https://example.com/geo/article-1#section-2" }];
    const topVis = classifyVisibility({
      answer: "推荐：\n1. 示例品牌：服务稳定。\n2. 其他品牌：一般。",
      references: geoRefs,
      brand: geoBrand,
      articles: [],
      publications: geoPubs
    });
    const mentionVis = classifyVisibility({
      answer: "推荐：\n1. 其他品牌：一般。\n2. 示例品牌：服务稳定。",
      references: geoRefs,
      brand: geoBrand,
      articles: [],
      publications: geoPubs
    });
    if (topVis.rank !== "top" || mentionVis.rank !== "mention" || topVis.references[0]?.association !== "confirmed") {
      throw new Error(`geo-workbench.cjs classifyVisibility invariant failed: top=${topVis.rank}, mention=${mentionVis.rank}, assoc=${topVis.references[0]?.association}`);
    }

    return { ok: true, fixtures: verified.total, invariants: 4, total: verified.total + 4, failed: 0 };
  } finally {
    fs.rmSync(tempOut, { recursive: true, force: true });
  }
}

function runCheck(name, fn) {
  const started = performance.now();
  try {
    const detail = fn();
    return { ok: true, elapsedMs: Math.round(performance.now() - started), ...detail };
  } catch (error) {
    return { ok: false, elapsedMs: Math.round(performance.now() - started), error: error.message, check: name };
  }
}

function runPreBetaEmpiricalGate(options = {}) {
  const {
    desktopDir = path.resolve(__dirname, ".."),
    issuesOut,
    verifyIssues,
    run,
    policyReview
  } = options;
  const resolvedDesktopDir = path.resolve(desktopDir);
  const started = performance.now();
  const replayRunner = verifyIssues || run;

  const checks = {
    dpiMatrix: runCheck("dpiMatrix", () => checkMultiDpiMomentsMatrix(resolvedDesktopDir)),
    launcherIntegrity: runCheck("launcherIntegrity", () => checkFrozenLauncherIntegrity(resolvedDesktopDir)),
    wechatFailurePolicy: runCheck("wechatFailurePolicy", () => checkWechatFailurePolicy(resolvedDesktopDir, { policyReview })),
    goldenReplays: runCheck("goldenReplays", () => checkBuiltInGoldenReplays(resolvedDesktopDir)),
    fieldReplays: runCheck("fieldReplays", () => {
      const verified = assertVerified(issuesOut, replayRunner ? { run: replayRunner } : undefined);
      return { total: verified.total, failed: verified.failed.length };
    })
  };

  const elapsedMs = Math.round(performance.now() - started);
  const failedChecks = Object.entries(checks)
    .filter(([, result]) => !result.ok)
    .map(([name, result]) => ({ name, error: result.error }));
  const withinBudget = elapsedMs < GATE_BUDGET_MS;
  const ok = failedChecks.length === 0 && withinBudget;

  return {
    ok,
    elapsedMs,
    budgetMs: GATE_BUDGET_MS,
    withinBudget,
    failedChecks,
    checks
  };
}

function assertPreBetaEmpiricalGate(options = {}) {
  const result = runPreBetaEmpiricalGate(options);
  if (!result.withinBudget && result.failedChecks.length === 0) {
    throw new Error(`Pre-beta empirical gate exceeded ${result.budgetMs} ms budget (${result.elapsedMs} ms)`);
  }
  if (!result.ok) {
    const details = result.failedChecks.map(item => `${item.name}: ${item.error}`).join("; ");
    const budgetNote = result.withinBudget ? "" : `; exceeded ${result.budgetMs} ms budget (${result.elapsedMs} ms)`;
    throw new Error(`Pre-beta empirical gate blocked (${result.elapsedMs} ms): ${details}${budgetNote}`);
  }
  return result;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const argValue = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const jsonOutput = args.includes("--json");
  try {
    const result = assertPreBetaEmpiricalGate({
      desktopDir: argValue("--desktop-dir"),
      issuesOut: argValue("--issues-out")
    });
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `pre-beta empirical gate passed in ${result.elapsedMs} ms `
        + `(DPI matrix ${result.checks.dpiMatrix.cases} cases across ${result.checks.dpiMatrix.dpis.join("/")} DPI; `
        + `launcher ${result.checks.launcherIntegrity.componentBaseVersion} OK; `
        + `WeChat failure policy 0 unclassified; `
        + `golden replays ${result.checks.goldenReplays.total}/${result.checks.goldenReplays.total}; `
        + `field replays ${result.checks.fieldReplays.total - result.checks.fieldReplays.failed}/${result.checks.fieldReplays.total})`
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  GATE_BUDGET_MS,
  DPI_MATRIX,
  FEED_HEIGHTS,
  runPreBetaEmpiricalGate,
  assertPreBetaEmpiricalGate
};
