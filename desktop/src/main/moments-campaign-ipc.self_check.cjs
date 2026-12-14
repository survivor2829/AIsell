const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createMomentsCampaignController,
  isGarbledMomentsOcrText,
  isMomentsAdPost,
  isUnusableMetaMomentsComment,
  matchSnsTimelinePost,
  momentsReadingSnapshotMatch,
  selectFallbackMomentsComment
} = require("./moments-campaign-ipc.cjs");
const { createWechatWorkflowController } = require("./wechat-workflow.cjs");

const firstReadingFrame = {
  source: "visual:windows_media_ocr",
  structure_verified: true,
  post_fingerprint: "1".repeat(64),
  avatar_hash: "a".repeat(64),
  identity_text: "robot owner new store deployment",
  stable_anchor_text: "robot owner new store",
  bounds: { left: 400, top: 100, width: 500, height: 420 },
  menu_bounds: { left: 840, top: 460, width: 40, height: 28 },
  avatar_bounds: { left: 410, top: 120, width: 48, height: 48 }
};
const sameReadingFrameAfterUp = {
  ...firstReadingFrame,
  post_fingerprint: "2".repeat(64),
  identity_text: "robot owner new store deployment completed today",
  stable_anchor_text: firstReadingFrame.stable_anchor_text,
  bounds: { ...firstReadingFrame.bounds, top: 340 },
  menu_bounds: { ...firstReadingFrame.menu_bounds, top: 700 },
  avatar_bounds: { ...firstReadingFrame.avatar_bounds, top: 360 }
};
assert.equal(momentsReadingSnapshotMatch(firstReadingFrame, sameReadingFrameAfterUp, 240).matched, true);
assert.equal(momentsReadingSnapshotMatch(firstReadingFrame, {
  ...sameReadingFrameAfterUp,
  post_fingerprint: firstReadingFrame.post_fingerprint
}, 240).mode, "visual_text_displacement", "visual fingerprints must not bypass geometry binding");
assert.equal(momentsReadingSnapshotMatch(firstReadingFrame, {
  ...sameReadingFrameAfterUp,
  post_fingerprint: firstReadingFrame.post_fingerprint,
  bounds: { ...sameReadingFrameAfterUp.bounds, top: 110 },
  menu_bounds: { ...sameReadingFrameAfterUp.menu_bounds, top: 470 },
  avatar_bounds: { ...sameReadingFrameAfterUp.avatar_bounds, top: 130 }
}, 240).matched, false, "adjacent visual posts with identical text must not collapse into one reading session");
assert.equal(momentsReadingSnapshotMatch(firstReadingFrame, {
  ...sameReadingFrameAfterUp,
  identity_text: "a different post from the same author",
  stable_anchor_text: "different post unrelated body"
}, 240).matched, false, "avatar equality alone must never bind adjacent posts from the same author");
assert.equal(momentsReadingSnapshotMatch(firstReadingFrame, {
  ...sameReadingFrameAfterUp,
  identity_text: "robot owner new store deployment but this is another customer",
  stable_anchor_text: "robot owner different customer"
}, 240).matched, false, "overlapping boilerplate from the same author must not relock another post");
assert.equal(momentsReadingSnapshotMatch({ runtime_id: "42.8.9", source: "uia:sns_list" }, {
  runtime_id: "42.8.9",
  source: "uia:sns_list"
}, 0).matched, true);

async function waitFor(read, predicate, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("moments campaign self-check timed out");
}

const INTEGRATED_OPEN_RESULT = Object.freeze({
  ok: true,
  surfaceMode: "integrated",
  pid: 42,
  hWnd: "84",
  title: "微信",
  className: "mmui::MainWindow",
  processName: "Weixin",
  x: 0,
  y: 0,
  width: 1400,
  height: 950,
  dpi: 120
});

const INTEGRATED_EXPECTED_SURFACE = Object.freeze({
  surfaceMode: "integrated",
  pid: 42,
  hWnd: "84",
  title: "微信",
  className: "mmui::MainWindow"
});

const INTEGRATED_OBSERVED_WINDOW = Object.freeze({
  ...INTEGRATED_EXPECTED_SURFACE,
  processName: "Weixin",
  rootName: "微信",
  rootControlType: "ControlType.Window",
  rootProcessId: 42,
  identityMode: "visual_mmui_render",
  automationId: "",
  feedAutomationId: "",
  feedRuntimeId: "",
  feedCount: 0,
  renderPaneName: "MMUIRenderSubWindowHW",
  renderPaneAutomationId: "",
  renderPaneControlType: "ControlType.Pane",
  renderPaneProcessId: 42,
  renderPaneRuntimeId: "42.9.render",
  renderPaneBounds: Object.freeze({ left: 374, top: 40, width: 690, height: 646 })
});

const STANDALONE_OPEN_RESULT = Object.freeze({
  ok: true,
  surfaceMode: "standalone",
  pid: 43,
  hWnd: "86",
  title: "朋友圈",
  className: "Qt51514QWindowIcon"
});

const STANDALONE_EXPECTED_SURFACE = Object.freeze({
  surfaceMode: "standalone",
  pid: 43,
  hWnd: "86",
  title: "朋友圈",
  className: "Qt51514QWindowIcon"
});

function expectedWindowFromArgs(args) {
  const flagIndex = args.lastIndexOf("--expected-window-base64");
  assert.notEqual(flagIndex, -1, "every Moments dry-run must receive the exact opened surface");
  assert.equal(typeof args[flagIndex + 1], "string");
  return JSON.parse(Buffer.from(args[flagIndex + 1], "base64").toString("utf8"));
}

async function checkPreActionRecovery() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "moments-pre-action-"));
  const commands = [];
  let scans = 0, drafts = 0, mode = "blocked";
  let stop = new AbortController();
  let deadline;
  const controller = createMomentsCampaignController({
    baseDir, workflowManaged: true,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => { throw new Error("unexpected_scroll"); },
    loadTimelinePosts: async () => {
      if (mode !== "pause") return [];
      queueMicrotask(() => stop.abort());
      return new Promise(() => {});
    },
    generateComment: async () => { drafts += 1; return { comment: "今天现场真热闹！" }; },
    runStep: async ([command,, observation], options) => {
      if (command === "moments-dry-run") {
        assert.ok(options.signal instanceof AbortSignal);
        scans += 1;
        return { ok: true, window: INTEGRATED_OBSERVED_WINDOW, post_snapshot: {
          ...firstReadingFrame, observation_id: "scan-" + scans, content_text: "今天开业现场来了很多新朋友"
        } };
      }
      commands.push([command, observation]);
      if (mode === "pauseAtLike") {
        assert.ok(fs.existsSync(options.clickPermit));
        stop.abort();
        assert.equal(fs.existsSync(options.clickPermit), false, "Pause revokes the pending native tap");
        return { ok: false, status: "blocked", blocked_reason: "workflow_paused", real_action_attempted: false, retry_locked: false };
      }
      if (mode !== "clear") return {
        ok: false, status: mode === "uncertain" ? "outcome_unknown" : "blocked",
        blocked_reason: mode === "user" ? "moments_external_input_detected" : "moments_menu_surface_ambiguous",
        real_action_attempted: false, retry_locked: mode === "locked"
      };
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  const task = () => ({ id: require("node:crypto").randomUUID(), payload: { maxPosts: 1, likeEnabled: true, commentEnabled: true } });
  const record = task();
  const run = (item) => controller.runWorkflowStep(item, { isEnabled: () => true, signal: stop.signal });
  try {
    const blocked = await run(record);
    assert.equal(blocked.diagnosticReason, "moments_menu_surface_ambiguous");
    assert.deepEqual(commands, [["moments-like", "scan-1"], ["moments-like", "scan-2"]]);
    assert.equal(drafts, 1, "one fresh observation must not pay for the same draft twice");
    assert.equal(controller.canRetryWorkflowTask(record), true, "a pre-click block is not a processed post");
    const stale = await run({ ...record, progress: { done: 0, total: 1, liked: 1 } });
    assert.equal(stale.reasonCode, "moments_interaction_outcome_unknown");
    assert.equal(stale.progress.liked, 1);
    assert.equal(controller.canRetryWorkflowTask({ ...record, progress: stale.progress }), false, "a regressed ledger cannot unlock another Like");
    mode = "clear";
    assert.equal((await run(record)).status, "completed");
    assert.deepEqual(commands.slice(-2), [["moments-like", "scan-3"], ["moments-comment", "scan-3"]]);
    for (mode of ["uncertain", "locked", "user"]) {
      const stopped = task();
      const before = commands.length;
      const response = await run(stopped);
      if (mode === "user") assert.equal(response.diagnosticReason, "moments_external_input_detected");
      else {
        assert.equal(response.reasonCode, "moments_interaction_outcome_unknown");
        assert.equal(controller.canRetryWorkflowTask(stopped), false);
      }
      assert.equal(commands.length, before + 1, "no repeat or comment after uncertainty or user input");
    }
    mode = "pauseAtLike";
    const untouched = task();
    assert.equal((await run(untouched)).status, "pending");
    assert.equal(controller.canRetryWorkflowTask(untouched), true, "pausing before the tap must not consume the post");
    stop = new AbortController();
    mode = "clear";
    assert.equal((await run(untouched)).status, "completed");
    mode = "pause";
    const beforePause = commands.length;
    const paused = await Promise.race([run(task()), new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("pause still waiting for timeline")), 3000);
    })]);
    assert.equal(paused.status, "pending", "a pending timeline read must yield without waiting for its result");
    assert.equal(commands.length, beforePause);
  } finally {
    clearTimeout(deadline);
    controller.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function main() {
  await checkPreActionRecovery();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-"));
  const observations = ["a".repeat(64), "b".repeat(64)];
  let observationIndex = 0;
  let scrolls = 0;
  let releases = 0;
  const openOptions = [];
  const scrollOptions = [];
  const expectedSurfaces = [];
  const events = [];
  const controller = createMomentsCampaignController({
    baseDir: root,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "test-owner" } }),
      release: () => { releases += 1; }
    },
    logger: { event: (module, event) => events.push(`${module}:${event}`) },
    openMoments: async (options) => {
      openOptions.push(options);
      return INTEGRATED_OPEN_RESULT;
    },
    scrollMoments: async (options) => {
      scrolls += 1;
      scrollOptions.push(options);
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        expectedSurfaces.push(expectedWindowFromArgs(args));
        const fingerprint = observations[Math.min(observationIndex, observations.length - 1)];
        observationIndex += 1;
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            observation_id: fingerprint,
            post_fingerprint: fingerprint
          },
          plan: { visible_post_count: 1 }
        };
      }
      return {
        ok: true,
        status: "verified",
        no_op: observationIndex === 1,
        real_action_attempted: observationIndex !== 1
      };
    }
  });

  assert.equal(controller.start({ maxPosts: 2 }).ok, true);
  const completed = await waitFor(
    () => controller.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(completed.processed_count, 2);
  assert.equal(completed.liked_count, 1);
  assert.equal(completed.already_liked_count, 1);
  assert.equal(completed.scroll_count, 1);
  assert.equal(scrolls, 1);
  assert.equal(releases, 1);
  assert.equal(events.includes("moments:campaign.completed"), true);
  const navigationSignal = openOptions[0].signal;
  assert.ok(navigationSignal instanceof AbortSignal);
  assert.deepEqual(openOptions, [{ allowIntegrated: true, minIdleMs: 0, signal: navigationSignal }]);
  // Every open, the recovery after a lost foreground included, finds WeChat 4's 朋友圈 entry by reading the
  // sidebar; none falls back to WeChat 3's fixed sidebar spot.
  const campaignSource = fs.readFileSync(path.join(__dirname, "moments-campaign-ipc.cjs"), "utf8");
  const openCalls = [...campaignSource.matchAll(/await openMoments\(\{([^}]*)\}\)/gu)].map((match) => match[1]);
  assert.ok(openCalls.length >= 2, "the first open and the recovery");
  for (const call of openCalls) assert.match(call, /allowIntegrated: true/u, "every 朋友圈 open reads the sidebar");
  assert.deepEqual(expectedSurfaces, [INTEGRATED_EXPECTED_SURFACE, INTEGRATED_EXPECTED_SURFACE]);
  assert.equal(scrollOptions.length, 1);
  assert.deepEqual(
    { ...scrollOptions[0], shouldContinue: undefined },
    { expectedWindow: INTEGRATED_OBSERVED_WINDOW, minIdleMs: 0, shouldContinue: undefined, signal: navigationSignal }
  );
  assert.equal(typeof scrollOptions[0].shouldContinue, "function");
  assert.equal(await scrollOptions[0].shouldContinue(), true);

  const persisted = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  assert.equal(persisted.moments_campaign.status, "completed");

  const openFailureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-open-failure-"));
  const openFailureEvents = [];
  const openFailureController = createMomentsCampaignController({
    baseDir: openFailureRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "open-failure" } }), release() {} },
    logger: { event: (module, event, details) => openFailureEvents.push({ module, event, details }) },
    openMoments: async () => ({ ok: false, reason: "personal_wechat_main_window_not_found" }),
    scrollMoments: async () => { throw new Error("a failed open must not begin a Moments action"); }
  });
  assert.equal(openFailureController.start({ maxPosts: 1 }).ok, true);
  await waitFor(() => openFailureController.status().state, (state) => state.status === "paused");
  const openFailureEvent = openFailureEvents.find(({ event }) => event === "campaign.open_finished");
  assert.equal(openFailureEvent.details.reason, "personal_wechat_main_window_not_found");
  assert.equal(openFailureEvent.details.ok, false);
  assert.equal("result" in openFailureEvent.details, false, "the diagnostic event must expose its finite reason directly rather than serialize a raw response");

  let readingCalls = 0;
  let readingActions = 0;
  const readingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-reading-menu-"));
  const readingController = createMomentsCampaignController({
    baseDir: readingRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "reading" } }), release() {} },
    logger: { event() {} },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async (options) => {
      assert.equal(options.scrollMode, "seek_post_menu_down");
      assert.equal(readingActions, 0, "a body-only snapshot must never reach an action");
      return { ok: true, delta: -240, observedDelta: -180 };
    },
    generateComment: async ({ postText }) => {
      assert.equal(postText, "机器人培训圆满收官，现场实操收获很多。".normalize("NFKC"), "use body content, not author/footer identity");
      return { comment: "现场实操很充实！" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        readingCalls += 1;
        if (readingCalls > 1) {
          const target = JSON.parse(Buffer.from(args[args.indexOf("--target-post-base64") + 1], "base64"));
          assert.equal(target.expected_scroll_delta, -180);
          assert.equal(target.expected_scroll_unit, "observed_pixels");
          assert.equal(target.observation_id, "reading-only");
        }
        return {
          ok: true, window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: readingCalls <= 2 ? "reading-only" : "ready",
            body_only: readingCalls === 1,
            ...(readingCalls === 2 ? {
              menu_bounds: { left: 700, top: INTEGRATED_OBSERVED_WINDOW.renderPaneBounds.top + INTEGRATED_OBSERVED_WINDOW.renderPaneBounds.height - 25, width: 40, height: 24 }
            } : {}),
            identity_text: "作者昵称 会员超市 12小时前",
            content_text: "机器人培训圆满收官，现场实操收获很多。"
          }
        };
      }
      readingActions += 1;
      assert.ok(args.includes("ready"));
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(readingController.start({ maxPosts: 1, commentEnabled: true }).ok, true);
  const readingFinished = await waitFor(() => readingController.status().state, (s) => s.status === "completed");
  assert.equal(readingCalls, 3);
  assert.equal(readingActions, 2);
  assert.equal(readingFinished.comment_skipped_count, 0);
  assert.equal(readingFinished.commented_count, 1);

  let tallPostObservationCalls = 0;
  let tallPostScrolls = 0;
  const tallPostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-tall-post-headroom-"));
  const tallPostController = createMomentsCampaignController({
    baseDir: tallPostRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "tall-post-headroom" } }), release() {} },
    logger: { event() {} },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      tallPostScrolls += 1;
      return { ok: true, delta: -240, observedDelta: -240 };
    },
    generateComment: async ({ postText }) => {
      assert.equal(postText, "长图动态测试，底部已留出足够评论位置。".normalize("NFKC"));
      return { comment: "实景很棒！" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        tallPostObservationCalls += 1;
        return {
          ok: true,
          window: {
            ...INTEGRATED_OBSERVED_WINDOW,
            dpi: 96,
            renderPaneBounds: { left: 8, top: 0, width: 1104, height: 752 }
          },
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: "tall-post-ready",
            post_fingerprint: "tall-post-fp",
            body_only: false,
            bounds: { left: 260, top: 126, width: 580, height: 536 },
            avatar_bounds: { left: 268, top: 132, width: 52, height: 52 },
            menu_bounds: { left: 780, top: 633.5, width: 32, height: 24 },
            content_text: "长图动态测试，底部已留出足够评论位置。"
          }
        };
      }
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(tallPostController.start({ maxPosts: 1, commentEnabled: true }).ok, true);
  const tallPostFinished = await waitFor(
    () => tallPostController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(tallPostFinished.status, "completed");
  assert.equal(tallPostObservationCalls, 1, "tall post with >=60px bottom room and <220px top headroom must not re-scroll");
  assert.equal(tallPostScrolls, 0);
  assert.equal(tallPostFinished.liked_count, 1);
  assert.equal(tallPostFinished.commented_count, 1);

  let recoveryObservationCalls = 0;
  const recoveryEvents = [];
  const recoveryCommentInputs = [];
  const recoveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-lost-target-recovery-"));
  const recoveryController = createMomentsCampaignController({
    baseDir: recoveryRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "lost-target-recovery" } }), release() {} },
    logger: { event: (module, event, details) => recoveryEvents.push({ module, event, details }) },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -240, observedDelta: -240 }),
    generateComment: async ({ postText }) => {
      recoveryCommentInputs.push(postText);
      return { comment: "欢迎到店体验！" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        recoveryObservationCalls += 1;
        if (recoveryObservationCalls === 1) {
          return {
            ok: true,
            window: INTEGRATED_OBSERVED_WINDOW,
            post_snapshot: {
              ...firstReadingFrame,
              observation_id: "oversized-post-1",
              post_fingerprint: "oversized-post-1-fp",
              body_only: true,
              content_text: "很长很长的第一条动态正文内容……"
            }
          };
        }
        if (recoveryObservationCalls === 2) {
          assert.equal(args.includes("--target-post-base64"), true);
          return { ok: false, reason: "moments_post_not_found" };
        }
        assert.equal(args.includes("--target-post-base64"), false, "fallback recovery must run an unlocked observation");
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: "post-2-ready",
            post_fingerprint: "post-2-fp",
            body_only: false,
            content_text: "第二条正常动态，新品到货欢迎体验。"
          }
        };
      }
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(recoveryController.start({ maxPosts: 1, commentEnabled: true }).ok, true);
  const recoveryFinished = await waitFor(
    () => recoveryController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(recoveryFinished.status, "completed");
  assert.equal(recoveryObservationCalls, 3);
  assert.deepEqual(recoveryCommentInputs, ["第二条正常动态，新品到货欢迎体验。".normalize("NFKC")]);
  assert.equal(recoveryFinished.liked_count, 1);
  assert.equal(recoveryFinished.commented_count, 1);
  assert.equal(recoveryEvents.some((item) => item.event === "campaign.reading_menu_fallback"), true);

  assert.equal(isMomentsAdPost({ is_ad: true }), true);
  assert.equal(
    isMomentsAdPost({
      identity_text: "0 张哥虬新房整装 贈·户型方 00 立领取 1小盯前",
      content_text: "0\n张哥虬新房整装\n贈·户型方\n00\n立领取"
    }),
    true
  );
  assert.equal(isMomentsAdPost({ content_text: "某品牌装修案例\n广告 ▾\n点击查看详情" }), true);
  assert.equal(isMomentsAdPost({ content_text: "老客户现场验收合格，感谢信任！", identity_text: "张总 1小时前" }), false);

  let adSkipObservationCalls = 0;
  let adSkipActionCalls = 0;
  const adSkipEvents = [];
  const adSkipRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-ad-skip-"));
  const adSkipController = createMomentsCampaignController({
    baseDir: adSkipRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "ad-skip-owner" } }), release() {} },
    logger: { event: (module, event, details) => adSkipEvents.push({ module, event, details }) },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -240, observedDelta: -240 }),
    generateComment: async ({ postText }) => {
      assert.equal(postText, "老朋友周末新品到店体验，欢迎预约。".normalize("NFKC"));
      return { comment: "新品很赞，有空去看看！" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        adSkipObservationCalls += 1;
        if (adSkipObservationCalls === 1) {
          return {
            ok: true,
            window: INTEGRATED_OBSERVED_WINDOW,
            post_snapshot: {
              ...firstReadingFrame,
              observation_id: "ad-post-1",
              post_fingerprint: "ad-post-1-fp",
              avatar_hash: "c".repeat(64),
              stable_anchor_text: "张哥90㎡新房整装",
              is_ad: true,
              identity_text: "张哥90㎡新房整装 立领取 1小盯前",
              content_text: "张哥90㎡新房整装\n立即领取"
            }
          };
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: "friend-post-2",
            post_fingerprint: "friend-post-2-fp",
            avatar_hash: "d".repeat(64),
            stable_anchor_text: "老朋友周末新品",
            identity_text: "老朋友 2小时前",
            content_text: "老朋友周末新品到店体验，欢迎预约。"
          }
        };
      }
      adSkipActionCalls += 1;
      assert.equal(args.includes("friend-post-2"), true, "ad post must never trigger like or comment actions");
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(adSkipController.start({ maxPosts: 1, commentEnabled: true }).ok, true);
  const adSkipFinished = await waitFor(
    () => adSkipController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(adSkipFinished.status, "completed");
  assert.equal(adSkipObservationCalls, 2);
  assert.equal(adSkipActionCalls, 2);
  assert.equal(adSkipFinished.liked_count, 1);
  assert.equal(adSkipFinished.commented_count, 1);
  assert.equal(adSkipFinished.skipped_count, 1);
  assert.equal(adSkipEvents.some((item) => item.event === "campaign.post_skipped" && item.details?.reason === "moments_ad_post_skipped" && item.details?.ad_post === true), true);

  assert.equal(
    matchSnsTimelinePost(
      { content_text: "机器人新门店开业大古\n欢迎现场体睑", identity_text: "客户甲 1小时前" },
      [{ tid: "t1", authorUsername: "wxid_a", createTime: 100, text: "机器人新门店开业大吉，欢迎现场体验！", isOwn: false, myLiked: false, myCommented: false }]
    )?.tid,
    "t1"
  );
  assert.equal(
    matchSnsTimelinePost(
      { content_text: "机器人新门店开业大吉欢迎现场体验", identity_text: "客户甲 1小时前" },
      [
        { tid: "t1", authorUsername: "wxid_a", createTime: 100, text: "机器人新门店开业大吉，欢迎现场体验！", isOwn: false },
        { tid: "t2", authorUsername: "wxid_b", createTime: 101, text: "机器人新门店开业大吉，欢迎现场体验！", isOwn: false }
      ]
    ),
    null,
    "ambiguous identical posts in sns.db must return null"
  );
  assert.equal(matchSnsTimelinePost({ content_text: "测试内容超过八个字符以上" }, null), null);

  let snsBrainObsCalls = 0;
  let snsBrainActionCalls = 0;
  const snsBrainEvents = [];
  const snsBrainComments = [];
  const snsBrainRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-sns-brain-"));
  const snsBrainTimeline = [
    {
      tid: "own-1",
      authorUsername: "self_wxid",
      createTime: 300,
      text: "今天自己发的第1条测试动态欢迎交流",
      isOwn: true,
      myLiked: false,
      myCommented: false,
      myCommentTexts: []
    },
    {
      tid: "done-2",
      authorUsername: "friend_a",
      createTime: 200,
      text: "老张门店二期施工全部验收交付成功",
      isOwn: false,
      myLiked: true,
      myCommented: true,
      myCommentTexts: ["恭喜验收顺利！"]
    },
    {
      tid: "fresh-3",
      authorUsername: "friend_b",
      createTime: 100,
      text: "机器人新门店开业大吉，欢迎现场体验！",
      isOwn: false,
      myLiked: false,
      myCommented: false,
      myCommentTexts: []
    }
  ];
  const snsBrainController = createMomentsCampaignController({
    baseDir: snsBrainRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "sns-brain-owner" } }), release() {} },
    logger: { event: (module, event, details) => snsBrainEvents.push({ module, event, details }) },
    loadTimelinePosts: async () => snsBrainTimeline,
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -240, observedDelta: -240 }),
    generateComment: async ({ postText }) => {
      snsBrainComments.push(postText);
      return { comment: "开业大吉，有空过去参观体验！" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        snsBrainObsCalls += 1;
        if (snsBrainObsCalls === 1) {
          return {
            ok: true,
            window: INTEGRATED_OBSERVED_WINDOW,
            post_snapshot: {
              ...firstReadingFrame,
              observation_id: "own-post-obs",
              post_fingerprint: "own-post-fp",
              avatar_hash: "e".repeat(64),
              stable_anchor_text: "今天自己发的第1条测试动态",
              identity_text: "我自己 10分钟前",
              content_text: "今天自己发的第1条测试动态欢迎交流"
            }
          };
        }
        if (snsBrainObsCalls === 2) {
          return {
            ok: true,
            window: INTEGRATED_OBSERVED_WINDOW,
            post_snapshot: {
              ...firstReadingFrame,
              observation_id: "done-post-obs",
              post_fingerprint: "done-post-fp",
              avatar_hash: "f".repeat(64),
              stable_anchor_text: "老张门店二期施工全部验收",
              identity_text: "老张 1小时前",
              content_text: "老张门店二期施工全部验收交付成功"
            }
          };
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: "fresh-post-obs",
            post_fingerprint: "fresh-post-fp",
            avatar_hash: "1".repeat(64),
            stable_anchor_text: "机器人新门店开业大古",
            identity_text: "机器人伙伴 2小时前",
            content_text: "机器人新门店开业大古\n欢迎现场体睑"
          }
        };
      }
      snsBrainActionCalls += 1;
      assert.equal(args.includes("fresh-post-obs"), true, "own and db-interacted posts must never trigger UI actions");
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(snsBrainController.start({ maxPosts: 1, commentEnabled: true }).ok, true);
  const snsBrainFinished = await waitFor(
    () => snsBrainController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(snsBrainFinished.status, "completed");
  assert.equal(snsBrainObsCalls, 3);
  assert.equal(snsBrainActionCalls, 2);
  assert.equal(snsBrainFinished.skipped_count, 2);
  assert.equal(snsBrainFinished.liked_count, 1);
  assert.equal(snsBrainFinished.commented_count, 1);
  assert.deepEqual(snsBrainComments, ["机器人新门店开业大吉，欢迎现场体验！".normalize("NFKC")]);
  assert.equal(snsBrainEvents.some((item) => item.event === "campaign.post_skipped" && item.details?.reason === "moments_own_post_skipped"), true);
  assert.equal(snsBrainEvents.some((item) => item.event === "campaign.post_skipped" && item.details?.reason === "moments_already_interacted_db"), true);

  assert.equal(isGarbledMomentsOcrText("演蹴舞只0羿始? 3个点孬入彬胡器人"), true);
  assert.equal(isGarbledMomentsOcrText("ill器 膚跷身只是开? 3个孬0彤机孬入 22小盯莉号呈哥一垡玺"), true);
  assert.equal(isGarbledMomentsOcrText("今天完成了新门店的设备安装"), false);
  assert.equal(isGarbledMomentsOcrText("机器人培训圆满收官，现场实操收获很多。"), false);
  assert.equal(isGarbledMomentsOcrText("普渡CC1 Pro机器人实操培训"), false);
  assert.equal(isGarbledMomentsOcrText("next author shared a complete cleaning robot field report"), false);
  assert.equal(isUnusableMetaMomentsComment("这段文字有点没看懂，是打错字了吗？"), true);
  assert.equal(isUnusableMetaMomentsComment("这段文字有点难辨认，是打字时手滑了吗？"), true);
  assert.equal(isUnusableMetaMomentsComment("分享得很实在👍"), false);
  assert.equal(typeof selectFallbackMomentsComment("abc", 1), "string");

  let fallbackObsCalls = 0;
  let fallbackAiCalls = 0;
  const fallbackSentComments = [];
  const fallbackEvents = [];
  const fallbackRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-comment-fallback-"));
  const fallbackController = createMomentsCampaignController({
    baseDir: fallbackRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "fallback-owner" } }), release() {} },
    logger: { event: (module, event, details) => fallbackEvents.push({ module, event, details }) },
    loadTimelinePosts: () => null,
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -240, observedDelta: -240 }),
    generateComment: async () => {
      fallbackAiCalls += 1;
      return { comment: "这段文字有点难辨认，是打字时手滑了吗？" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        fallbackObsCalls += 1;
        if (fallbackObsCalls === 1) {
          return {
            ok: true,
            window: INTEGRATED_OBSERVED_WINDOW,
            post_snapshot: {
              ...firstReadingFrame,
              observation_id: "garbled-post-1",
              post_fingerprint: "garbled-post-1-fp",
              avatar_hash: "1".repeat(64),
              stable_anchor_text: "演蹴舞只0羿始",
              identity_text: "演蹴舞只0羿始? 3个点孬入彬胡器人",
              content_text: "演蹴舞只0羿始? 3个点孬入彬胡器人"
            }
          };
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: "meta-comment-post-2",
            post_fingerprint: "meta-comment-post-2-fp",
            avatar_hash: "2".repeat(64),
            stable_anchor_text: "今天工厂现场调试顺利",
            identity_text: "客户乙 1小时前",
            content_text: "今天工厂现场调试顺利完成，设备运行平稳。"
          }
        };
      }
      if (args[0] === "moments-comment") {
        fallbackSentComments.push(
          Buffer.from(args[args.indexOf("--comment-text-base64") + 1], "base64").toString("utf8")
        );
      }
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(fallbackController.start({ maxPosts: 2, commentEnabled: true }).ok, true);
  const fallbackFinished = await waitFor(
    () => fallbackController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(fallbackFinished.status, "completed");
  assert.equal(fallbackAiCalls, 1, "garbled OCR post must skip AI and degrade directly");
  assert.equal(fallbackSentComments.length, 2);
  assert.equal(fallbackSentComments.every((text) => !isUnusableMetaMomentsComment(text)), true);
  assert.equal(fallbackEvents.some((e) => e.event === "campaign.comment_fallback_used" && e.details?.fallback_kind === "garbled_ocr_text"), true);
  assert.equal(fallbackEvents.some((e) => e.event === "campaign.comment_fallback_used" && e.details?.fallback_kind === "unusable_meta_comment"), true);

  let obscuredScrollCalls = 0;
  let obscuredOpenCalls = 0;
  let obscuredObsCalls = 0;
  const obscuredRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-scroll-obscured-"));
  const obscuredController = createMomentsCampaignController({
    baseDir: obscuredRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "obscured-scroll-owner" } }), release() {} },
    logger: { event() {} },
    loadTimelinePosts: () => null,
    openMoments: async () => {
      obscuredOpenCalls += 1;
      return INTEGRATED_OPEN_RESULT;
    },
    scrollMoments: async () => {
      obscuredScrollCalls += 1;
      if (obscuredScrollCalls === 1) {
        return { ok: false, reason: "moments_window_obscured" };
      }
      return { ok: true, delta: -480, observedDelta: -480 };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        obscuredObsCalls += 1;
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: `obscured-obs-${obscuredObsCalls}`,
            post_fingerprint: `obscured-fp-${obscuredObsCalls}`,
            avatar_hash: `${obscuredObsCalls}`.repeat(64).slice(0, 64),
            stable_anchor_text: `客户动态分享序号 ${obscuredObsCalls}`,
            identity_text: `客户分享 ${obscuredObsCalls} 小时前`,
            content_text: `客户动态分享序号 ${obscuredObsCalls}，设备现场运行不错。`
          }
        };
      }
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(obscuredController.start({ maxPosts: 2, commentEnabled: false }).ok, true);
  const obscuredFinished = await waitFor(
    () => obscuredController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(obscuredFinished.status, "completed");
  assert.equal(obscuredFinished.completed_post_count, 2);
  assert.equal(obscuredOpenCalls, 2, "obscured scroll must trigger one foreground recovery and finish remaining posts");

  const surfaceRetryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-surface-retry-"));
  let surfaceRetryObservationCalls = 0;
  const surfaceRetryController = createMomentsCampaignController({
    baseDir: surfaceRetryRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "surface-retry-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        surfaceRetryObservationCalls += 1;
        if (surfaceRetryObservationCalls === 1) {
          return { ok: false, reason: "moments_integrated_surface_not_proven" };
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            observation_id: "surface-retry-observation",
            post_fingerprint: "surface-retry-post"
          },
          plan: { visible_post_count: 1 }
        };
      }
      return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
    }
  });
  assert.equal(surfaceRetryController.start({ maxPosts: 1 }).ok, true);
  const surfaceRetryFinished = await waitFor(
    () => surfaceRetryController.status().state,
    (state) => state.status !== "running"
  );
  assert.equal(surfaceRetryFinished.status, "completed", "a transient pre-action surface read must retry once before pausing");
  assert.equal(surfaceRetryObservationCalls, 2, "the integrated surface read must retry exactly once");
  assert.equal(surfaceRetryFinished.liked_count, 1);

  const menuOnlyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-menu-only-"));
  let menuOnlyObservationIndex = 0;
  let menuOnlyScrolls = 0;
  const menuOnlyController = createMomentsCampaignController({
    baseDir: menuOnlyRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "menu-only-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      menuOnlyScrolls += 1;
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        const first = menuOnlyObservationIndex === 0;
        menuOnlyObservationIndex += 1;
        const fingerprint = (first ? "1" : "2").repeat(64);
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            observation_id: fingerprint,
            post_fingerprint: fingerprint,
            menu_only: first
          },
          plan: { visible_post_count: 1 }
        };
      }
      return {
        ok: true,
        status: "verified",
        no_op: menuOnlyObservationIndex === 1,
        real_action_attempted: menuOnlyObservationIndex !== 1
      };
    }
  });
  assert.equal(menuOnlyController.start({ maxPosts: 1 }).ok, true);
  const menuOnlyCompleted = await waitFor(
    () => menuOnlyController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(menuOnlyCompleted.liked_count, 1, "an already-liked menu-only fallback must not satisfy the target");
  assert.equal(menuOnlyCompleted.already_liked_count, 0);
  assert.equal(menuOnlyCompleted.skipped_count, 1);
  assert.equal(menuOnlyScrolls, 1);

  const standaloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-standalone-"));
  const standaloneOpenOptions = [];
  const standaloneExpectedSurfaces = [];
  const standaloneController = createMomentsCampaignController({
    baseDir: standaloneRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "standalone-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async (options) => {
      standaloneOpenOptions.push(options);
      return STANDALONE_OPEN_RESULT;
    },
    scrollMoments: async () => {
      throw new Error("a one-post standalone campaign must not scroll");
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        standaloneExpectedSurfaces.push(expectedWindowFromArgs(args));
        return {
          ok: true,
          window: {
            ...STANDALONE_EXPECTED_SURFACE,
            processName: "Weixin",
            rootName: "朋友圈",
            identityMode: "automation_id"
          },
          post_snapshot: {
            observation_id: "f".repeat(64),
            post_fingerprint: "f".repeat(64)
          },
          plan: { visible_post_count: 1 }
        };
      }
      return {
        ok: true,
        status: "verified",
        no_op: false,
        real_action_attempted: true
      };
    }
  });
  assert.equal(standaloneController.start({ maxPosts: 1 }).ok, true);
  const standaloneCompleted = await waitFor(
    () => standaloneController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(standaloneCompleted.processed_count, 1);
  assert.equal(standaloneCompleted.liked_count, 1);
  assert.ok(standaloneOpenOptions[0].signal instanceof AbortSignal);
  assert.deepEqual(standaloneOpenOptions, [{ allowIntegrated: true, minIdleMs: 0, signal: standaloneOpenOptions[0].signal }]);
  assert.deepEqual(standaloneExpectedSurfaces, [STANDALONE_EXPECTED_SURFACE]);

  const invalidSurfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-invalid-surface-"));
  let invalidSurfaceRunSteps = 0;
  let invalidSurfaceScrolls = 0;
  let invalidSurfaceActions = 0;
  let invalidSurfaceReleases = 0;
  const invalidSurfaceController = createMomentsCampaignController({
    baseDir: invalidSurfaceRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "invalid-surface-owner" } }),
      release: () => { invalidSurfaceReleases += 1; }
    },
    logger: { event: () => undefined },
    openMoments: async () => ({
      ok: true,
      surfaceMode: "integrated",
      pid: 42,
      hWnd: "84",
      title: "微信"
    }),
    scrollMoments: async () => {
      invalidSurfaceScrolls += 1;
      return { ok: true };
    },
    runStep: async (args) => {
      invalidSurfaceRunSteps += 1;
      if (args[0] === "moments-like" || args[0] === "moments-comment") {
        invalidSurfaceActions += 1;
      }
      return { ok: true };
    }
  });
  assert.equal(invalidSurfaceController.start({ maxPosts: 1 }).ok, true);
  const invalidSurfacePaused = await waitFor(
    () => invalidSurfaceController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(invalidSurfacePaused.last_reason, "moments_window_identity_mismatch");
  assert.equal(invalidSurfacePaused.processed_count, 0);
  assert.equal(invalidSurfacePaused.scroll_count, 0);
  assert.equal(invalidSurfaceRunSteps, 0);
  assert.equal(invalidSurfaceScrolls, 0);
  assert.equal(invalidSurfaceActions, 0);
  assert.equal(invalidSurfaceReleases, 1);

  const likeRecognitionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-like-recognition-"));
  const likeRecognitionEvents = [];
  const likeRecognitionController = createMomentsCampaignController({
    baseDir: likeRecognitionRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "like-recognition-owner" } }),
      release: () => undefined
    },
    logger: { event: (module, event, details) => likeRecognitionEvents.push({ module, event, details }) },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        return {
          ok: true,
          post_snapshot: {
            observation_id: "9".repeat(64),
            post_fingerprint: "9".repeat(64)
          },
          plan: { visible_post_count: 1 }
        };
      }
      return {
        ok: false,
        status: "blocked",
        blocked_reason: "moments_menu_ambiguous",
        primary_reason: "moments_menu_ambiguous",
        cleanup_reason: "moments_menu_close_blocked",
        real_action_attempted: false,
        diagnostics: {
          requested_action: "like",
          proof_purpose: "verify_outcome",
          menu_read_retry_count: 1,
          outcome_observation_count: 2,
          first_reason: "moments_menu_ambiguous",
          first_segment_count: 2,
          first_like_ocr_matched: false,
          first_like_base_ocr_matched: false,
          first_targeted_like_ocr_attempted: true,
          first_targeted_like_ocr_matched: false,
          first_comment_ocr_matched: false,
          first_like_signature_ok: true,
          first_comment_signature_ok: true,
          first_like_signature_edge_clear: false,
          first_comment_signature_edge_clear: true,
          first_requires_stability: true,
          first_like_resolution_mode: "visual_signature",
          first_width_ratio: 0.7,
          first_height_ratio: 1,
          second_like_ocr_matched: false,
          second_like_base_ocr_matched: false,
          second_targeted_like_ocr_attempted: true,
          second_targeted_like_ocr_matched: "false",
          second_comment_ocr_matched: true,
          second_like_signature_ok: false,
          second_comment_signature_ok: true,
          second_like_signature_edge_clear: false,
          second_comment_signature_edge_clear: true,
          second_requires_stability: true,
          second_like_resolution_mode: "unknown_mode",
          second_width_ratio: -1,
          second_height_ratio: 11,
          second_segment_count: null,
          second_fallback_candidate_count: "",
          raw_ocr_text: "PRIVATE-CAMPAIGN-OCR"
        }
      };
    }
  });
  assert.equal(likeRecognitionController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: false
  }).ok, true);
  const likeRecognitionPartial = await waitFor(
    () => likeRecognitionController.status().state,
    (state) => state.status === "partial"
  );
  assert.equal(likeRecognitionPartial.processed_count, 1);
  assert.equal(likeRecognitionPartial.liked_count, 0);
  assert.equal(likeRecognitionPartial.skipped_count, 1);
  assert.equal(likeRecognitionPartial.last_reason, "no_progress");
  const likeRecognitionEvent = likeRecognitionEvents.find((entry) => entry.event === "campaign.like_finished");
  assert.deepEqual(likeRecognitionEvent.details.diagnostics, {
    requested_action: "like",
    proof_purpose: "verify_outcome",
    menu_read_retry_count: 1,
    outcome_observation_count: 2,
    first_reason: "moments_menu_ambiguous",
    first_segment_count: 2,
    first_like_ocr_matched: false,
    first_like_base_ocr_matched: false,
    first_targeted_like_ocr_attempted: true,
    first_targeted_like_ocr_matched: false,
    first_comment_ocr_matched: false,
    first_like_signature_ok: true,
    first_comment_signature_ok: true,
    first_like_signature_edge_clear: false,
    first_comment_signature_edge_clear: true,
    first_requires_stability: true,
    first_like_resolution_mode: "visual_signature",
    first_width_ratio: 0.7,
    first_height_ratio: 1,
    second_like_ocr_matched: false,
    second_like_base_ocr_matched: false,
    second_targeted_like_ocr_attempted: true,
    second_comment_ocr_matched: true,
    second_like_signature_ok: false,
    second_comment_signature_ok: true,
    second_like_signature_edge_clear: false,
    second_comment_signature_edge_clear: true,
    second_requires_stability: true,
  });
  assert.equal(likeRecognitionEvent.details.reason, "moments_menu_ambiguous");
  assert.equal(likeRecognitionEvent.details.primary_reason, "moments_menu_ambiguous");
  assert.equal(likeRecognitionEvent.details.cleanup_reason, "moments_menu_close_blocked");
  assert.equal(JSON.stringify(likeRecognitionEvent).includes("PRIVATE-CAMPAIGN-OCR"), false);

  const topPositionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-top-position-"));
  let topPositionObservations = 0;
  let topPositionScrolls = 0;
  const topPositionEvents = [];
  const topPositionController = createMomentsCampaignController({
    baseDir: topPositionRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "top-position-owner" } }),
      release: () => undefined
    },
    logger: { event: (module, event, details) => topPositionEvents.push({ module, event, details }) },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => {
      topPositionScrolls += 1;
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        topPositionObservations += 1;
        if (topPositionObservations === 1) {
          return {
            ok: false,
            blocked_reason: "moments_post_position_unsafe",
            real_action_attempted: false,
            diagnostics: {
              position_zone: "top_edge",
              top_edge_unsafe: true,
              target_top_ratio: 0.003,
              rejected_top_count: 1
            }
          };
        }
        return {
          ok: true,
          post_snapshot: {
            observation_id: "e".repeat(64),
            post_fingerprint: "e".repeat(64)
          },
          plan: { visible_post_count: 1, target_partial_visible: false },
          diagnostics: { position_zone: "actionable", top_edge_unsafe: false }
        };
      }
      return {
        ok: true,
        status: "verified",
        no_op: false,
        real_action_attempted: true
      };
    }
  });
  assert.equal(topPositionController.start({ maxPosts: 1 }).ok, true);
  const topPositionCompleted = await waitFor(
    () => topPositionController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(topPositionObservations, 2);
  assert.equal(topPositionScrolls, 1);
  assert.equal(topPositionCompleted.processed_count, 1);
  assert.equal(topPositionCompleted.liked_count, 1);
  const topObservationEvent = topPositionEvents.find((entry) => entry.event === "campaign.observation_finished");
  assert.equal(topObservationEvent.details.position_zone, "top_edge");
  assert.equal(topObservationEvent.details.top_edge_unsafe, true);
  assert.equal(topObservationEvent.details.rejected_top_count, 1);

  const duplicateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-duplicate-"));
  const duplicateController = createMomentsCampaignController({
    baseDir: duplicateRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "duplicate-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    runStep: async (args) => args[0] === "moments-dry-run"
      ? {
          ok: true,
          post_snapshot: {
            observation_id: "c".repeat(64),
            post_fingerprint: "c".repeat(64)
          }
        }
      : {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_attempt_already_recorded",
          previous_status: "verified",
          real_action_attempted: false
        }
  });
  assert.equal(duplicateController.start({ maxPosts: 1 }).ok, true);
  const duplicateCompleted = await waitFor(
    () => duplicateController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(duplicateCompleted.processed_count, 1);
  assert.equal(duplicateCompleted.skipped_count, 1);

  const duplicateUnknownRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-duplicate-unknown-"));
  const duplicateUnknownController = createMomentsCampaignController({
    baseDir: duplicateUnknownRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "duplicate-unknown-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    runStep: async (args) => args[0] === "moments-dry-run"
      ? {
          ok: true,
          post_snapshot: {
            observation_id: "9".repeat(64),
            post_fingerprint: "9".repeat(64)
          }
        }
      : {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_attempt_already_recorded",
          previous_status: "outcome_unknown",
          real_action_attempted: null
        }
  });
  assert.equal(duplicateUnknownController.start({ maxPosts: 1 }).ok, true);
  const duplicateUnknownPaused = await waitFor(
    () => duplicateUnknownController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(duplicateUnknownPaused.liked_count, 0);
  assert.equal(duplicateUnknownPaused.already_liked_count, 0);
  assert.equal(duplicateUnknownPaused.processed_count, 0);
  assert.equal(duplicateUnknownPaused.last_reason, "moments_like_outcome_unknown");

  const partialRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-partial-"));
  let partialObservations = 0;
  let partialLikes = 0;
  let partialScrolls = 0;
  const partialScrollOptions = [];
  const partialController = createMomentsCampaignController({
    baseDir: partialRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "partial-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async (options) => {
      partialScrolls += 1;
      partialScrollOptions.push(options);
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        partialObservations += 1;
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          plan: { target_partial_visible: partialObservations === 1 },
          post_snapshot: {
            observation_id: `${partialObservations}`.repeat(64),
            post_fingerprint: `${partialObservations}`.repeat(64)
          }
        };
      }
      partialLikes += 1;
      return {
        ok: true,
        status: "verified",
        no_op: false,
        real_action_attempted: true
      };
    }
  });
  assert.equal(partialController.start({ maxPosts: 1 }).ok, true);
  const partialCompleted = await waitFor(
    () => partialController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(partialCompleted.processed_count, 1);
  assert.equal(partialCompleted.liked_count, 1);
  assert.equal(partialObservations, 1);
  assert.equal(partialLikes, 1);
  assert.equal(partialScrolls, 0);
  assert.equal(partialScrollOptions.length, 0);

  const queueRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-queue-"));
  let queueObservations = 0;
  let queueScrolls = 0;
  const queueActionIds = [];
  const bottomSnapshot = {
    observation_id: "b".repeat(64),
    post_fingerprint: "b".repeat(64),
    menu_bounds: { top: 520 }
  };
  const topSnapshot = {
    observation_id: "a".repeat(64),
    post_fingerprint: "a".repeat(64),
    menu_bounds: { top: 180 }
  };
  const queueController = createMomentsCampaignController({
    baseDir: queueRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "queue-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      queueScrolls += 1;
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        queueObservations += 1;
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          plan: { visible_post_count: 2 },
          post_snapshot: bottomSnapshot,
          post_snapshots: [topSnapshot, bottomSnapshot]
        };
      }
      const observationId = args[args.indexOf("--observation-id") + 1];
      queueActionIds.push(observationId);
      return observationId === bottomSnapshot.observation_id
        ? { ok: false, status: "blocked", blocked_reason: "moments_menu_not_found", real_action_attempted: false }
        : { ok: true, status: "verified", no_op: false, real_action_attempted: true };
    }
  });
  assert.equal(queueController.start({ maxPosts: 1, likeEnabled: true, commentEnabled: false }).ok, true);
  const queueCompleted = await waitFor(
    () => queueController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(queueCompleted.liked_count, 1);
  assert.equal(queueObservations, 1, "same-screen candidates must share one observation");
  assert.deepEqual(queueActionIds, [bottomSnapshot.observation_id, topSnapshot.observation_id]);
  assert.equal(queueScrolls, 0, "one failed candidate must not scroll before the same-screen queue is exhausted");

  const commentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-comment-"));
  const commentFingerprint = "d".repeat(64);
  const commentCommands = [];
  const commentEvents = [];
  const commentSendClickedAt = "2026-07-28T10:00:00.000Z";
  const commentController = createMomentsCampaignController({
    baseDir: commentRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "comment-owner" } }),
      release: () => undefined
    },
    logger: {
      event: (module, event, details, options) => {
        commentEvents.push({ module, event, details, options });
      }
    },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    generateComment: async ({ postText, guidance }) => {
      assert.equal(postText, "今天完成了新门店的设备安装");
      assert.equal(guidance, "自然一点");
      return { comment: "新门店布置得很有质感，开业顺利！" };
    },
    runStep: async (args, runOptions) => {
      assert.equal(runOptions.dataDir, commentRoot, "every campaign subprocess must share the campaign state directory");
      assert.equal(runOptions.owner, "comment-owner");
      commentCommands.push(args);
      if (args[0] === "moments-dry-run") {
        return {
          ok: true,
          post_snapshot: {
            observation_id: commentFingerprint,
            post_fingerprint: commentFingerprint,
            identity_text: "今天完成了新门店的设备安装"
          },
          plan: { visible_post_count: 1 }
        };
      }
      assert.equal(args[0], "moments-comment");
      assert.equal(
        Buffer.from(args[args.indexOf("--comment-text-base64") + 1], "base64").toString("utf8"),
        "新门店布置得很有质感，开业顺利！"
      );
      return {
        ok: true,
        status: "verified",
        stage: "post_send_verified",
        send_clicked_at: commentSendClickedAt,
        verification_mode: "composer_consumed",
        real_action_attempted: true,
        diagnostics: {
          composer_completed: true,
          send_button_count: 1
        }
      };
    }
  });
  assert.equal(commentController.start({
    maxPosts: 1,
    likeEnabled: false,
    commentEnabled: true,
    commentGuidance: "自然一点"
  }).ok, true);
  const commentCompleted = await waitFor(
    () => commentController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(commentCompleted.processed_count, 1);
  assert.equal(commentCompleted.liked_count, 0);
  assert.equal(commentCompleted.commented_count, 1);
  assert.equal(commentCompleted.comment_skipped_count, 0);
  assert.equal(commentCommands.filter((args) => args[0] === "moments-dry-run").length, 1);
  assert.deepEqual(
    commentCommands
      .filter((args) => args[0] === "moments-dry-run")
      .map(expectedWindowFromArgs),
    [INTEGRATED_EXPECTED_SURFACE],
    "the initial observation must remain bound to the exact integrated host"
  );
  assert.equal(
    commentCommands.some((args) => args.includes("--comment-enabled")),
    true,
    "the initial observation must declare the later AI comment intent"
  );
  assert.equal(
    commentCommands.some((args) => args.includes("--comment-intent-only")),
    true,
    "the first observation must retain one shared comment context without a second dry-run"
  );
  const commentFinished = commentEvents.filter(({ event }) => event === "campaign.comment_finished");
  assert.equal(commentFinished.length, 1);
  assert.equal(commentFinished[0].details.reason, "");
  assert.equal(commentFinished[0].details.stage, "post_send_verified");
  assert.equal(commentFinished[0].details.send_clicked_at, commentSendClickedAt);
  assert.equal(commentFinished[0].details.verification_mode, "composer_consumed");
  assert.equal(commentFinished[0].details.real_action_attempted, true);
  assert.deepEqual(commentFinished[0].details.diagnostics, {
    composer_completed: true,
    send_button_count: 1
  });
  assert.equal(Object.prototype.hasOwnProperty.call(commentFinished[0].details, "comment_text"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(commentFinished[0].details, "result"), false);

  // 用户 2026-10-30：往下滑不够时，上一条朋友圈只露出一截、正文读出来不一样，它的「··」被当成新帖又评论了一次。
  // 现在：已处理那条的菜单还在视野里时，用能测出位移的小步滑，直到它离开视野（最多 6 次）；仍露在推算位置的菜单一律当已处理。
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-handled-menu-"));
    const window = { ...INTEGRATED_OPEN_RESULT, renderPaneBounds: { left: 0, top: 0, width: 1000, height: 800 }, dpi: 96 };
    const post = (id, text, menuTop) => ({ ok: true, window, plan: { visible_post_count: 1 },
      post_snapshot: { observation_id: id.repeat(64), post_fingerprint: id.repeat(64), identity_text: text,
        menu_bounds: { left: 840, top: menuTop, width: 40, height: 28 } } });
    // A 的菜单在 460；每次只滑 60 像素，6 次后还在 100；这时读到 A 的后半截（正文不同）；再往下才是 B。
    const observations = [post("a", "今天完成了新门店的设备安装，欢迎大家来参观", 460), post("c", "欢迎大家来参观", 100), post("b", "新款洗地机到货了", 500)];
    const commented = [], scrollModes = [], errors = [];
    const controller = createMomentsCampaignController({
      baseDir: root,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "owner" } }), release: () => undefined },
      logger: { event: (module, event, details, options) => { if (options?.level === "error") errors.push({ event, code: options.code }); } },
      openMoments: async () => INTEGRATED_OPEN_RESULT,
      scrollMoments: async (options) => { scrollModes.push(options.scrollMode || "advance_feed"); return { ok: true, observedDelta: -60 }; },
      generateComment: async ({ postText }) => ({ comment: `评论：${postText.slice(0, 4)}` }),
      runStep: async (args) => {
        if (args[0] === "moments-dry-run") return observations.shift() || { ok: false, reason: "moments_post_not_found" };
        commented.push(Buffer.from(args[args.indexOf("--comment-text-base64") + 1], "base64").toString("utf8"));
        return { ok: true, status: "verified", stage: "post_send_verified", verification_mode: "composer_consumed", real_action_attempted: true };
      }
    });
    assert.equal(controller.start({ maxPosts: 2, likeEnabled: false, commentEnabled: true }).ok, true);
    const finished = await waitFor(() => controller.status().state, (state) => !["running", "starting"].includes(state.status));
    assert.deepEqual(commented, ["评论：今天完成", "评论：新款洗地"], "上一条露出的后半截不再评论");
    // 暗中出错也上报（用户 2026-10-30）：差点重复评论的这一次带截图上报，方便查滚动为什么没滚够。
    assert.deepEqual(errors, [{ event: "campaign.duplicate_prevented", code: "moments_duplicate_prevented" }]);
    assert.equal(finished.commented_count, 2);
    assert.deepEqual(scrollModes.slice(0, 6), Array(6).fill("seek_post_menu_down"), "已处理的菜单还在视野里时用测位移的小步滑，最多 6 次");
  }
  {
    // 小步测不出位移时退回原来的整屏翻页，不让整轮互动停下。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-unmeasured-"));
    const window = { ...INTEGRATED_OPEN_RESULT, renderPaneBounds: { left: 0, top: 0, width: 1000, height: 800 }, dpi: 96 };
    const post = (id, text) => ({ ok: true, window, plan: { visible_post_count: 1 },
      post_snapshot: { observation_id: id.repeat(64), post_fingerprint: id.repeat(64), identity_text: text, menu_bounds: { left: 840, top: 460, width: 40, height: 28 } } });
    const observations = [post("a", "今天完成了新门店的设备安装"), post("b", "新款洗地机到货了")];
    const scrollModes = [];
    const controller = createMomentsCampaignController({
      baseDir: root,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "owner" } }), release: () => undefined },
      openMoments: async () => INTEGRATED_OPEN_RESULT,
      scrollMoments: async (options) => { scrollModes.push(options.scrollMode || "advance_feed");
        return options.scrollMode ? { ok: false, reason: "moments_post_changed" } : { ok: true, observedDelta: 0 }; },
      generateComment: async () => ({ comment: "不错" }),
      runStep: async (args) => args[0] === "moments-dry-run" ? (observations.shift() || { ok: false, reason: "moments_post_not_found" })
        : { ok: true, status: "verified", stage: "post_send_verified", verification_mode: "composer_consumed", real_action_attempted: true }
    });
    assert.equal(controller.start({ maxPosts: 2, likeEnabled: false, commentEnabled: true }).ok, true);
    const finished = await waitFor(() => controller.status().state, (state) => !["running", "starting"].includes(state.status));
    assert.equal(finished.status, "completed"); assert.equal(finished.commented_count, 2);
    assert.deepEqual(scrollModes.slice(0, 2), ["seek_post_menu_down", "advance_feed"]);
  }

  const incompleteVisualRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-partial-visual-comment-"));
  const incompleteVisualPost = {
    observation_id: "1".repeat(64),
    post_fingerprint: "1".repeat(64),
    source: "visual:windows_media_ocr",
    structure_verified: true,
    identity_text: "新门店设备安装顺利完成",
    stable_anchor_text: "",
    avatar_hash: "a".repeat(64),
    bounds: { left: 400, top: 100, width: 500, height: 420 },
    menu_bounds: { left: 840, top: 460, width: 40, height: 28 },
    avatar_bounds: { left: 410, top: 120, width: 48, height: 48 }
  };
  let incompleteVisualGenerations = 0;
  let incompleteVisualLikes = 0;
  let incompleteVisualComments = 0;
  let incompleteVisualScrolls = 0;
  const incompleteVisualController = createMomentsCampaignController({
    baseDir: incompleteVisualRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "incomplete-visual-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      incompleteVisualScrolls += 1;
      return { ok: true, delta: -240 };
    },
    generateComment: async ({ postText }) => {
      incompleteVisualGenerations += 1;
      assert.equal(postText, incompleteVisualPost.identity_text);
      return { comment: "新门店顺利落地，真不错！" };
    },
    runStep: async (args, runOptions) => {
      if (args[0] === "moments-dry-run") {
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: incompleteVisualPost,
          plan: { visible_post_count: 1 }
        };
      }
      if (args[0] === "moments-like") {
        incompleteVisualLikes += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-comment");
      incompleteVisualComments += 1;
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(incompleteVisualController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: true
  }).ok, true);
  const incompleteVisualCompleted = await waitFor(
    () => incompleteVisualController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(incompleteVisualGenerations, 1, "visible fragments should be used directly for a short comment");
  assert.equal(incompleteVisualLikes, 1);
  assert.equal(incompleteVisualComments, 1);
  assert.equal(incompleteVisualScrolls, 0, "a visible, menu-bound post must not scroll to read its full text first");
  assert.equal(incompleteVisualCompleted.processed_count, 1);
  assert.equal(incompleteVisualCompleted.liked_count, 1);
  assert.equal(incompleteVisualCompleted.commented_count, 1);
  assert.equal(incompleteVisualCompleted.comment_skipped_count, 0);
  assert.equal(incompleteVisualCompleted.skipped_count, 0);

  const visualJitterRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-visual-jitter-duplicate-"));
  const visualJitterPosts = [
    {
      observation_id: "3".repeat(64),
      post_fingerprint: "3".repeat(64),
      source: "visual:windows_media_ocr",
      identity_text: "author today completed the first robot deployment batch",
      stable_anchor_text: "author completed first robot deployment",
      avatar_hash: "c".repeat(64)
    },
    {
      observation_id: "4".repeat(64),
      post_fingerprint: "4".repeat(64),
      source: "visual:windows_media_ocr",
      identity_text: "author today completed the first robot deployment batoh",
      stable_anchor_text: "author completed first robot deployrnent",
      avatar_hash: "c".repeat(64)
    },
    {
      observation_id: "5".repeat(64),
      post_fingerprint: "5".repeat(64),
      source: "visual:windows_media_ocr",
      identity_text: "different author shared a new cleaning robot field report",
      stable_anchor_text: "different author new cleaning robot report",
      avatar_hash: "d".repeat(64)
    }
  ];
  let visualJitterObservationIndex = 0;
  let visualJitterCurrentPost = visualJitterPosts[0];
  let visualJitterScrolls = 0;
  let visualJitterComments = 0;
  const visualJitterGeneratedFrom = [];
  const visualJitterController = createMomentsCampaignController({
    baseDir: visualJitterRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "visual-jitter-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      visualJitterScrolls += 1;
      return { ok: true };
    },
    generateComment: async ({ postText }) => {
      visualJitterGeneratedFrom.push(postText);
      return { comment: `comment ${visualJitterGeneratedFrom.length}` };
    },
    runStep: async (args, runOptions) => {
      if (args[0] === "moments-expand-full-text") {
        return { ok: true, status: "not_present", expanded: false, real_action_attempted: false };
      }
      if (args[0] === "moments-dry-run") {
        if (runOptions.phase === "moments:observe") {
          visualJitterCurrentPost = visualJitterPosts[Math.min(
            visualJitterObservationIndex,
            visualJitterPosts.length - 1
          )];
          visualJitterObservationIndex += 1;
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: visualJitterCurrentPost,
          plan: { visible_post_count: 1 }
        };
      }
      assert.equal(args[0], "moments-comment");
      visualJitterComments += 1;
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(visualJitterController.start({
    maxPosts: 2,
    likeEnabled: false,
    commentEnabled: true
  }).ok, true);
  const visualJitterCompleted = await waitFor(
    () => visualJitterController.status().state,
    (state) => state.status === "completed"
  );
  assert.deepEqual(visualJitterGeneratedFrom, [
    visualJitterPosts[0].identity_text,
    visualJitterPosts[2].identity_text
  ], "OCR jitter on the same avatar and stable body must not turn one post into two comment targets");
  assert.equal(visualJitterComments, 2);
  assert.equal(visualJitterScrolls, 2);
  assert.equal(visualJitterCompleted.processed_count, 2);
  assert.equal(visualJitterCompleted.commented_count, 2);

  const commentSkipThenSuccessRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-comment-skip-then-success-"));
  const skipThenSuccessFingerprints = ["6".repeat(64), "7".repeat(64)];
  let skipThenSuccessObservation = 0;
  let skipThenSuccessDryRuns = 0;
  let skipThenSuccessComments = 0;
  const skipThenSuccessEvents = [];
  const skipThenSuccessStates = [];
  const commentSkipThenSuccessController = createMomentsCampaignController({
    baseDir: commentSkipThenSuccessRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "comment-skip-owner" } }),
      release: () => undefined
    },
    logger: {
      event: (module, event, details, options) => {
        skipThenSuccessEvents.push({ module, event, details, options });
      }
    },
    emit: (state) => skipThenSuccessStates.push(state),
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    generateComment: async () => ({ comment: "一条新的测试评论" }),
    runStep: async (args) => {
      if (args[0] === "moments-expand-full-text") {
        return { ok: true, status: "not_present", expanded: false, real_action_attempted: false };
      }
      if (args[0] === "moments-dry-run") {
        const fingerprint = skipThenSuccessFingerprints[Math.min(skipThenSuccessDryRuns, 1)];
        skipThenSuccessDryRuns += 1;
        skipThenSuccessObservation += 1;
        return {
          ok: true,
          post_snapshot: {
            observation_id: fingerprint,
            post_fingerprint: fingerprint,
            identity_text: `测试帖子 ${skipThenSuccessObservation}`
          },
          plan: { visible_post_count: 1 }
        };
      }
      skipThenSuccessComments += 1;
      if (skipThenSuccessComments === 1) {
        return {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_comment_draft_close_unverified",
          primary_reason: "moments_comment_send_button_ambiguous",
          cleanup_reason: "moments_comment_draft_close_unverified",
          stage: "draft_written",
          verification_mode: "green_component_geometry",
          previous_status: "outcome_unknown",
          real_action_attempted: false,
          diagnostics: {
            composer_completed: true,
            send_button_count: 2
          }
        };
      }
      return {
        ok: true,
        status: "verified",
        real_action_attempted: true
      };
    }
  });
  assert.equal(commentSkipThenSuccessController.start({
    maxPosts: 1,
    likeEnabled: false,
    commentEnabled: true
  }).ok, true);
  const commentSkipThenSuccess = await waitFor(
    () => commentSkipThenSuccessController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(commentSkipThenSuccess.processed_count, 2);
  assert.equal(commentSkipThenSuccess.commented_count, 1);
  assert.equal(commentSkipThenSuccess.comment_skipped_count, 1);
  assert.equal(skipThenSuccessComments, 2, "an already-commented post must not consume the requested success target");
  const skipCommentEvents = skipThenSuccessEvents.filter(({ event }) => event === "campaign.comment_finished");
  assert.equal(skipCommentEvents.length, 2);
  assert.equal(skipCommentEvents[0].details.reason, "moments_comment_send_button_ambiguous");
  assert.equal(skipCommentEvents[0].details.primary_reason, "moments_comment_send_button_ambiguous");
  assert.equal(skipCommentEvents[0].details.cleanup_reason, "moments_comment_draft_close_unverified");
  assert.equal(skipCommentEvents[0].details.stage, "draft_written");
  assert.equal(skipCommentEvents[0].details.verification_mode, "green_component_geometry");
  assert.equal(skipCommentEvents[0].details.real_action_attempted, false);
  assert.deepEqual(skipCommentEvents[0].details.diagnostics, {
    composer_completed: true,
    send_button_count: 2
  });
  assert.equal(
    skipThenSuccessStates.some((state) => state.last_comment_skip_reason === "moments_comment_send_button_ambiguous"),
    true,
    "a skipped comment should remain visible in floating progress after the task advances",
  );

  const commentUnknownRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-comment-outcome-unknown-"));
  const unknownFingerprint = "8".repeat(64);
  const unknownSendClickedAt = "2026-07-28T11:00:00.000Z";
  const unknownEvents = [];
  let unknownCommentCalls = 0;
  const commentUnknownController = createMomentsCampaignController({
    baseDir: commentUnknownRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "comment-unknown-owner" } }),
      release: () => undefined
    },
    logger: {
      event: (module, event, details, options) => {
        unknownEvents.push({ module, event, details, options });
      }
    },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    generateComment: async () => ({ comment: "一条结果未知测试评论" }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        return {
          ok: true,
          post_snapshot: {
            observation_id: unknownFingerprint,
            post_fingerprint: unknownFingerprint,
            identity_text: "结果未知测试帖子"
          },
          plan: { visible_post_count: 1 }
        };
      }
      unknownCommentCalls += 1;
      return {
        ok: false,
        status: "outcome_unknown",
        blocked_reason: "moments-comment_outcome_unknown",
        primary_reason: "moments_comment_post_send_unverified",
        cleanup_reason: "moments_comment_draft_close_unverified",
        stage: "send_clicked",
        send_clicked_at: unknownSendClickedAt,
        verification_mode: "post_send_state_transition",
        real_action_attempted: true,
        diagnostics: {
          send_button_clicked: true,
          composer_completed: false
        }
      };
    }
  });
  assert.equal(commentUnknownController.start({
    maxPosts: 1,
    likeEnabled: false,
    commentEnabled: true
  }).ok, true);
  const commentUnknown = await waitFor(
    () => commentUnknownController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(commentUnknown.last_reason, "moments_comment_post_send_unverified");
  assert.equal(unknownCommentCalls, 1, "an attempted send with unknown outcome must pause without retry");
  const unknownFinished = unknownEvents.find(({ event }) => event === "campaign.comment_finished");
  assert.equal(unknownFinished.details.reason, "moments_comment_post_send_unverified");
  assert.equal(unknownFinished.details.primary_reason, "moments_comment_post_send_unverified");
  assert.equal(unknownFinished.details.cleanup_reason, "moments_comment_draft_close_unverified");
  assert.equal(unknownFinished.details.stage, "send_clicked");
  assert.equal(unknownFinished.details.send_clicked_at, unknownSendClickedAt);
  assert.equal(unknownFinished.details.verification_mode, "post_send_state_transition");
  assert.equal(unknownFinished.details.real_action_attempted, true);

  const aiFailureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-ai-failure-"));
  const aiFailureController = createMomentsCampaignController({
    baseDir: aiFailureRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "ai-failure-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    generateComment: async () => {
      const error = new Error("temporary failure");
      error.code = "AI_REQUEST_TIMEOUT";
      throw error;
    },
    runStep: async () => ({
      ok: true,
      post_snapshot: {
        observation_id: "e".repeat(64),
        post_fingerprint: "e".repeat(64),
        identity_text: "一条测试帖子"
      },
      plan: { visible_post_count: 1 }
    })
  });
  assert.equal(aiFailureController.start({
    maxPosts: 1,
    likeEnabled: false,
    commentEnabled: true
  }).ok, true);
  const aiFailureCompleted = await waitFor(
    () => aiFailureController.status().state,
    (state) => state.status === "partial"
  );
  assert.equal(aiFailureCompleted.processed_count, 1);
  assert.equal(aiFailureCompleted.commented_count, 0);
  assert.equal(aiFailureCompleted.comment_skipped_count, 1);
  assert.equal(aiFailureCompleted.skipped_count, 1);
  assert.equal(aiFailureCompleted.last_reason, "no_progress");

  const crossedStatusRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-crossed-status-"));
  const crossedStatusFingerprint = "9".repeat(64);
  const crossedStatusController = createMomentsCampaignController({
    baseDir: crossedStatusRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "crossed-status-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    generateComment: async () => ({ comment: "crossed status test" }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        return {
          ok: true,
          post_snapshot: {
            observation_id: crossedStatusFingerprint,
            post_fingerprint: crossedStatusFingerprint,
            identity_text: "crossed status post"
          },
          plan: { visible_post_count: 1 }
        };
      }
      return {
        ok: true,
        status: "outcome_unknown",
        real_action_attempted: true,
        primary_reason: "moments_comment_post_send_unverified"
      };
    }
  });
  assert.equal(crossedStatusController.start({
    maxPosts: 1,
    likeEnabled: false,
    commentEnabled: true
  }).ok, true);
  const crossedStatusPaused = await waitFor(
    () => crossedStatusController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(crossedStatusPaused.commented_count, 0);
  assert.equal(crossedStatusPaused.completed_post_count, 0);
  assert.equal(crossedStatusPaused.last_reason, "moments_comment_post_send_unverified");

  const combinedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-combined-per-post-"));
  const combinedFingerprints = ["a".repeat(64), "b".repeat(64)];
  let combinedDryRuns = 0;
  let combinedLikeCalls = 0;
  let combinedCommentCalls = 0;
  let combinedScrolls = 0;
  const combinedController = createMomentsCampaignController({
    baseDir: combinedRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "combined-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => {
      combinedScrolls += 1;
      return combinedScrolls === 1 ? { ok: true } : { ok: false, reason: "combined_test_end" };
    },
    generateComment: async () => ({ comment: "combined mode test" }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        const fingerprint = combinedFingerprints[Math.min(combinedDryRuns, 1)];
        combinedDryRuns += 1;
        return {
          ok: true,
          post_snapshot: {
            observation_id: fingerprint,
            post_fingerprint: fingerprint,
            identity_text: `combined post ${fingerprint[0]}`
          },
          plan: { visible_post_count: 1 }
        };
      }
      if (args[0] === "moments-like") {
        combinedLikeCalls += 1;
        return combinedLikeCalls === 1
          ? { ok: true, status: "verified", no_op: false, real_action_attempted: true }
          : {
            ok: false,
            status: "blocked",
            blocked_reason: "moments_like_menu_not_found",
            real_action_attempted: false
          };
      }
      combinedCommentCalls += 1;
      return combinedCommentCalls === 1
        ? {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_comment_open_blocked",
          real_action_attempted: false
        }
        : { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(combinedController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: true
  }).ok, true);
  const combinedCompleted = await waitFor(
    () => combinedController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(combinedCompleted.liked_count, 1);
  assert.equal(combinedCompleted.commented_count, 1);
  assert.equal(combinedCompleted.completed_post_count, 1);
  assert.equal(combinedCompleted.last_reason, "target_count_reached");

  const workflowYieldRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-workflow-yield-"));
  const workflowYieldFingerprints = ["f".repeat(64), "g".repeat(64), "i".repeat(64), "h".repeat(64)];
  const continuousPostText = "workshop maintenance training and practical equipment installation";
  let workflowOpenCalls = 0;
  let workflowScrollCalls = 0;
  let workflowYieldDryRuns = 0;
  let workflowYieldLikeCalls = 0;
  let workflowYieldCommentCalls = 0;
  const workflowYieldController = createMomentsCampaignController({
    baseDir: workflowYieldRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "workflow-yield-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => { workflowOpenCalls += 1; return STANDALONE_OPEN_RESULT; },
    scrollMoments: async () => { workflowScrollCalls += 1; return { ok: true }; },
    generateComment: async () => ({ comment: "workflow comment test" }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        const fingerprint = workflowYieldFingerprints[Math.min(workflowYieldDryRuns, 3)];
        workflowYieldDryRuns += 1;
        return {
          ok: true,
          window: STANDALONE_OPEN_RESULT,
          post_snapshot: {
            observation_id: fingerprint,
            post_fingerprint: fingerprint,
            identity_text: fingerprint[0] === "g" ? continuousPostText
              : fingerprint[0] === "i" ? `additional visible introduction ${continuousPostText}` : `workflow post ${fingerprint[0]}`,
            source: "visual:mmui",
            avatar_hash: (fingerprint[0] === "i" ? "b" : "a").repeat(64)
          },
          plan: { visible_post_count: 1 }
        };
      }
      if (args[0] === "moments-like") {
        workflowYieldLikeCalls += 1;
        return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
      }
      assert.equal(args[0], "moments-comment");
      workflowYieldCommentCalls += 1;
      assert.equal(workflowYieldController.workflowProgress(workflowTask).liked, workflowYieldLikeCalls,
        "verified likes must be visible before the comment finishes");
      if (workflowYieldCommentCalls === 1) {
        return {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_comment_send_button_ambiguous",
          primary_reason: "moments_comment_send_button_ambiguous",
          verification_mode: "green_component_geometry",
          previous_status: "outcome_unknown",
          stage: "draft_written",
          cleanup_reason: "moments_comment_send_button_ambiguous",
          real_action_attempted: false
        };
      }
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  const workflowTask = {
    id: "workflow-yield-task",
    payload: {
      maxPosts: 2,
      likeEnabled: true,
      commentEnabled: true
    },
    occurrenceDate: "2026-09-02"
  };
  const workflowYieldFirst = await workflowYieldController.runWorkflowStep(
    workflowTask,
    { isEnabled: () => true }
  );
  assert.equal(workflowYieldFirst.status, "completed");
  const workflowYieldFirstState = workflowYieldController.status().state;
  assert.equal(workflowYieldFirstState.status, "completed");
  assert.equal(workflowYieldFirstState.last_reason, "target_count_reached");
  assert.equal(workflowYieldFirstState.processed_count, 3);
  assert.equal(workflowYieldFirstState.new_completed_post_count, 2);
  assert.equal(workflowYieldFirstState.completed_post_count, 2);
  assert.equal(workflowYieldFirstState.comment_skipped_count, 1);
  assert.equal(workflowYieldFirstState.commented_count, 2);
  assert.equal(workflowYieldFirstState.liked_count, 2, "total likes must never exceed max_posts");

  const workflowYieldSecond = await workflowYieldController.runWorkflowStep(
    workflowTask,
    { isEnabled: () => true }
  );
  assert.equal(workflowYieldSecond.status, "completed");
  const workflowYieldSecondState = workflowYieldController.status().state;
  assert.equal(workflowYieldSecondState.status, "completed");
  assert.equal(workflowYieldSecondState.last_reason, "target_count_reached");
  assert.equal(workflowYieldSecond.progress.scanned, 3);
  assert.equal(workflowYieldSecondState.new_completed_post_count, 2);
  assert.equal(workflowYieldSecondState.completed_post_count, 2);
  assert.equal(workflowYieldSecond.progress.skipped, 1);
  assert.equal(workflowYieldSecond.progress.commented, 2);
  assert.equal(workflowYieldSecond.progress.liked, 2);
  assert.equal(workflowYieldController.workflowProgress(workflowTask).liked, 2, "persist cumulative results during one continuous batch");
  assert.equal(workflowYieldDryRuns, 4);
  assert.equal(workflowYieldLikeCalls, 2);
  assert.equal(workflowYieldCommentCalls, 3, "a larger OCR crop of the completed post must not cause another comment");
  assert.equal(workflowOpenCalls, 1, "one batch must open Moments only once");
  assert.equal(workflowScrollCalls, 3, "skip the old post and keep scrolling without yielding to chat");

  // An old state with the legacy daily timer enabled must not re-arm it when
  // the workflow owns scheduling and the user pauses or stops.
  const legacyDailyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-legacy-daily-"));
  fs.writeFileSync(path.join(legacyDailyRoot, "state.json"), JSON.stringify({ moments_daily_automation: { enabled: true, start_time: "09:00", target: 5 } }));
  let legacyDailyTimers = 0;
  const legacyDaily = createMomentsCampaignController({
    baseDir: legacyDailyRoot, workflowManaged: true,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "legacy-daily" } }), release: () => undefined },
    logger: { event: () => undefined },
    schedule: () => { legacyDailyTimers += 1; return 1; }, cancelSchedule: () => undefined
  });
  legacyDaily.initialize();
  legacyDaily.pause();
  legacyDaily.stop();
  assert.equal(legacyDailyTimers, 0, "workflow-managed Moments must not re-arm the legacy daily timer");

  async function checkUnknownWorkflowStop(lastReason) {
    const unknownRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-unknown-workflow-"));
    const momentsDir = path.join(unknownRoot, "moments");
    const moments = createMomentsCampaignController({
      baseDir: momentsDir,
      workflowManaged: true,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "unknown-owner" } }), release: () => undefined },
      logger: { event: () => undefined }
    });
    let replyCalls = 0;
    const workflow = createWechatWorkflowController({
      rootDir: unknownRoot,
      autoReplyDir: path.join(unknownRoot, "reply"),
      activeTouchDir: path.join(unknownRoot, "touch"),
      momentsDir,
      getAccount: () => "test-account",
      autoSchedule: false,
      reply: {
        prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
        runWorkflowStep: async () => { replyCalls += 1; return { handled: false }; }
      },
      executors: { interact: moments }
    });
    await workflow.addRecipients(["reply-contact"]);
    await workflow.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
    const payload = { maxPosts: 1, likeEnabled: true, commentEnabled: false };
    const added = await workflow.addTask({ type: "interact", payload });
    const progressDir = path.join(momentsDir, "planned_runs", added.task.id);
    fs.mkdirSync(progressDir, { recursive: true });
    fs.writeFileSync(path.join(progressDir, `${added.task.occurrenceDate}.json`), JSON.stringify({
      done: 0,
      processed_posts: [],
      in_flight: null,
      outcome_unknown: true,
      last_reason: lastReason
    }));
    const rawResult = await moments.runWorkflowStep({ ...added.task, payload }, { isEnabled: () => true });
    assert.equal(rawResult.reasonCode, "moments_interaction_outcome_unknown");
    assert.equal(rawResult.diagnosticReason, lastReason);
    assert.equal(rawResult.requiresGlobalAttention, true);
    await workflow.start();
    await workflow.tick();
    // Unattended: the interaction with an unknown outcome is skipped (never redone) and the run goes on.
    assert.equal(workflow.status().enabled, true, "an unknown Moments outcome no longer stops the whole workflow");
    assert.equal(workflow.status().tasks.find((task) => task.id === added.task.id).status, "needs_attention");
    await workflow.tick();
    assert.equal(replyCalls, 1, "automatic reply continues after the skipped interaction");
    await workflow.dispose();
    moments.dispose();
    fs.rmSync(unknownRoot, { recursive: true, force: true });
  }

  await checkUnknownWorkflowStop("moments_no_new_posts");
  await checkUnknownWorkflowStop("executor_specific_unknown_detail");

  const forcedGlobalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-forced-global-attention-"));
  let forcedGlobalReplyCalls = 0;
  const forcedGlobal = createWechatWorkflowController({
    rootDir: forcedGlobalRoot,
    autoReplyDir: path.join(forcedGlobalRoot, "reply"),
    activeTouchDir: path.join(forcedGlobalRoot, "touch"),
    momentsDir: path.join(forcedGlobalRoot, "moments"),
    getAccount: () => "test-account",
    autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { forcedGlobalReplyCalls += 1; return { handled: false }; }
    },
    executors: { interact: {
      prepareWorkflowTask: (_id, payload) => ({ payload }),
      runWorkflowStep: async (task) => ({
        status: "needs_attention",
        reasonCode: "moments_no_new_posts",
        error: "diagnostic text",
        requiresGlobalAttention: true,
        progress: task.progress
      })
    } }
  });
  await forcedGlobal.addRecipients(["reply-contact"]);
  await forcedGlobal.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await forcedGlobal.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await forcedGlobal.start();
  await forcedGlobal.tick();
  // Unattended: a task-level failure never stops the run, whatever flag the executor sets...
  assert.equal(forcedGlobal.status().enabled, true, "a task failure is skipped even when flagged global");
  await forcedGlobal.tick();
  assert.equal(forcedGlobalReplyCalls, 1);
  await forcedGlobal.dispose();
  // ...only a WeChat account problem still stops everything.
  const accountRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-account-stop-"));
  let accountReplyCalls = 0;
  const accountStop = createWechatWorkflowController({
    rootDir: accountRoot, autoReplyDir: path.join(accountRoot, "reply"), activeTouchDir: path.join(accountRoot, "touch"),
    momentsDir: path.join(accountRoot, "moments"), getAccount: () => "test-account", autoSchedule: false,
    reply: { prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { accountReplyCalls += 1; return { handled: false }; } },
    executors: { interact: { prepareWorkflowTask: (_id, payload) => ({ payload }),
      runWorkflowStep: async (task) => ({ status: "needs_attention", reasonCode: "workflow_account_changed", error: "account", progress: task.progress }) } }
  });
  await accountStop.addRecipients(["reply-contact"]);
  await accountStop.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await accountStop.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await accountStop.start();
  await accountStop.tick();
  assert.equal(accountStop.status().enabled, false, "a changed WeChat account stops the whole run");
  await accountStop.tick();
  assert.equal(accountReplyCalls, 0, "nothing runs on a different WeChat account");
  await accountStop.dispose();
  fs.rmSync(accountRoot, { recursive: true, force: true });
  fs.rmSync(forcedGlobalRoot, { recursive: true, force: true });

  const emptyScanRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-empty-scan-"));
  let emptyScanFingerprint = "e".repeat(64);
  const emptyScanController = createMomentsCampaignController({
    baseDir: emptyScanRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "empty-scan-owner" } }), release: () => undefined },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true }),
    runStep: async (args) => args[0] === "moments-dry-run"
      ? {
          ok: true,
          window: STANDALONE_OPEN_RESULT,
          post_snapshot: {
            ...firstReadingFrame,
            observation_id: emptyScanFingerprint,
            post_fingerprint: emptyScanFingerprint,
            identity_text: `empty scan ${emptyScanFingerprint[0]}`,
            stable_anchor_text: `empty scan ${emptyScanFingerprint[0]}`
          },
          plan: { visible_post_count: 1 }
        }
      : { ok: true, status: "verified", no_op: false, real_action_attempted: true }
  });
  const emptyScanTask = {
    type: "interact",
    payload: { maxPosts: 3, likeEnabled: true, commentEnabled: false }
  };
  let emptyScanClock = new Date(2026, 8, 2, 12, 0, 0);
  const emptyScanWorkflowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-empty-scan-workflow-"));
  const emptyScanWorkflow = createWechatWorkflowController({
    rootDir: emptyScanWorkflowRoot,
    autoReplyDir: path.join(emptyScanWorkflowRoot, "reply"),
    activeTouchDir: path.join(emptyScanWorkflowRoot, "touch"),
    momentsDir: emptyScanRoot,
    now: () => emptyScanClock,
    getAccount: () => "test-account",
    autoSchedule: false,
    executors: { interact: emptyScanController }
  });
  await emptyScanWorkflow.setReplyEnabled(false);
  const emptyScanAdded = await emptyScanWorkflow.addTask(emptyScanTask);
  await emptyScanWorkflow.start();
  await emptyScanWorkflow.tick();
  assert.equal(emptyScanWorkflow.status().tasks[0].status, "pending");
  await emptyScanWorkflow.tick();
  assert.equal(emptyScanWorkflow.status().tasks[0].status, "pending");
  await emptyScanWorkflow.tick();
  assert.equal(emptyScanWorkflow.status().tasks[0].status, "pending");
  await emptyScanWorkflow.tick();
  const completedEmptyScan = emptyScanWorkflow.status().tasks[0];
  assert.equal(completedEmptyScan.status, "completed", "three consecutive scans without new content must finish this interaction run");
  const emptyScanFile = path.join(emptyScanRoot, "planned_runs", emptyScanAdded.task.id, `${emptyScanAdded.task.occurrenceDate}.json`);
  assert.equal(JSON.parse(fs.readFileSync(emptyScanFile, "utf8")).empty_steps, 3);
  await emptyScanWorkflow.dispose();

  const directInteractionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-direct-interaction-"));
  const directInteractionFingerprint = "c".repeat(64);
  const directInteractionDryRuns = [];
  let directInteractionLikes = 0;
  let directInteractionComments = 0;
  const directInteractionController = createMomentsCampaignController({
    baseDir: directInteractionRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "direct-interaction-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    generateComment: async ({ postText }) => {
      assert.equal(postText, "visible partial context is enough to comment");
      return { comment: "direct interaction comment" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        directInteractionDryRuns.push(args);
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            observation_id: directInteractionFingerprint,
            post_fingerprint: directInteractionFingerprint,
            identity_text: "visible partial context is enough to comment"
          },
          plan: { visible_post_count: 1 }
        };
      }
      const observationIdIndex = args.indexOf("--observation-id");
      assert.equal(args[observationIdIndex + 1], directInteractionFingerprint);
      if (args[0] === "moments-like") {
        directInteractionLikes += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-comment");
      directInteractionComments += 1;
      return { ok: true, status: "verified", real_action_attempted: true };
    }
  });
  assert.equal(directInteractionController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: true
  }).ok, true);
  const directInteractionDone = await waitFor(
    () => directInteractionController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(directInteractionDone.liked_count, 1);
  assert.equal(directInteractionDone.commented_count, 1);
  assert.equal(directInteractionLikes, 1);
  assert.equal(directInteractionComments, 1);
  assert.equal(directInteractionDryRuns.length, 1, "a visible post and menu must be observed once before direct interaction");
  assert.equal(directInteractionDryRuns[0].includes("--comment-enabled"), true);
  assert.equal(directInteractionDryRuns[0].includes("--comment-intent-only"), true);
  assert.equal(directInteractionDryRuns[0].includes("--allow-body-only"), true);
  assert.equal(directInteractionDryRuns[0].includes("--target-post-fingerprint"), false);

  const partialAlignmentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-partial-alignment-limit-"));
  let partialAlignmentScans = 0;
  let partialAlignmentScrolls = 0;
  const partialAlignmentController = createMomentsCampaignController({
    baseDir: partialAlignmentRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "partial-alignment-owner" } }),
      release: () => undefined
    },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => {
      partialAlignmentScrolls += 1;
      return { ok: true };
    },
    runStep: async (args) => {
      if (args[0] !== "moments-dry-run") {
        return {
          ok: false,
          status: "blocked",
          blocked_reason: "moments_menu_not_found",
          real_action_attempted: false
        };
      }
      partialAlignmentScans += 1;
      const fingerprint = String(partialAlignmentScans).padStart(64, "0");
      return {
        ok: true,
        post_snapshot: {
          observation_id: fingerprint,
          post_fingerprint: fingerprint,
          identity_text: "partial visible post"
        },
        plan: { visible_post_count: 1, target_partial_visible: true }
      };
    }
  });
  assert.equal(partialAlignmentController.start({ maxPosts: 11 }).ok, true);
  const partialAlignmentDone = await waitFor(
    () => partialAlignmentController.status().state,
    (state) => state.status === "partial"
  );
  assert.equal(partialAlignmentDone.processed_count, 2);
  assert.equal(partialAlignmentScans, 2);
  assert.equal(partialAlignmentScrolls, 1);
  assert.equal(partialAlignmentDone.last_reason, "no_progress");

  const visibleTextMissingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-visible-text-missing-"));
  let visibleTextMissingScans = 0;
  let visibleTextMissingScrolls = 0;
  let visibleTextMissingLikes = 0;
  let visibleTextMissingComments = 0;
  const textMissingSnapshot = {
    observation_id: "e".repeat(64),
    post_fingerprint: "e".repeat(64),
    source: "visual:interaction_anchor",
    structure_verified: true,
    interaction_only: true,
    identity_text: "interaction-anchor:first-post",
    stable_anchor_text: "",
    avatar_hash: "e".repeat(64),
    bounds: { left: 400, top: 200, width: 500, height: 420 },
    menu_bounds: { left: 840, top: 560, width: 40, height: 28 },
    avatar_bounds: { left: 410, top: 220, width: 48, height: 48 }
  };
  const secondTextMissingSnapshot = {
    ...textMissingSnapshot,
    observation_id: "d".repeat(64),
    post_fingerprint: "d".repeat(64),
    identity_text: "interaction-anchor:second-post",
    avatar_hash: "d".repeat(64),
    bounds: { left: 400, top: 180, width: 500, height: 420 },
    menu_bounds: { left: 840, top: 540, width: 40, height: 28 },
    avatar_bounds: { left: 410, top: 200, width: 48, height: 48 }
  };
  const nextVisibleSnapshot = {
    observation_id: "f".repeat(64),
    post_fingerprint: "f".repeat(64),
    source: "visual:windows_media_ocr",
    structure_verified: true,
    identity_text: "next author shared a complete cleaning robot field report",
    stable_anchor_text: "next author cleaning robot field report",
    avatar_hash: "f".repeat(64),
    bounds: { left: 400, top: 180, width: 500, height: 420 },
    menu_bounds: { left: 840, top: 540, width: 40, height: 28 },
    avatar_bounds: { left: 410, top: 200, width: 48, height: 48 }
  };
  const visibleTextMissingController = createMomentsCampaignController({
    baseDir: visibleTextMissingRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "visible-text-missing-owner" } }),
      release: () => undefined
    },
    openMoments: async () => INTEGRATED_OPEN_RESULT,
    scrollMoments: async () => {
      visibleTextMissingScrolls += 1;
      return { ok: true, delta: -480 };
    },
    generateComment: async ({ postText }) => {
      assert.equal(postText, nextVisibleSnapshot.identity_text);
      return { comment: "next-post-only comment" };
    },
    runStep: async (args) => {
      if (args[0] === "moments-like") {
        visibleTextMissingLikes += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      if (args[0] === "moments-comment") {
        visibleTextMissingComments += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-dry-run");
      const snapshots = [textMissingSnapshot, secondTextMissingSnapshot, nextVisibleSnapshot];
      const postSnapshot = snapshots[Math.min(visibleTextMissingScans, snapshots.length - 1)];
      visibleTextMissingScans += 1;
      return {
        ok: true,
        window: { ...INTEGRATED_OBSERVED_WINDOW, renderPaneBounds: { ...INTEGRATED_OBSERVED_WINDOW.renderPaneBounds, height: 900 } },
        post_snapshot: postSnapshot,
        plan: { visible_post_count: 1 }
      };
    }
  });
  assert.equal(visibleTextMissingController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: true
  }).ok, true);
  const visibleTextMissingDone = await waitFor(
    () => visibleTextMissingController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(visibleTextMissingDone.processed_count, 3);
  assert.equal(visibleTextMissingDone.liked_count, 1, "missing comment text must not block the current like, while total likes stay capped at max_posts");
  assert.equal(visibleTextMissingDone.comment_skipped_count, 2);
  assert.equal(visibleTextMissingDone.commented_count, 1);
  assert.equal(visibleTextMissingLikes, 1);
  assert.equal(visibleTextMissingComments, 1);
  assert.equal(visibleTextMissingScans, 3);
  assert.equal(visibleTextMissingScrolls, 2);

  const foregroundRecoveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-foreground-recovery-"));
  const foregroundRecoveryEvents = [];
  const foregroundOpenCalls = [];
  let foregroundObservationCalls = 0;
  let foregroundLikeCalls = 0;
  const foregroundRecoveryController = createMomentsCampaignController({
    baseDir: foregroundRecoveryRoot,
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: "foreground-recovery-owner" } }),
      release: () => undefined
    },
    logger: {
      event: (module, event, details) => foregroundRecoveryEvents.push({ module, event, details })
    },
    openMoments: async (options) => {
      foregroundOpenCalls.push(options);
      return INTEGRATED_OPEN_RESULT;
    },
    scrollMoments: async () => ({ ok: true, delta: -480 }),
    runStep: async (args) => {
      if (args[0] === "moments-dry-run") {
        foregroundObservationCalls += 1;
        if (foregroundObservationCalls === 1) {
          return { ok: false, reason: "moments_window_not_foreground" };
        }
        return {
          ok: true,
          window: INTEGRATED_OBSERVED_WINDOW,
          post_snapshot: {
            observation_id: "9".repeat(64),
            post_fingerprint: "9".repeat(64),
            identity_text: "foreground recovery test post"
          },
          plan: { visible_post_count: 1 }
        };
      }
      assert.equal(args[0], "moments-like");
      foregroundLikeCalls += 1;
      return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
    }
  });
  assert.equal(foregroundRecoveryController.start({
    maxPosts: 1,
    likeEnabled: true,
    commentEnabled: false
  }).ok, true);
  const foregroundRecoveryDone = await waitFor(
    () => foregroundRecoveryController.status().state,
    (state) => state.status === "completed"
  );
  assert.equal(foregroundRecoveryDone.completed_post_count, 1);
  assert.equal(foregroundObservationCalls, 2);
  assert.equal(foregroundLikeCalls, 1);
  assert.equal(foregroundOpenCalls.length, 2);
  assert.deepEqual(foregroundOpenCalls[1].expectedWindow, INTEGRATED_OPEN_RESULT);
  assert.equal(
    foregroundRecoveryEvents.some(({ event, details }) => event === "campaign.foreground_recovered"
      && details.reason === "moments_window_not_foreground"),
    true
  );

  const rejectedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-rejected-"));
  const rejectedEvents = [];
  const rejectedController = createMomentsCampaignController({
    baseDir: rejectedRoot,
    coordinator: {
      acquire: () => ({ ok: false, error: "invalid_runtime_state" })
    },
    logger: {
      event: (module, event, details) => rejectedEvents.push({ module, event, details })
    }
  });
  const rejected = rejectedController.start({ maxPosts: 1 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "invalid_runtime_state");
  assert.equal(rejectedEvents[0].module, "moments");
  assert.equal(rejectedEvents[0].event, "campaign.start_rejected");
  assert.equal(rejectedEvents[0].details.reason, "invalid_runtime_state");

  const retryTask = { id: "11111111-1111-4111-8111-111111111111", occurrenceDate: "2026-09-03" };
  const retryDir = path.join(rejectedRoot, "planned_runs", retryTask.id);
  fs.mkdirSync(retryDir, { recursive: true });
  const retryFile = path.join(retryDir, "2026-09-03.json");
  const untouched = { done: 0, processed_posts: [], in_flight: null,
    metrics: { processed_count: 0, liked_count: 0, commented_count: 0 } };
  for (const [patch, expected] of [[{}, true], [{ in_flight: "post" }, false],
    [{ outcome_unknown: true }, false], [{ processed_posts: ["post"] }, false],
    [{ metrics: {} }, false], [{ metrics: { ...untouched.metrics, liked_count: 1 } }, false]]) {
    fs.writeFileSync(retryFile, JSON.stringify({ ...untouched, ...patch }));
    assert.equal(rejectedController.canRetryWorkflowTask(retryTask), expected);
  }

  // Unexpected finish reasons trigger error-level logging for automatic capsule capture, while user pauses stay warn.
  const capsuleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-capsule-"));
  const capsuleEvents = [];
  const capsuleController = createMomentsCampaignController({
    baseDir: capsuleRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "owner" } }), release: () => undefined },
    logger: { event: (_module, event, details, options) => capsuleEvents.push({ event, level: options?.level, code: options?.code, reason: details?.reason }) },
    openMoments: async () => ({ ok: false, reason: "moments_window_not_found" })
  });
  assert.equal(capsuleController.start({ maxPosts: 1 }).ok, true);
  await waitFor(() => capsuleController.status().state, (state) => !["running", "starting"].includes(state.status));
  const abnormalFinish = capsuleEvents.find((entry) => entry.event === "campaign.paused" && entry.reason === "moments_window_not_found");
  assert.ok(abnormalFinish && abnormalFinish.level === "error" && abnormalFinish.code === "moments_window_not_found",
    "abnormal moments stop must emit error level with code for capsule upload");

  // Regression (a1): like_enabled + comment_enabled + max_posts: 5 while generateComment throws every time
  // must never exceed max_posts likes and must pause cleanly on consecutive AI comment failures.
  const aiCircuitRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-ai-circuit-"));
  const aiCircuitEvents = [];
  let aiCircuitPostIndex = 0;
  let aiCircuitLikes = 0;
  let aiCircuitComments = 0;
  let aiCircuitGenerateCalls = 0;
  const aiCircuitController = createMomentsCampaignController({
    baseDir: aiCircuitRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "ai-circuit-owner" } }), release: () => undefined },
    logger: { event: (_module, event, details, options) => aiCircuitEvents.push({ event, details, level: options?.level, code: options?.code }) },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -480 }),
    generateComment: async () => {
      aiCircuitGenerateCalls += 1;
      const error = new Error("provider 503");
      error.code = "AI_PROVIDER_503";
      throw error;
    },
    runStep: async (args) => {
      if (args[0] === "moments-like") {
        aiCircuitLikes += 1;
        return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
      }
      if (args[0] === "moments-comment") {
        aiCircuitComments += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-dry-run");
      aiCircuitPostIndex += 1;
      const fp = aiCircuitPostIndex.toString(16).padStart(64, "a");
      return {
        ok: true,
        window: STANDALONE_OPEN_RESULT,
        post_snapshot: {
          observation_id: fp,
          post_fingerprint: fp,
          identity_text: `distinct post number ${aiCircuitPostIndex} with enough content for ai comment`
        },
        plan: { visible_post_count: 1 }
      };
    }
  });
  assert.equal(aiCircuitController.start({ maxPosts: 5, likeEnabled: true, commentEnabled: true }).ok, true);
  const aiCircuitDone = await waitFor(
    () => aiCircuitController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(aiCircuitDone.last_reason, "moments_comment_ai_consecutive_failures");
  assert.equal(aiCircuitDone.outcome_unknown, false);
  assert.ok(aiCircuitDone.liked_count <= 5, `likes (${aiCircuitDone.liked_count}) must never exceed max_posts (5)`);
  assert.equal(aiCircuitDone.liked_count, 2, "circuit breaker must trip on 3rd consecutive AI failure before liking 3rd post");
  assert.equal(aiCircuitLikes, 2);
  assert.equal(aiCircuitComments, 0);
  assert.equal(aiCircuitGenerateCalls, 3);
  const circuitBrokenEvent = aiCircuitEvents.find((entry) => entry.event === "campaign.comment_ai_circuit_broken");
  assert.ok(circuitBrokenEvent && circuitBrokenEvent.level === "error" && circuitBrokenEvent.code === "moments_comment_ai_consecutive_failures");

  // Regression (a2): max_posts: 1 with empty AI comment responses caps likes at 1 and still trips circuit breaker.
  const emptyAiRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-empty-ai-"));
  let emptyAiPostIndex = 0;
  let emptyAiLikes = 0;
  const emptyAiController = createMomentsCampaignController({
    baseDir: emptyAiRoot,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "empty-ai-owner" } }), release: () => undefined },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -480 }),
    generateComment: async () => ({ comment: "   " }),
    runStep: async (args) => {
      if (args[0] === "moments-like") {
        emptyAiLikes += 1;
        return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
      }
      assert.equal(args[0], "moments-dry-run");
      emptyAiPostIndex += 1;
      const fp = emptyAiPostIndex.toString(16).padStart(64, "b");
      return {
        ok: true,
        window: STANDALONE_OPEN_RESULT,
        post_snapshot: {
          observation_id: fp,
          post_fingerprint: fp,
          identity_text: `empty ai response post ${emptyAiPostIndex} with full text`
        },
        plan: { visible_post_count: 1 }
      };
    }
  });
  assert.equal(emptyAiController.start({ maxPosts: 1, likeEnabled: true, commentEnabled: true }).ok, true);
  const emptyAiDone = await waitFor(
    () => emptyAiController.status().state,
    (state) => state.status === "paused"
  );
  assert.equal(emptyAiDone.last_reason, "moments_comment_ai_consecutive_failures");
  assert.equal(emptyAiDone.liked_count, 1, "total likes must be hard-capped at max_posts even before circuit breaker trips");
  assert.equal(emptyAiLikes, 1);

  // Regression (a3): workflowContext bounded maxProcessedPosts cap terminates an infinite skipped feed cleanly.
  const workflowCapRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-wf-cap-"));
  let workflowCapPostIndex = 0;
  const workflowCapController = createMomentsCampaignController({
    baseDir: workflowCapRoot,
    workflowManaged: true,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "wf-cap-owner" } }), release: () => undefined },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async () => ({ ok: true, delta: -480 }),
    generateComment: async () => ({ comment: "should not be called on ads" }),
    runStep: async (args) => {
      assert.equal(args[0], "moments-dry-run");
      workflowCapPostIndex += 1;
      const fp = workflowCapPostIndex.toString(16).padStart(64, "c");
      return {
        ok: true,
        window: STANDALONE_OPEN_RESULT,
        post_snapshot: {
          observation_id: fp,
          post_fingerprint: fp,
          is_ad: true,
          identity_text: `sponsored ad post ${workflowCapPostIndex}`
        },
        plan: { visible_post_count: 1 }
      };
    }
  });
  const workflowCapResult = await workflowCapController.runWorkflowStep(
    { id: "workflow-cap-task", payload: { maxPosts: 2, likeEnabled: true, commentEnabled: true }, occurrenceDate: "2026-09-04" },
    { isEnabled: () => true }
  );
  assert.equal(workflowCapResult.status, "needs_attention");
  assert.equal(workflowCapResult.diagnosticReason, "moments_max_processed_reached");
  assert.equal(workflowCapController.status().state.liked_count, 0);
  assert.equal(workflowCapController.status().state.processed_count, 20);

  // Regression (b1): workflow pause (double-space) interrupts scrollMoments via shouldContinue.
  const workflowPauseScrollRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-wf-pause-scroll-"));
  let workflowPauseScrollEnabled = true;
  let scrollShouldContinueBeforePause = null;
  let scrollShouldContinueAfterPause = null;
  let pauseScrollPostIndex = 0;
  const workflowPauseScrollController = createMomentsCampaignController({
    baseDir: workflowPauseScrollRoot,
    workflowManaged: true,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "wf-pause-scroll-owner" } }), release: () => undefined },
    logger: { event: () => undefined },
    openMoments: async () => STANDALONE_OPEN_RESULT,
    scrollMoments: async (options) => {
      scrollShouldContinueBeforePause = options.shouldContinue();
      workflowPauseScrollEnabled = false;
      scrollShouldContinueAfterPause = options.shouldContinue();
      return { ok: false, reason: "scroll_cancelled" };
    },
    generateComment: async () => ({ comment: "workflow pause scroll comment" }),
    runStep: async (args) => {
      if (args[0] === "moments-like") {
        return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
      }
      if (args[0] === "moments-comment") {
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-dry-run");
      pauseScrollPostIndex += 1;
      const fp = pauseScrollPostIndex.toString(16).padStart(64, "d");
      return {
        ok: true,
        window: STANDALONE_OPEN_RESULT,
        post_snapshot: {
          observation_id: fp,
          post_fingerprint: fp,
          identity_text: `pause scroll test post ${pauseScrollPostIndex}`
        },
        plan: { visible_post_count: 1 }
      };
    }
  });
  const workflowPauseScrollResult = await workflowPauseScrollController.runWorkflowStep(
    { id: "workflow-pause-scroll-task", payload: { maxPosts: 2, likeEnabled: true, commentEnabled: true }, occurrenceDate: "2026-09-04" },
    { isEnabled: () => workflowPauseScrollEnabled }
  );
  assert.equal(scrollShouldContinueBeforePause, true, "scroll shouldContinue must be true while workflow is enabled");
  assert.equal(scrollShouldContinueAfterPause, false, "scroll shouldContinue must immediately return false when workflow pauses");
  assert.equal(workflowPauseScrollResult.status, "pending");
  assert.equal(workflowPauseScrollController.status().state.last_reason, "workflow_yielded");

  // Regression (b2): workflow pause during Like prevents opening the comment composer and yields cleanly.
  const workflowPauseBetweenRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moments-campaign-wf-pause-between-"));
  let workflowPauseBetweenEnabled = true;
  let pauseBetweenLikes = 0;
  let pauseBetweenComments = 0;
  let observedBody = "b".repeat(64);
  let observedAvatar = "a".repeat(64);
  let observedFingerprint = "5".repeat(64);
  let hungWindow = true, openCount = 0, responsePause;
  let hangAfterMenu = true;
  const workflowPauseBetweenController = createMomentsCampaignController({
    baseDir: workflowPauseBetweenRoot,
    workflowManaged: true,
    checkWechatResponse: require("./wechat-response-guard.cjs").createWechatResponseGuard({
      probe: () => hungWindow ? "hung" : "ready",
      pause: reason => { responsePause = betweenQueue.pause(reason); }
    }),
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "wf-pause-between-owner" } }), release: () => undefined },
    logger: { event: () => undefined },
    openMoments: async () => { openCount++; return STANDALONE_OPEN_RESULT; },
    scrollMoments: async () => ({ ok: true, delta: -480 }),
    generateComment: async () => ({ comment: "comment that must not be sent after pause" }),
    runStep: async (args) => {
      if (args[0] === "moments-like") {
        if (hangAfterMenu) {
          hangAfterMenu = false;
          hungWindow = true;
          return { ok: false, status: "blocked", blocked_reason: "moments_menu_label_not_found", real_action_attempted: false, retry_locked: false };
        }
        pauseBetweenLikes += 1;
        workflowPauseBetweenEnabled = false;
        return { ok: true, status: "verified", no_op: false, real_action_attempted: true };
      }
      if (args[0] === "moments-comment") {
        pauseBetweenComments += 1;
        return { ok: true, status: "verified", real_action_attempted: true };
      }
      assert.equal(args[0], "moments-dry-run");
      return {
        ok: true,
        window: STANDALONE_OPEN_RESULT,
        post_snapshot: {
          observation_id: "5".repeat(64),
          post_fingerprint: observedFingerprint,
          source: "visual:windows_media_ocr",
          structure_verified: true,
          body_hash: observedBody,
          avatar_hash: observedAvatar,
          identity_text: "post liked right as user pressed double space to pause"
        },
        plan: { visible_post_count: 1 }
      };
    }
  });
  const betweenQueue = createWechatWorkflowController({
    rootDir: workflowPauseBetweenRoot, momentsDir: workflowPauseBetweenRoot, autoSchedule: false,
    autoReplyDir: path.join(workflowPauseBetweenRoot, "reply"), activeTouchDir: path.join(workflowPauseBetweenRoot, "touch"),
    getAccount: () => "test-account", executors: { interact: workflowPauseBetweenController }
  });
  const betweenPayload = { maxPosts: 1, likeEnabled: true, commentEnabled: true };
  const betweenTask = { ...(await betweenQueue.addTask({ type: "interact", payload: betweenPayload })).task, payload: betweenPayload };
  await betweenQueue.start();
  await betweenQueue.tick();
  await responsePause;
  assert.equal(betweenQueue.status().phase, "paused");
  assert.equal(betweenQueue.status().tasks[0].status, "pending");
  assert.equal(betweenQueue.status().error, "微信暂时没有响应，任务已暂停，已确认的内容不会重发");
  assert.deepEqual([openCount, pauseBetweenLikes, pauseBetweenComments], [0, 0, 0]);
  hungWindow = false;
  await betweenQueue.start();
  await betweenQueue.tick();
  await responsePause;
  assert.equal(betweenQueue.status().phase, "paused");
  assert.equal(betweenQueue.status().tasks[0].status, "pending");
  assert.equal(pauseBetweenComments, 0, "even a failed like must recheck before commenting");
  assert.equal(openCount, 1);
  hungWindow = false;
  const workflowPauseBetweenResult = await workflowPauseBetweenController.runWorkflowStep(
    betweenTask,
    { isEnabled: () => workflowPauseBetweenEnabled }
  );
  assert.equal(pauseBetweenLikes, 1);
  assert.equal(pauseBetweenComments, 0, "pausing during Like must prevent Comment from running");
  assert.equal(workflowPauseBetweenResult.status, "pending", "yielding between Like and Comment must not leave in_flight / outcome_unknown");
  assert.equal(workflowPauseBetweenController.status().state.last_reason, "workflow_yielded");
  assert.equal(workflowPauseBetweenController.status().state.outcome_unknown, false);
  assert.equal(workflowPauseBetweenController.status().state.liked_count, 1);
  assert.equal(workflowPauseBetweenController.status().state.commented_count, 0);
  workflowPauseBetweenEnabled = true;
  const resumeBetween = async () => {
    await betweenQueue.start();
    await betweenQueue.tick();
    return betweenQueue.status().tasks[0];
  };
  hungWindow = true;
  const notReopened = await resumeBetween();
  await responsePause;
  assert.equal(notReopened.progress.pendingComment, true);
  assert.equal(notReopened.progress.liked, 1);
  assert.equal(openCount, 2, "a hung window cannot consume the saved comment");
  hungWindow = false;
  observedBody = "d".repeat(64); // Same OCR and avatar, different photo.
  const moved = await resumeBetween();
  assert.equal(moved.error, "moments_pending_post_changed");
  assert.equal(moved.canRetry, true);
  await assert.rejects(betweenQueue.retryAll(), /没有可重新加入/);
  await assert.rejects(betweenQueue.deleteTasks([moved.id], true), /重新选择/);
  assert.equal(workflowPauseBetweenController.canRetryWorkflowTask({
    ...moved, progress: { ...moved.progress, liked: 0 }
  }, betweenPayload), false, "a retry must match the stored Like count");
  await betweenQueue.retryTask(betweenTask.id);
  await assert.rejects(betweenQueue.updateTask(moved), /待发评论/);
  observedBody = "b".repeat(64);
  observedAvatar = "e".repeat(64);
  assert.equal((await resumeBetween()).error, "moments_pending_post_changed");
  assert.deepEqual([pauseBetweenLikes, pauseBetweenComments], [1, 0]);
  observedAvatar = "a".repeat(64);
  observedFingerprint = "6".repeat(64); // The menu footer changed after Like.
  await betweenQueue.retryTask(betweenTask.id);
  const finished = await resumeBetween();
  assert.equal(finished.status, "completed");
  assert.deepEqual([pauseBetweenLikes, pauseBetweenComments, finished.progress.liked, finished.progress.commented], [1, 1, 1, 1],
    "resuming on the same post finishes only the pending comment, without a second Like");
  await betweenQueue.dispose();

  fs.rmSync(aiCircuitRoot, { recursive: true, force: true });
  fs.rmSync(emptyAiRoot, { recursive: true, force: true });
  fs.rmSync(workflowCapRoot, { recursive: true, force: true });
  fs.rmSync(workflowPauseScrollRoot, { recursive: true, force: true });
  fs.rmSync(workflowPauseBetweenRoot, { recursive: true, force: true });

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(readingRoot, { recursive: true, force: true });
  fs.rmSync(standaloneRoot, { recursive: true, force: true });
  fs.rmSync(invalidSurfaceRoot, { recursive: true, force: true });
  fs.rmSync(likeRecognitionRoot, { recursive: true, force: true });
  fs.rmSync(topPositionRoot, { recursive: true, force: true });
  fs.rmSync(duplicateRoot, { recursive: true, force: true });
  fs.rmSync(duplicateUnknownRoot, { recursive: true, force: true });
  fs.rmSync(partialRoot, { recursive: true, force: true });
  fs.rmSync(commentRoot, { recursive: true, force: true });
  fs.rmSync(workflowYieldRoot, { recursive: true, force: true });
  fs.rmSync(incompleteVisualRoot, { recursive: true, force: true });
  fs.rmSync(visualJitterRoot, { recursive: true, force: true });
  fs.rmSync(commentSkipThenSuccessRoot, { recursive: true, force: true });
  fs.rmSync(commentUnknownRoot, { recursive: true, force: true });
  fs.rmSync(aiFailureRoot, { recursive: true, force: true });
  fs.rmSync(crossedStatusRoot, { recursive: true, force: true });
  fs.rmSync(combinedRoot, { recursive: true, force: true });
  fs.rmSync(partialAlignmentRoot, { recursive: true, force: true });
  fs.rmSync(visibleTextMissingRoot, { recursive: true, force: true });
  fs.rmSync(foregroundRecoveryRoot, { recursive: true, force: true });
  fs.rmSync(rejectedRoot, { recursive: true, force: true });
  fs.rmSync(capsuleRoot, { recursive: true, force: true });
  console.log("moments campaign IPC self-check passed");
}

void main();
