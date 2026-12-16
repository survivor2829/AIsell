const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const {
  calibrate,
  clickSearchResultDryRun,
  clearCustomer,
  focusWechatWindowDryRun,
  inputMessageDryRun,
  loadState,
  locateConversation,
  openConversationDryRun,
  queueDryRun,
  readLogs,
  searchConversationDryRun,
  selectCustomer,
  saveState,
  send,
  status,
  verifyConversation,
  verifySendResultDryRun,
  verifyWindowTitle
} = require("./state_machine.cjs");
const { executeVerifiedContactSend, refreshRealSendSession, sendReal, setRealSendArm, verifyMessageBubble, verifyRealSendSession } = require("./state_machine.dev.cjs");
const { prepareMomentsDryRun, preferredVisibleMomentsPost, probeWechatMomentsWindow } = require("./moments_dry_run.dev.cjs");
const { openWechatSearchResult, runPowerShellAsync } = require("./wechat_window_driver.cjs");
const { isNetworkSearchLabel, isVerifiedWechatSearchResultMode, resolveWechatSearchResultObservation } = require("./wechat_search_result_resolver.cjs");
const { normalizeAtomicSendResult } = require("./wechat_window_driver.dev.cjs");
const {
  authorizeNextBatch,
  authorizeTask,
  classifyContacts,
  createTask,
  cleanupTaskCache,
  fillTouchTemplate,
  hasUnfinishedPausedTask,
  isBatchAuthorized,
  loadTaskState,
  markPreviousBuildTask,
  identityKey,
  publicTaskState,
  recoverInterruptedTask,
  saveTaskState,
  sendDelayMs,
  taskBackupPath
} = require("./touch_task_state.cjs");
const { createTouchWorkflow } = require("../../src/main/touch-workflow.cjs");
const { canContinueSequence, unknownMessagePart } = require("../../src/main/touch-message-sequence.cjs");
const { main: runActiveTouchCli } = require("./active_touch_cli.cjs");
const { main: runActiveTouchDevCli } = require("./active_touch_cli.dev.cjs");
const { runPowerShell } = require("./wechat_window_driver.cjs");

function loadActiveTouchCliWithMockedState() {
  const cliPath = require.resolve("./active_touch_cli.cjs");
  const cachedModule = require.cache[cliPath];
  const originalLoad = Module._load;
  const calls = [];
  const taskContextCalls = [];
  try {
    delete require.cache[cliPath];
    Module._load = function load(request, parent, isMain) {
      if (request === "./state_machine.cjs") {
        return {
          status: (baseDir) => {
            calls.push(baseDir);
            return { ok: true, action: "status" };
          }
        };
      }
      if (request === "./touch_task_state.cjs") {
        return {
          loadTaskState: (baseDir) => {
            taskContextCalls.push(baseDir);
            return {};
          }
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const { main } = require(cliPath);
    return { calls, main, taskContextCalls };
  } finally {
    Module._load = originalLoad;
    delete require.cache[cliPath];
    if (cachedModule) require.cache[cliPath] = cachedModule;
  }
}

function preparedWechatWindow(pid = 81, hWnd = 91) {
  return {
    ok: true,
    inspectionOnly: true,
    normalized: true,
    layoutMode: "stable_target",
    focused: true,
    pid,
    hWnd,
    inputTick: 1234
  };
}

function classifySearchLines(lines, query) {
  const webSearchCandidates = lines.filter((line) => isNetworkSearchLabel(line, query));
  return { visualCandidates: lines.filter((line) => !isNetworkSearchLabel(line, query)),
    webSearchCandidates, webSearchTop: webSearchCandidates.length
      ? Math.min(...webSearchCandidates.map((line) => line.top)) : null };
}

function checkSearchRecognitionMatrix() {
  const fixture = require("./fixtures/2026-09-24-T10a-dryrun-fixture.json").cases;
  const make = (sample) => {
    const lines = sample.lines.map((line) => ({ ...structuredClone(line),
      x: Math.round((line.left + line.right) / 2), y: Math.round((line.top + line.bottom) / 2) }));
    return { uiaCandidates: [], ocrOk: true, cropBounds: sample.cropBounds,
      popupBounds: { left: sample.popup.left, top: sample.popup.top,
        right: sample.popup.left + sample.popup.width, bottom: sample.popup.top + sample.popup.height },
      popupDpi: sample.dpi, captureSource: sample.source,
      ...classifySearchLines(lines, sample.query) };
  };
  const friend = fixture.find((sample) => sample.id === "dpi100-friend0-popup-23");
  const friend125 = fixture.find((sample) => sample.id === "dpi125-friend0-popup-16");
  const exactId = fixture.find((sample) => sample.id === "dpi125-friend0-popup-16");
  const identity = (sample) => ({ query: sample.query, expectedName: sample.expectedName, queryType: "wechat_id" });
  const boundary = (observation) => [...observation.visualCandidates, ...observation.webSearchCandidates]
    .find((line) => line.text.includes("搜 索 网 络 结 果"));
  const popupLine = (sample, text, col, row, height = 14) => {
    const scale = sample.dpi / 96;
    const left = sample.popup.left + Math.round(col * scale);
    const top = sample.popup.top + Math.round(row * scale);
    const right = left + Math.round([...text].length * 12 * scale);
    const bottom = top + Math.round(height * scale);
    return { text, left, top, right, bottom, x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2),
      words: [...text].map((character, index) => ({ text: character,
        left: left + Math.round(index * 12 * scale), right: left + Math.round((index + 1) * 12 * scale) })) };
  };
  const nameLines = [
    popupLine(friend125, "联系人", 36, 19), popupLine(friend125, "甲乙丙", 80, 54),
    popupLine(friend125, "微信号:bbb222", 80, 78), popupLine(friend125, "甲乙丁", 80, 114),
    popupLine(friend125, "昵称:甲乙搜索网络结果", 80, 138), popupLine(friend125, "甲乙", 80, 174),
    popupLine(friend125, "微信号:aaa111", 80, 198), popupLine(friend125, "搜索网络结果", 62, 290)
  ];
  const nameObservation = { ...make(friend125), ...classifySearchLines(nameLines, "甲乙") };
  assert.equal(resolveWechatSearchResultObservation(nameObservation,
    { query: "甲乙", expectedName: "甲乙", queryType: "name_fallback" }).rule_id, "search-r011",
  "an untrusted network boundary must block name searches before the baseline selection");
  const avatarObservation = make(friend125);
  const avatarIdLine = avatarObservation.visualCandidates[2];
  avatarObservation.visualCandidates.push({ ...popupLine(friend125, "5", 38, 78), top: avatarIdLine.top, bottom: avatarIdLine.bottom });
  assert.equal(resolveWechatSearchResultObservation(avatarObservation, identity(friend125)).status, "selected",
    "avatar-column OCR fragments must not make a verified friend row look unsafe");
  const unsafeObservation = make(friend125);
  unsafeObservation.visualCandidates.push(popupLine(friend125, "网络查找", 200, 78));
  unsafeObservation.visualCandidates.push(popupLine(friend125, "口", 186, 80, 38));
  assert.notEqual(resolveWechatSearchResultObservation(unsafeObservation, identity(friend125)).status, "selected",
    "a raw unsafe fragment must still veto when merging with tall OCR junk crosses a section boundary");
  const rejectMutation = (label, sample, mutate) => {
    const observation = make(sample);
    mutate(observation);
    assert.notEqual(resolveWechatSearchResultObservation(observation, identity(sample)).status, "selected", label);
  };
  for (const sample of [friend, friend125]) {
    for (const avatarText of ["群聊", "群聊龘"]) {
      rejectMutation(`group only ${sample.id} ${avatarText}`, sample, (o) => { o.visualCandidates[0].text = avatarText; });
    }
  }
  rejectMutation("network lookup with chat history section", friend, (o) => {
    o.visualCandidates[0].text = "聊天记录";
    o.visualCandidates[1].text = "网络过找微信号.";
  });
  rejectMutation("two name rows without secondary lines", friend, (o) => {
    o.visualCandidates[2].text = "好友乙";
    o.visualCandidates[2].top = 160;
    o.visualCandidates[2].bottom = 174;
    o.visualCandidates[2].y = 167;
  });
  rejectMutation("A name and nickname before B", friend, (o) => {
    const name = o.visualCandidates[1];
    o.visualCandidates.splice(2, 0, { ...name, text: "昵称甲", top: name.bottom + 2, bottom: name.bottom + 14,
      y: name.bottom + 8 });
  });
  rejectMutation("group section between contact header and identity row", friend125, (o) => {
    o.visualCandidates[3].top = 130;
    o.visualCandidates[3].bottom = 140;
    o.visualCandidates[3].y = 135;
    o.uiaCandidates = [{ ...o.visualCandidates[1], name: friend125.expectedName }];
  });
  rejectMutation("contact heading below the candidate", friend125, (o) => {
    o.visualCandidates[0].top = 200; o.visualCandidates[0].bottom = 214; o.visualCandidates[0].y = 207;
    o.uiaCandidates = [{ ...o.visualCandidates[1], name: friend125.expectedName }];
  });
  rejectMutation("lookup line shifted below unreadable icon", friend, (o) => {
    o.visualCandidates[0].text = "群聊";
    o.visualCandidates[1].text = "网络过找微信号.";
    o.visualCandidates.push({ ...o.visualCandidates[0], text: "龘", top: 103, bottom: 114, y: 108 });
  });
  const suspiciousNameSearch = make(friend);
  const sameRow = suspiciousNameSearch.visualCandidates[1];
  suspiciousNameSearch.visualCandidates.push({ ...sameRow, text: "网络查找", left: sameRow.right + 2,
    right: sameRow.right + 62, x: sameRow.right + 32 });
  assert.notEqual(resolveWechatSearchResultObservation(suspiciousNameSearch,
    { query: friend.expectedName, expectedName: friend.expectedName, queryType: "name" }).status, "selected",
  "name search must reject a suspicious fragment on the candidate row");
  rejectMutation("search word outside 62 +/- 8", friend, (o) => {
    boundary(o).words.find((word) => word.text === "搜").left += 9;
  });
  rejectMutation("long icon prefix", friend, (o) => {
    boundary(o).text = "abcde搜索网络结果";
  });
  rejectMutation("local heading required", friend, (o) => { o.visualCandidates.shift(); });
  const noHeadingObservation = make(friend);
  noHeadingObservation.visualCandidates.shift();
  assert.deepEqual(noHeadingObservation.uiaCandidates, [], "the production WeChat 4.1 observation has no UIA candidates");
  assert.notEqual(resolveWechatSearchResultObservation(noHeadingObservation, identity(friend)).status, "selected");
  rejectMutation("extra readable WeChat ID characters", exactId, (o) => {
    o.visualCandidates[2].text = `微信号：${exactId.query}x`;
  });
  const longerWithoutPopup = make(exactId);
  longerWithoutPopup.popupBounds = null;
  longerWithoutPopup.visualCandidates[2].text = `微信号：${exactId.query}x`;
  assert.notEqual(resolveWechatSearchResultObservation(longerWithoutPopup, identity(exactId)).status, "selected",
    "readable longer WeChat ID veto applies without popup geometry");
  rejectMutation("unsafe fragments on one visual row", friend, (o) => {
    const name = o.visualCandidates[1];
    name.text = "网络查我"; name.right = name.left + 35;
    o.visualCandidates.push({ text: `微信号：${friend.query}`, left: name.right + 2,
      right: name.right + 130, top: name.top, bottom: name.bottom, x: name.right + 66, y: name.y });
  });
  const noisyFormula = fixture.find((sample) => sample.id === "dpi100-friend0-formula_crop-7");
  const noPopup = make(noisyFormula);
  noPopup.popupBounds = null;
  noPopup.popupCandidateCount = 2;
  assert.equal(resolveWechatSearchResultObservation(noPopup, identity(noisyFormula)).rule_id, "search-r008",
    "without popup geometry, noisy long labels must use baseline exact matching");
  assert.equal(resolveWechatSearchResultObservation(noPopup, identity(noisyFormula)).diagnostics.capture_source, "formula_crop");
  assert.equal(resolveWechatSearchResultObservation(noPopup, identity(noisyFormula)).diagnostics.popup_candidate_count, 2);
  const exactFormula = fixture.find((sample) => sample.id === "dpi125-friend0-formula_crop-0");
  const exactWithoutPopup = make(exactFormula);
  exactWithoutPopup.popupBounds = null;
  assert.equal(resolveWechatSearchResultObservation(exactWithoutPopup, identity(exactFormula)).status, "selected",
    "without popup geometry, baseline exact boundary still works");
  const fallbackResult = openWechatSearchResult(noisyFormula.query, { pid: 11, hWnd: "22",
    searchIdentity: identity(noisyFormula), searchQueryType: "wechat_id",
    runner: () => ({ ok: true, pid: 11, hWnd: "22", searchResultObservation: noPopup }) });
  assert.equal(fallbackResult.searchEvidence.capture_source, "formula_fallback");
  assert.equal(fallbackResult.searchEvidence.popup_candidate_count, 2, "candidate count must reach the T5 whitelist at the top level");
  assert.equal(fallbackResult.searchEvidence.ocr_observation.popup_candidate_count, 2);
  const popupEvidence = openWechatSearchResult(friend.query, { pid: 11, hWnd: "22",
    searchIdentity: identity(friend), searchQueryType: "wechat_id",
    runner: () => ({ ok: true, pid: 11, hWnd: "22", searchResultObservation: { ...make(friend), popupCandidateCount: 1 } }),
    clickRunner: () => ({ ok: true, exactSearchOpened: true }) });
  assert.equal(popupEvidence.searchEvidence.ocr_observation.capture_source, friend.source);
  assert.equal(popupEvidence.searchEvidence.ocr_observation.popup_dpi, friend.dpi);
  assert.equal(popupEvidence.searchEvidence.ocr_observation.popup_candidate_count, 1);
  assert.equal(popupEvidence.searchEvidence.popup_candidate_count, 1);
  assert.deepEqual(popupEvidence.searchEvidence.ocr_observation.popup_bounds, make(friend).popupBounds);
  assert.ok(popupEvidence.searchEvidence.ocr_observation.search_columns.some((column) => Math.abs(column - 62) <= 8));
  assert.ok(resolveWechatSearchResultObservation(make(friend125), identity(friend125)).diagnostics.search_columns
    .some((column) => Math.abs(column - 62) <= 1), "125% DPI converts the boundary word back to column 62");
  assert.ok(popupEvidence.searchEvidence.ocr_observation.search_columns.length > 0,
    "PS-classified web rows must contribute search-column evidence");
  assert.equal(isNetworkSearchLabel({ text: "〕搜索网络结果" }, friend.query), true);
  assert.equal(isNetworkSearchLabel({ text: "-js̄搜索网络结果" }, friend.query), false);
  assert.equal(isNetworkSearchLabel({ text: "搜一搜" }, friend.query), true);
  assert.equal(isNetworkSearchLabel({ text: "口搜一搜" }, friend.query), false);
  const resolverSource = fs.readFileSync(require.resolve("./wechat_search_result_resolver.cjs"), "utf8");
  const mutatedResolve = (needle, replacement) => {
    assert.ok(resolverSource.includes(needle), `mutation target exists: ${needle}`);
    const variant = new Module(require.resolve("./wechat_search_result_resolver.cjs"), module);
    variant.filename = require.resolve("./wechat_search_result_resolver.cjs");
    variant.paths = module.paths;
    variant._compile(resolverSource.replace(needle, replacement), variant.filename);
    return variant.exports.resolveWechatSearchResultObservation;
  };
  const mutationClicks = (label, needle, replacement, sample, mutate) => {
    const observation = make(sample);
    mutate(observation);
    assert.equal(mutatedResolve(needle, replacement)(observation, identity(sample)).status, "selected",
      `${label} removal must make its attack case click`);
  };
  mutationClicks("column", "Math.abs(column(words[wordIndex].left) - 62) <= 8", "true", friend, (o) => {
    boundary(o).words.find((word) => word.text === "搜").left += 9;
  });
  mutationClicks("prefix length", "[...text.slice(0, -POPUP_NETWORK_LABEL.length)].length <= 4", "true", friend, (o) => {
    boundary(o).text = "abcde搜索网络结果";
  });
  mutationClicks("contact header", "if (!headers.length) {", "if (!headers.length) return withEvidence(result); if (false) {", friend,
    (o) => { o.visualCandidates.shift(); });
  mutationClicks("other section", "if (visual.some((line) => isOtherSearchSection(line.text)",
    "if (false && visual.some((line) => isOtherSearchSection(line.text)", friend125, (o) => {
      o.visualCandidates[3].top = 130; o.visualCandidates[3].bottom = 140; o.visualCandidates[3].y = 135;
      o.uiaCandidates = [{ ...o.visualCandidates[1], name: friend125.expectedName }];
    });
  mutationClicks("nearest heading", "if (!header) return withEvidence(reject(\"search-r022\"));",
    "if (!header) return withEvidence(result);", friend125, (o) => {
      o.visualCandidates[0].top = 200; o.visualCandidates[0].bottom = 214; o.visualCandidates[0].y = 207;
      o.uiaCandidates = [{ ...o.visualCandidates[1], name: friend125.expectedName }];
    });
  mutationClicks("visual row", "if ([...visual, ...mergeVisualLines(visual.filter((line) => column(line.left) > 60))].some((line) => isUnsafeVisualText(line.text)",
    "if (false && [...visual, ...mergeVisualLines(visual.filter((line) => column(line.left) > 60))].some((line) => isUnsafeVisualText(line.text)", friend, (o) => {
      const name = o.visualCandidates[1];
      name.text = "网络查我"; name.right = name.left + 35;
      o.visualCandidates.push({ text: `微信号：${friend.query}`, left: name.right + 2,
        right: name.right + 130, top: name.top, bottom: name.bottom, x: name.right + 66, y: name.y });
    });
  mutationClicks("longer WeChat ID", "return longerId ? reject(\"search-r020\") : result;", "return result;", exactId,
    (o) => { o.visualCandidates[2].text = `微信号：${exactId.query}x`; });
  mutationClicks("missing popup fallback", "validRectangle(observation.popupBounds);",
    "validRectangle(observation.popupBounds || observation.cropBounds);", noisyFormula,
    (o) => { o.popupBounds = null; });
  if (process.platform === "win32") {
    let searchScript = "";
    openWechatSearchResult(friend.query, { pid: 11, hWnd: "22", searchIdentity: identity(friend),
      runner: (script) => { searchScript = script; return { ok: false, reason: "workflow_paused" }; } });
    assert.match(searchScript, /function Find-SearchPopup/u);
    assert.match(searchScript, /GetDpiForWindow/u);
    assert.match(searchScript, /words = @\(\$words/u);
    assert.doesNotMatch(searchScript, /Test-LocalRowsAgree|Read-SearchOcr(?:\s|\()|recognitionRecoveryCount/u);
    assert.match(searchScript, /\$reading\.boundaryOnly/u, "contrast recovery may add section labels, never substitute contact names");
    const matcherStart = searchScript.indexOf("function Test-NetworkSearchLabel");
    const matcherEnd = searchScript.indexOf("$headers = @(", matcherStart);
    assert.ok(matcherStart > 0 && matcherEnd > matcherStart);
    const initialization = searchScript.split(/\r?\n/u).filter((line) =>
      line.startsWith("$compactQuery =") || line.startsWith("$networkSearchPattern =")).join("\n");
    const cases = ["搜索网络结果", "〕搜索网络结果", "0搜索网络结果", "Q搜索网络结果",
      "-js̄搜索网络结果", "搜索网络结杲", "搜索网络结果甲", "搜一搜", "口搜一搜",
      "𐐀搜索网络结果", "𐒠搜索网络结果", "İ搜索网络结果", "İ搜一搜"];
    const input = Buffer.from(JSON.stringify(cases), "utf8").toString("base64");
    const replay = `$ErrorActionPreference='Stop'\n$query='${friend.query}'\n${initialization}\n`
      + `${searchScript.slice(matcherStart, matcherEnd)}\n`
      + `$cases=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}')))\n`
      + `@($cases | ForEach-Object { [bool](Test-NetworkSearchLabel @{text=[string]$_} @()) }) | ConvertTo-Json -Compress`;
    const replayed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(replay, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    assert.equal(replayed.status, 0, replayed.stderr || replayed.error?.message);
    assert.deepEqual(JSON.parse(replayed.stdout.trim().replace(/^\uFEFF/u, "")),
      cases.map((value) => isNetworkSearchLabel({ text: value }, friend.query)),
      "JavaScript and PowerShell exact matchers must agree on special Unicode prefixes");
  }
}
function checkSearchDryRunFixture() {
  const cases = require("./fixtures/2026-09-24-T10a-dryrun-fixture.json").cases;
  assert.equal(cases.length, 32);
  for (const sample of cases) {
    const lines = sample.lines.map((line) => ({ ...line,
      x: Math.round((line.left + line.right) / 2), y: Math.round((line.top + line.bottom) / 2) }));
    const observation = {
      uiaCandidates: [], ocrOk: true, cropBounds: sample.cropBounds,
      popupBounds: { left: sample.popup.left, top: sample.popup.top,
        right: sample.popup.left + sample.popup.width, bottom: sample.popup.top + sample.popup.height },
      popupDpi: sample.dpi, captureSource: sample.source,
      ...classifySearchLines(lines, sample.query)
    };
    const resolution = resolveWechatSearchResultObservation(observation,
      { query: sample.query, expectedName: sample.expectedName, queryType: "wechat_id" });
    if (sample.expected.decision === "no_click") {
      assert.notEqual(resolution.status, "selected", sample.id);
      assert.equal(resolution.rule_id, "search-r015", `${sample.id} should remain eligible for name fallback`);
    } else {
      const target = sample.lines[sample.expected.rowIndex];
      assert.equal(resolution.status, "selected", sample.id);
      assert.equal(resolution.candidate.y, Math.round((target.top + target.bottom) / 2), sample.id);
    }
  }
}

// Unattended runs: every place that reads the last-input tick (whatever the helper is called) must
// honour XIAOXI_UNATTENDED_INPUT, or a stray mouse move would abort that driver again.
for (const driver of fs.readdirSync(__dirname).filter((name) => name.endsWith(".cjs") && !name.includes("self_check"))) {
  const source = fs.readFileSync(path.join(__dirname, driver), "utf8");
  for (const call of source.matchAll(/(?<!extern bool )GetLastInputInfo\(ref /gu)) {
    const method = source.slice(source.lastIndexOf("static uint ", call.index), call.index);
    assert.match(method, /XIAOXI_UNATTENDED_INPUT|Unattended\) return 1u/u, `${driver}: input tick read at ${call.index} must honour unattended mode`);
  }
}
{
  // The search keystroke receipt ignores other activity when unattended but still needs our keys.
  const searchGuard = fs.readFileSync(path.join(__dirname, "wechat_search_input.cjs"), "utf8");
  assert.match(searchGuard, /public void Mouse\(\) \{ lock \(sync\) \{ if \(!Unattended\) external = true; \} \}/u);
  assert.match(searchGuard, /else if \(!Unattended\) external = true;/u);
  assert.match(searchGuard, /if \(Unattended\) \{\s*if \(active && received == expected\)/u);
}

(async () => {
  checkSearchDryRunFixture();
  checkSearchRecognitionMatrix();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-active-touch-"));

try {
  const isolatedCli = loadActiveTouchCliWithMockedState();
  assert.equal(
    isolatedCli.main(["node", "active_touch_cli.cjs", "status"]).blocked_reason,
    "data_dir_required"
  );
  assert.deepEqual(isolatedCli.calls, [], "a missing data directory must not reach the state machine");
  assert.equal(
    isolatedCli.main(["node", "active_touch_cli.cjs", "status", "--data-dir", "relative-data"]).blocked_reason,
    "data_dir_not_absolute"
  );
  assert.deepEqual(isolatedCli.calls, [], "a relative data directory must not reach the state machine");
  const isolatedAbsoluteDataDir = path.join(dir, "isolated-cli-runtime");
  assert.equal(
    isolatedCli.main(["node", "active_touch_cli.cjs", "status", "--data-dir", isolatedAbsoluteDataDir]).ok,
    true
  );
  assert.deepEqual(isolatedCli.calls, [isolatedAbsoluteDataDir]);
  const sourceTreeDataDir = path.join(__dirname, "test-runtime");
  assert.equal(
    isolatedCli.main(["node", "active_touch_cli.cjs", "status", "--data-dir", sourceTreeDataDir]).blocked_reason,
    "data_dir_inside_application"
  );
  assert.deepEqual(isolatedCli.calls, [isolatedAbsoluteDataDir], "an in-tree data directory must not reach the state machine");
  const appDataRuntimeDir = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "xiaoxi-active-touch-test", "active_touch");
  assert.equal(
    isolatedCli.main(["node", "active_touch_cli.cjs", "status", "--data-dir", appDataRuntimeDir]).ok,
    true
  );
  assert.deepEqual(isolatedCli.calls, [isolatedAbsoluteDataDir, appDataRuntimeDir]);
  const unknownCommand = isolatedCli.main([
    "node", "active_touch_cli.cjs", "unknown-command",
    "--task-id", "task-1", "--contact-id", "contact-1", "--current-index", "0"
  ]);
  assert.equal(unknownCommand.error, "Unknown command: unknown-command");
  assert.deepEqual(isolatedCli.taskContextCalls, [], "an unknown command must not load task state");
  assert.equal(
    runActiveTouchDevCli(["node", "active_touch_cli.dev.cjs", "status"]).blocked_reason,
    "data_dir_required"
  );
  assert.equal(
    runActiveTouchDevCli(["node", "active_touch_cli.dev.cjs", "status", "--data-dir", sourceTreeDataDir]).blocked_reason,
    "data_dir_inside_application"
  );
  assert.equal(
    runActiveTouchDevCli(["node", "active_touch_cli.dev.cjs", "set-real-send-arm", "--data-dir", "relative-data"]).blocked_reason,
    "data_dir_not_absolute"
  );

  assert.equal(normalizeAtomicSendResult({ ok: false, sendAttempted: false }).sendResult, "not_attempted");
  assert.equal(normalizeAtomicSendResult({ ok: true, sendAttempted: true }).sendResult, "outcome_unknown");
  assert.equal(normalizeAtomicSendResult({ ok: true, sendResult: "sent_verified" }).sendResult, "sent_verified");
  let momentsProbeCalls = 0;
  const momentsPost = {
    runtimeId: "42.7.10",
    automationId: "",
    structureVerified: true,
    feedDepth: 1,
    text: "测试账号 测试朋友圈内容 包含1张图片 刚刚",
    left: 120,
    top: 220,
    width: 480,
    height: 260
  };
  const momentsWindow = {
    ok: true,
    surfaceMode: "standalone",
    title: "朋友圈",
    className: "Qt51514QWindowIcon",
    automationId: "SNSWindow",
    identityMode: "automation_id",
    rootName: "朋友圈",
    rootControlType: "ControlType.Window",
    rootProcessId: 42,
    feedAutomationId: "sns_list",
    feedRuntimeId: "42.7.feed",
    feedCount: 1,
    processName: "Weixin",
    pid: 42,
    hWnd: "84",
    left: 40,
    top: 60,
    width: 900,
    height: 700,
    posts: [momentsPost]
  };
  assert.equal(prepareMomentsDryRun(dir, {}, () => { momentsProbeCalls += 1; return momentsWindow; }).blocked_reason, "moments_action_missing");
  assert.equal(momentsProbeCalls, 0);
  assert.equal(loadState(dir).moments_dry_run.status, "blocked");
  assert.equal(loadState(dir).moments_dry_run.blocked_reason, "moments_action_missing");
  assert.equal(prepareMomentsDryRun(dir, { mode: "unsupported", likeEnabled: true }, () => momentsWindow).blocked_reason, "moments_mode_invalid");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", commentEnabled: true }, () => momentsWindow).blocked_reason, "moments_comment_missing");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", commentEnabled: true, commentText: "x".repeat(501) }, () => momentsWindow).blocked_reason, "moments_comment_too_long");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ok: false, reason: "moments_window_not_found" })).blocked_reason, "moments_window_not_found");
  const momentsProbeFailure = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ok: false, reason: "powershell_timeout" }));
  assert.equal(momentsProbeFailure.blocked_reason, "powershell_timeout");
  const momentsProbeMissingReason = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ok: false }));
  assert.equal(momentsProbeMissingReason.blocked_reason, "moments_probe_failed");
  assert.match(momentsProbeFailure.error, /窗口检查执行失败/);
  const momentsAmbiguous = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ok: false, reason: "moments_window_ambiguous" }));
  assert.equal(momentsAmbiguous.blocked_reason, "moments_window_ambiguous");
  assert.match(momentsAmbiguous.error, /多个朋友圈窗口/);
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, automationId: "OtherWindow" })).blocked_reason, "moments_window_identity_mismatch");
  let invalidExpectedWindowProbeCalls = 0;
  const invalidExpectedWindow = prepareMomentsDryRun(
    dir,
    { mode: "targeted", likeEnabled: true, expectedWindow: { surfaceMode: "integrated", title: "微信" } },
    () => { invalidExpectedWindowProbeCalls += 1; return momentsWindow; }
  );
  assert.equal(invalidExpectedWindow.blocked_reason, "moments_window_identity_mismatch");
  assert.equal(invalidExpectedWindow.real_action_attempted, false);
  assert.equal(invalidExpectedWindowProbeCalls, 0, "an explicitly supplied invalid window lock must never fall back to wildcard discovery");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, pid: 0 })).blocked_reason, "moments_window_identity_mismatch");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, pid: undefined })).blocked_reason, "moments_window_identity_mismatch");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, hWnd: "0" })).blocked_reason, "moments_window_identity_mismatch");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, width: Number.NaN })).blocked_reason, "moments_window_identity_mismatch");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, height: 0 })).blocked_reason, "moments_window_identity_mismatch");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, posts: [] })).blocked_reason, "moments_post_not_found");
  const uiaPartialMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...momentsWindow,
    posts: [{ ...momentsPost, top: 20, height: 440, partialVisible: true }]
  }));
  assert.equal(uiaPartialMoments.blocked_reason, "moments_post_identity_missing", "UIA posts still require full visibility because they have no real menu control anchor");
  const visualPartialPost = {
    text: "测试账号 超长九宫格朋友圈正文 刚刚",
    identityText: "测试账号 超长九宫格朋友圈正文 刚刚",
    structureVerified: true,
    regionHash: "1".repeat(64),
    avatarHash: "2".repeat(64),
    layoutHash: "3".repeat(64),
    bounds: { left: 80, top: 100, width: 780, height: 650 },
    menuBounds: { left: 820, top: 724, width: 36, height: 24 },
    avatarBounds: { left: 88, top: 112, width: 48, height: 48 },
    partialVisible: true
  };
  const visualMomentsWindow = {
    ...momentsWindow,
    automationId: "",
    identityMode: "visual_mmui_render",
    feedAutomationId: "",
    feedRuntimeId: "",
    feedCount: 0,
    renderPaneName: "MMUIRenderSubWindowHW",
    renderPaneAutomationId: "",
    renderPaneControlType: "ControlType.Pane",
    renderPaneProcessId: 42,
    renderPaneRuntimeId: "42.7.render",
    renderPaneBounds: { left: 50, top: 70, width: 880, height: 680 },
    posts: [visualPartialPost]
  };
  const integratedExpectedSurface = {
    surfaceMode: "integrated",
    pid: 42,
    hWnd: "84",
    title: "微信",
    className: "mmui::MainWindow"
  };
  const integratedMomentsWindow = {
    ...visualMomentsWindow,
    ...integratedExpectedSurface,
    rootName: "微信"
  };
  let receivedIntegratedExpectedSurface = null;
  const integratedMoments = prepareMomentsDryRun(
    dir,
    { mode: "targeted", likeEnabled: true, expectedWindow: integratedExpectedSurface },
    (expectedWindow) => {
      receivedIntegratedExpectedSurface = expectedWindow;
      return integratedMomentsWindow;
    }
  );
  assert.deepEqual(receivedIntegratedExpectedSurface, integratedExpectedSurface, "the exact integrated host surface must reach the probe");
  assert.equal(integratedMoments.ok, true);
  assert.equal(integratedMoments.window.surfaceMode, "integrated");
  assert.equal(integratedMoments.window.className, integratedExpectedSurface.className);
  const integratedHostMismatch = prepareMomentsDryRun(
    dir,
    { mode: "targeted", likeEnabled: true, expectedWindow: integratedExpectedSurface },
    () => ({ ...integratedMomentsWindow, hWnd: "85" })
  );
  assert.equal(integratedHostMismatch.blocked_reason, "moments_window_identity_mismatch");
  assert.equal(integratedHostMismatch.real_action_attempted, false);
  const visualPartialMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => visualMomentsWindow);
  assert.equal(visualPartialMoments.ok, true, "a bottom-clipped visual post with complete identity, avatar, and menu anchors must prepare");
  assert.equal(visualPartialMoments.plan.target_partial_visible, true);
  assert.equal(visualPartialMoments.post_snapshot.source, "visual:windows_media_ocr");
  const visualMenuOutsidePane = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [{ ...visualPartialPost, menuBounds: { left: 820, top: 728, width: 36, height: 24 } }]
  }));
  assert.equal(visualMenuOutsidePane.blocked_reason, "moments_post_identity_missing", "a menu outside the render pane must not produce an observation lock");
  const ambiguousVisualPartial = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [visualPartialPost, { ...visualPartialPost }]
  }));
  assert.equal(ambiguousVisualPartial.blocked_reason, "moments_post_ambiguous", "duplicate partial visual anchors must remain non-actionable");
  assert.doesNotMatch(ambiguousVisualPartial.error, /已阻断|完整可见/u);
  const visualSafeSibling = {
    ...visualPartialPost,
    text: "另一个账号 可稳定识别的朋友圈正文 刚刚",
    identityText: "另一个账号 可稳定识别的朋友圈正文 刚刚",
    regionHash: "4".repeat(64),
    avatarHash: "5".repeat(64),
    layoutHash: "6".repeat(64),
    bounds: { left: 80, top: 180, width: 780, height: 360 },
    menuBounds: { left: 820, top: 500, width: 36, height: 24 },
    avatarBounds: { left: 88, top: 192, width: 48, height: 48 },
    partialVisible: false
  };
  const ambiguousVisualWithSafeSibling = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [visualPartialPost, { ...visualPartialPost }, visualSafeSibling]
  }));
  assert.equal(ambiguousVisualWithSafeSibling.ok, true, "ambiguous edge candidates must be skipped when another visual post is safe");
  assert.equal(ambiguousVisualWithSafeSibling.post_snapshot.identity_text, visualSafeSibling.identityText);
  const visualTopEdgePost = {
    ...visualSafeSibling,
    text: "top edge account top edge Moments content just now",
    identityText: "top edge account top edge Moments content just now",
    regionHash: "7".repeat(64),
    avatarHash: "8".repeat(64),
    layoutHash: "9".repeat(64),
    bounds: { left: 80, top: 72, width: 780, height: 360 },
    menuBounds: { left: 820, top: 392, width: 36, height: 24 },
    avatarBounds: { left: 88, top: 76, width: 48, height: 48 }
  };
  const visualTopEdgeOnly = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [visualTopEdgePost]
  }));
  assert.equal(visualTopEdgeOnly.blocked_reason, "moments_post_position_unsafe", "a top-edge visual post must be skipped before opening its menu");
  assert.equal(visualTopEdgeOnly.real_action_attempted, false);
  const visualTopEdgeWithSafeSibling = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [visualTopEdgePost, visualSafeSibling]
  }));
  assert.equal(visualTopEdgeWithSafeSibling.ok, true, "a top-edge candidate must not block a central safe sibling");
  assert.equal(visualTopEdgeWithSafeSibling.post_snapshot.identity_text, visualSafeSibling.identityText);
  assert.equal(visualTopEdgeWithSafeSibling.plan.visible_post_count, 1);
  assert.equal(visualTopEdgeWithSafeSibling.plan.target_partial_visible, false);
  const visualWithSkippedAnchorlessCandidate = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...visualMomentsWindow,
    posts: [
      { ...visualPartialPost, identityText: "", avatarHash: "", bounds: { ...visualPartialPost.bounds, top: 90 } },
      visualPartialPost
    ]
  }));
  assert.equal(visualWithSkippedAnchorlessCandidate.ok, true, "an anchorless candidate must not block another uniquely lockable visual post");
  assert.equal(visualWithSkippedAnchorlessCandidate.plan.visible_post_count, 1);
  const uiaWithSkippedRuntimeId = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...momentsWindow,
    posts: [{ ...momentsPost, runtimeId: "" }, momentsPost]
  }));
  assert.equal(uiaWithSkippedRuntimeId.ok, true, "a missing runtime id on one UIA item must not block a usable sibling");
  const centerMomentsPost = { ...momentsPost, runtimeId: "42.7.center", text: "中部账号 中部朋友圈内容 刚刚", top: 280 };
  const topMomentsPost = { ...momentsPost, runtimeId: "42.7.top", text: "顶部账号 顶部朋友圈内容 刚刚", top: 90, height: 160 };
  const bottomMomentsPost = { ...momentsPost, runtimeId: "42.7.bottom", text: "底部账号 底部朋友圈内容 刚刚", top: 520, height: 120 };
  const multipleVisibleMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...momentsWindow,
    posts: [bottomMomentsPost, topMomentsPost, centerMomentsPost]
  }));
  assert.equal(multipleVisibleMoments.ok, true);
  assert.equal(multipleVisibleMoments.plan.visible_post_count, 3);
  assert.equal(multipleVisibleMoments.post_snapshot.runtime_id, centerMomentsPost.runtimeId);
  const reorderedVisibleMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({
    ...momentsWindow,
    posts: [centerMomentsPost, bottomMomentsPost, topMomentsPost]
  }));
  assert.equal(reorderedVisibleMoments.post_snapshot.observation_id, multipleVisibleMoments.post_snapshot.observation_id);
  assert.equal(preferredVisibleMomentsPost(
    [bottomMomentsPost, topMomentsPost, centerMomentsPost],
    momentsWindow
  ).runtimeId, centerMomentsPost.runtimeId);
  assert.equal(preferredVisibleMomentsPost([
    { identityText: "底部", bounds: { left: 120, top: 520, width: 480, height: 120 } },
    { identityText: "中部", bounds: { left: 120, top: 280, width: 480, height: 260 } },
    { identityText: "顶部", bounds: { left: 120, top: 90, width: 480, height: 160 } }
  ], momentsWindow).identityText, "中部");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, posts: [{ ...momentsPost, runtimeId: "" }] })).blocked_reason, "moments_post_identity_missing");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, posts: [{ ...momentsPost, structureVerified: false, feedDepth: 2 }] })).blocked_reason, "moments_post_identity_missing");
  assert.equal(prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => ({ ...momentsWindow, posts: [{ ...momentsPost, structureVerified: true, feedDepth: 17 }] })).blocked_reason, "moments_post_identity_missing");
  const targetedMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true, commentEnabled: true, commentText: "  您好  " }, () => momentsWindow);
  assert.equal(targetedMoments.ok, true);
  assert.equal(targetedMoments.dry_run, true);
  assert.equal(targetedMoments.real_action_attempted, false);
  for (const unrelatedField of ["state", "contacts", "logs", "baseDir"]) {
    assert.equal(unrelatedField in targetedMoments, false, `Moments result must omit unrelated ${unrelatedField}`);
  }
  assert.deepEqual(targetedMoments.plan.action_order, ["comment", "like"]);
  assert.equal(targetedMoments.plan.comment_text, "您好");
  assert.equal(targetedMoments.plan.verification_level, "post_snapshot_only");
  assert.equal(targetedMoments.plan.target_verified, false);
  assert.equal(targetedMoments.window.className, "Qt51514QWindowIcon");
  assert.equal(targetedMoments.window.automationId, "SNSWindow");
  assert.equal(targetedMoments.window.hWnd, "84");
  assert.match(targetedMoments.post_snapshot.observation_id, /^[0-9a-f]{64}$/);
  assert.equal(targetedMoments.post_snapshot.source, "uia:sns_list");
  assert.equal(targetedMoments.post_snapshot.structure_verified, true);
  assert.equal(targetedMoments.post_snapshot.feed_depth, 1);
  assert.equal(targetedMoments.post_snapshot.label, momentsPost.text);
  assert.equal(targetedMoments.post_snapshot.like_state, "unknown");
  assert.equal(targetedMoments.post_snapshot.comment_state, "unknown");
  const repeatedMoments = prepareMomentsDryRun(dir, { mode: "targeted", likeEnabled: true }, () => momentsWindow);
  assert.equal(repeatedMoments.post_snapshot.observation_id, targetedMoments.post_snapshot.observation_id);
  assert.equal(loadState(dir).moments_dry_run.status, "prepared");
  assert.equal(loadState(dir).moments_dry_run.post_snapshot.observation_id, targetedMoments.post_snapshot.observation_id);
  const randomMoments = prepareMomentsDryRun(dir, { mode: "random", likeEnabled: true, commentEnabled: true, commentText: "您好" }, () => momentsWindow);
  assert.deepEqual(randomMoments.plan.action_order, ["like", "comment"]);
  const likeOnlyMoments = prepareMomentsDryRun(dir, { mode: "random", likeEnabled: true, commentText: "不应保存" }, () => momentsWindow);
  assert.equal(likeOnlyMoments.plan.comment_text, "");
  const liveMomentsProbe = probeWechatMomentsWindow();
  if (process.env.XIAOXI_REQUIRE_LIVE_MOMENTS_POST === "1") {
    assert.equal(liveMomentsProbe.ok, true, `live Moments post recognition required: ${JSON.stringify(liveMomentsProbe)}`);
  }
  if (liveMomentsProbe.ok) {
    assert.equal(liveMomentsProbe.title, "朋友圈");
    assert.equal(liveMomentsProbe.automationId, "SNSWindow");
    assert.equal(["Weixin", "WeChat"].includes(liveMomentsProbe.processName), true);
    assert.equal(liveMomentsProbe.posts.length >= 1, true);
    assert.equal(typeof liveMomentsProbe.posts[0].runtimeId, "string");
  } else {
    assert.equal(["moments_window_not_found", "moments_window_ambiguous", "moments_window_identity_mismatch", "moments_feed_not_found", "moments_post_not_found", "moments_post_ambiguous", "moments_post_changed", "moments_post_identity_missing", "powershell_timeout", "powershell_failed"].includes(liveMomentsProbe.reason), true);
  }
  const momentsSource = fs.readFileSync(path.join(__dirname, "moments_dry_run.dev.cjs"), "utf8");
  assert.match(momentsSource, /const MOMENTS_STRUCTURAL_PROBE_TIMEOUT_MS = 5_000;/u);
  assert.match(momentsSource, /\["moments_feed_not_found", "moments_window_not_found", "powershell_timeout"\]\.includes\(windowResult\?\.reason\)/u);
  assert.match(momentsSource, /function preferredVisibleMomentsPost\(posts, viewportBounds, targetPost = null\)/u);
  assert.match(momentsSource, /\$fullyVisible = \$rect\.Left[\s\S]*?if \(-not \$fullyVisible\) \{ continue \}/u);
  assert.match(momentsSource, /\$hadIdentityMissing = \$false/u);
  assert.match(momentsSource, /if \(\[string\]::IsNullOrWhiteSpace\(\$runtimeId\)\) \{ \$hadIdentityMissing = \$true; continue \}/u);
  assert.doesNotMatch(momentsSource, /IsNullOrWhiteSpace\(\$runtimeId\)\) \{ return @\{ ok = \$false; reason = "moments_post_identity_missing"/u);
  assert.match(momentsSource, /selectVisibleMomentsPost\(posts, renderPaneBounds, options\.targetPost\)/u);
  assert.match(momentsSource, /target_partial_visible: snapshotResult\.partialVisible === true/u);
  assert.doesNotMatch(momentsSource, /请调整到只完整显示一条/u);
  assert.doesNotMatch(momentsSource, /未找到可安全锁定的完整可见朋友圈内容/u);
  assert.doesNotMatch(momentsSource, /已阻断：/u);
  for (const blockedToken of [
    "SetCursorPos",
    "mouse_event",
    "SendInput",
    "keybd_event",
    "SendKeys",
    "SetFocus",
    "InvokePattern",
    "LegacyIAccessiblePattern",
    "ExpandCollapsePattern",
    "SelectionItemPattern",
    "TogglePattern",
    "ScrollPattern",
    "SetScrollPercent",
    "Get-Clipboard",
    "Set-Clipboard",
    "Clipboard",
    "CopyFromScreen",
    "BitBlt",
    "OCR"
  ]) {
    assert.equal(momentsSource.includes(blockedToken), false, `Moments read-only probe must not contain ${blockedToken}`);
  }
  const momentsCliDir = path.join(dir, "moments-cli");
  const momentsCliPath = path.join(__dirname, "moments_dry_run_cli.dev.cjs");
  const momentsCli = spawnSync(process.execPath, [momentsCliPath, "moments-dry-run", "--mode", "targeted", "--comment-enabled", "--comment-text-base64", Buffer.from("   ", "utf8").toString("base64"), "--data-dir", momentsCliDir], {
    cwd: path.resolve(__dirname, "../.."),
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(momentsCli.status, 1);
  assert.equal(JSON.parse(momentsCli.stdout.trim()).blocked_reason, "moments_comment_missing");
  assert.equal(fs.existsSync(path.join(momentsCliDir, "state.json")), true);
  const momentsUnicodeCliDir = path.join(dir, "moments-cli-unicode");
  const momentsUnicodeCli = spawnSync(process.execPath, [momentsCliPath, "moments-dry-run", "--mode", "invalid", "--comment-enabled", "--comment-text-base64", Buffer.from("  您好  ", "utf8").toString("base64"), "--data-dir", momentsUnicodeCliDir], {
    cwd: path.resolve(__dirname, "../.."),
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(momentsUnicodeCli.status, 1);
  assert.equal(JSON.parse(momentsUnicodeCli.stdout.trim()).blocked_reason, "moments_mode_invalid");
  assert.equal(loadState(momentsUnicodeCliDir).moments_dry_run.comment_text, "您好");
  const developmentCliDir = path.join(dir, "development-cli-empty-message");
  saveState(developmentCliDir, {
    ...loadState(developmentCliDir),
    calibrated: true,
    target_selected: true,
    conversation_verified: true,
    message_input_done: true,
    message_draft: "已保存草稿"
  });
  const developmentCliPath = path.join(__dirname, "active_touch_cli.dev.cjs");
  const isolatedCliRuntimeDir = path.join(dir, "isolated-cli-runtime");
  const isolatedCliContactsDir = path.join(dir, "isolated-cli-contacts");
  fs.mkdirSync(isolatedCliContactsDir, { recursive: true });
  fs.writeFileSync(path.join(isolatedCliContactsDir, "contacts.json"), JSON.stringify([{ id: "cli-isolated", name: "CLI Isolated", wechatId: "cli-isolated", allowed: true }]), "utf8");
  const isolatedCliSelection = spawnSync(process.execPath, [developmentCliPath, "select-customer", "--data-dir", isolatedCliRuntimeDir, "--contacts-dir", isolatedCliContactsDir, "--id", "cli-isolated"], {
    cwd: path.resolve(__dirname, "../.."),
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(isolatedCliSelection.status, 0);
  assert.equal(JSON.parse(isolatedCliSelection.stdout.trim()).state.selected_customer.id, "cli-isolated");
  assert.equal(fs.existsSync(path.join(isolatedCliRuntimeDir, "contacts.json")), false);
  const explicitEmptyMessage = spawnSync(process.execPath, [developmentCliPath, "send", "--data-dir", developmentCliDir, "--message"], {
    cwd: path.resolve(__dirname, "../.."),
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(explicitEmptyMessage.status, 0);
  assert.equal(JSON.parse(explicitEmptyMessage.stdout.trim()).blocked_reason, "empty_message");

  const longPowerShellProbe = `$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8\n$padding = "${"x".repeat(16000)}"\n@{ ok = $true; length = $padding.Length; value = "微信发送" } | ConvertTo-Json -Compress`;
  assert.deepEqual(
    runPowerShell(longPowerShellProbe, {}, { ensure: false }),
    { ok: true, length: 16000, value: "微信发送" }
  );
  const scriptScopeProbe = `$matched = $null\n$callback = { $script:matched = "bound" }\n& $callback\n@{ ok = $true; matched = $matched } | ConvertTo-Json -Compress`;
  assert.deepEqual(runPowerShell(scriptScopeProbe, {}, { ensure: false }), { ok: true, matched: "bound" });
  assert.deepEqual(
    runPowerShell('@{ ok = $false; reason = "probe_reason" } | ConvertTo-Json -Compress\nexit', {}, { ensure: false }),
    { ok: false, reason: "probe_reason" }
  );
  assert.deepEqual(runPowerShell("exit 7", {}, { ensure: false }), { ok: false, reason: "powershell_failed" });
  assert.deepEqual(runPowerShell("exit 0", {}, { ensure: false }), { ok: false, reason: "powershell_output_invalid" });

  const task = createTask(
    "{称呼}，您好",
    [
      { id: "task-1", name: "默认名", remark: "备注名", nickname: "昵称", allowed: true },
      { id: "task-2", name: "昵称客户", nickname: "昵称客户", allowed: true },
      { id: "task-3", name: "禁用客户", allowed: false }
    ],
    "2026-07-09T00:00:00.000Z"
  );
  assert.equal(task.total, 2);
  assert.equal(task.results[0].contact.source, "微信通讯录");
  assert.match(fillTouchTemplate(task.script, task.results[0].contact), /^(您好|早上好|中午好|下午好|晚上好)，$/u);
  assert.match(fillTouchTemplate(task.script, task.results[1].contact), /^(您好|早上好|中午好|下午好|晚上好)，$/u);
  task.status = "paused";
  task.results[0].status = "blocked";
  assert.equal(hasUnfinishedPausedTask(task, "{称呼}，您好"), true);
  assert.equal(hasUnfinishedPausedTask(task, "其他话术"), true);
  task.status = "running";
  task.current_index = 1;
  task.results[0].status = "processing";
  assert.equal(publicTaskState(task).task.current_contact.name, "备注名");
  assert.equal(publicTaskState(task).task.next_contact.name, "昵称客户");
  task.results[0].status = "blocked";
  task.status = "paused";
  saveTaskState(dir, task);
  assert.equal(loadTaskState(dir).total, 2);
  assert.equal(fs.existsSync(taskBackupPath(dir)), true);
  const originalRenameSync = fs.renameSync;
  let transientRenameFailures = 0;
  fs.renameSync = (source, destination) => {
    if (destination === path.join(dir, "touch_task.json") && transientRenameFailures < 2) {
      transientRenameFailures += 1;
      const error = new Error("simulated Windows file lock");
      error.code = "EPERM";
      throw error;
    }
    return originalRenameSync(source, destination);
  };
  try {
    assert.doesNotThrow(() => saveTaskState(dir, task), "a short Windows file lock must not pause the task");
  } finally {
    fs.renameSync = originalRenameSync;
  }
  assert.equal(transientRenameFailures, 2);
  const intact = loadTaskState(dir);
  const interrupted = spawnSync(process.execPath, [
    "-e",
    "const fs=require('node:fs'); const file=process.argv[1]; const handle=fs.openSync(file,'w'); fs.writeFileSync(handle,'{\\\"status\\\":'); fs.fsyncSync(handle); fs.closeSync(handle); process.exit(99);",
    `${path.join(dir, "touch_task.json")}.tmp`
  ]);
  assert.equal(interrupted.status, 99);
  assert.equal(loadTaskState(dir).id, intact.id);
  fs.writeFileSync(path.join(dir, "touch_task.json"), "{broken", "utf8");
  const restoredFromBackup = loadTaskState(dir);
  assert.equal(restoredFromBackup.status, "paused");
  assert.equal(restoredFromBackup.recovery_notice, "restored_from_backup");
  fs.writeFileSync(path.join(dir, "touch_task.json"), "{broken", "utf8");
  fs.writeFileSync(taskBackupPath(dir), "{broken", "utf8");
  assert.equal(loadTaskState(dir).integrity_error, "task_state_corrupt");
  saveTaskState(dir, task);
  fs.writeFileSync(path.join(dir, "touch_task.json"), `\uFEFF${JSON.stringify(task)}`, "utf8");
  assert.equal(loadTaskState(dir).total, 2);
  task.status = "running";
  task.current_index = 1;
  task.results[1].status = "processing";
  saveTaskState(dir, task);
  const recoveredTask = recoverInterruptedTask(dir);
  assert.equal(recoveredTask.status, "paused");
  assert.equal(recoveredTask.results[1].status, "pending");

  const validContacts = Array.from({ length: 51 }, (_, index) => ({
    id: `wxid_batch_${index + 1}`,
    name: `批次客户${index + 1}`,
    remark: `批次客户${index + 1}`,
    nickname: `昵称${index + 1}`,
    wxid: `wxid_batch_${index + 1}`,
    wechatId: `batch-${index + 1}`,
    wechatAccountId: "account-a",
    syncedAt: "2026-07-11T00:00:00.000Z",
    allowed: true
  }));
  // A large task can still have a draft backup in flight when the pre-click barrier is saved.
  {
    const largeDir = path.join(dir, "large-checkpoint");
    const rows = Array.from({ length: 250 }, (_, i) => ({ ...validContacts[0], id: `id${i}`, wxid: `wx${i}`, wechatId: `demo${i}` }));
    let large = authorizeTask(createTask("隔离验证", rows, new Date().toISOString(), { executionMode: "real_send" }), new Date().toISOString());
    large.status = "running";
    large = saveTaskState(largeDir, large);
    const write = fs.promises.writeFile;
    let draftWrite;
    try {
      fs.promises.writeFile = (...args) => (draftWrite = write(...args));
      large.results[0].status = "generated";
      large = saveTaskState(largeDir, large);
      assert.ok(draftWrite);
      large.results[0].status = "prepared";
      saveTaskState(largeDir, large);
      await draftWrite;
      await new Promise((resolve) => setImmediate(resolve));
    } finally { fs.promises.writeFile = write; }
    fs.writeFileSync(path.join(largeDir, "touch_task.json"), "{truncated");
    const restored = loadTaskState(largeDir);
    assert.equal(restored.recovery_notice, "restored_from_backup");
    assert.equal(restored.results[0].status, "prepared", "late draft backup must not roll back the pre-click checkpoint");
    restored.status = "running";
    Object.assign(restored.results[0], { status: "preparing", message_parts: [
      { status: "sent_verified" }, { status: "prepared" }, { status: "pending" }
    ] });
    saveTaskState(largeDir, restored);
    const parts = JSON.parse(fs.readFileSync(path.join(largeDir, "touch_task.json.bak"), "utf8")).results[0].message_parts;
    assert.equal(parts[1].status, "prepared", "a part's click barrier must be in the backup before the executor continues");
    restored.results[0].message_parts[1].status = "sent_verified";
    saveTaskState(largeDir, restored, { checkpoint: true });
    fs.writeFileSync(path.join(largeDir, "touch_task.json"), "{truncated");
    assert.equal(loadTaskState(largeDir).results[0].message_parts[1].status, "sent_verified",
      "a pause immediately after verification must not roll a large backup back to prepared");
  }
  const classified = classifyContacts([
    ...validContacts,
    { ...validContacts[0], id: "duplicate-name", wxid: "duplicate-name", wechatId: "duplicate-name" },
    { ...validContacts[1], id: "missing-wechat", wxid: "missing-wechat", name: "空微信号", remark: "空微信号", wechatId: "" },
    { ...validContacts[2], id: "disabled", wxid: "disabled", name: "已停用", remark: "已停用", wechatId: "disabled", allowed: false }
  ]);
  // A contact without a WeChat ID is searched by name (title must match), so it is kept when its
  // name is unique (2026-11-17: 15–30% of real synced lists were left out) and left out when not.
  assert.equal(classified.eligible.length, 53, "duplicate display names remain safe when each contact has a unique exact WeChat ID");
  assert.equal(classified.eligible.some((row) => row.id === "missing-wechat"), true, "a unique name without a WeChat ID is reached by name");
  assert.equal(classified.excluded.filter((row) => row.reason_code === "contact_name_not_unique").length, 0);
  assert.equal(classified.excluded.some((row) => row.reason_code === "wechat_id_missing"), false);
  const noIdTwins = classifyContacts([
    validContacts[0],
    { ...validContacts[1], id: "no-id-a", wxid: "no-id-a", name: "同名无号", remark: "同名无号", wechatId: "" },
    { ...validContacts[2], id: "no-id-b", wxid: "no-id-b", name: "同名无号", remark: "同名无号", wechatId: "" }
  ]);
  assert.deepEqual(noIdTwins.eligible.map((row) => row.id), [validContacts[0].id]);
  assert.deepEqual(noIdTwins.excluded.map((row) => row.reason_code), ["contact_name_not_unique", "contact_name_not_unique"],
    "a name shared by two contacts without a WeChat ID cannot be told apart by a name search");
  // Review 2026-11-17: a blocked friend still appears in WeChat's search, and the title check
  // ignores symbols, emoji, spaces and case, so those count as the same name.
  const noIdLookalikes = classifyContacts([
    validContacts[0],
    { ...validContacts[1], id: "no-id-c", wxid: "no-id-c", name: "张三", remark: "张三", wechatId: "" },
    { ...validContacts[2], id: "blocked", wxid: "blocked", name: "张三", remark: "张三", wechatId: "blocked-id", allowed: false },
    { ...validContacts[3], id: "no-id-d", wxid: "no-id-d", name: "李四", remark: "李四", wechatId: "" },
    { ...validContacts[4], id: "emoji", wxid: "emoji", name: "李四🌸", remark: "李四🌸", wechatId: "emoji-id" },
    { ...validContacts[5], id: "no-id-e", wxid: "no-id-e", name: "王五", remark: "王五", wechatId: "" }
  ]);
  assert.deepEqual(noIdLookalikes.excluded.filter((row) => row.reason_code === "contact_name_not_unique").map((row) => row.contact.id).sort(),
    ["no-id-c", "no-id-d"], "a blocked friend or a name that differs only by an emoji makes a name search ambiguous");
  assert.equal(noIdLookalikes.eligible.some((row) => row.id === "no-id-e"), true);
  assert.equal(classified.excluded.some((row) => row.reason_code === "contact_disabled"), true);
  const duplicateWechatIds = classifyContacts([
    validContacts[0],
    { ...validContacts[1], wechatId: validContacts[0].wechatId }
  ]);
  assert.equal(duplicateWechatIds.eligible.length, 0);
  assert.equal(duplicateWechatIds.excluded.filter((row) => row.reason_code === "contact_identity_not_unique").length, 2);

  const batchTask = createTask("批量测试", validContacts, "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  const currentBuildTask = createTask("当前版本", validContacts.slice(0, 1), "2026-07-11T00:00:00.000Z", {
    executionMode: "real_send",
    sourceBuildId: "build-current"
  });
  assert.equal(markPreviousBuildTask(currentBuildTask, "build-current").changed, false);
  const previousBuildTask = markPreviousBuildTask(currentBuildTask, "build-next");
  assert.equal(previousBuildTask.changed, true);
  assert.equal(previousBuildTask.task.status, "paused");
  assert.equal(previousBuildTask.task.previous_build_task, true);
  assert.equal(previousBuildTask.task.batch_authorization, null);
  assert.match(previousBuildTask.task.pause_reason, /上一版本/);
  assert.equal(batchTask.version, 4);
  assert.equal(batchTask.execution_mode, "real_send");
  assert.equal(batchTask.total, 51);
  assert.equal(batchTask.batch_size, 50);
  assert.equal(batchTask.batch_end_index, 50);
  assert.equal(batchTask.results[0].contact.wxid, "wxid_batch_1");
  assert.ok(batchTask.snapshot_hash);
  assert.equal(isBatchAuthorized(batchTask), true);
  assert.equal(isBatchAuthorized({ ...batchTask, snapshot_hash: "changed" }), false);
  assert.equal(isBatchAuthorized({ ...batchTask, current_index: batchTask.batch_end_index }), true);
  const pausedGenerated = createTask("pause", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  pausedGenerated.status = "paused";
  pausedGenerated.phase = "paused";
  pausedGenerated.results[0].status = "generated";
  assert.equal(hasUnfinishedPausedTask(pausedGenerated), true);
  pausedGenerated.results[0].status = "prepared";
  pausedGenerated.results[0].retry_blocked = true;
  assert.equal(hasUnfinishedPausedTask(pausedGenerated), false);
  batchTask.status = "paused";
  batchTask.phase = "awaiting_batch_continue";
  batchTask.current_index = 50;
  const secondBatch = authorizeNextBatch(batchTask, "2026-07-11T00:01:00.000Z");
  assert.equal(secondBatch.status, "running");
  assert.equal(secondBatch.current_batch, 2);
  assert.equal(secondBatch.batch_start_index, 50);
  assert.equal(secondBatch.batch_end_index, 51);
  assert.ok(secondBatch.batch_authorization?.id);
  assert.equal(sendDelayMs(), 5000);

  const legacyTask = { ...batchTask, version: 2 };
  delete legacyTask.execution_mode;
  saveTaskState(dir, legacyTask);
  assert.equal(loadTaskState(dir).version, 2);
  assert.notEqual(loadTaskState(dir).execution_mode, "real_send");

  const compatibleV3 = createTask("兼容旧任务", validContacts.slice(0, 2), "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  compatibleV3.version = 3;
  compatibleV3.snapshot_hash_version = 1;
  compatibleV3.status = "paused";
  compatibleV3.phase = "awaiting_batch_continue";
  compatibleV3.current_index = 1;
  compatibleV3.results[0].status = "sent_verified";
  compatibleV3.snapshot_hash = crypto.createHash("sha256").update(JSON.stringify({
    script: compatibleV3.script,
    accountId: compatibleV3.wechat_account_id,
    contacts: compatibleV3.results.map((result) => ({ identity_hash: result.identity_hash, contact: result.contact }))
  })).digest("hex");
  fs.writeFileSync(path.join(dir, "touch_task.json"), JSON.stringify(compatibleV3), "utf8");
  const loadedV3 = loadTaskState(dir);
  assert.equal(loadedV3.version, 4);
  assert.equal(loadedV3.current_index, 1);
  assert.equal(loadedV3.results[0].status, "sent_verified");
  assert.equal(loadedV3.phase, "paused");

  const futureTask = { ...createTask("future", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" }), version: 5 };
  saveTaskState(dir, futureTask);
  const blockedFutureTask = loadTaskState(dir);
  assert.equal(blockedFutureTask.version, 5);
  assert.equal(blockedFutureTask.status, "blocked");
  assert.equal(blockedFutureTask.integrity_error, "unsupported_task_version");
  assert.equal(recoverInterruptedTask(dir).integrity_error, "unsupported_task_version");

  const preparedCrash = createTask("prepared", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  preparedCrash.results[0].status = "sending";
  saveTaskState(dir, preparedCrash);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: preparedCrash.id, contact_id: preparedCrash.results[0].id, current_index: 0 },
    real_send_status: "prepared",
    real_send_attempt_key: "prepared-key",
    real_send_attempts: { "prepared-key": "prepared" }
  }), "utf8");
  const preparedRecovered = recoverInterruptedTask(dir);
  assert.equal(preparedRecovered.status, "paused");
  assert.equal(preparedRecovered.phase, "awaiting_unknown_resolution");
  assert.equal(preparedRecovered.results[0].status, "outcome_unknown");
  assert.equal(preparedRecovered.results[0].crash_recovered_from, "prepared");
  assert.equal(preparedRecovered.results[0].awaiting_resolution, true);
  assert.equal(preparedRecovered.results[0].retry_blocked, true);

  // The previous contact's verified receipt must not be read as the next
  // contact's after a crash between selecting that contact and preparing it.
  const staleKeyCrash = createTask("stale-key", validContacts.slice(0, 2), "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  staleKeyCrash.results[0].status = "sent_verified";
  staleKeyCrash.results[0].attempt_key = "first-key";
  staleKeyCrash.current_index = 1;
  staleKeyCrash.results[1].message = "第二位联系人的消息";
  staleKeyCrash.results[1].status = "sending";
  saveTaskState(dir, staleKeyCrash);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: staleKeyCrash.id, contact_id: staleKeyCrash.results[1].id, current_index: 1 },
    selected_customer: { id: staleKeyCrash.results[1].id },
    real_send_status: "not_sent",
    real_send_attempt_key: "first-key",
    real_send_attempts: { "first-key": "sent_verified" }
  }), "utf8");
  const staleKeyRecovered = recoverInterruptedTask(dir);
  assert.notEqual(staleKeyRecovered.results[1].status, "sent_verified", "a stale receipt must not mark an unsent contact as sent");
  assert.equal(staleKeyRecovered.current_index, 1);
  const selectAfterSendDir = path.join(dir, "select-after-send");
  fs.mkdirSync(selectAfterSendDir, { recursive: true });
  fs.writeFileSync(path.join(selectAfterSendDir, "contacts.json"), JSON.stringify(validContacts.slice(0, 2)), "utf8");
  saveState(selectAfterSendDir, { ...loadState(selectAfterSendDir), real_send_attempt_key: "first-key", real_send_attempts: { "first-key": "sent_verified" } });
  const reselected = selectCustomer(selectAfterSendDir, validContacts[1].id);
  assert.equal(reselected.ok, true);
  assert.equal(reselected.state.real_send_attempt_key, "", "selecting a contact clears the previous attempt key");
  assert.equal(reselected.state.real_send_attempts["first-key"], "sent_verified", "the previous receipt stays in the ledger");

  const sendingWithoutExecutionState = createTask("sending-without-execution-state", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  sendingWithoutExecutionState.results[0].message = "崩溃窗口测试消息";
  sendingWithoutExecutionState.results[0].status = "sending";
  sendingWithoutExecutionState.results[0].send_attempted = null;
  saveTaskState(dir, sendingWithoutExecutionState);
  fs.rmSync(path.join(dir, "state.json"), { force: true });
  const sendingWithoutExecutionStateRecovered = recoverInterruptedTask(dir);
  assert.equal(sendingWithoutExecutionStateRecovered.status, "paused");
  assert.equal(sendingWithoutExecutionStateRecovered.phase, "awaiting_unknown_resolution");
  assert.equal(sendingWithoutExecutionStateRecovered.results[0].status, "outcome_unknown", "an unmatched production sending marker must enter manual resolution");
  assert.equal(sendingWithoutExecutionStateRecovered.results[0].awaiting_resolution, true);
  assert.equal(sendingWithoutExecutionStateRecovered.results[0].retry_blocked, true, "a sending result without matching execution state requires manual review");

  const mismatchedExecutionState = createTask("sending-mismatched-execution-state", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  mismatchedExecutionState.results[0].message = "三键不匹配测试消息";
  mismatchedExecutionState.results[0].status = "sending";
  mismatchedExecutionState.results[0].send_attempted = null;
  saveTaskState(dir, mismatchedExecutionState);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: "another-task", contact_id: mismatchedExecutionState.results[0].id, current_index: 0 },
    real_send_status: "sent_verified",
    real_send_attempt_key: "mismatched-key",
    real_send_attempts: { "mismatched-key": "sent_verified" }
  }), "utf8");
  const mismatchedExecutionStateRecovered = recoverInterruptedTask(dir);
  assert.equal(mismatchedExecutionStateRecovered.phase, "awaiting_unknown_resolution", "a mismatched ledger context must fail closed like a missing ledger");
  assert.equal(mismatchedExecutionStateRecovered.results[0].status, "outcome_unknown");
  assert.equal(mismatchedExecutionStateRecovered.results[0].awaiting_resolution, true);

  const multipartCrash = createTask("multipart-sending-without-execution-state", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  multipartCrash.results[0].message = "图文崩溃窗口测试消息";
  multipartCrash.results[0].status = "sending";
  multipartCrash.results[0].send_attempted = null;
  multipartCrash.results[0].message_parts = [
    { kind: "text", signature: "text", status: "sent_verified" },
    { kind: "image", signature: "image", status: "sending" },
    { kind: "link", signature: "link", status: "pending" }
  ];
  saveTaskState(dir, multipartCrash);
  fs.rmSync(path.join(dir, "state.json"), { force: true });
  const multipartCrashRecovered = recoverInterruptedTask(dir);
  assert.equal(multipartCrashRecovered.phase, "awaiting_unknown_resolution");
  assert.equal(multipartCrashRecovered.results[0].message_parts.filter((part) => part.status === "outcome_unknown").length, 1, "exactly the in-flight multipart segment must enter manual resolution");
  assert.equal(multipartCrashRecovered.results[0].message_parts[1].status, "outcome_unknown");

  // 2026-11-15: a restart while still searching/typing ("preparing", before the executor's
  // "prepared" ledger mark) used to count the contact as sent; it is tried again instead.
  const preparingCrash = createTask("preparing-crash", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  preparingCrash.results[0].message = "准备阶段崩溃测试消息";
  preparingCrash.results[0].status = "preparing";
  preparingCrash.results[0].send_attempted = null;
  saveTaskState(dir, preparingCrash);
  fs.rmSync(path.join(dir, "state.json"), { force: true });
  const preparingRecovered = recoverInterruptedTask(dir);
  assert.equal(preparingRecovered.results[0].status, "generated", "a contact interrupted before the click is tried again");
  assert.equal(preparingRecovered.results[0].retry_blocked, false);
  assert.equal(preparingRecovered.results[0].send_attempted, false);
  assert.equal(preparingRecovered.results[0].crash_recovered_from, "preparing");
  assert.notEqual(preparingRecovered.phase, "awaiting_unknown_resolution");
  // The executor's ledger still wins: "prepared" right before the click stays ambiguous.
  const preparingWithLedger = createTask("preparing-with-ledger", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  preparingWithLedger.results[0].message = "准备阶段账本测试消息";
  preparingWithLedger.results[0].status = "preparing";
  preparingWithLedger.results[0].send_attempted = null;
  saveTaskState(dir, preparingWithLedger);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: preparingWithLedger.id, contact_id: preparingWithLedger.results[0].id, current_index: 0 },
    real_send_status: "prepared", real_send_attempt_key: "k1", real_send_attempts: { k1: "prepared" }
  }), "utf8");
  const preparingLedgerRecovered = recoverInterruptedTask(dir);
  assert.equal(preparingLedgerRecovered.results[0].status, "outcome_unknown", "a ledger 'prepared' is never retried");
  assert.equal(preparingLedgerRecovered.results[0].crash_recovered_from, "prepared");
  assert.equal(preparingLedgerRecovered.results[0].retry_blocked, true);
  fs.rmSync(path.join(dir, "state.json"), { force: true });
  // Multipart: a part still preparing resumes; a part that reached the sender stays ambiguous.
  const preparingParts = createTask("preparing-parts", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  preparingParts.results[0].message = "图文准备阶段测试消息";
  preparingParts.results[0].status = "preparing";
  preparingParts.results[0].send_attempted = null;
  preparingParts.results[0].message_parts = [
    { kind: "text", signature: "text", status: "sent_verified" },
    { kind: "image", signature: "image", status: "preparing" }
  ];
  saveTaskState(dir, preparingParts);
  const preparingPartsRecovered = recoverInterruptedTask(dir);
  assert.equal(preparingPartsRecovered.results[0].status, "generated");
  assert.deepEqual(preparingPartsRecovered.results[0].message_parts.map((part) => part.status), ["sent_verified", "pending"],
    "the sent text stays sent; the image that never reached the sender is sent after the restart");
  const preparingPartClicked = createTask("preparing-part-clicked", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  preparingPartClicked.results[0].message = "图文点击阶段测试消息";
  preparingPartClicked.results[0].status = "preparing";
  preparingPartClicked.results[0].send_attempted = null;
  preparingPartClicked.results[0].message_parts = [
    { kind: "text", signature: "text", status: "sent_verified" },
    { kind: "image", signature: "image", status: "clicked" }
  ];
  saveTaskState(dir, preparingPartClicked);
  const preparingPartClickedRecovered = recoverInterruptedTask(dir);
  assert.equal(preparingPartClickedRecovered.results[0].message_parts[1].status, "outcome_unknown", "a clicked part is never resent");
  assert.equal(preparingPartClickedRecovered.phase, "awaiting_unknown_resolution");

  async function workflowCrashRecoveryCase(rowStatus, multipart = false, settings = {}) {
    const workflowRoot = fs.mkdtempSync(path.join(os.tmpdir(), `xiaoxi-touch-${rowStatus}-recovery-`));
    const imageIds = multipart ? ["a".repeat(64)] : [];
    const contacts = settings.contacts || [validContacts[0]];
    const workflowRecord = {
      id: crypto.randomUUID(),
      payload: { script: `闸门层 ${rowStatus} 崩溃恢复测试`, contacts, ...(multipart ? { imageIds } : {}) },
      progress: { done: settings.currentIndex || 0, total: contacts.length },
      status: settings.recordStatus || "running"
    };
    const workflowTaskDir = path.join(workflowRoot, "workflow-tasks", crypto.createHash("sha256").update(workflowRecord.id).digest("hex"));
    let workflowCrash = createTask(workflowRecord.payload.script, workflowRecord.payload.contacts, "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
    workflowCrash.id = workflowRecord.id;
    workflowCrash = authorizeTask(workflowCrash, "2026-07-11T00:00:00.000Z");
    workflowCrash.results[0].message = `闸门层 ${rowStatus} 崩溃恢复测试消息`;
    workflowCrash.results[0].status = rowStatus;
    workflowCrash.results[0].send_attempted = settings.sendAttempted === undefined ? null : settings.sendAttempted;
    if (settings.retryBlocked !== undefined) workflowCrash.results[0].retry_blocked = settings.retryBlocked;
    if (settings.retryCount !== undefined) workflowCrash.results[0].outcome_unknown_retry_count = settings.retryCount;
    if (settings.awaitingResolution !== undefined) workflowCrash.results[0].awaiting_resolution = settings.awaitingResolution;
    workflowCrash.status = settings.taskStatus || "running";
    if (settings.phase) workflowCrash.phase = settings.phase;
    if (settings.currentIndex !== undefined) workflowCrash.current_index = settings.currentIndex;
    if (multipart) {
      workflowCrash.results[0].message_parts = settings.messageParts || [
        { kind: "text", signature: "text", status: "sent_verified" },
        { kind: "image", signature: "image", status: rowStatus }
      ];
    }
    saveTaskState(workflowTaskDir, workflowCrash);
    const workflowSignature = crypto.createHash("sha256").update(JSON.stringify({
      script: workflowRecord.payload.script,
      contacts: workflowRecord.payload.contacts.map(identityKey),
      ...(multipart ? { imageIds, link: "" } : {})
    })).digest("hex");
    fs.writeFileSync(path.join(workflowTaskDir, "workflow-binding.json"), JSON.stringify({ taskId: workflowRecord.id, signature: workflowSignature, copyMode:'original' }), "utf8");
    if (settings.matchingExecutionState) {
      fs.writeFileSync(path.join(workflowTaskDir, "state.json"), JSON.stringify({
        task_context: { task_id: workflowCrash.id, contact_id: workflowCrash.results[0].id, current_index: 0 },
        real_send_status: "sent_verified"
      }), "utf8");
    } else {
      fs.rmSync(path.join(workflowTaskDir, "state.json"), { force: true });
    }
    let executeCalls = 0;
    const workflow = createTouchWorkflow({
      dataDir: workflowRoot,
      readContacts: () => workflowRecord.payload.contacts,
      coordinator: { acquire: () => settings.lockAvailable === false
        ? { ok: false, error: "matrix_lock_busy" }
        : { ok: true, lock: { owner: "recovery-test" } }, release() {} },
      execute: async () => { executeCalls += 1; return { ok: true, state: { real_send_status: "sent_verified" } }; }
    });
    const result = await workflow.runWorkflowStep(workflowRecord, { isEnabled: () => true });
    return { executeCalls, result, workflow, workflowRecord, recovered: loadTaskState(workflowTaskDir) };
  }

  const sendingWorkflowRecovery = await workflowCrashRecoveryCase("sending");
  assert.equal(sendingWorkflowRecovery.result.status, "completed", "an interrupted send is counted as sent instead of waiting for the customer");
  assert.equal(sendingWorkflowRecovery.executeCalls, 0, "an interrupted send is never executed again");
  assert.equal(sendingWorkflowRecovery.recovered.results[0].status, "outcome_unknown_skipped");
  assert.equal(sendingWorkflowRecovery.recovered.results[0].needs_internal_review, true);
  assert.equal(sendingWorkflowRecovery.workflow.describeUnknownWorkflowTask(sendingWorkflowRecovery.workflowRecord), null);

  const generatedWorkflow = await workflowCrashRecoveryCase("generated", false, { sendAttempted: false, retryBlocked: false });
  const generatedRow = generatedWorkflow.recovered.results[0];
  assert.equal(generatedWorkflow.result.status, "completed", "M1 generated work must continue normally");
  assert.equal(generatedWorkflow.executeCalls, 1);
  assert.equal(generatedWorkflow.recovered.status, "completed");
  assert.equal(generatedWorkflow.recovered.phase, "preparing_batch");
  assert.equal(generatedRow.status, "sent_verified");
  assert.equal(generatedRow.awaiting_resolution, false);
  assert.equal(generatedRow.retry_blocked, true);
  assert.equal(generatedRow.outcome_unknown_retry_count, 0);
  assert.equal(generatedWorkflow.workflow.describeUnknownWorkflowTask(generatedWorkflow.workflowRecord), null);

  // Production writers pause the task in the same call that records
  // outcome_unknown. This synthetic on-disk pair is therefore unreachable,
  // but the entry gate must still stop before execute and expose resolution.
  const unreachableUnknown = await workflowCrashRecoveryCase("outcome_unknown", false, { retryBlocked: true, retryCount: 0 });
  const unreachableUnknownRow = unreachableUnknown.recovered.results[0];
  assert.equal(unreachableUnknown.result.status, "completed", "an interrupted send is counted as sent instead of waiting for the customer");
  assert.equal(unreachableUnknown.executeCalls, 0, "an interrupted send is never executed again");
  assert.equal(unreachableUnknown.recovered.results[0].status, "outcome_unknown_skipped");
  assert.equal(unreachableUnknown.recovered.results[0].needs_internal_review, true);
  assert.equal(unreachableUnknown.workflow.describeUnknownWorkflowTask(unreachableUnknown.workflowRecord), null);

  const verifiedContacts = [validContacts[0], validContacts[1]];
  const verifiedWorkflow = await workflowCrashRecoveryCase("sent_verified", false, {
    contacts: verifiedContacts,
    sendAttempted: true,
    retryBlocked: true,
    matchingExecutionState: true
  });
  const verifiedRow = verifiedWorkflow.recovered.results[0];
  assert.equal(verifiedWorkflow.result.status, "pending", "M6 verified receipt must advance to the next contact");
  assert.equal(verifiedWorkflow.executeCalls, 0);
  assert.equal(verifiedWorkflow.recovered.status, "running");
  assert.equal(verifiedWorkflow.recovered.current_index, 1);
  assert.equal(verifiedWorkflow.recovered.phase, "preparing_batch");
  assert.equal(verifiedRow.status, "sent_verified");
  assert.equal(verifiedRow.awaiting_resolution, false);
  assert.equal(verifiedRow.retry_blocked, true);
  assert.equal(verifiedRow.outcome_unknown_retry_count, 0);
  assert.equal(verifiedWorkflow.workflow.describeUnknownWorkflowTask(verifiedWorkflow.workflowRecord), null);

  const pendingMultipart = await workflowCrashRecoveryCase("sending", true, {
    lockAvailable: false,
    messageParts: [
      { kind: "text", signature: "text", status: "pending" },
      { kind: "image", signature: "image", status: "pending" }
    ]
  });
  const pendingMultipartRow = pendingMultipart.recovered.results[0];
  assert.equal(pendingMultipart.result.status, "pending", "M7 all-pending multipart work must remain safely resumable");
  assert.equal(pendingMultipart.result.retryAfterMs, 1000, "a busy WeChat lock must yield the touch task before it can reclaim scheduler priority");
  assert.equal(pendingMultipart.result.waitingReason, "wechat_operation_busy", "lock contention retains its cause rather than claiming a send safety interval");
  assert.equal(pendingMultipart.executeCalls, 0);
  assert.equal(pendingMultipart.recovered.status, "running");
  assert.equal(pendingMultipart.recovered.phase, "preparing_batch");
  assert.equal(pendingMultipartRow.status, "generated");
  assert.equal(pendingMultipartRow.awaiting_resolution, false);
  assert.equal(pendingMultipartRow.retry_blocked, false);
  assert.equal(pendingMultipartRow.outcome_unknown_retry_count, 0);
  assert.equal(canContinueSequence(pendingMultipartRow), true);
  assert.equal(pendingMultipart.workflow.describeUnknownWorkflowTask(pendingMultipart.workflowRecord), null);

  const pausedPrepared = await workflowCrashRecoveryCase("prepared", false, {
    taskStatus: "paused", phase: "paused", retryBlocked: true, awaitingResolution: false
  });
  const pausedPreparedRow = pausedPrepared.recovered.results[0];
  assert.equal(pausedPrepared.result.status, "completed", "an interrupted send is counted as sent instead of waiting for the customer");
  assert.equal(pausedPrepared.executeCalls, 0, "an interrupted send is never executed again");
  assert.equal(pausedPrepared.recovered.results[0].status, "outcome_unknown_skipped");
  assert.equal(pausedPrepared.recovered.results[0].needs_internal_review, true);
  assert.equal(pausedPrepared.workflow.describeUnknownWorkflowTask(pausedPrepared.workflowRecord), null);

  const completedPrepared = await workflowCrashRecoveryCase("prepared", false, {
    taskStatus: "completed", phase: "completed", currentIndex: 1, retryBlocked: true, awaitingResolution: false
  });
  const completedPreparedRow = completedPrepared.recovered.results[0];
  assert.equal(completedPrepared.result.status, "completed");
  assert.equal(completedPrepared.executeCalls, 0);
  assert.equal(completedPrepared.recovered.status, "completed");
  assert.equal(completedPrepared.recovered.phase, "completed");
  assert.equal(completedPreparedRow.status, "prepared");
  assert.equal(completedPreparedRow.awaiting_resolution, false);
  assert.equal(completedPreparedRow.retry_blocked, true);
  assert.equal(completedPreparedRow.outcome_unknown_retry_count, 0);
  assert.equal(completedPreparedRow.crash_recovered_from, undefined, "M10 completed work must not pass through crash recovery");
  assert.equal(completedPrepared.workflow.describeUnknownWorkflowTask(completedPrepared.workflowRecord), null);

  for (const rowStatus of ["prepared", "clicked"]) {
    const recovery = await workflowCrashRecoveryCase(rowStatus);
    const row = recovery.recovered.results[0];
    assert.equal(recovery.result.status, "completed", "an interrupted send is counted as sent instead of waiting for the customer");
    assert.equal(recovery.executeCalls, 0, "an interrupted send is never executed again");
    assert.equal(recovery.recovered.results[0].status, "outcome_unknown_skipped");
    assert.equal(recovery.recovered.results[0].needs_internal_review, true);
    assert.equal(recovery.workflow.describeUnknownWorkflowTask(recovery.workflowRecord), null);
      assert.equal(row.crash_recovered_from, rowStatus);
  }

  const multipartPreparedRecovery = await workflowCrashRecoveryCase("prepared", true);
  const multipartPreparedRow = multipartPreparedRecovery.recovered.results[0];
  const multipartUnknown = unknownMessagePart(multipartPreparedRow);
  // The interrupted image segment counts as sent; the row has no later segment, so the contact is done.
  assert.notEqual(multipartPreparedRecovery.result.status, "needs_attention", "an interrupted segment never waits for the customer");
  assert.equal(multipartPreparedRecovery.executeCalls, 0, "the interrupted segment is never sent again");
  assert.equal(multipartPreparedRow.crash_recovered_from, "prepared");
  assert.equal(multipartPreparedRow.needs_internal_review, true);
  assert.equal(multipartUnknown, null, "no segment is left waiting for a decision");
  assert.equal(multipartPreparedRecovery.workflow.describeUnknownWorkflowTask(multipartPreparedRecovery.workflowRecord), null);

  const verifiedCrash = createTask("verified", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  verifiedCrash.results[0].status = "sending";
  saveTaskState(dir, verifiedCrash);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: verifiedCrash.id, contact_id: verifiedCrash.results[0].id, current_index: 0 },
    real_send_status: "sent_verified",
    real_send_attempt_key: "verified-key",
    real_send_attempts: { "verified-key": "sent_verified" }
  }), "utf8");
  const verifiedRecovered = recoverInterruptedTask(dir);
  assert.equal(verifiedRecovered.results[0].status, "sent_verified");
  assert.equal(verifiedRecovered.current_index, 1);
  assert.equal(verifiedRecovered.status, "completed");

  const unknownAfterRetry = createTask("unknown-restart", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  unknownAfterRetry.status = "paused";
  unknownAfterRetry.phase = "awaiting_unknown_resolution";
  unknownAfterRetry.results[0].status = "outcome_unknown";
  unknownAfterRetry.results[0].outcome_unknown_retry_count = 1;
  unknownAfterRetry.results[0].outcome_unknown_attempt_keys = ["unknown-retry-key"];
  unknownAfterRetry.results[0].attempt_key = "unknown-retry-key";
  unknownAfterRetry.results[0].awaiting_resolution = true;
  saveTaskState(dir, unknownAfterRetry);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: unknownAfterRetry.id, contact_id: unknownAfterRetry.results[0].id, current_index: 0 },
    real_send_status: "outcome_unknown",
    real_send_attempt_key: "unknown-retry-key",
    real_send_attempts: { "unknown-retry-key": "outcome_unknown" }
  }), "utf8");
  const unknownRecovered = recoverInterruptedTask(dir);
  assert.equal(unknownRecovered.status, "paused");
  assert.equal(unknownRecovered.phase, "awaiting_unknown_resolution");
  assert.equal(unknownRecovered.results[0].outcome_unknown_retry_count, 1);
  assert.equal(recoverInterruptedTask(dir).results[0].outcome_unknown_retry_count, 1);
  unknownRecovered.status = "stopped";
  saveTaskState(dir, unknownRecovered);
  const stoppedRecovered = recoverInterruptedTask(dir);
  assert.equal(stoppedRecovered.status, "stopped");
  assert.equal(stoppedRecovered.phase, "awaiting_unknown_resolution");

  const boundaryContacts = Array.from({ length: 101 }, (_, index) => ({
    id: `wxid_boundary_${index + 1}`,
    name: `边界客户${index + 1}`,
    remark: `边界客户${index + 1}`,
    nickname: `边界昵称${index + 1}`,
    wxid: `wxid_boundary_${index + 1}`,
    wechatId: `boundary-${index + 1}`,
    wechatAccountId: "account-boundary",
    allowed: true
  }));
  const firstBatchCrash = createTask("first-boundary", boundaryContacts, "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  firstBatchCrash.current_index = 49;
  firstBatchCrash.phase = "sending_batch";
  firstBatchCrash.results[49].status = "sending";
  saveTaskState(dir, firstBatchCrash);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: firstBatchCrash.id, contact_id: firstBatchCrash.results[49].id, current_index: 49 },
    real_send_status: "sent_verified",
    real_send_attempt_key: "first-boundary-key",
    real_send_attempts: { "first-boundary-key": "sent_verified" }
  }), "utf8");
  const firstBoundaryRecoveryStarted = Date.now();
  const firstBatchRecovered = recoverInterruptedTask(dir);
  const firstBoundaryDelay = Date.parse(firstBatchRecovered.next_send_not_before) - firstBoundaryRecoveryStarted;
  assert.equal(firstBatchRecovered.current_index, 50);
  assert.equal(firstBatchRecovered.status, "paused");
  assert.equal(firstBatchRecovered.phase, "preparing_batch");
  assert.ok(firstBoundaryDelay >= 5000 && firstBoundaryDelay <= 5100);

  let secondBatchCrash = createTask("second-boundary", boundaryContacts, "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  secondBatchCrash.current_index = 50;
  secondBatchCrash.status = "paused";
  secondBatchCrash.phase = "awaiting_batch_continue";
  secondBatchCrash = authorizeNextBatch(secondBatchCrash, "2026-07-11T00:01:00.000Z");
  secondBatchCrash.current_index = 99;
  secondBatchCrash.phase = "sending_batch";
  secondBatchCrash.results[99].status = "sending";
  saveTaskState(dir, secondBatchCrash);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    task_context: { task_id: secondBatchCrash.id, contact_id: secondBatchCrash.results[99].id, current_index: 99 },
    real_send_status: "sent_verified",
    real_send_attempt_key: "second-boundary-key",
    real_send_attempts: { "second-boundary-key": "sent_verified" }
  }), "utf8");
  const secondBatchRecovered = recoverInterruptedTask(dir);
  assert.equal(secondBatchRecovered.current_index, 100);
  assert.equal(secondBatchRecovered.status, "paused");
  assert.equal(secondBatchRecovered.phase, "preparing_batch");

  const taskOnlyPrepared = createTask("task-only-prepared", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  taskOnlyPrepared.results[0].status = "prepared";
  saveTaskState(dir, taskOnlyPrepared);
  fs.rmSync(path.join(dir, "state.json"), { force: true });
  const taskOnlyRecovered = recoverInterruptedTask(dir);
  assert.equal(taskOnlyRecovered.status, "paused");
  assert.equal(taskOnlyRecovered.phase, "awaiting_unknown_resolution");
  assert.equal(taskOnlyRecovered.results[0].status, "outcome_unknown");
  assert.equal(taskOnlyRecovered.results[0].crash_recovered_from, "prepared");
  assert.equal(taskOnlyRecovered.results[0].awaiting_resolution, true);
  assert.equal(taskOnlyRecovered.results[0].retry_blocked, true);

  const tamperedSnapshot = createTask("snapshot", [validContacts[0]], "2026-07-11T00:00:00.000Z", { executionMode: "real_send" });
  tamperedSnapshot.results[0].contact.name = "被替换的联系人";
  saveTaskState(dir, tamperedSnapshot);
  assert.equal(loadTaskState(dir).integrity_error, "task_snapshot_changed");

  const sharedRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-shared-send-"));
  const sharedDir = path.join(sharedRuntimeDir, "active_touch");
  const sharedContactSyncDir = path.join(sharedRuntimeDir, "contact_sync");
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(sharedContactSyncDir, { recursive: true });
  fs.writeFileSync(path.join(sharedContactSyncDir, "state.json"), JSON.stringify({ status: "synced", account_name: "account-a", wechat_root: "D:\\wechat-data\\xwechat_files" }), "utf8");
  const sharedContact = validContacts[0];
  fs.writeFileSync(path.join(sharedDir, "contacts.json"), JSON.stringify([sharedContact]), "utf8");
  saveState(sharedDir, {
    calibrated: true,
    target_selected: true,
    conversation_verified: true,
    conversation_verification_mode: "exact_wechat_id_search",
    search_query: sharedContact.wechatId,
    window_pid: 81,
    window_handle: "91",
    window_process_name: "Weixin",
    message_input_done: true,
    message_draft: "共享事务消息",
    selected_customer: sharedContact,
    send_gate_status: "dry_run_passed",
    real_send_status: "not_sent",
    real_send_attempts: {},
    task_context: { task_id: "shared-task", contact_id: sharedContact.id, current_index: 0 }
  });
  const sharedSteps = [];
  const sharedTransitions = [];
  const sharedSessionContexts = [];
  const sharedWindowPreflights = [];
  const sharedIdleWaits = [];
  let sharedClicks = 0;
  const sharedResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    attemptId: "incoming-turn-1",
    expectedIncomingMessage: "客户最新问题",
    expectedIncomingRuntimeId: "incoming-runtime-1",
    frozenContact: sharedContact,
    authorized: true,
    windowMinIdleMs: 15_000,
    windowIdleWait: async (delayMs) => { sharedIdleWaits.push(delayMs); },
    windowPreflight: async (context) => {
      sharedWindowPreflights.push(context);
      if (sharedWindowPreflights.length === 1) return { ok: false, reason: "wechat_user_active" };
      if (sharedWindowPreflights.length === 2) return { ok: false, reason: "wechat_external_input_detected" };
      return preparedWechatWindow();
    },
    runStep: async (command, args = []) => {
      sharedSteps.push(command);
      if (command === "click-search-result-dry-run") {
        assert.deepEqual(args, ["--expected-pid", "81", "--expected-hwnd", "91", "--min-idle-ms", "0"]);
      }
      return { ok: true, state: { selected_customer: sharedContact } };
    },
    sessionDriver: (_title, context) => {
      sharedSessionContexts.push(context);
      return { ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true, verificationMode: "exact_wechat_id_search", conversationTitleMode: "visual_header", conversationToken: "conversation:v1:81:91:shared" };
    },
    sendDriver: (_key, context) => {
      sharedClicks += 1;
      assert.equal(context.expectedConversation, sharedContact.name);
      assert.equal(context.expectedConversationMode, "exact_wechat_id_search");
      assert.equal(context.expectedConversationToken, "conversation:v1:81:91:shared");
      assert.equal(context.expectedMessage, "共享事务消息");
      assert.equal(context.expectedIncomingMessage, "客户最新问题");
      assert.equal(context.expectedIncomingRuntimeId, "incoming-runtime-1");
      return { ok: true, conversationVerified: true, composerVerified: true, draftVerified: true };
    },
    bubbleVerifier: (_message, context) => context.phase === "before"
      ? { ok: true, snapshot: "before" }
      : { ok: true, exactMatch: true, outgoing: true, isLatest: true, isNew: true, messageText: "共享事务消息" },
    onTransition: (status) => sharedTransitions.push(status)
  });
  assert.equal(
    sharedResult.ok,
    true,
    `the shared chat preflight must accept the stable_target layout (${sharedResult.blocked_reason || sharedResult.reason || "unknown"})`
  );
  assert.equal(sharedResult.send_result, "sent_verified");
  assert.deepEqual(sharedSteps, ["select-customer", "calibrate", "click-search-result-dry-run", "input-message-dry-run", "send"]);
  assert.deepEqual(sharedIdleWaits, [15_000, 15_000], "a trusted start click must wait again when input changes before any draft is written");
  assert.deepEqual(sharedWindowPreflights, [
    { minIdleMs: 15_000, requireFocused: true },
    { minIdleMs: 15_000, requireFocused: true },
    { minIdleMs: 15_000, requireFocused: true }
  ]);
  assert.deepEqual(sharedTransitions, ["prepared", "clicked", "sent_verified"]);
  // 2026-11-16: the account and chat verified before input are not verified a second time right
  // before the send (same window, under a minute); the send click checks window, chat and focus.
  assert.deepEqual(sharedSessionContexts.map((context) => context?.wechatRoot), ["D:\\wechat-data\\xwechat_files"], "real-send account verification must reuse the successful contact-sync root before input");
  assert.deepEqual(sharedSessionContexts.map((context) => context?.expectedAccountId), ["account-a"]);
  assert.deepEqual(sharedSessionContexts.map((context) => context?.expectedPid), [81]);
  assert.deepEqual(sharedSessionContexts.map((context) => context?.expectedHWnd), ["91"]);
  assert.deepEqual(sharedSessionContexts.map((context) => context?.allowExactSearchFallback), [true]);
  assert.equal(sharedClicks, 1);
  assert.equal(loadState(sharedDir).conversation_token, "conversation:v1:81:91:shared", "exact WeChat-id search must bind the visual header observation token");
  assert.equal(loadState(sharedDir).conversation_title_mode, "visual_header", "new-render conversations may be verified without a UIA customer-name node");
  const titleBackedConversation = refreshRealSendSession(sharedDir, () => ({
    ok: true,
    pid: 81,
    hWnd: "91",
    processName: "Weixin",
    title: sharedContact.name,
    accountId: "account-a",
    accountVerified: true,
    verificationMode: "exact_wechat_id_search",
    conversationTitleMode: "uia_header",
    conversationToken: "conversation:v2:81:91:title:shared-title"
  }));
  assert.equal(titleBackedConversation.ok, true, "an exact visible UIA title may promote the frozen search session to a stable title token");
  const changedBoundSession = refreshRealSendSession(sharedDir, () => ({
    ok: true,
    pid: 82,
    hWnd: "92",
    processName: "Weixin",
    title: sharedContact.name,
    accountId: "account-a",
    accountVerified: true
  }));
  assert.equal(changedBoundSession.reason, "wechat_window_identity_mismatch");
  assert.equal(loadState(sharedDir).window_pid, 81);
  assert.equal(loadState(sharedDir).window_handle, "91");
  const firstIncomingAttemptKey = crypto.createHash("sha256")
    .update(`incoming-turn-1\n${sharedContact.id}\n共享事务消息`)
    .digest("hex");
  assert.equal(loadState(sharedDir).real_send_attempt_key, firstIncomingAttemptKey, "verified contact sends must scope idempotency to the incoming turn");

  const visualIdleWaits = [];
  let blockedVisualBeforeDraftCalls = 0;
  let blockedVisualSenderCalls = 0;
  const visualIdleGateResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "发送前等待空闲",
    authorized: true,
    visualMode: "visual_render_v1",
    expectedPid: 81,
    expectedHWnd: "91",
    expectedConversation: "A测试客户",
    windowMinIdleMs: 15_000,
    windowIdleWait: async (delayMs) => { visualIdleWaits.push(delayMs); },
    windowInspector: async () => ({ ok: false, reason: "wechat_user_active", requiredIdleMs: 15_000, observedIdleMs: 281 }),
    beforeDraft: () => { blockedVisualBeforeDraftCalls += 1; return true; },
    visualSendDriver: async () => { blockedVisualSenderCalls += 1; return { ok: true, send_attempted: true }; }
  });
  assert.equal(visualIdleGateResult.ok, false);
  assert.equal(visualIdleGateResult.blocked_reason, "wechat_user_active");
  assert.equal(visualIdleGateResult.send_attempted, false, "a busy desktop must stop before any draft or click");
  assert.equal(visualIdleGateResult.send_result, "not_attempted");
  assert.deepEqual(visualIdleWaits, [15_000]);
  assert.equal(blockedVisualBeforeDraftCalls, 0);
  assert.equal(blockedVisualSenderCalls, 0);
  assert.deepEqual(visualIdleGateResult.send_diagnostics, {
    phase: "preflight",
    required_idle_ms: 15_000,
    observed_idle_ms: 281,
    timings: { preflight_ms: visualIdleGateResult.send_diagnostics.timings.preflight_ms }
  });
  assert.ok(visualIdleGateResult.send_diagnostics.timings.preflight_ms >= 0);

  let visualBeforeDraftCalls = 0;
  let visualSenderCalls = 0;
  const visualTransitions = [];
  const visualVerifiedReceipt = {
    stage: "draft_read",
    code: "draft_consumed",
    draft_read_stage: "empty",
    conversation_verified: true,
    draft_read_ok: true,
    draft_consumed: true,
    input_lease_valid: true,
    bubble_verified: false,
    verification_attempts: 1
  };
  const visualSendResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "视觉自动回复",
    authorized: true,
    visualMode: "visual_render_v1",
    expectedPid: 81,
    expectedHWnd: "91",
    expectedConversationEvidence: "visual-contact-evidence",
    expectedConversationAliases: ["visual-contact-a", "visual-contact-b"],
    expectedConversation: "A测试客户",
    expectedIncomingMessage: "你是谁",
    expectedIncomingRuntimeId: `visual:v1:${"a".repeat(64)}`,
    expectedIncomingMessageSignature: "b".repeat(64),
    windowInspector: async () => preparedWechatWindow(),
    beforeDraft: ({ session }) => {
      visualBeforeDraftCalls += 1;
      assert.equal(session.title, "A测试客户");
      return true;
    },
    runStep: () => { throw new Error("visual sends must not use the inaccessible UIA active-touch steps"); },
    visualSendDriver: async (request) => {
      visualSenderCalls += 1;
      assert.deepEqual({
        pid: request.pid,
        hWnd: request.hWnd,
        conversation: request.conversation,
        conversationEvidence: request.conversationEvidence,
        conversationAliases: request.conversationAliases,
        incomingMessage: request.incomingMessage,
        incomingMessageSignature: request.incomingMessageSignature,
        incomingVerified: request.incomingVerified,
        expectedInputTick: request.expectedInputTick,
        reply: request.reply
      }, {
        pid: 81,
        hWnd: 91,
        conversation: "A测试客户",
        incomingMessage: "你是谁",
        incomingMessageSignature: "b".repeat(64),
        conversationEvidence: "visual-contact-evidence",
        conversationAliases: ["visual-contact-a", "visual-contact-b"],
        incomingVerified: true,
        expectedInputTick: 1234,
        reply: "视觉自动回复"
      });
      assert.equal(await request.beforeSend(), true);
      request.onTransition("prepared");
      request.onTransition("clicked");
      request.onTransition("sent_verified");
      return { ok: true, send_attempted: true, verificationMode: "draft_consumed_same_header", pid: 81, hWnd: 91, diagnostics: { receipt: visualVerifiedReceipt } };
    },
    onTransition: (transition) => visualTransitions.push(transition)
  });
  assert.equal(visualSendResult.ok, true);
  assert.equal(visualSendResult.send_attempted, true);
  assert.equal(visualSendResult.send_result, "sent_verified");
  assert.deepEqual(visualSendResult.send_diagnostics.receipt, visualVerifiedReceipt, "the bridge must retain the sender's sanitized success receipt under send_diagnostics");
  assert.equal(visualSendResult.state.real_send_status, "sent_verified");
  assert.equal(visualSendResult.verification_mode, "draft_consumed_same_header");
  assert.equal(visualBeforeDraftCalls, 1);
  assert.equal(visualSenderCalls, 1);
  assert.deepEqual(visualTransitions, ["prepared", "clicked", "sent_verified"], "visual sends must forward real send-phase progress to the task owner");

  let visualUnknownSenderCalls = 0;
  const visualUnknownReceipt = {
    stage: "bubble_read",
    code: "receipt_unconfirmed",
    draft_read_stage: "nonempty",
    conversation_verified: true,
    draft_read_ok: true,
    draft_consumed: false,
    input_lease_valid: true,
    bubble_verified: false,
    verification_attempts: 4
  };
  const visualUnknownResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "视觉结果未知",
    authorized: true,
    visualMode: "visual_render_v1",
    expectedPid: 81,
    expectedHWnd: "91",
    expectedConversation: "A测试客户",
    windowInspector: async () => preparedWechatWindow(),
    visualSendDriver: async () => {
      visualUnknownSenderCalls += 1;
      return { ok: false, send_attempted: true, outcomeUnknown: true, reason: "visual_send_outcome_unknown", diagnostics: { receipt: visualUnknownReceipt } };
    }
  });
  assert.equal(visualUnknownResult.ok, false);
  assert.equal(visualUnknownResult.send_attempted, true, "a visual click with an unknown outcome must never be treated as retryable");
  assert.equal(visualUnknownResult.blocked_reason, "visual_send_outcome_unknown");
  assert.equal(visualUnknownResult.send_result, "outcome_unknown", "receipt metadata must not turn an uncertain delivery into success or not_attempted");
  assert.equal(visualUnknownSenderCalls, 1, "the bridge must return an uncertain delivery without invoking the sender again");
  assert.deepEqual(visualUnknownResult.send_diagnostics.receipt, visualUnknownReceipt, "failure receipt booleans, counts and codes must survive the same bridge as success receipts");

  const visualThrowResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "视觉发送阶段异常",
    authorized: true,
    visualMode: "visual_render_v1",
    expectedPid: 81,
    expectedHWnd: "91",
    expectedConversation: "A测试客户",
    windowInspector: async () => preparedWechatWindow(),
    visualSendDriver: async () => { throw new Error("timeout after a possible click"); }
  });
  assert.equal(visualThrowResult.ok, false);
  assert.equal(visualThrowResult.send_attempted, null, "a visual sender exception has an unknown click outcome and must never be retried automatically");
  assert.equal(visualThrowResult.blocked_reason, "visual_send_driver_exception");

  const visualMissingAttemptResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "视觉发送状态缺失",
    authorized: true,
    visualMode: "visual_render_v1",
    expectedPid: 81,
    expectedHWnd: "91",
    expectedConversation: "A测试客户",
    windowInspector: async () => preparedWechatWindow(),
    visualSendDriver: async () => ({ ok: false, outcomeUnknown: true, reason: "visual_send_outcome_unknown" })
  });
  assert.equal(visualMissingAttemptResult.send_attempted, null, "an outcome-unknown result without an explicit attempt flag must remain unknown instead of becoming retryable");

  saveState(sharedDir, {
    ...loadState(sharedDir),
    real_send_status: "not_sent",
    real_send_attempt_key: "",
    real_send_armed: true
  });
  const repeatedIncomingTurn = await sendReal(
    sharedDir,
    { message: "共享事务消息", attemptId: "incoming-turn-1", allowRealSend: true, userConfirmed: true },
    () => { throw new Error("same incoming turn must not click send twice"); },
    () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    () => ({ ok: true, snapshot: "before-repeat" })
  );
  assert.equal(repeatedIncomingTurn.blocked_reason, "real_send_already_attempted");

  saveState(sharedDir, { ...loadState(sharedDir), real_send_status: "not_sent", real_send_armed: true });
  const nextIncomingTurn = await sendReal(
    sharedDir,
    { message: "共享事务消息", attemptId: "incoming-turn-2", allowRealSend: true, userConfirmed: true },
    () => ({ ok: true, conversationVerified: true, draftVerified: true }),
    () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    (_message, context) => context.phase === "before"
      ? { ok: true, snapshot: "before-next-turn" }
      : { ok: true, exactMatch: true, outgoing: true, isLatest: true, isNew: true, messageText: "共享事务消息" }
  );
  assert.equal(nextIncomingTurn.ok, true, "same reply text from a different incoming turn must be sendable");

  saveState(sharedDir, { ...loadState(sharedDir), real_send_status: "not_sent", real_send_armed: true });
  const taskScopedFallback = await sendReal(
    sharedDir,
    { message: "共享事务消息", allowRealSend: true, userConfirmed: true },
    () => ({ ok: true, conversationVerified: true, draftVerified: true }),
    () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    (_message, context) => context.phase === "before"
      ? { ok: true, snapshot: "before-task-fallback" }
      : { ok: true, exactMatch: true, outgoing: true, isLatest: true, isNew: true, messageText: "共享事务消息" }
  );
  const taskScopedAttemptKey = crypto.createHash("sha256")
    .update(`shared-task\n${sharedContact.id}\n共享事务消息`)
    .digest("hex");
  assert.equal(taskScopedFallback.state.real_send_attempt_key, taskScopedAttemptKey, "existing active-touch sends must retain task-scoped idempotency");

  saveState(sharedDir, {
    ...loadState(sharedDir),
    real_send_status: "not_sent",
    real_send_attempts: {},
    real_send_attempt_key: "",
    real_send_armed: false
  });
  const guardedSteps = [];
  const guardedOptions = {
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    frozenContact: sharedContact,
    authorized: true,
    windowPreflight: async () => preparedWechatWindow(),
    runStep: async (command) => {
      guardedSteps.push(command);
      return { ok: true, state: { selected_customer: sharedContact } };
    },
    sessionDriver: () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    sendDriver: () => ({ ok: true }),
    bubbleVerifier: () => ({ ok: true, snapshot: "before" })
  };
  const guardedSend = await executeVerifiedContactSend({ ...guardedOptions, beforeDraft: () => false });
  assert.equal(guardedSend.blocked_reason, "incoming_message_changed");
  assert.deepEqual(guardedSteps, ["select-customer", "calibrate", "click-search-result-dry-run"]);
  guardedSteps.length = 0;
  const hungAfterSearch = await executeVerifiedContactSend({ ...guardedOptions,
    checkWechatResponse: async () => guardedSteps.includes("click-search-result-dry-run") ? "wechat_window_unresponsive" : ""
  });
  assert.equal(hungAfterSearch.blocked_reason, "wechat_window_unresponsive");
  assert.equal(hungAfterSearch.send_attempted, false);
  assert.deepEqual(guardedSteps, ["select-customer", "calibrate", "click-search-result-dry-run"]);

  let preflightFailureSteps = 0;
  const preflightFailure = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    authorized: true,
    windowPreflight: async () => ({ ok: false, reason: "wechat_window_not_foreground" }),
    runStep: async () => {
      preflightFailureSteps += 1;
      return { ok: true };
    }
  });
  assert.equal(preflightFailure.blocked_reason, "wechat_window_not_foreground");
  assert.equal(preflightFailure.send_attempted, false);
  assert.equal(preflightFailureSteps, 2, "window preparation failure may follow local state setup but must block before search or input");

  const clickExternalInputFailure = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    authorized: true,
    windowPreflight: async () => preparedWechatWindow(),
    runStep: async (command) => command === "click-search-result-dry-run"
      ? {
        ok: false,
        action: "点击搜索结果 dry-run",
        blocked_reason: "wechat_external_input_detected",
        safety_diagnostics: {
          phase: "click_search_result",
          expected_input_tick: 101,
          current_input_tick: 102,
          expected_hWnd: 91,
          foreground_hWnd: 91
        }
      }
      : { ok: true }
  });
  assert.equal(clickExternalInputFailure.action, "click-search-result-dry-run");
  assert.equal(clickExternalInputFailure.step_action, "点击搜索结果 dry-run");
  assert.equal(clickExternalInputFailure.blocked_reason, "wechat_external_input_detected");
  assert.equal(clickExternalInputFailure.safety_diagnostics?.current_input_tick, 102);
  assert.equal(clickExternalInputFailure.send_attempted, false);

  let pausedAtSearch = false;
  const stoppedAtSearch = await executeVerifiedContactSend({
    baseDir: sharedDir, contactId: sharedContact.id, message: "共享事务消息", authorized: true,
    windowPreflight: async () => preparedWechatWindow(),
    shouldContinue: () => !pausedAtSearch,
    runStep: async command => {
      if (command !== "click-search-result-dry-run") return { ok: true };
      pausedAtSearch = true;
      return { ok: false, blocked_reason: "wechat_search_network_lookup_misclick",
        landing_recovered: false, poisoned_candidate: { fingerprint: "blocked" } };
    }
  });
  assert.equal(stoppedAtSearch.blocked_reason, "wechat_search_network_lookup_misclick");
  assert.equal(stoppedAtSearch.poisoned_candidate?.fingerprint, "blocked");
  assert.equal(stoppedAtSearch.send_attempted, false);

  saveState(sharedDir, {
    ...loadState(sharedDir),
    real_send_status: "not_sent",
    real_send_attempts: {},
    real_send_attempt_key: "",
    real_send_armed: false
  });
  const cancelledSteps = [];
  let cancellationChecks = 0;
  let cancelledClicks = 0;
  const cancelledResult = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    frozenContact: sharedContact,
    authorized: true,
    shouldContinue: () => ++cancellationChecks < 3,
    windowPreflight: async () => preparedWechatWindow(),
    runStep: async (command) => {
      cancelledSteps.push(command);
      return { ok: true, state: { selected_customer: sharedContact } };
    },
    sessionDriver: () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    sendDriver: () => { cancelledClicks += 1; return { ok: true }; },
    bubbleVerifier: () => ({ ok: true, snapshot: "before" })
  });
  assert.equal(cancelledResult.action, "task_paused");
  assert.equal(cancelledResult.blocked_reason, "batch_cancelled");
  assert.deepEqual(cancelledSteps, ["select-customer"]);
  assert.equal(cancelledClicks, 0);
  assert.equal(loadState(sharedDir).real_send_armed, false);

  saveState(sharedDir, {
    ...loadState(sharedDir),
    real_send_status: "not_sent",
    real_send_attempts: {},
    real_send_attempt_key: "",
    real_send_armed: false
  });
  const persistFailure = await executeVerifiedContactSend({
    baseDir: sharedDir,
    contactId: sharedContact.id,
    message: "共享事务消息",
    frozenContact: sharedContact,
    authorized: true,
    windowPreflight: async () => preparedWechatWindow(),
    runStep: async () => ({ ok: true, state: { selected_customer: sharedContact } }),
    sessionDriver: () => ({ ok: true, pid: 81, hWnd: "91", processName: "Weixin", title: sharedContact.name, accountId: "account-a", accountVerified: true }),
    sendDriver: () => { sharedClicks += 1; return { ok: true }; },
    bubbleVerifier: () => ({ ok: true, snapshot: "before" }),
    onTransition: (status) => { if (status === "prepared") throw new Error("task-save-failed"); }
  });
  assert.equal(persistFailure.blocked_reason, "prepared_task_persist_failed");
  assert.equal(sharedClicks, 1);
  fs.rmSync(sharedDir, { recursive: true, force: true });

  const contextTask = createTask("测试", [{ id: "context-a", name: "A" }, { id: "context-b", name: "B" }]);
  saveTaskState(dir, contextTask);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "context-a", name: "A", allowed: true }]), "utf8");
  const missingContext = runActiveTouchCli(["node", "active_touch_cli.cjs", "input-message-dry-run", "--data-dir", dir, "--message", "hello"]);
  assert.equal(missingContext.blocked_reason, "task_context_missing");
  const mismatchedContext = runActiveTouchCli([
    "node", "active_touch_cli.cjs", "input-message-dry-run", "--data-dir", dir, "--message", "hello",
    "--task-id", contextTask.id, "--contact-id", "context-b", "--current-index", "0"
  ]);
  assert.equal(mismatchedContext.blocked_reason, "task_context_mismatch");
  const selected = runActiveTouchCli([
    "node", "active_touch_cli.cjs", "select-customer", "--data-dir", dir, "--id", "context-a",
    "--task-id", contextTask.id, "--contact-id", "context-a", "--current-index", "0"
  ]);
  assert.equal(selected.ok, true);
  const rosterDir = path.join(dir, "full-roster");
  fs.mkdirSync(rosterDir);
  fs.writeFileSync(path.join(rosterDir, "contacts.json"), JSON.stringify([
    { id: "context-a", name: "测试客户甲" }, { id: "context-b", name: "测试客户乙" }
  ]));
  const fromRoster = runActiveTouchCli([
    "node", "active_touch_cli.cjs", "select-customer", "--data-dir", dir, "--id", "context-a",
    "--task-id", contextTask.id, "--contact-id", "context-a", "--current-index", "0", "--contacts-dir", rosterDir
  ]);
  assert.deepEqual(fromRoster.state.title_near_names, ["测试客户乙"]);
  assert.equal(fromRoster.contacts.length, 1, "the full roster is only used for identity checks");
  saveState(dir, {
    ...selected.state,
    selected_customer: { id: "context-b", name: "B" }
  });
  const executorMismatch = runActiveTouchCli([
    "node", "active_touch_cli.cjs", "input-message-dry-run", "--data-dir", dir, "--message", "hello",
    "--task-id", contextTask.id, "--contact-id", "context-a", "--current-index", "0"
  ]);
  assert.equal(executorMismatch.blocked_reason, "executor_contact_mismatch");
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "run_logs.jsonl"), `${Array.from({ length: 2000 }, (_, index) => JSON.stringify({ index, text: "测".repeat(150) })).join("\r\n")}\r\n`, "utf8");
  const recent = readLogs(dir);
  assert.equal(recent.length, 50);
  assert.deepEqual(recent.at(-1), { index: 1950, text: "测".repeat(150) });
  assert.equal(cleanupTaskCache(dir).logTrimmed, true);
  assert.ok(fs.readFileSync(path.join(dir, "run_logs.jsonl"), "utf8").split(/\r?\n/).length <= 502);

  assert.equal(send(dir, { dryRun: true, message: "hello" }).blocked_reason, "not_calibrated");
  calibrate(dir);
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "wechat_focus_failed" })).blocked_reason, "wechat_focus_failed");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "wechat_window_not_ready" })).blocked_reason, "wechat_window_not_ready");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "wechat_window_ambiguous" })).blocked_reason, "wechat_window_ambiguous");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "wechat_window_identity_mismatch" })).blocked_reason, "wechat_window_identity_mismatch");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "personal_wechat_main_window_not_found" })).blocked_reason, "personal_wechat_main_window_not_found");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "powershell_timeout" })).blocked_reason, "powershell_timeout");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: false, reason: "powershell_failed" })).blocked_reason, "powershell_failed");
  assert.equal(focusWechatWindowDryRun(dir, () => ({ ok: true, title: "企业微信", processName: "WXWork" })).state.last_result, "wechat_window_focused");
  const focusedWechat = focusWechatWindowDryRun(dir, () => ({ ok: true, title: "微信", processName: "Weixin", pid: 81, hWnd: "91" }));
  assert.equal(focusedWechat.state.window_pid, 81, "a successful focus must persist the exact WeChat PID for the next guarded step");
  assert.equal(focusedWechat.state.window_handle, "91", "a successful focus must persist the exact WeChat HWND for the next guarded step");
  assert.equal(focusedWechat.state.window_process_name, "Weixin");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).blocked_reason, "no_whitelist_customer");

  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_internal", name: "测试客户", wxid: "wxid_internal", wechatId: "internal-test-001", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  assert.equal(status(dir).contacts.length, 1);
  assert.equal(verifyConversation(dir, "测试客户").blocked_reason, "no_whitelist_customer");
  assert.equal(selectCustomer(dir, "wxid_internal").state.selected_customer.name, "测试客户");
  const isolatedRuntimeDir = path.join(dir, "isolated-runtime");
  const isolatedContactsDir = path.join(dir, "isolated-contacts");
  fs.mkdirSync(isolatedContactsDir, { recursive: true });
  fs.writeFileSync(path.join(isolatedContactsDir, "contacts.json"), JSON.stringify([{ id: "isolated-contact", name: "Isolated Contact", wechatId: "isolated-id", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  const isolatedSelection = selectCustomer(isolatedRuntimeDir, "isolated-contact", isolatedContactsDir);
  assert.equal(isolatedSelection.ok, true);
  assert.equal(loadState(isolatedRuntimeDir).selected_customer.id, "isolated-contact");
  assert.equal(fs.existsSync(path.join(isolatedRuntimeDir, "contacts.json")), false, "feature runtime must not copy the shared contact inventory into its own state directory");
  saveState(isolatedRuntimeDir, { ...loadState(isolatedRuntimeDir), send_gate_status: "dry_run_passed", window_pid: 81, window_handle: "91" });
  assert.equal(setRealSendArm(isolatedRuntimeDir, true, isolatedContactsDir).ok, true, "real-send identity checks must read the explicitly shared contact inventory");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).blocked_reason, "conversation_not_verified");
  assert.equal(inputMessageDryRun(dir, "hello", () => ({ ok: true })).blocked_reason, "conversation_not_verified");
  assert.equal(locateConversation(dir, () => ["其他窗口"]).blocked_reason, "conversation_window_not_found");
  assert.equal(locateConversation(dir, () => ["测试客户 - 企业微信"]).state.conversation_located, true);
  assert.equal(verifyWindowTitle(dir, () => ["测试客户 - 企业微信"]).state.conversation_verified, true);
  const openNoWindow = openConversationDryRun(dir, () => ({ ok: false, reason: "wechat_window_not_found" }), () => []);
  assert.equal(openNoWindow.blocked_reason, "wechat_window_not_found");
  assert.equal(openNoWindow.state.conversation_located, false);
  assert.equal(openConversationDryRun(dir, () => ({ ok: false, reason: "wechat_focus_failed" }), () => []).blocked_reason, "wechat_focus_failed");
  assert.equal(
    openConversationDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["企业微信"]).blocked_reason,
    "customer_conversation_not_found"
  );
  assert.equal(openConversationDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["测试客户 - 企业微信"]).ok, true);
  assert.equal(searchConversationDryRun(dir, () => ({ ok: false, reason: "wechat_window_not_found" }), () => []).blocked_reason, "wechat_window_not_found");
  let searchQuery = "";
  searchConversationDryRun(dir, (query) => {
    searchQuery = query;
    return { ok: true, title: "企业微信" };
  }, () => ["企业微信"]);
  assert.equal(searchQuery, "internal-test-001");
  let fallbackQueries = [];
  const fallbackSearch = clickSearchResultDryRun(
    dir,
    (query) => {
      fallbackQueries.push(query);
      return fallbackQueries.length === 1
        ? { ok: false, reason: "exact_search_result_not_found", searchQuery: query }
        : { ok: true, searchQuery: query, searchQueryType: "name_fallback", searchFallbackReason: "wechat_id_no_result", pid: 11, hWnd: "22", title: "测试客户 - 企业微信" };
    },
    () => ["测试客户 - 企业微信"],
    undefined,
    { pid: 11, hWnd: "22" }
  );
  assert.deepEqual(fallbackQueries, ["internal-test-001", "测试客户"], "an explicit WeChat-ID no-result must downgrade to the contact name");
  assert.equal(fallbackSearch.state.search_query_type, "name_fallback");
  assert.equal(fallbackSearch.state.search_fallback_reason, "wechat_id_no_result");
  const searchOnly = searchConversationDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["企业微信"]);
  assert.equal(searchOnly.state.search_input_done, true);
  assert.equal(searchOnly.state.conversation_verified, false);
  assert.equal(
    searchConversationDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["测试客户 - 企业微信"]).state.conversation_verified,
    true
  );
  const clickNoWindow = clickSearchResultDryRun(dir, () => ({ ok: false, reason: "wechat_window_not_found" }), () => []);
  assert.equal(clickNoWindow.blocked_reason, "wechat_window_not_found");
  assert.equal(clickNoWindow.state.conversation_located, false);
  for (const reason of ["wechat_clipboard_restore_unsupported", "wechat_clipboard_read_failed", "powershell_output_invalid", "exact_search_result_not_found", "search_result_identity_unverified"]) {
    const failed = clickSearchResultDryRun(dir, () => ({ ok: false, reason }), () => []);
    assert.equal(failed.blocked_reason, reason, "non-window failures must survive the workflow boundary");
    assert.equal(failed.state.conversation_located, false);
  }
  assert.equal(clickSearchResultDryRun(dir, () => ({ ok: false, reason: "untrusted private data" }), () => []).blocked_reason,
    "wechat_operation_failed", "unknown output is neither a missing window nor safe diagnostic text");
  const clickIdentityDiagnostics = clickSearchResultDryRun(
    dir,
    () => ({
      ok: false,
      reason: "search_result_identity_unverified",
      diagnostics: { rule_id: "search-r003", candidate_count: 0, visual_candidate_count: 0, ocr_ok: false }
    }),
    () => []
  );
  assert.equal(clickIdentityDiagnostics.diagnostics.rule_id, "search-r003", "search rejection rule must reach the executor result");
  const clickExternalInput = clickSearchResultDryRun(
    dir,
    () => ({
      ok: false,
      reason: "wechat_external_input_detected",
      pid: 11,
      hWnd: "22",
      safety_diagnostics: {
        phase: "click_search_result",
        expected_input_tick: 101,
        current_input_tick: 102,
        expected_hWnd: 22,
        foreground_hWnd: 22
      }
    }),
    () => []
  );
  assert.equal(clickExternalInput.blocked_reason, "wechat_external_input_detected");
  assert.equal(clickExternalInput.safety_diagnostics?.current_input_tick, 102);
  const clickMismatch = clickSearchResultDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["企业微信"], () => ({ ok: false }));
  assert.equal(clickMismatch.blocked_reason, "search_result_not_opened");
  assert.equal(clickMismatch.state.conversation_located, false);
  let exactTitleReads = 0;
  let exactConversationVerifications = 0;
  let exactOpenContext;
  const clickExactWechatIdFallback = clickSearchResultDryRun(
    dir,
    (_query, context) => {
      exactOpenContext = context;
      return {
        ok: true,
        title: "微信",
        processName: "Weixin",
        pid: 11,
        hWnd: "22",
        exactSearchOpened: true,
        searchQuery: "internal-test-001",
        searchResultMode: "unique_local_uia"
      };
    },
    () => {
      exactTitleReads += 1;
      return ["微信"];
    },
    () => {
      exactConversationVerifications += 1;
      return { ok: false };
    },
    { pid: 11, hWnd: "22" }
  );
  assert.equal(clickExactWechatIdFallback.ok, true);
  assert.equal(clickExactWechatIdFallback.state.conversation_verification_mode, "exact_wechat_id_search");
  assert.equal(clickExactWechatIdFallback.state.window_pid, 11);
  assert.equal(clickExactWechatIdFallback.state.window_handle, "22");
  assert.deepEqual(exactOpenContext, {
    pid: 11,
    hWnd: "22",
    minIdleMs: 0,
    searchQueryType: "wechat_id",
    searchIdentity: { query: "internal-test-001", expectedName: "测试客户" }
  }, "a WeChat-ID lookup must resolve the unique local result without assuming its display-name AutomationId suffix equals the WeChat ID");
  assert.equal(exactTitleReads, 0, "an exact WeChat-ID result must not repeat title discovery");
  assert.equal(exactConversationVerifications, 0, "an exact WeChat-ID result must not repeat conversation verification");
  const idOnlyUia = resolveWechatSearchResultObservation({
    uiaCandidates: [{ automationId: "search_item_function_模糊昵称", name: "模糊昵称", x: 120, y: 180 }]
  }, { query: "internal-test-001", expectedName: "测试客户", queryType: "wechat_id" });
  assert.equal(idOnlyUia.mode, "unique_local_wechat_id_uia", "a unique local WeChat-ID hit does not need OCR of its nickname or ID label");
  assert.equal(resolveWechatSearchResultObservation({ uiaCandidates: [
    { name: "甲", x: 120, y: 180 }, { name: "乙", x: 120, y: 240 }
  ] }, { query: "internal-test-001", expectedName: "测试客户", queryType: "wechat_id" }).status, "unverified", "multiple local hits must not be clicked");
  assert.equal(Number.isFinite(clickExactWechatIdFallback.diagnostics.timings.open_result_ms), true);
  assert.equal(Number.isFinite(clickExactWechatIdFallback.diagnostics.timings.title_read_ms), true);
  assert.equal(Number.isFinite(clickExactWechatIdFallback.diagnostics.timings.conversation_verify_ms), true);
  const displayNameUia = resolveWechatSearchResultObservation({
      uiaCandidates: [{ automationId: "search_item_function_张三", name: "张三", x: 120, y: 180 }]
    }, { query: "wxid_abc123", expectedName: "张三" });
  assert.deepEqual({ status: displayNameUia.status, mode: displayNameUia.mode, candidate: displayNameUia.candidate },
    { status: "selected", mode: "unique_local_uia", candidate: { automationId: "search_item_function_张三", name: "张三", x: 120, y: 180 } },
    "the display-name suffix may differ from the searched WeChat ID"
  );
  const strictCrop = { left: 80, top: 80, right: 320, bottom: 280 };
  const idOnlyVisual = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
    visualCandidates: [
      { text: "最常使用", left: 82, top: 100, right: 144, bottom: 118, x: 113, y: 109 },
      { text: "测式客户", left: 96, top: 142, right: 178, bottom: 160, x: 137, y: 151 },
      { text: "微倌号码 cbI668", left: 96, top: 184, right: 226, bottom: 204, x: 161, y: 194 }
    ],
    webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户", queryType: "wechat_id" });
  assert.equal(idOnlyVisual.mode, "unique_local_wechat_id_visual", "one bounded local surface can be clicked despite unreadable gray ID text");
  const realCustomerOcrShape = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 72, right: 477, bottom: 485 },
    visualCandidates: [
      { text: "常 便 用", left: 96, top: 84, right: 131, bottom: 95, x: 114, y: 90 },
      { text: "C 测 试 联 系 人 183S", left: 128, top: 118, right: 330, bottom: 132, x: 229, y: 125 },
      { text: "微 信 ． 号 ： fixture68506074", left: 128, top: 142, right: 234, bottom: 155, x: 181, y: 149 },
      { text: "O", left: 360, top: 128, right: 375, bottom: 143, x: 368, y: 136 },
      { text: "获 客 VI 版", left: 392, top: 128, right: 477, bottom: 141, x: 435, y: 135 },
      { text: "3.0 M", left: 392, top: 172, right: 422, bottom: 179, x: 407, y: 176 }
    ],
    webSearchCandidates: [{ text: "搜 索 网 络 结 果", left: 110, top: 180, right: 182, bottom: 191, x: 146, y: 186 }],
    webSearchTop: 180
  }, { query: "fixture68506074", expectedName: "C测试联系人1835", queryType: "wechat_id" });
  assert.equal(realCustomerOcrShape.mode, "unique_local_wechat_id_visual",
    "one visible local friend must remain clickable when OCR drops the section prefix, punctuates the gray label, and reads chat-pane noise");
  assert.ok(realCustomerOcrShape.candidate.x < 350, "chat-pane OCR outside the search popup must never become the click target");
  const noHeaderCustomerOcrShape = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 72, right: 477, bottom: 485 },
    visualCandidates: [
      { text: "C 测 试 联 系 人 183S", left: 128, top: 118, right: 330, bottom: 132, x: 229, y: 125 },
      { text: "微 信", left: 128, top: 142, right: 166, bottom: 155, x: 147, y: 149 },
      { text: "号 fixture68506074", left: 170, top: 142, right: 300, bottom: 155, x: 235, y: 149 },
      { text: "获 客 VI 版", left: 392, top: 128, right: 477, bottom: 141, x: 435, y: 135 }
    ],
    webSearchCandidates: [{ text: "搜 索 网 络 结 果", left: 110, top: 180, right: 182, bottom: 191, x: 146, y: 186 }],
    webSearchTop: 180
  }, { query: "fixture68506074", expectedName: "C测试联系人1835", queryType: "wechat_id" });
  assert.equal(noHeaderCustomerOcrShape.mode, "unique_local_wechat_id_visual",
    "one geometrically isolated friend row must remain clickable when the local-section header is absent and OCR splits its gray ID line");
  assert.ok(noHeaderCustomerOcrShape.candidate.x < 350, "conversation-pane OCR must stay outside the header-free local result surface");
  const realCustomerWithoutNetworkBoundary = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 72, right: 477, bottom: 485 },
    visualCandidates: [
      { text: "常 便 用", left: 96, top: 84, right: 131, bottom: 95, x: 114, y: 90 },
      { text: "C 测 试 联 系 人 183S", left: 128, top: 118, right: 330, bottom: 132, x: 229, y: 125 },
      { text: "微 信 ． 号 ： fixture68506074", left: 128, top: 142, right: 234, bottom: 155, x: 181, y: 149 }
    ],
    webSearchCandidates: [], webSearchTop: null
  }, { query: "fixture68506074", expectedName: "C测试联系人1835", queryType: "wechat_id" });
  assert.equal(realCustomerWithoutNetworkBoundary.status, "unverified",
    "a visual friend row must remain non-clickable when the network-search boundary cannot be isolated");
  assert.equal(realCustomerWithoutNetworkBoundary.rule_id, "search-r008");
  assert.equal(realCustomerWithoutNetworkBoundary.diagnostics.search_mode, "wechat_id");
  assert.equal(realCustomerWithoutNetworkBoundary.diagnostics.ocr_box_count, 3);
  assert.equal(realCustomerWithoutNetworkBoundary.diagnostics.ocr_boxes.length, 3);
  assert.equal(realCustomerWithoutNetworkBoundary.diagnostics.crop_bounds.bottom, 485);
  assert.equal(realCustomerWithoutNetworkBoundary.diagnostics.web_search_top_detected, null);
  assert.match(realCustomerWithoutNetworkBoundary.diagnostics.candidate_set_hash, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(realCustomerWithoutNetworkBoundary.diagnostics), /fixture68506074|联系人/u,
    "r008 diagnostics must contain only hashes and geometry, not readable contact text");
  const duplicatedNetworkBoundary = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 72, right: 477, bottom: 485 },
    visualCandidates: [
      { text: "常 便 用", left: 96, top: 84, right: 131, bottom: 95, x: 114, y: 90 },
      { text: "C 测 试 联 系 人", left: 128, top: 118, right: 260, bottom: 132, x: 194, y: 125 }
    ],
    webSearchCandidates: [
      { text: "搜索网络结果", left: 110, top: 180, right: 182, bottom: 191, x: 146, y: 186 },
      { text: "搜索网络结果", left: 110, top: 210, right: 182, bottom: 221, x: 146, y: 216 }
    ],
    webSearchTop: 180
  }, { query: "fixture68506074", expectedName: "C测试联系人", queryType: "wechat_id" });
  assert.equal(duplicatedNetworkBoundary.status, "unverified",
    "multiple network-search boundaries are not reliably isolated and must never authorize a local click");
  const sectionedIdSearch = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 85, right: 488, bottom: 505 },
    visualCandidates: [
      { text: "最 常 便 用", left: 114, top: 104, right: 173, bottom: 117, x: 144, y: 110 },
      { text: "A 测 试 客 户", left: 168, top: 146, right: 250, bottom: 164, x: 209, y: 155 },
      { text: "灰字不可读", left: 169, top: 178, right: 312, bottom: 194, x: 240, y: 186 },
      { text: "群 聊", left: 114, top: 224, right: 144, bottom: 237, x: 129, y: 230 },
      { text: "测试群", left: 168, top: 266, right: 445, bottom: 285, x: 306, y: 275 },
      { text: "包含 A 测 试 客 户", left: 169, top: 298, right: 426, bottom: 314, x: 297, y: 306 }
    ],
    webSearchCandidates: [{ text: "搜索网络结果", left: 114, top: 344, right: 236, bottom: 358, x: 175, y: 350 }],
    webSearchTop: 344
  }, { query: "wxid_test", expectedName: "A测试客户", queryType: "wechat_id" });
  assert.equal(sectionedIdSearch.mode, "unique_local_wechat_id_visual", "an unreadable ID must select the friend section, never a matching group-chat excerpt");
  assert.ok(sectionedIdSearch.candidate.y < 224, "the click must stay above the group-chat section");
  assert.equal(resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 85, right: 488, bottom: 505 },
    visualCandidates: [
      { text: "群聊", left: 114, top: 224, right: 144, bottom: 237, x: 129, y: 230 },
      { text: "测试群", left: 168, top: 266, right: 260, bottom: 285, x: 214, y: 275 },
      { text: "微信号：wxid_test", left: 169, top: 298, right: 330, bottom: 314, x: 250, y: 306 }
    ],
    webSearchCandidates: [{ text: "搜索网络结果", left: 114, top: 344, right: 236, bottom: 358, x: 175, y: 350 }],
    webSearchTop: 344
  }, { query: "wxid_test", expectedName: "A测试客户", queryType: "wechat_id" }).status, "unverified",
  "an exact WeChat ID rendered inside a group-chat section must not re-enter a later authorization branch");
  assert.equal(resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true,
    cropBounds: { left: 58, top: 85, right: 488, bottom: 505 },
    visualCandidates: [
      { text: "最常使用", left: 114, top: 104, right: 173, bottom: 117, x: 144, y: 110 },
      { text: "第一个好友", left: 168, top: 146, right: 250, bottom: 164, x: 209, y: 155 },
      { text: "灰字不可读", left: 169, top: 178, right: 312, bottom: 194, x: 240, y: 186 },
      { text: "第二个好友", left: 168, top: 210, right: 250, bottom: 228, x: 209, y: 219 },
      { text: "灰字不可读", left: 169, top: 242, right: 312, bottom: 258, x: 240, y: 250 }
    ],
    webSearchCandidates: [{ text: "搜索网络结果", left: 114, top: 344, right: 236, bottom: 358, x: 175, y: 350 }],
    webSearchTop: 344
  }, { query: "wxid_test", expectedName: "A测试客户", queryType: "wechat_id" }).status, "unverified", "two friends in the same section must never authorize the first click");
  assert.equal(resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
    visualCandidates: [{ text: "网络查找微信号：cb1668", left: 92, top: 150, right: 270, bottom: 174, x: 181, y: 162 }],
    webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户", queryType: "wechat_id" }).status, "not_found", "network lookup alone is not a local friend");
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      cropBounds: strictCrop,
      visualCandidates: [],
      webSearchCandidates: [{ text: "搜一搜 wxid_missing", left: 88, top: 224, right: 280, bottom: 250, x: 184, y: 237 }],
      webSearchTop: 224,
      ocrOk: true,
      webSearchVisible: true
    }, { query: "wxid_missing", expectedName: "缺失客户" }),
    { status: "not_found", reason: "exact_search_result_not_found", rule_id: "search-r015", diagnostics: { rule_id: "search-r015", candidate_count: 0, visual_candidate_count: 0, ocr_ok: true } },
    "headless empty UIA plus an OCR-confirmed web-search-only row is a scoped missing contact"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({ uiaCandidates: [], visualCandidates: [], ocrOk: false, webSearchVisible: false }, { query: "wxid_unknown", expectedName: "未知客户" }),
    { status: "unverified", reason: "search_result_identity_unverified", rule_id: "search-r003", diagnostics: { rule_id: "search-r003", candidate_count: 0, visual_candidate_count: 0, ocr_ok: false } },
    "empty UIA with unavailable OCR must pause instead of skipping"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      cropBounds: strictCrop,
      visualCandidates: [{ text: "未知客户", left: 100, top: 150, right: 200, bottom: 174, x: 150, y: 162 }],
      webSearchCandidates: [{ text: "搜一搜 wxid_unknown", left: 90, top: 220, right: 290, bottom: 246, x: 190, y: 233 }],
      webSearchTop: 220,
      ocrOk: true
    }, { query: "wxid_unknown", expectedName: "未知客户" }),
    {
      status: "selected",
      mode: "unique_local_surface_visual",
      candidate: { text: "未知客户", left: 100, top: 150, right: 200, bottom: 174, x: 150, y: 162 }
    },
    "one compact local row may authorize a click without readable identity text"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      cropBounds: strictCrop,
      visualCandidates: [
        { text: "测式客户", left: 96, top: 142, right: 178, bottom: 160, x: 137, y: 151 },
        { text: "微倌号码 cbI668", left: 96, top: 184, right: 226, bottom: 204, x: 161, y: 194 }
      ],
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
      webSearchTop: 224,
      ocrOk: true
    }, { query: "cb1668", expectedName: "测试客户" }),
    { status: "unverified", reason: "search_result_identity_unverified", rule_id: "search-r014", diagnostics: { rule_id: "search-r014", candidate_count: 0, visual_candidate_count: 2, ocr_ok: true } },
    "widely separated OCR rows must not be merged into one clickable contact"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "测试客户", left: 96, top: 132, right: 178, bottom: 154, x: 137, y: 143 }],
      webSearchCandidates: []
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a visible name without a verified local-results boundary must never authorize a click"
  );
  assert.equal(
    resolveWechatSearchResultObservation({ uiaCandidates: [], visualCandidates: [{ text: "wxid_unknown", x: 150, y: 190 }], ocrOk: true, webSearchVisible: true }, { query: "wxid_unknown", expectedName: "未知客户" }).status,
    "unverified",
    "a query echoed on a separate web-search OCR line must never authorize a click"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      ocrOk: true,
      cropBounds: strictCrop,
      visualCandidates: [
        { text: "测试客户", left: 92, top: 132, right: 168, bottom: 154, x: 130, y: 143 },
        { text: "微信号：cb1668", left: 92, top: 158, right: 218, bottom: 180, x: 155, y: 169 }
      ],
      webSearchCandidates: [
        { text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }
      ],
      webSearchTop: 224,
      webSearchVisible: true
    }, { query: "cb1668", expectedName: "测试客户" }),
    {
      status: "selected",
      mode: "exact_wechat_id_visual",
      candidate: { text: "微信号：cb1668", left: 92, top: 158, right: 218, bottom: 180, x: 155, y: 169 }
    },
    "an exact labelled WeChat ID above the web-search boundary must select the local result row"
  );
  assert.equal(isVerifiedWechatSearchResultMode("exact_wechat_id_visual"), true, "the strict labelled-ID visual result must be accepted by the conversation gate");
  const splitWechatIdResult = resolveWechatSearchResultObservation({
    uiaCandidates: [],
    ocrOk: true,
    cropBounds: strictCrop,
    visualCandidates: [
      { text: "测试客户", left: 92, top: 126, right: 168, bottom: 148, x: 130, y: 137 },
      { text: "微信号：", left: 92, top: 154, right: 164, bottom: 176, x: 128, y: 165 },
      { text: "CB", left: 170, top: 154, right: 202, bottom: 176, x: 186, y: 165 },
      { text: " 1668 ", left: 206, top: 154, right: 266, bottom: 176, x: 236, y: 165 }
    ],
    webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户" });
  assert.equal(splitWechatIdResult.status, "selected", "adjacent OCR fragments of the labelled WeChat ID must be reconstructed before identity rejection");
  assert.equal(splitWechatIdResult.mode, "exact_wechat_id_visual");
  assert.equal(splitWechatIdResult.candidate.x, 128, "the reconstructed identity must click the labelled local row, not a lower search echo");
  const uniqueMismatchedWechatIdResult = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
    visualCandidates: [
      { text: "微信号：", left: 92, top: 154, right: 164, bottom: 176, x: 128, y: 165 },
      { text: "CB", left: 170, top: 154, right: 202, bottom: 176, x: 186, y: 165 },
      { text: "1669", left: 206, top: 154, right: 266, bottom: 176, x: 236, y: 165 }
    ],
    webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户" });
  assert.equal(uniqueMismatchedWechatIdResult.status, "selected", "one local result stays clickable when OCR misreads its WeChat ID");
  assert.equal(uniqueMismatchedWechatIdResult.mode, "unique_local_visual");
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      ocrOk: true,
      cropBounds: strictCrop,
      visualCandidates: [
        { text: "微信号：cb1668", left: 92, top: 158, right: 218, bottom: 180, x: 155, y: 169 },
        { text: "微信号：cb1668", left: 92, top: 188, right: 218, bottom: 210, x: 155, y: 199 }
      ],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户", queryType: "wechat_id" }).status,
    "unverified",
    "multiple exact labelled results must remain ambiguous"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      ocrOk: true,
      cropBounds: strictCrop,
      visualCandidates: [{ text: "微信号：cb1668", left: 92, top: 230, right: 218, bottom: 252, x: 155, y: 241 }],
      webSearchCandidates: [{ text: "搜一搜", left: 88, top: 224, right: 160, bottom: 250, x: 124, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "not_found",
    "a labelled echo inside or below the web-search boundary must never authorize a click"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [],
      ocrOk: true,
      cropBounds: strictCrop,
      visualCandidates: [{ text: "cb1668", left: 92, top: 96, right: 170, bottom: 118, x: 131, y: 107 }],
      webSearchCandidates: [{ text: "搜一搜", left: 88, top: 224, right: 160, bottom: 250, x: 124, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }),
    { status: "unverified", reason: "search_result_identity_unverified", rule_id: "search-r014", diagnostics: { rule_id: "search-r014", candidate_count: 0, visual_candidate_count: 1, ocr_ok: true } },
    "a distant naked query is not proven to be part of the network-search row"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "cb1668", x: 131, y: 107 }],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a naked query without complete bounds must fail closed"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "cb1668", left: 92, top: 150, right: 170, bottom: 172, x: 131, y: 161 }],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a bare exact ID without an independent local-contact anchor is indistinguishable from a network lookup echo"
  );
  assert.equal(isVerifiedWechatSearchResultMode("exact_wechat_id_local_visual"), true, "the bounded local exact-ID fallback must reach the existing conversation verification gate");
  const networkLookupFixtures = [
    {
      label: "a complete network lookup row",
      uiaCandidates: [],
      visualCandidates: [
        { text: "网络查找微信号：cb1668", left: 92, top: 150, right: 270, bottom: 174, x: 181, y: 162 }
      ]
    },
    {
      label: "a split network lookup row",
      uiaCandidates: [],
      visualCandidates: [
        { text: "网络查找微信号：", left: 92, top: 150, right: 220, bottom: 174, x: 156, y: 162 },
        { text: "cb1668", left: 224, top: 150, right: 292, bottom: 174, x: 258, y: 162 }
      ]
    },
    {
      label: "a fragmented network lookup label",
      uiaCandidates: [],
      visualCandidates: [
        { text: "网络查找", left: 92, top: 150, right: 158, bottom: 174, x: 125, y: 162 },
        { text: "微信号：", left: 162, top: 150, right: 224, bottom: 174, x: 193, y: 162 },
        { text: "cb1668", left: 228, top: 150, right: 296, bottom: 174, x: 262, y: 162 }
      ]
    },
    {
      label: "a stacked network lookup label and WeChat ID",
      uiaCandidates: [],
      visualCandidates: [
        { text: "网络查找", left: 92, top: 142, right: 176, bottom: 164, x: 134, y: 153 },
        { text: "微信号：cb1668", left: 96, top: 168, right: 230, bottom: 192, x: 163, y: 180 }
      ]
    },
    {
      label: "a unique UIA network lookup action",
      uiaCandidates: [{ automationId: "search_item_function_网络查找微信号_cb1668", name: "网络查找微信号：cb1668", x: 180, y: 162 }],
      visualCandidates: []
    },
    {
      label: "a bare-query UIA candidate without the expected local name",
      uiaCandidates: [
        { automationId: "candidate_cb1668", name: "cb1668", x: 180, y: 162 },
        { automationId: "candidate_other", name: "其他联系人", x: 180, y: 122 }
      ],
      visualCandidates: []
    },
    {
      label: "a bare visual query separated from an unrelated name row",
      uiaCandidates: [],
      visualCandidates: [
        { text: "测试客户", left: 92, top: 82, right: 174, bottom: 104, x: 133, y: 93 },
        { text: "cb1668", left: 92, top: 150, right: 170, bottom: 172, x: 131, y: 161 }
      ]
    }
  ];
  for (const fixture of networkLookupFixtures) {
    const searchResultObservation = {
      uiaCandidates: fixture.uiaCandidates,
      ocrOk: true,
      cropBounds: strictCrop,
      visualCandidates: fixture.visualCandidates,
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
      webSearchTop: 224
    };
    const resolution = resolveWechatSearchResultObservation(searchResultObservation, { query: "cb1668", expectedName: "测试客户" });
    assert.notEqual(resolution.status, "selected", `${fixture.label} must fail closed before every click-authorizing path`);
    let clickCount = 0;
    const openResult = openWechatSearchResult("cb1668", {
      pid: 11,
      hWnd: "22",
      searchIdentity: { expectedName: "测试客户" },
      runner: () => ({ ok: true, processName: "Weixin", pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation }),
      clickRunner: () => { clickCount += 1; return { ok: true }; }
    });
    assert.equal(openResult.ok, false, `${fixture.label} must be rejected by the driver`);
    assert.equal(clickCount, 0, `${fixture.label} must cause no click`);
  }
  let localCandidateClicks = 0;
  const localCandidateAmongNetworkRows = openWechatSearchResult("cb1668", {
    pid: 11,
    hWnd: "22",
    searchIdentity: { expectedName: "测试客户" },
    runner: () => ({ ok: true, processName: "Weixin", pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation: {
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [
        { text: "测试客户", left: 92, top: 92, right: 174, bottom: 114, x: 133, y: 103 },
        { text: "微信号：cb1668", left: 92, top: 120, right: 210, bottom: 144, x: 151, y: 132 },
        { text: "网络查找微信号：", left: 92, top: 166, right: 220, bottom: 190, x: 156, y: 178 },
        { text: "cb1668", left: 224, top: 166, right: 292, bottom: 190, x: 258, y: 178 }
      ],
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
      webSearchTop: 224
    } }),
    clickRunner: () => { localCandidateClicks += 1; return { ok: true, pid: 11, hWnd: "22", exactSearchOpened: true }; }
  });
  assert.equal(localCandidateAmongNetworkRows.ok, true, "isolating a network lookup row must preserve a separately verified local candidate");
  assert.equal(localCandidateClicks, 1, "only the separately verified local candidate may reach the click stage");
  const ambiguousBareId = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
    visualCandidates: [{ text: "cb1668", left: 92, top: 150, right: 170, bottom: 172, x: 131, y: 161 }],
    webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户" });
  assert.notEqual(ambiguousBareId.status, "selected", "an exact bare ID without independent local-contact evidence must fail closed");
  const supportedBareId = resolveWechatSearchResultObservation({
    uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
    visualCandidates: [
      { text: "测试客户", left: 92, top: 122, right: 174, bottom: 144, x: 133, y: 133 },
      { text: "cb1668", left: 92, top: 150, right: 170, bottom: 172, x: 131, y: 161 }
    ],
    webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
    webSearchTop: 224
  }, { query: "cb1668", expectedName: "测试客户" });
  assert.equal(supportedBareId.status, "selected", "an exact bare ID remains usable when an independent local-contact name anchors the row");
  assert.equal(supportedBareId.mode, "exact_wechat_id_local_visual");
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "cb1668", left: 162, top: 224, right: 240, bottom: 250, x: 201, y: 237 }],
      webSearchCandidates: [{ text: "搜一搜", left: 88, top: 224, right: 154, bottom: 250, x: 121, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }),
    { status: "not_found", reason: "exact_search_result_not_found", rule_id: "search-r015", diagnostics: { rule_id: "search-r015", candidate_count: 0, visual_candidate_count: 1, ocr_ok: true } },
    "a bounded query immediately composing the explicit network row may be ignored"
  );
  assert.deepEqual(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "cb1668", left: 96, top: 258, right: 174, bottom: 280, x: 135, y: 269 }],
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }),
    { status: "not_found", reason: "exact_search_result_not_found", rule_id: "search-r015", diagnostics: { rule_id: "search-r015", candidate_count: 0, visual_candidate_count: 1, ocr_ok: true } },
    "an exact query on the row below the verified web-search header is still a network echo"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop, visualCandidates: [],
      webSearchCandidates: [{ text: "客户说不要搜一搜", left: 88, top: 160, right: 250, bottom: 184, x: 169, y: 172 }],
      webSearchTop: 160
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "ordinary OCR text containing a network-search phrase is not a network boundary"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop, visualCandidates: [],
      webSearchCandidates: [{ text: "搜一搜 other-id", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a network-search row carrying another query must fail closed"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop, visualCandidates: [],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 330, top: 224, right: 480, bottom: 250, x: 405, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a web-search boundary outside the OCR crop must fail closed"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop, visualCandidates: [],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 210
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "a reported boundary inconsistent with its OCR row must fail closed"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [{ text: "微信号：cb1668", left: 340, top: 150, right: 460, bottom: 174, x: 400, y: 162 }],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "an exact label outside the OCR crop must never authorize a click"
  );
  assert.equal(
    resolveWechatSearchResultObservation({
      uiaCandidates: [], ocrOk: true,
      visualCandidates: [{ text: "微信号：cb1668", left: 92, top: 150, right: 218, bottom: 174, x: 155, y: 162 }],
      webSearchCandidates: [{ text: "搜一搜 cb1668", left: 88, top: 224, right: 250, bottom: 250, x: 169, y: 237 }],
      webSearchTop: 224
    }, { query: "cb1668", expectedName: "测试客户" }).status,
    "unverified",
    "missing crop bounds must fail closed"
  );
  let driverStages = 0;
  const driverDisplayNameResult = openWechatSearchResult("wxid_abc123", {
    pid: 11,
    hWnd: "22",
    searchIdentity: { expectedName: "张三" },
    runner: () => {
      driverStages += 1;
      return driverStages === 1
        ? { ok: true, processName: "Weixin", pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation: { uiaCandidates: [{ automationId: "search_item_function_张三", name: "张三", x: 120, y: 180 }] } }
        : { ok: true, pid: 11, hWnd: "22", exactSearchOpened: true };
    }
  });
  assert.equal(driverDisplayNameResult.ok, true);
  assert.equal(driverDisplayNameResult.searchResultMode, "unique_local_uia");
  assert.equal(driverStages, 2, "the real driver path must observe, resolve, then click exactly once");
  let idSearchClicks = 0;
  const idSearchResult = openWechatSearchResult("cb1668", {
    pid: 11, hWnd: "22", searchQueryType: "wechat_id", searchIdentity: { expectedName: "测试客户" },
    runner: () => ({ ok: true, processName: "Weixin", pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation: {
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [
        { text: "最常使用", left: 82, top: 100, right: 144, bottom: 118, x: 113, y: 109 },
        { text: "测式客户", left: 96, top: 142, right: 178, bottom: 160, x: 137, y: 151 },
        { text: "微倌号码 cbI668", left: 96, top: 184, right: 226, bottom: 204, x: 161, y: 194 }
      ],
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }], webSearchTop: 224
    } }),
    clickRunner: (script) => { idSearchClicks += 1; assert.match(script, /\$headerAfter -ceq \$headerBefore/, "clicks without a conversation change must not authorize sending to the previous chat"); return { ok: true, pid: 11, hWnd: "22", exactSearchOpened: true }; }
  });
  assert.equal(idSearchResult.searchResultMode, "unique_local_wechat_id_visual");
  assert.equal(idSearchResult.searchEvidence.evidence_summary.identity_match, false, "a unique local hit is not an OCR identity match");
  assert.equal(idSearchResult.searchEvidence.evidence_summary.local_candidate_unique, true);
  assert.equal(idSearchResult.searchEvidence.visual_candidate_count, 3,
    "successful task-passport evidence must report the observed OCR candidate count");
  assert.equal(idSearchResult.searchEvidence.ocr_observation.ocr_boxes[1].char_count, 4,
    "task passport evidence must retain shape without the original OCR text");
  assert.equal(JSON.stringify(idSearchResult.searchEvidence).includes("测式客户"), false);
  assert.deepEqual(idSearchResult.searchEvidence.ocr_observation.crop_bounds, strictCrop,
    "the OCR coordinates must retain their source crop for cross-DPI replay");
  assert.equal(idSearchClicks, 1);
  let missingDriverStages = 0;
  const driverMissingResult = openWechatSearchResult("wxid_missing", {
    pid: 11,
    hWnd: "22",
    searchIdentity: { expectedName: "缺失客户" },
    runner: () => {
      missingDriverStages += 1;
      return { ok: true, pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation: {
        uiaCandidates: [], visualCandidates: [], ocrOk: true, webSearchVisible: true, webSearchTop: 224, cropBounds: strictCrop,
        webSearchCandidates: [{ text: "搜一搜 wxid_missing", left: 88, top: 224, right: 280, bottom: 250, x: 184, y: 237 }]
      } };
    }
  });
  assert.equal(driverMissingResult.reason, "exact_search_result_not_found");
  assert.equal(missingDriverStages, 1, "a confirmed missing result must not reach the click stage");
  let networkLookupClicks = 0;
  const networkLookupResult = openWechatSearchResult("huatengcangku", {
    pid: 11,
    hWnd: "22",
    searchIdentity: { expectedName: "华腾仓库" },
    runner: () => ({ ok: true, processName: "Weixin", pid: 11, hWnd: "22", inputLeaseTick: 101, searchResultObservation: {
      uiaCandidates: [], ocrOk: true, cropBounds: strictCrop,
      visualCandidates: [
        { text: "网络查找微信号：", left: 92, top: 150, right: 220, bottom: 174, x: 156, y: 162 },
        { text: "huatengcangku", left: 224, top: 150, right: 310, bottom: 174, x: 267, y: 162 }
      ],
      webSearchCandidates: [{ text: "搜索网络结果", left: 88, top: 224, right: 220, bottom: 246, x: 154, y: 235 }],
      webSearchTop: 224
    } }),
    clickRunner: () => { networkLookupClicks += 1; return { ok: true }; }
  });
  assert.equal(networkLookupResult.ok, false);
  assert.equal(networkLookupClicks, 0, "the huatengcangku network lookup fixture must be rejected without any click");
  assert.equal(networkLookupResult.searchEvidence.ocr_observation.ocr_boxes[0].contains_network_lookup, true,
    "denied resolutions must retain the network-lookup shape without its original OCR text");
  assert.equal(JSON.stringify(networkLookupResult.searchEvidence).includes("网络查找微信号："), false);
  const recoveredLandingMisclick = clickSearchResultDryRun(
    dir,
    () => ({
      ok: false,
      reason: "wechat_search_network_lookup_misclick",
      error: "误点网络查找入口，已关闭资料弹窗",
      landing_recovered: true,
      poisoned_candidate: { fingerprint: "candidate-fixture", mode: "unique_local_surface_visual" }
    }),
    () => [],
    () => ({ ok: false }),
    { pid: 11, hWnd: "22" }
  );
  assert.equal(recoveredLandingMisclick.blocked_reason, "wechat_search_network_lookup_misclick");
  assert.equal(recoveredLandingMisclick.landing_recovered, true);
  assert.equal(recoveredLandingMisclick.poisoned_candidate?.fingerprint, "candidate-fixture");
  const changedWindow = clickSearchResultDryRun(
    dir,
    () => ({ ok: true, pid: 11, hWnd: "99" }),
    () => [],
    () => ({ ok: false }),
    { pid: 11, hWnd: "22" }
  );
  assert.equal(changedWindow.blocked_reason, "wechat_window_identity_mismatch");
  const verifierChangedWindow = clickSearchResultDryRun(
    dir,
    () => ({ ok: true, title: "微信", processName: "Weixin", pid: 11, hWnd: "22" }),
    () => [],
    () => ({ ok: true, title: "测试客户", processName: "Weixin", pid: 11, hWnd: "99" }),
    { pid: 11, hWnd: "22" }
  );
  assert.equal(verifierChangedWindow.blocked_reason, "wechat_window_identity_mismatch");
  const unavailableContact = clickSearchResultDryRun(
    dir,
    () => ({ ok: true, title: "微信" }),
    () => ["微信"],
    () => ({ ok: false, reason: "contact_unavailable", title: "已停用的微信用户" })
  );
  assert.equal(unavailableContact.blocked_reason, "contact_unavailable");
  assert.equal(
    clickSearchResultDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["企业微信"], () => ({ ok: true, title: "测试客户" })).state.search_result_clicked,
    true
  );
  assert.equal(
    clickSearchResultDryRun(dir, () => ({ ok: true, title: "企业微信" }), () => ["测试客户 - 企业微信"], () => ({ ok: false })).state.search_result_clicked,
    true
  );
  assert.equal(verifyConversation(dir, "其他客户").blocked_reason, "conversation_mismatch");
  assert.equal(verifyConversation(dir, "测试客户").state.conversation_verified, true);
  assert.equal(send(dir, { dryRun: true, message: "hello" }).blocked_reason, "message_not_input");
  assert.equal(inputMessageDryRun(dir, "", () => ({ ok: true })).blocked_reason, "empty_message");
  assert.equal(inputMessageDryRun(dir, "hello", () => ({ ok: false })).blocked_reason, "message_input_failed");
  assert.equal(inputMessageDryRun(dir, "hello", () => ({ ok: true, draftVerified: false })).blocked_reason, "message_input_failed");
  assert.equal(inputMessageDryRun(dir, "hello", () => ({ ok: true })).blocked_reason, "message_input_failed");
  assert.equal(
    inputMessageDryRun(dir, "hello", () => ({ ok: true, draftVerified: false, draftCheck: "wechat_focus_lost_after_paste", draftAttempts: 2 })).blocked_reason,
    "message_input_failed_wechat_focus_lost_after_paste_attempts_2"
  );
  const inputLeaseFailure = inputMessageDryRun(dir, "hello", () => ({
    ok: false,
    reason: "wechat_user_active",
    safety_diagnostics: {
      phase: "pre_input",
      expected_input_tick: 101,
      current_input_tick: 102,
      expected_hWnd: 22,
      foreground_hWnd: 22
    }
  }));
  assert.equal(inputLeaseFailure.blocked_reason, "message_input_failed_wechat_user_active");
  assert.equal(inputLeaseFailure.send_attempted, false, "an input lease block must prove that no send was attempted");
  assert.equal(inputLeaseFailure.send_result, "not_attempted");
  assert.equal(inputLeaseFailure.safety_diagnostics?.phase, "pre_input");
  assert.equal(inputLeaseFailure.safety_diagnostics?.current_input_tick, 102);
  const inputWithAdaptivePoint = inputMessageDryRun(dir, "hello", () => ({ ok: true, title: "测试客户 - 企业微信", draftVerified: true, draftPoint: { xRatio: 0.65, yRatio: 0.84 } }));
  assert.equal(inputWithAdaptivePoint.state.message_input_done, true);
  assert.deepEqual(inputWithAdaptivePoint.state.message_input_point, { xRatio: 0.65, yRatio: 0.84 });
  assert.equal(inputWithAdaptivePoint.diagnostics.timings.draft_attempts, 0);
  assert.equal(Number.isFinite(inputWithAdaptivePoint.diagnostics.timings.input_driver_ms), true);
  assert.equal(send(dir, { dryRun: true, message: "changed" }).blocked_reason, "message_draft_changed");
  assert.equal(verifySendResultDryRun(dir, () => ["测试客户 - 企业微信"]).blocked_reason, "send_gate_not_passed");
  assert.equal(setRealSendArm(dir, true).blocked_reason, "send_gate_not_passed");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).state.send_gate_status, "dry_run_passed");
  assert.equal(verifySendResultDryRun(dir, () => ["其他窗口"]).blocked_reason, "post_send_conversation_mismatch");
  assert.equal(verifySendResultDryRun(dir, () => ["测试客户 - 企业微信"]).state.post_send_verified, true);
  const stateBeforeGenericWechatTitle = loadState(dir);
  saveState(dir, {
    ...stateBeforeGenericWechatTitle,
    conversation_verification_mode: "exact_wechat_id_search",
    conversation_verified: true,
    search_result_clicked: true,
    message_input_done: true,
    window_pid: 11,
    window_handle: "22"
  });
  assert.equal(
    verifySendResultDryRun(dir, () => ["微信"]).state.post_send_verified,
    true,
    "an exact-ID dry-run session must not fail when Qt exposes only the generic WeChat window title"
  );
  saveState(dir, stateBeforeGenericWechatTitle);
  assert.equal((await sendReal(dir, { message: "hello" })).blocked_reason, "real_send_not_armed");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).state.send_gate_status, "dry_run_passed");
  assert.equal(setRealSendArm(dir, true).blocked_reason, "real_send_session_not_verified");
  saveState(dir, { ...loadState(dir), wechat_account_id: "" });
  assert.equal(verifyRealSendSession(dir, () => ({ ok: true, pid: 11, hWnd: "22", processName: "Weixin", title: "测试客户", accountId: "", accountVerified: false })).blocked_reason, "wechat_account_not_verified");
  assert.equal(verifyRealSendSession(dir, () => ({ ok: true, pid: 11, hWnd: "22", processName: "Weixin", title: "测试客户", accountId: "other-account", accountVerified: true })).blocked_reason, "wechat_account_changed");
  assert.equal(verifyRealSendSession(dir, () => ({ ok: true, pid: 11, hWnd: "22", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true })).ok, true);
  saveState(dir, {
    ...loadState(dir),
    real_send_clicked: true,
    real_send_status: "outcome_unknown",
    real_send_attempt_key: "refresh-session-key",
    real_send_attempts: { "refresh-session-key": "outcome_unknown" },
    window_pid: 11,
    window_handle: "22"
  });
  let recoverySessionContext;
  const refreshedUnknownSession = refreshRealSendSession(
    dir,
    (_title, context) => {
      recoverySessionContext = context;
      return { ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true };
    },
    () => ({ ok: true, inspectionOnly: true, normalized: true, layoutMode: "stable_target", focused: true, pid: 21, hWnd: "32" })
  );
  assert.equal(refreshedUnknownSession.ok, true);
  assert.equal(recoverySessionContext.expectedPid, 21);
  assert.equal(recoverySessionContext.expectedHWnd, "32");
  assert.equal(recoverySessionContext.allowExactSearchFallback, false, "a rebound window must require an exact visible conversation title instead of reusing the old visual fallback");
  saveState(dir, {
    ...loadState(dir),
    real_send_status: "outcome_unknown",
    window_pid: 21,
    window_handle: "32"
  });
  const mismatchedRecovery = refreshRealSendSession(
    dir,
    () => ({ ok: true, pid: 31, hWnd: "42", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true }),
    () => ({ ok: true, inspectionOnly: true, normalized: true, layoutMode: "stable_target", focused: true, pid: 21, hWnd: "32" })
  );
  assert.equal(mismatchedRecovery.reason, "wechat_window_identity_mismatch");
  assert.equal(loadState(dir).window_pid, 21);
  assert.equal(loadState(dir).window_handle, "32");
  assert.equal(loadState(dir).window_pid, 21);
  assert.equal(loadState(dir).window_handle, "32");
  assert.equal(loadState(dir).real_send_status, "outcome_unknown");
  assert.equal(loadState(dir).real_send_clicked, true);
  assert.equal(loadState(dir).real_send_attempts["refresh-session-key"], "outcome_unknown");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).state.send_gate_status, "dry_run_passed");
  assert.equal(setRealSendArm(dir, true).state.real_send_armed, true);
  assert.equal((await sendReal(dir, { message: "hello" })).blocked_reason, "real_send_explicit_allow_missing");
  assert.equal(verifyMessageBubble(dir, () => ({ ok: true })).blocked_reason, "real_send_not_clicked");
  assert.equal(send(dir, { dryRun: true, message: "hello" }).state.send_gate_status, "dry_run_passed");
  assert.equal(verifyRealSendSession(dir, () => ({ ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true })).ok, true);
  assert.equal(send(dir, { dryRun: true, message: "hello" }).state.send_gate_status, "dry_run_passed");
  assert.equal(setRealSendArm(dir, true).state.real_send_armed, true);
  assert.equal((await sendReal(dir, { message: "hello", allowRealSend: true })).blocked_reason, "real_send_final_confirmation_missing");
  send(dir, { dryRun: true, message: "hello" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  let legacySendCalls = 0;
  const legacyBubbleResult = await sendReal(
    dir,
    { message: "hello", allowRealSend: true, userConfirmed: true },
    () => { legacySendCalls += 1; return { ok: true }; },
    () => ({ ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true }),
    () => ({ ok: true })
  );
  assert.equal(legacyBubbleResult.blocked_reason, "message_snapshot_unavailable");
  assert.equal(legacyBubbleResult.send_diagnostics.outcome, "not_attempted");
  assert.equal(legacyBubbleResult.send_diagnostics.side_effect, "none");
  assert.equal(legacyBubbleResult.send_diagnostics.failure_stage, "before_send_snapshot");
  assert.equal(legacySendCalls, 0);

  // A send driver that throws may already have clicked: the attempt must stay
  // outcome_unknown and block a second click, never read as not_attempted.
  const throwDir = path.join(dir, "send-driver-throws");
  fs.mkdirSync(throwDir, { recursive: true });
  fs.writeFileSync(path.join(throwDir, "contacts.json"), JSON.stringify([{ id: "wxid_throw", name: "驱动异常客户", wechatId: "internal-test-throw", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  calibrate(throwDir);
  selectCustomer(throwDir, "wxid_throw");
  verifyConversation(throwDir, "驱动异常客户");
  inputMessageDryRun(throwDir, "throw", () => ({ ok: true, draftVerified: true }));
  send(throwDir, { dryRun: true, message: "throw" });
  const throwSession = () => ({ ok: true, pid: 51, hWnd: "61", processName: "Weixin", title: "驱动异常客户", accountId: "internal-account", accountVerified: true });
  verifyRealSendSession(throwDir, throwSession);
  setRealSendArm(throwDir, true);
  let throwDriverCalls = 0;
  const throwSnapshot = (_message, context) => context.phase === "before" ? { ok: true, snapshot: { lastMessageId: "throw-before" } } : { ok: false };
  const thrown = await sendReal(throwDir, { message: "throw", attemptId: "throw-attempt", allowRealSend: true, userConfirmed: true },
    () => { throwDriverCalls += 1; throw new Error("driver crashed after the click"); }, throwSession, throwSnapshot);
  assert.equal(thrown.send_attempted, null, "a thrown send driver must not be reported as not attempted");
  assert.equal(thrown.blocked_reason, "outcome_unknown");
  assert.equal(loadState(throwDir).real_send_status, "outcome_unknown");
  assert.equal(loadState(throwDir).real_send_reason, "send_driver_exception");
  setRealSendArm(throwDir, true);
  const rethrown = await sendReal(throwDir, { message: "throw", attemptId: "throw-attempt", allowRealSend: true, userConfirmed: true },
    () => { throwDriverCalls += 1; return { ok: true }; }, throwSession, throwSnapshot);
  assert.notEqual(rethrown.ok, true);
  assert.equal(throwDriverCalls, 1, "the same attempt must never click again after a thrown driver");

  const retryDir = path.join(dir, "pre-click-retry");
  fs.mkdirSync(retryDir, { recursive: true });
  fs.writeFileSync(path.join(retryDir, "contacts.json"), JSON.stringify([{ id: "wxid_retry", name: "发送前重试客户", wechatId: "internal-test-retry", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  calibrate(retryDir);
  selectCustomer(retryDir, "wxid_retry");
  verifyConversation(retryDir, "发送前重试客户");
  inputMessageDryRun(retryDir, "retry", () => ({ ok: true, draftVerified: true }));
  assert.equal(send(retryDir, { dryRun: true, message: "retry" }).state.send_gate_status, "dry_run_passed");
  const retrySession = () => ({ ok: true, pid: 31, hWnd: "41", processName: "Weixin", title: "发送前重试客户", accountId: "internal-account", accountVerified: true });
  verifyRealSendSession(retryDir, retrySession);
  assert.equal(setRealSendArm(retryDir, true).state.real_send_armed, true);
  let retryDriverCalls = 0;
  const attemptsBeforeRetry = { ...loadState(retryDir).real_send_attempts };
  const hungBeforeClick = await sendReal(retryDir, {
    message: "retry", attemptId: "same-retry-attempt", allowRealSend: true, userConfirmed: true,
    checkWechatResponse: async ({ pid, hWnd }) => {
      assert.deepEqual([pid, String(hWnd)], [31, "41"]);
      return "wechat_window_unresponsive";
    }
  }, () => { retryDriverCalls += 1; }, retrySession, () => ({ ok: true, snapshot: { lastMessageId: "before" } }));
  assert.equal(hungBeforeClick.blocked_reason, "wechat_window_unresponsive");
  assert.equal(hungBeforeClick.send_attempted, false);
  assert.equal(retryDriverCalls, 0);
  assert.deepEqual(loadState(retryDir).real_send_attempts, attemptsBeforeRetry);
  assert.equal(setRealSendArm(retryDir, true).state.real_send_armed, false, "a hung window invalidates the old send gate");
  assert.equal(send(retryDir, { dryRun: true, message: "retry" }).state.send_gate_status, "dry_run_passed");
  verifyRealSendSession(retryDir, retrySession);
  assert.equal(setRealSendArm(retryDir, true).state.real_send_armed, true);
  const preClick = await sendReal(
    retryDir,
    { message: "retry", attemptId: "same-retry-attempt", allowRealSend: true, userConfirmed: true },
    () => { retryDriverCalls += 1; return { ok: false, reason: "atomic_draft_changed", conversationVerified: true, draftVerified: false, sendAttempted: false }; },
    retrySession,
    (_message, context) => context.phase === "before" ? { ok: true, snapshot: { lastMessageId: "retry-before" } } : { ok: false }
  );
  assert.equal(preClick.blocked_reason, "atomic_draft_changed");
  assert.equal(preClick.send_attempted, false);
  assert.equal(preClick.state.real_send_attempt_key, "");
  assert.equal(preClick.send_result, "not_attempted");
  assert.deepEqual(preClick.state.real_send_attempts, attemptsBeforeRetry);
  setRealSendArm(retryDir, true);
  const unknownRetry = await sendReal(
    retryDir,
    { message: "retry", attemptId: "same-retry-attempt", allowRealSend: true, userConfirmed: true },
    () => { retryDriverCalls += 1; return undefined; },
    retrySession,
    (_message, context) => context.phase === "before" ? { ok: true, snapshot: { lastMessageId: "retry-before" } } : { ok: false }
  );
  assert.equal(retryDriverCalls, 2, "sendAttempted=false must allow the same attempt to reach the driver again");
  assert.equal(unknownRetry.blocked_reason, "outcome_unknown");
  assert.equal(unknownRetry.send_attempted, null);
  assert.equal(unknownRetry.state.real_send_attempts[unknownRetry.state.real_send_attempt_key], "outcome_unknown");
  assert.equal(unknownRetry.send_result, "outcome_unknown");
  assert.equal(setRealSendArm(retryDir, true).blocked_reason, "real_send_already_attempted");
  const repeatedUnknown = await executeVerifiedContactSend({
    baseDir: retryDir,
    contactId: "wxid_retry",
    message: "retry",
    frozenContact: loadState(retryDir).selected_customer,
    authorized: true,
    windowPreflight: async () => preparedWechatWindow(),
    runStep: async () => ({ ok: true, state: { selected_customer: loadState(retryDir).selected_customer } }),
    sessionDriver: retrySession
  });
  assert.equal(repeatedUnknown.blocked_reason, "real_send_already_attempted");
  assert.equal(repeatedUnknown.send_attempted, null, "an existing unknown attempt must never be reclassified as safe to retry");
  saveState(retryDir, { ...loadState(retryDir), real_send_status: "armed", real_send_armed: true, blocked_reason: "" });
  const repeatedAfterStatusReset = await sendReal(retryDir, {
    message: "retry",
    attemptId: "same-retry-attempt",
    allowRealSend: true,
    userConfirmed: true
  });
  assert.equal(repeatedAfterStatusReset.blocked_reason, "real_send_already_attempted");
  assert.equal(repeatedAfterStatusReset.send_attempted, null, "attempt history must remain fail-closed after contact setup resets the top-level status");

  send(dir, { dryRun: true, message: "hello" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  const bubblePhases = [];
  let plainSessionChecks = 0;
  const sent = await sendReal(
    dir,
    // A stale or foreign "fresh" session never skips the check before the send.
    { message: "hello", allowRealSend: true, userConfirmed: true,
      freshSession: { ok: true, pid: 21, hWnd: "32", accountId: "internal-account", at: Date.now() - 120_000 } },
    () => {
      assert.equal(loadState(dir).real_send_status, "prepared");
      assert.deepEqual(loadState(dir).message_bubble_snapshot_before, { lastMessageId: "before-1" });
      return { ok: true, title: "测试客户 - 微信", conversationVerified: true, draftVerified: true };
    },
    () => (plainSessionChecks += 1, { ok: true, pid: 21, hWnd: "32", processName: "Weixin", title: "测试客户", accountId: "internal-account", accountVerified: true }),
    (message, context) => {
      bubblePhases.push(context.phase);
      if (context.phase === "before") {
        assert.equal(context.skipDraftRead, true, "the click's own read-back proves the draft; the snapshot does not copy it again");
        return { ok: true, snapshot: { lastMessageId: "before-1" } };
      }
      assert.equal(message, "hello");
      assert.deepEqual(context.beforeSnapshot, { lastMessageId: "before-1", draftExact: true },
        "the click's verified draft is carried to the after-send proof");
      return { ok: true, title: "测试客户 - 微信", messageText: "hello", exactMatch: true, outgoing: true, isLatest: true, isNew: true };
    }
  );
  assert.deepEqual(bubblePhases, ["before", "after"]);
  assert.equal(plainSessionChecks, 1, "a session verified over a minute ago is checked again before the send");
  assert.equal(sent.state.real_send_status, "sent_verified");
  assert.equal(setRealSendArm(dir, true).blocked_reason, "real_send_already_attempted");
  assert.equal(setRealSendArm(dir, false).state.real_send_status, "sent_verified");
  // 2026-11-16: the window the chat-surface step prepared a moment ago is reused, not prepared again;
  // an old one (or none) is prepared afresh.
  for (const [ageMs, expectedPreflights, expectedPid] of [[0, 0, "55"], [60_000, 1, "81"]]) {
    let preflights = 0;
    const clickArgs = [];
    const handedResult = await executeVerifiedContactSend({
      baseDir: dir, contactId: "wxid_handed", message: "handed", authorized: true,
      preparedWindow: preparedWechatWindow(55, 66), preparedWindowAt: Date.now() - ageMs,
      windowPreflight: async () => { preflights += 1; return preparedWechatWindow(); },
      runStep: async (command, args) => {
        if (command !== "click-search-result-dry-run") return { ok: true, state: {} };
        clickArgs.push(...args);
        return { ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found" };
      }
    });
    assert.equal(handedResult.blocked_reason, "exact_search_result_not_found");
    assert.equal(preflights, expectedPreflights, ageMs ? "an old handed window is prepared again" : "a fresh handed window is not prepared twice");
    assert.equal(clickArgs[clickArgs.indexOf("--expected-pid") + 1], expectedPid);
  }
  {
    // A handed window that lost focus before the search is prepared once more and searched again.
    let preflights = 0;
    const searches = [];
    const refocused = await executeVerifiedContactSend({
      baseDir: dir, contactId: "wxid_handed", message: "handed", authorized: true,
      preparedWindow: preparedWechatWindow(55, 66), preparedWindowAt: Date.now(),
      windowPreflight: async () => { preflights += 1; return preparedWechatWindow(); },
      runStep: async (command, args) => {
        if (command !== "click-search-result-dry-run") return { ok: true, state: {} };
        searches.push(args[args.indexOf("--expected-pid") + 1]);
        return searches.length === 1
          ? { ok: false, send_attempted: false, blocked_reason: "wechat_window_not_foreground" }
          : { ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found" };
      }
    });
    assert.equal(preflights, 1, "the lost focus is repaired by one ordinary preparation");
    assert.deepEqual(searches, ["55", "81"]);
    assert.equal(refocused.blocked_reason, "exact_search_result_not_found");
    const blocked = await executeVerifiedContactSend({
      baseDir: dir, contactId: "wxid_handed", message: "handed", authorized: true,
      preparedWindow: preparedWechatWindow(55, 66), preparedWindowAt: Date.now(),
      windowPreflight: async () => { preflights++; return preparedWechatWindow(); },
      runStep: async command => command === "click-search-result-dry-run"
        ? { ok: false, send_attempted: false, blocked_reason: "wechat_window_not_foreground",
          safety_diagnostics: { foreground_external: true, foreground_process: "media_container" } }
        : { ok: true, state: {} }
    });
    assert.equal(blocked.blocked_reason, "wechat_window_not_foreground");
    assert.equal(preflights, 1, "do not pull a covered window back in front");
  }
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_draft_consumed", name: "Draft fallback", wxid: "wxid_draft_consumed", wechatId: "internal-test-007", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_draft_consumed");
  verifyConversation(dir, "Draft fallback");
  inputMessageDryRun(dir, "third", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "third" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 17, hWnd: "28", processName: "Weixin", title: "Draft fallback", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  const draftConsumed = await sendReal(
    dir,
    { message: "third", allowRealSend: true, userConfirmed: true },
    () => ({ ok: true, title: "微信", conversationVerified: true, draftVerified: true }),
    () => ({ ok: true, pid: 17, hWnd: "28", processName: "Weixin", title: "Draft fallback", accountId: "internal-account", accountVerified: true }),
    (_message, context) => context.phase === "before"
      ? { ok: true, snapshot: { runtimeIds: [], exactCount: 0, draftExact: true } }
      : { ok: true, title: "微信", verificationMode: "draft_consumed", draftConsumed: true, sameWindow: true }
  );
  assert.equal(draftConsumed.state.real_send_status, "sent_verified");
  assert.equal(draftConsumed.state.post_send_status, "draft_consumed_verified");
  assert.equal(draftConsumed.state.message_bubble_verified, false);
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_confirmation_retry", name: "确认重试客户", wxid: "wxid_confirmation_retry", wechatId: "internal-test-008", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_confirmation_retry");
  verifyConversation(dir, "确认重试客户");
  inputMessageDryRun(dir, "retry confirmation", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "retry confirmation" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 18, hWnd: "29", processName: "Weixin", title: "确认重试客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  let confirmationAttempts = 0;
  let sendClickAttempts = 0;
  let confirmationSessionChecks = 0;
  const recoveredConfirmation = await sendReal(
    dir,
    { message: "retry confirmation", allowRealSend: true, userConfirmed: true },
    () => {
      sendClickAttempts += 1;
      return { ok: true, title: "微信", conversationVerified: true, draftVerified: true, sendAttempted: true };
    },
    () => {
      confirmationSessionChecks += 1;
      return { ok: true, pid: 18, hWnd: "29", processName: "Weixin", title: "确认重试客户", accountId: "internal-account", accountVerified: true };
    },
    (_message, context) => {
      if (context.phase === "before") return { ok: true, snapshot: { runtimeIds: [], exactCount: 0, draftExact: true } };
      confirmationAttempts += 1;
      if (confirmationAttempts === 1) return { ok: false, reason: "input_draft_read_failed", proofDiagnostics: { candidate_count: 0, input_read_ok: false } };
      return { ok: true, title: "微信", messageText: "retry confirmation", exactMatch: true, outgoing: true, isLatest: true, isNew: true };
    }
  );
  assert.equal(sendClickAttempts, 1, "post-send confirmation recovery must never click send again");
  assert.equal(confirmationSessionChecks, 2, "a confirmation retry must revalidate the bound account, window and conversation");
  assert.equal(confirmationAttempts, 2, "a transient post-send proof failure must trigger one read-only confirmation retry");
  assert.equal(recoveredConfirmation.state.real_send_status, "sent_verified", "a later exact outgoing bubble must recover without another send click");
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_confirmation_failed", name: "确认失败客户", wxid: "wxid_confirmation_failed", wechatId: "internal-test-009", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_confirmation_failed");
  verifyConversation(dir, "确认失败客户");
  inputMessageDryRun(dir, "failed confirmation", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "failed confirmation" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 19, hWnd: "30", processName: "Weixin", title: "确认失败客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  let failedConfirmationAttempts = 0;
  let failedConfirmationSendClicks = 0;
  const exhaustedConfirmation = await sendReal(
    dir,
    { message: "failed confirmation", allowRealSend: true, userConfirmed: true },
    () => {
      failedConfirmationSendClicks += 1;
      return { ok: true, title: "微信", conversationVerified: true, draftVerified: true, sendAttempted: true };
    },
    () => ({ ok: true, pid: 19, hWnd: "30", processName: "Weixin", title: "确认失败客户", accountId: "internal-account", accountVerified: true }),
    (_message, context) => {
      if (context.phase === "before") return { ok: true, snapshot: { runtimeIds: [], exactCount: 0, draftExact: true } };
      failedConfirmationAttempts += 1;
      return { ok: false, reason: "input_draft_read_failed", proofDiagnostics: { candidate_count: 0, input_read_ok: false } };
    }
  );
  assert.equal(failedConfirmationAttempts, 2, "a persistent transient proof failure must exhaust the bounded confirmation retry");
  assert.equal(failedConfirmationSendClicks, 1, "an exhausted confirmation retry must never click send twice");
  assert.equal(exhaustedConfirmation.state.real_send_status, "outcome_unknown");
  assert.equal(exhaustedConfirmation.state.real_send_reason, "input_draft_read_failed");
  assert.equal(setRealSendArm(dir, true).blocked_reason, "real_send_already_attempted");
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_unknown", name: "未知结果客户", wxid: "wxid_unknown", wechatId: "internal-test-002", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_unknown");
  verifyConversation(dir, "未知结果客户");
  inputMessageDryRun(dir, "second", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "second" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 12, hWnd: "23", processName: "Weixin", title: "未知结果客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  const sendTrace = [];
  let unknownConfirmationAttempts = 0;
  const clickedUnknown = await sendReal(
    dir,
    { message: "second", allowRealSend: true, userConfirmed: true, onDiagnostic: (entry) => sendTrace.push(entry) },
    () => ({ ok: true, conversationVerified: true, draftVerified: true, sendAttempted: true }),
    () => ({ ok: true, pid: 12, hWnd: "23", processName: "Weixin", title: "未知结果客户", accountId: "internal-account", accountVerified: true }),
    (_message, context) => {
      if (context.phase === "before") return { ok: true, snapshot: { lastMessageId: "history-1" } };
      unknownConfirmationAttempts += 1;
      return { ok: true, reason: "message_bubble_stale", messageText: "second", exactMatch: true, outgoing: true, isLatest: true, isNew: false };
    }
  );
  assert.equal(unknownConfirmationAttempts, 1, "non-transient proof failures must not be retried");
  assert.equal(clickedUnknown.state.real_send_status, "outcome_unknown");
  assert.equal(clickedUnknown.state.real_send_reason, "message_bubble_stale", "an exhausted confirmation must preserve its concrete proof failure");
  assert.equal(clickedUnknown.send_attempted, true);
  assert.equal(clickedUnknown.state.send_diagnostics.is_new, false);
  assert.equal(require("../../src/shared/wechat-send-diagnostics.cjs").summarizeSendResult(clickedUnknown).is_new, false,
    "Final main-process diagnostics must preserve proof saved inside the execution state");
  const inputReadFailure = require("../../src/shared/wechat-send-diagnostics.cjs").summarizeSendResult({
    ok: false,
    proofDiagnostics: {
      input_read_reason: "input_draft_read_failed:clipboard_sentinel_write",
      input_read_exception_type: "System.Runtime.InteropServices.ExternalException",
      input_read_exception_id: "Clipboard.SetDataObject",
      input_read_exception_hresult: "hresult_800401D0",
      input_read_exception_category: "NotSpecified",
      clipboard_write_attempts: 5
    }
  });
  assert.equal(inputReadFailure.input_read_exception_hresult, "hresult_800401D0",
    "content-free clipboard exception fingerprints must survive send-result summarization");
  assert.equal(inputReadFailure.clipboard_write_attempts, 5);
  const nestedFailureStage = require("../../src/shared/wechat-send-diagnostics.cjs").summarizeSendResult({
    ok: false,
    send_diagnostics: { failure_stage: "before_send_snapshot", reason: "input_draft_read_failed" }
  });
  assert.equal(nestedFailureStage.failure_stage, "before_send_snapshot", "contact-level summaries must retain the lower-level failure stage");
  const confirmation = sendTrace.find((entry) => entry.stage === "after_send_confirmation" && entry.phase === "finish");
  assert.equal(confirmation.exact_match, true);
  assert.equal(confirmation.is_new, false, "A visible old bubble must remain distinguishable from a new outgoing one");
  assert.equal(sendTrace.some((entry) => entry.stage === "send_click" && entry.send_attempted === true), true);
  assert.doesNotMatch(JSON.stringify(sendTrace), /second|未知结果客户|internal-account/);
  assert.equal(setRealSendArm(dir, false).state.real_send_status, "outcome_unknown");
  assert.equal(verifyMessageBubble(dir, () => ({ ok: true, messageText: "second!", exactMatch: true, outgoing: true, isLatest: true, isNew: true })).state.real_send_status, "outcome_unknown");
  assert.equal(setRealSendArm(dir, true).blocked_reason, "real_send_already_attempted");
  const unknownAttemptKey = loadState(dir).real_send_attempt_key;
  const clearedUnknown = clearCustomer(dir);
  assert.equal(clearedUnknown.state.real_send_attempts[unknownAttemptKey], "outcome_unknown");
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_window", name: "窗口变化客户", wxid: "wxid_window", wechatId: "internal-test-005", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_window");
  verifyConversation(dir, "窗口变化客户");
  inputMessageDryRun(dir, "window", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "window" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 13, hWnd: "24", processName: "Weixin", title: "窗口变化客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  assert.equal((await sendReal(dir, { message: "window", allowRealSend: true, userConfirmed: true }, () => ({ ok: true }), () => ({ ok: true, pid: 14, hWnd: "25", processName: "Weixin", title: "窗口变化客户", accountId: "internal-account", accountVerified: true }))).blocked_reason, "real_send_session_changed");
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([{ id: "wxid_exception", name: "验证异常客户", wechatId: "internal-test-006", wechatAccountId: "internal-account", allowed: true }]), "utf8");
  selectCustomer(dir, "wxid_exception");
  verifyConversation(dir, "验证异常客户");
  inputMessageDryRun(dir, "exception", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "exception" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 15, hWnd: "26", processName: "Weixin", title: "验证异常客户", accountId: "internal-account", accountVerified: true }));
  setRealSendArm(dir, true);
  assert.equal((await sendReal(
    dir,
    { message: "exception", allowRealSend: true, userConfirmed: true },
    () => ({ ok: true, conversationVerified: true, draftVerified: true }),
    () => ({ ok: true, pid: 15, hWnd: "26", processName: "Weixin", title: "验证异常客户", accountId: "internal-account", accountVerified: true }),
    (_message, context) => {
      if (context.phase === "before") return { ok: true, snapshot: { lastMessageId: "before-exception" } };
      throw new Error("bubble verifier failed");
    }
  )).state.real_send_status, "outcome_unknown");
  clearCustomer(dir);
  fs.writeFileSync(path.join(dir, "contacts.json"), JSON.stringify([
    { id: "dup-a", name: "同名客户", wechatId: "internal-test-003", wechatAccountId: "internal-account", allowed: true },
    { id: "dup-b", name: "同名客户", wechatId: "internal-test-004", wechatAccountId: "internal-account", allowed: true }
  ]), "utf8");
  selectCustomer(dir, "dup-a");
  verifyConversation(dir, "同名客户");
  inputMessageDryRun(dir, "duplicate", () => ({ ok: true, draftVerified: true }));
  send(dir, { dryRun: true, message: "duplicate" });
  verifyRealSendSession(dir, () => ({ ok: true, pid: 13, hWnd: "24", processName: "Weixin", title: "同名客户", accountId: "internal-account", accountVerified: true }));
  assert.equal(setRealSendArm(dir, true).blocked_reason, "contact_name_not_unique");
  saveState(dir, {
    ...loadState(dir),
    send_gate_status: "dry_run_passed",
    blocked_reason: "",
    real_send_status: "not_sent",
    conversation_verification_mode: "exact_wechat_id_search",
    search_query: "internal-test-003"
  });
  assert.equal(setRealSendArm(dir, true).ok, true, "an exact unique WeChat-ID search may safely disambiguate duplicate display names");
  setRealSendArm(dir, false);
  saveState(dir, { ...loadState(dir), real_send_armed: false, real_send_status: "prepared", real_send_attempts: { crash_attempt: "prepared" } });
  assert.equal(setRealSendArm(dir, true).blocked_reason, "real_send_already_attempted");
  assert.equal(setRealSendArm(dir, false).state.real_send_armed, false);
  const cleared = clearCustomer(dir);
  assert.equal(cleared.state.calibrated, true);
  assert.equal(cleared.state.real_send_attempts.crash_attempt, "prepared");
  assert.equal(cleared.state.target_selected, false);
  assert.equal(cleared.state.selected_customer, null);
  assert.equal(cleared.state.conversation_located, false);
  assert.equal(send(dir, { dryRun: true, message: "hello" }).blocked_reason, "no_whitelist_customer");

  fs.writeFileSync(
    path.join(dir, "contacts.json"),
    JSON.stringify([
      { id: "q1", name: "Queue A", allowed: true },
      { id: "q2", name: "Queue B", allowed: true },
      { id: "q3", name: "Queue C", allowed: true },
      { id: "q4", name: "Queue D", allowed: true }
    ]),
    "utf8"
  );
  assert.equal(queueDryRun(dir, [], "hello").blocked_reason, "queue_empty");
  assert.equal(queueDryRun(dir, ["q1", "q2", "q3", "q4"], "hello").blocked_reason, "queue_limit_exceeded");
  assert.equal(queueDryRun(dir, ["q1"], "").blocked_reason, "empty_message");
  assert.equal(queueDryRun(dir, ["q1", "missing"], "hello").blocked_reason, "queue_customer_not_found");
  assert.equal(
    queueDryRun(
      dir,
      ["q1"],
      "hello",
      (query) => ({ ok: true, title: `${query} - 微信`, pid: 81, hWnd: "91" }),
      () => ({ ok: true, title: "微信", draftVerified: false }),
      () => ["Queue A - 微信"],
      () => ({ ok: true, pid: 81, hWnd: "91" }),
      { pid: 81, hWnd: "91", normalized: true, layoutMode: "stable_target" }
    ).blocked_reason,
    "queue_message_input_failed"
  );
  const queueResult = queueDryRun(
    dir,
    ["q1", "q2"],
    "hello",
    (query) => ({ ok: true, title: `${query} - 微信`, pid: 81, hWnd: "91" }),
    () => ({ ok: true, title: "微信", draftVerified: true }),
    () => ["Queue A - 微信", "Queue B - 微信"],
    () => ({ ok: true, pid: 81, hWnd: "91" }),
    { pid: 81, hWnd: "91", normalized: true, layoutMode: "stable_target" }
  );
  assert.equal(queueResult.state.queue_dry_run_passed, true);
  assert.equal(queueResult.state.queue_dry_run_count, 2);
  assert.equal(queueResult.state.queue_dry_run_results.length, 2);
  assert.equal(queueResult.state.selected_customer.name, "Queue B");
  assert.equal(queueResult.state.real_send_clicked, false);

  const driverSource = fs.readFileSync(path.join(__dirname, "wechat_window_driver.cjs"), "utf8");
  {
    // 1.3.4 field (Win10 LTSC 2019, 125%): the recovery loop re-ran every recognition pass until the host's
    // 20 s kill, so the run ended as a bare timeout with WeChat untouched and no version on record.
    const normalizer = driverSource.slice(driverSource.indexOf("const NORMALIZE_WECHAT_WINDOW_SCRIPT"), driverSource.indexOf("function normalizeWechatMainWindow"));
    // The budget follows the host's own timeout (passed in), less PowerShell start-up and room for restore/focus/verify.
    assert.match(normalizer, /XIAOXI_WINDOW_TIMEOUT_MS[\s\S]{0,300}\$hostTimeout - \[int64\]\$windowDiagnostic\.window_bootstrap_ms - 6000/u);
    assert.equal((driverSource.match(/XIAOXI_WINDOW_TIMEOUT_MS: String\(timeout \|\| 0\)/gu) || []).length, 2, "both runners pass their timeout to the window script");
    assert.match(normalizer, /for \(\$discoveryRetry = 1;[^\n]*\n\s*if \(Test-WechatWindowBudgetSpent\) \{ break \}/u);
    assert.match(normalizer, /for \(\$recoveryAttempt = 0;[^\n]*\n\s*if \(\$recoveryAttempt -gt 0 -and \(Test-WechatWindowBudgetSpent\)\) \{ break \}/u);
    // The executed recovery scenarios (budget spent before / during recovery) live in wechat_window_layout.self_check.
    assert.match(normalizer, /window_process_count = \$script:wechatProcesses\.Count[\s\S]{0,600}window_wechat_version = \$seenVersion/u, "the WeChat version is known before a main window is found");
    const { sanitizeWechatWindowDiagnostics } = require("../../src/shared/wechat-window-diagnostics.cjs");
    assert.equal(sanitizeWechatWindowDiagnostics({ window_search_budget_spent: true, window_wechat_version: "4.1.13.15" }).window_search_budget_spent, true);
    // Field 2026-11-14: a tray-hidden WeChat is now asked to restore itself; the field record must say so.
    assert.deepEqual(sanitizeWechatWindowDiagnostics({ window_tray_activation_attempted: true, window_tray_activation_succeeded: false }),
      { window_tray_activation_attempted: true, window_tray_activation_succeeded: false });
    const { NORMALIZE_WECHAT_WINDOW_SCRIPT } = require("./wechat_window_driver.cjs");
    const trayAttempt = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("window_tray_activation_attempted = $true");
    assert.ok(trayAttempt > 0 && NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("Request-PersonalWechatActivation @{ processPath = $trayPaths[0] }", trayAttempt) > trayAttempt,
      "a WeChat with every window hidden is asked to restore its own window");
    assert.ok(NORMALIZE_WECHAT_WINDOW_SCRIPT.includes("$trayPaths.Count -eq 1"), "never guess between two WeChat installations");
    // Field 2026-11-14/15 (Windows 11, WeChat 4.1.5.16): a visible main window with no render child, no
    // UIA navigation and an unmatched sidebar was never recognized. Execute the rule on fake windows:
    // a visible unowned Qt window titled 微信 of main size is the main window; nothing else is.
    {
      const { WECHAT_MAIN_WINDOW_RULES_SCRIPT } = require("./wechat_window_driver.cjs");
      const fake = (name, extra = {}) => {
        const fields = { n: `"${name}"`, owner: "0", toolWindow: "$false", layoutRank: "2", hasMainRenderChild: "$false", windowClass: '"Qt51514QWindowIcon"',
          shellNavigation: "$false", visualNavigation: "$false", visible: "$true", minimized: "$false", title: '"微信"', ...extra };
        return `@{ ${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join("; ")} }`;
      };
      const titled = await runPowerShellAsync(`${WECHAT_MAIN_WINDOW_RULES_SCRIPT}
$r = @{}
foreach ($c in @(${[fake("main"), fake("chat_popout", { title: '"张三"' }), fake("moments", { title: '"朋友圈"' }), fake("small", { layoutRank: "0" }), fake("portrait_login", { layoutRank: "1" }), fake("weixin", { title: '"Weixin"' }),
        fake("hidden", { visible: "$false" }), fake("minimized", { minimized: "$true" }), fake("owned", { owner: "5" }), fake("tool", { toolWindow: "$true" }),
        fake("other_class", { windowClass: '"Chrome_WidgetWin_1"' })].join(", ")})) { $r[$c.n] = [bool](Test-WechatTitledMain $c); $r[$c.n + "_strong"] = [bool](Test-WechatMainCandidate $c) }
$r | ConvertTo-Json -Compress`, {}, { ensure: false, timeout: 10_000 });
      assert.deepEqual(Object.keys(titled).filter((name) => titled[name] === true).sort(), ["main", "weixin"],
        "only a visible, unowned Qt window titled 微信/Weixin of landscape main size qualifies by title");
      // The title alone never makes a candidate a main window: selection grants it as a last resort.
      const selectBody = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Select-WechatMainCandidates"));
      const noStrong = selectBody.indexOf("if (@($candidates | Where-Object { Test-WechatMainCandidate $_ }).Count -eq 0) {");
      const onlyOne = selectBody.indexOf("if ($titled.Count -eq 1) { $titled[0].titledMain = $true }");
      assert.ok(noStrong > 0 && onlyOne > noStrong && onlyOne - noStrong < 300,
        "the title is used only when no window has stronger evidence and exactly one window qualifies");
      assert.equal(titled.main_strong, false, "the title alone never makes a candidate a main window");
    }
    // Field (user, 2026-11-14): a cursor left over the search dropdown highlights a row and the
    // result check could fail. The search parks it (no click) before the input baseline, only idle.
    let searchScript = "";
    require("./wechat_window_driver.cjs").openWechatSearchResult("probe", { searchIdentity: true, runner: (script) => { searchScript = script; return { ok: false }; } });
    const park = searchScript.indexOf("$script:searchCursorParked = [Win32WechatWindowSearch]::SetCursorPos(");
    const baseline = searchScript.indexOf("$expectedInputTick = [Win32WechatWindowSearch]::GetLastInputTick()");
    assert.ok(park > 0 && baseline > park, "the cursor is parked before the input baseline (a move counts as input)");
    const parkBlock = searchScript.slice(searchScript.lastIndexOf("$parkIdleMs =", park), baseline);
    assert.match(parkBlock, /\[uint64\]\$parkIdleMs -ge 1500/u, "never take the mouse from a person using it");
    assert.doesNotMatch(parkBlock, /mouse_event/u, "parking only moves the cursor, it never clicks");
    assert.match(parkBlock, /WindowFromPoint\(\$parkPoint\)[\s\S]*WindowFromPoint\(\$parkTarget\)/u,
      "only a cursor resting on this WeChat window is moved, and only onto this WeChat window");
    // The main fix: the result click moves the cursor off the clicked row itself, once the click is processed.
    const clickScript = driverSource.slice(driverSource.indexOf("const CLICK_SEARCH_RESULT_SCRIPT"), driverSource.indexOf("const CONVERSATION_TITLE_SCRIPT"));
    const click = clickScript.indexOf("mouse_event(0x0004");
    const clickPark = clickScript.indexOf("$clickParked = [Win32WechatSearchResultClick]::SetCursorPos(");
    const clickTick = clickScript.indexOf("$clickInputTick = [uint64]");
    const owned = clickScript.indexOf("$ownedInputTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()", clickPark);
    assert.ok(click > 0 && clickTick > click && clickPark > clickTick && owned > clickPark,
      "the click's own tick is read at once; the owned tick only after the move");
    const clickParkBlock = clickScript.slice(clickTick, owned);
    assert.match(clickParkBlock, /Start-Sleep -Milliseconds 150/u, "the click is processed before the cursor moves");
    assert.match(clickParkBlock, /GetLastInputTick\(\) -eq \$clickInputTick -and/u,
      "a person's input after the click is never taken over: no move, and it is still detected");
    assert.match(clickParkBlock, /for \(\$parkWait = 0;[^)]*GetLastInputTick\(\) -eq \$clickInputTick/u,
      "the owned tick waits until Windows stamped the move, however slow the PC");
    assert.match(parkBlock, /GetWindowThreadProcessId\(\[Win32WechatWindowSearch\]::WindowFromPoint\(\$parkPoint\)/u,
      "a cursor on WeChat's own dropdown popup counts as on WeChat");
    assert.match(parkBlock, /\$parkNeeded = /u, "a cursor already at the target is not moved again (a same-point move stamps nothing)");
  }
  const safeStateMachineSource = fs.readFileSync(path.join(__dirname, "state_machine.cjs"), "utf8");
  const messageDraftSource = driverSource.split("const MESSAGE_DRAFT_SCRIPT = `")[1].split("`;")[0];
  const searchSource = driverSource.split("const SEARCH_SCRIPT = `")[1].split("`;")[0];
  const developmentDriverSource = fs.readFileSync(path.join(__dirname, "wechat_window_driver.dev.cjs"), "utf8");
  const sendMessageSource = require("./wechat_window_driver.dev.cjs").SEND_MESSAGE_SCRIPT;
  const messageBubbleSource = developmentDriverSource.split("const MESSAGE_BUBBLE_PROOF_SCRIPT = `")[1].split("`;\n\nfunction verifyWechatMessageBubble")[0];
  const observeConversationSource = developmentDriverSource.split("const OBSERVE_CONVERSATION_SCRIPT = `")[1].split("`;")[0];
  const clickSendSource = developmentDriverSource.split("function clickWechatSendButton")[1].split("const DETECT_ACTIVE_ACCOUNT_SCRIPT")[0];
  const bubbleVerifierSource = developmentDriverSource.split("function verifyWechatMessageBubble")[1].split("module.exports")[0];
  assert.equal(driverSource.includes("clickWechatSendButton"), false);
  assert.equal(driverSource.includes("SEND_MESSAGE_SCRIPT"), false);
  assert.equal(driverSource.includes("XIAOXI_SEND_KEY"), false);
  assert.equal(driverSource.includes("verifyWechatMessageBubble"), false);
  assert.match(driverSource, /function openWechatSearchResult[\s\S]*\}, \{ ensure: false \}\);/);
  assert.match(driverSource, /function inputWechatMessageDraft[\s\S]*\}, \{ ensure: false \}\);/);
  assert.match(safeStateMachineSource, /inputDriver\(draft, \{\s*pid: state\.window_pid,\s*hWnd: state\.window_handle,\s*expectedConversation: state\.selected_customer\?\.name,\s*requireVisibleSendPoint: options\.requireVisibleSendPoint === true\s*\}\)/);
  assert.match(messageDraftSource, /SendWait\("\^a"\)[\s\S]*Set-Clipboard -Value \$message[\s\S]*SendWait\("\^v"\)/);
  // 2026-11-17 (user decision, speed): no select-all/copy read-back of the input box; the
  // clipboard must still hold this message after the paste, or the draft is not used.
  assert.doesNotMatch(messageDraftSource, /SendWait\("\^c"\)/);
  assert.match(messageDraftSource, /\$pastedSource = \[string\]\(Get-Clipboard -Raw -ErrorAction Stop\)/);
  assert.match(messageDraftSource, /\(Normalize-WechatDraftText \$pastedSource\) -ceq \$normalizedMessage\)[\s\S]*\$draftVerified = \$true/);
  assert.match(messageDraftSource, /draftCheck = "clipboard_changed_before_paste"/);
  assert.match(messageDraftSource, /function Normalize-WechatDraftText/);
  assert.match(messageDraftSource, /Replace\(\[Environment\]::NewLine, \[string\]\[char\]10\)/);
  assert.match(messageDraftSource, /Replace\(\[string\]\[char\]13, \[string\]\[char\]10\)/);
  assert.match(messageDraftSource, /TrimEnd\(\[char\[\]\]@\(\[char\]0xFFFC\)\)/);
  assert.match(messageDraftSource, /\$inputPoints = @\(Get-DraftInputPoints \$draftHeight \$draftDpi\)/);
  assert.match(messageDraftSource, /input_hit = \$draftHit/, "a refused input point reports what stood there");
  // No evidence key may contain "draft": the log sanitizer drops those as possible draft text, which
  // kept this evidence out of every field report until 2026-11-17.
  {
    const evidence = messageDraftSource.slice(messageDraftSource.indexOf("safety_diagnostics = "));
    assert.doesNotMatch(evidence.slice(0, evidence.indexOf("ConvertTo-Json")), /\bdraft_[a-z]+ = /u);
    const os = require("node:os");
    const logger = require("../../src/main/diagnostics.cjs").configureDiagnostics({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), "draft-hit-")) });
    const seen = [];
    const stop = logger.subscribe((entry) => seen.push(entry));
    logger.event("wechat_adapter", "executor.failed", { safety_diagnostics: { input_reason: "message_input_target_not_owned", input_attempts: 1,
      input_points: [0.9, 0.8868, 0.84], input_hit: { hit_stage: "target", hit_class: "ApplicationFrameWindow", root_class: "Windows.UI.Core.CoreWindow",
        hit_process: "TextInputHost", point: [1456, 1368], main_rect: [0, 0, 2240, 1520], thread_dpi_awareness: 2, same_process: false } } }, { level: "error", code: "check" });
    stop();
    const kept = seen[0].details.safety_diagnostics;
    assert.equal(kept.input_reason, "message_input_target_not_owned", "the reason reaches the field report as text");
    assert.deepEqual([kept.input_hit.hit_class, kept.input_hit.root_class, kept.input_hit.hit_process],
      ["ApplicationFrameWindow", "Windows.UI.Core.CoreWindow", "TextInputHost"], "what stood at the point reaches the field report");
    assert.deepEqual(kept.input_hit.point, [1456, 1368]);
    assert.equal(kept.input_hit.thread_dpi_awareness, 2);
  }
  assert.match(messageDraftSource, /for \(\$attempt = 1; \$attempt -le \$inputPoints\.Count; \$attempt\+\+\)[\s\S]*SendWait\("\^a"\)[\s\S]*SendWait\("\^v"\)[\s\S]*if \(\$draftVerified\) \{[\s\S]*break/);
  assert.match(messageDraftSource, /public static bool SendControlChord\(ushort key\)/);
  assert.match(messageDraftSource, /function Test-DraftSendButtonGreen\(/);
  assert.match(messageDraftSource, /if \(-not \(Test-DraftSendButtonGreen \$rect \$draftDpi\)\)[\s\S]*SendControlChord\(0x41\)[\s\S]*SendControlChord\(0x56\)/,
    "if SendKeys ^v leaves the Send button gray, draft input must retry once with atomic Win32 SendInput");
  assert.match(messageDraftSource, /pasteFallback = \$pasteFallbackUsed/);
  assert.match(messageDraftSource, /draftPoint = \$usedPoint/);
  assert.match(messageDraftSource, /wechat_focus_lost_after_paste/);
  assert.match(messageDraftSource, /clipboard_check_failed/);
  assert.doesNotMatch(messageDraftSource, /copy_probe/, "the input box is never read back");
  assert.match(messageDraftSource, /function Restore-DraftClipboardIfOwned/);
  assert.match(messageDraftSource, /\$currentClipboard -ceq \[string\]\$script:draftOwnedClipboardValue/);
  assert.match(messageDraftSource, /function Rebase-ExactDraftInputLease/);
  assert.match(messageDraftSource, /function Set-DraftInputPhase[\s\S]*phase = \[string\]\$script:draftInputPhase/);
  assert.match(messageDraftSource, /Set-DraftInputPhase "pre_input"[\s\S]*Set-DraftInputPhase "after_input_click"[\s\S]*Set-DraftInputPhase "typing"[\s\S]*Set-DraftInputPhase "after_paste"/);
  assert.match(messageDraftSource, /safety_diagnostics = \$safety/);
  assert.match(messageDraftSource, /\$script:draftInputLeaseActive -and \[Win32WechatMessageDraft\]::GetLastInputTick\(\) -ne \$script:draftInputLeaseTick/);
  // Draft input keeps only the user's text (field 2026-11-07: reading every
  // clipboard format of another program stopped or killed input).
  assert.doesNotMatch(messageDraftSource, /\$oldClipboard = Get-WechatClipboardSnapshot/);
  assert.match(messageDraftSource, /\$oldClipboard = \[System\.Windows\.Forms\.Clipboard\]::GetText\(\[System\.Windows\.Forms\.TextDataFormat\]::UnicodeText\)/);
  assert.match(messageDraftSource, /Clipboard\]::SetText\(\[string\]\$script:draftOldClipboard/);
  assert.doesNotMatch(messageDraftSource, /try \{ Set-Clipboard -Value \$oldClipboard \} catch \{\}/);
  assert.match(messageBubbleSource, /Get-WechatClipboardSnapshot/, "message proof must preserve non-text clipboard data before reading the draft");
  assert.match(messageBubbleSource, /Restore-WechatClipboardSnapshot \$oldClipboard/, "message proof must restore the original clipboard snapshot after reading the draft");
  assert.match(developmentDriverSource, /const CLIPBOARD_TEXT_RETRY_POWERSHELL[\s\S]*Set-Clipboard -Value \$value -ErrorAction Stop/);
  assert.match(messageBubbleSource, /\$\{CLIPBOARD_TEXT_RETRY_POWERSHELL\}[\s\S]*Set-XiaoxiClipboardTextWithRetry \$sentinel[\s\S]*Get-Clipboard -Raw -ErrorAction Stop/,
    "message proof must use the retrying PowerShell clipboard path before reading the draft");
  assert.match(messageBubbleSource, /Set-XiaoxiClipboardTextWithRetry \$sentinel/);
  assert.match(developmentDriverSource, /hresult_800401D0/);
  assert.match(sendMessageSource, /function Set-XiaoxiClipboardTextWithRetry[\s\S]*Set-XiaoxiClipboardTextWithRetry \$probe/,
    "the final pre-click draft check must recover from the same transient clipboard contention");
  assert.match(sendMessageSource, /try \{\s*Set-XiaoxiClipboardTextWithRetry \$probe[\s\S]*input_read_reason = "input_draft_read_failed:clipboard_sentinel_write"/,
    "exhausted clipboard retries must still return a structured not-attempted result");
  assert.doesNotMatch(messageBubbleSource, /Clipboard\]::SetDataObject\(\$sentinelData/,
    "message proof must not switch to the incompatible WinForms sentinel writer");
  assert.doesNotMatch(messageBubbleSource, /Set-Clipboard -Value \$oldClipboard/, "message proof must not collapse the original clipboard to plain text");
  assert.match(messageBubbleSource, /function New-InputDraftFailure[\s\S]*input_read_reason = \("\{0\}:\{1\}" -f \$reason, \$stage\)/,
    "draft-read failures must retain the precise failing substage without recording clipboard content");
  assert.match(messageBubbleSource, /input_read_exception_type[\s\S]*input_read_exception_id[\s\S]*input_read_exception_hresult[\s\S]*input_read_exception_category/,
    "draft-read failures must retain a content-free PowerShell exception fingerprint");
  assert.match(messageBubbleSource, /if \(-not \$draftBefore\.ok\)[\s\S]*proofDiagnostics = @\{[\s\S]*input_read_reason = \[string\]\$draftBefore\.proofDiagnostics\.input_read_reason/,
    "before-send snapshot failures must expose the safe draft-read substage to diagnostics");
  assert.match(searchSource, /public static bool AtomicUnicodeText\(string text\)/);
  assert.match(searchSource, /SendInput\(\(uint\)inputs\.Length, inputs, Marshal\.SizeOf\(typeof\(INPUT\)\)\)/);
  assert.match(searchSource, /AtomicUnicodeText\(\$query\)/);
  assert.match(searchSource, /function Rebase-ExactSearchInputLease/);
  assert.match(searchSource, /if \(\$script:inputLeaseActive\) \{[\s\S]*GetLastInputTick\(\)[\s\S]*Stop-SearchForExternalInput/);
  assert.doesNotMatch(searchSource, /Get-WechatClipboardSnapshot/);
  assert.doesNotMatch(searchSource, /Set-Clipboard -Value \$query/);
  assert.match(developmentDriverSource, /function clickWechatSendButton/);
  assert.match(developmentDriverSource, /atomic_conversation_changed/);
  assert.match(developmentDriverSource, /atomic_draft_changed/);
  assert.match(developmentDriverSource, /function Normalize-WechatDraftText/);
  assert.match(sendMessageSource, /SendWait\("\^a"\)\s*Start-Sleep -Milliseconds 50[\s\S]*SendWait\("\^c"\)\s*Start-Sleep -Milliseconds 150/);
  assert.match(sendMessageSource, /if \(-not \$draftVerified -and \$copiedDraft -ceq \$probe[\s\S]*SendWait\("\^a"\)[\s\S]*SendWait\("\^c"\)/,
    "pre-send draft verification must settle and retry once when clipboard still holds the sentinel probe");
  assert.match(sendMessageSource, /public static bool SendControlChord\(ushort key\)/);
  assert.match(sendMessageSource, /public static bool SendVirtualKey\(ushort key\)/);
  assert.match(sendMessageSource, /copySendInputFallback = \$true[\s\S]*SendControlChord\(0x41\)[\s\S]*SendControlChord\(0x43\)/,
    "if SendKeys ^a/^c still leaves sentinel probe on clipboard, final readback must retry once via Win32 SendInput");
  assert.match(sendMessageSource, /function Clear-WechatComposerBeforeAbort[\s\S]*SendControlChord\(0x41\)[\s\S]*SendVirtualKey\(0x08\)/,
    "pre-send abort cleanup must click owned composer and clear draft via SendInput");
  assert.match(sendMessageSource, /atomic_draft_changed[\s\S]*composerCleared = \$composerCleared/);
  assert.match(sendMessageSource, /Save-XiaoxiFailureScreen "wx2-r017" "wechat_send_point_obscured"[\s\S]*Clear-WechatComposerBeforeAbort[\s\S]*Save-XiaoxiFailureScreen "wx2-r019" "wechat_send_point_obscured"[\s\S]*Clear-WechatComposerBeforeAbort/,
    "obscured send point aborts must capture the failure screen first, then clear the owned composer if accessible");
  assert.match(sendMessageSource, /wx2-r012[\s\S]*wx2-r013[\s\S]*Clear-WechatComposerBeforeAbort/);
  assert.doesNotMatch(sendMessageSource.slice(sendMessageSource.indexOf("wx2-r012") - 180, sendMessageSource.indexOf("wx2-r012") + 180), /Clear-WechatComposerBeforeAbort/,
    "conversation mismatch abort must never clear an unverified chat composer");
  assert.match(sendMessageSource, /input_read_mismatch_kind[\s\S]*copied_was_probe[\s\S]*copy_retried[\s\S]*copy_sendinput_fallback/);
  assert.doesNotMatch(sendMessageSource.slice(sendMessageSource.indexOf("proofDiagnostics =")), /\bdraft_[a-z]+ = /u,
    "proofDiagnostics on atomic_draft_changed must not use any key name containing draft");
  if (process.platform === "win32") {
    const draftAddTypeEnd = messageDraftSource.indexOf("\"@\r\n$MOUSEEVENTF_LEFTDOWN") >= 0
      ? messageDraftSource.indexOf("\"@\r\n$MOUSEEVENTF_LEFTDOWN") + 2
      : messageDraftSource.indexOf("\"@\n$MOUSEEVENTF_LEFTDOWN") + 2;
    const draftCompiled = await runPowerShellAsync(`
${messageDraftSource.slice(messageDraftSource.indexOf("Add-Type -AssemblyName System.Drawing"), draftAddTypeEnd).replace("${WECHAT_CLIPBOARD_POWERSHELL}", "").replace("${WECHAT_SCREEN_PIXELS_POWERSHELL}", "")}
@{ ok = $true; inputSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type][Win32WechatMessageDraft+INPUT]) } | ConvertTo-Json -Compress`, {}, { ensure: false, timeout: 15_000 });
    assert.equal(draftCompiled.ok, true, JSON.stringify(draftCompiled));
    assert.equal(draftCompiled.inputSize, 40, "Win32WechatMessageDraft+INPUT must stay 40 bytes on x64");
    const sendAddTypeStart = sendMessageSource.indexOf("Add-Type @\"");
    const sendAddTypeEnd = sendMessageSource.indexOf("\"@\r\n$expectedPid") >= 0
      ? sendMessageSource.indexOf("\"@\r\n$expectedPid") + 2
      : sendMessageSource.indexOf("\"@\n$expectedPid") + 2;
    const sendCompiled = await runPowerShellAsync(`
${sendMessageSource.slice(sendAddTypeStart, sendAddTypeEnd)}
@{ ok = $true; inputSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type][Win32WechatSendMessage+INPUT]) } | ConvertTo-Json -Compress`, {}, { ensure: false, timeout: 15_000 });
    assert.equal(sendCompiled.ok, true, JSON.stringify(sendCompiled));
    assert.equal(sendCompiled.inputSize, 40, "Win32WechatSendMessage+INPUT must stay 40 bytes on x64");
  }
  assert.match(sendMessageSource, /\$conversationBefore = Get-ConversationObservation[\s\S]*\$draftVerified = \(Normalize-WechatDraftText \$copiedDraft\) -ceq \$normalizedExpectedMessage[\s\S]*\$conversationAfterDraft = Get-ConversationObservation/);
  assert.match(sendMessageSource, /atomic_expected_window_not_found/);
  assert.match(sendMessageSource, /reason = "wechat_window_not_foreground";[^\r\n]*sendAttempted = \$false/);
  assert.doesNotMatch(sendMessageSource, /SetForegroundWindow\(\$expectedHWnd\)/, "an exact final-send driver must never steal foreground after the entry preflight");
  assert.match(sendMessageSource, /reason = "atomic_send_context_missing";[^\r\n]*sendAttempted = \$false/);
  assert.match(sendMessageSource, /reason = "atomic_conversation_changed";[\s\S]*sendAttempted = \$false/);
  assert.equal((sendMessageSource.match(/\$sendAttempted = \$true/g) || []).length, 1);
  assert.doesNotMatch(sendMessageSource, /\(Get-ElementText \$element\) -cne "发送"/);
  assert.doesNotMatch(sendMessageSource, /InvokePattern/);
  assert.doesNotMatch(sendMessageSource, /\$sendCandidates/);
  assert.match(sendMessageSource, /GetDpiForWindow/);
  assert.match(sendMessageSource, /\$sendRightOffsetDip = 64/);
  assert.match(sendMessageSource, /\$sendBottomOffsetDip = 42/);
  assert.match(sendMessageSource, /\$clickRect = \$windowRect/);
  assert.match(sendMessageSource, /IsWindow\(\$expectedHWnd\)[\s\S]*IsWindowVisible\(\$expectedHWnd\)[\s\S]*GetWindowThreadProcessId\(\$expectedHWnd[\s\S]*GetWindowRect\(\$expectedHWnd/);
  assert.doesNotMatch(sendMessageSource, /process\.MainWindowHandle|proc\.MainWindowHandle/);
  assert.doesNotMatch(sendMessageSource, /MainWindowTitle\s*-eq|\$title\s*-eq\s*"微信"/);
  assert.doesNotMatch(sendMessageSource, /\$root -eq \$null[^\r\n]*atomic_send_context_missing/);
  assert.match(sendMessageSource, /wechat_send_point_invalid/);
  assert.match(sendMessageSource, /WindowFromPoint\(\$sendPoint\)[\s\S]*GetAncestor\(\$pointWindow, 2\)[\s\S]*wechat_send_point_obscured[\s\S]*\$sendAttempted = \$true/);
  assert.match(sendMessageSource, /XIAOXI_EXPECTED_INCOMING_MESSAGE/);
  assert.match(sendMessageSource, /XIAOXI_EXPECTED_INCOMING_RUNTIME_ID/);
  assert.match(sendMessageSource, /function Get-ElementKey/);
  assert.match(sendMessageSource, /chat_message_list[\s\S]*incoming_message_changed[\s\S]*\$sendAttempted = \$true/, "the atomic click script must revalidate the latest incoming bubble before the send attempt");
  assert.doesNotMatch(sendMessageSource, /\$conversationElement/, "atomic send must rebuild its UIA root instead of retaining a stale header element");
  assert.match(sendMessageSource, /Get-ConversationObservation \(\[IntPtr\]\[int64\]\$matched\.hWnd\)[\s\S]*Get-ConversationObservation \(\[IntPtr\]\[int64\]\$matched\.hWnd\)/);
  assert.match(sendMessageSource, /Get-ComposerObservation[\s\S]*atomic_composer_not_verified[\s\S]*\$composerAfterDraft = Get-ComposerObservation/);
  assert.match(sendMessageSource, /GetClassName\(\$pointWindow[\s\S]*MMUIRender[\s\S]*visual_render_composer/, "visual-header sends must prove the composer through the owned MMUI render child when UIA exposes no editor node");
  assert.match(sendMessageSource, /StartsWith\("Qt"[\s\S]*EndsWith\("QWindowIcon"[\s\S]*visual_qt_root_composer/, "current WeChat Qt roots must be accepted without a cross-language regex escape hazard");
  assert.match(sendMessageSource, /composer:v1:win32:\$\{pointClassName\}:/, "The rendered PowerShell must preserve braced variables before a colon");
  assert.equal((sendMessageSource.match(/\$headerLeft = .*Width \* 0\.36/g) || []).length, 1, "the atomic-send observation must exclude the mutable session-list draft preview");
  assert.equal((developmentDriverSource.match(/\$headerLeft = .*Width \* 0\.36/g) || []).length, 2, "both visual conversation observations must use the stable chat-header region");
  assert.match(observeConversationSource, /IsWindow\(\$expectedHWnd\)[\s\S]*IsWindowVisible\(\$expectedHWnd\)[\s\S]*GetWindowThreadProcessId\(\$expectedHWnd/, "session refresh must validate the exact visible HWND and owning PID");
  assert.doesNotMatch(observeConversationSource, /process\.MainWindowHandle/, "Qt WeChat session refresh must not depend on Process.MainWindowHandle, which is zero on 4.1.11.54");
  assert.doesNotMatch(observeConversationSource, /reason = "automation_root_missing"/, "an empty UIA compositor root must not invalidate the frozen Win32 window identity");
  assert.match(observeConversationSource, /\$titleToken = ""[\s\S]*\$titleVisible[\s\S]*conversation:v2:[^\r\n]*:title:[\s\S]*\$visualFallback = -not \$titleVisible -and \(@\("exact_wechat_id_search", "vision_title"\) -contains \$verificationMode -or \$titleOcrVerified\)/, "a visible exact title must use a stable title token; a visual token needs exact ID search, the AI title check or freshly read title proof");
  assert.match(sendMessageSource, /\$titleOcrVerified =[\s\S]*Test-WechatHeaderTitle \$freshRect \$headerDpi \$expectedTitle/);
  assert.match(sendMessageSource, /\$titleProof = \$conversationBefore\.titleVisible[\s\S]*\$exactSearchVisualProof = \$expectedConversationMode -eq "exact_wechat_id_search" -and \$conversationBefore\.titleMode -eq "visual_header"[\s\S]*\$conversationVerified = \$titleProof -or \$exactSearchVisualProof -or \$conversationBefore\.token -ceq \$expectedConversationToken/, "an exact-WeChat-ID search may survive harmless raw header pixel drift");
  assert.match(sendMessageSource, /\$boundConversationToken = \$conversationBefore\.token[\s\S]*\$exactSearchVisualProofAfterDraft = \$expectedConversationMode -eq "exact_wechat_id_search" -and \$conversationAfterDraft\.titleMode -eq "visual_header"[\s\S]*\$conversationAfterDraft\.token -ceq \$boundConversationToken/, "the post-draft check must relax only the exact-search visual hash while retaining window and composer identity");
  assert.match(sendMessageSource, /\$pointProcessId -eq \[uint32\]\$matched\.pid[\s\S]*\(\$renderChildClass -or \$wechatQtRootClass\)[\s\S]*\$renderSurfaceOwnsComposer/, "the visual composer proof must remain bound to the exact WeChat process and render surface");
  assert.match(sendMessageSource, /\$composerVerified = \$composerAfterDraft\.ok -and \$composerAfterDraft\.token -ceq \$composerBefore\.token/);
  assert.match(sendMessageSource, /GetCursorPos\(\[ref\]\$sendPoint\)[\s\S]*wechat_send_cursor_mismatch/);
  assert.match(sendMessageSource, /SetCursorPos\(\$sendX, \$sendY\)[\s\S]*mouse_event\(0x0002[\s\S]*mouse_event\(0x0004/);
  assert.equal(sendMessageSource.includes("SendWait($sendKey)"), false);
  assert.equal(sendMessageSource.includes("XIAOXI_SEND_KEY"), false);
  assert.match(clickSendSource, /normalizeAtomicSendResult\(runPowerShell\(SEND_MESSAGE_SCRIPT,[\s\S]*\{ ensure: false \}\)\)/);
  assert.match(bubbleVerifierSource, /\}, \{ ensure: false \}\);/);
  assert.match(driverSource, /"powershell_timeout"/);
  assert.match(driverSource, /options\.spawnProcess/u, "async PowerShell termination must be testable without launching a real process");
  assert.match(driverSource, /powershell_termination_unconfirmed/u);
  assert.match(driverSource, /actionAttempted: true/u);
  assert.match(driverSource, /Win32XiaoxiParentGuard[\s\S]*OpenProcess[\s\S]*WaitForSingleObject/u,
    "every PowerShell worker must exit when its exact parent process handle is signaled");
  assert.match(driverSource, /XIAOXI_PARENT_PID: String\(process\.pid\)/u);
  assert.match(driverSource, /"powershell_failed"/);
  assert.match(driverSource, /"powershell_output_invalid"/);
  assert.doesNotMatch(
    driverSource,
    /function Stop-ForActiveUser\(\[int\]\$pid/u,
    "PowerShell's read-only $PID automatic variable must not be used as a function parameter"
  );
  assert.match(developmentDriverSource, /context\.phase === "after" \? "after" : "before"/);
  assert.match(developmentDriverSource, /beforeSnapshot/);
  assert.match(developmentDriverSource, /exactMatch/);
  assert.match(developmentDriverSource, /outgoing/);
  assert.match(developmentDriverSource, /isLatest/);
  assert.match(developmentDriverSource, /isNew/);
  assert.match(developmentDriverSource, /function detectActiveWechatAccount/);
  assert.match(developmentDriverSource, /XIAOXI_WECHAT_ROOT/);
  assert.match(developmentDriverSource, /XIAOXI_EXPECTED_ACCOUNT_ID/);
  assert.match(developmentDriverSource, /allowExactSearchFallback/);
  assert.match(developmentDriverSource, /\*\.db-wal/);
  assert.match(developmentDriverSource, /wechat_account_ambiguous/);
  assert.match(developmentDriverSource, /\$exactSearchVisualProof = \$expectedConversationMode -eq "exact_wechat_id_search" -and \$conversationBefore\.titleMode -eq "visual_header"/);
  assert.match(developmentDriverSource, /\$exactSearchVisualProofAfterDraft = \$expectedConversationMode -eq "exact_wechat_id_search" -and \$conversationAfterDraft\.titleMode -eq "visual_header"/);
  assert.match(developmentDriverSource, /\$outgoingExact\.Count -gt \$beforeExactCount/);
  assert.match(developmentDriverSource, /draftExact/);
  assert.match(developmentDriverSource, /draftConsumed/);
  assert.match(developmentDriverSource, /elseif \(\$draftConsumed\) \{ "draft_consumed" \}/);
  assert.match(messageBubbleSource, /reason = \$verificationReason/,
    "post-send proof must preserve the concrete draft or bubble verification failure");
  assert.doesNotMatch(bubbleVerifierSource, /MainWindowHandle|MainWindowTitle\s*-ne|automation_root_missing/, "post-send proof must bind the expected HWND directly and retain clipboard fallback when UIA is empty");
  assert.match(developmentDriverSource, /XIAOXI_INPUT_X_RATIO/);
  assert.match(developmentDriverSource, /XIAOXI_INPUT_Y_RATIO/);
  assert.ok(driverSource.includes('$processNames = @("Weixin", "WeChat")'));
  assert.equal(driverSource.includes("$name.Contains($expected)"), false);
  assert.match(driverSource, /\$name\.Trim\(\) -ne \$expected\.Trim\(\)/);
  assert.equal(driverSource.includes("WXWork"), false);
  assert.equal(driverSource.includes("WeChatAppEx"), false);
  assert.match(driverSource, /findWechatExecutable/);
  assert.match(driverSource, /XIAOXI_WECHAT_EXE: wechatExecutableForLaunch\(\)/);
  assert.match(driverSource, /"\$env:XIAOXI_WECHAT_EXE"/);
  assert.doesNotMatch(driverSource, /\$pf86\\\\Tencent\\\\WeChat\\\\WeChat\.exe",\s*\n\s*\)\)/);
  assert.match(driverSource, /const SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT/);
  assert.match(driverSource, /Buffer\.from\(`\$\{DPI_AWARE_POWERSHELL\}\\n\$\{SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT\}`/);
  assert.equal(driverSource.includes("if (!ensureResult.ok) return ensureResult;"), false);
  const canonicalEnsureSource = driverSource.slice(
    driverSource.indexOf("const ENSURE_WECHAT_WINDOW_SCRIPT"),
    driverSource.indexOf("const SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT")
  );
  const simpleEnsureSource = driverSource.slice(
    driverSource.indexOf("const SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT"),
    driverSource.indexOf("function ensureWechatWindowVisible")
  );
  for (const ensureSource of [canonicalEnsureSource, simpleEnsureSource]) {
    assert.match(ensureSource, /EnumWindows/);
    assert.match(ensureSource, /GetWindowThreadProcessId/);
    assert.match(ensureSource, /\$processNames = @\("Weixin", "WeChat"\)/);
    assert.match(ensureSource, /\$isLogin(?:Size)? =/);
    assert.match(ensureSource, /\$is(?:Normal)?Main(?:Window)? =/);
    assert.doesNotMatch(ensureSource, /MainWindowHandle/);
    assert.doesNotMatch(ensureSource, /MainWindowTitle/);
    assert.doesNotMatch(ensureSource, /-eq "微信"/);
    assert.doesNotMatch(ensureSource, /mouse_event/);
  }
  assert.match(canonicalEnsureSource, /Get-PersonalWechatWindows \| Where-Object \{ \$_\.isMain \}/);
  assert.match(simpleEnsureSource, /Get-PersonalWechatTopLevelWindows \|[\s\S]*Where-Object \{ \$_\.isMain \}/);
  assert.match(simpleEnsureSource, /struct WINDOWPLACEMENT[\s\S]*GetWindowPlacement/);
  assert.match(simpleEnsureSource, /\$normalWidth = \$placement\.rcNormalPosition\.Right - \$placement\.rcNormalPosition\.Left/);
  assert.match(simpleEnsureSource, /\$minMainWidth = \[int\]\[Math\]::Round\(600 \* \$scale\)/);
  assert.match(simpleEnsureSource, /\$minMainHeight = \[int\]\[Math\]::Round\(500 \* \$scale\)/);
  assert.match(simpleEnsureSource, /\$hasMainLayout = \$evidence\.effectiveWidth -ge \$minMainWidth -and \$evidence\.effectiveHeight -ge \$minMainHeight/);
  assert.match(simpleEnsureSource, /\$isMain = \$hasMainLayout/);
  assert.doesNotMatch(simpleEnsureSource, /\$isMain = \$hasMainLayout -and/);
  assert.ok(
    simpleEnsureSource.indexOf("GetWindowPlacement($hWnd") < simpleEnsureSource.indexOf("$isMain = $hasMainLayout"),
    "the lightweight window adapter must inspect the restored-size evidence before rejecting a minimized main window"
  );
  assert.ok(
    simpleEnsureSource.indexOf("ShowWindowAsync($hWnd, 9)") < simpleEnsureSource.indexOf("$visible = $rectAvailable"),
    "a minimized main window must be restored before its live geometry is verified"
  );
  assert.match(driverSource, /main: Object\.freeze\(\{ width: 1120, height: 760, layoutMode: "stable_target" \}\)/,
    "the chat main-window contract must retain one DPI-scaled shared target");
  assert.match(driverSource, /momentsStandalone: Object\.freeze\(\{ layoutMode: "preserve_native_moments_popup" \}\)/,
    "the standalone Moments popup must preserve its captured native geometry");
  assert.match(driverSource, /const WECHAT_RPA_WINDOW_LAYOUT_MODE = WECHAT_STABLE_WINDOW_LAYOUT\.layoutMode/);
  assert.match(driverSource, /\$dpiScale = \[double\]\$dpi \/ 96\.0[\s\S]*\$targetWidth \* \$dpiScale[\s\S]*\$targetHeight \* \$dpiScale/,
    "the stable chat target must remain 1120x760 DIP across DPI values");
  assert.match(driverSource, /SetWindowPos\(\$hWnd, \[IntPtr\]::Zero, \$workArea\.Left, \$workArea\.Top, \$width, \$height/,
    "the shared adapter must place deterministic targets at the active monitor work-area origin");
  assert.match(driverSource, /layoutMode = \$\(if \(\$targetLayoutVerified\) \{ "stable_target" \} else \{ "current_usable" \}\)/);
  assert.doesNotMatch(driverSource, /ShowWindowAsync\(\$hWnd, 3\)/,
    "the shared chat adapter must not replace its stable target with an OS maximize operation");
  assert.equal(driverSource.includes("XIAOXI_EXPECTED_ACCOUNT"), false);
  const taskIpcSource = fs.readFileSync(path.join(__dirname, "../../src/main/touch-task-ipc.cjs"), "utf8");
  assert.match(taskIpcSource, /function shouldSkipBlockedContact\([^)]*\)[\s\S]*contact_unavailable/);
  const developmentPreloadSource = fs.readFileSync(path.join(__dirname, "../../src/main/preload.dev.cjs"), "utf8");
  // The developer bridge (xiaoxiActiveTouch) had no caller in any page and was retired (2026-11-13).
  assert.equal(developmentPreloadSource.includes("xiaoxiActiveTouch"), false);
  assert.equal(developmentPreloadSource.includes("active-touch:"), false);
  assert.equal(fs.existsSync(path.join(__dirname, "../../src/main/active-touch-dev-ipc.cjs")), false);
  assert.equal(developmentPreloadSource.includes("active-touch:send-real"), false);
  assert.equal(developmentPreloadSource.includes("sendReal:"), false);
  assert.equal(developmentPreloadSource.includes("real-send-hold"), false);
  const developmentCliSource = fs.readFileSync(path.join(__dirname, "active_touch_cli.dev.cjs"), "utf8");
  const productionCliSource = fs.readFileSync(path.join(__dirname, "active_touch_cli.cjs"), "utf8");
  assert.match(
    productionCliSource,
    /clickSearchResultDryRun\(baseDir, undefined, undefined, undefined, \{[\s\S]*pid: optionalValueAfter\(args, "--expected-pid"\)[\s\S]*hWnd: optionalValueAfter\(args, "--expected-hwnd"\)[\s\S]*minIdleMs: optionalValueAfter\(args, "--min-idle-ms"\)/u,
    "the production batch CLI must preserve the shared exact maximized-window binding"
  );
  assert.equal(developmentCliSource.includes('args.includes("--real")'), false);
  assert.equal(developmentCliSource.includes("--user-confirmed"), false);
  const sharedTransactionSource = fs.readFileSync(path.join(__dirname, "state_machine.dev.cjs"), "utf8");
  assert.match(sharedTransactionSource, /async function executeVerifiedContactSend/);
  assert.match(sharedTransactionSource, /async function sendReal[\s\S]*clickWechatSendButtonAsync[\s\S]*verifyWechatCurrentConversationAsync[\s\S]*verifyWechatMessageBubbleAsync/);
  assert.match(sharedTransactionSource, /post_send_session_recheck_failed/,
    "post-send session recheck exceptions must remain distinguishable from message proof failures");
  assert.match(sharedTransactionSource, /async function executeVerifiedFileHelperSend[\s\S]*openWechatSearchResultAsync[\s\S]*inputWechatMessageDraftAsync/);
  assert.match(driverSource, /function openWechatSearchResultAsync[\s\S]*runPowerShellAsync/);
  assert.match(driverSource, /function verifyWechatCurrentConversation\([^]*?context\.expectedPid \?\? context\.pid[^]*?\{ ensure: false \}/u);
  assert.match(driverSource, /function verifyWechatCurrentConversationAsync\([^]*?context\.expectedHWnd \?\? context\.hWnd/u);
  assert.match(developmentDriverSource, /function clickWechatSendButtonAsync[\s\S]*runPowerShellAsync/);
  assert.match(sharedTransactionSource, /beforeDraft/);
  assert.match(sharedTransactionSource, /inputPoint: state\.message_input_point/);
  assert.match(sharedTransactionSource, /select-customer[\s\S]*calibrate[\s\S]*click-search-result-dry-run[\s\S]*input-message-dry-run[\s\S]*send[\s\S]*dry-run[\s\S]*sendReal/);
  assert.equal(fs.existsSync(path.join(__dirname, "../../src/renderer/DevelopmentAcceptance.tsx")), false, "customers never see an internal test panel on 精准触达");
  assert.equal(fs.existsSync(path.join(__dirname, "../../src/main/real-send-hold.dev.cjs")), false);
  assert.equal(fs.existsSync(path.join(__dirname, "../../src/main/real-send-hold.self_check.cjs")), false);
  const normalizerStart = driverSource.indexOf("const NORMALIZE_WECHAT_WINDOW_SCRIPT");
  const normalizerEnd = driverSource.indexOf("function normalizeWechatMainWindow", normalizerStart);
  const normalizerSource = driverSource.slice(normalizerStart, normalizerEnd);
  assert.doesNotMatch(normalizerSource, /MainWindowHandle/, "the canonical window adapter must enumerate real HWNDs on WeChat 4.x");
  assert.match(normalizerSource, /GetWindowThreadProcessId/, "the canonical window adapter must bind the HWND to its owning process");
  assert.doesNotMatch(normalizerSource, /\$title -eq "微信"/, "window ownership and geometry, not an exact localized caption, identify WeChat");
  assert.match(normalizerSource, /GetClassName/);
  assert.match(normalizerSource, /GetWindowLong/);
  assert.match(normalizerSource, /struct WINDOWPLACEMENT[\s\S]*GetWindowPlacement/);
  assert.match(normalizerSource, /\$expectedHandleIsValid = [\s\S]*IsWindow\(\[IntPtr\]\$expectedHandleValue\)/);
  assert.match(normalizerSource, /Get-WechatWindowCandidate \(\[IntPtr\]\$expectedHandleValue\) \$true/);
  assert.match(normalizerSource, /\$normalWidth = \$placement\.rcNormalPosition\.Right - \$placement\.rcNormalPosition\.Left/);
  assert.doesNotMatch(normalizerSource, /\$hasMainEvidence/);
  assert.match(normalizerSource, /if \(-not \$exactExpectedHandle -and \$layoutRank -eq 0\)/);
  assert.match(normalizerSource, /\$classRank = if \(\$className -ieq "mmui::MainWindow"\)/);
  assert.match(normalizerSource, /function Get-WechatWindowLayoutRank[\s\S]*\$logicalW -ge 720[\s\S]*\$logicalH -ge 500[\s\S]*\$aspectRatio -ge 1\.15/);
  assert.match(normalizerSource, /\$candidateDpi = \[double\]\[Win32WechatWindow\]::GetDpiForWindow\(\$hWnd\)[\s\S]*\$layoutRank = Get-WechatWindowLayoutRank \$w \$h \$candidateDpi/);
  assert.match(normalizerSource, /\$styleRank = 0[\s\S]*0x00040000[\s\S]*0x00080000[\s\S]*0x00000080/);
  assert.match(normalizerSource, /Test-WechatMainCandidate \$_/, "candidate selection must use main-shell evidence");
  assert.doesNotMatch(normalizerSource, /Sort-Object -Property \$sortRules/, "multiple main candidates remain ambiguous rather than winning by window size");
  assert.doesNotMatch(normalizerSource, /Get-Process -Id \$windowProcessId/, "desktop window enumeration must reuse the WeChat PID snapshot");
  assert.doesNotMatch(normalizerSource, /Sort-Object area -Descending/, "area alone must not select among unrelated WeChat top-level windows");
  assert.doesNotMatch(normalizerSource, /reason = "wechat_focus_failed"/, "successful window identity and layout must not fail merely because Windows refused foreground activation");
  assert.match(normalizerSource, /focused = \[bool\]\$focused/);
  assert.ok(
    normalizerSource.indexOf("ShowWindowAsync($hWnd, 9)") < normalizerSource.indexOf("$restoredMainLayout ="),
    "the canonical adapter must restore a minimized window before validating its live main-window geometry"
  );
  assert.ok(
    normalizerSource.indexOf('Start-Process -FilePath $path -ArgumentList "--scene=startmenu"') < normalizerSource.indexOf("$restoredMainLayout ="),
    "the canonical adapter must use WeChat's native activation contract for a tray-hidden Qt window"
  );
  assert.match(
    normalizerSource,
    /if \(\$wasIconic\) \{[\s\S]*ShowWindowAsync\(\$hWnd, 9\)[\s\S]*elseif \(-not \$nativeActivationRequested\) \{[\s\S]*if \(-not \(Request-PersonalWechatActivation \$matched\)\)/u,
    "raw Win32 restore must be limited to a genuinely minimized window and must not duplicate native activation"
  );
  assert.match(normalizerSource, /\$restoredMainLayout = [\s\S]*IsWindowVisible\(\$hWnd\)[\s\S]*-not \[Win32WechatWindow\]::IsIconic\(\$hWnd\)[\s\S]*-ge 600[\s\S]*-ge 500/);

  let asyncPowerShellYielded = false;
  const asyncPowerShell = runPowerShellAsync(`$padding = "${"x".repeat(40_000)}"\nStart-Sleep -Milliseconds 50\n@{ ok = $true; length = $padding.Length } | ConvertTo-Json -Compress`, {}, { ensure: false, timeout: 5_000 });
  await new Promise((resolve) => setTimeout(() => { asyncPowerShellYielded = true; resolve(); }, 0));
  const asyncPowerShellResult = await asyncPowerShell;
  assert.equal(asyncPowerShellYielded, true, "async PowerShell must yield the Electron event loop");
  assert.deepEqual(asyncPowerShellResult, { ok: true, length: 40_000 }, "async PowerShell must stream large scripts over stdin instead of the Windows command line");
  assert.deepEqual(
    await runPowerShellAsync("exit 0", {}, { ensure: false }),
    { ok: false, reason: "powershell_output_invalid" }
  );

  // Exercise the actual argument binder without loading any mouse or window code.
  const imageScript = require("./wechat_image_send.dev.cjs").IMAGE_SEND_SCRIPT;
  const imageClickSignature = imageScript.match(/function Click-ImagePoint\([^\n]+?\)/u)[0];
  assert.match(imageScript, /\$clipAttempt = 0; \$clipAttempt -lt 5; \$clipAttempt\+\+/, "clipboard_backup must retry transient clipboard locks");
  const composerPointProbe = imageScript.match(/function Get-ComposerInputPoint[\s\S]*?(?=function Normalize-WechatDraftText)/u)[0];
  const composerPointResult = await runPowerShellAsync(`
$ErrorActionPreference = 'Stop'
${imageClickSignature} { if ($null -ne $send) { $send.Value = $true } }
$attempt = $false
Click-ImagePoint 1 2 ([IntPtr]::Zero)
Click-ImagePoint 1 2 ([IntPtr]::Zero) ([ref]$attempt)
if (-not $attempt) { throw 'image click receipt lost' }
${composerPointProbe}
$inputXText = '0.65'; $inputYText = '0.88'; $rect = @{ Left = 20; Top = 30; Width = 1000; Height = 700 }
$point = Get-ComposerInputPoint $rect
if ($point.x -ne 670 -or $point.y -ne 646 -or $point.source -cne 'verified') { throw 'verified composer point lost' }
$inputYText = 'invalid'; $point = Get-ComposerInputPoint $rect
if ($point.y -ne 625 -or $point.source -cne 'fallback') { throw 'composer fallback changed' }
@{ ok = $true; sharedPointVerified = $true } | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 5_000 });
  assert.deepEqual(composerPointResult, { ok: true, sharedPointVerified: true });

  // Field 2026-11-17 (200% laptop, WeChat logged in again, 1.3.23): the input box began at 87% of
  // the window, the old first point (84%) clicked the chat history and about 500 contacts failed as
  // message_input_target_not_owned. Run the script's own point rule on the field measurements: the
  // first two points must lie in the text area (between the box top and the toolbar, 55 logical
  // pixels above the bottom) of the default box and of the taller box the same laptop had before.
  {
    const draftScript = fs.readFileSync(require.resolve("./wechat_window_driver.cjs"), "utf8").split("const MESSAGE_DRAFT_SCRIPT = `")[1];
    const pointRule = draftScript.match(/function Get-DraftInputPoints[\s\S]*?\r?\n\}\r?\n/u)[0];
    const pointResult = await runPowerShellAsync(`
${pointRule}
@{ field = @(Get-DraftInputPoints 1520 192 | ForEach-Object { $_.yRatio }); small = @(Get-DraftInputPoints 728 96 | ForEach-Object { $_.yRatio })
  missing = @(Get-DraftInputPoints 0 0 | ForEach-Object { $_.yRatio }) } | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 5_000 });
    const inside = (ratio, heightLogical, boxTopLogical) => ratio * heightLogical > boxTopLogical && ratio * heightLogical < heightLogical - 55;
    for (const ratio of pointResult.field.slice(0, 2)) {
      assert.ok(inside(ratio, 760, 660), `field default box (top 660 of 760) holds ${ratio}`);
      assert.ok(inside(ratio, 760, 592), `field tall box (top 592 of 760) holds ${ratio}`);
    }
    assert.equal(inside(0.84, 760, 660), false, "the old first point really was outside the field box");
    for (const ratio of pointResult.small.slice(0, 2)) assert.ok(inside(ratio, 728, 728 - 100), `a 768-high laptop box holds ${ratio}`);
    assert.equal(pointResult.field.at(-1), 0.84, "84% stays the last resort");
    assert.deepEqual(pointResult.missing, [0.9, 0.88, 0.84], "no window height: fixed points inside the default box");
  }

  // Field 2026-12-08 (90bd8730, 225% DPI, WeChat 4.2.0.53): a 292x386 login window (657x868 physical
  // at 216 DPI) and 330x257 logout alert (743x578 physical) exceeded raw physical >= 600x500 thresholds,
  // misclassifying the login window as the main window and triggering wechat_window_not_ready instead of
  // wechat_login_required. Execute Get-WechatWindowLayoutRank directly in PowerShell across 100%/225% DPI.
  {
    const rankMatch = normalizerSource.match(/function Get-WechatWindowLayoutRank[\s\S]*?\r?\n\}\r?\n/u);
    assert.ok(rankMatch, "Get-WechatWindowLayoutRank helper must exist in NORMALIZE_WECHAT_WINDOW_SCRIPT");
    const rankResult = await runPowerShellAsync(`
${rankMatch[0]}
@{
  ok = $true
  login225 = Get-WechatWindowLayoutRank 657 868 216
  alert225 = Get-WechatWindowLayoutRank 743 578 216
  main225 = Get-WechatWindowLayoutRank 2520 1710 216
  narrowMain225 = Get-WechatWindowLayoutRank 1575 1125 216
  main100 = Get-WechatWindowLayoutRank 720 500 96
  narrowMain100 = Get-WechatWindowLayoutRank 600 500 96
  login100 = Get-WechatWindowLayoutRank 292 386 96
  fallbackDpi = Get-WechatWindowLayoutRank 720 500 0
} | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 5_000 });
    assert.deepEqual(rankResult, {
      ok: true,
      login225: 0,
      alert225: 0,
      main225: 2,
      narrowMain225: 1,
      main100: 2,
      narrowMain100: 1,
      login100: 0,
      fallbackDpi: 2
    });
  }

  // Field 2026-11-14: a custom WeChat ID account folder ("<username>_<4 hex>", no "wxid_") was never
  // found by the send's account check, so every send would stop with wechat_account_directory_missing.
  // Only the synced account itself is added, so an old custom-ID folder or a backup copy can never make
  // a working wxid PC look ambiguous. Execute the script's own folder filter against real folders.
  {
    const devDriverSource = fs.readFileSync(require.resolve("./wechat_window_driver.dev.cjs"), "utf8");
    const filterStart = devDriverSource.indexOf("Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Where-Object {");
    assert.ok(filterStart > 0, "the send's account folder filter is still there");
    const filterText = devDriverSource.slice(filterStart, devDriverSource.indexOf("})) {", filterStart) + 1)
      .replace("Get-ChildItem -LiteralPath $root", "Get-ChildItem -LiteralPath $env:XIAOXI_TEST_ROOT");
    const folderRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-account-folders-"));
    try {
      for (const name of ["wxid_abc123_cd34", "wxid_old", "all_users"]) fs.mkdirSync(path.join(folderRoot, name));
      for (const name of ["custom_id9_ab12", "oldcustom_ef56", "Backup_2025"]) fs.mkdirSync(path.join(folderRoot, name, "db_storage"), { recursive: true });
      const list = async (expected) => (await runPowerShellAsync(
        `$expectedAccountId = $env:XIAOXI_TEST_EXPECTED; @{ names = @(${filterText} | ForEach-Object { $_.Name } | Sort-Object) } | ConvertTo-Json -Compress`,
        { XIAOXI_TEST_ROOT: folderRoot, XIAOXI_TEST_EXPECTED: expected }, { ensure: false, timeout: 10_000 }))?.names;
      assert.deepEqual(await list("wxid_abc123_cd34"), ["wxid_abc123_cd34", "wxid_old"],
        "a wxid PC counts exactly the wxid folders as before, never an old custom-ID folder or a backup");
      assert.deepEqual(await list(""), ["wxid_abc123_cd34", "wxid_old"], "no synced account: unchanged");
      assert.deepEqual(await list("custom_id9_ab12"), ["custom_id9_ab12", "wxid_abc123_cd34", "wxid_old"],
        "a custom WeChat ID account finds its own folder, and only that one");
    } finally {
      fs.rmSync(folderRoot, { recursive: true, force: true });
    }
  }

  // Field 2026-11-14 (1.3.8): with WeChat's 搜一搜 side panel open, the picture's send-button point
  // sampled the panel, so a landed paste was judged ignored. Execute the point helper against fake
  // windows (no WeChat): a WeChatAppEx child at the right moves the point to the chat panel's edge.
  const { WECHAT_SEND_BUTTON_OFFSETS } = require("./wechat_window_driver.dev.cjs");
  const sendPointMatch = imageScript.match(/function Get-SendButtonPoint[\s\S]*?(?=function Test-SendButtonActive)/u);
  assert.ok(sendPointMatch, "the image script keeps Get-SendButtonPoint right before Test-SendButtonActive");
  const sendPointProbe = sendPointMatch[0];
  const sendPointResult = await runPowerShellAsync(`
Add-Type -TypeDefinition @"
using System;
public static class Win32WechatSendMessage {
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public struct POINT { public int X; public int Y; }
  public static int Right = 1600; public static int PanelLeft = 1120;
  public static bool GetWindowRect(IntPtr h, ref RECT r) { r.Left = 0; r.Top = 0; r.Right = Right; r.Bottom = 800; return true; }
  public static int GetDpiForWindow(IntPtr h) { return 96; }
  public static IntPtr WindowFromPoint(POINT p) { return new IntPtr(p.X >= PanelLeft ? 200 : 101); }
  public static uint GetWindowThreadProcessId(IntPtr h, ref uint pid) { pid = h.ToInt64() == 200 ? 20u : 10u; return 1; }
  public static IntPtr GetAncestor(IntPtr h, int flags) { return new IntPtr(100); }
}
"@
function Get-Process { param([int]$Id, $ErrorAction) @{ ProcessName = $(if ($Id -eq 20) { "WeChatAppEx" } else { "Weixin" }) } }
${sendPointProbe}
$mainWindow = [IntPtr]100; $expectedPid = "10"
$withPanel = Get-SendButtonPoint
$panelOffset = $script:sendPanelOffset
# A maximized WeChat closes the panel without changing size: the point must follow, not a cache.
[Win32WechatSendMessage]::PanelLeft = 99999
$sameSizeClosed = Get-SendButtonPoint
[Win32WechatSendMessage]::Right = 1120
$plain = Get-SendButtonPoint
@{ withPanel = $withPanel.x; sameSizeClosed = $sameSizeClosed.x; plain = $plain.x; panelOffset = $panelOffset; plainOffset = $script:sendPanelOffset } | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 10_000 });
  assert.equal(sendPointResult.plain, 1120 - WECHAT_SEND_BUTTON_OFFSETS.right, "without a side panel the point is unchanged");
  // The edge walk steps 2 px, like the text send's; a pixel either way does not matter to a button.
  assert.ok(Math.abs(sendPointResult.withPanel - sendPointResult.plain) <= 2, "with the 搜一搜 panel open the point moves to the chat panel's send button");
  assert.ok(Math.abs(sendPointResult.panelOffset - (1600 - 1120)) <= 2, "the move equals the panel width");
  assert.equal(sendPointResult.plainOffset, 0);
  assert.equal(sendPointResult.sameSizeClosed, 1600 - WECHAT_SEND_BUTTON_OFFSETS.right,
    "a panel closing without a size change is seen at once (no cached point)");
  // The field record says whether the panel was seen (the 2026-11-14 capsule could not).
  const { sanitizeImageObservation } = require("../../src/shared/failure-diagnostics.cjs");
  assert.equal(sanitizeImageObservation({ send_panel_offset: 480 }).send_panel_offset, 480);
  assert.equal(sanitizeImageObservation({ send_panel_offset: "480" }).send_panel_offset, undefined);
  assert.match(imageScript, /send_panel_offset = \$script:sendPanelOffset[\s\S]*send_panel_offset = \$script:sendPanelOffset/u,
    "both the progress and the failure records carry the panel offset");
  assert.doesNotMatch(imageScript, /Read-ImageDraft|Image-Fingerprint|Invoke-ImageClipboardRead/u,
    "image sending must not depend on copying the WeChat draft back out");
  assert.match(imageScript, /function Test-SendButtonActive[\s\S]*XiaoxiScreenPixels\]::Copy[\s\S]*\$green -gt \(\$total \* 0\.3\)/u,
    "image draft state must be read from the send button colour");
  assert.match(imageScript, /function Get-UptimeMs\s*\{\s*return \$script:imageClock\.ElapsedMilliseconds/u,
    "image budgets must use a monotonic Stopwatch, without double-counting the fractional second");

  function fakePowerShellChild(killResult = true) {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = () => undefined;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => undefined;
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => undefined;
    child.killCalls = 0;
    child.kill = () => {
      child.killCalls += 1;
      return killResult;
    };
    return child;
  }

  let progressChild;
  const liveImageProgress = [];
  const liveProgressResult = runPowerShellAsync("", {}, { ensure: false, diagnostics: true,
    spawnProcess: () => (progressChild = fakePowerShellChild()),
    onImageProgress: (entry) => { liveImageProgress.push(entry); throw new Error("observer failure"); } });
  progressChild.stderr.emit("data", 'image_progress:{"stage":"pas');
  assert.equal(liveImageProgress.length, 0, "a partial diagnostic line must not publish progress");
  progressChild.stderr.emit("data", 'te","status":"start","paste_method":"bitmap","send_button_color":"7,193,96","input_point_source":"verified","message":"private-image-text"}\n');
  assert.equal(liveImageProgress.length, 1, "image progress must arrive before the native child finishes");
  progressChild.stderr.emit("data", 'image_progress:{"stage":"private-contact","status":"start"}\nimage_progress:{"stage":"paste","status":"finish","elapsed_ms":42}');
  progressChild.stdout.emit("data", '{"ok":true}');
  progressChild.emit("close", 0);
  const liveProgress = await liveProgressResult;
  assert.equal(liveProgress.ok, true, "throwing progress subscribers must not fail a native operation");
  assert.equal(liveImageProgress.length, 2, "the final diagnostic line must flush on child close");
  assert.deepEqual(liveProgress.diagnostics.image_progress, liveImageProgress);
  assert.doesNotMatch(JSON.stringify(liveProgress), /private-image-text|private-contact/u);

  let trimmedProgressChild;
  const trimmedProgressResult = runPowerShellAsync("", {}, { ensure: false, diagnostics: true,
    spawnProcess: () => (trimmedProgressChild = fakePowerShellChild()) });
  trimmedProgressChild.stderr.emit("data", 'image_progress:{"stage":"click_send","status":"start"}\n'
    + 'image_progress:{"stage":"paste","status":"start"}\n'.repeat(45));
  trimmedProgressChild.stdout.emit("data", '{"ok":false,"reason":"image_send_not_confirmed"}');
  trimmedProgressChild.emit("close", 0);
  const trimmedProgress = await trimmedProgressResult;
  assert.equal(trimmedProgress.diagnostics.image_progress.length, 40);
  assert.equal(trimmedProgress.diagnostics.image_send_attempted, true, "bounded history must never erase irreversible-stage evidence");

  let timedOutChild;
  let timedOutSettled = false;
  const timedOutPowerShell = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: 10,
    terminationGraceMs: 250,
    spawnProcess: () => {
      timedOutChild = fakePowerShellChild();
      return timedOutChild;
    }
  });
  timedOutPowerShell.then(() => { timedOutSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(timedOutChild.killCalls, 1);
  assert.equal(timedOutSettled, false, "timeout must remain pending until the child close event confirms termination");
  timedOutChild.emit("close", null);
  assert.deepEqual(await timedOutPowerShell, { ok: false, reason: "powershell_timeout" });

  let diagnosedTimeoutChild;
  const diagnosedTimeout = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: 10,
    terminationGraceMs: 250,
    diagnostics: true,
    windowDiagnostics: true,
    spawnProcess: () => {
      diagnosedTimeoutChild = fakePowerShellChild();
      return diagnosedTimeoutChild;
    }
  });
  diagnosedTimeoutChild.stderr.emit("data", 'wechat_window_diagnostic:{"window_stage":"enumerate","window_compile_ms":120,"window_process_count":2,"message":"private-window-text","stderr":"private-path"}\nimage_send_stage:inline_draft_verification\nimage_clipboard_operation:draft_sentinel_write\n');
  await new Promise((resolve) => setTimeout(resolve, 30));
  diagnosedTimeoutChild.emit("close", null);
  const diagnosedTimeoutResult = await diagnosedTimeout;
  assert.equal(diagnosedTimeoutResult.reason, "powershell_timeout");
  assert.equal(diagnosedTimeoutResult.diagnostics.timeout_ms, 10);
  assert.equal(diagnosedTimeoutResult.diagnostics.termination_reason, "powershell_timeout");
  assert.equal(diagnosedTimeoutResult.diagnostics.kill_accepted, true);
  assert.equal(diagnosedTimeoutResult.diagnostics.elapsed_ms >= 10, true);
  assert.equal(diagnosedTimeoutResult.diagnostics.window_stage, "enumerate", "timeouts must retain the last completed diagnostic breadcrumb");
  assert.equal(diagnosedTimeoutResult.diagnostics.window_compile_ms, 120);
  assert.equal(diagnosedTimeoutResult.diagnostics.window_process_count, 2);
  assert.equal(diagnosedTimeoutResult.diagnostics.image_stage, "inline_draft_verification", "image timeouts must retain the last entered driver stage");
  assert.equal(diagnosedTimeoutResult.diagnostics.image_clipboard_operation, "draft_sentinel_write", "image timeouts must retain the last fixed clipboard operation token");
  assert.doesNotMatch(JSON.stringify(diagnosedTimeoutResult), /private-window-text|private-path/);

  let abortedChild;
  let abortedSettled = false;
  const abortController = new AbortController();
  const abortedPowerShell = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: false,
    terminationGraceMs: 250,
    signal: abortController.signal,
    spawnProcess: () => {
      abortedChild = fakePowerShellChild();
      return abortedChild;
    }
  });
  abortedPowerShell.then(() => { abortedSettled = true; });
  abortController.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(abortedChild.killCalls, 1);
  assert.equal(abortedSettled, false, "abort must remain pending until the child close event confirms termination");
  abortedChild.emit("close", null);
  assert.deepEqual(await abortedPowerShell, { ok: false, reason: "powershell_aborted" });

  let killFailedChild;
  const killFailedPowerShell = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: 5,
    terminationGraceMs: 250,
    spawnProcess: () => {
      killFailedChild = fakePowerShellChild(false);
      return killFailedChild;
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  killFailedChild.emit("close", null);
  assert.deepEqual(await killFailedPowerShell, {
    ok: false,
    reason: "powershell_termination_unconfirmed",
    actionAttempted: true
  });

  let lateCloseChild;
  let lateCloseSettled = false;
  const lateClosePowerShell = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: 5,
    terminationGraceMs: 15,
    spawnProcess: () => {
      lateCloseChild = fakePowerShellChild(true);
      return lateCloseChild;
    }
  });
  lateClosePowerShell.then(() => { lateCloseSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lateCloseSettled, true, "the termination grace deadline must settle even if the child never emits close");
  assert.deepEqual(await lateClosePowerShell, {
    ok: false,
    reason: "powershell_termination_unconfirmed",
    actionAttempted: true
  });
  let quarantinedSpawnCalls = 0;
  assert.deepEqual(await runPowerShellAsync("", {}, {
    ensure: false,
    timeout: false,
    spawnProcess: () => {
      quarantinedSpawnCalls += 1;
      return fakePowerShellChild();
    }
  }), {
    ok: false,
    reason: "powershell_runtime_quarantined",
    actionAttempted: true
  });
  assert.equal(quarantinedSpawnCalls, 0, "an unconfirmed worker must quarantine later RPA instead of allowing concurrent actions");
  lateCloseChild.emit("close", null);
  let recoveredChild;
  const recoveredPowerShell = runPowerShellAsync("", {}, {
    ensure: false,
    timeout: false,
    spawnProcess: () => {
      recoveredChild = fakePowerShellChild();
      return recoveredChild;
    }
  });
  recoveredChild.stdout.emit("data", '{"ok":true,"recovered":true}');
  recoveredChild.emit("close", 0);
  assert.deepEqual(await recoveredPowerShell, { ok: true, recovered: true }, "a confirmed late close must release the PowerShell quarantine");

  saveState(dir, { ...loadState(dir), self_check_marker: true });
  assert.equal(fs.readdirSync(dir).some((name) => name.includes("state.json.tmp")), false);
  fs.writeFileSync(path.join(dir, "state.json"), "{", "utf8");
  assert.throws(() => loadState(dir));

  // Regression: large (>64 KiB) saveTaskState + loadTaskState cache hit, mutation isolation, and backup recovery
  const largeDir = path.join(dir, "large-task-cache");
  const largeContacts = Array.from({ length: 400 }, (_, index) => ({
    id: `wxid_large_${index}`,
    name: `大任务客户_${index}`,
    remark: `大任务备注_${index}_padding_${"x".repeat(40)}`,
    nickname: `大任务昵称_${index}`,
    wxid: `wxid_large_${index}`,
    wechatId: `large_${index}`,
    wechatAccountId: "account-large",
    syncedAt: "2026-07-11T00:00:00.000Z",
    allowed: true
  }));
  const largeTask = createTask("您好，{称呼}", largeContacts, "2026-07-11T00:00:00.000Z");
  saveTaskState(largeDir, largeTask);
  assert.equal(fs.statSync(path.join(largeDir, "touch_task.json")).size > 65536, true, "large task must exceed 64 KiB threshold");
  const firstLargeLoad = loadTaskState(largeDir);
  firstLargeLoad.results[0].status = "mutated_in_caller";
  const originalReadFileSync = fs.readFileSync;
  let largeDiskReads = 0;
  fs.readFileSync = (targetPath, ...args) => {
    if (path.resolve(String(targetPath)) === path.resolve(path.join(largeDir, "touch_task.json"))) largeDiskReads += 1;
    return originalReadFileSync(targetPath, ...args);
  };
  let secondLargeLoad;
  try {
    secondLargeLoad = loadTaskState(largeDir);
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
  assert.equal(largeDiskReads, 0, "second loadTaskState on unchanged >64 KiB file must hit in-memory cache");
  assert.equal(secondLargeLoad.results[0].status, "pending", "cached task must be isolated from caller mutations via structuredClone");
  largeTask.status = "running";
  largeTask.current_index = 1;
  largeTask.results[0].status = "sent";
  saveTaskState(largeDir, largeTask);
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(largeDir, "touch_task.json"), "{corrupt_large", "utf8");
  const recoveredLarge = loadTaskState(largeDir);
  assert.equal(recoveredLarge.status, "paused");
  assert.equal(recoveredLarge.recovery_notice, "restored_from_backup");
  assert.equal(recoveredLarge.total, 400);

  console.log("active-touch self-check passed");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
