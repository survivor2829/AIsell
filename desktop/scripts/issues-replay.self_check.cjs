"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { replay, replayAll, replayable } = require("./issues-replay.cjs");
const { keep, verify, assertVerified } = require("./issues-verify.cjs");
const { show } = require("./issues-show.cjs");
const { openWechatSearchResult } = require("../rpa/active_touch/wechat_window_driver.cjs");
const { collectFlight, collectReports } = require("../src/main/flight-recorder.cjs");
const { reportSocialFailure } = require("../src/main/social-publish-ipc.cjs");

const PNG = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from("0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea73581840000000049454e44ae426082", "hex")
]);

function writeCapsule(outDir, id, module, code, flightSteps, files = {}) {
  const capDir = path.join(outDir, "capsules", id);
  const attDir = path.join(capDir, "attachments");
  fs.mkdirSync(attDir, { recursive: true });
  fs.writeFileSync(path.join(capDir, "capsule.json"), JSON.stringify({
    capsule: {
      schema: 1, id, module, code, source: "log", occurrences: 1,
      createdAt: "2026-12-07T00:00:00.000Z", lastSeenAt: "2026-12-07T00:00:00.000Z",
      details: {}, breadcrumbs: []
    },
    client: { installId: "11111111-1111-4111-8111-111111111111", version: "1.4.2" },
    evidence: []
  }));
  fs.writeFileSync(path.join(attDir, "flight.json"), JSON.stringify(flightSteps));
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(attDir, name), data);
  }
  return capDir;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-issues-replay-"));
const outDir = path.join(tmp, "reports");
const dataRoot = path.join(tmp, "runtime");
const flightDir = path.join(dataRoot, "flight-recorder");
const savedFlightEnv = process.env.XIAOXI_FLIGHT_DIR;

try {
  // 1. Touch search rejection: disabled when XIAOXI_FLIGHT_DIR is empty, recorded & replayable when set.
  const searchObservation = {
    popupBounds: { left: 100, top: 80, right: 420, bottom: 480 },
    captureSource: "popup",
    ocrOk: true,
    webSearchVisible: true,
    uiaCandidates: [],
    visualCandidates: [
      { text: "联系人", left: 118, top: 140, right: 168, bottom: 156 },
      { text: "张三", left: 126, top: 180, right: 162, bottom: 196 },
      { text: "张三丰", left: 126, top: 240, right: 180, bottom: 256 },
      { text: "搜索网络结果", left: 118, top: 300, right: 200, bottom: 316 }
    ]
  };
  const mockRunner = () => ({
    ok: true,
    searchCapturePng: PNG.toString("base64"),
    searchResultObservation: searchObservation
  });
  const searchCtx = {
    searchIdentity: { query: "李四", expectedName: "李四" },
    searchQueryType: "name",
    pid: 1001,
    hWnd: "2002",
    runner: mockRunner,
    uiaRunner: () => ({ ok: false, reason: "search_result_not_found" })
  };

  process.env.XIAOXI_FLIGHT_DIR = "";
  const offRes = openWechatSearchResult("李四", searchCtx);
  assert.equal(offRes.ok, false);
  assert.equal(fs.existsSync(flightDir), false, "delivery builds without XIAOXI_FLIGHT_DIR write zero flight files");

  process.env.XIAOXI_FLIGHT_DIR = flightDir;
  const onRes = openWechatSearchResult("李四", searchCtx);
  assert.equal(onRes.ok, false);
  assert.equal(onRes.reason, "search_result_identity_unverified");
  const collected = collectFlight(dataRoot, { at: Date.now() + 1000 });
  const searchStep = collected.steps.find(step => step.step === "touch.search_resolve");
  assert.ok(searchStep, "touch.search_resolve flight step recorded");
  assert.equal(searchStep.lossless, true);
  assert.equal(searchStep.note.fn, "resolveWechatSearchResultObservation");

  const touchId = "aaaaaaaa-0000-4000-8000-000000000101";
  const touchFiles = Object.fromEntries(collected.files.map(f => [f.name.toLowerCase(), fs.readFileSync(f.file)]));
  const touchCapDir = writeCapsule(outDir, touchId, "wechat_adapter", "search_result_not_opened", collected.steps, touchFiles);
  assert.equal(replayable(touchCapDir).length, 1);
  const touchReplay = replay(touchCapDir);
  assert.equal(touchReplay.replayed, 1);
  assert.equal(touchReplay.results[0].same, true, "reproduces search rejection offline");
  assert.equal(touchReplay.results[0].now.rule_id, "search-r004");
  assert.match(show(touchCapDir), /touch\.search_resolve（可回放） resolveWechatSearchResultObservation → unverified \[search-r004\]/);
  keep(touchCapDir, outDir, touchReplay);

  // 2. Cleanup profile card layout replay (Test-NameOnCard in real PowerShell).
  const cardId = "bbbbbbbb-0000-4000-8000-000000000202";
  const cardSteps = [
    {
      ts: "2026-12-07T00:00:01.000Z",
      step: "cleanup.card",
      image: "card.png",
      lossless: true,
      note: {
        fn: "Test-NameOnCard",
        expectedCore: "张三",
        ocr_lines: [
          { text: "李四", left: 1281, top: 153, right: 1321, bottom: 173 },
          { text: "昵称：李四", left: 1281, top: 212, right: 1361, bottom: 228 },
          { text: "微信号：wxid_abc123", left: 1281, top: 234, right: 1441, bottom: 250 }
        ],
        result: { nameShown: false }
      }
    }
  ];
  const cardCapDir = writeCapsule(outDir, cardId, "wechat_workflow", "chat_title_mismatch", cardSteps, { "card.png": PNG });
  const cardReplay = replay(cardCapDir);
  assert.equal(cardReplay.replayed, 1);
  assert.equal(cardReplay.results[0].same, true, "Test-NameOnCard reproduces mismatch in real PowerShell");
  assert.equal(cardReplay.results[0].now.nameShown, false);
  assert.match(show(cardCapDir), /cleanup\.card（可回放） Test-NameOnCard → nameShown=false/);
  keep(cardCapDir, outDir, cardReplay);

  // Explicit historical inputs are replayed with the live comparison rules, in one batch per kind.
  {
    const recent = "88888888-0000-4000-8000-000000000808";
    const different = "99999999-0000-4000-8000-000000000909";
    const unrelated = "99999999-0000-4000-8000-000000000910";
    for (const [id, observed] of [[recent, "合成联系人127"], [different, "合成联系人128"]]) {
      const directory = writeCapsule(outDir, id, "wechat_adapter", "search_result_not_opened", []);
      const file = path.join(directory, "capsule.json");
      const document = JSON.parse(fs.readFileSync(file, "utf8"));
      document.capsule.details.titleComparison = {
        expectedTitle: "合成联系人127", allowCutTitle: false, ocr_lines: [{ text: observed }], result: { matched: false }
      };
      fs.writeFileSync(file, JSON.stringify(document));
    }
    writeCapsule(outDir, unrelated, "wechat_adapter", "search_result_not_opened", [{
      ts: "2026-12-07T00:00:00.000Z", step: "touch.header", trace: "another-operation",
      note: { fn: "Test-WechatHeaderTitle", expectedTitle: "合成联系人127", allowCutTitle: false,
        ocr_lines: [{ text: "合成联系人127" }], result: { matched: false } }
    }]);
    const report = replayAll({ out: outDir, ids: new Set([recent, different, unrelated]) });
    assert.equal(report.batchCount, 1, "run the three capsules in one PowerShell invocation");
    assert.equal(report.recent.total, 3);
    assert.equal(report.total.counts.replay_error, 0);
    assert.equal(report.rows.find(row => row.id === recent).status, "healed_on_head");
    assert.equal(report.rows.find(row => row.id === different).status, "reproduces", "a different digit must remain rejectable");
    assert.equal(report.rows.find(row => row.id === unrelated).status, "not_replayable", "another operation cannot close this capsule");
  }

  // 3. Real customer confirmation dialog OCR from 森妮张卓丽 1.4.1 (b3d9553e): reproduce unread offline, plus symbolConfirmWindow & short_line_ocr rescue.
  const confirmId = "cccccccc-0000-4000-8000-000000000303";
  const b3dLines = [
    { text: "免 扌 ]", left: 1130, top: 240, right: 1185, bottom: 256 },
    { text: "删 除 ℃@\" ？", left: 1160, top: 280, right: 1340, bottom: 300 },
    { text: "0", left: 1160, top: 320, right: 1175, bottom: 335 },
    { text: "0 清 空 聊 天 记 录", left: 1160, top: 360, right: 1320, bottom: 378 },
    { text: "删 除", left: 1240, top: 430, right: 1285, bottom: 448 }
  ];
  const confirmSteps = [
    {
      ts: "2026-12-07T00:00:02.000Z",
      step: "cleanup.confirm_unread",
      image: "confirm.png",
      lossless: true,
      note: {
        fn: "Read-Confirm",
        name: "Z@^_^",
        phase: "prepare",
        exactConfirmId: true,
        trackSymbolConfirm: true,
        rect: { Left: 1120, Top: 230, Right: 1533, Bottom: 624 },
        ocr_lines: b3dLines,
        result: { matched: false, by: "", hasButton: false, hasCancel: false, symbolConfirmWindow: false, wrappedConfirmWindow: false }
      }
    }
  ];
  const confirmCapDir = writeCapsule(outDir, confirmId, "wechat_workflow", "confirm_dialog_not_shown", confirmSteps, { "confirm.png": PNG });
  const confirmReplay = replay(confirmCapDir);
  assert.equal(confirmReplay.replayed, 1);
  assert.equal(confirmReplay.results[0].same, true, "reproduces 森妮张卓丽 1.4.1 b3d9553e confirm miss offline");
  assert.match(show(confirmCapDir), /cleanup\.confirm_unread（可回放） Read-Confirm → matched=false/);
  keep(confirmCapDir, outDir, confirmReplay);

  // Unmodified b3d9553e raw spaced + fullwidth OCR ('删 除 ℃@" ？' + '删 除') now recovers when line OCR returns exact '删除"Z@^_^"?'.
  const rescuedSteps = structuredClone(confirmSteps);
  rescuedSteps[0].note.shortReads = [{ line: "删 除 ℃@\" ？", reading: { text: "删除\"Z@^_^\"?", score: 0.96 } }];
  const rescuedDir = writeCapsule(outDir, "dddddddd-0000-4000-8000-000000000404", "wechat_workflow", "confirm_dialog_not_shown", rescuedSteps, { "confirm.png": PNG });
  const rescuedReplay = replay(rescuedDir);
  assert.equal(rescuedReplay.results[0].same, false);
  assert.equal(rescuedReplay.results[0].now.matched, true);
  assert.equal(rescuedReplay.results[0].now.by, "short_line_ocr");
  assert.equal(rescuedReplay.results[0].now.hasButton, true);
  keep(rescuedDir, outDir, rescuedReplay);

  // 4. Real 1.4.1 wrapped CJK misread without '-' (5b208cf5 清洁设备销售18610579116): field recorded miss, line OCR now rescues.
  const wrappedId = "eeeeeeee-0000-4000-8000-000000000505";
  const wrappedSteps = [
    {
      ts: "2026-12-05T13:18:34.002Z",
      step: "cleanup.confirm_unread",
      image: "confirm.png",
      lossless: true,
      note: {
        fn: "Read-Confirm",
        name: "清洁设备销售18610579116",
        phase: "prepare",
        exactConfirmId: true,
        trackSymbolConfirm: false,
        rect: { Left: 1120, Top: 230, Right: 1533, Bottom: 624 },
        ocr_lines: [
          { text: "删除\"氵青洁设备销售", left: 1246, top: 320, right: 1415, bottom: 341 },
          { text: "18610579116\"?", left: 1254, top: 350, right: 1399, bottom: 366 },
          { text: "删除", left: 1238, top: 568, right: 1274, bottom: 585 }
        ],
        shortReads: [
          { line: "删除\"氵青洁设备销售", reading: { text: "删除\"清洁设备销售", score: 0.96 } }
        ],
        result: { matched: false, by: "", hasButton: false, hasCancel: false, symbolConfirmWindow: false, wrappedConfirmWindow: true }
      }
    }
  ];
  const wrappedDir = writeCapsule(outDir, wrappedId, "wechat_workflow", "confirm_dialog_not_shown", wrappedSteps, { "confirm.png": PNG });
  const wrappedReplay = replay(wrappedDir);
  assert.equal(wrappedReplay.replayed, 1);
  assert.equal(wrappedReplay.results[0].same, false, "wrapped CJK misread flips from 1.4.1 miss to matched");
  assert.equal(wrappedReplay.results[0].now.matched, true);
  assert.equal(wrappedReplay.results[0].now.by, "wrapped_ocr");
  assert.equal(wrappedReplay.results[0].now.hasButton, true);
  keep(wrappedDir, outDir, wrappedReplay);

  // 5. Browser domain end-to-end: social_acquisition failure saves page screenshot + DOM probe report -> issues:replay + verify.
  {
    const browserDataRoot = path.join(tmp, "browser-runtime");
    const evidenceDir = path.join(browserDataRoot, "failure-evidence");
    let logged = null;
    reportSocialFailure({
      logger: { event: (mod, evt, details, opts) => { logged = { mod, evt, details, opts }; } },
      evidenceDir
    }, "social_acquisition", {
      platform: "douyin",
      code: "ACQUIRE_ACTION_FAILED",
      step: "like",
      clicked: false,
      pageUrl: "https://www.douyin.com/video/7300001?token=secret",
      screenshot: PNG.toString("base64"),
      domProbe: {
        readyState: "complete",
        viewport: { w: 1280, h: 720 },
        urlPath: "https://www.douyin.com/video/7300001",
        signals: {
          hasCaptchaIframe: false, hasCaptchaClass: false, hasVerifyText: false,
          hasDialog: false, hasLoginText: false, hasActiveVideo: true,
          activeVideoCount: 1, onScreenActiveVideo: true,
          hasCommentItems: false, commentItemCount: 0, hasFollowBtn: true,
          hasSearchInput: false, hasVideoInput: false, hasPublishBtn: false,
          hasReuploadText: false, hasUploadingText: false
        },
        selectorCounts: { commentItem: { total: 0, visible: 0 }, ksCommentItem: { total: 0, visible: 0 } },
        activeButtons: []
      }
    });
    assert.ok(logged && logged.details.evidence_id, "browser failure saves evidence screenshot id");
    assert.equal(logged.details.cause_kind, "selector_changed");
    assert.ok(fs.existsSync(path.join(evidenceDir, `${logged.details.evidence_id}.png`)));
    const reports = collectReports(browserDataRoot, { module: "social_acquisition" });
    assert.equal(reports.length, 1);
    const acqFiles = Object.fromEntries(reports.map(r => [r.name, fs.readFileSync(r.file)]));
    const acqDir = writeCapsule(outDir, "ffffffff-0000-4000-8000-000000000606", "social_acquisition", "acquire_action_failed", [], acqFiles);
    const acqReplay = replay(acqDir);
    assert.equal(acqReplay.replayed, 1);
    assert.equal(acqReplay.results[0].same, true);
    assert.equal(acqReplay.results[0].now.cause, "selector_changed");
    assert.match(show(acqDir), /页面结构探针（可回放）：platform=douyin step=like cause=selector_changed/);
    keep(acqDir, outDir, acqReplay);
  }

  // 6. Engine domain end-to-end: real field measurements from 3746034e (narrated_copy_too_long) & 70709a5a (auto_mix_voice_verification_failed).
  {
    const copyCapId = "11111111-0000-4000-8000-000000000707";
    const copyCapDir = path.join(outDir, "capsules", copyCapId);
    fs.mkdirSync(path.join(copyCapDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(copyCapDir, "capsule.json"), JSON.stringify({
      capsule: {
        schema: 1, id: copyCapId, module: "content_engine", code: "narrated_copy_too_long",
        source: "log", occurrences: 1, createdAt: "2026-12-05T00:00:00.000Z", lastSeenAt: "2026-12-05T00:00:00.000Z",
        details: {
          reason: "rebalance_no_fit", speech_ms: 41784, pauses_ms: 640, footage_ms: 44704, total_overrun_ms: -2280,
          phrase_speech_ms: [9203, 16628, 3988, 7989, 3976],
          segment_ms: [5000, 5000, 5000, 5000, 5000, 5000, 5000, 4704, 5000]
        },
        traceback: "Traceback ...", breadcrumbs: []
      },
      client: { installId: "11111111-1111-4111-8111-111111111111", version: "1.4.2" },
      evidence: []
    }));
    const copyReplay = replay(copyCapDir);
    assert.equal(copyReplay.replayed, 1);
    assert.equal(copyReplay.results[0].same, false, "3746034e now fits via split_narrated_shots");
    assert.equal(copyReplay.results[0].now.fitsWithSplit, true);
    assert.equal(copyReplay.results[0].now.verdict, "当前规则下会通过");
    keep(copyCapDir, outDir, copyReplay);

    const voiceCapId = "22222222-0000-4000-8000-000000000808";
    const voiceCapDir = path.join(outDir, "capsules", voiceCapId);
    fs.mkdirSync(path.join(voiceCapDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(voiceCapDir, "capsule.json"), JSON.stringify({
      capsule: {
        schema: 1, id: voiceCapId, module: "content_engine", code: "auto_mix_voice_verification_failed",
        source: "log", occurrences: 1, createdAt: "2026-12-05T00:00:00.000Z", lastSeenAt: "2026-12-05T00:00:00.000Z",
        details: {
          similarity: 0.9565,
          missing_terms: ["车间里的洗地机一天最多干八小时还得有人在后面推"],
          heard_as: ["车间里的洗地机一天最多干8小时还得有人在后面推"],
          same_sound_adopted: false, expected_length: 26, recognized_length: 25
        },
        traceback: "Traceback ...", breadcrumbs: []
      },
      client: { installId: "11111111-1111-4111-8111-111111111111", version: "1.4.2" },
      evidence: []
    }));
    const voiceReplay = replay(voiceCapDir);
    assert.equal(voiceReplay.replayed, 1);
    assert.equal(voiceReplay.results[0].same, false);
    assert.equal(voiceReplay.results[0].now.numeralOnlyMismatch, true);
    assert.equal(voiceReplay.results[0].now.verdict, "当前规则下会通过");
    keep(voiceCapDir, outDir, voiceReplay);
  }

  // 7. Real 1.4.1 profile card ID selection fixes (2ef3bb36 MO18666632971 & 045d10b8 ldq13823239811).
  {
    const id2ef = writeCapsule(outDir, "33333333-0000-4000-8000-000000000909", "wechat_workflow", "profile_wechat_id_mismatch", [{
      ts: "2026-12-05T13:16:07.417Z",
      step: "cleanup.card_id",
      note: {
        fn: "Select-CardWechatId",
        ocrId: "M018666632971",
        lineId: "MO18666632971",
        wechatId: "MO18666632971",
        idTail: "",
        result: { matched: false, exact: false, sameShape: false }
      }
    }]);
    const r2ef = replay(id2ef);
    assert.equal(r2ef.replayed, 1);
    assert.equal(r2ef.results[0].same, false);
    assert.equal(r2ef.results[0].now.matched, true);
    assert.equal(r2ef.results[0].now.exact, true);
    keep(id2ef, outDir, r2ef);

    const id045 = writeCapsule(outDir, "44444444-0000-4000-8000-000000001010", "wechat_workflow", "chat_title_mismatch", [{
      ts: "2026-12-05T13:14:48.903Z",
      step: "cleanup.card_id",
      note: {
        fn: "Select-CardWechatId",
        ocrId: "|dq13823239811",
        lineId: "Idq13823239811",
        wechatId: "ldq13823239811",
        idTail: "",
        result: { matched: false, exact: false, sameShape: false }
      }
    }]);
    const r045 = replay(id045);
    assert.equal(r045.replayed, 1);
    assert.equal(r045.results[0].same, false);
    assert.equal(r045.results[0].now.matched, true);
    assert.equal(r045.results[0].now.sameShape, true);
    keep(id045, outDir, r045);
  }

  // 8. Real 1.4.0 search resolver fixes (587676e9 avatar-glued prefix + trailing '一', 1909651e Han radical split '斌'->'文武').
  {
    const s587 = writeCapsule(outDir, "55555555-0000-4000-8000-000000001111", "wechat_adapter", "exact_search_result_not_found", [{
      ts: "2026-12-05T11:58:32.219Z",
      step: "touch.search_resolve",
      note: {
        fn: "resolveWechatSearchResultObservation",
        identity: { query: "康诚，智慧城市北京重点，声讯电子", expectedName: "康诚，智慧城市北京重点，声讯电子", queryType: "name_fallback" },
        fallbackReason: "wechat_id_empty",
        observation: {
          captureSource: "popup", ocrOk: true, popupDpi: 192,
          popupBounds: { left: 110, top: 126, right: 846, bottom: 514 },
          cropBounds: { left: 110, top: 126, right: 846, bottom: 514 },
          uiaCandidates: [],
          visualCandidates: [
            { text: "联系人", left: 182, top: 165, right: 254, bottom: 188, x: 218, y: 177, words: [{ text: "联系人", left: 182, top: 165, right: 254, bottom: 188 }] },
            {
              text: "氐 康 诚 ， 智 慧 城 市 北 京 重 点 ， 声 讯 一",
              left: 208, top: 252, right: 681, bottom: 285, x: 445, y: 269,
              words: [
                { text: "氐", left: 208, top: 252, right: 238, bottom: 285 },
                { text: "康诚，智慧城市北京重点，声讯一", left: 270, top: 257, right: 681, bottom: 285 }
              ]
            }
          ]
        },
        result: { status: "not_found", mode: "", rule_id: "search-r015", reason: "exact_search_result_not_found" }
      }
    }]);
    const r587 = replay(s587);
    assert.equal(r587.replayed, 1);
    assert.equal(r587.results[0].same, false);
    assert.equal(r587.results[0].now.status, "selected");
    assert.equal(r587.results[0].now.mode, "name_prefix_visual");
    keep(s587, outDir, r587);

    const s190 = writeCapsule(outDir, "66666666-0000-4000-8000-000000001212", "wechat_adapter", "exact_search_result_not_found", [{
      ts: "2026-12-05T08:08:09.745Z",
      step: "touch.search_resolve",
      note: {
        fn: "resolveWechatSearchResultObservation",
        identity: { query: "丹东用友软件---郭永斌", expectedName: "丹东用友软件---郭永斌", queryType: "name_fallback" },
        fallbackReason: "wechat_id_unverified",
        observation: {
          captureSource: "popup", ocrOk: true, popupDpi: 192,
          popupBounds: { left: 110, top: 126, right: 846, bottom: 514 },
          cropBounds: { left: 110, top: 126, right: 846, bottom: 514 },
          uiaCandidates: [],
          visualCandidates: [
            { text: "联系人", left: 182, top: 165, right: 254, bottom: 188, x: 218, y: 177, words: [{ text: "联系人", left: 182, top: 165, right: 254, bottom: 188 }] },
            { text: "丹东用友软件一郭永文武", left: 270, top: 257, right: 558, bottom: 285, x: 414, y: 271, words: [{ text: "丹东用友软件一郭永文武", left: 270, top: 257, right: 558, bottom: 285 }] },
            { text: "八搜索网络结果", left: 184, top: 356, right: 378, bottom: 380, x: 281, y: 368, words: [{ text: "八", left: 184, top: 356, right: 200, bottom: 380 }, { text: "搜索", left: 234, top: 356, right: 280, bottom: 380 }, { text: "网络", left: 280, top: 356, right: 330, bottom: 380 }, { text: "结果", left: 330, top: 356, right: 378, bottom: 380 }] }
          ]
        },
        result: { status: "not_found", mode: "", rule_id: "search-r015", reason: "exact_search_result_not_found" }
      }
    }]);
    const r190 = replay(s190);
    assert.equal(r190.replayed, 1);
    assert.equal(r190.results[0].same, false);
    assert.equal(r190.results[0].now.status, "selected");
    assert.equal(r190.results[0].now.mode, "exact_name_contact_section_visual");
    keep(s190, outDir, r190);
  }

  // 9. Verify all kept fixtures pass issues:verify without regressions.
  const verified = verify(outDir);
  assert.equal(verified.ok, true);
  assert.equal(verified.total, 12);
  assert.equal(verified.failed.length, 0, JSON.stringify(verified.failed));
  assert.equal(assertVerified(outDir).total, 12);
  console.log("issues-replay self-check passed: WeChat, browser DOM probe, and engine rule replay + verify passed");
} finally {
  if (savedFlightEnv === undefined) delete process.env.XIAOXI_FLIGHT_DIR;
  else process.env.XIAOXI_FLIGHT_DIR = savedFlightEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
}
